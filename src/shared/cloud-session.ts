/** Keep the CLI's 120 UTF-16 unit title limit without splitting an emoji. */
export const CLOUD_TITLE_LIMIT = 120

export function cloudSessionTitle(value: string): string {
  return value.trim().slice(0, CLOUD_TITLE_LIMIT).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
}
