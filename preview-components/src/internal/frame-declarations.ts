import type { Collected } from './collect'
import { FRAME_VARIANTS, frameScreenshot, frameVideo, frameWeb, parsePreviewFrame } from './frame-variants'
import { hasHyperframeRoot } from './hyperframe-document'
import { previewCanvasSize } from './preview-canvas'
import { bodyComponentTags, bodyReferences, isObject, kindOf, previewComponents } from './references'
import { referencesOf, manifestOf } from './manifest'
import { splitFileReference } from './file-references'

export function frameDeclarations(body: string, graph: Collected[]) {
  const nodes = new Map(graph.map(node => [node.key, node]))
  const roots = new Map(graph.flatMap(node => [...node.aliases].map(alias => [alias, node] as const)))
  const bundles = new Set(bodyReferences(body).flatMap(ref => ref.bundle ? [roots.get(ref.src)?.key] : []))
  const files = new Set<string>()
  const motionFiles = new Set<string>()
  const problems: { file?: string; line?: number; at: string; message: string }[] = []

  const check = (component: string, attrs: Record<string, unknown>, at: string, line: number) => {
    if (!Object.hasOwn(attrs, 'frame')) return
    const report = (message: string, target = at, file?: string) => problems.push({ file, line, at: target, message })
    const frame = parsePreviewFrame(attrs.frame)
    if (!frame) {
      report(`Expected frame=${Object.keys(FRAME_VARIANTS).join(' or ')}.`)
      return
    }
    if (Object.hasOwn(attrs, 'bundle')) {
      report('frame cannot be combined with bundle=.')
      return
    }
    const nodeOf = (src: string, from?: Collected) => from
      ? nodes.get(from.dependencies.get(src) ?? '')
      : roots.get(src) ?? roots.get(splitFileReference(src)[0])
    const motion = frame === 'motion'
    const formats = motion ? 'HTML (.html or .htm)' : 'HTML or TSX'
    const web = (src: string, target: string, node: Collected | undefined, file?: string, ordinaryMotionSide = false) => {
      if (!frameWeb(src, frame) || (node?.file && !frameWeb(node.file, frame))) {
        report(`${src}: expected ${formats}.`, target, file)
      } else if (!ordinaryMotionSide && node && bundles.has(node.key)) {
        report(`${src}: frame cannot be combined with bundle=.`, target, file)
      } else if (!ordinaryMotionSide && typeof node?.data === 'string' && previewCanvasSize(node.data)) {
        report(`${src}: frame cannot be combined with a fixed preview canvas.`, target, file)
      } else if (!node?.file && (!node || node.error)) {
        report(`${src}: expected a usable task Asset.`, target, file)
      } else if (node && !ordinaryMotionSide) {
        files.add(node.key)
        if (motion) motionFiles.add(node.key)
      }
    }
    const { asset, compare, storyboard } = previewComponents
    if (component === asset.name) {
      let variants: unknown = attrs.variants
      if (typeof variants === 'string') {
        try { variants = JSON.parse(variants) } catch { variants = null }
      }
      const sources = [attrs.src, ...(isObject(variants) ? Object.values(variants) : [])]
      if (sources.some(src => typeof src !== 'string' || !src) || (attrs.variants !== undefined && !isObject(variants))) {
        report(`Expected src and language variants to name ${formats} files.`)
        return
      }
      for (const src of new Set(sources as string[])) {
        const node = nodeOf(src)
        web(src, at, node)
        if (motion && frameWeb(src, frame) && typeof node?.data === 'string' && !hasHyperframeRoot(node.data)) {
          report(`${src}: expected a HyperFrames root with data-composition-id.`)
        }
      }
    } else if (component === compare.name) {
      const sides = [attrs.a, attrs.b]
      const pages = sides.filter((src): src is string => typeof src === 'string' && frameWeb(src, frame))
      if (attrs.shots !== undefined || !pages.length) {
        report(motion ? 'Expected a HyperFrames HTML file beside HTML or video, without shots=.'
          : 'Expected two webpages or one webpage and one screenshot without shots=.')
        return
      }
      for (const src of sides) {
        if (typeof src === 'string' && (motion ? frameVideo(src) : frameScreenshot(src))) continue
        const node = typeof src === 'string' ? nodeOf(src) : undefined
        const ordinary = motion && typeof node?.data === 'string' && !hasHyperframeRoot(node.data)
        web(typeof src === 'string' ? src : '', at, node, undefined, ordinary)
      }
      if (motion && pages.every(src => {
        const data = nodeOf(src)?.data
        return typeof data === 'string' && !hasHyperframeRoot(data)
      })) report('Expected at least one HyperFrames root with data-composition-id.')
    } else if (component === storyboard.name) {
      if (motion) {
        report('frame="motion" belongs on Asset or Compare.')
        return
      }
      const board = typeof attrs.src === 'string' ? nodeOf(attrs.src) : undefined
      const refs = referencesOf(manifestOf('storyboard'), board?.data)
        .filter(ref => /^\/(?:slides\/\d+\/preview|shots\/\d+\/frames\/\d+)\/src$/.test(ref.at ?? ''))
      const pages = refs.filter(ref => frameWeb(ref.src))
      if (!pages.some(ref => {
        const node = nodeOf(ref.src, board)
        return node && !node.error && !bundles.has(node.key) && !(typeof node.data === 'string' && previewCanvasSize(node.data))
      })) report('Expected at least one usable HTML or TSX preview in the Storyboard.')
      for (const ref of refs) {
        const ext = /\.[^.\/]+$/.exec(splitFileReference(ref.src)[0])?.[0].toLowerCase() ?? ''
        if (kindOf(ext) !== 'image') web(ref.src, ref.at!, nodeOf(ref.src, board), board?.file ?? undefined)
      }
    } else {
      report('frame belongs on Asset, Compare, or Storyboard.')
    }
  }

  for (const { name, attrs, line } of bodyComponentTags(body)) {
    check(name, attrs, `${name} frame`, line)
  }
  return { files, motionFiles, problems }
}
