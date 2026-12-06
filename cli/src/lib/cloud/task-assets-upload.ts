import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { AssetInput } from '../../../../preview-components/src/internal/asset-store'
import { officeExtension, OFFICE_TYPES } from '../../../../preview-components/src/internal/document'
import { TYPES, type Kind } from '../../../../preview-components/src/internal/references'
import type { TaskAssetRef } from '../../../../preview-components/src/internal/task-assets'
import type { ExecutionFailure } from '../agent/retry'
import { projectStateDir } from '../machine/project'
import fs from 'node:fs'
import path from 'node:path'

export type Assets = Record<string, TaskAssetRef>
type AssetProblem = { ok: false; error: string; code?: string; status?: number; failure?: ExecutionFailure }
type AssetCall<T> = { ok: true; value: T } | AssetProblem

export interface AssetRecord {
  assets: Record<string, { artifact: string; version: number; hash: string; localHash?: string; managed?: boolean; kind?: Kind; dependencies?: string[] }>
  pendingAssets?: Record<string, { artifact: string; hash: string; asset: AssetInput }>
}

export interface AssetApi {
  createUpload(artifact: string, type: string, size: number, sha256: string, derivation?: { id: string; lease: string }): Promise<AssetCall<{ id: string; reused?: boolean; url?: string; parts?: { count: number; size: number; url: string } }>>
  upload(url: string, bytes: Uint8Array, type: string): Promise<AssetCall<unknown>>
  completeUpload(url: string): Promise<AssetCall<unknown>>

}

interface AssetHooks {
  failed?(stage: 'create_artifact' | 'create_upload' | 'upload' | 'complete_upload' | 'commit_version', error: AssetProblem): void
}

const hashOf = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
export const bundleDigest = (entrypoint: string, entries: [string, string, string][]) =>
  hashOf(JSON.stringify([entrypoint, entries.sort(([a], [b]) => a.localeCompare(b))]))
export async function assetFileHash(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function assetsOf(text: string | null | undefined): Assets {
  try {
    const held = JSON.parse(text ?? '{}') as unknown
    return held && typeof held === 'object' && !Array.isArray(held) ? (held as Assets) : {}
  } catch {
    return {}
  }
}

export const assetsText = (assets: Assets) => `${JSON.stringify(Object.fromEntries(Object.entries(assets).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), null, 2)}\n`

type Sent = { bytes?: Uint8Array; file?: string; type: string }

export function contentType(file: string) {
  const ext = path.extname(file).toLowerCase()
  const office = officeExtension(file)
  const type = office ? OFFICE_TYPES[office] : TYPES[ext]
  return type ?? ({ '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.vtt': 'text/vtt' } as Record<string,string>)[ext] ?? 'application/octet-stream'
}

/** Why a preview cannot be drawn, with its paths as the card names them. */
export function undrawn(ws: { board: string; number: number | null }, reason: string): string {
  for (const [root, prefix] of [[path.join(projectStateDir(ws.board), 'assets', String(ws.number)), 'asset:'], [ws.board, '']]) {
    reason = reason.split(`file://${root}${path.sep}`).join(prefix).split(`${root}${path.sep}`).join(prefix)
  }
  return reason.replace(/ \(at [^)]*file:\/\/[^)]*\)$/, '').slice(0, 500)
}

export async function uploadAsset(api: AssetApi, artifact: string, sent: Pick<Sent, 'bytes' | 'file' | 'type'>,
  failed?: AssetHooks['failed'], digest?: string, derivation?: { id: string; lease: string }): Promise<AssetCall<string>> {
  const { bytes, file, type } = sent
  const size = bytes?.length ?? fs.statSync(file!).size
  const hash = digest ?? (bytes ? hashOf(bytes) : await assetFileHash(file!))
  let upload = await api.createUpload(artifact, type, size, hash, derivation)
  for (let tries = 0; !upload.ok && upload.code === 'upload_pending' && tries < 5; tries++) {
    await new Promise(resolve => setTimeout(resolve, 2000))
    upload = await api.createUpload(artifact, type, size, hash, derivation)
  }
  if (!upload.ok) { failed?.('create_upload', upload); return upload }
  const { id, url, parts, reused } = upload.value
  if (reused) return { ok: true, value: id }
  const handle = file ? await fs.promises.open(file, 'r') : null
  try {
    const slice = async (offset: number, length: number) => {
      if (bytes) return bytes.subarray(offset, offset + length)
      const data = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle!.read({ buffer: data, position: offset })
      if (bytesRead !== length) throw new Error('The asset changed during upload.')
      return data
    }
    if (parts) {
      for (let part = 1; part <= parts.count; part++) {
        const offset = (part - 1) * parts.size
        const put = await api.upload(parts.url.replace('{part}', String(part)), await slice(offset, Math.min(parts.size, size - offset)), type)
        if (!put.ok) { failed?.('upload', put); return put }
      }
      const done = await api.completeUpload(url ?? `/v1/uploads/${encodeURIComponent(id)}/complete`)
      if (!done.ok) { failed?.('complete_upload', done); return done }
    } else {
      const put = await api.upload(url ?? `/v1/uploads/${encodeURIComponent(id)}`, await slice(0, size), type)
      if (!put.ok) { failed?.('upload', put); return put }
    }
    return { ok: true, value: id }
  } finally { await handle?.close() }
}
