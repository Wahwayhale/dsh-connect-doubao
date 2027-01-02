/**
 * DSH sends a transcript; the CLI keeps a mutable thread. A host session id
 * selects a candidate, never proof of continuity: only resume if the entire
 * previously delivered prefix still matches. Keep digests, not user content.
 */
import { createHash } from 'node:crypto'
import type { TokenizableMessage as InboundMessage } from './doubao-tokens.ts'
import type { DoubaoContextWindowUsage } from './doubao-types.ts'

export const SESSION_HEADER = 'x-dsh-doubao-session'
export const PURPOSE_HEADER = 'x-dsh-doubao-purpose'

/** Only a fixed-size opaque identifier crosses the local HTTP boundary. */
export function hostSessionKey(id: string): string {
  return createHash('sha256').update('host\0').update(id).digest('hex').slice(0, 32)
}

/** What we remember about one Doubao conversation. */
export interface SessionState {
  /** `conversation_id` the server assigned on the last turn. */
  conversationId: string
  /** Length of the committed prefix, including the assistant reply. */
  messageCount: number
  /** Epoch ms of the last use, for TTL. */
  at: number
  /** Fingerprint of the tool contract already present in this server-side thread. */
  contractHash?: string
  prefixHash?: string
  /** Only while ACP has returned a local handle: retain the opening turn's account/consent guard. */
  pendingCloudLink?: ((id: string) => Promise<void>) & { release?: () => void }
  /** Warm continuation turns accumulated on this thread since creation or compaction. */
  continuationTurns?: number
  /** Measured server hidden overhead (`totalUsed - dshPromptTokens`), when upstream reported it. */
  lastUpstreamOverheadTokens?: number
  /** Latest upstream `context_window_usage` snapshot for this thread. */
  lastContextWindowUsage?: DoubaoContextWindowUsage
  /** Last routed Doubao model id on this thread. */
  lastModelId?: string
}

export interface SessionStateMeta {
  continuationTurns?: number
  lastUpstreamOverheadTokens?: number
  lastContextWindowUsage?: DoubaoContextWindowUsage
  lastModelId?: string
}

/** Match the OpenAI fields replayed by pi-ai, not ephemeral reasoning metadata. */
export function transcriptHash(messages: readonly InboundMessage[]): string {
  const digest = createHash('sha256')
  for (const message of messages) {
    let content = message.content ?? ''
    // pi-ai drops whitespace-only tool-call placeholders and may reserialize JSON arguments.
    if (message.role === 'assistant' && typeof content === 'string' && !content.trim()) content = ''
    const calls = message.tool_calls?.map(call => {
      let args = call.function?.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { /* compare the original text */ }
      }
      return [call.id, call.function?.name, args]
    }) ?? []
    digest.update(JSON.stringify([message.role ?? 'user', message.name, message.tool_call_id, content, calls]))
  }
  return digest.digest('hex')
}

/**
 * A conversation nobody has touched for this long is dropped.
 *
 * Deliberately long: Doubao threads on the account live for weeks, and every
 * dropped id makes the next turn open a NEW conversation — re-uploading the
 * whole transcript instead of sending the delta, which is exactly what costs
 * quota. The shim forgets a rejected id (710020202) for the next user turn
 * without automatically resubmitting the current turn.
 */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Hard cap, so a long-lived host cannot grow this map without bound. */
export const SESSION_MAX_ENTRIES = 256

/**
 * Fallback for older hosts without a session id: key by the opening HUMAN turn.
 *
 * Keyed on the first `user` message rather than `messages[0]`: the Harness
 * usually opens with a system prompt that is IDENTICAL across unrelated chats,
 * so keying on it would collapse every conversation into one entry — and the
 * next turn would be appended to a stranger's thread.
 *
 * Hashed rather than stored: the key outlives a single request, and user text
 * has no business being held there.
 */
export function sessionKeyOf(messages: readonly InboundMessage[] | undefined): string | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const opening = messages.find((message) => message?.role === 'user') ?? messages[0]
  const text = typeof opening?.content === 'string'
    ? opening.content
    : JSON.stringify(opening?.content ?? '')
  if (!text) return undefined
  return createHash('sha256').update(`${opening?.role ?? 'user'}\u0000${text}`).digest('hex').slice(0, 32)
}

/**
 * Whether this request continues the remembered conversation.
 *
 * Requires a stored conversation id AND a strictly longer transcript. Equal
 * length is a RE-RUN of the same turn (a retry, or a regeneration), which must
 * not be appended to the server-side conversation as if it were new.
 */
export function isContinuation(
  messages: readonly InboundMessage[] | undefined,
  state: SessionState | undefined,
): state is SessionState {
  if (state === undefined) return false
  if (!Array.isArray(messages)) return false
  if (messages.length <= state.messageCount) return false
  return state.prefixHash !== undefined && transcriptHash(messages.slice(0, state.messageCount)) === state.prefixHash
}

/**
 * The messages a continuation must actually send.
 *
 * Everything before `messageCount` is already on the server. Slicing from the
 * INTENDED index to the end also covers the case where the Harness resent an
 * extra prior message.
 */
export function continuationDelta(
  messages: readonly InboundMessage[],
  state: SessionState,
): InboundMessage[] {
  const from = Math.min(Math.max(state.messageCount, 0), messages.length)
  return messages.slice(from)
}

/** Bounded, TTL'd store of conversation ids. */
export class ConversationStore {
  private readonly entries = new Map<string, SessionState>()

  constructor(
    private readonly ttlMs: number = SESSION_TTL_MS,
    private readonly maxEntries: number = SESSION_MAX_ENTRIES,
  ) {}

  get(key: string | undefined, now = Date.now()): SessionState | undefined {
    if (key === undefined) return undefined
    const state = this.entries.get(key)
    if (state === undefined) return undefined
    if (now - state.at > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return state
  }

  remember(
    key: string | undefined, conversationId: string, messageCount: number, now = Date.now(),
    contractHash?: string, prefixHash?: string, pendingCloudLink?: SessionState['pendingCloudLink'],
    meta?: SessionStateMeta,
  ): void {
    if (key === undefined || conversationId === '') return
    // Re-insert instead of set: Map keeps an existing key's ORIGINAL position,
    // which would make the eviction order insertion-based rather than least-
    // recently-used — evicting a live session while stale ones sit at the end.
    this.entries.delete(key)
    this.entries.set(key, {
      conversationId,
      messageCount,
      at: now,
      ...(contractHash !== undefined ? { contractHash } : {}),
      ...(prefixHash !== undefined ? { prefixHash } : {}),
      ...(pendingCloudLink && { pendingCloudLink }),
      ...(meta?.continuationTurns !== undefined ? { continuationTurns: meta.continuationTurns } : {}),
      ...(meta?.lastUpstreamOverheadTokens !== undefined ? { lastUpstreamOverheadTokens: meta.lastUpstreamOverheadTokens } : {}),
      ...(meta?.lastContextWindowUsage !== undefined ? { lastContextWindowUsage: meta.lastContextWindowUsage } : {}),
      ...(meta?.lastModelId !== undefined ? { lastModelId: meta.lastModelId } : {}),
    })
    if (this.entries.size <= this.maxEntries) return
    // Oldest-first eviction: Map preserves insertion order, and `remember`
    // re-inserts on every turn, so the front is the least recently written.
    for (const oldest of this.entries.keys()) {
      this.entries.delete(oldest)
      if (this.entries.size <= this.maxEntries) break
    }
  }

  forget(key: string | undefined): void {
    if (key !== undefined) this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}
