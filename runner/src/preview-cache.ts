// Low-priority background warm-up of preview assets into Cloud private R2 hot cache (#2146).
// Runner stays the single source of truth; failures degrade silently to live tunnel reads.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { lstat } from 'node:fs/promises'
import path from 'node:path'

import { bundleFiles } from '../../cli/src/lib/cloud/asset-bundle'
import { contentType as assetContentType, fastFileFingerprint, fileSha256 } from '../../cli/src/lib/cloud/asset-files'
import { realPathOf } from '../../cli/src/lib/machine/project'
import { numberOfCard } from '../../cli/src/lib/shared/board-files'
import { FAST_HASH_THRESHOLD, TEXT_BUFFER_LIMIT } from '../../cli/src/lib/shared/file-limits'
import { splitFileReference } from '../../preview-components/src/internal/file-references'
import { bodyReferences } from '../../preview-components/src/internal/references'
import { decodeFilePath, isProjectRef, taskAssetPath } from '../../preview-components/src/internal/task-assets'
import {
  GATEWAY_IMAGE_PREVIEW_MIN_BYTES,
  isBlockedGatewayRelPath,
  isGatewayScope,
  isPreviewableRasterPath,
  isPreviewCacheProjectRawMediaPath,
  isValidGatewayRelPath,
  isValidGatewayTaskId,
  PREVIEW_CACHE_MAX_FILE_BYTES,
  PREVIEW_CACHE_MAX_FILES,
  PREVIEW_CACHE_MAX_TASK_BYTES,
  PREVIEW_CACHE_PROJECT_MAX_FILE_BYTES,
  type GatewayScope,
} from '../../shared/gateway-protocol'
import * as api from './api'
import { openGatewayFile } from './gateway-fs'
import { checkMediaTools, probeMediaFile } from './media-hls'
import { openExistingOfficePdfPreview } from './office-cache'
import {
  collectCardReviewSnapshotEntries,
  isInternalSnapshotRelPath,
  resolveSnapshotEntry,
  SNAPSHOT_POINTER_SUFFIX,
} from './review-snapshots'
import { logSync } from './sync-debug'

const CHECK_BATCH_SIZE = 32
const UPLOAD_CONCURRENCY = 3
const DEBOUNCE_MS = 500
const MAX_PENDING_TASKS = 32
const DISABLED_COOLDOWN_MS = 5 * 60_000
const PRIORITY_TEXT_EXT_RE = /\.(?:html?|tsx?|jsx?|mjs|cjs|css|json|svg|mdx?|txt|xml|ya?ml|vtt|srt|csv|tsv|woff2?|ttf|otf|wasm)$/i
const SANDBOX_TRANSFORM_EXT_RE = /\.(?:html?|tsx|css)$/i

export interface PreviewCacheWarmJob {
  project: string
  projectDir: string
  boardDir: string
  stateDir: string
  taskId: string
  taskNumber: number
  rev?: number | null
  cardPath: string
  cardContent: string
  revCardPath?: string
  revCardContent?: string
}

export interface PreviewCacheWarmDeps {
  checkBlobs?: typeof api.checkPreviewCacheBlobs
  putBlob?: typeof api.putPreviewCacheBlob
  putManifest?: typeof api.putPreviewCacheManifest
}

interface BlobUploadItem {
  sha256: string
  size: number
  contentType: string
  payload: Uint8Array | { filePath: string }
}

interface ManifestBlobRef {
  sha256: string
  size: number
  content_type: string
  canvas_size?: string
  motion_size?: string
}

interface ManifestEntry {
  raw?: ManifestBlobRef
  sandbox?: ManifestBlobRef
  preview?: ManifestBlobRef
  preview_fallback_raw?: boolean
  media_native?: boolean
  pdf?: ManifestBlobRef
  fingerprint?: string
  source_size?: number
}

function guessMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  const extra: Record<string, string> = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.cjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.wasm': 'application/wasm',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.m4v': 'video/mp4',
    '.vtt': 'text/vtt; charset=utf-8',
  }
  return extra[ext] ?? assetContentType(filePath)
}

function statFingerprint(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
}

function isMediaMime(mime: string): boolean {
  return mime.startsWith('video/') || mime.startsWith('audio/')
}

function isOtherTaskBoardCard(relPath: string, taskNumber: number): boolean {
  const n = numberOfCard(relPath.toLowerCase())
  return n !== null && n !== taskNumber
}

function entryPriority(key: string, size: number): number {
  if (PRIORITY_TEXT_EXT_RE.test(key)) return 0
  if (isPreviewableRasterPath(key) || /\.pdf$/i.test(key)) return 1
  return size <= 5 * 1024 * 1024 ? 2 : 3
}

function resolveScopeAbsFile(
  scope: GatewayScope,
  relPath: string,
  roots: { assets: string; board: string; project: string; tools: string },
): string | null {
  const root = scope === 'files'
    ? roots.assets
    : scope === 'board'
      ? roots.board
      : scope === 'tools'
        ? roots.tools
        : roots.project
  const abs = path.resolve(root, ...relPath.split('/'))
  if (!abs.startsWith(root + path.sep) || realPathOf(abs) !== abs) return null
  return abs
}

function collectBundleDirKeys(options: {
  cardBody: string
  cardPath: string
  taskNumber: number
  assetsRoot: string
  realBoard: string
  revDir?: string
}): string[] {
  const { cardBody, cardPath, taskNumber, assetsRoot, realBoard, revDir } = options
  const out = new Set<string>()
  const effectiveAssetsRoot = revDir ? path.join(revDir, 'files') : assetsRoot
  const effectiveBoardRoot = revDir ? path.join(revDir, 'board') : realBoard
  const cardAbsFile = path.resolve(effectiveBoardRoot, ...cardPath.split('/'))

  const recordDir = (rawRef: string) => {
    const [base] = splitFileReference(rawRef.trim())
    const clean = base.replace(/\/+$/, '')
    if (!clean || isProjectRef(clean)) return
    const taskRel = taskAssetPath(clean, taskNumber)
    let candidate: string | null = null
    if (taskRel !== null) {
      candidate = path.resolve(effectiveAssetsRoot, taskRel)
    } else {
      if (/^(?:[a-z][\w+.-]*:|\/|#)/i.test(clean)) return
      const decoded = decodeFilePath(clean)
      if (!decoded || /[\\:\u0000-\u001f]/.test(decoded)) return
      candidate = path.resolve(path.dirname(cardAbsFile), decoded)
    }
    if (!candidate || realPathOf(candidate) !== candidate) return
    if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return
    if (candidate.startsWith(effectiveAssetsRoot + path.sep)) {
      const rel = path.relative(effectiveAssetsRoot, candidate).split(path.sep).join('/')
      if (isValidGatewayRelPath(rel) && !isInternalSnapshotRelPath(rel)) out.add(`files/${rel}`)
    } else if (candidate.startsWith(effectiveBoardRoot + path.sep)) {
      const rel = path.relative(effectiveBoardRoot, candidate).split(path.sep).join('/')
      if (isValidGatewayRelPath(rel) && !isBlockedGatewayRelPath('board', rel) && !isInternalSnapshotRelPath(rel)) {
        out.add(`board/${rel}`)
      }
    }
  }

  for (const ref of bodyReferences(cardBody)) {
    if (ref.bundle) recordDir(ref.bundle)
    const [base] = splitFileReference(ref.src.trim())
    if (base.endsWith('/')) recordDir(base)
  }
  return [...out]
}

function collectSnapshotCandidateKeys(revDir: string, taskNumber: number): string[] {
  const realRevDir = realPathOf(revDir)
  const keys = new Set<string>()
  const scopes: Array<'files' | 'board' | 'project'> = ['files', 'board', 'project']

  for (const scope of scopes) {
    const scopeRoot = path.join(realRevDir, scope)
    if (realPathOf(scopeRoot) !== scopeRoot) continue
    if (!fs.lstatSync(scopeRoot, { throwIfNoEntry: false })?.isDirectory()) continue
    const stack = [scopeRoot]
    while (stack.length && keys.size < PREVIEW_CACHE_MAX_FILES * 2) {
      const folder = stack.pop()!
      let items: fs.Dirent[]
      try {
        items = fs.readdirSync(folder, { withFileTypes: true })
      } catch {
        continue
      }
      for (const item of items) {
        if (item.isSymbolicLink() || item.name === '.meta.json') continue
        const abs = path.join(folder, item.name)
        if (item.isDirectory()) {
          if (isInternalSnapshotRelPath(item.name)) continue
          stack.push(abs)
        } else if (item.isFile()) {
          let rel = path.relative(scopeRoot, abs).split(path.sep).join('/')
          if (rel.toLowerCase().endsWith(SNAPSHOT_POINTER_SUFFIX)) {
            rel = rel.slice(0, -SNAPSHOT_POINTER_SUFFIX.length)
          }
          if (!isValidGatewayRelPath(rel) || isBlockedGatewayRelPath(scope, rel) || isInternalSnapshotRelPath(rel)) continue
          if (scope === 'board' && isOtherTaskBoardCard(rel, taskNumber)) continue
          if (scope === 'project' && isPreviewCacheProjectRawMediaPath(rel)) continue
          keys.add(`${scope}/${rel}`)
          if (keys.size >= PREVIEW_CACHE_MAX_FILES * 2) break
        }
      }
    }
  }
  return [...keys]
}

let disabledUntil = 0

export function resetPreviewCacheWarmState(): void {
  disabledUntil = 0
}

/** Build and upload a task's bounded preview cache manifest & missing blobs into Cloud private R2. */
export async function warmTaskPreviewCache(
  job: PreviewCacheWarmJob,
  signal?: AbortSignal,
  deps: PreviewCacheWarmDeps = {},
): Promise<{ warmed: boolean; uploaded: number; entries: number; reason?: string }> {
  if (!isValidGatewayTaskId(job.taskId) || !Number.isSafeInteger(job.taskNumber) || job.taskNumber <= 0) {
    return { warmed: false, uploaded: 0, entries: 0, reason: 'invalid_task' }
  }
  if (Date.now() < disabledUntil && !deps.checkBlobs) {
    return { warmed: false, uploaded: 0, entries: 0, reason: 'disabled' }
  }
  if (signal?.aborted) return { warmed: false, uploaded: 0, entries: 0, reason: 'aborted' }

  const checkBlobs = deps.checkBlobs ?? api.checkPreviewCacheBlobs
  const putBlob = deps.putBlob ?? api.putPreviewCacheBlob
  const putManifest = deps.putManifest ?? api.putPreviewCacheManifest

  const realProject = realPathOf(job.projectDir)
  const realBoard = realPathOf(job.boardDir)
  const realState = realPathOf(job.stateDir)
  const roots = {
    assets: path.join(realState, 'assets', String(job.taskNumber)),
    tools: path.join(realState, 'tools', String(job.taskNumber)),
    board: realBoard,
    project: realProject,
  }
  const projectDirs = () => [realProject]
  const uploadBlobs = new Map<string, BlobUploadItem>()
  let ffprobePromise: Promise<boolean> | null = null
  const hasFfprobe = (): Promise<boolean> => {
    if (!ffprobePromise) {
      ffprobePromise = checkMediaTools().then(t => t.ffprobe, () => false)
    }
    return ffprobePromise
  }

  interface CandidateFile {
    key: string
    scope: GatewayScope
    relPath: string
    absFile: string
    stat: fs.Stats
  }

  interface DraftManifest {
    rev: number | null
    entries: Record<string, ManifestEntry>
    bundles: Record<string, string[]>
    fingerprints?: { files: Record<string, string>; sizes: Record<string, number> }
  }

  const buildDraft = async (rev: number | null): Promise<DraftManifest | null> => {
    let revDir: string | undefined
    const candidateKeys = new Set<string>()

    if (rev !== null) {
      const candidateRevDir = path.join(realState, 'snapshots', String(job.taskNumber), `rev-${rev}`)
      if (!fs.lstatSync(candidateRevDir, { throwIfNoEntry: false })?.isDirectory()) {
        return null
      }
      revDir = realPathOf(candidateRevDir)
      for (const key of collectSnapshotCandidateKeys(revDir, job.taskNumber)) {
        candidateKeys.add(key)
      }
    } else {
      const collected = collectCardReviewSnapshotEntries({
        projectDir: realProject,
        boardDir: realBoard,
        stateDir: realState,
        taskNumber: job.taskNumber,
        cardPath: job.cardPath,
        cardContent: job.cardContent,
      })
      for (const key of Object.keys(collected)) candidateKeys.add(key)

      // Expand sibling files inside subdirectories containing HTML entries under files/ so
      // multi-file web apps that dynamically fetch local assets also warm completely.
      for (const key of [...candidateKeys]) {
        if (candidateKeys.size >= PREVIEW_CACHE_MAX_FILES) break
        if (!key.startsWith('files/') || !/\.(?:html?|htm)$/i.test(key)) continue
        const rel = key.slice('files/'.length)
        const dirRel = path.posix.dirname(rel)
        if (!dirRel || dirRel === '.') continue
        const absDir = path.resolve(roots.assets, ...dirRel.split('/'))
        if (!absDir.startsWith(roots.assets + path.sep) || realPathOf(absDir) !== absDir) continue
        try {
          for (const abs of bundleFiles(absDir, true).values()) {
            if (candidateKeys.size >= PREVIEW_CACHE_MAX_FILES) break
            if (!abs.startsWith(roots.assets + path.sep) || realPathOf(abs) !== abs) continue
            const memberRel = path.relative(roots.assets, abs).split(path.sep).join('/')
            if (isValidGatewayRelPath(memberRel) && !isInternalSnapshotRelPath(memberRel)) {
              candidateKeys.add(`files/${memberRel}`)
            }
          }
        } catch {
          // Best-effort sibling expansion.
        }
      }
    }

    const eligible: CandidateFile[] = []
    for (const key of candidateKeys) {
      if (signal?.aborted) return null
      const slash = key.indexOf('/')
      if (slash <= 0) continue
      const scope = key.slice(0, slash)
      const relPath = key.slice(slash + 1)
      if (!isGatewayScope(scope) || isBlockedGatewayRelPath(scope, relPath) || isInternalSnapshotRelPath(relPath)) continue
      if (scope === 'board' && isOtherTaskBoardCard(relPath, job.taskNumber)) continue
      if (scope === 'project' && isPreviewCacheProjectRawMediaPath(relPath)) continue

      let absFile: string | null = null
      if (rev !== null) {
        const snap = await resolveSnapshotEntry({
          projectDir: realProject,
          stateDir: realState,
          taskNumber: job.taskNumber,
          rev,
          scope,
          relPath,
        })
        absFile = snap?.file ?? null
      } else {
        absFile = resolveScopeAbsFile(scope, relPath, roots)
      }
      if (!absFile) continue

      let info: fs.Stats
      try {
        info = await lstat(absFile)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      const maxBytes = scope === 'project' ? PREVIEW_CACHE_PROJECT_MAX_FILE_BYTES : PREVIEW_CACHE_MAX_FILE_BYTES
      if (info.size > maxBytes) continue
      eligible.push({ key, scope, relPath, absFile, stat: info })
    }

    // Prioritize lightweight web/text/image/PDF assets over larger finished media within the task budget.
    eligible.sort((a, b) => {
      const pDiff = entryPriority(a.key, a.stat.size) - entryPriority(b.key, b.stat.size)
      if (pDiff !== 0) return pDiff
      return a.stat.size - b.stat.size || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    })

    const manifestBlobSizes = new Map<string, number>()
    let manifestUniqueBytes = 0
    const reserveBlob = (item: BlobUploadItem): boolean => {
      if (item.size > PREVIEW_CACHE_MAX_FILE_BYTES) return false
      if (!manifestBlobSizes.has(item.sha256)) {
        if (manifestUniqueBytes + item.size > PREVIEW_CACHE_MAX_TASK_BYTES) return false
        manifestBlobSizes.set(item.sha256, item.size)
        manifestUniqueBytes += item.size
      }
      if (!uploadBlobs.has(item.sha256)) {
        uploadBlobs.set(item.sha256, item)
      }
      return true
    }

    const draftEntries: Record<string, ManifestEntry> = {}
    for (const item of eligible) {
      if (signal?.aborted) return null
      if (Object.keys(draftEntries).length >= PREVIEW_CACHE_MAX_FILES) break

      let fingerprint: string
      let rawSha256: string
      try {
        fingerprint = await fastFileFingerprint(item.absFile, item.stat)
        rawSha256 = item.stat.size <= FAST_HASH_THRESHOLD ? fingerprint : await fileSha256(item.absFile)
      } catch {
        continue
      }

      const entry: ManifestEntry = {
        fingerprint,
        source_size: item.stat.size,
      }

      const rawMime = guessMime(item.absFile)
      if (reserveBlob({ sha256: rawSha256, size: item.stat.size, contentType: rawMime, payload: { filePath: item.absFile } })) {
        entry.raw = { sha256: rawSha256, size: item.stat.size, content_type: rawMime }
      }

      if (entry.raw && isMediaMime(rawMime) && await hasFfprobe()) {
        const probe = await probeMediaFile(item.absFile, statFingerprint(item.stat), item.stat.size, rawMime).catch(() => null)
        if (probe) entry.media_native = probe.nativeCompatible
      }

      // 1. Sandbox-transformed HTML, TSX, CSS (bridged + relative project: + versioned subresources).
      if (SANDBOX_TRANSFORM_EXT_RE.test(item.relPath) && item.stat.size <= TEXT_BUFFER_LIMIT) {
        const rendered = await openGatewayFile({
          method: 'GET',
          project: job.project,
          task: job.taskId,
          taskNumber: job.taskNumber,
          scope: item.scope,
          relPath: item.relPath,
          sandbox: true,
          ...(rev !== null ? { rev } : {}),
          transport: 'tunnel',
          signal,
          headers: {},
          projectDirs,
        }).catch(() => null)
        if (rendered?.ok && rendered.bytes) {
          const bytes = rendered.bytes
          const sandboxSha = createHash('sha256').update(bytes).digest('hex')
          const ct = rendered.headers['content-type'] ?? 'text/html; charset=utf-8'
          const canvasSize = rendered.headers['x-wildcrane-canvas-size']
          if (reserveBlob({ sha256: sandboxSha, size: bytes.byteLength, contentType: ct, payload: bytes })) {
            entry.sandbox = {
              sha256: sandboxSha,
              size: bytes.byteLength,
              content_type: ct,
              ...(canvasSize ? { canvas_size: canvasSize } : {}),
            }
          }
        } else if (rendered?.ok && rendered.file) {
          await rendered.file.close().catch(() => {})
        }
      }

      // 2. Downsampled raster image preview (`?view=preview`).
      if (isPreviewableRasterPath(item.relPath)) {
        if (item.stat.size <= GATEWAY_IMAGE_PREVIEW_MIN_BYTES) {
          if (entry.raw) entry.preview_fallback_raw = true
        } else {
          const previewRes = await openGatewayFile({
            method: 'GET',
            project: job.project,
            task: job.taskId,
            taskNumber: job.taskNumber,
            scope: item.scope,
            relPath: item.relPath,
            sandbox: false,
            view: 'preview',
            ...(rev !== null ? { rev } : {}),
            transport: 'tunnel',
            signal,
            headers: {},
            projectDirs,
          }).catch(() => null)
          if (previewRes?.ok) {
            const isDownsampled = Boolean(previewRes.headers.etag?.endsWith(':preview"'))
            try {
              if (isDownsampled && previewRes.file) {
                const previewBytes = await previewRes.file.readFile()
                const previewSha = createHash('sha256').update(previewBytes).digest('hex')
                const ct = previewRes.headers['content-type'] ?? 'image/webp'
                if (reserveBlob({ sha256: previewSha, size: previewBytes.byteLength, contentType: ct, payload: previewBytes })) {
                  entry.preview = { sha256: previewSha, size: previewBytes.byteLength, content_type: ct }
                }
              } else if (!isDownsampled && entry.raw) {
                entry.preview_fallback_raw = true
              }
            } catch {
              // Skip preview variant if reading failed.
            } finally {
              if (previewRes.file) await previewRes.file.close().catch(() => {})
            }
          }
        }
      }

      // 3. Already-cached Office PDF preview (`?view=pdf`), never spawning LibreOffice during background warm-up.
      const existingPdf = await openExistingOfficePdfPreview(item.absFile, fingerprint).catch(() => null)
      if (existingPdf) {
        await existingPdf.file.close().catch(() => {})
        if (existingPdf.size <= PREVIEW_CACHE_MAX_FILE_BYTES) {
          try {
            const pdfSha = await fileSha256(existingPdf.path)
            if (reserveBlob({
              sha256: pdfSha,
              size: existingPdf.size,
              contentType: 'application/pdf',
              payload: { filePath: existingPdf.path },
            })) {
              entry.pdf = { sha256: pdfSha, size: existingPdf.size, content_type: 'application/pdf' }
            }
          } catch {
            // Ignore disappeared cached PDF.
          }
        }
      }

      if (entry.raw || entry.sandbox || entry.preview || entry.pdf) {
        draftEntries[item.key] = entry
      }
    }

    // Collect task fingerprints manifest (`GET /gateway/fingerprints`) ONLY for live latest.json.
    let fingerprints: { files: Record<string, string>; sizes: Record<string, number> } | undefined
    if (rev === null) {
      const fpRes = await openGatewayFile({
        method: 'GET',
        project: job.project,
        task: job.taskId,
        taskNumber: job.taskNumber,
        scope: 'files',
        relPath: '__fingerprints',
        sandbox: false,
        view: 'fingerprints',
        transport: 'tunnel',
        signal,
        headers: {},
        projectDirs,
      }).catch(() => null)
      if (fpRes?.ok && fpRes.bytes) {
        try {
          const parsed = JSON.parse(fpRes.bytes.toString('utf8')) as { files?: Record<string, string>; sizes?: Record<string, number> }
          if (parsed.files && parsed.sizes) {
            fingerprints = { files: parsed.files, sizes: parsed.sizes }
          }
        } catch {
          // Ignore malformed fingerprints.
        }
      }
    }

    // Collect bundle directory listings (`?view=bundle-files`).
    const bundleCardPath = rev !== null ? (job.revCardPath ?? job.cardPath) : job.cardPath
    const bundleCardBody = rev !== null ? (job.revCardContent ?? job.cardContent) : job.cardContent
    const bundleDirKeys = collectBundleDirKeys({
      cardBody: bundleCardBody,
      cardPath: bundleCardPath,
      taskNumber: job.taskNumber,
      assetsRoot: roots.assets,
      realBoard,
      ...(revDir ? { revDir } : {}),
    })
    const bundles: Record<string, string[]> = {}
    for (const dirKey of bundleDirKeys) {
      if (signal?.aborted) return null
      const slash = dirKey.indexOf('/')
      const scope = dirKey.slice(0, slash) as GatewayScope
      const relDir = dirKey.slice(slash + 1)
      const listed = await openGatewayFile({
        method: 'GET',
        project: job.project,
        task: job.taskId,
        taskNumber: job.taskNumber,
        scope,
        relPath: relDir,
        sandbox: false,
        view: 'bundle-files',
        ...(rev !== null ? { rev } : {}),
        transport: 'tunnel',
        signal,
        headers: {},
        projectDirs,
      }).catch(() => null)
      if (listed?.ok && listed.bytes) {
        try {
          const parsed = JSON.parse(listed.bytes.toString('utf8')) as { files?: string[] }
          if (Array.isArray(parsed.files)) bundles[dirKey] = parsed.files
        } catch {
          // Ignore malformed listing.
        }
      }
    }

    if (Object.keys(draftEntries).length === 0 && !fingerprints && Object.keys(bundles).length === 0) {
      return null
    }
    return { rev, entries: draftEntries, bundles, ...(fingerprints ? { fingerprints } : {}) }
  }

  const hasValidRev = job.rev !== undefined && job.rev !== null && Number.isSafeInteger(job.rev) && job.rev >= 0
  const latestDraft = await buildDraft(null)
  if (signal?.aborted) return { warmed: false, uploaded: 0, entries: 0, reason: 'aborted' }
  const revDraft = hasValidRev ? await buildDraft(job.rev!) : null
  if (signal?.aborted) return { warmed: false, uploaded: 0, entries: 0, reason: 'aborted' }

  if (!latestDraft && !revDraft) {
    return { warmed: false, uploaded: 0, entries: 0, reason: 'empty' }
  }

  // Batch-check missing blobs in Cloud R2 once across latest & rev manifests (reusing upload_token).
  const allBlobs = [...uploadBlobs.values()]
  const missingSet = new Set<string>()
  let uploadToken: string | undefined

  const batches = allBlobs.length > 0
    ? Array.from({ length: Math.ceil(allBlobs.length / CHECK_BATCH_SIZE) }, (_, i) =>
        allBlobs.slice(i * CHECK_BATCH_SIZE, (i + 1) * CHECK_BATCH_SIZE),
      )
    : [[]]

  for (const batch of batches) {
    if (signal?.aborted) return { warmed: false, uploaded: 0, entries: 0, reason: 'aborted' }
    const checked = await checkBlobs(
      job.taskId,
      batch.map(b => ({ sha256: b.sha256, size: b.size })),
      uploadToken,
      signal,
    )
    if (!checked.ok) {
      logSync('preview-cache.check_failed', { task: job.taskId, code: checked.code ?? 'error' })
      return { warmed: false, uploaded: 0, entries: 0, reason: checked.code ?? 'check_failed' }
    }
    if (!checked.value.enabled || !checked.value.upload_token) {
      disabledUntil = Date.now() + DISABLED_COOLDOWN_MS
      return { warmed: false, uploaded: 0, entries: 0, reason: 'disabled' }
    }
    uploadToken = checked.value.upload_token
    for (const sha of checked.value.missing) missingSet.add(sha)
  }

  if (!uploadToken) {
    return { warmed: false, uploaded: 0, entries: 0, reason: 'no_token' }
  }

  // Track which blobs are confirmed present in R2 (already present or uploaded here).
  const readyShas = new Set<string>()
  for (const blob of allBlobs) {
    if (!missingSet.has(blob.sha256)) readyShas.add(blob.sha256)
  }

  // Upload missing blobs with bounded low concurrency.
  const toUpload = allBlobs.filter(b => missingSet.has(b.sha256))
  let uploaded = 0
  let cursor = 0
  const uploadWorkers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, toUpload.length) }, async () => {
    while (cursor < toUpload.length) {
      if (signal?.aborted) return
      const item = toUpload[cursor++]!
      const res = await putBlob(item.sha256, uploadToken!, item.payload, item.size, item.contentType, signal)
      if (res.ok && res.value.stored) {
        readyShas.add(item.sha256)
        uploaded++
      } else {
        logSync('preview-cache.blob_failed', { task: job.taskId, sha: item.sha256.slice(0, 12), code: res.ok ? 'not_stored' : (res.code ?? 'error') })
      }
    }
  })
  await Promise.all(uploadWorkers)
  if (signal?.aborted) return { warmed: false, uploaded, entries: 0, reason: 'aborted' }

  // Build final manifest entries referencing ONLY confirmed blobs in R2.
  const finalizeEntries = (draftEntries: Record<string, ManifestEntry>): Record<string, ManifestEntry> => {
    const entries: Record<string, ManifestEntry> = {}
    for (const [key, entry] of Object.entries(draftEntries)) {
      const clean: ManifestEntry = {}
      if (entry.raw && readyShas.has(entry.raw.sha256)) clean.raw = entry.raw
      if (entry.sandbox && readyShas.has(entry.sandbox.sha256)) clean.sandbox = entry.sandbox
      if (entry.preview && readyShas.has(entry.preview.sha256)) clean.preview = entry.preview
      if (entry.preview_fallback_raw && clean.raw) clean.preview_fallback_raw = true
      if (entry.media_native !== undefined && clean.raw) clean.media_native = entry.media_native
      if (entry.pdf && readyShas.has(entry.pdf.sha256)) clean.pdf = entry.pdf
      if (clean.raw || clean.sandbox || clean.preview || clean.pdf) {
        if (entry.fingerprint) clean.fingerprint = entry.fingerprint
        if (entry.source_size !== undefined) clean.source_size = entry.source_size
        entries[key] = clean
      }
    }
    return entries
  }

  let latestEntryCount = 0
  let revEntryCount = 0
  let anyCommitted = false
  let lastErrorCode: string | undefined

  if (latestDraft) {
    const entries = finalizeEntries(latestDraft.entries)
    latestEntryCount = Object.keys(entries).length
    const manifest: Record<string, unknown> = {
      v: 1,
      target: 'latest',
      updated_at: Date.now(),
      entries,
      ...(Object.keys(latestDraft.bundles).length ? { bundles: latestDraft.bundles } : {}),
      ...(latestDraft.fingerprints ? { fingerprints: latestDraft.fingerprints } : {}),
    }
    const committed = await putManifest(job.taskId, uploadToken, manifest, signal, { rev: null })
    if (committed.ok) {
      anyCommitted = true
    } else {
      lastErrorCode = committed.code ?? 'manifest_failed'
      logSync('preview-cache.manifest_failed', { task: job.taskId, target: 'latest', code: lastErrorCode })
    }
  }

  if (revDraft && revDraft.rev !== null) {
    const entries = finalizeEntries(revDraft.entries)
    revEntryCount = Object.keys(entries).length
    if (revEntryCount > 0 || Object.keys(revDraft.bundles).length > 0) {
      const manifest: Record<string, unknown> = {
        v: 1,
        target: 'rev',
        rev: revDraft.rev,
        updated_at: Date.now(),
        entries,
        ...(Object.keys(revDraft.bundles).length ? { bundles: revDraft.bundles } : {}),
      }
      const committed = await putManifest(job.taskId, uploadToken, manifest, signal, { rev: revDraft.rev })
      if (committed.ok) {
        anyCommitted = true
      } else {
        lastErrorCode = committed.code ?? 'manifest_failed'
        logSync('preview-cache.manifest_failed', { task: job.taskId, target: 'rev', rev: revDraft.rev, code: lastErrorCode })
      }
    }
  }

  const totalEntries = latestEntryCount || revEntryCount
  if (!anyCommitted) {
    return { warmed: false, uploaded, entries: totalEntries, reason: lastErrorCode ?? 'manifest_failed' }
  }

  logSync('preview-cache.warmed', {
    task: job.taskId,
    entries: latestEntryCount,
    ...(revDraft ? { rev: revDraft.rev, rev_entries: revEntryCount } : {}),
    uploaded,
  })
  return { warmed: true, uploaded, entries: totalEntries }
}

// --- Background debounced FIFO warm-up scheduler ----------------------------

const queuedJobs = new Map<string, PreviewCacheWarmJob>()
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
const readyQueue: string[] = []
let activeAbort: AbortController | null = null
let draining = false

async function drainWarmQueue(): Promise<void> {
  if (draining) return
  draining = true
  try {
    while (readyQueue.length > 0) {
      const taskId = readyQueue.shift()!
      const job = queuedJobs.get(taskId)
      if (!job) continue
      queuedJobs.delete(taskId)
      const abort = new AbortController()
      activeAbort = abort
      try {
        await warmTaskPreviewCache(job, abort.signal)
      } catch {
        // Silent degradation: never surface background warm-up failures.
      } finally {
        if (activeAbort === abort) activeAbort = null
      }
    }
  } finally {
    draining = false
  }
}

/** Fire-and-forget, coalesced per-task background warm-up triggered after board/output sync. */
export function schedulePreviewCacheWarm(job: PreviewCacheWarmJob): void {
  if (!isValidGatewayTaskId(job.taskId) || !Number.isSafeInteger(job.taskNumber) || job.taskNumber <= 0) return
  if (Date.now() < disabledUntil) return

  if (!queuedJobs.has(job.taskId) && queuedJobs.size >= MAX_PENDING_TASKS) {
    const oldest = queuedJobs.keys().next().value
    if (oldest) {
      queuedJobs.delete(oldest)
      const t = debounceTimers.get(oldest)
      if (t) clearTimeout(t)
      debounceTimers.delete(oldest)
    }
  }
  const existing = queuedJobs.get(job.taskId)
  const hasIncomingRev = job.rev !== undefined && job.rev !== null && Number.isSafeInteger(job.rev) && job.rev >= 0
  const hasExistingRev = existing?.rev !== undefined && existing.rev !== null && Number.isSafeInteger(existing.rev) && existing.rev >= 0
  const mergedJob: PreviewCacheWarmJob = hasIncomingRev
    ? {
        ...job,
        revCardPath: job.revCardPath ?? job.cardPath,
        revCardContent: job.revCardContent ?? job.cardContent,
      }
    : hasExistingRev
      ? {
          ...job,
          rev: existing.rev,
          revCardPath: existing.revCardPath ?? existing.cardPath,
          revCardContent: existing.revCardContent ?? existing.cardContent,
        }
      : job
  queuedJobs.set(job.taskId, mergedJob)

  const prev = debounceTimers.get(job.taskId)
  if (prev) clearTimeout(prev)
  const timer = setTimeout(() => {
    debounceTimers.delete(job.taskId)
    if (!queuedJobs.has(job.taskId)) return
    if (!readyQueue.includes(job.taskId)) readyQueue.push(job.taskId)
    void drainWarmQueue()
  }, DEBOUNCE_MS)
  timer.unref?.()
  debounceTimers.set(job.taskId, timer)
}

/** Inspect a queued (not yet drained) warm-up job for unit tests. */
export function peekPendingPreviewCacheWarmJob(taskId: string): PreviewCacheWarmJob | undefined {
  return queuedJobs.get(taskId)
}

/** Abort any active warm-up and clear pending tasks (called on Runner close or account switch). */
export function stopPreviewCacheWarm(): void {
  for (const timer of debounceTimers.values()) clearTimeout(timer)
  debounceTimers.clear()
  queuedJobs.clear()
  readyQueue.length = 0
  activeAbort?.abort()
  activeAbort = null
}
