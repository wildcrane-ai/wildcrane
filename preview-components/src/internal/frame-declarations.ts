import type { Collected } from './collect'
import { FRAME_VARIANTS, frameScreenshot, frameVideo, frameWeb, parsePreviewFrame } from './frame-variants'
import { hasHyperframeRoot } from './hyperframe-document'
import { previewCanvasSize } from './preview-canvas'
import { isObject, previewComponents } from './references'
import { previewDeclarations, type PreviewDeclaration } from './asset-declarations'

export function frameDeclarations(body: string, graph: Collected[]) {
  const files = new Set<string>()
  const motionFiles = new Set<string>()
  const problems: { file?: string; line: number; column?: number; at: string; message: string }[] = []

  const check = ({ name: component, attrs, file, line, column, at, nodeOf }: PreviewDeclaration) => {
    if (!Object.hasOwn(attrs, 'frame')) return
    const report = (message: string) => problems.push({ file, line, column, at: at ? `${at}, frame` : `${component} frame`, message })
    const frame = parsePreviewFrame(attrs.frame)
    if (!frame) {
      report(`Expected frame=${Object.keys(FRAME_VARIANTS).join(' or ')}.`)
      return
    }
    const motion = frame === 'motion'
    const formats = motion ? 'HTML (.html or .htm)' : 'HTML or TSX'
    const web = (src: string, node: Collected | undefined, ordinaryMotionSide = false, dir = false) => {
      const resolved = node?.file ?? (dir && node && !node.error ? node.key : undefined)
      if (dir ? (resolved !== undefined && !frameWeb(resolved, frame)) : (!frameWeb(src, frame) || (node?.file && !frameWeb(node.file, frame)))) {
        report(`${src}: expected ${formats}.`)
      } else if (!ordinaryMotionSide && typeof node?.data === 'string' && previewCanvasSize(node.data)) {
        report(`${src}: frame cannot be combined with a fixed preview canvas.`)
      } else if (!node?.file && (!node || node.error)) {
        report(`${src}: expected a usable task Asset.`)
      } else if (node && !ordinaryMotionSide) {
        files.add(node.key)
        if (motion) motionFiles.add(node.key)
      }
    }
    const { asset, compare } = previewComponents
    if (component === asset.name) {
      let variants: unknown = attrs.variants
      if (typeof variants === 'string') {
        try { variants = JSON.parse(variants) } catch { variants = null }
      }
      const bundle = typeof attrs.bundle === 'string' && attrs.bundle ? attrs.bundle : undefined
      const primary = typeof attrs.src === 'string' && attrs.src ? attrs.src : bundle
      const sources = [primary, ...(isObject(variants) ? Object.values(variants) : [])]
      if (sources.some(src => typeof src !== 'string' || !src) || (attrs.variants !== undefined && !isObject(variants))) {
        report(`Expected src and language variants to name ${formats} files.`)
        return
      }
      for (const src of new Set(sources as string[])) {
        const dir = src === bundle && src.endsWith('/')
        const node = nodeOf(src)
        web(src, node, false, dir)
        const isWeb = dir ? !!(node?.file && frameWeb(node.file, frame)) : frameWeb(src, frame)
        if (motion && isWeb && typeof node?.data === 'string' && !hasHyperframeRoot(node.data)) {
          report(`${src}: expected a HyperFrames root with data-composition-id.`)
        }
      }
    } else if (component === compare.name) {
      const sides = [attrs.a, attrs.b]
      const pages = sides.filter((src): src is string => typeof src === 'string' && frameWeb(src, frame))
      if ((!motion && attrs.shots !== undefined) || !pages.length) {
        report(motion ? 'Expected a HyperFrames HTML file beside HTML or video.'
          : 'Expected two webpages or one webpage and one screenshot without shots=.')
        return
      }
      for (const src of sides) {
        if (typeof src === 'string' && (motion ? frameVideo(src) : frameScreenshot(src))) continue
        const node = typeof src === 'string' ? nodeOf(src) : undefined
        const ordinary = motion && typeof node?.data === 'string' && !hasHyperframeRoot(node.data)
        web(typeof src === 'string' ? src : '', node, ordinary)
      }
      if (motion && pages.every(src => {
        const data = nodeOf(src)?.data
        return typeof data === 'string' && !hasHyperframeRoot(data)
      })) report('Expected at least one HyperFrames root with data-composition-id.')
    } else {
      report('frame belongs on Asset or Compare.')
    }
  }

  for (const declaration of previewDeclarations(body, graph)) check(declaration)
  return { files, motionFiles, problems }
}
