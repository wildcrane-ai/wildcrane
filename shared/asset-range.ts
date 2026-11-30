export type ByteRange = { offset: number; length: number }

export function byteRange(value: string | null, size: number): ByteRange | null | false {
  if (!value) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || !size || (!match[1] && !match[2])) return false
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  return start <= end ? { offset: start, length: end - start + 1 } : false
}

export function rangeResponse(method: string, request: Headers, size: number, etag: string, type: string) {
  const headers = new Headers({
    'accept-ranges': 'bytes', etag, 'content-type': type, 'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  })
  const ifRange = request.get('if-range')
  const range = byteRange(!ifRange || ifRange === etag ? request.get('range') : null, size)
  if (request.get('if-none-match')?.split(/\s*,\s*/).some(value => value === '*' || value.replace(/^W\//, '') === etag)) {
    return { status: 304, headers, range: null, body: false }
  }
  if (range === false) {
    headers.set('content-range', `bytes */${size}`)
    return { status: 416, headers, range: null, body: false }
  }
  headers.set('content-length', String(range?.length ?? size))
  if (range) headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`)
  return { status: range ? 206 : 200, headers, range, body: method !== 'HEAD' }
}
