import { parsePreviewFrame, type PreviewFrame } from '../frame-variants'

const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
const SRC_ATTR = attr('src')
const FRAME_ATTR = attr('frame')
const LABEL_ATTR = attr('label')

export function storyboardAttrs(raw: string): { src: string; label?: string; frame?: PreviewFrame } | null {
  const tag = /^<Storyboard\b([^<>]*?)\/>$/.exec(raw.trim())
  if (!tag) return null
  const src = SRC_ATTR.exec(tag[1]!)
  if (!src) return null
  const label = LABEL_ATTR.exec(tag[1]!)
  const text = label ? (label[1] ?? label[2])!.trim() : ''
  const frame = FRAME_ATTR.exec(tag[1]!)
  return { ...(frame && { frame: parsePreviewFrame(frame[1] ?? frame[2]) }), src: (src[1] ?? src[2])!, ...(text ? { label: text } : {}) }
}
