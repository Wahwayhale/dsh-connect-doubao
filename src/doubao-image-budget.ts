/** DSH pi-ai counts padded Base64 bytes per occurrence, not raw bytes or whole JSON. */
export const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20_971_520,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 4_194_304,
  maxImageBytes: 1_048_576,
} as const

/**
 * Mirror pi-ai's resolveImageRequestBudget: 20 fixed shares, not the actual
 * number of images or the 50-occurrence cap. One share fits 768 KiB decoded.
 */
export const MAX_IMAGE_INPUT_BYTES = Math.min(
  REQUEST_IMAGE_BUDGETS.maxImageBytes,
  Math.floor(REQUEST_IMAGE_BUDGETS.maxRequestImageBytes / REQUEST_IMAGE_BUDGETS.requestImageBudgetCount / 4) * 3,
)

/** DSH charges each image separately, including any Base64 padding. */
export function base64Bytes(decodedBytes: number): number {
  return Math.ceil(decodedBytes / 3) * 4
}

/** Preserve the original loopback allowance for text, tools, data URL headers and JSON. */
export const MAX_NON_IMAGE_BODY_BYTES = 4 * 1024 * 1024
