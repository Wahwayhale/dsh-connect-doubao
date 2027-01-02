import { loadDoubaoCredentials, type DoubaoCredentials } from './doubao-auth.ts'
import { enqueueCliTurn, runCliStreamTurn, type CliStreamTurnInput } from './doubao-cli-upstream.ts'
import { getPointsUsageLedger, type PointsPreflight } from './doubao-points-ledger.ts'
import { describeQuotaExhaustion, fetchQuota, PREFLIGHT_QUOTA_TIMEOUT_MS } from './doubao-quota.ts'
import { estimateTextTokens } from './doubao-tokens.ts'
import { DoubaoUpstreamError } from './doubao-types.ts'

/** Bind the two balance readings to the same account. A CLI-only login is valid. */
export async function turnPreflight(
  signal: AbortSignal, resolveCredentials: () => DoubaoCredentials = loadDoubaoCredentials,
): Promise<PointsPreflight> {
  signal.throwIfAborted()
  let credentials: DoubaoCredentials | undefined
  try { credentials = resolveCredentials() } catch { /* no balance reading */ }
  const quota = await fetchQuota({
    credentials,
    resolveCredentials,
    signal,
    timeoutMs: PREFLIGHT_QUOTA_TIMEOUT_MS,
  }).catch(() => undefined)
  signal.throwIfAborted()
  return { credentials, quota, resolveCredentials }
}

/** Native skill and Plan turns do not pass through the HTTP shim. Claim their
 * measurement at dispatch, and settle the CLI result before harvesting files. */
export async function runMeteredCliTurn(
  input: CliStreamTurnInput & { signal: AbortSignal }, meta: { model: string; modelName: string },
  onDispatch?: () => void,
) {
  const preflight = await turnPreflight(input.signal)
  const { quota } = preflight
  if (quota?.exhausted && quota.error === undefined) {
    throw new DoubaoUpstreamError(describeQuotaExhaustion(quota), undefined, false, { kind: 'quota_exhausted' })
  }
  return enqueueCliTurn(async () => {
    input.signal.throwIfAborted()
    const probe = getPointsUsageLedger().begin(meta, preflight)
    try {
      onDispatch?.()
      const result = await runCliStreamTurn(input)
      input.signal.throwIfAborted()
      if (result.ok) {
        void probe.complete({
          inputTokens: estimateTextTokens(input.prompt),
          outputTokens: estimateTextTokens(result.text) + estimateTextTokens(result.reasoningText ?? ''),
          durationMs: result.durationMs,
        })
      } else probe.discard()
      return result
    } catch (error) {
      probe.discard()
      throw error
    }
  }, input.signal)
}
