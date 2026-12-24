// On-demand local Office (.docx / .pptx) -> PDF preview cache for Runner file gateway (#2092).
// Deduplicates concurrent conversions per (file, digest), waits up to 3s synchronously before
// returning 503 asset_preparing + Retry-After: 2, and manages a 256 MiB / 7-day LRU cache.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { officeExtension, type OfficeExtension } from '../../preview-components/src/internal/document'
import { installedOffice, OFFICE_PREVIEW_MAX_BYTES, renderOfficePdf } from './document-preview'
import { runnerHome } from './home'

const execFileAsync = promisify(execFile)

const SYNC_WAIT_MS = 3_000
const OFFICE_CACHE_MAX_BYTES = 256 * 1024 * 1024
const OFFICE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const FAILED_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_FAILED_CACHE = 256
const MAX_CONCURRENT_CONVERSIONS = 2
const RETRY_AFTER_SECONDS = 2

export type OfficePdfResult =
  | { ok: true; file: FileHandle; size: number }
  | { ok: false; status: number; code: string; message: string; retryAfter?: number }

const inFlight = new Map<string, Promise<string>>()
const failedCache = new Map<string, { message: string; until: number }>()
let activeConversions = 0
const conversionWaiters: Array<() => void> = []
let officeCheckCache: { at: number; available: boolean } | null = null
let lastEvictionAt = 0

export interface OfficeCacheTestOverrides {
  cacheDir?: string
  available?: boolean
  syncWaitMs?: number
  maxSourceBytes?: number
  maxConcurrent?: number
  failedCacheTtlMs?: number
  render?: (bytes: Uint8Array, ext: OfficeExtension) => Promise<Uint8Array>
}

let testOverrides: OfficeCacheTestOverrides | null = null

export function setOfficeCacheTestOverrides(overrides: OfficeCacheTestOverrides | null): void {
  testOverrides = overrides
  officeCheckCache = null
}

export function clearOfficePdfCacheState(): void {
  inFlight.clear()
  failedCache.clear()
  officeCheckCache = null
  lastEvictionAt = 0
}

function storeFailedCache(key: string, message: string): void {
  const ttlMs = testOverrides?.failedCacheTtlMs ?? FAILED_CACHE_TTL_MS
  if (ttlMs <= 0) return
  if (failedCache.has(key)) failedCache.delete(key)
  else if (failedCache.size >= MAX_FAILED_CACHE) failedCache.delete(failedCache.keys().next().value!)
  failedCache.set(key, { message, until: Date.now() + ttlMs })
}

async function acquireConversionSlot(): Promise<void> {
  const limit = Math.max(1, testOverrides?.maxConcurrent ?? MAX_CONCURRENT_CONVERSIONS)
  if (activeConversions < limit) {
    activeConversions++
    return
  }
  await new Promise<void>(resolve => conversionWaiters.push(resolve))
}

function releaseConversionSlot(): void {
  const next = conversionWaiters.shift()
  if (next) {
    next()
  } else {
    activeConversions = Math.max(0, activeConversions - 1)
  }
}

function officeCacheRoot(): string {
  return testOverrides?.cacheDir ?? path.join(runnerHome(), 'cache', 'office-pdf')
}

async function isLibreOfficeAvailable(): Promise<boolean> {
  if (testOverrides?.available !== undefined) return testOverrides.available
  const now = Date.now()
  if (officeCheckCache && now - officeCheckCache.at < 60_000) return officeCheckCache.available
  const available = await execFileAsync(installedOffice(), ['--version'], { timeout: 5_000 }).then(() => true, () => false)
  officeCheckCache = { at: now, available }
  return available
}

async function evictOfficeCacheIfNeeded(): Promise<void> {
  const now = Date.now()
  if (now - lastEvictionAt < 60_000) return
  lastEvictionAt = now
  const root = officeCacheRoot()
  let items: fs.Dirent[]
  try {
    items = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  const files: Array<{ file: string; size: number; mtimeMs: number }> = []
  let total = 0
  for (const item of items) {
    if (!item.isFile() || !item.name.endsWith('.pdf')) continue
    const full = path.join(root, item.name)
    try {
      const info = await stat(full)
      if (now - info.mtimeMs > OFFICE_CACHE_TTL_MS) {
        await rm(full, { force: true }).catch(() => {})
        continue
      }
      total += info.size
      files.push({ file: full, size: info.size, mtimeMs: info.mtimeMs })
    } catch { /* ignore */ }
  }
  if (total <= OFFICE_CACHE_MAX_BYTES) return
  files.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const entry of files) {
    if (total <= OFFICE_CACHE_MAX_BYTES) break
    await rm(entry.file, { force: true }).catch(() => {})
    total -= entry.size
  }
}

async function openCachedPdf(pdfPath: string): Promise<{ ok: true; file: FileHandle; size: number } | null> {
  let handle: FileHandle | null = null
  try {
    handle = await open(pdfPath, fs.constants.O_RDONLY)
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) {
      await handle.close().catch(() => {})
      return null
    }
    const now = new Date()
    void utimes(pdfPath, now, now).catch(() => {})
    return { ok: true, file: handle, size: info.size }
  } catch {
    if (handle) await handle.close().catch(() => {})
    return null
  }
}

/** Open an already-cached PDF preview without triggering LibreOffice conversion (for background cache warm-up). */
export async function openExistingOfficePdfPreview(
  realFile: string,
  digest: string,
): Promise<{ file: FileHandle; size: number; path: string } | null> {
  if (!officeExtension(realFile)) return null
  const pdfPath = path.join(officeCacheRoot(), `${digest}.pdf`)
  const cached = await openCachedPdf(pdfPath)
  if (!cached) return null
  return { file: cached.file, size: cached.size, path: pdfPath }
}

export async function openOfficePdfPreview(
  realFile: string,
  digest: string,
  signal?: AbortSignal,
): Promise<OfficePdfResult> {
  const ext = officeExtension(realFile)
  if (!ext) {
    return { ok: false, status: 400, code: 'bad_request', message: 'PDF preview is only supported for Office documents.' }
  }

  const maxSourceBytes = testOverrides?.maxSourceBytes ?? OFFICE_PREVIEW_MAX_BYTES
  let sourceInfo: fs.Stats
  try {
    sourceInfo = await stat(realFile)
  } catch {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
  }
  if (!sourceInfo.isFile()) {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
  }
  if (sourceInfo.size > maxSourceBytes) {
    return { ok: false, status: 413, code: 'payload_too_large', message: 'Office document exceeds the 100 MiB preview size limit.' }
  }

  const root = officeCacheRoot()
  const pdfPath = path.join(root, `${digest}.pdf`)
  const cached = await openCachedPdf(pdfPath)
  if (cached) return cached

  const dedupeKey = `${realFile}:${digest}`
  const priorFailure = failedCache.get(dedupeKey)
  if (priorFailure) {
    if (priorFailure.until > Date.now()) {
      return { ok: false, status: 422, code: 'preview_unavailable', message: priorFailure.message }
    }
    failedCache.delete(dedupeKey)
  }

  if (!await isLibreOfficeAvailable()) {
    return { ok: false, status: 422, code: 'preview_unavailable', message: 'LibreOffice is not installed on this Runner.' }
  }

  let job = inFlight.get(dedupeKey)
  if (!job) {
    job = (async () => {
      await acquireConversionSlot()
      try {
        await mkdir(root, { recursive: true })
        const current = await stat(realFile)
        if (!current.isFile() || current.size > maxSourceBytes) {
          throw new Error('Office document exceeds the 100 MiB preview size limit.')
        }
        const bytes = await readFile(realFile)
        const render = testOverrides?.render ?? ((buf: Uint8Array, e: OfficeExtension) => renderOfficePdf(buf, e))
        const pdf = await render(bytes, ext)
        const tmp = path.join(root, `.${digest}.${randomUUID().slice(0, 8)}.tmp`)
        try {
          await writeFile(tmp, pdf)
          await rename(tmp, pdfPath)
        } finally {
          await rm(tmp, { force: true }).catch(() => {})
        }
        failedCache.delete(dedupeKey)
        void evictOfficeCacheIfNeeded()
        return pdfPath
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Office preview is unavailable.'
        storeFailedCache(dedupeKey, message)
        throw error
      } finally {
        releaseConversionSlot()
      }
    })().finally(() => {
      if (inFlight.get(dedupeKey) === job) inFlight.delete(dedupeKey)
    })
    // Prevent unhandled rejections if all sync callers timed out before job settled.
    job.catch(() => {})
    inFlight.set(dedupeKey, job)
  }

  const waitMs = testOverrides?.syncWaitMs ?? SYNC_WAIT_MS
  const outcome = await new Promise<'ready' | 'pending' | 'aborted' | { error: unknown }>((resolve) => {
    let settled = false
    const done = (value: 'ready' | 'pending' | 'aborted' | { error: unknown }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => done('aborted')
    const timer = setTimeout(() => done('pending'), waitMs)
    timer.unref?.()
    if (signal) {
      if (signal.aborted) return done('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
    }
    job!.then(() => done('ready'), (error) => done({ error }))
  })

  if (outcome === 'aborted') {
    return { ok: false, status: 503, code: 'runner_offline', message: 'Request cancelled.' }
  }
  if (outcome === 'pending') {
    return {
      ok: false,
      status: 503,
      code: 'asset_preparing',
      message: 'Office preview is preparing.',
      retryAfter: RETRY_AFTER_SECONDS,
    }
  }
  if (typeof outcome === 'object') {
    const message = outcome.error instanceof Error ? outcome.error.message : 'Office preview is unavailable.'
    return { ok: false, status: 422, code: 'preview_unavailable', message }
  }

  const ready = await openCachedPdf(pdfPath)
  if (ready) return ready
  return { ok: false, status: 422, code: 'preview_unavailable', message: 'Office preview is unavailable.' }
}
