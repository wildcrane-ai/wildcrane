export function isDashboardUrl(value: unknown): value is string {
  if (typeof value !== 'string' || /[\s\\\u0000-\u001f\u007f]/.test(value)) return false
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || authority.includes('@')) return false
  try {
    return !!new URL(value).hostname
  } catch {
    return false
  }
}
