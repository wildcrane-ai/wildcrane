import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { imageMime } from './shared/reply-parts'
import { POSTER_BYTES, POSTER_SIZE_ERROR } from './shared/template-poster'

export const POSTER_MAX_WIDTH = 960
export const POSTER_WEBP_QUALITY = 80
export const EVIDENCE_MAX_WIDTH = 1920
export const EVIDENCE_WEBP_QUALITY = 85
export const EVIDENCE_WEBP_COMPRESS_MIN_BYTES = 512 * 1024
export const EVIDENCE_MAX_COUNT = 10
export const EVIDENCE_MAX_BYTES = 20 * 1024 * 1024

export type PreparedPoster =
  | { ok: true; bytes: Buffer; filename: string; compressed: boolean }
  | { ok: false; message: string }

export type EncodeFailureReason = 'no-encoder' | 'encode-failed'

export interface PreparedEvidenceFile {
  bytes: Buffer
  filename: string
  originalName: string
  compressed: boolean
  fallbackReason?: EncodeFailureReason
}

export type PreparedEvidenceBatch =
  | { ok: true; files: PreparedEvidenceFile[]; totalBytes: number }
  | { ok: false; message: string }

/** Compress a template cover/poster image to WebP in a temp directory without modifying the source file. */
export function prepareTemplatePoster(filePath: string, opts?: { name?: string }): PreparedPoster {
  const name = opts?.name ?? path.basename(filePath)
  const original = fs.readFileSync(filePath)
  if (original.length === 0) return { ok: false, message: POSTER_SIZE_ERROR }

  const mime = imageMime(original)
  const ext = path.extname(name).toLowerCase()
  if (!mime) {
    return original.length > POSTER_BYTES
      ? { ok: false, message: POSTER_SIZE_ERROR }
      : { ok: true, bytes: original, filename: name, compressed: false }
  }
  if (mime === 'image/gif' || ext === '.gif') {
    return original.length > POSTER_BYTES
      ? { ok: false, message: POSTER_SIZE_ERROR }
      : { ok: true, bytes: original, filename: name, compressed: false }
  }
  if (mime === 'image/webp' && ext === '.webp' && original.length <= POSTER_BYTES) {
    return { ok: true, bytes: original, filename: name, compressed: false }
  }

  const encoded = encodeWebp(filePath, imageWidth(original, mime), {
    maxWidth: POSTER_MAX_WIDTH,
    quality: POSTER_WEBP_QUALITY,
    prefix: 'wildcrane-poster-',
  })
  if (encoded.ok) {
    if (encoded.bytes.length > POSTER_BYTES) {
      return {
        ok: false,
        message: `${name} is still ${formatKiB(encoded.bytes.length)} after WebP compression. ${POSTER_SIZE_ERROR}`,
      }
    }
    return { ok: true, bytes: encoded.bytes, filename: replaceExt(name, '.webp'), compressed: true }
  }

  if (original.length <= POSTER_BYTES) {
    return { ok: true, bytes: original, filename: name, compressed: false }
  }
  return {
    ok: false,
    message: `Could not compress ${name} (${formatKiB(original.length)}) because neither cwebp nor ffmpeg (with libwebp) is available. Install cwebp or provide an image at most 200 KiB.`,
  }
}

/** Compress a static evidence image to high-quality WebP in a temp directory without modifying the source file. */
export function prepareTemplateEvidence(filePath: string, opts?: { name?: string }): PreparedEvidenceFile {
  const name = opts?.name ?? path.basename(filePath)
  const original = fs.readFileSync(filePath)
  if (original.length === 0) return { bytes: original, filename: name, originalName: name, compressed: false }

  const mime = imageMime(original)
  const ext = path.extname(name).toLowerCase()
  if (!mime || mime === 'image/gif' || ext === '.gif') {
    return { bytes: original, filename: name, originalName: name, compressed: false }
  }
  if ((mime === 'image/webp' && isAnimatedWebp(original)) || (mime === 'image/png' && isAnimatedPng(original))) {
    return { bytes: original, filename: name, originalName: name, compressed: false }
  }

  const width = imageWidth(original, mime)
  if (
    mime === 'image/webp'
    && ext === '.webp'
    && original.length <= EVIDENCE_WEBP_COMPRESS_MIN_BYTES
    && (width === undefined || width <= EVIDENCE_MAX_WIDTH)
  ) {
    return { bytes: original, filename: name, originalName: name, compressed: false }
  }

  const encoded = encodeWebp(filePath, width, {
    maxWidth: EVIDENCE_MAX_WIDTH,
    quality: EVIDENCE_WEBP_QUALITY,
    prefix: 'wildcrane-evidence-',
  })
  if (encoded.ok) {
    if (encoded.bytes.length < original.length) {
      return { bytes: encoded.bytes, filename: replaceExt(name, '.webp'), originalName: name, compressed: true }
    }
    return { bytes: original, filename: name, originalName: name, compressed: false }
  }
  return { bytes: original, filename: name, originalName: name, compressed: false, fallbackReason: encoded.reason }
}

/** Prepare all --evidence files: compress static images, resolve post-conversion name collisions, and enforce limits. */
export function prepareTemplateEvidenceBatch(filePaths: string[]): PreparedEvidenceBatch {
  if (filePaths.length === 0) return { ok: true, files: [], totalBytes: 0 }
  if (filePaths.length > EVIDENCE_MAX_COUNT) {
    return {
      ok: false,
      message: `Too many evidence files (${filePaths.length}): at most ${EVIDENCE_MAX_COUNT} files and ${EVIDENCE_MAX_BYTES / (1024 * 1024)} MB.`,
    }
  }
  const seenOriginal = new Set<string>()
  for (const filePath of filePaths) {
    const base = path.basename(filePath)
    if (seenOriginal.has(base)) {
      return { ok: false, message: `"${base}" is passed more than once via --evidence.` }
    }
    seenOriginal.add(base)
  }

  const items = filePaths.map((filePath) => prepareTemplateEvidence(filePath))

  // Reserve unchanged names first so converted files never displace an existing original name.
  const usedLower = new Set<string>()
  for (const item of items) {
    if (item.filename === item.originalName) usedLower.add(item.filename.toLowerCase())
  }
  for (const item of items) {
    if (item.filename !== item.originalName) {
      item.filename = uniqueCaseInsensitiveName(item.filename, usedLower)
    }
  }

  const totalBytes = items.reduce((sum, item) => sum + item.bytes.length, 0)
  if (totalBytes > EVIDENCE_MAX_BYTES) {
    const noEncoder = items.filter((item) => item.fallbackReason === 'no-encoder').map((item) => item.originalName)
    if (noEncoder.length > 0) {
      return {
        ok: false,
        message: `Evidence files total ${formatMiB(totalBytes)}, exceeding the 20 MB limit. Could not compress ${noEncoder.join(', ')} because neither cwebp nor ffmpeg (with libwebp) is available. Install cwebp or reduce the evidence files to at most 20 MB.`,
      }
    }
    const failed = items.filter((item) => item.fallbackReason === 'encode-failed').map((item) => item.originalName)
    if (failed.length > 0) {
      return {
        ok: false,
        message: `Evidence files total ${formatMiB(totalBytes)}, exceeding the 20 MB limit. Could not compress ${failed.join(', ')} to WebP. Reduce or remove some evidence files to stay within 20 MB.`,
      }
    }
    const anyCompressed = items.some((item) => item.compressed)
    return {
      ok: false,
      message: anyCompressed
        ? `Evidence files total ${formatMiB(totalBytes)} after image compression, exceeding the 20 MB limit. Reduce or remove some evidence files to stay within 20 MB.`
        : `Evidence files total ${formatMiB(totalBytes)}, exceeding the 20 MB limit. Reduce or remove some evidence files to stay within 20 MB.`,
    }
  }
  return { ok: true, files: items, totalBytes }
}

type EncodeResult = { ok: true; bytes: Buffer } | { ok: false; reason: EncodeFailureReason }

function encodeWebp(
  filePath: string,
  width: number | undefined,
  opts: { maxWidth: number; quality: number; prefix: string },
): EncodeResult {
  const inputPath = path.resolve(filePath)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix))
  const outPath = path.join(dir, 'out.webp')
  try {
    const cwebpArgs = ['-q', String(opts.quality)]
    if (width !== undefined && width > opts.maxWidth) cwebpArgs.push('-resize', String(opts.maxWidth), '0')
    cwebpArgs.push(inputPath, '-o', outPath)
    const cwebp = runEncoder('cwebp', cwebpArgs, outPath)
    if (cwebp.ok) return { ok: true, bytes: fs.readFileSync(outPath) }

    const ffmpegArgs = [
      '-y', '-i', inputPath,
      '-vf', `scale='min(${opts.maxWidth},iw)':-1`,
      '-frames:v', '1',
      '-c:v', 'libwebp',
      '-q:v', String(opts.quality),
      outPath,
    ]
    const ffmpeg = runEncoder('ffmpeg', ffmpegArgs, outPath)
    if (ffmpeg.ok) return { ok: true, bytes: fs.readFileSync(outPath) }

    return { ok: false, reason: cwebp.unavailable && ffmpeg.unavailable ? 'no-encoder' : 'encode-failed' }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function runEncoder(command: string, args: string[], outPath: string): { ok: boolean; unavailable: boolean } {
  fs.rmSync(outPath, { force: true })
  const res = spawnSync(command, args, { stdio: 'pipe' })
  if (res.error) return { ok: false, unavailable: true }
  if (res.status !== 0) {
    const stderr = res.stderr ? res.stderr.toString('utf8') : ''
    const missingLibwebp = command === 'ffmpeg' && /unknown encoder ['"]?libwebp['"]?|encoder ['"]?libwebp['"]? not found/i.test(stderr)
    return { ok: false, unavailable: missingLibwebp }
  }
  const stat = fs.statSync(outPath, { throwIfNoEntry: false })
  return { ok: Boolean(stat?.isFile() && stat.size > 0), unavailable: false }
}

function isAnimatedWebp(bytes: Buffer): boolean {
  return bytes.length >= 21
    && bytes.toString('ascii', 12, 16) === 'VP8X'
    && (bytes[20]! & 0x02) !== 0
}

function isAnimatedPng(bytes: Buffer): boolean {
  let offset = 8
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (type === 'acTL') return true
    if (type === 'IDAT' || type === 'IEND') return false
    offset += 12 + length
  }
  return false
}

function imageWidth(bytes: Buffer, mime: string): number | undefined {
  if (mime === 'image/png' && bytes.length >= 24) return bytes.readUInt32BE(16)
  if (mime === 'image/jpeg') {
    let offset = 2
    while (offset < bytes.length - 1) {
      if (bytes[offset] !== 0xff) break
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset >= bytes.length) break
      const marker = bytes[offset]!
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset++
        continue
      }
      if (offset + 2 >= bytes.length) break
      const length = bytes.readUInt16BE(offset + 1)
      if (length < 2) break
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      if (isSof && offset + 8 <= bytes.length) return bytes.readUInt16BE(offset + 6)
      offset += 1 + length
    }
    return undefined
  }
  if (mime === 'image/webp' && bytes.length >= 30) {
    const chunk = bytes.toString('ascii', 12, 16)
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return bytes.readUInt16LE(26) & 0x3fff
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      return (bytes[21]! | ((bytes[22]! & 0x3f) << 8)) + 1
    }
    if (chunk === 'VP8X') {
      return (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1
    }
  }
  return undefined
}

function uniqueCaseInsensitiveName(preferred: string, usedLower: Set<string>): string {
  if (!usedLower.has(preferred.toLowerCase())) {
    usedLower.add(preferred.toLowerCase())
    return preferred
  }
  const ext = path.extname(preferred)
  const stem = ext ? preferred.slice(0, -ext.length) : preferred
  let i = 1
  while (usedLower.has(`${stem}-${i}${ext}`.toLowerCase())) i++
  const chosen = `${stem}-${i}${ext}`
  usedLower.add(chosen.toLowerCase())
  return chosen
}

function replaceExt(filename: string, ext: string): string {
  const current = path.extname(filename)
  return current ? `${filename.slice(0, -current.length)}${ext}` : `${filename}${ext}`
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`
}

function formatMiB(bytes: number): string {
  const rounded = Math.ceil((bytes / (1024 * 1024)) * 10) / 10
  return `${rounded.toFixed(1)} MB`
}
