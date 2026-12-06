export const CHAT_BODY_BYTES = 64 * 1024
export const CHAT_PASTE_CHARACTERS = 10_000
export const CHAT_TEXT_BYTES = 1024 * 1024
export const CHAT_JOB_FILES = 5
export const CHAT_JOB_BASE64_CHARS = 5_600_000
export const CHAT_MAX_IMAGES = 4

export type ChatTextFile = { name: string; text: string }
export type ChatTextAttachment = { id: string; name: string; bytes: number }

export const chatTextBytes = (text: string) => new TextEncoder().encode(text).length
export const validChatText = (text: string) => !/[\u0000\uD800-\uDFFF]/u.test(text)

export function chatAttachmentLimit(textSizes: readonly number[], imageSizes: readonly number[]) {
  if (textSizes.length + imageSizes.length > CHAT_JOB_FILES) return 'count'
  if (textSizes.reduce((sum, size) => sum + size, 0) > CHAT_TEXT_BYTES) return 'size'
  const encoded = textSizes.reduce((sum, size) => sum + Math.ceil(size / 3) * 4, 0)
  if (encoded + imageSizes.reduce((sum, size) => sum + size, 0) > CHAT_JOB_BASE64_CHARS) return 'size'
}
