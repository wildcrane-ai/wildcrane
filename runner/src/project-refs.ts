import { encodeFileReferencePath } from '../../preview-components/src/internal/file-references'
import { isProjectRef } from '../../preview-components/src/internal/task-assets'
import { cssDestinations, htmlDestinations, htmlTags, htmlValue } from '../../preview-components/src/internal/web-references'

export type ProjectRefRewriter = (rawSrc: string) => string | null
export type LocalVersionResolver = (rawSrc: string) => string | null

export function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export function shareProjectAssetUrl(relPath: string, suffix = ''): string {
  return `/project/${encodeFileReferencePath(relPath.split('/'))}${suffix}`
}

export function appendRevQuery(url: string, rev: number | null | undefined): string {
  if (rev === undefined || rev === null) return url
  const hashIdx = url.indexOf('#')
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : ''
  const queryIdx = beforeHash.indexOf('?')
  if (queryIdx >= 0) {
    const query = beforeHash.slice(queryIdx + 1)
    if (/(?:^|&)rev=\d+(?:&|$)/.test(query)) return url
    return `${beforeHash}${query ? '&' : ''}rev=${rev}${hash}`
  }
  return `${beforeHash}?rev=${rev}${hash}`
}

export function appendVersionQuery(url: string, sha256: string | null | undefined): string {
  if (!sha256) return url
  const hashIdx = url.indexOf('#')
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : ''
  const queryIdx = beforeHash.indexOf('?')
  if (queryIdx >= 0) {
    const query = beforeHash.slice(queryIdx + 1)
    if (/(?:^|&)v=[^&]+(?:&|$)/.test(query)) return url
    return `${beforeHash}${query ? '&' : ''}v=${sha256}${hash}`
  }
  return `${beforeHash}?v=${sha256}${hash}`
}

function isRelativeLocalUrl(src: string): boolean {
  const trimmed = src.trim()
  if (!trimmed || isProjectRef(trimmed)) return false
  return !/^(?:[a-z][\w+.-]*:|\/|#)/i.test(trimmed)
}

export function rewriteHtmlAssetRefs(
  html: string,
  rewriteProject: ProjectRefRewriter,
  rev?: number | null,
  resolveLocalVersion?: LocalVersionResolver,
): string {
  const hasProject = html.includes('project:')
  const hasRev = rev !== undefined && rev !== null
  if (!hasProject && !hasRev && !resolveLocalVersion) return html
  const rewriteLocal = (src: string): string => {
    let next = hasRev ? appendRevQuery(src, rev) : src
    if (resolveLocalVersion) next = appendVersionQuery(next, resolveLocalVersion(src))
    return next
  }
  const edits: Array<{ start: number; end: number; value: string }> = []
  for (const ref of htmlDestinations(html)) {
    let replaced: string | null = null
    if (isProjectRef(ref.src)) {
      replaced = rewriteProject(ref.src)
    } else if (isRelativeLocalUrl(ref.src)) {
      replaced = rewriteLocal(ref.src)
    }
    if (replaced === null || replaced === ref.src) continue
    edits.push({ start: ref.start, end: ref.end, value: ref.rawText ? replaced : escapeHtmlAttr(replaced) })
  }
  for (const tag of htmlTags(html)) {
    const grading = tag.attributes.get('data-color-grading')
    if (!grading) continue
    const raw = htmlValue(grading.src).trim()
    if (!raw.startsWith('{')) continue
    let parsed: { lut?: unknown }
    try {
      parsed = JSON.parse(raw) as { lut?: unknown }
    } catch {
      continue
    }
    let changed = false
    const rewriteLut = (value: string): string | null => {
      if (isProjectRef(value)) return rewriteProject(value)
      if (isRelativeLocalUrl(value)) return rewriteLocal(value)
      return null
    }
    if (typeof parsed.lut === 'string') {
      const replaced = rewriteLut(parsed.lut)
      if (replaced !== null && replaced !== parsed.lut) {
        parsed.lut = replaced
        changed = true
      }
    } else if (parsed.lut && typeof parsed.lut === 'object' && typeof (parsed.lut as { src?: unknown }).src === 'string') {
      const lutSrc = (parsed.lut as { src: string }).src
      const replaced = rewriteLut(lutSrc)
      if (replaced !== null && replaced !== lutSrc) {
        (parsed.lut as { src: string }).src = replaced
        changed = true
      }
    }
    if (changed) {
      const start = tag.offset + grading.start
      const end = tag.offset + grading.end
      const value = escapeHtmlAttr(JSON.stringify(parsed))
      edits.push({ start, end, value: /["']/.test(html[start - 1] ?? '') ? value : `"${value}"` })
    }
  }
  if (!edits.length) return html
  let out = html
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + value + out.slice(end)
  }
  return out
}

export function rewriteProjectRefsInHtml(html: string, rewrite: ProjectRefRewriter): string {
  return rewriteHtmlAssetRefs(html, rewrite)
}

export function rewriteCssAssetRefs(
  css: string,
  rewriteProject: ProjectRefRewriter,
  rev?: number | null,
  resolveLocalVersion?: LocalVersionResolver,
): string {
  const hasProject = css.includes('project:')
  const hasRev = rev !== undefined && rev !== null
  if (!hasProject && !hasRev && !resolveLocalVersion) return css
  const edits: Array<{ start: number; end: number; value: string }> = []
  for (const ref of cssDestinations(css)) {
    let replaced: string | null = null
    if (isProjectRef(ref.src)) {
      replaced = rewriteProject(ref.src)
    } else if (isRelativeLocalUrl(ref.src)) {
      let next = hasRev ? appendRevQuery(ref.src, rev) : ref.src
      if (resolveLocalVersion) next = appendVersionQuery(next, resolveLocalVersion(ref.src))
      replaced = next
    }
    if (replaced === null || replaced === ref.src) continue
    edits.push({ start: ref.start, end: ref.end, value: replaced })
  }
  if (!edits.length) return css
  let out = css
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, start) + value + out.slice(end)
  }
  return out
}

export function rewriteProjectRefsInCss(css: string, rewrite: ProjectRefRewriter): string {
  return rewriteCssAssetRefs(css, rewrite)
}

export function extractRelativeLocalRefs(text: string, format: 'html' | 'css'): string[] {
  const refs: string[] = []
  if (format === 'css') {
    for (const ref of cssDestinations(text)) {
      const trimmed = ref.src.trim()
      if (isRelativeLocalUrl(trimmed)) refs.push(trimmed)
    }
    return refs
  }
  for (const ref of htmlDestinations(text)) {
    const trimmed = ref.src.trim()
    if (isRelativeLocalUrl(trimmed)) refs.push(trimmed)
  }
  for (const tag of htmlTags(text)) {
    const grading = tag.attributes.get('data-color-grading')
    if (!grading) continue
    const raw = htmlValue(grading.src).trim()
    if (!raw.startsWith('{')) continue
    try {
      const parsed = JSON.parse(raw) as { lut?: unknown }
      const lutSrc = typeof parsed.lut === 'string'
        ? parsed.lut
        : parsed.lut && typeof parsed.lut === 'object' && typeof (parsed.lut as { src?: unknown }).src === 'string'
          ? (parsed.lut as { src: string }).src
          : null
      const trimmed = lutSrc?.trim() ?? ''
      if (trimmed && isRelativeLocalUrl(trimmed)) refs.push(trimmed)
    } catch {
      continue
    }
  }
  return refs
}
