import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FILE_LIMITS, PUBLICATION_FILE, VERSION_FILE, isAboutFile, safeStudioPath, studioScreenshotPrefix, studioSizeProblem, type StudioFiles } from '../shared/studio-files.ts'
import { studioImageDeclarations, studioImagePrefix } from '../shared/studio-images.ts'

const PACKAGE_FILE = 'package.json'

function* studioEntries(dir: string, base = dir): Generator<{ file: string; directory: boolean }> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === '.git' || (dir === base && entry.name === PUBLICATION_FILE)) continue
    const full = path.join(dir, entry.name)
    const directory = entry.isDirectory()
    if (!entry.isFile() && !directory) throw new Error(full + ': only regular files and directories are allowed')
    yield { file: path.relative(base, full).split(path.sep).join('/'), directory }
    if (directory) yield* studioEntries(full, base)
  }
}

export function filesOf(dir: string, base = dir): string[] {
  return [...studioEntries(dir, base)].filter(entry => !entry.directory).map(entry => entry.file)
}

function readStudioFile(dir: string, file: string, image = false): string {
  const full = path.join(dir, file)
  const bytes = fs.readFileSync(full)
  const prefix = image ? studioImagePrefix(file)
    : isAboutFile(file) && !file.endsWith('.md') ? studioScreenshotPrefix(file) : undefined
  if (prefix) return prefix + bytes.toString('base64')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new Error(file + ': expected a UTF-8 text file') }
}

function readPackedFolder(dir: string): StudioFiles {
  const files = filesOf(dir).sort()
  if (files.filter(file => file !== VERSION_FILE).length > FILE_LIMITS.count) throw new Error('Studio file count limit exceeded')
  const manifest = files.includes(PACKAGE_FILE) ? readStudioFile(dir, PACKAGE_FILE) : undefined
  const { paths } = studioImageDeclarations(manifest, safeStudioPath)
  let total = 0
  return Object.fromEntries(files.map(file => {
    const size = fs.statSync(path.join(dir, file)).size
    if (file !== VERSION_FILE) total += size
    const problem = studioSizeProblem(file, size, total)
    if (problem) throw new Error(problem.file + ': ' + problem.reason)
    return [file, file === PACKAGE_FILE ? manifest! : readStudioFile(dir, file, paths.has(file))]
  }))
}

type Manifest = { scripts?: { prepack?: unknown } }

function readManifest(dir: string): Manifest | null {
  const file = path.join(dir, PACKAGE_FILE)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) throw new Error(`${file}: expected a regular file`)
  const source = readStudioFile(dir, PACKAGE_FILE)
  try { return JSON.parse(source) }
  catch { throw new Error(`${PACKAGE_FILE}: invalid JSON`) }
}

function stripPrepack(file: string, manifest: Manifest | null): void {
  const scripts = manifest?.scripts
  if (!scripts || scripts.prepack === undefined) return
  delete scripts.prepack
  if (!Object.keys(scripts).length) delete manifest.scripts
  if (Object.keys(manifest).length) fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  else fs.rmSync(file, { force: true })
}

export function readStudioFolder(dir: string): StudioFiles {
  const manifest = readManifest(dir)
  const prepack = manifest?.scripts?.prepack
  if (prepack === undefined) return readPackedFolder(dir)
  if (typeof prepack !== 'string') throw new Error(`${PACKAGE_FILE}: scripts.prepack must be a string`)

  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-pack-'))
  try {
    for (const { file, directory } of studioEntries(dir)) {
      const target = path.join(output, file)
      if (directory) fs.mkdirSync(target)
      else if (file !== PACKAGE_FILE) fs.copyFileSync(path.join(dir, file), target)
    }
    const packedManifest = path.join(output, PACKAGE_FILE)
    stripPrepack(packedManifest, manifest)
    if (prepack.trim()) {
      const run = spawnSync(prepack, { cwd: dir, env: { ...process.env, STUDIO_PACK_DIR: output }, shell: true, encoding: 'utf8' })
      if (run.status !== 0 || run.error) {
        const reason = run.error?.message ?? (run.signal ? `received ${run.signal}` : `exited with status ${run.status}`)
        const details = [run.stderr?.trim(), run.stdout?.trim()].filter(Boolean).join('\n')
        throw new Error(`${PACKAGE_FILE}: scripts.prepack ${reason}${details ? '\n' + details : ''}`)
      }
    }
    stripPrepack(packedManifest, readManifest(output))
    return readPackedFolder(output)
  } finally {
    fs.rmSync(output, { recursive: true, force: true })
  }
}
