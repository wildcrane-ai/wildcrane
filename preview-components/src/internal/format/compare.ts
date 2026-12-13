import { COMPARE_IMAGES, parsePreviewFrame, type PreviewFrame } from '../frame-variants'
import { previewComponents } from '../references'
import { readShotList, type ReadYaml } from './shots'

export type CompareTag = { a: string; b: string; label: string; aLabel: string; bLabel: string; shots: string; frame?: PreviewFrame }
export type Shot = { id: string; start: number; end: number; name: string; notes?: string }

export { COMPARE_IMAGES }
export const COMPARE_VIDEOS = ['mp4', 'webm', 'mov']

const TAG = new RegExp(`^<${previewComponents.compare.name}\\b([^<>]*?)\\/>$`)
const ATTR = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/** The attributes of a block that is exactly one `<Compare … />` tag — `null` for anything else. */
export function compareAttrs(raw: string): Record<string, string> | null {
  const m = TAG.exec(raw.trim())
  if (!m) return null
  const attrs: Record<string, string> = {}
  for (const a of m[1]!.matchAll(ATTR)) attrs[a[1]!] = (a[2] ?? a[3])!
  return attrs
}

/** The tag a block holds, when it is one `<Compare>` naming both sides. */
export function compareTag(raw: string): CompareTag | null {
  const attrs = compareAttrs(raw)
  if (!attrs?.a || !attrs.b) return null
  return { frame: parsePreviewFrame(attrs.frame), a: attrs.a, b: attrs.b, label: attrs.label ?? '', aLabel: attrs['a-label'] ?? '', bLabel: attrs['b-label'] ?? '', shots: attrs.shots ?? '' }
}

export function compareKind(src: string): 'image' | 'video' | 'storyboard' | null {
  const ext = src.split('.').pop()!.toLowerCase()
  return COMPARE_IMAGES.includes(ext) ? 'image' : COMPARE_VIDEOS.includes(ext) ? 'video' : ext === 'json' ? 'storyboard' : null
}

export function shotsProblem(data: unknown, allowGaps = false): string | null {
  const timing = allowGaps ? 'without overlap' : 'each shot starting where the one before ends'
  const shape = `Write a list of { "id": "S1", "start": 0, "end": 2.25, "name": "..." }, in order, ${timing}.`
  if (!Array.isArray(data) || data.length === 0) return `shots is not a non-empty list. ${shape}`
  const ids = new Set<string>()
  let at = 0
  for (const [i, s] of data.entries()) {
    const ok = s && typeof s === 'object' && typeof s.id === 'string' && s.id && typeof s.name === 'string' && s.name && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start
    if (!ok) return `Shot ${i + 1} is malformed. ${shape}`
    if (ids.has(s.id)) return `Shot id ${s.id} is repeated. Give every shot its own id.`
    ids.add(s.id)
    const offset = s.start - at
    if (offset < -0.01 || (!allowGaps && offset > 0.01)) return `Shot ${s.id} starts at ${s.start}s, but the one before ends at ${at}s. ${shape}`
    at = s.end
  }
  return null
}

/** A storyboard's shots as a play bar's list: id and times, no name. */
export const storyboardShots = (data: { shots: { id: string; start: number; end: number }[] }): Shot[] =>
  data.shots.map(({ id, start, end }) => ({ id, start, end, name: '' }))

export function compareShotList(data: unknown, allowGaps = false): Shot[] | null {
  if (shotsProblem(data, allowGaps)) return null
  return (data as Shot[]).map(({ notes, ...shot }) =>
    typeof notes === 'string' && notes.trim() ? { ...shot, notes } : shot)
}

/** The shots a file's text holds, or null when it is not a valid list. */
export function parseShots(text: string, src: string, readYaml: ReadYaml, allowGaps = false): Shot[] | null {
  try {
    return compareShotList(readShotList(text, src, readYaml), allowGaps)
  } catch {
    return null
  }
}
