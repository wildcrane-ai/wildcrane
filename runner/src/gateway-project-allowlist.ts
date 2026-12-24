// Task-level static reference allowlist for `project:` and `board:` scopes on the Runner file gateway (#2092).
// Scans the task card, referenced storyboards, and referenced HTML/CSS/TSX/Markdown/JSON files,
// caching by mtime/stat fingerprint and rescanning with cooldown on cache miss.

import fs from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'

import { splitFileReference } from '../../preview-components/src/internal/file-references'
import { markdownDestinations } from '../../preview-components/src/internal/markdown-destinations'
import { assetSources, bodyReferences } from '../../preview-components/src/internal/references'
import { readStoryboard } from '../../preview-components/src/internal/storyboard'
import { decodeFilePath, isProjectRef, projectAssetPath, taskAssetPath } from '../../preview-components/src/internal/task-assets'
import { cssDestinations, htmlDestinations, htmlTags, htmlValue } from '../../preview-components/src/internal/web-references'
import { realPathOf } from '../../cli/src/lib/machine/project'
import { numberOfCard } from '../../cli/src/lib/shared/board-files'
import { TEXT_BUFFER_LIMIT } from '../../cli/src/lib/shared/file-limits'
import { isBlockedBoardRelPath, isBlockedProjectRelPath, isValidGatewayRelPath } from '../../shared/gateway-protocol'

const MAX_CACHE_ENTRIES = 128
const MAX_SCANNED_FILES = 512
const MAX_BOARD_BUNDLE_FILES = 2048
const MISS_RESCAN_COOLDOWN_MS = 2_000
const TSX_IMPORT_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.css']
const TSX_INDEX_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs']
const TSX_PROJECT_REF_RE = /"(project:[^"\r\n<>]+)"|'(project:[^'\r\n<>]+)'|`(project:[^`\r\n<>]+)`/g
const TSX_RELATIVE_IMPORT_RE = /(?:(?:import|export)\s+(?:[^'"]*?\s+from\s+)?|require\(\s*)["'](\.\.?\/[^"'\r\n]+)["']/g

type ScanKind = 'card' | 'storyboard' | 'html' | 'css' | 'markdown' | 'tsx' | 'json'

interface AllowlistCacheEntry {
  cardFile: string | null
  deps: Array<{ file: string; fingerprint: string }>
  dirDeps: Array<{ dir: string; fingerprint: string }>
  allowed: Set<string>
  allowedBoard: Set<string>
  allowedBoardDirs: Set<string>
  lastRescanAt: number
}

const allowlistCache = new Map<string, AllowlistCacheEntry>()

export function clearProjectAllowlistCache(): void {
  allowlistCache.clear()
}

function statFingerprint(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
}

function isCacheFresh(entry: AllowlistCacheEntry): boolean {
  for (const dep of entry.deps) {
    const stat = fs.lstatSync(dep.file, { throwIfNoEntry: false })
    if (!stat?.isFile() || statFingerprint(stat) !== dep.fingerprint) return false
  }
  for (const dep of entry.dirDeps) {
    const stat = fs.lstatSync(dep.dir, { throwIfNoEntry: false })
    if (!stat?.isDirectory() || statFingerprint(stat) !== dep.fingerprint) return false
  }
  return true
}

function kindOfFile(file: string): ScanKind | undefined {
  const ext = path.extname(file).toLowerCase()
  if (ext === '.html' || ext === '.htm') return 'html'
  if (ext === '.css') return 'css'
  if (ext === '.tsx' || ext === '.ts' || ext === '.jsx' || ext === '.js' || ext === '.mjs') return 'tsx'
  if (ext === '.yaml' || ext === '.yml') return 'storyboard'
  if (ext === '.md' || ext === '.mdx') return 'markdown'
  if (ext === '.json') return 'json'
  return undefined
}

function findCardFile(boardDir: string, taskNumber: number): string | null {
  for (const section of ['todo', '.archive']) {
    const root = path.join(boardDir, section)
    if (!fs.existsSync(root)) continue
    const stack = [root]
    while (stack.length) {
      const dir = stack.pop()!
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const item of entries) {
        if (item.isSymbolicLink()) continue
        const abs = path.join(dir, item.name)
        if (item.isDirectory()) {
          stack.push(abs)
        } else if (item.isFile() && item.name.endsWith('.md')) {
          const rel = path.relative(boardDir, abs).split(path.sep).join('/')
          if (numberOfCard(rel) === taskNumber) return abs
        }
      }
    }
  }
  return null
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

function isOtherTaskCard(boardRelPath: string, taskNumber: number): boolean {
  const n = numberOfCard(boardRelPath.toLowerCase())
  return n !== null && n !== taskNumber
}

function isSafeLocalPath(
  candidate: string,
  ownerFile: string,
  assetsDir: string | null,
  boardDir: string,
  taskNumber: number,
): boolean {
  const ownerInAssets = assetsDir !== null && ownerFile.startsWith(assetsDir + path.sep)
  const ownerInBoard = ownerFile.startsWith(boardDir + path.sep)
  const insideAssets = assetsDir !== null && candidate.startsWith(assetsDir + path.sep)
  const insideBoard = candidate.startsWith(boardDir + path.sep)
  // Asset-scoped files must never traverse out into the board directory.
  if (ownerInAssets ? !insideAssets : !(ownerInBoard && insideBoard)) return false
  if (realPathOf(candidate) !== candidate) return false
  if (insideBoard) {
    const rel = path.relative(boardDir, candidate).split(path.sep).join('/')
    if (!isValidGatewayRelPath(rel) || isBlockedBoardRelPath(rel) || isOtherTaskCard(rel, taskNumber)) return false
  }
  return true
}

function resolveLocalRef(
  rawSrc: string,
  ownerFile: string,
  assetsDir: string | null,
  boardDir: string,
  cardFile: string | null,
  taskNumber: number,
  bundleRoot?: string,
): string | null {
  const [rawBase] = splitFileReference(rawSrc.trim())
  if (!rawBase || isProjectRef(rawBase)) return null
  const base = rawBase.endsWith('/') ? rawBase.slice(0, -1) : rawBase
  if (!base) return null
  const taskRel = taskAssetPath(base, taskNumber)
  if (taskRel !== null) {
    if (!assetsDir) return null
    const candidate = path.resolve(assetsDir, ...taskRel.split('/'))
    if (!candidate.startsWith(assetsDir + path.sep)) return null
    return realPathOf(candidate) === candidate ? candidate : null
  }
  if (/^(?:[a-z][\w+.-]*:|\/\/|\/|#)/i.test(base)) return null
  const decoded = decodeFilePath(base)
  if (!decoded || /[\\:\u0000-\u001f]/.test(decoded)) return null

  const bases = [path.dirname(ownerFile)]
  if (bundleRoot && !/^\.\.(?:\/|$)/.test(decoded)) {
    bases.push(bundleRoot)
  }
  if (ownerFile === cardFile) {
    const cardRel = path.relative(boardDir, cardFile).split(path.sep).join('/')
    if (cardRel.startsWith('.archive/')) {
      const todoDir = path.dirname(path.resolve(boardDir, ...cardRel.replace(/^\.archive\//, 'todo/').split('/')))
      if (todoDir === boardDir || todoDir.startsWith(boardDir + path.sep)) bases.push(todoDir)
    }
  }

  for (const dir of bases) {
    const candidate = path.resolve(dir, decoded)
    if (dir === bundleRoot && !candidate.startsWith(bundleRoot + path.sep)) continue
    if (!isSafeLocalPath(candidate, ownerFile, assetsDir, boardDir, taskNumber)) continue
    if (fs.lstatSync(candidate, { throwIfNoEntry: false })) return candidate
  }
  return null
}

function resolveTsxImport(
  specifier: string,
  ownerFile: string,
  assetsDir: string | null,
  boardDir: string,
  taskNumber: number,
): string | null {
  const [base] = splitFileReference(specifier.trim())
  if (!base || /[\\:\u0000-\u001f]/.test(base)) return null
  const at = path.resolve(path.dirname(ownerFile), base)
  const tries = path.extname(at)
    ? [at]
    : [...TSX_IMPORT_EXTS.map(ext => at + ext), ...TSX_INDEX_EXTS.map(ext => path.join(at, `index${ext}`))]
  for (const candidate of tries) {
    if (!isSafeLocalPath(candidate, ownerFile, assetsDir, boardDir, taskNumber)) continue
    if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate
  }
  return null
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

function scanTaskProjectRefs(projectDir: string, boardDir: string, stateDir: string, taskNumber: number): AllowlistCacheEntry {
  const allowed = new Set<string>()
  const allowedBoard = new Set<string>()
  const allowedBoardDirs = new Set<string>()
  const depsMap = new Map<string, string>()
  const dirDepsMap = new Map<string, string>()
  const scanned = new Set<string>()
  const walkedBoardDirs = new Set<string>()

  const realProject = realPathOf(projectDir)
  const realBoard = realPathOf(boardDir)
  const realAssets = Number.isSafeInteger(taskNumber) && taskNumber > 0
    ? realPathOf(path.join(stateDir, 'assets', String(taskNumber)))
    : null
  const cardFile = Number.isSafeInteger(taskNumber) && taskNumber > 0
    ? findCardFile(realBoard, taskNumber)
    : null

  const recordDir = (dir: string) => {
    if (dirDepsMap.has(dir)) return
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (stat?.isDirectory()) dirDepsMap.set(dir, statFingerprint(stat))
  }

  if (!cardFile) {
    for (const section of ['todo', '.archive']) {
      recordDir(path.join(realBoard, section))
    }
  }

  const boardRelOf = (absPath: string): string | null => {
    if (!absPath.startsWith(realBoard + path.sep) || realPathOf(absPath) !== absPath) return null
    const rel = path.relative(realBoard, absPath).split(path.sep).join('/')
    if (!isValidGatewayRelPath(rel) || isBlockedBoardRelPath(rel)) return null
    return rel
  }

  const allowBoardFile = (absFile: string): boolean => {
    const rel = boardRelOf(absFile)
    if (!rel || isOtherTaskCard(rel, taskNumber)) return false
    allowedBoard.add(rel)
    return true
  }

  const queue: Array<{ file: string; kind: ScanKind; fromProject: boolean; bundleRoot?: string }> = []
  const enqueue = (
    file: string | null,
    forcedKind?: ScanKind,
    options?: { fromProject?: boolean; bundleRoot?: string },
  ) => {
    if (!file) return
    const fromProject = options?.fromProject === true
    const bundleRoot = options?.bundleRoot
    const scanKey = `${file}\0${fromProject ? 'p' : 'l'}\0${bundleRoot ?? ''}`
    if (scanned.has(scanKey)) return
    if (!depsMap.has(file) && depsMap.size >= MAX_SCANNED_FILES) return
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > TEXT_BUFFER_LIMIT) return
    const kind = forcedKind ?? kindOfFile(file)
    if (!kind) return
    scanned.add(scanKey)
    if (!depsMap.has(file)) depsMap.set(file, statFingerprint(stat))
    queue.push({ file, kind, fromProject, bundleRoot })
  }

  const allowBoardDir = (absDir: string) => {
    const relDir = boardRelOf(absDir)
    if (!relDir) return
    const lower = relDir.toLowerCase()
    if (lower === 'todo' || lower === '.archive') return
    if (walkedBoardDirs.has(absDir)) return
    const stat = fs.lstatSync(absDir, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) return
    walkedBoardDirs.add(absDir)
    recordDir(absDir)
    allowedBoardDirs.add(relDir)
    const stack = [absDir]
    let added = 0
    while (stack.length && added < MAX_BOARD_BUNDLE_FILES) {
      const dir = stack.pop()!
      let items: fs.Dirent[]
      try { items = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const item of items) {
        if (item.isSymbolicLink() || item.name.startsWith('.')) continue
        const abs = path.join(dir, item.name)
        if (item.isDirectory()) {
          const subRel = boardRelOf(abs)
          if (subRel) {
            allowedBoardDirs.add(subRel)
            stack.push(abs)
          }
        } else if (item.isFile()) {
          if (allowBoardFile(abs)) {
            added++
            enqueue(abs, undefined, { bundleRoot: absDir })
          }
        }
        if (added >= MAX_BOARD_BUNDLE_FILES) break
      }
    }
  }

  const recordLocalTarget = (
    rawSrc: string,
    ownerFile: string,
    forcedKind?: ScanKind,
    bundleRoot?: string,
  ): string | undefined => {
    const target = resolveLocalRef(rawSrc, ownerFile, realAssets, realBoard, cardFile, taskNumber, bundleRoot)
    if (!target) return undefined
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!stat) return undefined
    if (stat.isDirectory()) {
      if (target.startsWith(realBoard + path.sep)) {
        allowBoardDir(target)
      } else {
        for (const entryName of ['index.html', 'index.htm']) {
          enqueue(path.join(target, entryName), 'html', { bundleRoot: target })
        }
      }
      return target
    }
    if (stat.isFile()) {
      if (target.startsWith(realBoard + path.sep) && !allowBoardFile(target)) return undefined
      const ext = path.extname(target).toLowerCase()
      const childRoot = bundleRoot ?? (ext === '.html' || ext === '.htm' ? path.dirname(target) : undefined)
      enqueue(target, forcedKind, { bundleRoot: childRoot })
      return target
    }
    return undefined
  }

  const recordProjectRef = (rawSrc: string) => {
    const [base] = splitFileReference(rawSrc.trim())
    if (!isProjectRef(base)) return
    const rel = projectAssetPath(base)
    if (!rel || isBlockedProjectRelPath(rel)) return
    allowed.add(rel)
    const candidate = path.resolve(realProject, ...rel.split('/'))
    if (candidate.startsWith(realProject + path.sep) && realPathOf(candidate) === candidate) {
      enqueue(candidate, undefined, { fromProject: true })
    }
  }

  const drainQueue = () => {
    while (queue.length) {
      const current = queue.shift()!
      let text: string
      try {
        text = fs.readFileSync(current.file, 'utf8')
      } catch {
        continue
      }

      if (current.kind === 'card') {
        for (const ref of bodyReferences(text)) {
          recordProjectRef(ref.src)
          let bundleDir: string | undefined
          if (ref.bundle) {
            const dir = recordLocalTarget(ref.bundle.replace(/\/+$/, ''), current.file)
            if (dir && fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
              bundleDir = dir
            }
          }
          recordLocalTarget(ref.src, current.file, ref.types.includes('storyboard') ? 'storyboard' : undefined, bundleDir)
        }
      } else if (current.kind === 'storyboard') {
        try {
          const parsed = readStoryboard(text, parseDocument)
          for (const item of parsed.items) {
            if (!current.fromProject && typeof item.attrs.bundle === 'string' && item.attrs.bundle) {
              recordLocalTarget(item.attrs.bundle.replace(/\/+$/, ''), current.file)
            }
            for (const ref of assetSources(item.attrs)) {
              recordProjectRef(ref.src)
              if (current.fromProject) continue
              let bundleDir: string | undefined
              if (ref.bundle) {
                const dir = recordLocalTarget(ref.bundle.replace(/\/+$/, ''), current.file)
                if (dir && fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
                  bundleDir = dir
                }
              }
              recordLocalTarget(ref.src, current.file, undefined, bundleDir)
            }
          }
        } catch { /* ignore malformed storyboard */ }
      } else if (current.kind === 'json') {
        for (const src of compareConfigRefs(text)) {
          recordProjectRef(src)
          if (!current.fromProject) {
            recordLocalTarget(src, current.file)
          }
        }
      } else if (current.kind === 'html') {
        const fallbackRoot = current.bundleRoot ?? path.dirname(current.file)
        for (const ref of htmlDestinations(text)) {
          recordProjectRef(ref.src)
          if (!current.fromProject) {
            recordLocalTarget(ref.src, current.file, undefined, fallbackRoot)
          }
        }
        for (const tag of htmlTags(text)) {
          const mount = tag.attributes.get('data-composition-src')
          if (mount) {
            const src = htmlValue(mount.src).trim()
            recordProjectRef(src)
            if (!current.fromProject) {
              recordLocalTarget(src, current.file, 'html', fallbackRoot)
            }
          }
          const grading = tag.attributes.get('data-color-grading')
          if (grading) {
            const lut = colorGradingLut(htmlValue(grading.src))
            if (lut) {
              recordProjectRef(lut)
              if (!current.fromProject) {
                recordLocalTarget(lut, current.file, undefined, fallbackRoot)
              }
            }
          }
          if (tag.name === 'object') {
            const data = tag.attributes.get('data')?.src.trim()
            if (data) {
              const val = htmlValue(data)
              recordProjectRef(val)
              if (!current.fromProject) {
                recordLocalTarget(val, current.file, undefined, fallbackRoot)
              }
            }
          }
          if (tag.name === 'script' && tag.attributes.get('type')?.src.trim().toLowerCase() === 'importmap') {
            for (const target of importMapTargets(text.slice(tag.contentStart, tag.contentEnd))) {
              recordProjectRef(target)
              if (!current.fromProject) {
                recordLocalTarget(target, current.file, undefined, fallbackRoot)
              }
            }
          }
        }
      } else if (current.kind === 'css') {
        for (const ref of cssDestinations(text)) {
          recordProjectRef(ref.src)
          if (!current.fromProject) {
            recordLocalTarget(ref.src, current.file, undefined, current.bundleRoot)
          }
        }
      } else if (current.kind === 'markdown') {
        for (const ref of markdownDestinations(text)) {
          recordProjectRef(ref.src)
          if (!current.fromProject) {
            recordLocalTarget(ref.src, current.file)
          }
        }
      } else if (current.kind === 'tsx') {
        for (const match of text.matchAll(TSX_PROJECT_REF_RE)) {
          const literal = match[1] ?? match[2] ?? match[3]
          if (!literal) continue
          if (match[3] && literal.includes('${')) continue
          recordProjectRef(literal)
        }
        if (!current.fromProject) {
          for (const match of text.matchAll(TSX_RELATIVE_IMPORT_RE)) {
            const target = resolveTsxImport(match[1]!, current.file, realAssets, realBoard, taskNumber)
            if (target) {
              if (target.startsWith(realBoard + path.sep) && !allowBoardFile(target)) continue
              enqueue(target)
            }
          }
        }
      }
    }
  }

  if (cardFile) {
    allowBoardFile(cardFile)
    enqueue(cardFile, 'card')
    drainQueue()
  }

  // Also scan preview files directly inside the task's asset folder
  // so standalone previews opened before card edits settle are covered when explicitly referencing project:.
  if (realAssets && fs.existsSync(realAssets)) {
    const walkAssets = (dir: string, depth = 0) => {
      if (depth > 4 || depsMap.size >= MAX_SCANNED_FILES) return
      recordDir(dir)
      let items: fs.Dirent[]
      try { items = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const item of items) {
        if (item.isSymbolicLink() || item.name.startsWith('.')) continue
        const abs = path.join(dir, item.name)
        if (item.isDirectory()) walkAssets(abs, depth + 1)
        else if (item.isFile()) {
          const ext = path.extname(abs).toLowerCase()
          const defaultRoot = ext === '.html' || ext === '.htm' ? path.dirname(abs) : undefined
          if (!depsMap.has(abs)) enqueue(abs, undefined, { bundleRoot: defaultRoot })
        }
      }
    }
    walkAssets(realAssets)
    drainQueue()
  }

  return {
    cardFile,
    deps: [...depsMap.entries()].map(([file, fingerprint]) => ({ file, fingerprint })),
    dirDeps: [...dirDepsMap.entries()].map(([dir, fingerprint]) => ({ dir, fingerprint })),
    allowed,
    allowedBoard,
    allowedBoardDirs,
    lastRescanAt: Date.now(),
  }
}

function getAllowlist(
  projectDir: string,
  boardDir: string,
  stateDir: string,
  taskNumber: number,
  check: (entry: AllowlistCacheEntry) => boolean,
): boolean {
  const cacheKey = `${projectDir}:${taskNumber}`
  const cached = allowlistCache.get(cacheKey)
  if (cached && isCacheFresh(cached)) {
    if (check(cached)) return true
    if (Date.now() - cached.lastRescanAt < MISS_RESCAN_COOLDOWN_MS) return false
  }
  const fresh = scanTaskProjectRefs(projectDir, boardDir, stateDir, taskNumber)
  if (allowlistCache.has(cacheKey)) allowlistCache.delete(cacheKey)
  else if (allowlistCache.size >= MAX_CACHE_ENTRIES) allowlistCache.delete(allowlistCache.keys().next().value!)
  allowlistCache.set(cacheKey, fresh)
  return check(fresh)
}

/** Check whether `project:<relPath>` is statically referenced by the task (cached by mtime with miss-rescan cooldown). */
export function isProjectFileAllowed(
  projectDir: string,
  boardDir: string,
  stateDir: string,
  taskNumber: number,
  relPath: string,
): boolean {
  if (isBlockedProjectRelPath(relPath)) return false
  return getAllowlist(projectDir, boardDir, stateDir, taskNumber, entry => entry.allowed.has(relPath))
}

/** Check whether `board/<relPath>` is the task's own card or statically referenced by the task (never another task's card). */
export function isBoardFileAllowed(
  projectDir: string,
  boardDir: string,
  stateDir: string,
  taskNumber: number,
  relPath: string,
): boolean {
  if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0) return false
  if (!isValidGatewayRelPath(relPath) || isBlockedBoardRelPath(relPath) || isOtherTaskCard(relPath, taskNumber)) {
    return false
  }
  return getAllowlist(projectDir, boardDir, stateDir, taskNumber, entry => entry.allowedBoard.has(relPath))
}

/** Check whether `board/<relPath>` is a bundle directory statically referenced by the task. */
export function isBoardDirAllowed(
  projectDir: string,
  boardDir: string,
  stateDir: string,
  taskNumber: number,
  relPath: string,
): boolean {
  if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0) return false
  if (!isValidGatewayRelPath(relPath) || isBlockedBoardRelPath(relPath)) return false
  const lower = relPath.toLowerCase()
  if (lower === 'todo' || lower === '.archive') return false
  return getAllowlist(projectDir, boardDir, stateDir, taskNumber, entry => entry.allowedBoardDirs.has(relPath))
}

/** Return the current allowlisted `project:` and `board:` relative file paths for a task (reusing mtime cache). */
export function getTaskAllowedRefs(
  projectDir: string,
  boardDir: string,
  stateDir: string,
  taskNumber: number,
): { project: string[]; board: string[] } {
  const cacheKey = `${projectDir}:${taskNumber}`
  let entry = allowlistCache.get(cacheKey)
  if (!entry || !isCacheFresh(entry)) {
    entry = scanTaskProjectRefs(projectDir, boardDir, stateDir, taskNumber)
    if (allowlistCache.has(cacheKey)) allowlistCache.delete(cacheKey)
    else if (allowlistCache.size >= MAX_CACHE_ENTRIES) allowlistCache.delete(allowlistCache.keys().next().value!)
    allowlistCache.set(cacheKey, entry)
  }
  return {
    project: [...entry.allowed],
    board: [...entry.allowedBoard],
  }
}
