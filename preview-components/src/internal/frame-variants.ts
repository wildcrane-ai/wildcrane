import type { CanvasSize } from './preview-canvas'
import { TSX, TYPES } from './references'

export const SCREENS = {
  desktop: { width: 1470, height: 956 },
  ipad: { width: 1180, height: 820 },
  foldable: { width: 890, height: 626 },
  mobile: { width: 402, height: 874 },
} satisfies Record<string, CanvasSize>
export type PreviewDevice = keyof typeof SCREENS
export const DEVICE_CONTROL = 'coding-viewport'
export const isPreviewDevice = (value: unknown): value is PreviewDevice =>
  typeof value === 'string' && Object.hasOwn(SCREENS, value)

const HTML_FORMATS = Object.keys(TYPES).filter(ext => TYPES[ext] === 'text/html')
export const WEB_FRAME_FORMATS = [...HTML_FORMATS, TSX]
export const MOTION_ASPECT = 'motion-aspect-ratio'
export const MOTION_SIZES = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
} satisfies Record<string, CanvasSize>
export type MotionAspect = keyof typeof MOTION_SIZES
export const isMotionAspect = (value: unknown): value is MotionAspect =>
  value === '16:9' || value === '9:16'
export const motionAspectForSize = (size?: CanvasSize): MotionAspect | undefined =>
  size && Number.isFinite(size.width) && size.width > 0 && Number.isFinite(size.height) && size.height > 0
    ? (size.height > size.width ? '9:16' : '16:9')
    : undefined
export const FRAME_VARIANTS = {
  motion: { fullHeight: false, summary: '16:9 / 9:16 HyperFrames HTML on Asset or Compare' },
  responsive: { fullHeight: false, summary: Object.values(SCREENS).map(({ width, height }) => `${width}×${height}`).join(' / ') },
  'responsive-full': { fullHeight: true, summary: Object.values(SCREENS).map(({ width }) => `${width}px`).join(' / ') + ' full height' },
} as const

export type PreviewFrame = keyof typeof FRAME_VARIANTS
export const parsePreviewFrame = (value: unknown): PreviewFrame | undefined =>
  typeof value === 'string' && Object.hasOwn(FRAME_VARIANTS, value) ? value as PreviewFrame : undefined

const filePath = (src: string) => {
  const file = src.split(/[?#]/, 1)[0]!
  try { return decodeURIComponent(file).toLowerCase() } catch { return file.toLowerCase() }
}
export const frameWeb = (src: string, frame?: PreviewFrame) =>
  (frame === 'motion' ? HTML_FORMATS : WEB_FRAME_FORMATS).some(ext => filePath(src).endsWith(ext))
export const frameVideo = (src: string) => /^video\//.test(TYPES[/\.[^./]+$/.exec(filePath(src))?.[0] ?? ''] ?? '')
export const COMPARE_IMAGES = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg']
export const frameScreenshot = (src: string) => COMPARE_IMAGES.some(ext => filePath(src).endsWith('.' + ext))
