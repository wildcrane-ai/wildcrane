// On-demand lightweight image preview downsampling for remote tunnel requests.
// Reuses system ffmpeg (preferring libwebp) or macOS sips with a local disk LRU cache,
// falling back silently to the original image when tools are missing or savings are negligible.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat, utimes, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { GATEWAY_IMAGE_PREVIEW_MIN_BYTES, isPreviewableRasterPath } from '../../shared/gateway-protocol'
import { runnerHome } from './home'

const execFileAsync = promisify(execFile)

export const IMAGE_PREVIEW_MAX_EDGE = 1600
const IMAGE_PREVIEW_MAX_SOURCE_BYTES = 64 * 1024 * 1024
const IMAGE_PREVIEW_CACHE_MAX_BYTES = 256 * 1024 * 1024
const IMAGE_PREVIEW_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const IMAGE_PREVIEW_SAVINGS_RATIO = 0.92
const MAX_CONCURRENT_TRANSFORMS = 2
const HEADER_READ_BYTES = 64 * 1024
const MAX_MEM_CACHE = 512

type PreviewFormat = { ext: '.webp' | '.jpg' | '.png'; contentType: string }
const FORMATS: readonly PreviewFormat[] = [
  { ext: '.webp', contentType: 'image/webp' },
  { ext: '.jpg', contentType: 'image/jpeg' },
  { ext: '.png', contentType: 'image/png' },
]

export interface ImagePreviewResult {
  file: FileHandle
  size: number
  contentType: string
}

interface ImageHeaderInfo {
  animated: boolean
  hasAlpha: boolean
  width: number
  height: number
}

interface ImageTools {
  ffmpeg: boolean
  ffmpegWebp: boolean
  sips: boolean
}

export interface ImagePreviewTestOverrides {
  cacheDir?: string
  minBytes?: number
  tools?: ImageTools
  transform?: (input: string, output: string, format: PreviewFormat['ext'], maxEdge: number) => Promise<void>
}

let testOverrides: ImagePreviewTestOverrides | null = null
let toolCache: { at: number; tools: ImageTools } | null = null
let lastEvictionAt = 0
let activeTransforms = 0
const transformWaiters: Array<() => void> = []
const inFlight = new Map<string, Promise<{ path: string; contentType: string } | null>>()
const formatIndex = new Map<string, PreviewFormat>()
const skipIndex = new Map<string, true>()

export function setImagePreviewTestOverrides(overrides: ImagePreviewTestOverrides | null): void {
  testOverrides = overrides
  toolCache = null
}

export function clearImagePreviewCacheState(): void {
  inFlight.clear()
  formatIndex.clear()
  skipIndex.clear()
  toolCache = null
  lastEvictionAt = 0
}

function cacheRoot(): string {
  return testOverrides?.cacheDir ?? path.join(runnerHome(), 'cache', 'image-preview')
}

function rememberFormat(digest: string, format: PreviewFormat): void {
  if (formatIndex.has(digest)) formatIndex.delete(digest)
  else if (formatIndex.size >= MAX_MEM_CACHE) formatIndex.delete(formatIndex.keys().next().value!)
  formatIndex.set(digest, format)
}

function rememberSkip(digest: string): void {
  if (skipIndex.has(digest)) skipIndex.delete(digest)
  else if (skipIndex.size >= MAX_MEM_CACHE) skipIndex.delete(skipIndex.keys().next().value!)
  skipIndex.set(digest, true)
}

async function acquireSlot(): Promise<void> {
  if (activeTransforms < MAX_CONCURRENT_TRANSFORMS) {
    activeTransforms++
    return
  }
  await new Promise<void>(resolve => transformWaiters.push(resolve))
}

function releaseSlot(): void {
  const next = transformWaiters.shift()
  if (next) next()
  else activeTransforms = Math.max(0, activeTransforms - 1)
}

async function detectImageTools(): Promise<ImageTools> {
  if (testOverrides?.tools) return testOverrides.tools
  const now = Date.now()
  if (toolCache && now - toolCache.at < 60_000) return toolCache.tools

  const [ffmpegEncoders, sipsOk] = await Promise.all([
    execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 5_000 }).then(r => r.stdout, () => null),
    process.platform === 'darwin'
      ? execFileAsync('sips', ['--version'], { timeout: 3_000 }).then(() => true, () => fs.existsSync('/usr/bin/sips'))
      : Promise.resolve(false),
  ])

  const tools: ImageTools = {
    ffmpeg: ffmpegEncoders !== null,
    ffmpegWebp: ffmpegEncoders !== null && /\blibwebp\b/.test(ffmpegEncoders),
    sips: sipsOk,
  }
  toolCache = { at: now, tools }
  return tools
}

function inspectPngHeader(buf: Buffer): ImageHeaderInfo | null {
  if (buf.byteLength < 29) return null
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  const colorType = buf[25]!
  let hasAlpha = colorType === 4 || colorType === 6
  let animated = false
  let offset = 8
  while (offset + 8 <= buf.byteLength) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    if (type === 'acTL') animated = true
    if (type === 'tRNS') hasAlpha = true
    if (type === 'IDAT' || type === 'IEND') break
    offset += 12 + length
  }
  return { animated, hasAlpha, width, height }
}

function inspectWebpHeader(buf: Buffer): ImageHeaderInfo | null {
  if (buf.byteLength < 30) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null
  const chunk = buf.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    const flags = buf[20]!
    const animated = (flags & 0x02) !== 0
    const hasAlpha = (flags & 0x10) !== 0
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16))
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16))
    return { animated, hasAlpha, width, height }
  }
  if (chunk === 'VP8L' && buf.byteLength >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return { animated: false, hasAlpha: true, width, height }
  }
  if (chunk === 'VP8 ' && buf.byteLength >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff
    const height = buf.readUInt16LE(28) & 0x3fff
    return { animated: false, hasAlpha: false, width, height }
  }
  return { animated: buf.includes(Buffer.from('ANIM')), hasAlpha: true, width: 0, height: 0 }
}

function inspectJpegHeader(buf: Buffer): ImageHeaderInfo | null {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let offset = 2
  while (offset + 4 < buf.byteLength) {
    if (buf[offset] !== 0xff) break
    while (offset < buf.byteLength && buf[offset] === 0xff) offset++
    if (offset >= buf.byteLength) break
    const marker = buf[offset++]!
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > buf.byteLength) break
    const length = buf.readUInt16BE(offset)
    if (length < 2) break
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    if (isSof && offset + 7 <= buf.byteLength) {
      const height = buf.readUInt16BE(offset + 3)
      const width = buf.readUInt16BE(offset + 5)
      return { animated: false, hasAlpha: false, width, height }
    }
    offset += length
  }
  return { animated: false, hasAlpha: false, width: 0, height: 0 }
}

async function inspectImageHeader(realFile: string): Promise<ImageHeaderInfo> {
  let handle: FileHandle | null = null
  try {
    handle = await open(realFile, fs.constants.O_RDONLY)
    const buf = Buffer.allocUnsafe(HEADER_READ_BYTES)
    const { bytesRead } = await handle.read(buf, 0, HEADER_READ_BYTES, 0)
    const slice = buf.subarray(0, bytesRead)
    return inspectPngHeader(slice)
      ?? inspectWebpHeader(slice)
      ?? inspectJpegHeader(slice)
      ?? { animated: false, hasAlpha: false, width: 0, height: 0 }
  } catch {
    return { animated: false, hasAlpha: false, width: 0, height: 0 }
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

async function openCachedFile(filePath: string, contentType: string): Promise<ImagePreviewResult | null> {
  let handle: FileHandle | null = null
  try {
    handle = await open(filePath, fs.constants.O_RDONLY)
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) {
      await handle.close().catch(() => {})
      return null
    }
    const now = new Date()
    void utimes(filePath, now, now).catch(() => {})
    return { file: handle, size: info.size, contentType }
  } catch {
    if (handle) await handle.close().catch(() => {})
    return null
  }
}

async function openExistingCached(root: string, digest: string): Promise<ImagePreviewResult | null> {
  const known = formatIndex.get(digest)
  if (known) {
    const hit = await openCachedFile(path.join(root, `${digest}${known.ext}`), known.contentType)
    if (hit) return hit
    formatIndex.delete(digest)
  }
  for (const fmt of FORMATS) {
    const hit = await openCachedFile(path.join(root, `${digest}${fmt.ext}`), fmt.contentType)
    if (hit) {
      rememberFormat(digest, fmt)
      return hit
    }
  }
  return null
}

async function evictCacheIfNeeded(): Promise<void> {
  const now = Date.now()
  if (now - lastEvictionAt < 60_000) return
  lastEvictionAt = now
  const root = cacheRoot()
  let items: fs.Dirent[]
  try {
    items = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  const files: Array<{ file: string; size: number; mtimeMs: number }> = []
  let total = 0
  for (const item of items) {
    if (!item.isFile() || item.name.startsWith('.')) continue
    const full = path.join(root, item.name)
    try {
      const info = await stat(full)
      if (now - info.mtimeMs > IMAGE_PREVIEW_CACHE_TTL_MS) {
        await rm(full, { force: true }).catch(() => {})
        continue
      }
      total += info.size
      files.push({ file: full, size: info.size, mtimeMs: info.mtimeMs })
    } catch { /* ignore */ }
  }
  if (total <= IMAGE_PREVIEW_CACHE_MAX_BYTES) return
  files.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const entry of files) {
    if (total <= IMAGE_PREVIEW_CACHE_MAX_BYTES) break
    await rm(entry.file, { force: true }).catch(() => {})
    total -= entry.size
  }
}

async function runImageTransform(
  input: string,
  output: string,
  target: PreviewFormat,
  tools: ImageTools,
  info: ImageHeaderInfo,
): Promise<void> {
  if (testOverrides?.transform) {
    await testOverrides.transform(input, output, target.ext, IMAGE_PREVIEW_MAX_EDGE)
    return
  }
  const scaleFilter = `scale='min(${IMAGE_PREVIEW_MAX_EDGE},iw)':'min(${IMAGE_PREVIEW_MAX_EDGE},ih)':force_original_aspect_ratio=decrease`

  if (target.ext === '.webp' && tools.ffmpegWebp) {
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-frames:v', '1',
      '-vf', scaleFilter,
      '-c:v', 'libwebp',
      '-quality', '82',
      '-compression_level', '4',
      output,
    ], { timeout: 12_000 })
    return
  }

  if (tools.sips) {
    const needsResize = info.width > IMAGE_PREVIEW_MAX_EDGE || info.height > IMAGE_PREVIEW_MAX_EDGE
    const args: string[] = []
    if (needsResize) args.push('-Z', String(IMAGE_PREVIEW_MAX_EDGE))
    if (target.ext === '.jpg') {
      args.push('-s', 'format', 'jpeg', '-s', 'formatOptions', '82')
    } else {
      args.push('-s', 'format', 'png')
    }
    args.push(input, '--out', output)
    await execFileAsync('sips', args, { timeout: 12_000 })
    return
  }

  if (tools.ffmpeg) {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-frames:v', '1',
      '-vf', scaleFilter,
      ...(target.ext === '.jpg' ? ['-q:v', '4'] : []),
      output,
    ]
    await execFileAsync('ffmpeg', args, { timeout: 12_000 })
    return
  }

  throw new Error('No image preview encoder available.')
}

function chooseTargetFormat(tools: ImageTools, info: ImageHeaderInfo): PreviewFormat | null {
  if (tools.ffmpegWebp) return FORMATS[0]!
  if (!tools.sips && !tools.ffmpeg) return null
  if (!info.hasAlpha) return FORMATS[1]!
  // Only downscale alpha PNG/WebP when dimensions actually exceed the max edge.
  if (info.width > IMAGE_PREVIEW_MAX_EDGE || info.height > IMAGE_PREVIEW_MAX_EDGE) return FORMATS[2]!
  return null
}

/** Generate or open a cached lightweight preview variant; returns null to fall back to the original image. */
export async function openImagePreview(
  realFile: string,
  digest: string,
  originalSize: number,
  signal?: AbortSignal,
): Promise<ImagePreviewResult | null> {
  const minBytes = testOverrides?.minBytes ?? GATEWAY_IMAGE_PREVIEW_MIN_BYTES
  if (!isPreviewableRasterPath(realFile)) return null
  if (originalSize <= minBytes || originalSize > IMAGE_PREVIEW_MAX_SOURCE_BYTES) return null
  if (skipIndex.has(digest)) return null

  const root = cacheRoot()
  const cached = await openExistingCached(root, digest)
  if (cached) return cached

  let job = inFlight.get(digest)
  if (!job) {
    job = (async () => {
      const tools = await detectImageTools()
      if (!tools.ffmpeg && !tools.sips) return null

      const info = await inspectImageHeader(realFile)
      if (info.animated) {
        rememberSkip(digest)
        return null
      }
      const target = chooseTargetFormat(tools, info)
      if (!target) {
        rememberSkip(digest)
        return null
      }

      await acquireSlot()
      try {
        await mkdir(root, { recursive: true })
        const outPath = path.join(root, `${digest}${target.ext}`)
        const tmpPath = path.join(root, `.${digest}.${randomUUID().slice(0, 8)}${target.ext}`)
        try {
          await runImageTransform(realFile, tmpPath, target, tools, info)
          const outStat = await stat(tmpPath)
          if (!outStat.isFile() || outStat.size === 0 || outStat.size >= originalSize * IMAGE_PREVIEW_SAVINGS_RATIO) {
            rememberSkip(digest)
            return null
          }
          await rename(tmpPath, outPath)
          rememberFormat(digest, target)
          void evictCacheIfNeeded()
          return { path: outPath, contentType: target.contentType }
        } finally {
          await rm(tmpPath, { force: true }).catch(() => {})
        }
      } catch {
        return null
      } finally {
        releaseSlot()
      }
    })().finally(() => {
      if (inFlight.get(digest) === job) inFlight.delete(digest)
    })
    job.catch(() => {})
    inFlight.set(digest, job)
  }

  if (signal?.aborted) return null
  const result = await new Promise<{ path: string; contentType: string } | null>((resolve) => {
    let done = false
    const finish = (value: { path: string; contentType: string } | null) => {
      if (done) return
      done = true
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => finish(null)
    signal?.addEventListener('abort', onAbort, { once: true })
    job!.then(finish, () => finish(null))
  })

  if (!result) return null
  return openCachedFile(result.path, result.contentType)
}
