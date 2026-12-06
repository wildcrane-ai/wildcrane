import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import gsap from 'gsap/dist/gsap.min.js' with { type: 'text' }

import { MOTION_ASPECT } from '../../../preview-components/src/internal/frame-variants'
import { encodeFileReferencePath, splitFileReference } from '../../../preview-components/src/internal/file-references'
import { prependToHead } from '../../../preview-components/src/internal/hyperframe-document'
import { decodeFilePath } from '../../../preview-components/src/internal/task-assets'
import { cssDestinations, htmlDestinations, htmlTags, htmlValue } from '../../../preview-components/src/internal/web-references'
import { htmlPreviewBridge } from '../../../shared/html-preview-bridge.js'
import { bundleFiles, BUNDLE_FILE_LIMIT } from './cloud/asset-bundle'
import { isHtmlFile } from './dress-page'
import { realPathOf } from './machine/project'
import { mountMotion } from './motion-playback'
import { ASSET_FILE_LIMIT } from './shared/file-limits'

const MOUNT = 'data-composition-src'
const GSAP_FILE = /(?:^|\/)gsap(?:-\d+(?:\.\d+)*)?(?:\.min)?\.js$/i
const isRemote = (src: string) => /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(src)
const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length
const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const inlineScript = (value: string) => `<script>${value.replace(/<\/script/gi, tag => '<\\/' + tag.slice(2))}</script>`

export class MotionPreviewError extends Error {
  constructor(readonly file: string, readonly line: number, message: string) {
    super(message)
  }
}

export async function compileMotionPreview(entry: string, observe?: (file: string) => void) {
  const [
    { bundleToSingleHtml, checkSubCompositionUsability, parseHTMLContent, parsesAsScript, RUNTIME_BOOTSTRAP_ATTR, validateHyperframeHtmlContract },
    { getHyperframeRuntimeScript },
  ] = await Promise.all([import('@hyperframes/core/compiler'), import('@hyperframes/core/runtime-script')])
  const root = path.dirname(entry)
  const sources = new Map<string, string>()
  const files = new Set<string>()
  const active = new Set<string>()
  let nested = false

  const relative = (file: string) => path.relative(root, file).split(path.sep).join('/')
  const safeFile = (file: string) => {
    const name = relative(file)
    if (!name || path.isAbsolute(name) || name.split('/').some(part => part.startsWith('.'))) {
      throw Error('outside the motion project or inside a hidden path')
    }
    if (realPathOf(file) !== file) throw Error('symbolic links are not allowed')
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) return false
    if (stat.size > ASSET_FILE_LIMIT) throw Error('this asset is over 100 MiB')
    return true
  }

  const visit = (file: string) => {
    if (files.has(file)) return
    if (!safeFile(file)) throw Error(`file not found: ${file}`)
    observe?.(file)
    files.add(file)
    if (files.size > BUNDLE_FILE_LIMIT) throw Error(`A motion preview holds at most ${BUNDLE_FILE_LIMIT} files.`)
    const html = isHtmlFile(file)
    if (!html && !/\.css$/i.test(file)) return
    active.add(file)
    const text = fs.readFileSync(file, 'utf8')
    const edits: { start: number; end: number; value: string }[] = []
    const dependency = (src: string, offset: number, mount = false) => {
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
    for (const ref of html ? htmlDestinations(text) : cssDestinations(text)) dependency(ref.src, ref.start)
    if (html) for (const tag of htmlTags(text)) {
      // Mounts resolve from the entry during assembly. The compiler rebases src and href on its own.
      for (const key of [MOUNT, ...(file === entry ? [] : ['poster', 'xlink:href'])]) {
        const attribute = tag.attributes.get(key)
        if (!attribute) continue
        const src = htmlValue(attribute.src).trim()
        const start = tag.offset + attribute.start
        const end = tag.offset + attribute.end
        const mount = key === MOUNT
        nested ||= mount
        const target = dependency(src, start, mount)
        if (!target) continue
        const name = relative(target)
        const value = escapeAttribute(mount ? name : encodeFileReferencePath(name.split('/')) + splitFileReference(src)[1])
        edits.push({ start, end, value: /["']/.test(text[start - 1] ?? '') ? value : `"${value}"` })
      }
      if (file !== entry && tag.name === 'style') {
        for (const ref of cssDestinations(text.slice(tag.contentStart, tag.contentEnd))) {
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
  const dependencies = [...files].filter(file => file !== entry)
  const scope = nested ? [...bundleFiles(root, true).values()] : [...files]
  const guard = await validateHyperframeHtmlContract(prependToHead(sources.get(entry)!, inlineScript(gsap)))
  if (!guard.isValid) throw new MotionPreviewError(entry, 1, guard.missingKeys.join('; '))

  // Stage the same project scope used for validation and sync.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-motion-'))
  try {
    for (const file of scope) {
      observe?.(file)
      const target = path.join(staging, relative(file))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const source = sources.get(file)
      if (source === undefined) fs.copyFileSync(file, target, fs.constants.COPYFILE_FICLONE)
      else fs.writeFileSync(target, source)
    }
    const output = await bundleToSingleHtml(staging, {
      entryFile: path.basename(entry), inlineAssets: false, runtime: 'placeholder', staticGuard: false,
    })
    let runtime: { start: number; end: number } | undefined
    let hasGsap = false
    for (const tag of htmlTags(output)) {
      if (tag.attributes.has(MOUNT)) throw new Error('The HyperFrames compiler left a sub-composition unmounted.')
      if (tag.name !== 'script') continue
      if (tag.attributes.has(RUNTIME_BOOTSTRAP_ATTR)) runtime = tag
      const src = tag.attributes.get('data-hf-inlined-src')?.src
      const header = /^\s*\/\*([\s\S]*?)\*\//.exec(output.slice(tag.contentStart, tag.contentEnd))?.[1]
      hasGsap ||= !!src && GSAP_FILE.test(splitFileReference(src)[0]) || !!header && /\b(?:GSAP\s+\d+|GreenSock)\b/.test(header)
    }
    if (!runtime) throw new Error('The HyperFrames compiler did not produce a runtime.')
    const html = output.slice(0, runtime.start) + inlineScript(getHyperframeRuntimeScript()) + output.slice(runtime.end)
    const bridge = htmlPreviewBridge.replace('<script>', '<script data-motion-preview>')
    const playback = inlineScript(`(${mountMotion.toString()})(${JSON.stringify(MOTION_ASPECT)});`)
    const preview = prependToHead(html, bridge + (hasGsap ? '' : inlineScript(gsap)) + playback)
    if (Buffer.byteLength(preview) > ASSET_FILE_LIMIT) throw new Error('A preview variant is over 100 MiB.')
    return { html: preview, dependencies, scope }
  } catch (error) {
    if (error instanceof Error) error.message = error.message.replaceAll(staging + path.sep, root + path.sep)
    throw error
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

export const motionPreviewError = (error: unknown, entry: string) => error instanceof MotionPreviewError
  ? error : new MotionPreviewError(entry, 1, error instanceof Error ? error.message : String(error))
