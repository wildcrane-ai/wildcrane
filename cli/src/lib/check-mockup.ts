// Runs from the isolated environment prepared by the UI Designer's standalone script.
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import vm from 'node:vm'
import { __unstable__loadDesignSystem } from 'tailwindcss'
import TAILWIND from 'tailwindcss/index.css' with { type: 'text' }
import ts from 'typescript'
import { isHtmlFile } from './dress-page'
import { hasExecutableHtml, mockupInput, mockupResult, readMockupResult, recordMockupResult, type MockupInputs } from './studio-mockups'
import { drawMockup, MOCKUP_IMPORTS } from './draw-mockup'
import { renderError } from './preview-validation'
import { fileManifest, splitFileReference } from '../../../preview-components/src/internal/file-references'
import { decodeFilePath } from '../../../preview-components/src/internal/task-assets'
import { mapReferences } from '../../../preview-components/src/internal/manifest'
import { previewCanvasSize } from '../../../preview-components/src/internal/preview-canvas'
import { SCREENS } from '../../../preview-components/src/internal/frame-variants'
import { TYPES } from '../../../preview-components/src/internal/references'

const CODE = /\.(?:[cm]?js|jsx|tsx?)$/i
const FORBIDDEN = /^(?:fetch|XMLHttpRequest|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|setTimeout|setInterval|requestAnimationFrame|use[A-Z]\w*)$/

function contained(file: string, root: string): string {
  const real = fs.realpathSync(file)
  if (!real.startsWith(root + path.sep)) throw new Error(`${file}: outside the mockup's folder`)
  if (!fs.statSync(real).isFile()) throw new Error(`${file}: not a file`)
  return real
}

function local(id: string, owner: string, root: string, observe: (file: string) => void): string {
  if (!id.startsWith('.')) throw new Error(`${owner}: unsupported import ${id}`)
  const base = path.resolve(path.dirname(owner), id)
  const tries = path.extname(base) ? [base] : [base, ...['.tsx', '.ts', '.jsx', '.js', '.mjs'].flatMap(ext => [base + ext, path.join(base, 'index' + ext)])]
  const file = tries.find(f => {
    observe(f)
    return fs.statSync(f, { throwIfNoEntry: false })?.isFile()
  })
  if (!file) throw new Error(`${owner}: no such file: ${id}`)
  return contained(file, root)
}

export function checkStaticMockupCode(file: string, text: string, inline = false): ts.SourceFile {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JS)
  const fail = (node: ts.Node, reason: string) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
    throw new Error(`${file}:${line + 1}:${character + 1}: ${reason}`)
  }
  const walk = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && /^use(?:[A-Z]|$)/.test((node.propertyName ?? node.name).text)) fail(node, 'remove React hooks')
    if (ts.isStringLiteral(node) && node.text === 'use client') fail(node, 'remove use client')
    if (ts.isJsxAttribute(node) && /^(?:on[A-Z]|ref$)/.test(node.name.getText(source))) fail(node, 'remove interactive handlers')
    if (!inline && ts.isPropertyAssignment(node) && /^(?:on[A-Z]|ref$)/.test(node.name.getText(source))) fail(node, 'remove interactive handlers')
    if (ts.isCallExpression(node)) {
      const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ts.isElementAccessExpression(node.expression) && ts.isStringLiteral(node.expression.argumentExpression) ? node.expression.argumentExpression.text : node.expression.getText(source)
      if (FORBIDDEN.test(name) && !(inline && /^(?:requestAnimationFrame|setTimeout|setInterval|use[A-Z]\w*)$/.test(name))) fail(node, `remove ${name}`)
      if (name === 'require' || node.expression.kind === ts.SyntaxKind.ImportKeyword) fail(node, 'use static imports')
    }
    if (ts.isNewExpression(node) && /^(?:XMLHttpRequest|WebSocket|EventSource|Worker)$/.test(node.expression.getText(source))) fail(node, 'no network or workers')
    if (ts.isIdentifier(node) && /^(?:localStorage|sessionStorage|indexedDB)$/.test(node.text)) fail(node, 'no storage')
    ts.forEachChild(node, walk)
  }
  walk(source)
  return source
}

export function checkMockupTypes(files: string[], root: string, work: string): void {
  root = fs.realpathSync(root)
  files = files.map(file => contained(file, root))
  const mirror = path.join(work, 'source')
  fs.rmSync(mirror, { recursive: true, force: true })
  fs.mkdirSync(mirror, { recursive: true })
  for (const file of files) {
    const target = path.join(mirror, path.relative(root, file))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(file, target)
  }
  const shim = path.join(mirror, 'preview.d.ts')
  fs.writeFileSync(shim, `declare module '*.css' {}\ndeclare module 'next/link' { import type {ComponentType, AnchorHTMLAttributes} from 'react'; const Link: ComponentType<AnchorHTMLAttributes<HTMLAnchorElement> & {prefetch?: boolean}>; export default Link }\ndeclare module 'next/image' { import type {ComponentType, ImgHTMLAttributes} from 'react'; const Image: ComponentType<ImgHTMLAttributes<HTMLImageElement> & {fill?: boolean; priority?: boolean}>; export default Image }\ndeclare module 'next/navigation' { export function useRouter(): never; export function usePathname(): string; export function useSearchParams(): URLSearchParams; export function useParams(): Record<string,string>; export function redirect(url: string): never; export function notFound(): never; }\n`)
  const program = ts.createProgram([...files.filter(f => CODE.test(f)).map(f => path.join(mirror, path.relative(root, f))), shim], {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX, strict: true, skipLibCheck: true, noEmit: true, allowJs: true, checkJs: true,
    types: ['react', 'react-dom'], typeRoots: [path.join(work, 'node_modules/@types')],
  })
  const problems = ts.getPreEmitDiagnostics(program)
  if (problems.length) throw new Error(problems.map(d => {
    const at = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null
    const file = d.file ? path.join(root, path.relative(mirror, d.file.fileName)) : root
    return `${file}${at ? `:${at.line + 1}:${at.character + 1}` : ''}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`
  }).join('\n'))
}

type MockupFile = { type: string; bytes?: string; css?: string }

type PreviewRule = {
  cssRules?: ArrayLike<PreviewRule>
  name?: string
  selectorText?: string
  style?: ArrayLike<string>
  styleSheet?: PreviewSheet | null
}
type PreviewSheet = { cssRules: ArrayLike<PreviewRule>; disabled: boolean }

function previewStyles() {
  const { document } = globalThis as unknown as { document: {
    styleSheets: ArrayLike<PreviewSheet>
    querySelectorAll(selector: string): ArrayLike<{ classList: ArrayLike<string> }>
  } }
  const classes = new Set(Array.from(document.querySelectorAll('[class]')).flatMap(element => Array.from(element.classList)))
  const selectors: string[] = []
  const utilitySelectors: string[] = []
  let hasTailwindRules = false
  const tailwindProperty = /^(?:--tw-|--default-(?:mono-)?font-family$)/
  function visit(rules: ArrayLike<PreviewRule>, utilityLayer = false): void {
    for (const rule of Array.from(rules)) {
      if (tailwindProperty.test(rule.name ?? '') || Array.from(rule.style ?? []).some(name => tailwindProperty.test(name))) {
        hasTailwindRules = true
      }
      if (rule.selectorText && (rule.style?.length || rule.cssRules?.length)) {
        selectors.push(rule.selectorText)
        if (utilityLayer) utilitySelectors.push(rule.selectorText)
      }
      if (rule.cssRules) visit(rule.cssRules, utilityLayer || rule.name === 'utilities')
      if (rule.styleSheet && !rule.styleSheet.disabled) visit(rule.styleSheet.cssRules, utilityLayer)
    }
  }
  for (const sheet of Array.from(document.styleSheets)) {
    if (!sheet.disabled) visit(sheet.cssRules)
  }
  return { classes: [...classes], selectors, utilitySelectors, hasTailwindRules }
}

// Match class tokens, skipping attribute selectors and strings.
const CSS_ESCAPE = String.raw`\\(?:[\da-f]{1,6}(?:\r\n|[\t\n\f\r ])?|[^\r\n\f])`
const CSS_STRING = String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'`
const SELECTOR_CLASS = new RegExp(String.raw`\[(?:${CSS_STRING}|${CSS_ESCAPE}|[^\\\]"'])*\]|${CSS_STRING}|${CSS_ESCAPE}|\.((?:${CSS_ESCAPE}|[\w-]|[^\0-\x7f])+)`, 'gi')

function selectorClasses(selector: string): string[] {
  return Array.from(selector.matchAll(SELECTOR_CLASS), match => match[1]).filter((name): name is string => name !== undefined)
    .map(name => name.replace(/\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|([^\r\n\f]))/gi, (_, hex, char: string) => {
      if (!hex) return char
      const code = parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd'
    }))
}

async function pageFor(entry: string, inputs?: MockupInputs) {
  entry = fs.realpathSync(entry)
  const isHtml = isHtmlFile(entry)
  if (!isHtml && !/\.tsx$/i.test(entry)) throw new Error(`${entry}: expected an HTML or TSX entry`)
  const root = fs.realpathSync(path.dirname(entry))
  const observe = (file: string) => {
    if (inputs && !inputs.has(file)) inputs.set(file, mockupInput(file, root))
  }
  contained(entry, root)
  const cssParser = 'postcss'
  const postcss = await import(cssParser)
  const files = new Set<string>()
  const visit = (file: string): void => {
    if (files.has(file)) return
    if (files.size >= 60) throw new Error(`${file}: more than 60 dependencies`)
    files.add(file)
    observe(file)
    if (file.endsWith('.css')) {
      const css = fs.readFileSync(file, 'utf8')
      postcss.parse(css, { from: file })
      for (const match of css.matchAll(/@import\s+["']([^"']+)["']/g)) {
        if (match[1] === 'tailwindcss' || match[1]!.startsWith('tailwindcss/')) continue
        visit(local(match[1]!, file, root, observe))
      }
      return
    }
    if (!CODE.test(file)) return
    const source = checkStaticMockupCode(file, fs.readFileSync(file, 'utf8'))
    for (const node of source.statements) {
      const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined
      if (!spec || !ts.isStringLiteral(spec)) continue
      if (spec.text.startsWith('.')) {
        let target: string
        try { target = local(spec.text, file, root, observe) }
        catch (error) { throw new Error(`${file}:${source.getLineAndCharacterOfPosition(spec.pos).line + 1}: ${error instanceof Error ? error.message : String(error)}`) }
        visit(target)
      }
      else if (!MOCKUP_IMPORTS.has(spec.text)) throw new Error(`${file}:${source.getLineAndCharacterOfPosition(spec.pos).line + 1}: unsupported import ${spec.text}`)
    }
  }
  visit(entry)
  let html = await drawMockup(entry, observe)
  // Use the upload manifest: files named only inside scripts are deliberately unreachable.
  const filesToDraw: MockupFile[] = []
  const prefix = `__wildcrane_${randomUUID()}_`
  const loading = new Set<string>()
  const loaded = new Map<string, string>()
  const checkResources = (text: string, owner: string): void => {
    if (/<[a-z][^<>]*\son[a-z]+\s*=/i.test(text)) throw new Error(`${owner}: remove interactive handlers`)
    if (/<script\b[^>]*\bsrc\s*=/i.test(text)) throw new Error(`${owner}: use an inline script for offline motion`)
  }
  const checkCss = (css: string, file: string): void => {
    checkResources(css, file)
    postcss.parse(css, { from: file })
  }
  const inline = (text: string, owner: string): string => mapReferences(fileManifest(isHtmlFile(owner) || owner === entry ? 'html' : 'asset', owner), text, (src, found) => {
    if (/^(https?:|\/\/)/i.test(src)) throw new Error(`${owner}: remote resources cannot render offline`)
    if (!src || /^(?:[a-z][\w+.-]*:|\/|#)/i.test(src)) return src
    const [name, suffix] = splitFileReference(src)
    let file: string
    try {
      file = path.resolve(path.dirname(owner), decodeFilePath(name))
      observe(file)
      file = contained(file, root)
    }
    catch (error) { throw new Error(`${owner}:${found.line ?? 1}: ${src}: ${error instanceof Error ? error.message : String(error)}`) }
    const ext = path.extname(file).toLowerCase()
    if (loading.has(file)) throw new Error(`${owner}:${found.line ?? 1}: cyclic asset ${src}`)
    let token = loaded.get(file)
    if (!token) {
      loading.add(file)
      const bytes = fs.readFileSync(file)
      const type = TYPES[ext] ?? 'application/octet-stream'
      let asset: MockupFile
      if (ext === '.css') {
        const css = bytes.toString()
        checkCss(css, file)
        asset = { type, css: inline(css, file) }
      } else asset = { type, bytes: bytes.toString('base64') }
      token = prefix + filesToDraw.push(asset) + '_'
      loaded.set(file, token)
      loading.delete(file)
    }
    return token + (suffix.match(/#.*$/)?.[0] ?? '')
  }, true) as string
  checkResources(html, entry)
  for (const style of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) checkCss(style[1]!, entry)
  html = inline(html, entry)
  const parser = 'parse5'
  const { parse } = await import(parser)
  const errors: {code: string; startLine: number; startCol: number}[] = []
  const syntaxHtml = isHtml ? fs.readFileSync(entry, 'utf8') : html
  const emailDoctype = /^<!doctype html public ["']-\/\/W3C\/\/DTD XHTML 1\.0 Transitional\/\/EN["']/i.test(syntaxHtml.trimStart())
  parse(syntaxHtml, { onParseError: (error: typeof errors[number]) => {
    if (error.code !== 'missing-doctype' && !(emailDoctype && error.code === 'non-conforming-doctype')) errors.push(error)
  } })
  if (errors.length) throw new Error(errors.map(e => `${entry}:${e.startLine}:${e.startCol}: ${e.code}`).join('\n'))
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!hasExecutableHtml(match[0])) continue
    const line = html.slice(0, match.index).split('\n').length
    checkStaticMockupCode(`${entry}:${line}`, match[2]!, true)
    try { new vm.Script(match[2]!, { filename: entry, lineOffset: line - 1 }) }
    catch (error) { throw new Error(`${entry}:${line}: ${error instanceof Error ? error.message : String(error)}`) }
  }
  return { html, files: filesToDraw, prefix, code: isHtml ? [] : [...files], root }
}

export interface CaptureViewport {
  name: string
  width: number
  height: number
}

export interface CaptureTarget {
  entry: string
  outBase: string
}

export interface CaptureOptions {
  viewports: CaptureViewport[]
  fullPage?: boolean
  signal?: AbortSignal
}

export interface CapturedPng {
  path: string
  width: number
  height: number
  viewport: string
}

export interface BrokenImagesByViewport {
  viewport: string
  images: string[]
}

export interface CaptureEntryResult {
  entry: string
  ok: boolean
  pngs: CapturedPng[]
  brokenImages: BrokenImagesByViewport[]
  errors: string[]
  missingTailwindClasses: string[]
}

export interface CaptureSummary {
  ok: boolean
  results: CaptureEntryResult[]
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function pngDimensions(file: string, fallback: { width: number; height: number }): { width: number; height: number } {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const header = Buffer.alloc(24)
      if (fs.readSync(fd, header, 0, 24, 0) === 24 && header.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
      }
    } finally { fs.closeSync(fd) }
  } catch { /* Fall back to the viewport size if reading PNG metadata fails. */ }
  return fallback
}

type TailwindSystem = Awaited<ReturnType<typeof __unstable__loadDesignSystem>>

interface ViewportPage {
  goto(url: string): Promise<unknown>
  setViewportSize(size: { width: number; height: number }): Promise<void>
  evaluate<R, A = undefined>(pageFunction: string | ((arg: A) => R), arg?: A): Promise<R>
  setContent(html: string, options: { waitUntil: 'load'; timeout: number }): Promise<void>
  screenshot(options: { path?: string; fullPage?: boolean; timeout: number }): Promise<Buffer>
}

async function renderViewport(
  page: ViewportPage,
  html: string,
  files: MockupFile[],
  prefix: string,
  viewport: { width: number; height: number },
  getTailwind: () => Promise<TailwindSystem>,
  options: { screenshotPath?: string; fullPage?: boolean; stopOnBroken?: boolean },
): Promise<{ broken: string[]; missingUtilities: string[] }> {
  await page.goto('about:blank')
  await page.setViewportSize({ width: viewport.width, height: viewport.height })
  const urls = await page.evaluate<string[], { files: MockupFile[]; prefix: string }>(({ files, prefix }) => {
    const pattern = new RegExp(prefix + '(\\d+)_', 'g')
    const urls: string[] = []
    for (const file of files) {
      const data = file.css !== undefined ? file.css.replace(pattern, (_, id) => urls[Number(id) - 1]!)
        : Uint8Array.from(atob(file.bytes!), char => char.charCodeAt(0))
      urls.push(URL.createObjectURL(new Blob([data], { type: file.type })))
    }
    return urls
  }, { files, prefix })
  const doc = html.replace(new RegExp(prefix + '(\\d+)_', 'g'), (_, id) => urls[Number(id) - 1]!)
  await page.setContent(doc, { waitUntil: 'load', timeout: 10000 })
  await page.evaluate('document.fonts.ready')
  if (options.screenshotPath) {
    fs.mkdirSync(path.dirname(options.screenshotPath), { recursive: true })
    await page.screenshot({ path: options.screenshotPath, fullPage: Boolean(options.fullPage), timeout: 10000 })
  } else {
    await page.screenshot({ timeout: 10000 })
  }
  const broken = await page.evaluate<string[]>('Array.from(document.images).filter(image => !image.complete || !image.naturalWidth).map(image => image.alt || image.src.slice(0, 80))')
  if (options.stopOnBroken && broken.length) throw new Error(`images failed to render: ${broken.join(', ')}`)
  const missingUtilities: string[] = []
  const styles = await page.evaluate<ReturnType<typeof previewStyles>>(previewStyles)
  const styled = new Set(styles.selectors.flatMap(selectorClasses))
  const unstyled = styles.classes.filter(name => !styled.has(name))
  if (unstyled.length) {
    const utilities = new Set(styles.utilitySelectors.flatMap(selectorClasses))
    for (const name of styled) {
      if (/[:\[]/.test(name)) utilities.add(name)
    }
    if (styles.hasTailwindRules || utilities.size) {
      const tailwind = await getTailwind()
      if (styles.hasTailwindRules || tailwind.candidatesToCss([...utilities]).some(Boolean)) {
        tailwind.candidatesToCss(unstyled).forEach((css, index) => {
          if (css) missingUtilities.push(unstyled[index]!)
        })
      }
    }
  }
  return { broken, missingUtilities }
}

export async function checkMockups(entries: string[], work: string, signal?: AbortSignal, studio?: { tool: string }): Promise<boolean> {
  const playwright = 'playwright'
  const { chromium } = await import(playwright)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  let tailwind: TailwindSystem | undefined
  const getTailwind = async () => (tailwind ??= await __unstable__loadDesignSystem(TAILWIND, { base: work }))
  let passed = true
  const stop = () => { void browser?.close() }
  signal?.addEventListener('abort', stop, {once: true})
  try {
    for (const name of entries) {
      if (signal?.aborted) return false
      const entry = path.resolve(name)
      let page
      try {
        const inputs = studio && new Map<string, string | null>()
        const { html, files, prefix, code, root } = await pageFor(entry, inputs)
        const result = studio && inputs && mockupResult(entry, inputs, studio.tool)
        if (result && readMockupResult(result)) {
          recordMockupResult(entry, result)
          console.log(`PASS ${entry} (cached)`)
          continue
        }
        if (code.length) checkMockupTypes(code, root, work)
        browser ??= await chromium.launch({ headless: true })
        page = await browser.newPage()
        const errors: string[] = []
        const missingUtilities = new Set<string>()
        page.on('pageerror', (error: Error) => errors.push(error.stack || error.message || String(error)))
        page.on('console', (message: {type(): string; text(): string}) => { if (message.type() === 'error') errors.push(message.text()) })
        await page.route('**/*', (route: {abort(): Promise<void>}) => route.abort())
        const canvas = previewCanvasSize(html)
        for (const viewport of canvas ? [canvas] : [SCREENS.desktop, SCREENS.mobile]) {
          const { missingUtilities: missing } = await renderViewport(page, html, files, prefix, viewport, getTailwind, { stopOnBroken: true })
          for (const cls of missing) missingUtilities.add(cls)
        }
        if (missingUtilities.size) errors.push(`Missing Tailwind utility classes: ${[...missingUtilities].join(', ')}`)
        if (errors.length) {
          passed = false
          console.error(`FAIL ${entry}\n${[...new Set(errors)].join('\n')}`)
        } else {
          if (result) recordMockupResult(entry, result, true)
          console.log(`PASS ${entry}`)
        }
      } catch (error) {
        passed = false
        console.error(`FAIL ${entry}\n${renderError(error)}`)
      } finally { await page?.close() }
    }
  } finally { signal?.removeEventListener('abort', stop); await browser?.close() }
  return passed
}

export async function captureMockups(targets: CaptureTarget[], work: string, options: CaptureOptions): Promise<CaptureSummary> {
  const playwright = 'playwright'
  const { chromium } = await import(playwright)
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  let tailwind: TailwindSystem | undefined
  const getTailwind = async () => (tailwind ??= await __unstable__loadDesignSystem(TAILWIND, { base: work }))
  const results: CaptureEntryResult[] = []
  const stop = () => { void browser?.close() }
  options.signal?.addEventListener('abort', stop, { once: true })
  try {
    for (const target of targets) {
      if (options.signal?.aborted) break
      const entry = path.resolve(target.entry)
      const pngs: CapturedPng[] = []
      const brokenImages: BrokenImagesByViewport[] = []
      const errors: string[] = []
      const missingUtilities = new Set<string>()
      let page
      try {
        const { html, files, prefix, code, root } = await pageFor(entry)
        if (code.length) checkMockupTypes(code, root, work)
        browser ??= await chromium.launch({ headless: true })
        page = await browser.newPage()
        page.on('pageerror', (error: Error) => errors.push(error.stack || error.message || String(error)))
        page.on('console', (message: { type(): string; text(): string }) => { if (message.type() === 'error') errors.push(message.text()) })
        await page.route('**/*', (route: { abort(): Promise<void> }) => route.abort())
        const canvas = previewCanvasSize(html)
        const viewports: CaptureViewport[] = canvas ? [{ name: 'canvas', ...canvas }] : options.viewports
        const multi = viewports.length > 1
        for (const viewport of viewports) {
          if (options.signal?.aborted) break
          const pngPath = multi ? `${target.outBase}.${viewport.name}.png` : `${target.outBase}.png`
          const { broken, missingUtilities: missing } = await renderViewport(page, html, files, prefix, viewport, getTailwind, {
            screenshotPath: pngPath,
            fullPage: options.fullPage,
          })
          const size = pngDimensions(pngPath, viewport)
          pngs.push({ path: pngPath, width: size.width, height: size.height, viewport: viewport.name })
          if (broken.length) brokenImages.push({ viewport: viewport.name, images: broken })
          for (const cls of missing) missingUtilities.add(cls)
        }
      } catch (error) {
        errors.push(renderError(error))
      } finally { await page?.close() }
      const uniqueErrors = [...new Set(errors)]
      const missingTailwindClasses = [...missingUtilities]
      const ok = !options.signal?.aborted && uniqueErrors.length === 0 && brokenImages.length === 0 && missingTailwindClasses.length === 0 && pngs.length > 0
      results.push({ entry, ok, pngs, brokenImages, errors: uniqueErrors, missingTailwindClasses })
    }
  } finally {
    options.signal?.removeEventListener('abort', stop)
    await browser?.close()
  }
  return {
    ok: !options.signal?.aborted && results.length === targets.length && results.length > 0 && results.every(r => r.ok),
    results,
  }
}
