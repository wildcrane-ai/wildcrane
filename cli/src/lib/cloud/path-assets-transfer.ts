import { setMaxListeners } from 'node:events'
import fs from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import type { BlobInput, UploadCheck, UploadReceipt, UploadStatus } from '../../../../preview-components/src/internal/task-assets'
import { cloudEndpoints } from './config'
import { readSession } from './session'
import { UploadCheckpoint, uploadDirectory } from './upload-checkpoint'

export type TransferResult<T> = { ok: true; value: T }
  | { ok: false; error: string; code?: string; status?: number }
export type AssetTransferApi = {
  check(task: string, blobs: BlobInput[], signal: AbortSignal, derivation?: { id: string; lease: string }): Promise<TransferResult<{ blobs: UploadCheck[] }>>
  claim(url: string, signal: AbortSignal): Promise<TransferResult<UploadStatus>>
  put(url: string, bytes: Uint8Array, signal: AbortSignal): Promise<TransferResult<unknown>>
  complete(url: string, signal: AbortSignal): Promise<TransferResult<unknown>>
}
export type PlannedBlob = BlobInput & ({ file: string } | { bytes: Uint8Array })
type Problem = Extract<TransferResult<never>, { ok: false }>

const limit = 6
let active = 0
const waiting: (() => void)[] = []
const inFlight = new Map<string, Promise<TransferResult<string>>>()
const accounts = new Map<string, { controller: AbortController; count: number; error?: Problem }>()
const hardRejection = (result: Problem) => result.status === 401 || result.status === 402
  || ['unauthenticated', 'storage_limit_reached', 'daily_write_budget_reached'].includes(result.code ?? '')

async function slot<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (active === limit) {
    await new Promise<void>((resolve, reject) => {
      const next = () => { signal.removeEventListener('abort', cancel); resolve() }
      const cancel = () => { waiting.splice(waiting.indexOf(next), 1); reject(signal.reason) }
      waiting.push(next)
      signal.addEventListener('abort', cancel, { once: true })
    })
  } else active++
  try {
    signal.throwIfAborted()
    return await work()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active--
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function upload(api: AssetTransferApi, receipt: UploadReceipt, blob: PlannedBlob, checkpoint: UploadCheckpoint,
  signal: AbortSignal): Promise<TransferResult<string>> {
  const read = async (offset: number, length: number) => {
    if ('bytes' in blob) return blob.bytes.subarray(offset, offset + length)
    const bytes = Buffer.allocUnsafe(length)
    const file = await fs.open(blob.file, 'r')
    try {
      const { bytesRead } = await file.read({ buffer: bytes, position: offset })
      if (bytesRead !== length) throw new Error('The asset changed during upload.')
      return bytes
    } finally {
      await file.close()
    }
  }
  const put = (url: string, offset: number, size: number) => slot(signal, async () => api.put(url, await read(offset, size), signal))
  if (receipt.parts) {
    const parts = receipt.parts
    // A file has one part queued at a time so other files can use the available slots.
    for (let part = checkpoint.nextPart; part <= parts.count; part++) {
      const offset = (part - 1) * parts.size
      const sent = await put(parts.url.replace('{part}', String(part)), offset, Math.min(parts.size, blob.size - offset))
      if (!sent.ok) return sent
      checkpoint.save(receipt, part + 1)
    }
    const completed = await slot(signal, () => api.complete(receipt.url, signal))
    if (!completed.ok) return completed
  } else {
    const sent = await put(receipt.url, 0, blob.size)
    if (!sent.ok) return sent
  }
  return { ok: true, value: receipt.id }
}

export async function transferTaskBlobs(
  api: AssetTransferApi, task: string, project: string, accountKey: string, blobs: Iterable<PlannedBlob>,
  options: { signal?: AbortSignal; derivation?: { id: string; lease: string } } = {},
): Promise<TransferResult<Map<string, string>>> {
  const account = accounts.get(accountKey) ?? { controller: new AbortController(), count: 0 }
  accounts.set(accountKey, account)
  account.count++
  const signal = options.signal ? AbortSignal.any([account.controller.signal, options.signal]) : account.controller.signal
  setMaxListeners(0, signal)
  const result = (problem: Problem) => {
    if (!account.error && hardRejection(problem)) {
      account.error = problem
      account.controller.abort(problem)
    }
    return account.error ?? problem
  }
  const observe = async <T>(request: Promise<TransferResult<T>>): Promise<TransferResult<T>> => {
    const answer = await request
    return answer.ok ? answer : result(answer)
  }
  const guarded: AssetTransferApi = {
    check: (...args) => observe(api.check(...args)),
    claim: (...args) => observe(api.claim(...args)),
    put: (...args) => observe(api.put(...args)),
    complete: (...args) => observe(api.complete(...args)),
  }
  const failed = (error: unknown): Problem => account.error ?? {
    ok: false, code: signal.aborted ? 'interrupted' : 'asset_transfer_failed',
    error: error instanceof Error ? error.message : 'Asset transfer was interrupted.',
  }
  const owned = new Map<string, { blob: PlannedBlob; key: string; checkpoint: UploadCheckpoint; done: ReturnType<typeof deferred<TransferResult<string>>> }>()
  const all = new Map<string, Promise<TransferResult<string>>>()
  try {
    const scope = [cloudEndpoints().api, readSession()?.subject ?? accountKey, project]
    let dir: string | undefined
    for (const blob of blobs) {
      if (all.has(blob.sha256)) continue
      // A derivation needs its own task- and lease-bound receipt.
      const key = JSON.stringify([scope, blob.sha256, blob.size, options.derivation?.id, options.derivation?.lease])
      const existing = inFlight.get(key)
      if (existing) {
        all.set(blob.sha256, existing)
        continue
      }
      const done = deferred<TransferResult<string>>()
      all.set(blob.sha256, done.promise)
      inFlight.set(key, done.promise)
      const checkpoint = new UploadCheckpoint(dir ??= uploadDirectory(), task, key)
      owned.set(blob.sha256, { blob, key, checkpoint, done })
    }
    if (owned.size) {
      try {
        const checks = new Map<string, UploadStatus>()
        const record = (sha256: string, status: UploadStatus) => {
          checks.set(sha256, status)
          const checkpoint = owned.get(sha256)?.checkpoint
          if (status.state === 'missing') checkpoint?.save(status.upload)
          else checkpoint?.clear()
        }
        const unchecked: BlobInput[] = []
        for (const [sha256, { blob, checkpoint }] of owned) {
          const id = checkpoint.restore()
          if (!id) {
            unchecked.push({ sha256, size: blob.size })
            continue
          }
          const url = `/v1/tasks/${encodeURIComponent(task)}/assets/uploads/${encodeURIComponent(id)}/claim`
          const claimed = await slot(signal, () => guarded.claim(url, signal))
          if (claimed.ok) record(sha256, claimed.value)
          else if (claimed.status === 404) {
            checkpoint.clear()
            unchecked.push({ sha256, size: blob.size })
          } else {
            const problem = result(claimed)
            for (const item of owned.values()) item.done.resolve(problem)
            return problem
          }
        }
        if (unchecked.length) {
          const checked = await slot(signal, () => guarded.check(task, unchecked, signal, options.derivation))
          if (!checked.ok) {
            const problem = result(checked)
            for (const item of owned.values()) item.done.resolve(problem)
            return problem
          }
          let refused: Problem | undefined
          for (const check of checked.value.blobs) {
            if (check.state === 'rejected') {
              refused ??= { ok: false, code: check.error.code, error: check.error.message }
            } else {
              record(check.sha256, check)
            }
          }
          if (refused) {
            const problem = result(refused)
            for (const item of owned.values()) item.done.resolve(problem)
            return problem
          }
        }
        await Promise.all([...owned.values()].map(async ({ blob, done, checkpoint }) => {
          try {
            const initial = checks.get(blob.sha256)
            if (!initial) throw new Error('Cloud omitted an upload status.')
            let state: UploadStatus = initial
            // Allow one full two-minute idle lease plus the next claim.
            const expires = Date.now() + 150_000
            while (state.state === 'pending') {
              if (Date.now() >= expires) {
                done.resolve({ ok: false, code: 'upload_pending', status: 409, error: 'Another client is uploading this content.' })
                return
              }
              await pause(state.retry_after_ms, undefined, { signal })
              const route: string = state.claim_url
              const claimed = await slot<TransferResult<UploadStatus>>(signal, () => guarded.claim(route, signal))
              if (!claimed.ok) { done.resolve(result(claimed)); return }
              state = claimed.value
              if (state.state === 'missing') checkpoint.save(state.upload)
            }
            const sent = state.state === 'ready' ? { ok: true as const, value: state.receipt }
              : await upload(guarded, state.upload, blob, checkpoint, signal)
            if (sent.ok || sent.status === 400 || sent.status === 404 || sent.status === 409) checkpoint.clear()
            done.resolve(sent.ok ? sent : result(sent))
          } catch (error) {
            done.resolve(failed(error))
          }
        }))
      } catch (error) {
        for (const item of owned.values()) item.done.resolve(failed(error))
      }
    }
    const receipts = new Map<string, string>()
    for (const [digest, promise] of all) {
      const sent = await promise
      if (!sent.ok) return result(sent)
      receipts.set(digest, sent.value)
    }
    return account.error ?? (signal.aborted ? failed(signal.reason) : { ok: true, value: receipts })
  } finally {
    for (const item of owned.values()) {
      item.checkpoint.close()
      if (inFlight.get(item.key) === item.done.promise) inFlight.delete(item.key)
    }
    if (--account.count === 0) accounts.delete(accountKey)
  }
}
