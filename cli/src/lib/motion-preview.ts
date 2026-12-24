import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import gsap from 'gsap/dist/gsap.min.js' with { type: 'text' }

import { MOTION_ASPECT, MOTION_SIZES } from '../../../preview-components/src/internal/frame-variants'
import { encodeFileReferencePath, splitFileReference } from '../../../preview-components/src/internal/file-references'
import { prependToHead } from '../../../preview-components/src/internal/hyperframe-document'
import { decodeFilePath, isProjectRef, projectAssetPath } from '../../../preview-components/src/internal/task-assets'
import { cssDestinations, htmlDestinations, htmlTags, htmlValue } from '../../../preview-components/src/internal/web-references'
import { htmlPreviewBridge } from '../../../shared/html-preview-bridge.js'
import { bundleFiles } from './cloud/asset-bundle'
import { isHtmlFile } from './dress-page'
import { realPathOf } from './machine/project'
import { mountMotion } from './motion-playback'
import { TEXT_BUFFER_LIMIT } from './shared/file-limits'

const MOUNT = 'data-composition-src'
const COLOR_GRADING = 'data-color-grading'
const GSAP_FILE = /(?:^|\/)gsap(?:-\d+(?:\.\d+)*)?(?:\.min)?\.js$/i
const INLINABLE_EXT = /\.(?:html?|css|[cm]?js|woff2?|ttf|otf|png|jpe?g|gif|webp|avif|svg|cube|json|txt|xml)$/i
const RUNTIME_TEXT_EXT = /\.(?:html?|css|[cm]?js|json|svg)$/i
const isRemote = (src: string) => /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(src)
const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length
const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const inlineScript = (value: string) => `<script>${value.replace(/<\/script/gi, tag => '<\\/' + tag.slice(2))}</script>`

function colorGradingLut(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as { lut?: unknown }
    if (typeof parsed?.lut === 'string') return parsed.lut
    if (parsed?.lut && typeof parsed.lut === 'object' && typeof (parsed.lut as { src?: unknown }).src === 'string') {
      return (parsed.lut as { src: string }).src
    }
  } catch { /* Invalid JSON is ignored by the compiler too. */ }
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

function mentionsFile(text: string, file: string) {
  const base = path.basename(file)
  if (text.includes(base)) return true
  const encoded = encodeURIComponent(base)
  return encoded !== base && text.includes(encoded)
}

export class MotionPreviewError extends Error {
  constructor(readonly file: string, readonly line: number, message: string) {
    super(message)
  }
}

export async function compileMotionPreview(
  entry: string,
  options: {
    assetRoot?: string
    bundleRoot?: string
    projectRoot?: string
    rewriteProjectRef?: (relPath: string, suffix: string) => string
    observe?: (file: string) => void
    allowFile?: (file: string) => boolean
    allowProjectFile?: (file: string) => boolean
    stageOnlyVisited?: boolean
  } = {},
) {
  const { assetRoot, bundleRoot, projectRoot, rewriteProjectRef, observe, allowFile, allowProjectFile, stageOnlyVisited } = options
  const [
    { bundleToSingleHtml, checkSubCompositionUsability, parseHTMLContent, parsesAsScript, RUNTIME_BOOTSTRAP_ATTR },
    { lintHyperframeHtml },
    { getHyperframeRuntimeScript },
  ] = await Promise.all([
    import('@hyperframes/core/compiler'),
    import('@hyperframes/core/lint'),
    import('@hyperframes/core/runtime-script'),
  ])
  const root = bundleRoot ? realPathOf(bundleRoot) : path.dirname(entry)
  const realProjectRoot = projectRoot ? realPathOf(projectRoot) : null
  const sources = new Map<string, string>()
  const files = new Set<string>()
  const projectDeps = new Set<string>()
  const active = new Set<string>()
  let nested = false

  const relative = (file: string) => path.relative(root, file).split(path.sep).join('/')
  const safeFile = (file: string) => {
    const name = relative(file)
    if (!name || path.isAbsolute(name) || name.split('/').some(part => part.startsWith('.'))) {
      throw Error('outside the motion project or inside a hidden path')
    }
    if (realPathOf(file) !== file) throw Error('symbolic links are not allowed')
    if (allowFile && !allowFile(file)) throw Error('file is not allowed in this scope')
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) return false
    return true
  }

  const resolveProjectRef = (src: string, file: string, offset: number, text: string): string => {
    const report = (message: string) => new MotionPreviewError(file, lineOf(text, offset), `${src}: ${message}`)
    const [base, suffix] = splitFileReference(src)
    const rel = projectAssetPath(base)
    if (!rel) throw report('invalid or restricted project path')
    if (!realProjectRoot) throw report('project root is unavailable')
    const target = path.resolve(realProjectRoot, rel)
    if (!target.startsWith(realProjectRoot + path.sep)) throw report('outside the project directory')
    if (realPathOf(target) !== target) throw report('symbolic links are not allowed')
    if (allowProjectFile && !allowProjectFile(target)) throw report('file is not allowed in this scope')
    const stat = fs.statSync(target, { throwIfNoEntry: false })
    if (!stat?.isFile()) throw report('file not found')
    observe?.(target)
    projectDeps.add(target)
    return rewriteProjectRef
      ? rewriteProjectRef(rel, suffix)
      : `/__wc_project__/${encodeFileReferencePath(rel.split('/'))}${suffix}`
  }

  const visit = (file: string) => {
    if (files.has(file)) return
    if (!safeFile(file)) throw Error(`file not found: ${file}`)
    observe?.(file)
    files.add(file)
    const html = isHtmlFile(file)
    if (!html && !/\.css$/i.test(file)) return
    if (fs.statSync(file).size > TEXT_BUFFER_LIMIT) throw Error('text file exceeds the 32 MiB limit')
    active.add(file)
    const text = fs.readFileSync(file, 'utf8')
    const edits: { start: number; end: number; value: string }[] = []
    const dependency = (src: string, offset: number, mount = false) => {
      if (isProjectRef(src)) {
        if (mount) throw new MotionPreviewError(file, lineOf(text, offset), `${src}: sub-compositions must stay inside the motion folder`)
        resolveProjectRef(src, file, offset, text)
        return undefined
      }
      if (!mount && (!src || isRemote(src) && !/^(?:file|asset):/i.test(src))) return
      const report = (message: string) => new MotionPreviewError(file, lineOf(text, offset), `${src || MOUNT}: ${message}`)
      const name = decodeFilePath(splitFileReference(src)[0])
      if (!name || /[\\:\u0000-\u001f]/.test(name) || path.isAbsolute(name)) throw report('expected a local relative path')
      let target = path.resolve(path.dirname(file), name)
      try {
        // HyperFrames also accepts project-relative assets in sub-compositions.
        let exists = safeFile(target)
        if (!exists && file !== entry && !/^\.\.(?:\/|$)/.test(name)) {
          target = path.resolve(root, name)
          exists = safeFile(target)
        }
        if (!exists) throw Error('file not found')
        if (active.has(target)) throw Error('circular asset dependency')
        if (mount && !isHtmlFile(target)) throw Error('expected an HTML sub-composition')
      } catch (error) {
        throw report(error instanceof Error ? error.message : String(error))
      }
      visit(target)
      if (mount) {
        const result = checkSubCompositionUsability(sources.get(target), parseHTMLContent)
        if (!result.ok) throw report(result.detail ?? 'invalid HTML sub-composition')
      }
      return target
    }
    for (const ref of html ? htmlDestinations(text) : cssDestinations(text)) {
      if (isProjectRef(ref.src)) {
        const rewritten = resolveProjectRef(ref.src, file, ref.start, text)
        edits.push({ start: ref.start, end: ref.end, value: html && !ref.rawText ? escapeAttribute(rewritten) : rewritten })
      } else {
        dependency(ref.src, ref.start)
      }
    }
    if (html) for (const tag of htmlTags(text)) {
      const grading = tag.attributes.get(COLOR_GRADING)
      if (grading) {
        const rawGrading = htmlValue(grading.src)
        const lut = colorGradingLut(rawGrading)
        if (lut) {
          if (isProjectRef(lut)) {
            const rewritten = resolveProjectRef(lut, file, tag.offset + grading.start, text)
            try {
              const parsed = JSON.parse(rawGrading) as { lut?: unknown }
              if (typeof parsed.lut === 'string') parsed.lut = rewritten
              else if (parsed.lut && typeof parsed.lut === 'object') (parsed.lut as { src?: unknown }).src = rewritten
              const start = tag.offset + grading.start
              const end = tag.offset + grading.end
              const value = escapeAttribute(JSON.stringify(parsed))
              edits.push({ start, end, value: /["']/.test(text[start - 1] ?? '') ? value : `"${value}"` })
            } catch { /* ignore */ }
          } else {
            dependency(lut, tag.offset + grading.start)
          }
        }
      }
      // Mounts resolve from the entry during assembly. The compiler rebases src and href relative to the entry dir.
      const nestedEntry = path.dirname(entry) !== root
      const isExternalCode = tag.name === 'script' || (tag.name === 'link' && /\bstylesheet\b/i.test(tag.attributes.get('rel')?.src ?? ''))
      const rebaseAttrs = file === entry ? [MOUNT] : [MOUNT, 'poster', 'xlink:href', ...(nestedEntry && !isExternalCode ? ['src', 'href'] : [])]
      for (const key of rebaseAttrs) {
        const attribute = tag.attributes.get(key)
        if (!attribute) continue
        const src = htmlValue(attribute.src).trim()
        if (key !== MOUNT && isProjectRef(src)) continue
        const start = tag.offset + attribute.start
        const end = tag.offset + attribute.end
        const mount = key === MOUNT
        nested ||= mount
        const target = dependency(src, start, mount)
        if (!target) continue
        const name = mount ? path.relative(path.dirname(entry), target).split(path.sep).join('/') : relative(target)
        const value = escapeAttribute(mount ? name : encodeFileReferencePath(name.split('/')) + splitFileReference(src)[1])
        edits.push({ start, end, value: /["']/.test(text[start - 1] ?? '') ? value : `"${value}"` })
      }
      if (file !== entry && tag.name === 'style') {
        for (const ref of cssDestinations(text.slice(tag.contentStart, tag.contentEnd))) {
          if (isProjectRef(ref.src)) continue
          const start = tag.contentStart + ref.start - 1
          const end = tag.contentStart + ref.end + 1
          // Quoted imports need url() for the compiler's CSS path rewriter.
          if (ref.importToken && /["']/.test(text[start])) edits.push({ start, end, value: `url(${text.slice(start, end)})` })
        }
      }
      if (tag.name !== 'script') continue
      const src = tag.attributes.get('src')?.src.trim() ?? ''
      if (/^(?:https?:)?\/\//i.test(src) && GSAP_FILE.test(splitFileReference(src)[0])) {
        edits.push({ start: tag.start, end: tag.end, value: '' })
      } else if (!src && /^(?:(?:text|application)\/(?:java|ecma)script)?$/i.test(tag.attributes.get('type')?.src.trim() ?? '')
        && !parsesAsScript(text.slice(tag.contentStart, tag.contentEnd))) {
        throw new MotionPreviewError(file, lineOf(text, tag.contentStart), 'Invalid HyperFrames script syntax.')
      }
    }
    let source = text
    for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
      source = source.slice(0, start) + value + source.slice(end)
    }
    sources.set(file, source)
    active.delete(file)
  }

  visit(entry)
  const inSubfolder = !!assetRoot && realPathOf(root).startsWith(realPathOf(assetRoot) + path.sep)
  const rawScope = !stageOnlyVisited && (bundleRoot || nested || inSubfolder) ? [...bundleFiles(root, true).values()] : [...files]
  const stagedScope = allowFile ? rawScope.filter(allowFile) : rawScope
  const stagedSet = new Set(stagedScope)
  const entryRel = relative(entry)
  const guard = await lintHyperframeHtml(
    prependToHead(sources.get(entry)!, inlineScript(gsap)),
    entryRel.includes('/') ? { compSrcPath: entryRel } : undefined,
  )
  const guardErrors = guard.findings.filter(finding => finding.severity === 'error').map(finding => finding.message)
  if (guardErrors.length) throw new MotionPreviewError(entry, 1, guardErrors.join('; '))

  // Stage the same project scope used for validation and sync.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-motion-'))
  try {
    const realStaging = realPathOf(staging)
    const stagingToSource = new Map<string, string>()
    for (const file of stagedScope) {
      observe?.(file)
      const source = sources.get(file)
      if (source === undefined && !INLINABLE_EXT.test(file) && (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > TEXT_BUFFER_LIMIT) {
        continue
      }
      const rel = relative(file)
      const target = path.join(staging, rel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (source === undefined) fs.copyFileSync(file, target, fs.constants.COPYFILE_FICLONE)
      else fs.writeFileSync(target, source)
      stagingToSource.set(target, file)
      stagingToSource.set(path.join(realStaging, rel), file)
    }
    const readByBundler = new Set<string>()
    const output = await bundleToSingleHtml(staging, {
      entryFile: relative(entry),
      inlineAssets: true,
      runtime: 'placeholder',
      staticGuard: false,
      onRead: (filePath) => {
        const original = stagingToSource.get(filePath) ?? stagingToSource.get(realPathOf(filePath))
        if (original) readByBundler.add(original)
      },
    })
    let runtime: { start: number; end: number } | undefined
    let hasGsap = false
    const stillReferenced = new Set<string>()
    const resolveStaged = (raw: string) => {
      if (!raw || isRemote(raw)) return null
      const name = decodeFilePath(splitFileReference(raw)[0])
      if (!name || path.isAbsolute(name)) return null
      const resolved = path.resolve(root, name)
      return stagedSet.has(resolved) ? resolved : null
    }
    const markRef = (raw: string) => {
      const resolved = resolveStaged(raw)
      if (resolved) stillReferenced.add(resolved)
    }
    for (const ref of htmlDestinations(output)) markRef(ref.src)
    for (const tag of htmlTags(output)) {
      if (tag.attributes.has(MOUNT)) throw new Error('The HyperFrames compiler left a sub-composition unmounted.')
      const grading = tag.attributes.get(COLOR_GRADING)
      if (grading) {
        const lut = colorGradingLut(htmlValue(grading.src))
        if (lut) markRef(lut)
      }
      if (tag.name === 'object') {
        const data = tag.attributes.get('data')?.src.trim()
        if (data) markRef(htmlValue(data))
      }
      if (tag.name !== 'script') continue
      if (tag.attributes.has(RUNTIME_BOOTSTRAP_ATTR)) runtime = tag
      const type = tag.attributes.get('type')?.src.trim().toLowerCase() ?? ''
      if (type === 'importmap') {
        for (const target of importMapTargets(output.slice(tag.contentStart, tag.contentEnd))) markRef(target)
      }
      const src = tag.attributes.get('data-hf-inlined-src')?.src
      const header = /^\s*\/\*([\s\S]*?)\*\//.exec(output.slice(tag.contentStart, tag.contentEnd))?.[1]
      hasGsap ||= !!src && GSAP_FILE.test(splitFileReference(src)[0]) || !!header && /\b(?:GSAP\s+\d+|GreenSock)\b/.test(header)
    }
    if (!runtime) throw new Error('The HyperFrames compiler did not produce a runtime.')

    // Omit files that were inlined into the compiled HTML and have no remaining runtime references.
    const inlinedOnly = new Set(stagedScope.filter(file =>
      file !== entry && readByBundler.has(file) && INLINABLE_EXT.test(file) && !stillReferenced.has(file)))
    if (inlinedOnly.size) {
      const authorTexts: { text: string; owner?: string }[] = []
      for (const [file, html] of sources) {
        if (!isHtmlFile(file)) continue
        for (const tag of htmlTags(html)) {
          if (tag.name !== 'script' || tag.attributes.has('src')) continue
          const content = html.slice(tag.contentStart, tag.contentEnd)
          if (content.trim()) authorTexts.push({ text: content })
        }
      }
      for (const file of inlinedOnly) {
        if (/\.[cm]?js$/i.test(file)) {
          authorTexts.push({ text: fs.readFileSync(file, 'utf8'), owner: file })
        }
      }
      const scannedExternal = new Set<string>()
      const scanText = (text: string, owner?: string) => {
        let changed = false
        for (const candidate of [...inlinedOnly]) {
          if (candidate === owner) continue
          if (mentionsFile(text, candidate)) {
            inlinedOnly.delete(candidate)
            changed = true
          }
        }
        return changed
      }
      for (const item of authorTexts) scanText(item.text, item.owner)
      for (let changed = true; changed;) {
        changed = false
        for (const file of stagedScope) {
          if (file === entry || inlinedOnly.has(file) || scannedExternal.has(file) || !RUNTIME_TEXT_EXT.test(file)) continue
          scannedExternal.add(file)
          const text = sources.get(file) ?? fs.readFileSync(file, 'utf8')
          if (scanText(text, file)) changed = true
        }
      }
    }

    const scope = stagedScope.filter(file => !inlinedOnly.has(file))
    const dependencies = scope.filter(file => file !== entry)
    const html = output.slice(0, runtime.start) + inlineScript(getHyperframeRuntimeScript()) + output.slice(runtime.end)
    const bridge = htmlPreviewBridge.replace('<script>', '<script data-motion-preview>')
    const playback = inlineScript(`(${mountMotion.toString()})(${JSON.stringify(MOTION_ASPECT)},${JSON.stringify(MOTION_SIZES)});`)
    const preview = prependToHead(html, bridge + (hasGsap ? '' : inlineScript(gsap)) + playback)
    if (Buffer.byteLength(preview) > TEXT_BUFFER_LIMIT) throw new Error('A compiled motion preview exceeds 32 MiB.')
    return { html: preview, dependencies, scope, projectDependencies: [...projectDeps] }
  } catch (error) {
    if (error instanceof Error) error.message = error.message.replaceAll(staging + path.sep, root + path.sep)
    throw error
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

export const motionPreviewError = (error: unknown, entry: string) => error instanceof MotionPreviewError
  ? error : new MotionPreviewError(entry, 1, error instanceof Error ? error.message : String(error))
