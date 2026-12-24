// Offline preview renderer shared by delivery validation and uploads.

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

import React from 'react'
import * as JSX from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { transform } from 'sucrase'
import { compile } from 'tailwindcss'
import TAILWIND from 'tailwindcss/index.css' with { type: 'text' }

import { encodeFileReferencePath, splitFileReference } from '../../../preview-components/src/internal/file-references'
import { decodeFilePath, isProjectRef, isTaskAssetRef } from '../../../preview-components/src/internal/task-assets'
import { canvasSize, PREVIEW_CANVAS } from '../../../preview-components/src/internal/preview-canvas'
import { cssDestinations } from '../../../preview-components/src/internal/web-references'
import { dressPage, isHtmlFile, previewHead } from './dress-page'
import { TEXT_BUFFER_LIMIT } from './shared/file-limits'

export class MockupAccessError extends Error {}

const DRAW_MS = 5000
const MAX_FILES = 60
const CODE_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs']
const REQUIRES = /require\(\s*["']([^"']+)["']\s*\)/g

const NOTHING = () => {}

const NEXT_LINK = {
  __esModule: true,
  default: function Link({ href, children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) {
    const { prefetch, replace, scroll, shallow, locale, passHref, legacyBehavior, ...attrs } = rest
    void [prefetch, replace, scroll, shallow, locale, passHref, legacyBehavior]
    return React.createElement('a', { href: typeof href === 'string' ? href : '#', ...attrs }, children)
  },
}

const NEXT_IMAGE = {
  __esModule: true,
  default: function Image({ src, alt, ...rest }: Record<string, unknown>) {
    const { fill, priority, quality, loader, placeholder, blurDataURL, unoptimized, sizes, ...attrs } = rest
    void [fill, priority, quality, loader, placeholder, blurDataURL, unoptimized, sizes]
    const url = typeof src === 'string' ? src : ((src as { src?: string } | null)?.src ?? '')
    return React.createElement('img', { src: url, alt: typeof alt === 'string' ? alt : '', ...attrs })
  },
}

const NEXT_NAVIGATION = {
  __esModule: true,
  useRouter: () => ({ push: NOTHING, replace: NOTHING, back: NOTHING, forward: NOTHING, refresh: NOTHING, prefetch: NOTHING }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  useSelectedLayoutSegment: () => null,
  useSelectedLayoutSegments: () => [],
  redirect: NOTHING,
  notFound: NOTHING,
}

/** What a mockup may import, each loaded only when asked for. */
const PACKAGES: Record<string, () => Promise<unknown>> = {
  'react-icons/fi': () => import('react-icons/fi'),
  'react-icons/fa': () => import('react-icons/fa'),
  'react-icons/si': () => import('react-icons/si'),
  clsx: () => import('clsx'),
  'tailwind-merge': () => import('tailwind-merge'),
  'class-variance-authority': () => import('class-variance-authority'),
}

export const MOCKUP_IMPORTS = new Set(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'next/link', 'next/image', 'next/navigation', ...Object.keys(PACKAGES)])

async function loadPackage(id: string): Promise<unknown> {
  if (id === 'react') return React
  if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return JSX
  if (id === 'next/link') return NEXT_LINK
  if (id === 'next/image') return NEXT_IMAGE
  if (id === 'next/navigation') return NEXT_NAVIGATION
  const load = PACKAGES[id]
  if (!load) throw new Error(`a mockup cannot import ${id}`)
  return { __esModule: true, ...((await load()) as Record<string, unknown>) }
}

interface Graph {
  code: Map<string, string>
  links: Map<string, Map<string, string>>
  sheets: string[]
  packages: Map<string, unknown>
}

function resolveFile(
  id: string,
  from: string,
  folder: string,
  observe?: (file: string) => void,
  allowFile?: (file: string) => boolean,
): string {
  const at = path.resolve(path.dirname(from), id)
  if (at !== folder && !at.startsWith(folder + path.sep)) throw new MockupAccessError(`${id} is outside the mockup's folder`)
  const tries = path.extname(at) ? [at] : [...CODE_EXTS.map((e) => at + e), ...CODE_EXTS.map((e) => path.join(at, `index${e}`))]
  const file = tries.find(f => {
    if (!allowFile) observe?.(f)
    return fs.statSync(f, { throwIfNoEntry: false })?.isFile()
  })
  if (!file) throw new Error(`no such file: ${id}`)
  const realFile = fs.realpathSync(file)
  if (!realFile.startsWith(fs.realpathSync(folder) + path.sep)) throw new MockupAccessError(`${id} is outside the mockup's folder`)
  if (allowFile && (realFile !== file || !allowFile(realFile))) throw new MockupAccessError(`${id} is not allowed in this scope`)
  if (allowFile) observe?.(realFile)
  return realFile
}

async function readGraph(
  entry: string,
  source: string,
  observe?: (file: string) => void,
  allowFile?: (file: string) => boolean,
): Promise<Graph> {
  const folder = path.dirname(entry)
  const graph: Graph = { code: new Map(), links: new Map(), sheets: [], packages: new Map() }
  const walk = async (file: string): Promise<void> => {
    if (graph.code.has(file)) return
    if (graph.code.size >= MAX_FILES) throw new Error(`a mockup imports more than ${MAX_FILES} files`)
    let location = file
    try {
      if (file !== entry) {
        const stat = fs.statSync(file, { throwIfNoEntry: false })
        if (!stat?.isFile()) throw new Error(`no such file: ${file}`)
        if (stat.size > TEXT_BUFFER_LIMIT) throw new Error('imported file exceeds size limit')
      }
      const js = transform(file === entry ? source : fs.readFileSync(file, 'utf8'), { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'automatic', production: true, filePath: file }).code
      graph.code.set(file, js)
      const link = new Map<string, string>()
      graph.links.set(file, link)
      for (const match of js.matchAll(REQUIRES)) {
        const id = match[1]!
        location = `${file}:${js.slice(0, match.index).split('\n').length}`
        if (!id.startsWith('.')) {
          if (!graph.packages.has(id)) graph.packages.set(id, await loadPackage(id))
          continue
        }
        const target = resolveFile(id, file, folder, observe, allowFile)
        link.set(id, target)
        if (!target.endsWith('.css')) await walk(target)
        else if (!graph.sheets.includes(target)) graph.sheets.push(target)
      }
    } catch (error) {
      const message = `${location}: ${error instanceof Error ? error.message : String(error)}`
      if (error instanceof MockupAccessError) throw new MockupAccessError(message)
      throw new Error(message)
    }
  }
  await walk(entry)
  return graph
}

function run(script: string, context: vm.Context, name: string, deadline: number, lineOffset = 0): unknown {
  const left = deadline - Date.now()
  if (left <= 0) throw new Error(`took longer than ${DRAW_MS / 1000}s to draw`)
  return vm.runInContext(script, context, { timeout: left, filename: name, lineOffset })
}

// Tailwind inlines quoted imports. Rebase the other URLs for the resulting inline style.
function rebaseCss(css: string, owner: string, folder: string): string {
  let result = ''
  let last = 0
  for (const ref of cssDestinations(css)) {
    if (!ref.src || isTaskAssetRef(ref.src) || isProjectRef(ref.src) || /^(?:[a-z][\w+.-]*:|\/|#)/i.test(ref.src)) continue
    const [file, suffix] = splitFileReference(ref.src)
    const decoded = decodeFilePath(file)
    if (path.posix.isAbsolute(decoded) || path.win32.isAbsolute(decoded)) continue
    const relative = ref.importToken ? decoded : path.relative(folder, path.resolve(path.dirname(owner), decoded))
    const url = encodeFileReferencePath(relative.split(path.sep)) + suffix
    const [start, end] = ref.importToken ?? [ref.start, ref.end]
    result += css.slice(last, start) + (ref.importToken ? JSON.stringify(url) : url)
    last = end
  }
  return result + css.slice(last)
}

async function tailwindFor(
  markup: string,
  sheets: string[],
  folder: string,
  observe?: (file: string) => void,
  allowFile?: (file: string) => boolean,
): Promise<string> {
  const source = sheets.length
    ? sheets.map(file => `@import "./${encodeFileReferencePath(path.relative(folder, file).split(path.sep))}";`).join('\n')
    : '@import "tailwindcss";'
  const root = fs.realpathSync(folder) + path.sep
  const compiler = await compile(source, {
    base: folder,
    loadStylesheet: async (id: string, from: string) => {
      if (id === 'tailwindcss' || id.startsWith('tailwindcss/')) return { path: 'tailwindcss/index.css', base: '/', content: TAILWIND }
      if (/^(?:[a-z][\w+.-]*:|[\\/])/i.test(id)) throw new Error(`a mockup cannot import ${id}`)
      const [relative] = splitFileReference(id)
      const decoded = decodeFilePath(relative)
      const at = path.resolve(from, decoded)
      if (path.posix.isAbsolute(decoded) || path.win32.isAbsolute(decoded) || !at.startsWith(folder + path.sep)) throw new MockupAccessError(`${id} is outside the mockup's folder`)
      const stat = fs.statSync(at, { throwIfNoEntry: false })
      if (!stat?.isFile()) throw new Error(`no such stylesheet: ${id} (from ${path.relative(folder, from) || '.'})`)
      const realAt = fs.realpathSync(at)
      if (!realAt.startsWith(root)) throw new MockupAccessError(`${id} is outside the mockup's folder`)
      if (allowFile && (realAt !== at || !allowFile(realAt))) throw new MockupAccessError(`${id} is not allowed in this scope`)
      if (stat.size > TEXT_BUFFER_LIMIT) throw new Error('imported stylesheet exceeds size limit')
      observe?.(realAt)
      return { path: realAt, base: path.dirname(realAt), content: rebaseCss(fs.readFileSync(realAt, 'utf8'), realAt, folder) }
    },
  })
  const classes = [...markup.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1]!.split(/\s+/))
  return compiler.build(classes.filter(Boolean))
}

/** Render a TSX or HTML mockup. */
export async function drawMockup(
  entry: string,
  observe?: (file: string) => void,
  options?: { allowFile?: (file: string) => boolean },
): Promise<string> {
  const allowFile = options?.allowFile
  const source = fs.readFileSync(entry, 'utf8')
  if (isHtmlFile(entry)) return dressPage(source)
  // A synced TSX artifact has only rendered HTML on a computer without the source.
  if (/^<!doctype html><html>/i.test(source)) return source
  const graph = await readGraph(entry, source, observe, allowFile)
  const sandbox: Record<string, unknown> = { React, console: { log() {}, warn() {}, error() {}, info() {}, debug() {} } }
  const context = vm.createContext(sandbox)
  const deadline = Date.now() + DRAW_MS
  const modules = new Map<string, { exports: Record<string, unknown> }>()
  const order: string[] = []
  sandbox.__bind = (n: number) => {
    const file = order[n]!
    const mod = modules.get(file)!
    return {
      module: mod,
      exports: mod.exports,
      require: (id: string) => {
        const target = graph.links.get(file)?.get(id)
        if (target) return target.endsWith('.css') ? {} : load(target)
        if (graph.packages.has(id)) return graph.packages.get(id)
        throw new Error(`a mockup cannot import ${id}`)
      },
    }
  }
  const load = (file: string): Record<string, unknown> => {
    const done = modules.get(file)
    if (done) return done.exports
    const mod = { exports: {} as Record<string, unknown> }
    modules.set(file, mod)
    const n = order.push(file) - 1
    run(`var __b = __bind(${n});\n(function (module, exports, require) {\n${graph.code.get(file)!}\n})(__b.module, __b.exports, __b.require)`, context, file, deadline, -2)
    return mod.exports
  }
  const component = load(entry)
  const Component = component.default
  if (typeof Component !== 'function') throw new Error('the mockup has no default export to draw')
  sandbox.__draw = () => renderToStaticMarkup(React.createElement(Component as React.FunctionComponent))
  const markup = run('__draw()', context, entry, deadline) as string
  const css = (await tailwindFor(markup, graph.sheets, path.dirname(entry), observe, allowFile)).replace(/<\/style/gi, '<\\/style')
  const canvas = canvasSize(component.previewCanvas)
  const meta = canvas ? `<meta name="${PREVIEW_CANVAS}" content="${canvas.width}x${canvas.height}">` : ''
  return `<!doctype html><html><head>${previewHead(Boolean(canvas))}${meta}<style>${css}</style></head><body>${markup}</body></html>`
}

/** Read the exact text used for dependency discovery and upload. */
export function referenceText(file: string, kind: string): string | Promise<string> {
  return kind === 'html' ? drawMockup(file) : fs.readFileSync(file, 'utf8')
}
