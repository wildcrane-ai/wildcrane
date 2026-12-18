import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { imageMime } from './shared/reply-parts'
import { POSTER_BYTES, POSTER_SIZE_ERROR } from './shared/template-poster'

export const POSTER_MAX_WIDTH = 960
export const POSTER_WEBP_QUALITY = 80

export type PreparedPoster =
  | { ok: true; bytes: Buffer; filename: string; compressed: boolean }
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

  const encoded = encodeWebp(filePath, imageWidth(original, mime))
  if (encoded) {
    if (encoded.length > POSTER_BYTES) {
      return {
        ok: false,
        message: `${name} is still ${formatKiB(encoded.length)} after WebP compression. ${POSTER_SIZE_ERROR}`,
      }
    }
    return { ok: true, bytes: encoded, filename: replaceExt(name, '.webp'), compressed: true }
  }

  if (original.length <= POSTER_BYTES) {
    return { ok: true, bytes: original, filename: name, compressed: false }
  }
  return {
    ok: false,
    message: `Could not compress ${name} (${formatKiB(original.length)}) because neither cwebp nor ffmpeg (with libwebp) is available. Install cwebp or provide an image at most 200 KiB.`,
  }
}

function encodeWebp(filePath: string, width: number | undefined): Buffer | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-poster-'))
  const outPath = path.join(dir, 'cover.webp')
  try {
    const cwebpArgs = ['-q', String(POSTER_WEBP_QUALITY)]
    if (width !== undefined && width > POSTER_MAX_WIDTH) cwebpArgs.push('-resize', String(POSTER_MAX_WIDTH), '0')
    cwebpArgs.push(filePath, '-o', outPath)
    if (runEncoder('cwebp', cwebpArgs, outPath)) return fs.readFileSync(outPath)

    const ffmpegArgs = [
      '-y', '-i', filePath,
      '-vf', `scale='min(${POSTER_MAX_WIDTH},iw)':-1`,
      '-frames:v', '1',
      '-c:v', 'libwebp',
      '-q:v', String(POSTER_WEBP_QUALITY),
      outPath,
    ]
    if (runEncoder('ffmpeg', ffmpegArgs, outPath)) return fs.readFileSync(outPath)
    return null
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function runEncoder(command: string, args: string[], outPath: string): boolean {
  fs.rmSync(outPath, { force: true })
  const res = spawnSync(command, args, { stdio: 'pipe' })
  if (res.error || res.status !== 0) return false
  const stat = fs.statSync(outPath, { throwIfNoEntry: false })
  return Boolean(stat?.isFile() && stat.size > 0)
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

function replaceExt(filename: string, ext: string): string {
  const current = path.extname(filename)
  return current ? `${filename.slice(0, -current.length)}${ext}` : `${filename}${ext}`
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`
}
