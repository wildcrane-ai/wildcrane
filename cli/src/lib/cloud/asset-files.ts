import { createHash } from 'node:crypto'
import fs, { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import path from 'node:path'

import { officeExtension, OFFICE_TYPES } from '../../../../preview-components/src/internal/document'
import { TYPES } from '../../../../preview-components/src/internal/references'
import { isBlockedProjectRelPath, isTaskAssetPath } from '../../../../preview-components/src/internal/task-assets'
import { isBlockedBoardRelPath } from '../../../../shared/gateway-protocol'
import { assertBoardStatePath, projectStateDir, realPathOf, runnerBoardRoot, stateRootOf } from '../machine/project'
import { FAST_HASH_THRESHOLD } from '../shared/file-limits'

const FAST_SAMPLE_BYTES = 64 * 1024

/** Full streaming SHA-256 digest of file bytes. */
export async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** Fast local fingerprint: full SHA-256 <= 32 MiB; sampled mtime-based digest > 32 MiB (< 2 ms). */
export async function fastFileFingerprint(file: string, knownStat?: { size: number; mtimeMs: number }): Promise<string> {
  const info = knownStat ?? await stat(file)
  if (info.size <= FAST_HASH_THRESHOLD) return fileSha256(file)
  const handle = await open(file, 'r')
  try {
    const sampleLen = FAST_SAMPLE_BYTES
    const buf = Buffer.allocUnsafe(sampleLen)
    const readSlice = async (offset: number) => {
      const { bytesRead } = await handle.read(buf, 0, sampleLen, offset)
      return Buffer.from(buf.subarray(0, bytesRead))
    }
    const midOffset = Math.max(0, Math.floor((info.size - sampleLen) / 2))
    const tailOffset = Math.max(0, info.size - sampleLen)
    const head = await readSlice(0)
    const mid = await readSlice(midOffset)
    const tail = await readSlice(tailOffset)
    const hash = createHash('sha256')
    hash.update(`v1:fast:${info.size}:${info.mtimeMs}:`)
    hash.update(head)
    hash.update(mid)
    hash.update(tail)
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

/** Synchronous twin of `fastFileFingerprint` for atomic snapshot pointer metadata. */
export function fastFileFingerprintSync(file: string, knownStat?: { size: number; mtimeMs: number }): string {
  const info = knownStat ?? fs.statSync(file)
  const fd = fs.openSync(file, 'r')
  try {
    if (info.size <= FAST_HASH_THRESHOLD) {
      const hash = createHash('sha256')
      const buf = Buffer.allocUnsafe(FAST_SAMPLE_BYTES)
      let pos = 0
      for (;;) {
        const bytesRead = fs.readSync(fd, buf, 0, FAST_SAMPLE_BYTES, pos)
        if (bytesRead <= 0) break
        hash.update(buf.subarray(0, bytesRead))
        pos += bytesRead
      }
      return hash.digest('hex')
    }
    const sampleLen = FAST_SAMPLE_BYTES
    const buf = Buffer.allocUnsafe(sampleLen)
    const readSlice = (offset: number) => {
      const bytesRead = fs.readSync(fd, buf, 0, sampleLen, offset)
      return Buffer.from(buf.subarray(0, bytesRead))
    }
    const midOffset = Math.max(0, Math.floor((info.size - sampleLen) / 2))
    const tailOffset = Math.max(0, info.size - sampleLen)
    const head = readSlice(0)
    const mid = readSlice(midOffset)
    const tail = readSlice(tailOffset)
    const hash = createHash('sha256')
    hash.update(`v1:fast:${info.size}:${info.mtimeMs}:`)
    hash.update(head)
    hash.update(mid)
    hash.update(tail)
    return hash.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

export function contentType(file: string) {
  const ext = path.extname(file).toLowerCase()
  const office = officeExtension(file)
  const type = office ? OFFICE_TYPES[office] : TYPES[ext]
  return type ?? ({
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.wasm': 'application/wasm',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.vtt': 'text/vtt',
  } as Record<string, string>)[ext] ?? 'application/octet-stream'
}

export function localPathOfAsset(ws: { board: string; number: number | null }, name: string): string | null {
  if (!isTaskAssetPath(name)) return null
  const i = name.indexOf('/')
  if (name.startsWith('tools/')) return null
  const relative = name.slice(i + 1)
  if (name.startsWith('project/')) {
    if (isBlockedProjectRelPath(relative)) throw new Error('Asset paths cannot access restricted project files.')
    const projectRoot = realPathOf(runnerBoardRoot(ws.board) ?? stateRootOf(ws.board))
    const file = path.join(projectRoot, relative)
    if (!file.startsWith(projectRoot + path.sep)) throw new Error('Asset paths cannot escape the project directory.')
    if (realPathOf(file) !== file) throw new Error('Asset paths cannot follow symbolic links.')
    return file
  }
  const state = projectStateDir(ws.board)
  const root = name.startsWith('files/')
    ? path.join(realPathOf(state), 'assets', String(ws.number))
    : realPathOf(ws.board)
  if (name.startsWith('files/') && ws.number === null) return null
  if (name.startsWith('board/') && isBlockedBoardRelPath(relative)) {
    throw new Error('Asset paths cannot use board state files.')
  }
  const file = path.join(root, relative)
  assertBoardStatePath(file, state, ws.number)
  if (realPathOf(file) !== file) throw new Error('Asset paths cannot follow symbolic links.')
  return file
}
