import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { AssetInput } from '../../../../preview-components/src/internal/asset-store'
import { officeExtension, OFFICE_TYPES } from '../../../../preview-components/src/internal/document'
import { TYPES, type Kind } from '../../../../preview-components/src/internal/references'
import type { TaskAssetRef } from '../../../../preview-components/src/internal/task-assets'
import { projectStateDir } from '../machine/project'
import path from 'node:path'

export type Assets = Record<string, TaskAssetRef>

export interface AssetRecord {
  assets: Record<string, { artifact: string; version: number; hash: string; localHash?: string; managed?: boolean; kind?: Kind; dependencies?: string[] }>
  pendingAssets?: Record<string, { artifact: string; hash: string; asset: AssetInput }>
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
