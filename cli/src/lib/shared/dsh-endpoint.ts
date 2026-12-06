export const DSH_ENDPOINT_KEY = 'endpointApiKey'

export function dshEndpointBaseUrl(value: string): string | null {
  if (!/^https?:\/\//i.test(value.trim())) return null
  try {
    const url = new URL(value.trim())
    if (url.username || url.password || url.search || url.hash) return null
    const basePath = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
    return url.origin + basePath
  } catch {
    return null
  }
}

export function dshEndpointKey(baseUrl: string, stored: string | undefined): string | undefined {
  if (!stored) return undefined
  try {
    const pair: unknown = JSON.parse(stored)
    if (Array.isArray(pair) && pair[0] === baseUrl && typeof pair[1] === 'string') return pair[1].trim() || undefined
  } catch {
    return undefined
  }
}
