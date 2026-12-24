// Unified read-only file resolver and response builder shared by the local
// file gateway (127.0.0.1:47822) and the Cloud streaming tunnel (#2091).

import { createHash } from 'node:crypto'
import { constants, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

import { drawMockup, MockupAccessError } from '../../cli/src/lib/draw-mockup'
import { isHtmlFile, scopedMockup } from '../../cli/src/lib/dress-page'
import { assertBoardStatePath, projectStateDir, realPathOf } from '../../cli/src/lib/machine/project'
import { compileMotionPreview, motionPreviewError } from '../../cli/src/lib/motion-preview'
import { TEXT_BUFFER_LIMIT } from '../../cli/src/lib/shared/file-limits'
import { numberOfCard } from '../../cli/src/lib/shared/board-files'
import { fastFileFingerprint, fastFileFingerprintSync, contentType as assetContentType } from '../../cli/src/lib/cloud/asset-files'
import { encodeFileReferencePath, splitFileReference } from '../../preview-components/src/internal/file-references'
import { hyperframeSize, motionSandboxDocument, prependToHead } from '../../preview-components/src/internal/hyperframe-document'
import { previewCanvasSize, type CanvasSize } from '../../preview-components/src/internal/preview-canvas'
import { decodeFilePath, projectAssetPath } from '../../preview-components/src/internal/task-assets'
import { rangeResponse, type ByteRange } from '../../shared/asset-range'
import {
  gatewayCacheControl,
  isBlockedBoardRelPath,
  isBlockedProjectRelPath,
  isValidGatewayRelPath,
  isValidGatewayRoot,
  type GatewayScope,
  type GatewayTransport,
  type GatewayView,
} from '../../shared/gateway-protocol'
import { htmlPreviewBridge } from '../../shared/html-preview-bridge.js'
import { localProject } from './cache'
import { allowedProjects, existingManagedProjects, managedProjectDir } from './folders'
import {
  clearProjectAllowlistCache,
  getTaskAllowedRefs,
  isBoardDirAllowed,
  isBoardFileAllowed,
  isProjectFileAllowed,
} from './gateway-project-allowlist'
import {
  buildHlsPlaylist,
  buildMediaInfo,
  checkMediaTools,
  clearMediaHlsCaches,
  openHlsSegment,
  probeMediaFile,
  type MediaProbeResult,
} from './media-hls'
import { clearImagePreviewCacheState, openImagePreview } from './image-preview'
import { clearOfficePdfCacheState, openOfficePdfPreview } from './office-cache'
import { appendRevQuery, appendVersionQuery, rewriteCssAssetRefs, rewriteHtmlAssetRefs } from './project-refs'
import { hasSnapshotEntry, isInternalSnapshotRelPath, resolveSnapshotEntry, SNAPSHOT_POINTER_SUFFIX } from './review-snapshots'

const MAX_HASH_CACHE = 512
const MAX_HTML_BUFFER_BYTES = TEXT_BUFFER_LIMIT
const MAX_BUNDLE_LIST_FILES = 2048
const MAX_FINGERPRINT_FILES = 512
const MAX_FINGERPRINT_TOOLS_FILES = 128
const FINGERPRINT_HASH_CONCURRENCY = 16
const SHA256_RE = /^[a-f0-9]{64}$/

interface RenderedCacheEntry {
  deps: Array<{ file: string; fingerprint: string }>
  bytes: Buffer
  sha256: string
  canvasSize?: CanvasSize
  motionSize?: CanvasSize
}

const hashCache = new Map<string, { fingerprint: string; sha256: string }>()
const renderedCache = new Map<string, RenderedCacheEntry>()
const extraProjectDirs = new Map<string, string>()

export function rememberProjectDir(project: string, dir: string): void {
  extraProjectDirs.set(project, realPathOf(dir))
}

export function clearGatewayFileCaches(): void {
  hashCache.clear()
  renderedCache.clear()
  extraProjectDirs.clear()
  clearProjectAllowlistCache()
  clearMediaHlsCaches()
  clearImagePreviewCacheState()
  clearOfficePdfCacheState()
}

export interface GatewayFileRequest {
  method: 'GET' | 'HEAD'
  project: string
  task: string
  taskNumber: number
  scope: GatewayScope
  relPath: string
  sandbox: boolean
  motion?: boolean
  root?: string | null
  versionParam?: string | null
  view?: GatewayView
  seg?: number
  rev?: number | null
  transport?: GatewayTransport
  signal?: AbortSignal
  headers: {
    range?: string | null
    'if-range'?: string | null
    'if-none-match'?: string | null
  }
  /** Optional override for tests. */
  projectDirs?: () => string[]
}

export type GatewayFileResult =
  | {
    ok: true
    status: number
    headers: Record<string, string>
    /** Present when streaming from an open file descriptor (caller MUST close). */
    file?: FileHandle
    range?: ByteRange | null
    /** Present when returning small in-memory bytes (e.g., bridged HTML). */
    bytes?: Buffer
    hasBody: boolean
    isHtml: boolean
  }
  | {
    ok: false
    status: number
    code: string
    message: string
    retryAfter?: number
  }

function statFingerprint(stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
}

async function computeSha256(
  filePath: string,
  fingerprint: string,
  statInfo: { size: number; mtimeMs: number },
): Promise<string> {
  const cached = hashCache.get(filePath)
  if (cached && cached.fingerprint === fingerprint) {
    hashCache.delete(filePath)
    hashCache.set(filePath, cached)
    return cached.sha256
  }
  const digest = await fastFileFingerprint(filePath, statInfo)
  if (hashCache.size >= MAX_HASH_CACHE) hashCache.delete(hashCache.keys().next().value!)
  hashCache.set(filePath, { fingerprint, sha256: digest })
  return digest
}

function computeSha256Sync(
  filePath: string,
  fingerprint: string,
  statInfo: { size: number; mtimeMs: number },
): string {
  const cached = hashCache.get(filePath)
  if (cached && cached.fingerprint === fingerprint) {
    hashCache.delete(filePath)
    hashCache.set(filePath, cached)
    return cached.sha256
  }
  const digest = fastFileFingerprintSync(filePath, statInfo)
  if (hashCache.size >= MAX_HASH_CACHE) hashCache.delete(hashCache.keys().next().value!)
  hashCache.set(filePath, { fingerprint, sha256: digest })
  return digest
}

function findAuthorizedProjectDir(project: string, dirs: string[], customDirs = false): string | null {
  const realAllowed = dirs.map(d => realPathOf(d))
  for (const dir of realAllowed) {
    if (localProject(dir) === project) return dir
  }
  const remembered = extraProjectDirs.get(project)
  if (remembered && realAllowed.some(dir => dir === remembered)) return remembered
  if (!customDirs) {
    const managed = managedProjectDir(project)
    if (managed) {
      const realManaged = realPathOf(managed)
      if (realAllowed.some(dir => dir === realManaged)) return realManaged
    }
  }
  return null
}

async function isRenderedCacheFresh(entry: RenderedCacheEntry): Promise<boolean> {
  for (const dep of entry.deps) {
    try {
      const s = await lstat(dep.file)
      if (!s.isFile() || statFingerprint(s) !== dep.fingerprint) return false
    } catch {
      return false
    }
  }
  return true
}

function storeRenderedCache(key: string, entry: RenderedCacheEntry): void {
  if (renderedCache.has(key)) renderedCache.delete(key)
  else if (renderedCache.size >= 128) renderedCache.delete(renderedCache.keys().next().value!)
  renderedCache.set(key, entry)
}

async function resolveSafeFile(
  projectDir: string,
  taskNumber: number,
  scope: GatewayScope,
  relPath: string,
): Promise<{ file: string; scopeRoot: string; state: string } | null> {
  if (!isValidGatewayRelPath(relPath)) return null
  const board = path.join(projectDir, '.akb', 'kanban')
  const state = projectStateDir(board, projectDir)
  const segments = relPath.split('/')

  let roots: string[]
  if (scope === 'files') {
    if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0) return null
    roots = [path.join(realPathOf(state), 'assets', String(taskNumber))]
  } else if (scope === 'board') {
    if (isBlockedBoardRelPath(relPath)) return null
    if (!isBoardFileAllowed(projectDir, board, state, taskNumber, relPath)) return null
    roots = [realPathOf(board)]
  } else if (scope === 'tools') {
    if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0) return null
    roots = [path.join(realPathOf(state), 'tools', String(taskNumber))]
  } else if (scope === 'project') {
    if (isBlockedProjectRelPath(relPath)) return null
    if (!isProjectFileAllowed(projectDir, board, state, taskNumber, relPath)) return null
    roots = [realPathOf(projectDir)]
  } else {
    return null
  }

  for (const root of roots) {
    let realRoot: string
    try {
      realRoot = await realpath(root)
    } catch {
      continue
    }
    const candidate = path.resolve(realRoot, ...segments)
    if (!candidate.startsWith(realRoot + path.sep)) return null
    if (scope !== 'project') {
      try {
        assertBoardStatePath(candidate, state, taskNumber)
      } catch {
        return null
      }
    }
    let resolved: string
    try {
      resolved = await realpath(candidate)
    } catch {
      continue
    }
    // Reject any symlink in the path (target must equal canonical candidate and stay under realRoot).
    if (resolved !== candidate || !resolved.startsWith(realRoot + path.sep)) return null
    return { file: resolved, scopeRoot: realRoot, state }
  }
  return null
}

function isAllowedProjectAbsFile(
  scopeRoot: string,
  projectDir: string,
  board: string,
  state: string,
  taskNumber: number,
  absFile: string,
  rev?: number | null,
): boolean {
  const realFile = realPathOf(absFile)
  if (realFile !== absFile || !realFile.startsWith(scopeRoot + path.sep)) return false
  const rel = path.relative(scopeRoot, realFile).split(path.sep).join('/')
  if (!isValidGatewayRelPath(rel) || isBlockedProjectRelPath(rel)) return false
  if (rev !== undefined && rev !== null && hasSnapshotEntry({ stateDir: state, taskNumber, rev, scope: 'project', relPath: rel })) {
    return true
  }
  return isProjectFileAllowed(projectDir, board, state, taskNumber, rel)
}

function isOtherTaskBoardCard(relPath: string, taskNumber: number): boolean {
  const n = numberOfCard(relPath.toLowerCase())
  return n !== null && n !== taskNumber
}

function isAllowedBoardAbsFile(
  scopeRoot: string,
  projectDir: string,
  board: string,
  state: string,
  taskNumber: number,
  absFile: string,
  rev?: number | null,
): boolean {
  const realFile = realPathOf(absFile)
  if (realFile !== absFile || !realFile.startsWith(scopeRoot + path.sep)) return false
  const rel = path.relative(scopeRoot, realFile).split(path.sep).join('/')
  if (!isValidGatewayRelPath(rel) || isBlockedBoardRelPath(rel) || isOtherTaskBoardCard(rel, taskNumber)) return false
  if (rev !== undefined && rev !== null && hasSnapshotEntry({ stateDir: state, taskNumber, rev, scope: 'board', relPath: rel })) {
    return true
  }
  return isBoardFileAllowed(projectDir, board, state, taskNumber, rel)
}

async function resolveMotionBundleRoot(
  scope: GatewayScope,
  scopeRoot: string,
  state: string,
  taskNumber: number,
  realFile: string,
  rawRoot: string | null | undefined,
): Promise<string | null> {
  if (rawRoot === undefined || rawRoot === null) {
    const dir = path.dirname(realFile)
    return dir === scopeRoot || dir.startsWith(scopeRoot + path.sep) ? dir : null
  }
  if (!isValidGatewayRoot(rawRoot)) return null
  if (rawRoot === '.') {
    // Never allow bundling the entire project or board root under project:/board: scope.
    if (scope === 'project' || scope === 'board') return null
    return realFile.startsWith(scopeRoot + path.sep) ? scopeRoot : null
  }
  const segments = rawRoot.split('/')
  if (scope === 'board' && isBlockedBoardRelPath(rawRoot)) {
    return null
  }
  if (scope === 'project' && isBlockedProjectRelPath(rawRoot)) {
    return null
  }
  const candidate = path.resolve(scopeRoot, ...segments)
  if (!candidate.startsWith(scopeRoot + path.sep)) return null
  try {
    if (scope !== 'project') assertBoardStatePath(candidate, state, taskNumber)
    const resolved = await realpath(candidate)
    if (resolved !== candidate || !resolved.startsWith(scopeRoot + path.sep)) return null
    const info = await lstat(resolved)
    if (!info.isDirectory()) return null
    if (!realFile.startsWith(resolved + path.sep)) return null
    return resolved
  } catch {
    return null
  }
}

function guessContentType(filePath: string): string {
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
    '.vtt': 'text/vtt; charset=utf-8',
  }
  return extra[ext] ?? assetContentType(filePath)
}

function injectHtmlBridge(html: string): string {
  if (html.includes('wildcrane-preview-bridge') || html.includes(htmlPreviewBridge)) return html
  return prependToHead(html, htmlPreviewBridge)
}

const MOTION_PROJECT_SENTINEL = '/__wc_project_ref__/'

function relativeProjectGatewayUrl(
  scope: GatewayScope,
  baseDirRel: string,
  relPath: string,
  suffix = '',
  rev?: number | null,
  version?: string | null,
): string {
  const depth = 1 + (baseDirRel ? baseDirRel.split('/').filter(Boolean).length : 0)
  const prefix = '../'.repeat(depth)
  const withRev = appendRevQuery(
    `${prefix}project/${encodeFileReferencePath(relPath.split('/'))}${suffix}`,
    rev,
  )
  return appendVersionQuery(withRev, version)
}

function relativeMotionBaseHref(entryDirRel: string, baseDirRel: string): string {
  const rel = path.posix.relative(entryDirRel || '.', baseDirRel || '.')
  if (!rel || rel === '.') return './'
  return `${rel.split('/').map(seg => (seg === '..' || seg === '.' ? seg : encodeURIComponent(seg))).join('/')}/`
}

interface SubresourceContext {
  task: string
  projectDir: string
  board: string
  state: string
  taskNumber: number
  scope: GatewayScope
  scopeRoot: string
  baseDir: string
  rev?: number | null
  depFingerprints: Map<string, string>
  visitedCss?: Set<string>
}

function isStaticSubresourceExt(ext: string): boolean {
  return ext !== '.html' && ext !== '.htm' && ext !== '.tsx'
}

function resolveSnapshotFileSync(state: string, taskNumber: number, rev: number, scope: GatewayScope, relPath: string): string | null {
  if (isInternalSnapshotRelPath(relPath)) return null
  const snapRoot = realPathOf(path.join(state, 'snapshots', String(taskNumber), `rev-${rev}`, scope))
  const candidate = path.resolve(snapRoot, ...relPath.split('/'))
  if (!candidate.startsWith(snapRoot + path.sep)) return null
  if (realPathOf(candidate) !== candidate) return null
  try {
    const info = lstatSync(candidate)
    if (info.isFile()) return candidate
  } catch { /* ignore */ }
  return null
}

function renderSandboxCssSync(cssFile: string, ctx: SubresourceContext): { bytes: Buffer; sha256: string } | null {
  const visited = ctx.visitedCss ?? new Set<string>()
  if (visited.has(cssFile)) return null
  let cssStat: ReturnType<typeof lstatSync>
  try {
    cssStat = lstatSync(cssFile)
  } catch {
    return null
  }
  if (!cssStat.isFile() || cssStat.size > MAX_HTML_BUFFER_BYTES) return null
  const cssFp = statFingerprint(cssStat)
  ctx.depFingerprints.set(cssFile, cssFp)

  const cacheKey = `css:${ctx.task}:${ctx.scope}:${cssFile}:rev:${ctx.rev ?? 'live'}`
  const existing = renderedCache.get(cacheKey)
  if (existing) {
    let fresh = true
    for (const dep of existing.deps) {
      try {
        const s = lstatSync(dep.file)
        if (!s.isFile() || statFingerprint(s) !== dep.fingerprint) {
          fresh = false
          break
        }
      } catch {
        fresh = false
        break
      }
    }
    if (fresh) {
      for (const dep of existing.deps) {
        if (!ctx.depFingerprints.has(dep.file)) ctx.depFingerprints.set(dep.file, dep.fingerprint)
      }
      return { bytes: existing.bytes, sha256: existing.sha256 }
    }
  }

  let rawBytes: Buffer
  try {
    rawBytes = readFileSync(cssFile)
  } catch {
    return null
  }
  const cssText = rawBytes.toString('utf8')
  const childDeps = new Map<string, string>([[cssFile, cssFp]])
  const nextVisited = new Set(visited)
  nextVisited.add(cssFile)
  const childCtx: SubresourceContext = {
    ...ctx,
    baseDir: path.dirname(cssFile),
    depFingerprints: childDeps,
    visitedCss: nextVisited,
  }
  const { rewriteProject, resolveLocalVersion } = buildSubresourceResolvers(childCtx)
  const rewritten = rewriteCssAssetRefs(cssText, rewriteProject, ctx.rev, resolveLocalVersion)
  const bytes = rewritten === cssText ? rawBytes : Buffer.from(rewritten, 'utf8')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const deps = [...childDeps.entries()].map(([file, fingerprint]) => ({ file, fingerprint }))
  storeRenderedCache(cacheKey, { deps, bytes, sha256 })
  for (const [file, fingerprint] of childDeps) {
    if (!ctx.depFingerprints.has(file)) ctx.depFingerprints.set(file, fingerprint)
  }
  return { bytes, sha256 }
}

function buildSubresourceResolvers(ctx: SubresourceContext): {
  rewriteProject: (rawSrc: string) => string | null
  resolveLocalVersion: (rawSrc: string) => string | null
} {
  const realProject = realPathOf(ctx.projectDir)
  const hasRev = ctx.rev !== undefined && ctx.rev !== null

  const versionOfFile = (absFile: string, isCssScope: boolean): string | null => {
    const ext = path.extname(absFile).toLowerCase()
    if (!isStaticSubresourceExt(ext)) return null
    let info: ReturnType<typeof lstatSync>
    try {
      info = lstatSync(absFile)
    } catch {
      return null
    }
    if (!info.isFile()) return null
    if (ext === '.css' && isCssScope) {
      const rendered = renderSandboxCssSync(absFile, ctx)
      if (rendered) return rendered.sha256
    }
    const fp = statFingerprint(info)
    if (!ctx.depFingerprints.has(absFile)) ctx.depFingerprints.set(absFile, fp)
    try {
      return computeSha256Sync(absFile, fp, info)
    } catch {
      return null
    }
  }

  const resolveProjectVersion = (rel: string): string | null => {
    if (!isValidGatewayRelPath(rel) || isBlockedProjectRelPath(rel)) return null
    const snapFile = hasRev ? resolveSnapshotFileSync(ctx.state, ctx.taskNumber, ctx.rev!, 'project', rel) : null
    if (snapFile) return versionOfFile(snapFile, false)
    if (!isProjectFileAllowed(ctx.projectDir, ctx.board, ctx.state, ctx.taskNumber, rel)) return null
    const candidate = path.resolve(realProject, ...rel.split('/'))
    if (!candidate.startsWith(realProject + path.sep) || realPathOf(candidate) !== candidate) return null
    return versionOfFile(candidate, false)
  }

  const baseDirRel = path.relative(ctx.scopeRoot, ctx.baseDir).split(path.sep).join('/')

  const rewriteProject = (rawSrc: string): string | null => {
    const [base, suffix] = splitFileReference(rawSrc)
    const rel = projectAssetPath(base)
    if (!rel) return null
    const version = resolveProjectVersion(rel)
    return relativeProjectGatewayUrl(ctx.scope, baseDirRel, rel, suffix, ctx.rev, version)
  }

  const resolveLocalVersion = (rawSrc: string): string | null => {
    const [rawBase] = splitFileReference(rawSrc.trim())
    if (!rawBase || rawBase.endsWith('/')) return null
    const decoded = decodeFilePath(rawBase)
    if (!decoded || /[\\:\u0000-\u001f]/.test(decoded)) return null
    const candidate = path.resolve(ctx.baseDir, decoded)
    if (!candidate.startsWith(ctx.scopeRoot + path.sep)) return null
    if (ctx.scope !== 'project') {
      try {
        assertBoardStatePath(candidate, ctx.state, ctx.taskNumber)
      } catch {
        return null
      }
    }
    if (realPathOf(candidate) !== candidate) return null
    if (ctx.scope === 'project' && !isAllowedProjectAbsFile(ctx.scopeRoot, ctx.projectDir, ctx.board, ctx.state, ctx.taskNumber, candidate, ctx.rev)) {
      return null
    }
    if (ctx.scope === 'board' && !isAllowedBoardAbsFile(ctx.scopeRoot, ctx.projectDir, ctx.board, ctx.state, ctx.taskNumber, candidate, ctx.rev)) {
      return null
    }
    return versionOfFile(candidate, true)
  }

  return { rewriteProject, resolveLocalVersion }
}

function walkSafeDirFiles(dir: string, limit: number): Array<{ rel: string; abs: string }> {
  const out: Array<{ rel: string; abs: string }> = []
  let realRoot: string
  try {
    realRoot = realPathOf(dir)
    const info = lstatSync(realRoot)
    if (!info.isDirectory()) return out
  } catch {
    return out
  }
  const stack = [realRoot]
  while (stack.length && out.length < limit) {
    const folder = stack.pop()!
    let items
    try { items = readdirSync(folder, { withFileTypes: true }) } catch { continue }
    for (const item of items) {
      if (item.isSymbolicLink() || item.name.startsWith('.')) continue
      const abs = path.join(folder, item.name)
      if (item.isDirectory()) {
        stack.push(abs)
      } else if (item.isFile()) {
        const rel = path.relative(realRoot, abs).split(path.sep).join('/')
        if (isValidGatewayRelPath(rel)) out.push({ rel, abs })
        if (out.length >= limit) break
      }
    }
  }
  return out
}

async function collectTaskFingerprints(
  projectDir: string,
  board: string,
  state: string,
  taskNumber: number,
  signal?: AbortSignal,
): Promise<{ files: Record<string, string>; sizes: Record<string, number> }> {
  const candidates: Array<{ key: string; abs: string }> = []
  const seen = new Set<string>()
  const push = (key: string, abs: string) => {
    if (seen.has(key) || candidates.length >= MAX_FINGERPRINT_FILES) return
    seen.add(key)
    candidates.push({ key, abs })
  }

  const realState = realPathOf(state)
  if (Number.isSafeInteger(taskNumber) && taskNumber > 0) {
    const assetsDir = path.join(realState, 'assets', String(taskNumber))
    for (const item of walkSafeDirFiles(assetsDir, MAX_FINGERPRINT_FILES)) {
      push(`files/${item.rel}`, item.abs)
    }
    const toolsDir = path.join(realState, 'tools', String(taskNumber))
    for (const item of walkSafeDirFiles(toolsDir, MAX_FINGERPRINT_TOOLS_FILES)) {
      push(`tools/${item.rel}`, item.abs)
    }
  }

  const allowedRefs = getTaskAllowedRefs(projectDir, board, state, taskNumber)
  const realBoard = realPathOf(board)
  for (const rel of allowedRefs.board) {
    if (candidates.length >= MAX_FINGERPRINT_FILES) break
    if (!isValidGatewayRelPath(rel) || isBlockedBoardRelPath(rel) || isOtherTaskBoardCard(rel, taskNumber)) continue
    const candidate = path.resolve(realBoard, ...rel.split('/'))
    if (!candidate.startsWith(realBoard + path.sep) || realPathOf(candidate) !== candidate) continue
    try {
      assertBoardStatePath(candidate, state, taskNumber)
    } catch {
      continue
    }
    push(`board/${rel}`, candidate)
  }

  const realProject = realPathOf(projectDir)
  for (const rel of allowedRefs.project) {
    if (candidates.length >= MAX_FINGERPRINT_FILES) break
    if (!isValidGatewayRelPath(rel) || isBlockedProjectRelPath(rel)) continue
    const candidate = path.resolve(realProject, ...rel.split('/'))
    if (!candidate.startsWith(realProject + path.sep) || realPathOf(candidate) !== candidate) continue
    push(`project/${rel}`, candidate)
  }

  const entries: Array<{ key: string; sha: string; size: number }> = []
  let cursor = 0
  const workers = Array.from({ length: Math.min(FINGERPRINT_HASH_CONCURRENCY, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      if (signal?.aborted) return
      const item = candidates[cursor++]!
      try {
        const info = await lstat(item.abs)
        if (!info.isFile()) continue
        const sha = await computeSha256(item.abs, statFingerprint(info), info)
        entries.push({ key: item.key, sha, size: info.size })
      } catch {
        // File vanished or unreadable; skip cleanly.
      }
    }
  })
  await Promise.all(workers)
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const files: Record<string, string> = {}
  const sizes: Record<string, number> = {}
  for (const entry of entries) {
    files[entry.key] = entry.sha
    sizes[entry.key] = entry.size
  }
  return { files, sizes }
}

interface BundleSnapshotContext {
  projectDir: string
  stateDir: string
  taskNumber: number
  rev: number
  scope: GatewayScope
  baseRelPath: string
}

async function resolveBundleDir(
  projectDir: string,
  state: string,
  taskNumber: number,
  scope: GatewayScope,
  relPath: string,
  rev?: number | null,
): Promise<{ dir: string; fromSnapshot: boolean } | null> {
  if ((scope !== 'files' && scope !== 'board') || !isValidGatewayRelPath(relPath)) return null
  if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0) return null
  const segments = relPath.split('/')
  const boardDir = path.join(projectDir, '.akb', 'kanban')
  if (scope === 'board') {
    const lower = relPath.toLowerCase()
    if (isBlockedBoardRelPath(relPath) || lower === 'todo' || lower === '.archive') return null
  }
  const realState = realPathOf(state)
  const candidates: Array<{ root: string; fromSnapshot: boolean }> = []
  if (rev !== undefined && rev !== null && Number.isSafeInteger(rev) && rev >= 0 && !isInternalSnapshotRelPath(relPath)) {
    candidates.push({
      root: path.join(realState, 'snapshots', String(taskNumber), `rev-${rev}`, scope),
      fromSnapshot: true,
    })
  }
  candidates.push({
    root: scope === 'files'
      ? path.join(realState, 'assets', String(taskNumber))
      : realPathOf(boardDir),
    fromSnapshot: false,
  })
  for (const { root, fromSnapshot } of candidates) {
    if (!fromSnapshot && scope === 'board' && !isBoardDirAllowed(projectDir, boardDir, state, taskNumber, relPath)) {
      continue
    }
    let realRoot: string
    try {
      realRoot = await realpath(root)
    } catch {
      continue
    }
    const candidate = path.resolve(realRoot, ...segments)
    if (!candidate.startsWith(realRoot + path.sep)) return null
    try {
      assertBoardStatePath(candidate, state, taskNumber)
    } catch {
      return null
    }
    let resolved: string
    try {
      resolved = await realpath(candidate)
    } catch {
      continue
    }
    if (resolved !== candidate || !resolved.startsWith(realRoot + path.sep)) return null
    try {
      const info = await lstat(resolved)
      if (info.isDirectory()) return { dir: resolved, fromSnapshot }
    } catch {
      continue
    }
  }
  return null
}

async function listSafeBundleFiles(dir: string, snapshot?: BundleSnapshotContext): Promise<string[]> {
  const out = new Set<string>()
  const stack = [dir]
  while (stack.length && out.size < MAX_BUNDLE_LIST_FILES) {
    const folder = stack.pop()!
    let items
    try { items = readdirSync(folder, { withFileTypes: true }) } catch { continue }
    for (const item of items) {
      if (item.isSymbolicLink() || item.name.startsWith('.')) continue
      const abs = path.join(folder, item.name)
      if (item.isDirectory()) {
        if (snapshot && isInternalSnapshotRelPath(item.name)) continue
        stack.push(abs)
      } else if (item.isFile()) {
        const rel = path.relative(dir, abs).split(path.sep).join('/')
        if (!isValidGatewayRelPath(rel)) continue
        if (snapshot) {
          if (rel.toLowerCase().endsWith(SNAPSHOT_POINTER_SUFFIX)) {
            const restored = rel.slice(0, -SNAPSHOT_POINTER_SUFFIX.length)
            if (!isValidGatewayRelPath(restored) || isInternalSnapshotRelPath(restored)) continue
            if (out.has(restored)) continue
            const entry = await resolveSnapshotEntry({
              projectDir: snapshot.projectDir,
              stateDir: snapshot.stateDir,
              taskNumber: snapshot.taskNumber,
              rev: snapshot.rev,
              scope: snapshot.scope,
              relPath: `${snapshot.baseRelPath}/${restored}`,
            })
            if (entry) out.add(restored)
          } else if (!isInternalSnapshotRelPath(rel)) {
            out.add(rel)
          }
        } else {
          out.add(rel)
        }
        if (out.size >= MAX_BUNDLE_LIST_FILES) break
      }
    }
  }
  return [...out].sort()
}

export async function openGatewayFile(req: GatewayFileRequest): Promise<GatewayFileResult> {
  const dirs = req.projectDirs ? req.projectDirs() : [...allowedProjects(), ...existingManagedProjects()]
  const projectDir = findAuthorizedProjectDir(req.project, dirs, Boolean(req.projectDirs))
  if (!projectDir) {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Project folder is not authorized on this Runner.' }
  }

  const board = path.join(projectDir, '.akb', 'kanban')
  const state = projectStateDir(board, projectDir)

  if (req.view === 'fingerprints') {
    if (req.sandbox) {
      return { ok: false, status: 400, code: 'bad_request', message: 'Task fingerprints are not available on sandbox hosts.' }
    }
    const manifest = await collectTaskFingerprints(projectDir, board, state, req.taskNumber, req.signal)
    const bytes = Buffer.from(JSON.stringify(manifest), 'utf8')
    const etag = `"${createHash('sha256').update(bytes).digest('hex')}"`
    if (req.headers['if-none-match']?.split(/\s*,\s*/).some(v => v === '*' || v.replace(/^W\//, '') === etag)) {
      return {
        ok: true,
        status: 304,
        headers: {
          etag,
          'cache-control': 'private, max-age=0, must-revalidate',
        },
        hasBody: false,
        isHtml: false,
      }
    }
    return {
      ok: true,
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(bytes.byteLength),
        etag,
        'cache-control': 'private, max-age=0, must-revalidate',
      },
      bytes: req.method === 'HEAD' ? undefined : bytes,
      hasBody: req.method !== 'HEAD',
      isHtml: false,
    }
  }

  if (req.view === 'bundle-files') {
    if (req.sandbox || (req.scope !== 'files' && req.scope !== 'board')) {
      return { ok: false, status: 400, code: 'bad_request', message: 'Bundle listing is only available for task or board directories.' }
    }
    const bundle = await resolveBundleDir(projectDir, state, req.taskNumber, req.scope, req.relPath, req.rev)
    if (!bundle) {
      return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset directory was not found.' }
    }
    const listed = await listSafeBundleFiles(
      bundle.dir,
      bundle.fromSnapshot
        ? {
            projectDir,
            stateDir: state,
            taskNumber: req.taskNumber,
            rev: req.rev!,
            scope: req.scope,
            baseRelPath: req.relPath,
          }
        : undefined,
    )
    const files = req.scope === 'board'
      ? listed.filter((file) => {
        const fullRel = `${req.relPath}/${file}`
        if (isBlockedBoardRelPath(fullRel) || isOtherTaskBoardCard(fullRel, req.taskNumber)) return false
        if (bundle.fromSnapshot) {
          return hasSnapshotEntry({ stateDir: state, taskNumber: req.taskNumber, rev: req.rev!, scope: 'board', relPath: fullRel })
        }
        return isBoardFileAllowed(projectDir, board, state, req.taskNumber, fullRel)
      })
      : listed
    const bytes = Buffer.from(JSON.stringify({ files }), 'utf8')
    return {
      ok: true,
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(bytes.byteLength),
        'cache-control': 'private, no-store',
      },
      bytes: req.method === 'HEAD' ? undefined : bytes,
      hasBody: req.method !== 'HEAD',
      isHtml: false,
    }
  }

  // Always block sensitive paths and other tasks' cards before touching live or snapshot files.
  if (req.scope === 'project' && isBlockedProjectRelPath(req.relPath)) {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
  }
  if (req.scope === 'board' && (isBlockedBoardRelPath(req.relPath) || isOtherTaskBoardCard(req.relPath, req.taskNumber))) {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
  }

  const hasRev = req.rev !== undefined && req.rev !== null
  const expectedDigest = req.versionParam && SHA256_RE.test(req.versionParam) ? req.versionParam : undefined
  let resolved: { file: string; scopeRoot: string; state: string } | null = null
  let fromSnapshot = false

  if (req.scope === 'project' || req.scope === 'board') {
    // Historical project:/board: snapshots carry their own frozen allowlist so removing a reference
    // from the live card never breaks older review revisions.
    if (hasRev) {
      const snap = await resolveSnapshotEntry({
        projectDir,
        stateDir: state,
        taskNumber: req.taskNumber,
        rev: req.rev!,
        scope: req.scope,
        relPath: req.relPath,
        expectedDigest,
      })
      if (snap) {
        resolved = { file: snap.file, scopeRoot: snap.scopeRoot, state }
        fromSnapshot = true
      }
    }
    if (!resolved) {
      const allowed = req.scope === 'project'
        ? isProjectFileAllowed(projectDir, board, state, req.taskNumber, req.relPath)
        : isBoardFileAllowed(projectDir, board, state, req.taskNumber, req.relPath)
      if (!allowed) {
        return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
      }
      resolved = await resolveSafeFile(projectDir, req.taskNumber, req.scope, req.relPath)
    }
  } else {
    resolved = await resolveSafeFile(projectDir, req.taskNumber, req.scope, req.relPath)
    if (!resolved && hasRev) {
      const snap = await resolveSnapshotEntry({
        projectDir,
        stateDir: state,
        taskNumber: req.taskNumber,
        rev: req.rev!,
        scope: req.scope,
        relPath: req.relPath,
        expectedDigest,
      })
      if (snap) {
        resolved = { file: snap.file, scopeRoot: snap.scopeRoot, state }
        fromSnapshot = true
      }
    }
  }
  if (!resolved) {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
  }
  let { file: realFile, scopeRoot } = resolved

  let handle: FileHandle
  try {
    handle = await open(realFile, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
  }

  try {
    let stat = await handle.stat()
    if (!stat.isFile()) {
      await handle.close()
      return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
    }

    let fp = statFingerprint(stat)

    // When ?rev={rev} is requested, fall back to the frozen snapshot if the live file changed,
    // if v is not a 64-hex SHA-256, or if compiling a motion bundle whose sub-compositions may differ.
    if (hasRev && !fromSnapshot) {
      const hasSha = Boolean(expectedDigest)
      const isMotionRequest = req.sandbox && !req.view && req.motion === true
      const needsSnapshot = isMotionRequest || !hasSha || (await computeSha256(realFile, fp, stat)) !== req.versionParam
      if (needsSnapshot) {
        const snap = await resolveSnapshotEntry({
          projectDir,
          stateDir: state,
          taskNumber: req.taskNumber,
          rev: req.rev!,
          scope: req.scope,
          relPath: req.relPath,
          expectedDigest,
        })
        if (snap && snap.file !== realFile) {
          let snapHandle: FileHandle | null = null
          try {
            snapHandle = await open(snap.file, constants.O_RDONLY | constants.O_NOFOLLOW)
            const snapStat = await snapHandle.stat()
            if (snapStat.isFile()) {
              const oldHandle = handle
              handle = snapHandle
              snapHandle = null
              await oldHandle.close().catch(() => {})
              realFile = snap.file
              scopeRoot = snap.scopeRoot
              stat = snapStat
              fp = statFingerprint(stat)
            }
          } catch { /* fall back to live file if snapshot disappeared */ } finally {
            if (snapHandle) await snapHandle.close().catch(() => {})
          }
        }
      }
    }

    const ext = path.extname(realFile).toLowerCase()
    const isMotionSandbox = req.sandbox && !req.view && req.motion === true
    const isTsxSandbox = req.sandbox && !req.view && !isMotionSandbox && ext === '.tsx'
    const rawMime = isTsxSandbox ? 'text/html; charset=utf-8' : guessContentType(realFile)
    const isHtml = /^text\/html(?:\s*;|$)/i.test(rawMime)

    const requestHeaders = new Headers()
    if (req.headers.range) requestHeaders.set('range', req.headers.range)
    if (req.headers['if-range']) requestHeaders.set('if-range', req.headers['if-range'])
    if (req.headers['if-none-match']) requestHeaders.set('if-none-match', req.headers['if-none-match'])

    // --- Special Gateway Views: media-info, hls-playlist, hls-segment, pdf, preview ---
    if (req.view === 'preview') {
      if (req.transport === 'tunnel' && !req.sandbox) {
        const sha256 = await computeSha256(realFile, fp, stat)
        const preview = await openImagePreview(realFile, sha256, stat.size, req.signal)
        if (preview) {
          await handle.close()
          try {
            const previewEtag = `"${sha256}:preview"`
            const ranged = rangeResponse(req.method, requestHeaders, preview.size, previewEtag, preview.contentType)
            ranged.headers.set('cache-control', gatewayCacheControl({
              sandbox: false,
              isHtml: false,
              versionParam: req.versionParam,
              sha256,
            }))
            const outHeaders: Record<string, string> = {}
            ranged.headers.forEach((value, name) => { outHeaders[name] = value })
            if (!ranged.body || preview.size === 0) {
              await preview.file.close()
              return { ok: true, status: ranged.status, headers: outHeaders, hasBody: false, isHtml: false }
            }
            return {
              ok: true,
              status: ranged.status,
              headers: outHeaders,
              file: preview.file,
              range: ranged.range,
              hasBody: true,
              isHtml: false,
            }
          } catch (error) {
            await preview.file.close().catch(() => {})
            throw error
          }
        }
      }
      // Fall through to serve the original image when local, small, animated, SVG, or tools unavailable.
    } else if (req.view) {
      const sha256 = await computeSha256(realFile, fp, stat)
      await handle.close()

      if (req.view === 'media-info') {
        const tools = await checkMediaTools()
        const transport: GatewayTransport = req.transport ?? 'local'
        if (!tools.ffprobe) {
          const fallbackPayload = {
            mode: 'range' as const,
            fallback: 'ffmpeg_missing' as const,
            kind: rawMime.startsWith('audio/') ? 'audio' as const : 'video' as const,
            duration: 0,
            size: stat.size,
            bitrate: 0,
            width: 0,
            height: 0,
            codec: { video: null, audio: null },
            native_compatible: false,
            hls: null,
          }
          const bytes = Buffer.from(JSON.stringify(fallbackPayload), 'utf8')
          return {
            ok: true,
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-length': String(bytes.byteLength),
              'cache-control': 'private, max-age=0, must-revalidate',
            },
            bytes: req.method === 'HEAD' ? undefined : bytes,
            hasBody: req.method !== 'HEAD',
            isHtml: false,
          }
        }
        let probe: MediaProbeResult
        try {
          probe = await probeMediaFile(realFile, fp, stat.size, rawMime)
        } catch {
          return { ok: false, status: 422, code: 'media_unsupported', message: 'Media file cannot be decoded.' }
        }
        const info = buildMediaInfo({
          probe,
          task: req.task,
          scope: req.scope,
          relPath: req.relPath,
          digest: sha256,
          rev: req.rev,
          transport,
          ffmpegReady: tools.ffmpeg,
        })
        const bytes = Buffer.from(JSON.stringify(info), 'utf8')
        return {
          ok: true,
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(bytes.byteLength),
            'cache-control': 'private, max-age=0, must-revalidate',
          },
          bytes: req.method === 'HEAD' ? undefined : bytes,
          hasBody: req.method !== 'HEAD',
          isHtml: false,
        }
      }

      if (req.view === 'hls-playlist') {
        const tools = await checkMediaTools()
        if (!tools.ffmpeg || !tools.ffprobe) {
          return { ok: false, status: 422, code: 'media_unsupported', message: 'ffmpeg/ffprobe is not installed on this Runner.' }
        }
        let probe: MediaProbeResult
        try {
          probe = await probeMediaFile(realFile, fp, stat.size, rawMime)
        } catch {
          return { ok: false, status: 422, code: 'media_unsupported', message: 'Media file cannot be decoded.' }
        }
        if (probe.duration <= 0) {
          return { ok: false, status: 422, code: 'media_unsupported', message: 'Media duration could not be determined.' }
        }
        const playlist = buildHlsPlaylist(probe, sha256, req.rev)
        const bytes = Buffer.from(playlist.body, 'utf8')
        const etag = `"${playlist.sha256}"`
        const cacheControl = gatewayCacheControl({ sandbox: false, isHtml: false, versionParam: req.versionParam, sha256 })
        if (req.headers['if-none-match'] === etag) {
          return {
            ok: true,
            status: 304,
            headers: { etag, 'cache-control': cacheControl },
            hasBody: false,
            isHtml: false,
          }
        }
        return {
          ok: true,
          status: 200,
          headers: {
            'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'content-length': String(bytes.byteLength),
            etag,
            'cache-control': cacheControl,
          },
          bytes: req.method === 'HEAD' ? undefined : bytes,
          hasBody: req.method !== 'HEAD',
          isHtml: false,
        }
      }

      if (req.view === 'hls-segment') {
        const seg = await openHlsSegment({
          realFile,
          fingerprint: fp,
          size: stat.size,
          contentType: rawMime,
          digest: sha256,
          segIndex: req.seg ?? -1,
          signal: req.signal,
        })
        if (!seg.ok) {
          return { ok: false, status: seg.status, code: seg.code, message: seg.message, retryAfter: seg.retryAfter }
        }
        try {
          const cacheControl = gatewayCacheControl({ sandbox: false, isHtml: false, versionParam: req.versionParam, sha256 })
          if (req.method === 'HEAD') {
            await seg.file.close()
            return {
              ok: true,
              status: 200,
              headers: {
                'content-type': 'video/mp2t',
                'content-length': String(seg.size),
                'cache-control': cacheControl,
              },
              hasBody: false,
              isHtml: false,
            }
          }
          return {
            ok: true,
            status: 200,
            headers: {
              'content-type': 'video/mp2t',
              'content-length': String(seg.size),
              'cache-control': cacheControl,
            },
            file: seg.file,
            range: null,
            hasBody: true,
            isHtml: false,
          }
        } catch (error) {
          await seg.file.close().catch(() => {})
          throw error
        }
      }

      if (req.view === 'pdf') {
        const pdf = await openOfficePdfPreview(realFile, sha256, req.signal)
        if (!pdf.ok) {
          return { ok: false, status: pdf.status, code: pdf.code, message: pdf.message, retryAfter: pdf.retryAfter }
        }
        try {
          const pdfEtag = `"${sha256}:pdf"`
          const ranged = rangeResponse(req.method, requestHeaders, pdf.size, pdfEtag, 'application/pdf')
          ranged.headers.set('cache-control', gatewayCacheControl({
            sandbox: false,
            isHtml: false,
            versionParam: req.versionParam,
            sha256,
          }))
          const outHeaders: Record<string, string> = {}
          ranged.headers.forEach((value, name) => { outHeaders[name] = value })
          if (!ranged.body || pdf.size === 0) {
            await pdf.file.close()
            return { ok: true, status: ranged.status, headers: outHeaders, hasBody: false, isHtml: false }
          }
          return {
            ok: true,
            status: ranged.status,
            headers: outHeaders,
            file: pdf.file,
            range: ranged.range,
            hasBody: true,
            isHtml: false,
          }
        } catch (error) {
          await pdf.file.close().catch(() => {})
          throw error
        }
      }
    }

    if (isMotionSandbox) {
      if (!isHtmlFile(realFile)) {
        await handle.close()
        return { ok: false, status: 400, code: 'bad_request', message: 'Motion preview requires an HTML entry file.' }
      }
      if (stat.size > MAX_HTML_BUFFER_BYTES) {
        await handle.close()
        return { ok: false, status: 413, code: 'payload_too_large', message: 'HTML preview exceeds size limit.' }
      }
      await handle.close()
      const explicitRoot = req.root !== undefined && req.root !== null
      const baseDir = await resolveMotionBundleRoot(req.scope, scopeRoot, state, req.taskNumber, realFile, req.root)
      if (!baseDir) {
        return { ok: false, status: 400, code: 'bad_request', message: 'Motion preview root is invalid or out of scope.' }
      }
      const allowScopedFile = req.scope === 'project'
        ? (file: string) => isAllowedProjectAbsFile(scopeRoot, projectDir, board, state, req.taskNumber, file, req.rev)
        : req.scope === 'board'
          ? (file: string) => isAllowedBoardAbsFile(scopeRoot, projectDir, board, state, req.taskNumber, file, req.rev)
          : undefined
      const realProjectRoot = realPathOf(projectDir)
      const allowProjectFile = (file: string) =>
        isAllowedProjectAbsFile(realProjectRoot, projectDir, board, state, req.taskNumber, file, req.rev)
      const bundleRoot = explicitRoot ? baseDir : undefined
      const cacheKey = `motion:${req.task}:${req.scope}:${realFile}:${baseDir}:${explicitRoot ? 'root' : 'entry'}:rev:${req.rev ?? 'live'}`
      let cached = renderedCache.get(cacheKey)
      if (!cached || !await isRenderedCacheFresh(cached)) {
        const depFingerprints = new Map<string, string>([[realFile, fp]])
        const subCtx: SubresourceContext = {
          task: req.task,
          projectDir,
          board,
          state,
          taskNumber: req.taskNumber,
          scope: req.scope,
          scopeRoot,
          baseDir,
          rev: req.rev,
          depFingerprints,
        }
        const baseDirRel = path.relative(scopeRoot, baseDir).split(path.sep).join('/')
        const entryDirRel = path.relative(scopeRoot, path.dirname(realFile)).split(path.sep).join('/')
        const projectDepth = 1 + (baseDirRel ? baseDirRel.split('/').filter(Boolean).length : 0)
        const projectPrefix = '../'.repeat(projectDepth)
        const { rewriteProject, resolveLocalVersion } = buildSubresourceResolvers(subCtx)
        let compiled: Awaited<ReturnType<typeof compileMotionPreview>>
        try {
          compiled = await compileMotionPreview(realFile, {
            assetRoot: scopeRoot,
            bundleRoot,
            projectRoot: projectDir,
            // Pass a root-relative sentinel during HyperFrames lint so it never treats
            // legitimate `../project/` gateway hops as escaping the motion bundle root.
            rewriteProjectRef: (rel, suffix) => {
              const rewritten = rewriteProject(`project:${rel}${suffix}`) ?? relativeProjectGatewayUrl(req.scope, baseDirRel, rel, suffix, req.rev)
              const idx = rewritten.indexOf('project/')
              return `${MOTION_PROJECT_SENTINEL}${idx >= 0 ? rewritten.slice(idx) : rewritten}`
            },
            allowFile: allowScopedFile,
            allowProjectFile,
            stageOnlyVisited: req.scope === 'project' || req.scope === 'board',
            observe: (file) => {
              if (depFingerprints.has(file)) return
              try {
                const s = lstatSync(file)
                if (s.isFile()) depFingerprints.set(file, statFingerprint(s))
              } catch {
                // Non-existent or unreadable files fail inside compileMotionPreview.
              }
            },
          })
        } catch (error) {
          const problem = motionPreviewError(error, realFile)
          const message = (problem.message || 'Failed to compile motion preview.')
            .replaceAll(baseDir + path.sep, '')
            .replaceAll(scopeRoot + path.sep, '')
            .replaceAll(projectDir + path.sep, '')
          return { ok: false, status: 422, code: 'motion_compile_failed', message }
        }
        const baseHref = relativeMotionBaseHref(entryDirRel, baseDirRel)
        const withRelativeProjects = compiled.html.replaceAll(MOTION_PROJECT_SENTINEL, projectPrefix)
        const rewrittenCompiled = rewriteHtmlAssetRefs(withRelativeProjects, rewriteProject, req.rev, resolveLocalVersion)
        const html = motionSandboxDocument(rewrittenCompiled, baseHref)
        const bytes = Buffer.from(html, 'utf8')
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        const deps = [...depFingerprints.entries()].map(([file, fingerprint]) => ({ file, fingerprint }))
        const motionSize = hyperframeSize(compiled.html)
        cached = { deps, bytes, sha256, ...(motionSize ? { motionSize } : {}) }
        storeRenderedCache(cacheKey, cached)
      }
      const etag = `"${cached.sha256}"`
      const ranged = rangeResponse(req.method, requestHeaders, cached.bytes.byteLength, etag, 'text/html; charset=utf-8')
      ranged.headers.set('cache-control', gatewayCacheControl({
        sandbox: true,
        isHtml: true,
        versionParam: req.versionParam,
        sha256: cached.sha256,
      }))
      const outHeaders: Record<string, string> = {}
      ranged.headers.forEach((value, name) => { outHeaders[name] = value })
      if (cached.motionSize) {
        outHeaders['x-wildcrane-motion-size'] = `${cached.motionSize.width}x${cached.motionSize.height}`
      }
      const slice = ranged.body && ranged.range
        ? cached.bytes.subarray(ranged.range.offset, ranged.range.offset + ranged.range.length)
        : ranged.body ? cached.bytes : undefined
      return {
        ok: true,
        status: ranged.status,
        headers: outHeaders,
        bytes: slice,
        hasBody: ranged.body,
        isHtml: true,
      }
    }

    // On sandbox origins, serve HTML with project: rewriting, preview bridge, and deterministic ETag.
    if (req.sandbox && isHtml) {
      if (stat.size > MAX_HTML_BUFFER_BYTES) {
        await handle.close()
        return { ok: false, status: 413, code: 'payload_too_large', message: 'HTML preview exceeds size limit.' }
      }
      const cacheKey = `${isTsxSandbox ? 'tsx' : 'html'}:${req.task}:${req.scope}:${realFile}:rev:${req.rev ?? 'live'}`
      let cached = renderedCache.get(cacheKey)
      if (!cached || !await isRenderedCacheFresh(cached)) {
        const rawHtml = isTsxSandbox ? null : await handle.readFile('utf8')
        await handle.close()
        const depFingerprints = new Map<string, string>([[realFile, fp]])
        let drawn: string
        if (isTsxSandbox) {
          const allowScopedFile = req.scope === 'project'
            ? (file: string) => isAllowedProjectAbsFile(scopeRoot, projectDir, board, state, req.taskNumber, file, req.rev)
            : req.scope === 'board'
              ? (file: string) => isAllowedBoardAbsFile(scopeRoot, projectDir, board, state, req.taskNumber, file, req.rev)
              : undefined
          try {
            drawn = scopedMockup(await drawMockup(
              realFile,
              (file) => {
                if (depFingerprints.has(file)) return
                try {
                  const s = lstatSync(file)
                  if (s.isFile()) depFingerprints.set(file, statFingerprint(s))
                } catch { /* ignore non-existent probe paths */ }
              },
              allowScopedFile ? { allowFile: allowScopedFile } : undefined,
            ))
          } catch (error) {
            if (error instanceof MockupAccessError) {
              return { ok: false, status: 403, code: 'forbidden', message: 'TSX preview import is not allowed in this scope.' }
            }
            const message = (error instanceof Error ? error.message : 'Failed to compile TSX preview.')
              .replaceAll(scopeRoot + path.sep, '')
              .replaceAll(projectDir + path.sep, '')
            return { ok: false, status: 422, code: 'tsx_compile_failed', message }
          }
        } else {
          drawn = rawHtml ?? ''
        }
        const canvasSize = previewCanvasSize(drawn)
        const { rewriteProject, resolveLocalVersion } = buildSubresourceResolvers({
          task: req.task,
          projectDir,
          board,
          state,
          taskNumber: req.taskNumber,
          scope: req.scope,
          scopeRoot,
          baseDir: path.dirname(realFile),
          rev: req.rev,
          depFingerprints,
        })
        const html = injectHtmlBridge(rewriteHtmlAssetRefs(drawn, rewriteProject, req.rev, resolveLocalVersion))
        const bytes = Buffer.from(html, 'utf8')
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        const deps = [...depFingerprints.entries()].map(([file, fingerprint]) => ({ file, fingerprint }))
        cached = { deps, bytes, sha256, ...(canvasSize ? { canvasSize } : {}) }
        storeRenderedCache(cacheKey, cached)
      } else {
        await handle.close()
      }
      const etag = `"${cached.sha256}"`
      const ranged = rangeResponse(req.method, requestHeaders, cached.bytes.byteLength, etag, 'text/html; charset=utf-8')
      ranged.headers.set('cache-control', gatewayCacheControl({
        sandbox: true,
        isHtml: true,
        versionParam: req.versionParam,
        sha256: cached.sha256,
      }))
      const outHeaders: Record<string, string> = {}
      ranged.headers.forEach((value, name) => { outHeaders[name] = value })
      if (cached.canvasSize) {
        outHeaders['x-wildcrane-canvas-size'] = `${cached.canvasSize.width}x${cached.canvasSize.height}`
      }
      const slice = ranged.body && ranged.range
        ? cached.bytes.subarray(ranged.range.offset, ranged.range.offset + ranged.range.length)
        : ranged.body ? cached.bytes : undefined
      return {
        ok: true,
        status: ranged.status,
        headers: outHeaders,
        bytes: slice,
        hasBody: ranged.body,
        isHtml: true,
      }
    }

    // On sandbox origins, rewrite `project:` url(...) and append `?v=<sha256>` to static CSS subresources.
    if (req.sandbox && ext === '.css' && stat.size <= MAX_HTML_BUFFER_BYTES) {
      await handle.close()
      const rendered = renderSandboxCssSync(realFile, {
        task: req.task,
        projectDir,
        board,
        state,
        taskNumber: req.taskNumber,
        scope: req.scope,
        scopeRoot,
        baseDir: path.dirname(realFile),
        rev: req.rev,
        depFingerprints: new Map<string, string>(),
      })
      if (!rendered) {
        return { ok: false, status: 404, code: 'asset_not_found', message: 'Asset file was not found.' }
      }
      const { bytes, sha256 } = rendered
      const etag = `"${sha256}"`
      const ranged = rangeResponse(req.method, requestHeaders, bytes.byteLength, etag, rawMime)
      ranged.headers.set('cache-control', gatewayCacheControl({
        sandbox: true,
        isHtml: false,
        versionParam: req.versionParam,
        sha256,
      }))
      const outHeaders: Record<string, string> = {}
      ranged.headers.forEach((value, name) => { outHeaders[name] = value })
      const slice = ranged.body && bytes.byteLength > 0
        ? (ranged.range ? bytes.subarray(ranged.range.offset, ranged.range.offset + ranged.range.length) : bytes)
        : undefined
      return {
        ok: true,
        status: ranged.status,
        headers: outHeaders,
        bytes: slice,
        hasBody: ranged.body && bytes.byteLength > 0,
        isHtml: false,
      }
    }

    const sha256 = await computeSha256(realFile, fp, stat)
    const etag = `"${sha256}"`
    const ranged = rangeResponse(req.method, requestHeaders, stat.size, etag, rawMime)
    ranged.headers.set('cache-control', gatewayCacheControl({
      sandbox: req.sandbox,
      isHtml,
      versionParam: req.versionParam,
      sha256,
    }))
    const outHeaders: Record<string, string> = {}
    ranged.headers.forEach((value, name) => { outHeaders[name] = value })

    if (!ranged.body || stat.size === 0) {
      await handle.close()
      return {
        ok: true,
        status: ranged.status,
        headers: outHeaders,
        hasBody: false,
        isHtml,
      }
    }

    return {
      ok: true,
      status: ranged.status,
      headers: outHeaders,
      file: handle,
      range: ranged.range,
      hasBody: true,
      isHtml,
    }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}
