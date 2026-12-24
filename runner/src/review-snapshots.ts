// Local zero-copy review snapshots (CoW -> safe copy / metadata pointer; no default hardlinks)
// and revision fallback resolution for the Runner file gateway (#2092).

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { parseDocument } from 'yaml'

import { bundleFiles } from '../../cli/src/lib/cloud/asset-bundle'
import { fastFileFingerprint, fileSha256 } from '../../cli/src/lib/cloud/asset-files'
import { realPathOf } from '../../cli/src/lib/machine/project'
import { FAST_HASH_THRESHOLD, TEXT_BUFFER_LIMIT } from '../../cli/src/lib/shared/file-limits'
import { splitFileReference } from '../../preview-components/src/internal/file-references'
import { hasHyperframeRoot } from '../../preview-components/src/internal/hyperframe-document'
import { markdownDestinations } from '../../preview-components/src/internal/markdown-destinations'
import { assetSources, bodyReferences } from '../../preview-components/src/internal/references'
import { readStoryboard } from '../../preview-components/src/internal/storyboard'
import { cardAssetPath, decodeFilePath, isProjectRef, projectAssetPath, taskAssetPath } from '../../preview-components/src/internal/task-assets'
import { cssDestinations, htmlDestinations, htmlTags, htmlValue } from '../../preview-components/src/internal/web-references'
import { isBlockedBoardRelPath, isBlockedProjectRelPath, isValidGatewayRelPath, type GatewayScope } from '../../shared/gateway-protocol'

export { isBlockedBoardRelPath }

const MAX_UNPINNED_REVISIONS = 5
const MAX_SNAPSHOT_FILES = 1024
const FULL_HASH_FALLBACK_MAX_BYTES = 100 * 1024 * 1024
const FAST_SAMPLE_BYTES = 64 * 1024
export const SNAPSHOT_POINTER_SUFFIX = '.wc-ptr.json'
const POINTER_SUFFIX = SNAPSHOT_POINTER_SUFFIX
const META_FILE = '.meta.json'

export function isInternalSnapshotRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  if (lower.endsWith(POINTER_SUFFIX)) return true
  return lower.split('/').some(seg => seg === META_FILE || seg.endsWith(POINTER_SUFFIX))
}
const SHA256_RE = /^[a-f0-9]{64}$/
const TSX_IMPORT_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.css']
const TSX_INDEX_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs']
const TSX_PROJECT_REF_RE = /"(project:[^"\r\n<>]+)"|'(project:[^'\r\n<>]+)'|`(project:[^`\r\n<>]+)`/g
const TSX_RELATIVE_IMPORT_RE = /(?:(?:import|export)\s+(?:[^'"]*?\s+from\s+)?|require\(\s*)["'](\.\.?\/[^"'\r\n]+)["']/g

export type ZeroCopyMode = 'cow' | 'hardlink' | 'copy' | 'pointer'

interface SnapshotPointer {
  path: string
  digest: string
  size: number
  mtimeMs: number
}

interface SnapshotMeta {
  rev: number
  createdAt: number
  pinned: boolean
}

/** Synchronous twin of `fastFileFingerprint` so snapshot pointers always record a valid digest. */
function fastFileFingerprintSync(file: string, info: { size: number; mtimeMs: number }): string {
  const fd = fs.openSync(file, 'r')
  try {
    const hash = createHash('sha256')
    if (info.size <= FAST_HASH_THRESHOLD) {
      const buf = Buffer.allocUnsafe(256 * 1024)
      let offset = 0
      while (offset < info.size) {
        const read = fs.readSync(fd, buf, 0, buf.byteLength, offset)
        if (read <= 0) break
        hash.update(buf.subarray(0, read))
        offset += read
      }
      return hash.digest('hex')
    }
    const sampleLen = FAST_SAMPLE_BYTES
    const buf = Buffer.allocUnsafe(sampleLen)
    const readSlice = (offset: number) => {
      const read = fs.readSync(fd, buf, 0, sampleLen, offset)
      return Buffer.from(buf.subarray(0, read))
    }
    const midOffset = Math.max(0, Math.floor((info.size - sampleLen) / 2))
    const tailOffset = Math.max(0, info.size - sampleLen)
    const head = readSlice(0)
    const mid = readSlice(midOffset)
    const tail = readSlice(tailOffset)
    hash.update(`v1:fast:${info.size}:${info.mtimeMs}:`)
    hash.update(head)
    hash.update(mid)
    hash.update(tail)
    return hash.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Stage a regular file without mutating live files on non-CoW filesystems:
 * 1. APFS/Btrfs/XFS/ReFS CoW clone (`COPYFILE_FICLONE_FORCE`)
 * 2. Hardlink (`fs.linkSync`) ONLY when explicitly opted in (`allowHardlink: true`)
 * 3. Kernel file copy when `size <= maxCopyBytes` (default 32 MiB)
 * 4. Otherwise returns `'pointer'` so caller avoids GB-scale copies.
 */
export function zeroCopyStageFile(
  src: string,
  dest: string,
  options: { allowHardlink?: boolean; maxCopyBytes?: number } = {},
): ZeroCopyMode {
  const srcStat = fs.lstatSync(src)
  if (!srcStat.isFile()) throw new Error(`Cannot snapshot non-regular file: ${src}`)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.rmSync(dest, { force: true })

  try {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_FICLONE_FORCE)
    return 'cow'
  } catch {
    // CoW unsupported on this filesystem or across volumes.
  }

  if (options.allowHardlink === true) {
    try {
      fs.linkSync(src, dest)
      return 'hardlink'
    } catch {
      // Cross-device link or filesystem disallows hardlinks.
    }
  }

  const maxCopyBytes = options.maxCopyBytes ?? FAST_HASH_THRESHOLD
  if (srcStat.size <= maxCopyBytes) {
    fs.copyFileSync(src, dest)
    return 'copy'
  }

  return 'pointer'
}

function snapshotsTaskDir(stateDir: string, taskNumber: number): string {
  return path.join(realPathOf(stateDir), 'snapshots', String(taskNumber))
}

function readMeta(revDir: string): SnapshotMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(revDir, META_FILE), 'utf8')) as Partial<SnapshotMeta>
    if (typeof raw.rev === 'number' && Number.isSafeInteger(raw.rev) && raw.rev >= 0) {
      return { rev: raw.rev, createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0, pinned: raw.pinned === true }
    }
  } catch { /* ignore */ }
  return null
}

function pruneTaskSnapshots(taskDir: string): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(taskDir, { withFileTypes: true })
  } catch {
    return
  }
  const unpinned: Array<{ dir: string; rev: number }> = []
  for (const item of entries) {
    if (!item.isDirectory()) continue
    const match = /^rev-(\d+)$/.exec(item.name)
    if (!match) continue
    const rev = Number(match[1]!)
    const dir = path.join(taskDir, item.name)
    const meta = readMeta(dir)
    if (meta?.pinned) continue
    unpinned.push({ dir, rev })
  }
  unpinned.sort((a, b) => b.rev - a.rev)
  for (const stale of unpinned.slice(MAX_UNPINNED_REVISIONS)) {
    fs.rmSync(stale.dir, { recursive: true, force: true })
  }
}

type CollectKind = 'storyboard' | 'html' | 'css' | 'markdown' | 'tsx' | 'json'

function collectKindOf(file: string): CollectKind | undefined {
  const ext = path.extname(file).toLowerCase()
  if (ext === '.html' || ext === '.htm') return 'html'
  if (ext === '.css') return 'css'
  if (ext === '.tsx' || ext === '.ts' || ext === '.jsx' || ext === '.js' || ext === '.mjs') return 'tsx'
  if (ext === '.yaml' || ext === '.yml') return 'storyboard'
  if (ext === '.md' || ext === '.mdx') return 'markdown'
  if (ext === '.json') return 'json'
  return undefined
}

function colorGradingLut(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as { lut?: unknown }
    if (typeof parsed?.lut === 'string') return parsed.lut
    if (parsed?.lut && typeof parsed.lut === 'object' && typeof (parsed.lut as { src?: unknown }).src === 'string') {
      return (parsed.lut as { src: string }).src
    }
  } catch { /* ignore invalid JSON */ }
  return null
}

function importMapTargets(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { imports?: unknown; scopes?: unknown }
    const urls: string[] = []
    const collect = (map: unknown) => {
      if (!map || typeof map !== 'object' || Array.isArray(map)) return
      for (const value of Object.values(map)) {
        if (typeof value === 'string') urls.push(value)
      }
    }
    collect(parsed?.imports)
    if (parsed?.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)) {
      for (const scope of Object.values(parsed.scopes)) collect(scope)
    }
    return urls
  } catch {
    return []
  }
}

function compareConfigRefs(text: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const obj = parsed as { a?: unknown; b?: unknown; shots?: unknown }
  if (typeof obj.a !== 'string' || typeof obj.b !== 'string') return []
  const refs = [obj.a, obj.b]
  if (typeof obj.shots === 'string') refs.push(obj.shots)
  return refs
}

/** Collect all card-referenced files, directory bundles, and nested sub-dependencies for a review snapshot. */
export function collectReviewSnapshotEntries(options: {
  projectDir: string
  boardDir: string
  stateDir: string
  taskNumber: number
  cardRelPath: string
  cardBody: string
}): Record<string, { source: { sha256?: string } }> {
  const { projectDir, boardDir, stateDir, taskNumber, cardRelPath, cardBody } = options
  const entries: Record<string, { source: { sha256?: string } }> = {}
  if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0) return entries

  const realProject = realPathOf(projectDir)
  const realBoard = realPathOf(boardDir)
  const realState = realPathOf(stateDir)
  const assetsRoot = path.join(realState, 'assets', String(taskNumber))
  const cardAbsFile = path.resolve(realBoard, ...cardRelPath.split('/'))
  const scanned = new Set<string>()
  const walkedDirs = new Set<string>()
  const queue: Array<{ file: string; kind: CollectKind; fromProject: boolean; motion?: boolean; bundleRoot?: string }> = []

  const keyForAbs = (abs: string): string | null => {
    if (abs.startsWith(assetsRoot + path.sep)) {
      const rel = path.relative(assetsRoot, abs).split(path.sep).join('/')
      return isValidGatewayRelPath(rel) ? `files/${rel}` : null
    }
    if (abs.startsWith(realBoard + path.sep)) {
      const rel = path.relative(realBoard, abs).split(path.sep).join('/')
      if (!isValidGatewayRelPath(rel) || isBlockedBoardRelPath(rel)) return null
      return `board/${rel}`
    }
    return null
  }

  const enqueueFile = (
    abs: string,
    forcedKind?: CollectKind,
    opts?: { fromProject?: boolean; motion?: boolean; bundleRoot?: string },
  ) => {
    const fromProject = opts?.fromProject === true
    const bundleRoot = opts?.bundleRoot
    const scanKey = `${abs}\0${fromProject ? 'p' : 'l'}\0${bundleRoot ?? ''}`
    if (scanned.has(scanKey) || Object.keys(entries).length >= MAX_SNAPSHOT_FILES) return
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > TEXT_BUFFER_LIMIT) return
    const kind = forcedKind ?? collectKindOf(abs)
    if (!kind) return
    scanned.add(scanKey)
    queue.push({ file: abs, kind, fromProject, motion: opts?.motion, bundleRoot })
  }

  const addKey = (
    key: string,
    forcedKind?: CollectKind,
    opts?: { motion?: boolean; bundleRoot?: string },
  ): string | null => {
    if (Object.keys(entries).length >= MAX_SNAPSHOT_FILES) return null
    const slash = key.indexOf('/')
    if (slash <= 0) return null
    const scope = key.slice(0, slash)
    const relPath = key.slice(slash + 1)
    if ((scope !== 'files' && scope !== 'board' && scope !== 'project') || !isValidGatewayRelPath(relPath) || isInternalSnapshotRelPath(relPath)) return null
    if (scope === 'project' && isBlockedProjectRelPath(relPath)) return null
    if (scope === 'board' && isBlockedBoardRelPath(relPath)) return null
    const root = scope === 'files' ? assetsRoot : scope === 'board' ? realBoard : realProject
    const abs = path.resolve(root, ...relPath.split('/'))
    if (!abs.startsWith(root + path.sep) || realPathOf(abs) !== abs) return null
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false })
    if (!stat?.isFile()) return null
    entries[key] = { source: {} }
    const ext = path.extname(abs).toLowerCase()
    const resolvedRoot = opts?.bundleRoot ?? (scope !== 'project' && (ext === '.html' || ext === '.htm') ? path.dirname(abs) : undefined)
    enqueueFile(abs, forcedKind, { fromProject: scope === 'project', motion: opts?.motion, bundleRoot: resolvedRoot })
    return abs
  }

  const addProjectRef = (rawSrc: string) => {
    const [base] = splitFileReference(rawSrc.trim())
    if (!isProjectRef(base)) return
    const rel = projectAssetPath(base)
    if (!rel || isBlockedProjectRelPath(rel)) return
    addKey(`project/${rel}`)
  }

  const resolveLocal = (rawSrc: string, ownerFile: string, bundleRoot?: string): string | null => {
    const [base] = splitFileReference(rawSrc.trim())
    if (!base || isProjectRef(base)) return null
    const taskRel = taskAssetPath(base, taskNumber)
    if (taskRel !== null) {
      const candidate = path.resolve(assetsRoot, taskRel)
      if (!candidate.startsWith(assetsRoot + path.sep) || realPathOf(candidate) !== candidate) return null
      return candidate
    }
    if (/^(?:[a-z][\w+.-]*:|\/|#)/i.test(base)) return null
    const decoded = decodeFilePath(base)
    if (!decoded || /[\\:\u0000-\u001f]/.test(decoded)) return null
    const tryPath = (candidate: string): string | null => {
      const insideAssets = candidate.startsWith(assetsRoot + path.sep)
      const insideBoard = candidate.startsWith(realBoard + path.sep)
      if (!insideAssets && !insideBoard) return null
      if (realPathOf(candidate) !== candidate) return null
      return fs.lstatSync(candidate, { throwIfNoEntry: false }) ? candidate : null
    }
    const direct = tryPath(path.resolve(path.dirname(ownerFile), decoded))
    if (direct) return direct
    if (bundleRoot && !/^\.\.(?:\/|$)/.test(decoded)) {
      const fromBundle = path.resolve(bundleRoot, decoded)
      if (fromBundle.startsWith(bundleRoot + path.sep)) return tryPath(fromBundle)
    }
    return null
  }

  const addDirectory = (dir: string, opts?: { motion?: boolean }): void => {
    if (walkedDirs.has(dir) || Object.keys(entries).length >= MAX_SNAPSHOT_FILES) return
    if (realPathOf(dir) !== dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
    walkedDirs.add(dir)
    try {
      const members = bundleFiles(dir, true)
      for (const abs of members.values()) {
        if (Object.keys(entries).length >= MAX_SNAPSHOT_FILES) break
        const key = keyForAbs(abs)
        if (key) addKey(key, undefined, { motion: opts?.motion, bundleRoot: dir })
      }
    } catch {
      // Best-effort bundle expansion.
    }
  }

  const addBundleDir = (rawBundle: string, ownerFile: string): string | undefined => {
    const dir = resolveLocal(rawBundle.replace(/\/+$/, ''), ownerFile)
    if (!dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined
    addDirectory(dir)
    return dir
  }

  const resolveTsxImport = (specifier: string, ownerFile: string): string | null => {
    const [base] = splitFileReference(specifier.trim())
    if (!base || /[\\:\u0000-\u001f]/.test(base)) return null
    const at = path.resolve(path.dirname(ownerFile), base)
    const tries = path.extname(at)
      ? [at]
      : [...TSX_IMPORT_EXTS.map(ext => at + ext), ...TSX_INDEX_EXTS.map(ext => path.join(at, `index${ext}`))]
    for (const candidate of tries) {
      const key = keyForAbs(candidate)
      if (!key || realPathOf(candidate) !== candidate) continue
      if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate
    }
    return null
  }

  const addLocalOrProject = (
    rawSrc: string,
    ownerFile: string,
    forcedKind?: CollectKind,
    opts?: { motion?: boolean; bundleRoot?: string },
  ) => {
    addProjectRef(rawSrc)
    const local = resolveLocal(rawSrc, ownerFile, opts?.bundleRoot)
    if (!local) return
    const stat = fs.lstatSync(local, { throwIfNoEntry: false })
    if (stat?.isDirectory()) {
      addDirectory(local, { motion: opts?.motion })
      return
    }
    const key = keyForAbs(local)
    if (key) addKey(key, forcedKind, opts)
  }

  for (const ref of bodyReferences(cardBody)) {
    let bundleDir: string | undefined
    if (ref.bundle) bundleDir = addBundleDir(ref.bundle, cardAbsFile)
    const [base] = splitFileReference(ref.src.trim())
    if (base.endsWith('/')) {
      if (!bundleDir) addBundleDir(base, cardAbsFile)
      continue
    }
    const key = cardAssetPath(ref.src, cardRelPath, taskNumber)
    if (key) {
      addKey(key, ref.types.includes('storyboard') ? 'storyboard' : undefined, { bundleRoot: bundleDir })
    } else {
      addLocalOrProject(ref.src, cardAbsFile, ref.types.includes('storyboard') ? 'storyboard' : undefined, { bundleRoot: bundleDir })
    }
  }

  while (queue.length && Object.keys(entries).length < MAX_SNAPSHOT_FILES) {
    const current = queue.shift()!
    let text: string
    try {
      text = fs.readFileSync(current.file, 'utf8')
    } catch {
      continue
    }

    if (current.kind === 'storyboard') {
      try {
        const parsed = readStoryboard(text, parseDocument)
        for (const item of parsed.items) {
          if (!current.fromProject && typeof item.attrs.bundle === 'string' && item.attrs.bundle) {
            addBundleDir(item.attrs.bundle, current.file)
          }
          for (const ref of assetSources(item.attrs)) {
            addProjectRef(ref.src)
            if (current.fromProject) continue
            let bundleDir: string | undefined
            if (ref.bundle) bundleDir = addBundleDir(ref.bundle, current.file)
            addLocalOrProject(ref.src, current.file, undefined, { bundleRoot: bundleDir })
          }
        }
      } catch { /* ignore malformed storyboard */ }
    } else if (current.kind === 'json') {
      for (const src of compareConfigRefs(text)) {
        addProjectRef(src)
        if (!current.fromProject) addLocalOrProject(src, current.file)
      }
    } else if (current.kind === 'html') {
      const dir = path.dirname(current.file)
      if (!current.fromProject) {
        const isMotion = current.motion || hasHyperframeRoot(text) || text.includes('data-composition-src')
        if (isMotion && dir.startsWith(assetsRoot + path.sep)) {
          addDirectory(dir, { motion: true })
        }
      }
      const fallbackRoot = current.bundleRoot ?? dir
      for (const ref of htmlDestinations(text)) {
        addProjectRef(ref.src)
        if (!current.fromProject) addLocalOrProject(ref.src, current.file, undefined, { bundleRoot: fallbackRoot })
      }
      for (const tag of htmlTags(text)) {
        const mount = tag.attributes.get('data-composition-src')
        if (mount && !current.fromProject) {
          const src = htmlValue(mount.src).trim()
          addLocalOrProject(src, current.file, 'html', { motion: true, bundleRoot: fallbackRoot })
        }
        const grading = tag.attributes.get('data-color-grading')
        if (grading) {
          const lut = colorGradingLut(htmlValue(grading.src))
          if (lut) {
            addProjectRef(lut)
            if (!current.fromProject) addLocalOrProject(lut, current.file, undefined, { bundleRoot: fallbackRoot })
          }
        }
        if (tag.name === 'object') {
          const data = tag.attributes.get('data')?.src.trim()
          if (data) {
            addProjectRef(htmlValue(data))
            if (!current.fromProject) addLocalOrProject(htmlValue(data), current.file, undefined, { bundleRoot: fallbackRoot })
          }
        }
        if (tag.name === 'script' && tag.attributes.get('type')?.src.trim().toLowerCase() === 'importmap') {
          for (const target of importMapTargets(text.slice(tag.contentStart, tag.contentEnd))) {
            addProjectRef(target)
            if (!current.fromProject) addLocalOrProject(target, current.file, undefined, { bundleRoot: fallbackRoot })
          }
        }
      }
    } else if (current.kind === 'css') {
      for (const ref of cssDestinations(text)) {
        addProjectRef(ref.src)
        if (!current.fromProject) addLocalOrProject(ref.src, current.file, undefined, { bundleRoot: current.bundleRoot })
      }
    } else if (current.kind === 'markdown') {
      for (const ref of markdownDestinations(text)) {
        addProjectRef(ref.src)
        if (!current.fromProject) addLocalOrProject(ref.src, current.file)
      }
    } else if (current.kind === 'tsx') {
      for (const match of text.matchAll(TSX_PROJECT_REF_RE)) {
        const literal = match[1] ?? match[2] ?? match[3]
        if (!literal) continue
        if (match[3] && literal.includes('${')) continue
        addProjectRef(literal)
      }
      if (!current.fromProject) {
        for (const match of text.matchAll(TSX_RELATIVE_IMPORT_RE)) {
          const target = resolveTsxImport(match[1]!, current.file)
          if (target) {
            const key = keyForAbs(target)
            if (key) addKey(key)
          }
        }
      }
    }
  }

  return entries
}

export function collectCardReviewSnapshotEntries(options: {
  projectDir: string
  boardDir: string
  stateDir: string
  taskNumber: number
  cardPath: string
  cardContent: string
}): Record<string, { source: { sha256?: string } }> {
  return collectReviewSnapshotEntries({
    projectDir: options.projectDir,
    boardDir: options.boardDir,
    stateDir: options.stateDir,
    taskNumber: options.taskNumber,
    cardRelPath: options.cardPath,
    cardBody: options.cardContent,
  })
}

export function createReviewSnapshot(options: {
  projectDir: string
  boardDir: string
  stateDir: string
  taskNumber: number
  rev: number
  entries: Record<string, { source?: { sha256?: string; [key: string]: unknown }; [key: string]: unknown } | null | undefined>
  pinned?: boolean
}): void {
  const { projectDir, boardDir, stateDir, taskNumber, rev, entries, pinned = false } = options
  if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0 || !Number.isSafeInteger(rev) || rev < 0) return

  const realProject = realPathOf(projectDir)
  const realBoard = realPathOf(boardDir)
  const realState = realPathOf(stateDir)
  const assetsRoot = path.join(realState, 'assets', String(taskNumber))
  const taskDir = snapshotsTaskDir(realState, taskNumber)
  const revDir = path.join(taskDir, `rev-${rev}`)

  let snapped = 0
  for (const [key, entry] of Object.entries(entries)) {
    if (!entry?.source) continue
    const slash = key.indexOf('/')
    if (slash <= 0) continue
    const scope = key.slice(0, slash)
    const relPath = key.slice(slash + 1)
    if ((scope !== 'files' && scope !== 'board' && scope !== 'project') || !isValidGatewayRelPath(relPath) || isInternalSnapshotRelPath(relPath)) continue
    if (scope === 'project' && isBlockedProjectRelPath(relPath)) continue
    if (scope === 'board' && isBlockedBoardRelPath(relPath)) continue

    const root = scope === 'files' ? assetsRoot : scope === 'board' ? realBoard : realProject
    const src = path.resolve(root, ...relPath.split('/'))
    if (!src.startsWith(root + path.sep) || realPathOf(src) !== src) continue
    const stat = fs.lstatSync(src, { throwIfNoEntry: false })
    if (!stat?.isFile()) continue

    const dest = path.join(revDir, scope, ...relPath.split('/'))
    try {
      const mode = scope === 'project'
        ? zeroCopyStageFile(src, dest, { allowHardlink: false, maxCopyBytes: 0 })
        : zeroCopyStageFile(src, dest, { allowHardlink: false, maxCopyBytes: FAST_HASH_THRESHOLD })
      if (mode === 'pointer') {
        const digest = typeof entry.source.sha256 === 'string' && SHA256_RE.test(entry.source.sha256)
          ? entry.source.sha256
          : fastFileFingerprintSync(src, stat)
        const ptr: SnapshotPointer = {
          path: src,
          digest,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.rmSync(dest, { force: true })
        fs.writeFileSync(dest + POINTER_SUFFIX, JSON.stringify(ptr))
      } else {
        fs.rmSync(dest + POINTER_SUFFIX, { force: true })
      }
      snapped++
    } catch {
      // Best-effort snapshot for individual files; never block task sync.
    }
  }

  if (snapped === 0 && !pinned) return
  fs.mkdirSync(revDir, { recursive: true })
  const existing = readMeta(revDir)
  const meta: SnapshotMeta = {
    rev,
    createdAt: existing?.createdAt || Date.now(),
    pinned: Boolean(existing?.pinned || pinned),
  }
  fs.writeFileSync(path.join(revDir, META_FILE), JSON.stringify(meta))
  pruneTaskSnapshots(taskDir)
}

/** Pin an existing revision snapshot (or capture & pin it from disk) so approved versions are never pruned. */
export function pinReviewSnapshot(options: {
  projectDir: string
  boardDir: string
  stateDir: string
  taskNumber: number
  rev: number
  cardRelPath?: string
  cardBody?: string
}): void {
  const { projectDir, boardDir, stateDir, taskNumber, rev, cardRelPath, cardBody } = options
  if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0 || !Number.isSafeInteger(rev) || rev < 0) return
  const taskDir = snapshotsTaskDir(stateDir, taskNumber)
  const revDir = path.join(taskDir, `rev-${rev}`)
  const existing = readMeta(revDir)
  if (existing) {
    if (!existing.pinned) {
      fs.writeFileSync(path.join(revDir, META_FILE), JSON.stringify({ ...existing, pinned: true }))
    }
    return
  }
  const entries = cardRelPath && cardBody !== undefined
    ? collectReviewSnapshotEntries({ projectDir, boardDir, stateDir, taskNumber, cardRelPath, cardBody })
    : {}
  createReviewSnapshot({ projectDir, boardDir, stateDir, taskNumber, rev, entries, pinned: true })
}

export function hasSnapshotEntry(options: {
  stateDir: string
  taskNumber: number
  rev: number
  scope: GatewayScope
  relPath: string
}): boolean {
  const { stateDir, taskNumber, rev, scope, relPath } = options
  if (scope === 'tools' || !Number.isSafeInteger(taskNumber) || taskNumber <= 0 || !Number.isSafeInteger(rev) || rev < 0) {
    return false
  }
  if (!isValidGatewayRelPath(relPath) || isInternalSnapshotRelPath(relPath)) return false
  if (scope === 'project' && isBlockedProjectRelPath(relPath)) return false
  if (scope === 'board' && isBlockedBoardRelPath(relPath)) return false
  const revDir = path.join(snapshotsTaskDir(stateDir, taskNumber), `rev-${rev}`)
  if (!fs.existsSync(revDir)) return false
  const realRevDir = realPathOf(revDir)
  const snapScopeRoot = path.resolve(realRevDir, scope)
  if (!snapScopeRoot.startsWith(realRevDir + path.sep)) return false
  const candidate = path.resolve(snapScopeRoot, ...relPath.split('/'))
  if (!candidate.startsWith(snapScopeRoot + path.sep)) return false
  for (const file of [candidate, candidate + POINTER_SUFFIX]) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat?.isFile() && realPathOf(file) === file) return true
  }
  return false
}

export interface SnapshotEntry {
  file: string
  scopeRoot: string
}

export async function resolveSnapshotEntry(options: {
  projectDir: string
  stateDir: string
  taskNumber: number
  rev: number
  scope: GatewayScope
  relPath: string
  expectedDigest?: string | null
}): Promise<SnapshotEntry | null> {
  const { projectDir, stateDir, taskNumber, rev, scope, relPath, expectedDigest } = options
  if (scope === 'tools' || !Number.isSafeInteger(taskNumber) || taskNumber <= 0 || !Number.isSafeInteger(rev) || rev < 0) {
    return null
  }
  if (!isValidGatewayRelPath(relPath) || isInternalSnapshotRelPath(relPath)) return null
  if (scope === 'project' && isBlockedProjectRelPath(relPath)) return null
  if (scope === 'board' && isBlockedBoardRelPath(relPath)) return null

  const revDir = path.join(snapshotsTaskDir(stateDir, taskNumber), `rev-${rev}`)
  let realRevDir: string
  try {
    realRevDir = await realpath(revDir)
  } catch {
    return null
  }
  const snapScopeRoot = path.resolve(realRevDir, scope)
  if (!snapScopeRoot.startsWith(realRevDir + path.sep)) return null
  const candidate = path.resolve(snapScopeRoot, ...relPath.split('/'))
  if (!candidate.startsWith(snapScopeRoot + path.sep)) return null

  try {
    const resolved = await realpath(candidate)
    if (resolved === candidate && resolved.startsWith(snapScopeRoot + path.sep)) {
      const info = fs.lstatSync(resolved)
      if (info.isFile()) return { file: resolved, scopeRoot: snapScopeRoot }
    }
  } catch {
    // Check metadata pointer fallback.
  }

  const ptrFile = candidate + POINTER_SUFFIX
  try {
    const resolvedPtr = await realpath(ptrFile)
    if (resolvedPtr !== ptrFile || !resolvedPtr.startsWith(snapScopeRoot + path.sep)) return null
    const ptr = JSON.parse(fs.readFileSync(resolvedPtr, 'utf8')) as Partial<SnapshotPointer>
    if (typeof ptr.path !== 'string' || typeof ptr.digest !== 'string' || !SHA256_RE.test(ptr.digest)) return null
    if (expectedDigest && SHA256_RE.test(expectedDigest) && ptr.digest !== expectedDigest) return null
    const realProject = realPathOf(projectDir)
    const realState = realPathOf(stateDir)
    const expectedScopeRoot = scope === 'files'
      ? path.join(realState, 'assets', String(taskNumber))
      : scope === 'board'
        ? realPathOf(path.join(projectDir, '.akb', 'kanban'))
        : realProject
    const target = await realpath(ptr.path)
    if (target !== ptr.path) return null
    if (!target.startsWith(expectedScopeRoot + path.sep)) return null
    const targetRel = path.relative(expectedScopeRoot, target).split(path.sep).join('/')
    if (!isValidGatewayRelPath(targetRel) || isInternalSnapshotRelPath(targetRel)) return null
    if (scope === 'board' && isBlockedBoardRelPath(targetRel)) return null
    if (scope === 'project' && isBlockedProjectRelPath(targetRel)) return null
    const info = fs.lstatSync(target)
    if (!info.isFile()) return null
    if (typeof ptr.size === 'number' && info.size !== ptr.size) return null
    const allowFullFallback = scope !== 'project' && info.size > FAST_HASH_THRESHOLD && info.size <= FULL_HASH_FALLBACK_MAX_BYTES
    if (await fastFileFingerprint(target, info) !== ptr.digest
      && (!allowFullFallback || await fileSha256(target) !== ptr.digest)) return null
    return { file: target, scopeRoot: expectedScopeRoot }
  } catch {
    return null
  }
}

export async function resolveSnapshotFile(options: Parameters<typeof resolveSnapshotEntry>[0]): Promise<string | null> {
  const entry = await resolveSnapshotEntry(options)
  return entry?.file ?? null
}

export function cleanupTaskSnapshots(stateDir: string, taskNumber: number | null | undefined): void {
  if (!taskNumber || !Number.isSafeInteger(taskNumber) || taskNumber <= 0) return
  try {
    fs.rmSync(snapshotsTaskDir(stateDir, taskNumber), { recursive: true, force: true })
  } catch {
    // Best-effort cleanup.
  }
}
