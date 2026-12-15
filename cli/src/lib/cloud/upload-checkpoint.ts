import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { UploadReceipt } from '../../../../preview-components/src/internal/task-assets'
import { tryLock } from '../lock'
import { machineHome } from '../machine/home'

type Progress = { id: string; expires: number; partSize?: number; next: number }
const fallback = new Map<string, Progress>()
const hour = 60 * 60_000
let sweepAfter = 0

function read(file: string): Progress | undefined {
  try {
    const saved: Progress = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof saved.id === 'string' && /^upl_[0-9a-z_]{1,64}$/.test(saved.id)
      && Number.isFinite(saved.expires) && saved.expires > Date.now()) return saved
  } catch {}
}

export function uploadDirectory() {
  const dir = path.join(machineHome(), 'asset-uploads')
  for (const [file, saved] of fallback) if (saved.expires <= Date.now()) fallback.delete(file)
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (Date.now() < sweepAfter) return dir
    sweepAfter = Date.now() + 60_000
    for (const name of fs.readdirSync(dir)) {
      const match = /^([a-f0-9]{64}\.json)(?:\.lock|\.[a-f0-9-]{36}\.tmp)?$/.exec(name)
      if (!match) continue
      const file = path.join(dir, match[1]!)
      const temp = name.endsWith('.tmp')
      if (!temp && read(file)) continue
      const release = tryLock(file + '.lock')
      if (!release) continue
      try {
        if (temp) fs.rmSync(path.join(dir, name), { force: true })
        else if (!read(file)) fs.rmSync(file, { force: true })
      } finally { release() }
    }
  } catch {}
  return dir
}

// The file supplies only an ID for Cloud to verify. URLs always come from a fresh claim.
export class UploadCheckpoint {
  private readonly file: string
  private release?: () => void
  private saved?: Progress

  constructor(dir: string, task: string, key: string) {
    this.file = path.join(dir, createHash('sha256').update(JSON.stringify([task, key])).digest('hex') + '.json')
  }

  restore() {
    this.saved = fallback.get(this.file)
    try {
      if (fs.existsSync(this.file)) {
        this.release = tryLock(this.file + '.lock')
        if (this.release) {
          this.saved ??= read(this.file)
          if (!this.saved) this.clear()
        }
      }
    } catch {}
    return this.saved?.id
  }

  get nextPart() { return this.saved?.next ?? 1 }

  save(receipt: UploadReceipt, next?: number) {
    const { parts, id } = receipt
    const saved = this.saved
    const expires = next ? Date.now() + hour : Date.parse(receipt.expires_at)
    next ??= saved?.id === id && parts && parts.size === saved.partSize && Number.isInteger(saved.next)
      && saved.next > 0 && saved.next <= parts.count + 1 ? saved.next : 1
    this.saved = { id, expires, partSize: parts?.size, next }
    const temp = this.file + '.' + randomUUID() + '.tmp'
    try {
      this.release ??= tryLock(this.file + '.lock')
      if (this.release) {
        fs.writeFileSync(temp, JSON.stringify(this.saved), { flag: 'wx', mode: 0o600 })
        fs.renameSync(temp, this.file)
        fallback.delete(this.file)
        return
      }
    } catch {
      try { fs.unlinkSync(temp) } catch {}
    }
    fallback.set(this.file, this.saved)
    while (fallback.size > 8192) fallback.delete(fallback.keys().next().value!)
  }

  clear() {
    this.saved = undefined
    fallback.delete(this.file)
    if (this.release) {
      try { fs.unlinkSync(this.file) } catch {}
    }
  }

  close() {
    try { this.release?.() } catch {}
  }
}
