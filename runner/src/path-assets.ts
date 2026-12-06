import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { TaskAssetManifest } from '../../preview-components/src/internal/task-assets'
import { localPathOfAsset } from '../../cli/src/lib/cloud/prepare-path-assets'
import * as api from './api'
import type { TaskFolder } from './task-folder'

export type PathCopies = Record<string, string>
type Copy = { key: string; file: string; before: string | null; sha256: string; bytes?: Uint8Array }
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function fileHash(file: string) {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) throw new Error('An asset destination must be a regular file.')
  return hash(fs.readFileSync(file))
}

export async function fetchPathAssets(ws: TaskFolder, manifest: TaskAssetManifest, known: PathCopies,
  stopped?: () => boolean): Promise<api.Call<Copy[]>> {
  const copies: Copy[] = []
  for (const [key, entry] of Object.entries(manifest.entries)) {
    if (stopped?.()) return { ok: false, code: 'interrupted', error: 'Asset transfer was interrupted.' }
    if (entry.error && ws.materialIssues) ws.materialIssues[key] = entry.error
    if (!entry.source || entry.variants.original?.state !== 'ready') continue
    try {
      const file = localPathOfAsset(ws, key)
      if (!file) continue
      const sha256 = entry.source.sha256
      const before = fileHash(file)
      if (before === sha256) {
        copies.push({ key, file, before, sha256 })
        continue
      }
      if (before !== null && before !== known[key]) continue
      const query = new URLSearchParams({ path: key, rev: String(manifest.revision), variant: 'original', sha256 })
      const downloaded = await api.download(`/v1/tasks/${encodeURIComponent(ws.task)}/assets/file?${query}`)
      if (!downloaded.ok) return downloaded
      if (hash(downloaded.value) !== sha256 || downloaded.value.byteLength !== entry.source.size) {
        return { ok: false, code: 'invalid_response', error: 'Cloud sent a different asset digest or size.' }
      }
      copies.push({ key, file, before, sha256, bytes: downloaded.value })
    } catch (error) {
      if (ws.materialIssues) ws.materialIssues[key] = error instanceof Error ? error.message : String(error)
    }
  }
  return { ok: true, value: copies }
}

export function placePathAssets(ws: TaskFolder, copies: Copy[], record: PathCopies) {
  for (const copy of copies) {
    if (localPathOfAsset(ws, copy.key) !== copy.file || fileHash(copy.file) !== copy.before) continue
    if (copy.bytes) {
      fs.mkdirSync(path.dirname(copy.file), { recursive: true })
      const temp = copy.file + '.' + randomUUID() + '.tmp'
      try {
        fs.writeFileSync(temp, copy.bytes, { flag: 'wx' })
        if (localPathOfAsset(ws, copy.key) !== copy.file || fileHash(copy.file) !== copy.before) continue
        fs.renameSync(temp, copy.file)
      } finally { fs.rmSync(temp, { force: true }) }
    }
    record[copy.key] = copy.sha256
  }
}
