export const UPLOAD_RESULT = /\b(?:(\d+)\s+)?file\(s\)\s+uploaded\s+successfully/i
const REFERENCE_LIST = /image_reference_url_list[\s\\"]*:\s*\[([^\]]*)\]/g

/** Match the same URL in JSON, serialized tool arguments and plain text.
 * In particular a JSON-escaped ampersand must not truncate a signed link. */
export function unescapeCliUrlText(text: string): string {
  if (!text.includes('\\')) return text
  return text.replace(/\\{1,2}\//g, '/').replace(/\\{1,2}u00(26|2f|3d|3f|23|3a)/gi,
    (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
}

export function cliMediaUrls(text: string): string[] {
  return unescapeCliUrlText(text).match(/https?:\/\/[^\s"'<>\\)\]）】]+/g) ?? []
}

function addUrls(refs: Set<string>, text: string, limit = Infinity): void {
  for (const url of cliMediaUrls(text)) {
    if (limit-- <= 0) break
    refs.add(url.replace(/[，。；、,;!.]+$/, ''))
  }
}

/** Uploads can be re-encoded. Identify their URLs before considering any
 * outputs, including when the CLI does not persist a local trajectory. */
export function collectImageReferences(refs: Set<string>, value: unknown, isInput = false, depth = 0): void {
  if (depth > 16 || value == null) return
  if (typeof value === 'string') {
    if (!isInput && !/image_reference_url_list|FileBatchUpload/i.test(value) && !UPLOAD_RESULT.test(value)) return
    // Both JSONL records and tool arguments may be serialized JSON. Walk
    // their fields separately: one assistant event can contain inputs AND outputs.
    if (/^\s*(?:\{|\[)/.test(value)) {
      try {
        collectImageReferences(refs, JSON.parse(value), isInput, depth + 1)
        return
      } catch { /* truncated trajectory line or prose with embedded JSON */ }
    }
    if (isInput) return addUrls(refs, value)
    for (const m of value.matchAll(REFERENCE_LIST)) addUrls(refs, m[1]!)
    // A final reply may concatenate an upload receipt and generated images.
    // Only the stated number of links following the receipt are inputs.
    const receipts = value.split(UPLOAD_RESULT)
    for (let i = 1; i < receipts.length; i += 2) {
      const count = receipts[i]
      addUrls(refs, receipts[i + 1]!, count === undefined ? Infinity : Number(count))
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectImageReferences(refs, item, isInput, depth + 1)
  } else if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const upload = record.name === 'FileBatchUpload' || record.tool_name === 'FileBatchUpload'
      || record.tool === 'FileBatchUpload'
      || ((record.role === 'tool' || record.type === 'tool_result')
        && typeof record.content === 'string' && UPLOAD_RESULT.test(record.content))
    for (const [key, child] of Object.entries(record)) {
      collectImageReferences(refs, child, isInput || upload || key === 'image_reference_url_list', depth + 1)
    }
  }
}
