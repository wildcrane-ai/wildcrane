import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { bodyComponentTags, isObject } from '../../../preview-components/src/internal/references'
import { hasHyperframeRoot } from '../../../preview-components/src/internal/hyperframe-document'
import { taskAssetPath } from '../../../preview-components/src/internal/task-assets'
import { htmlTags, htmlValue } from '../../../preview-components/src/internal/web-references'

export const mockupCache = () => path.join(os.homedir(), '.cache', 'wildcrane', 'mockup-check')
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const sha256 = /^[a-f0-9]{64}$/

export function hasExecutableHtml(html: string): boolean {
  for (const { name, attributes, contentStart, contentEnd } of htmlTags(html)) {
    if (attributes.has('srcdoc') || [...attributes].some(([key, value]) =>
      /^on[a-z]/.test(key) || /^(?:href|src|action|formaction|xlink:href)$/.test(key) && /^\s*javascript:/i.test(htmlValue(value.src)))) return true
    if (name !== 'script') continue
    const type = htmlValue(attributes.get('type')?.src ?? '').trim().toLowerCase().split(';', 1)[0]
    if (type === 'importmap' || type === 'speculationrules') return true
    if (type && type !== 'module' && !/^(?:text\/(?:jscript|livescript|(?:x-)?(?:java|ecma)script[\d.]*)|application\/(?:x-)?(?:java|ecma)script)$/.test(type)) continue
    if (attributes.has('src') || html.slice(contentStart, contentEnd).trim()) return true
  }
  return false
}

export function studioMockupEntries(body: string, folder: string, id: number): Set<string> {
  const entries = new Set<string>()
  const bundles = new Set<string>()
  const add = (ref?: string, explicit = false, motion = false) => {
    if (!ref) return
    const relative = taskAssetPath(ref.split(/[?#]/, 1)[0]!, id)
    if (relative === null || !/\.(?:html?|tsx)$/i.test(relative)) return
    const file = path.join(folder, relative)
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(file) !== file) return
    if (motion && /\.html?$/i.test(file) && hasHyperframeRoot(fs.readFileSync(file, 'utf8'))) return
    const selected = explicit ? bundles : entries
    selected.add(file)
    return true
  }
  for (const { name, attrs } of bodyComponentTags(body)) {
    const motion = attrs.frame === 'motion'
    if (name === 'Compare' && attrs.a && attrs.b) {
      add(attrs.a, false, motion)
      add(attrs.b, false, motion)
    } else if (name === 'Asset' || name === 'Mockup') {
      if (attrs.bundle) {
        if (attrs.src) add(attrs.src, true)
        else if (attrs.bundle.endsWith('/')) {
          add(attrs.bundle + 'index.html', true) || add(attrs.bundle + 'index.htm', true)
        }
        continue
      }
      add(attrs.src, false, motion)
      if (attrs.variants) {
        let variants: unknown
        try { variants = JSON.parse(attrs.variants) } catch { continue }
        if (isObject(variants)) for (const ref of Object.values(variants)) if (typeof ref === 'string') add(ref, false, motion)
      }
    }
  }
  for (const file of bundles) entries.delete(file)
  return entries
}

export type MockupInputs = Map<string, string | null>
type Result = { inputs: [string, string | null][]; tool: string; key: string }
const resultFile = (key: string) => path.join(mockupCache(), 'results', key + '.json')
const entryFile = (entry: string) => path.join(mockupCache(), 'entries', hash(entry) + '.json')

export function mockupInput(file: string, root: string): string | null {
  if (!file.startsWith(root + path.sep)) throw new Error(`${file}: outside the mockup's folder`)
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return null
  if (fs.realpathSync(file) !== file) throw new Error(`${file}: mockup dependencies cannot follow symbolic links`)
  return hash(fs.readFileSync(file))
}

function sameInputs(entry: string, inputs: Result['inputs']) {
  const root = path.dirname(entry)
  return inputs.every(([name, sha]) => mockupInput(path.resolve(root, name), root) === sha)
}

function atomic(pathname: string, value: unknown) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true, mode: 0o700 })
  const temporary = pathname + '.' + randomUUID()
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 })
    fs.renameSync(temporary, pathname)
  } finally { fs.rmSync(temporary, { force: true }) }
}

export function mockupResult(entry: string, inputs: MockupInputs, tool: string): Result {
  const relative = [...inputs].map(([file, sha]): [string, string | null] => [path.relative(path.dirname(entry), file), sha])
  relative.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return { inputs: relative, tool, key: hash(JSON.stringify([tool, path.basename(entry), relative])) }
}

export function readMockupResult(result: Result): boolean {
  try {
    if (!sha256.test(result.key)) return false
    const value: unknown = JSON.parse(fs.readFileSync(resultFile(result.key), 'utf8'))
    return value === true
  } catch { return false }
}

export function recordMockupResult(entry: string, result: Result, passed?: true) {
  if (!sameInputs(entry, result.inputs)) throw new Error(`${entry}: inputs changed during validation; retry`)
  if (passed) atomic(resultFile(result.key), true)
  atomic(entryFile(entry), result)
}

export function cachedMockup(entry: string, tool?: string) {
  try {
    const result: Result = JSON.parse(fs.readFileSync(entryFile(entry), 'utf8'))
    if (tool && result.tool !== tool || !sameInputs(entry, result.inputs)) return
    return readMockupResult(result)
  } catch { return false }
}
