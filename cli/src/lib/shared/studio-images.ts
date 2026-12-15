import { mapStudioImageSets, studioImageFields, studioImageSet, type StudioImageFields } from './studio-image-selection.ts'

import { studioLocale } from './studio-description.ts'

const IMAGE_BYTES = 1024 * 1024
const IMAGE_SIDE = 4096
const formats = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const
type Format = keyof typeof formats
type ImageProblem = { file: string; reason: string; path?: string; tooLarge?: boolean }
type Dimensions = { width: number; height: number }
export type StudioBitmap = Dimensions & { bytes: Uint8Array<ArrayBuffer>; format: Format; mime: typeof formats[Format] }

const formatFor = (path: string): Format | undefined => {
  const ext = path.split('.').at(-1)?.toLowerCase()
  if (!path.includes('.') || !ext) return undefined
  if (ext === 'jpg') return 'jpeg'
  return Object.hasOwn(formats, ext) ? ext as Format : undefined
}

export function studioImageDeclarations(manifest: unknown, safePath: (file: string) => boolean) {
  const sets: StudioImageFields<string> = {}
  const paths = new Set<string>()
  const problems: ImageProblem[] = []
  let config: Record<string, unknown> | undefined
  if (typeof manifest === 'string') {
    let data: unknown
    try { data = JSON.parse(manifest) } catch {
      problems.push({ file: 'package.json', path: 'package.json', reason: 'package.json: invalid JSON' })
      return { sets, paths, problems }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      problems.push({ file: 'package.json', path: 'package.json', reason: 'package.json: expected a JSON object' })
      return { sets, paths, problems }
    }
    const wildcrane = (data as Record<string, unknown>).wildcrane
    if (wildcrane !== undefined) {
      if (!wildcrane || typeof wildcrane !== 'object' || Array.isArray(wildcrane)) {
        problems.push({ file: 'package.json', path: 'wildcrane', reason: 'wildcrane: expected an object' })
        return { sets, paths, problems }
      }
      config = wildcrane as Record<string, unknown>
    }
  }
  for (const field of studioImageFields) {
    const value = config?.[field]
    if (value === undefined) continue
    const fieldPath = 'wildcrane.' + field
    const fail = (path: string, reason: string) => problems.push({ file: 'package.json', path, reason: path + ': ' + reason })
    const checkPath = (file: unknown, path: string): file is string => {
      if (typeof file === 'string' && safePath(file) && formatFor(file)) {
        paths.add(file)
        return true
      }
      fail(path, 'expected a relative PNG, JPEG, or WebP file path inside the Studio')
      return false
    }
    if (typeof value === 'string') {
      if (checkPath(value, fieldPath)) sets[field] = { default: value }
      continue
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
      fail(fieldPath, 'expected a file path or a nonempty map of language tags to paths')
      continue
    }
    const localized: Record<string, string> = Object.create(null)
    const seen = new Set<string>()
    const start = problems.length
    for (const [locale, file] of Object.entries(value)) {
      const path = fieldPath + '.' + locale
      const tag = studioLocale(locale)
      if (!tag || seen.has(tag)) {
        fail(path, 'expected a unique BCP 47 language tag')
        continue
      }
      seen.add(tag)
      if (checkPath(file, path)) localized[tag] = file
    }
    if (start === problems.length) sets[field] = studioImageSet(localized)
  }
  return { sets, paths, problems }
}

export function studioImagePrefix(file: string) {
  const format = formatFor(file)
  return format ? 'data:' + formats[format] + ';base64,' : undefined
}

const base64 = /^[A-Za-z0-9+/]*={0,2}$/

export function studioBase64Bytes(data: string): Uint8Array<ArrayBuffer> | undefined {
  if (data.length % 4 || !base64.test(data)) return undefined
  const raw = atob(data)
  if (btoa(raw) === data) return Uint8Array.from(raw, char => char.charCodeAt(0))
}

function png(view: DataView): Dimensions | undefined {
  if (view.byteLength < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return
  let imageData = 0
  for (let at = 33; at + 12 <= view.byteLength;) {
    const size = view.getUint32(at)
    const chunk = view.getUint32(at + 4)
    at += size + 12
    if (at > view.byteLength) return
    if (chunk === 0x49444154) imageData += size // IDAT
    if (chunk === 0x49454e44 && size === 0 && imageData && at === view.byteLength) { // IEND
      return { width: view.getUint32(16), height: view.getUint32(20) }
    }
  }
}

function jpeg(view: DataView): Dimensions | undefined {
  if (view.byteLength < 16 || view.getUint16(0) !== 0xffd8) return
  let dimensions: Dimensions | undefined
  for (let at = 2; at + 4 <= view.byteLength;) {
    if (view.getUint8(at++) !== 0xff) return
    while (at < view.byteLength && view.getUint8(at) === 0xff) at++
    if (at + 3 > view.byteLength) return
    const marker = view.getUint8(at++)
    const size = view.getUint16(at)
    if (size < 2 || at + size > view.byteLength) return
    if (marker === 0xda) { // SOS
      if (!dimensions || size < 8) return
      for (let end = at + size; end + 1 < view.byteLength; end++) {
        if (view.getUint16(end) === 0xffd9) return dimensions
      }
      return
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size < 11 || size !== 8 + 3 * view.getUint8(at + 7)) return
      dimensions = { width: view.getUint16(at + 5), height: view.getUint16(at + 3) }
    }
    at += size
  }
}

function webp(view: DataView): Dimensions | undefined {
  if (view.byteLength < 26 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 ||
      view.getUint32(4, true) + 8 !== view.byteLength) return
  let canvas: Dimensions | undefined
  let image: Dimensions | undefined
  let animation = false
  let frame = false
  const uint24 = (at: number) => view.getUint16(at, true) + (view.getUint8(at + 2) << 16)
  const bitstream = (chunk: number, data: number, size: number) => {
    if (chunk === 0x5650384c && size > 5 && view.getUint8(data) === 0x2f) { // VP8L
      const bits = view.getUint32(data + 1, true)
      if (!(bits >>> 29)) return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (chunk === 0x56503820 && size > 10 && uint24(data + 3) === 0x2a019d && !(view.getUint8(data) & 1)) { // VP8
      return { width: view.getUint16(data + 6, true) & 0x3fff, height: view.getUint16(data + 8, true) & 0x3fff }
    }
  }
  for (let at = 12; at + 8 <= view.byteLength;) {
    const chunk = view.getUint32(at)
    const size = view.getUint32(at + 4, true)
    const data = at + 8
    const end = data + size + (size % 2)
    if (end > view.byteLength) return
    if (chunk === 0x56503858 && at === 12 && size === 10) { // VP8X
      canvas = { width: uint24(data + 4) + 1, height: uint24(data + 7) + 1 }
      animation = Boolean(view.getUint8(data) & 2)
    } else if (chunk === 0x414e4d46 && animation && canvas && size > 24) { // ANMF
      const x = uint24(data) * 2, y = uint24(data + 3) * 2
      const width = uint24(data + 6) + 1, height = uint24(data + 9) + 1
      if (x + width > canvas.width || y + height > canvas.height) return
      let inner = data + 16
      if (view.getUint32(inner) === 0x414c5048) { // ALPH
        const alpha = view.getUint32(inner + 4, true)
        inner += 8 + alpha + (alpha % 2)
      }
      if (inner + 8 > data + size) return
      const frameSize = view.getUint32(inner + 4, true)
      if (inner + 8 + frameSize > data + size) return
      const bitmap = bitstream(view.getUint32(inner), inner + 8, frameSize)
      if (bitmap?.width !== width || bitmap.height !== height) return
      frame = true
    } else {
      image = bitstream(chunk, data, size) ?? image
    }
    if (end === view.byteLength) {
      if (animation) return frame && !image ? canvas : undefined
      if (image && (!canvas || canvas.width === image.width && canvas.height === image.height)) return image
    }
    at = end
  }
}

export function readStudioImages(files: Record<string, unknown>, safePath: (file: string) => boolean) {
  const { sets, paths, problems } = studioImageDeclarations(files['package.json'], safePath)
  const bitmaps = new Map<string, StudioBitmap>()
  for (const file of paths) {
    const fail = (reason: string, tooLarge = false) => problems.push({ file, reason, ...(tooLarge ? { tooLarge } : {}) })
    const source = Object.hasOwn(files, file) ? files[file] : undefined
    const format = formatFor(file)!
    const prefix = studioImagePrefix(file)!
    if (source === undefined) { fail('declared image file is missing'); continue }
    if (typeof source !== 'string' || !source.startsWith(prefix)) {
      fail('expected a base64 ' + formats[format] + ' image')
      continue
    }
    const data = source.slice(prefix.length)
    const byteLength = data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
    if (byteLength > IMAGE_BYTES) { fail('image exceeds 1 MiB', true); continue }
    const bytes = studioBase64Bytes(data)
    const dimensions = bytes && { png, jpeg, webp }[format](new DataView(bytes.buffer))
    if (!bytes || !dimensions?.width || !dimensions.height) { fail('invalid ' + format.toUpperCase() + ' bitmap'); continue }
    if (dimensions.width > IMAGE_SIDE || dimensions.height > IMAGE_SIDE) {
      fail('image dimensions exceed 4,096 pixels per side')
      continue
    }
    bitmaps.set(file, { ...dimensions, bytes, format, mime: formats[format] })
  }
  return { sets: problems.length ? {} : mapStudioImageSets(sets, file => bitmaps.get(file)!), bitmaps, problems }
}
