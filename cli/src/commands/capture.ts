import fs from 'node:fs'
import path from 'node:path'

import { transform } from 'sucrase'

import { isPreviewDevice, SCREENS } from '../../../preview-components/src/internal/frame-variants'
import { hasHyperframeRoot } from '../../../preview-components/src/internal/hyperframe-document'
import type { CaptureEntryResult, CaptureTarget, CaptureViewport } from '../lib/check-mockup'
import { BoardError, CommandExit, say } from '../lib/io'
import { withMockupRuntime } from '../lib/mockup-runtime'
import { die } from '../lib/paths'

const PREVIEW_EXT = /\.(?:tsx|html?)$/i
const CODE_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs']
const REQUIRES = /require\(\s*["']([^"']+)["']\s*\)/g
const MAX_VIEWPORT_DIM = 8192

export interface CaptureCommandOptions {
  out?: string
  viewport?: string[]
  fullPage?: boolean
}

interface Candidate {
  entry: string
  dirRoot: string | null
}

function usage(problem: string, program: string): never {
  die(`${problem}\nusage: ${program} capture <paths...> -o, --out <dir> [--viewport <spec>] [--full-page]`, {
    kind: 'bad-args',
    bare: true,
    exitCode: 2,
  })
}

export function parseViewports(specs: string[] | undefined, program: string): CaptureViewport[] {
  if (!specs || !specs.length) {
    return [
      { name: 'desktop', ...SCREENS.desktop },
      { name: 'mobile', ...SCREENS.mobile },
    ]
  }
  const seen = new Set<string>()
  const viewports: CaptureViewport[] = []
  for (const raw of specs) {
    if (!raw.trim()) usage('Invalid --viewport: value cannot be empty.', program)
    for (const part of raw.split(',')) {
      const trimmed = part.trim()
      const token = trimmed.toLowerCase()
      if (!token) usage(`Invalid --viewport "${raw}": empty viewport entry.`, program)
      let parsed: CaptureViewport
      if (isPreviewDevice(token)) {
        parsed = { name: token, ...SCREENS[token] }
      } else {
        const match = /^([1-9]\d*)x([1-9]\d*)$/.exec(token)
        if (!match) {
          usage(
            `Invalid --viewport "${trimmed}": expected desktop, ipad, foldable, mobile, or <width>x<height> (1-${MAX_VIEWPORT_DIM}).`,
            program,
          )
        }
        const width = Number(match[1])
        const height = Number(match[2])
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || width > MAX_VIEWPORT_DIM || height < 1 || height > MAX_VIEWPORT_DIM) {
          usage(`Invalid --viewport "${trimmed}": width and height must be integers between 1 and ${MAX_VIEWPORT_DIM}.`, program)
        }
        parsed = { name: `${width}x${height}`, width, height }
      }
      if (!seen.has(parsed.name)) {
        seen.add(parsed.name)
        viewports.push(parsed)
      }
    }
  }
  return viewports
}

function resolveLocalCodeImport(id: string, fromFile: string, rootDir: string): string | null {
  const base = path.resolve(path.dirname(fromFile), id)
  const tries = path.extname(base)
    ? [base]
    : [...CODE_EXTS.map(ext => base + ext), ...CODE_EXTS.map(ext => path.join(base, `index${ext}`))]
  for (const candidate of tries) {
    const stat = fs.statSync(candidate, { throwIfNoEntry: false })
    if (!stat?.isFile()) continue
    const real = fs.realpathSync(candidate)
    if (real.startsWith(rootDir + path.sep)) return real
  }
  return null
}

function collectImportedTsxHelpers(tsxFiles: string[]): Set<string> {
  const helpers = new Set<string>()
  for (const entry of tsxFiles) {
    const rootDir = fs.realpathSync(path.dirname(entry))
    const visited = new Set<string>([entry])
    const queue = [entry]
    while (queue.length) {
      const file = queue.shift()!
      let js: string
      try {
        const source = fs.readFileSync(file, 'utf8')
        js = transform(source, { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'automatic', production: true, filePath: file }).code
      } catch {
        continue
      }
      for (const match of js.matchAll(REQUIRES)) {
        const id = match[1]!
        if (!id.startsWith('.')) continue
        const target = resolveLocalCodeImport(id, file, rootDir)
        if (!target || target === entry || visited.has(target)) continue
        visited.add(target)
        if (/\.tsx$/i.test(target)) helpers.add(target)
        if (CODE_EXTS.some(ext => target.toLowerCase().endsWith(ext))) queue.push(target)
      }
    }
  }
  return helpers
}

function scanDirectory(dirReal: string, outDirReal: string | null): Candidate[] {
  const found: Candidate[] = []
  const visitedDirs = new Set<string>()
  const walk = (dir: string) => {
    if (outDirReal && dir === outDirReal) return
    if (visitedDirs.has(dir)) return
    visitedDirs.add(dir)
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const dirent of entries) {
      const full = path.join(dir, dirent.name)
      const stat = fs.statSync(full, { throwIfNoEntry: false })
      if (!stat) continue
      if (stat.isDirectory()) {
        if (dirent.name === 'node_modules' || dirent.name.startsWith('.')) continue
        walk(fs.realpathSync(full))
      } else if (stat.isFile() && PREVIEW_EXT.test(dirent.name)) {
        const real = fs.realpathSync(full)
        if (/\.html?$/i.test(real)) {
          try {
            if (hasHyperframeRoot(fs.readFileSync(real, 'utf8'))) continue
          } catch { /* Let the renderer report unreadable files. */ }
        }
        found.push({ entry: real, dirRoot: dirReal })
      }
    }
  }
  walk(dirReal)
  const tsxEntries = found.filter(c => /\.tsx$/i.test(c.entry)).map(c => c.entry)
  const helpers = collectImportedTsxHelpers(tsxEntries)
  return found.filter(c => !helpers.has(c.entry))
}

function stripExt(filePath: string): string {
  return filePath.replace(PREVIEW_EXT, '')
}

function commonAncestorDir(files: string[]): string | null {
  if (!files.length) return null
  const dirs = files.map(f => path.dirname(f))
  const firstRoot = path.parse(dirs[0]!).root
  if (dirs.some(d => path.parse(d).root !== firstRoot)) return null
  const split = dirs.map(d => d.slice(firstRoot.length).split(path.sep).filter(Boolean))
  const shared: string[] = []
  const minLen = Math.min(...split.map(parts => parts.length))
  for (let i = 0; i < minLen; i++) {
    const part = split[0]![i]!
    if (split.every(parts => parts[i] === part)) shared.push(part)
    else break
  }
  return path.join(firstRoot, ...shared)
}

function collisionKey(rel: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? rel.toLowerCase() : rel
}

function groupCollisions(items: { candidate: Candidate; rel: string }[]): Map<string, { candidate: Candidate; rel: string }[]> {
  const groups = new Map<string, { candidate: Candidate; rel: string }[]>()
  for (const item of items) {
    const key = collisionKey(item.rel)
    const list = groups.get(key)
    if (list) list.push(item)
    else groups.set(key, [item])
  }
  return groups
}

function assignTargets(candidates: Candidate[], outDir: string): CaptureTarget[] {
  const items = candidates.map(candidate => ({
    candidate,
    rel: candidate.dirRoot ? stripExt(path.relative(candidate.dirRoot, candidate.entry)) : stripExt(path.basename(candidate.entry)),
  }))

  // Resolve colliding stems by rebasing colliding entries against their common ancestor directory.
  for (let pass = 0; pass < 2; pass++) {
    let changed = false
    for (const group of groupCollisions(items).values()) {
      if (group.length < 2) continue
      const ancestor = commonAncestorDir(group.map(i => i.candidate.entry))
      if (!ancestor) continue
      for (const item of group) {
        const next = stripExt(path.relative(ancestor, item.candidate.entry))
        if (next !== item.rel) {
          item.rel = next
          changed = true
        }
      }
    }
    if (!changed) break
  }

  // Disambiguate remaining collisions (e.g. same-stem .tsx and .html in the same folder).
  for (const group of groupCollisions(items).values()) {
    if (group.length < 2) continue
    for (const item of group) {
      const ext = path.extname(item.candidate.entry).slice(1).toLowerCase()
      item.rel = `${item.rel}.${ext}`
    }
  }

  // Final guard for case-only or cross-drive collisions.
  for (const group of groupCollisions(items).values()) {
    if (group.length < 2) continue
    group.forEach((item, index) => {
      if (index > 0) item.rel = `${item.rel}-${index + 1}`
    })
  }

  return items.map(({ candidate, rel }) => ({
    entry: candidate.entry,
    outBase: path.join(outDir, rel),
  }))
}

function formatEntry(result: CaptureEntryResult): string[] {
  const lines = [`${result.ok ? 'OK' : 'FAIL'} ${result.entry}`]
  for (const png of result.pngs) {
    lines.push(`  PNG: ${png.path} (${png.width}x${png.height}, ${png.viewport})`)
  }
  for (const group of result.brokenImages) {
    lines.push(`  Broken images (${group.viewport}): ${group.images.join(', ')}`)
  }
  if (result.errors.length) {
    const errorLines = result.errors.flatMap(err => err.split(/\r?\n/))
    lines.push(`  Errors: ${errorLines[0]}`)
    for (const line of errorLines.slice(1)) lines.push(`    ${line}`)
  }
  if (result.missingTailwindClasses.length) {
    lines.push(`  Missing Tailwind classes: ${result.missingTailwindClasses.join(', ')}`)
  }
  return lines
}

export async function cmdCapture(
  rawPaths: string[],
  options: CaptureCommandOptions,
  cwd: string,
  program: string,
  runnerReceipt = false,
): Promise<Record<string, unknown>> {
  if (!rawPaths.length) usage('Missing <paths...>.', program)
  if (!options.out?.trim()) usage('Missing -o, --out <dir>.', program)
  const viewports = parseViewports(options.viewport, program)

  const outPath = path.resolve(cwd, options.out)
  const outStat = fs.statSync(outPath, { throwIfNoEntry: false })
  if (outStat && !outStat.isDirectory()) {
    die(`Output path is not a directory: ${outPath}`, { kind: 'invalid-out' })
  }
  const outDirReal = outStat ? fs.realpathSync(outPath) : null

  const seenEntries = new Set<string>()
  const candidates: Candidate[] = []
  const addCandidate = (candidate: Candidate) => {
    if (seenEntries.has(candidate.entry)) return
    seenEntries.add(candidate.entry)
    candidates.push(candidate)
  }

  for (const raw of rawPaths) {
    const resolved = path.resolve(cwd, raw)
    const stat = fs.statSync(resolved, { throwIfNoEntry: false })
    if (!stat) die(`Path not found: ${resolved}`, { kind: 'no-such-path' })
    if (stat.isDirectory()) {
      for (const candidate of scanDirectory(fs.realpathSync(resolved), outDirReal)) addCandidate(candidate)
    } else if (stat.isFile()) {
      if (!PREVIEW_EXT.test(resolved)) {
        die(`Unsupported file (expected .tsx, .html, or .htm): ${resolved}`, { kind: 'unsupported-file' })
      }
      addCandidate({ entry: fs.realpathSync(resolved), dirRoot: null })
    } else {
      die(`Path is neither a file nor a directory: ${resolved}`, { kind: 'invalid-path' })
    }
  }

  if (!candidates.length) {
    die('No static .tsx or .html preview entries found.', { kind: 'no-entries' })
  }

  fs.mkdirSync(outPath, { recursive: true })
  const outDir = fs.realpathSync(outPath)
  const targets = assignTargets(candidates, outDir)

  let summary: Awaited<ReturnType<typeof import('../lib/check-mockup').captureMockups>>
  try {
    summary = await withMockupRuntime((runtime, { work, signal }) =>
      runtime.captureMockups(targets, work, {
        viewports,
        fullPage: Boolean(options.fullPage),
        signal,
      }),
    )
  } catch (error) {
    if (error instanceof BoardError || error instanceof CommandExit) throw error
    throw new BoardError(error instanceof Error ? error.message : String(error), { kind: 'capture-runtime-failed' })
  }

  const total = summary.results.length
  const passed = summary.results.filter(r => r.ok).length
  const failed = total - passed
  const pngCount = summary.results.reduce((sum, r) => sum + r.pngs.length, 0)
  const entryWord = total === 1 ? 'entry' : 'entries'
  const pngWord = pngCount === 1 ? 'PNG' : 'PNGs'
  const counts = failed > 0 ? `${pngCount} ${pngWord}, ${failed} failed` : `${pngCount} ${pngWord}`
  const footer = `Captured ${passed}/${total} ${entryWord} (${counts}) -> ${outDir}`

  for (const result of summary.results) {
    for (const line of formatEntry(result)) say(line)
  }
  say(footer)

  const receipt = {
    out: outDir,
    total,
    passed,
    failed,
    pngs: pngCount,
    entries: summary.results,
  }
  if (!summary.ok) {
    if (runnerReceipt) {
      throw new BoardError(footer, { kind: 'capture-failed', ...receipt })
    }
    throw new CommandExit(1)
  }
  return receipt
}
