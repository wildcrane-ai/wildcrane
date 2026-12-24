import { previewCanvasSize } from '../../../preview-components/src/internal/preview-canvas'

export const isHtmlFile = (file: string): boolean => /\.html?$/i.test(file)

const previewPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' blob:; img-src data: blob:; " +
  "media-src data: blob:; font-src data: blob:; worker-src 'none'; base-uri 'none'; form-action 'none'"

const metaHead = `<meta http-equiv="Content-Security-Policy" content="${previewPolicy}"><meta charset="utf-8">` +
  '<meta name="viewport" content="width=device-width, initial-scale=1">'

const fluidStyle = '<style>html{overflow-x:hidden;overscroll-behavior:contain}</style>'
const fixedCanvasStyle =
  '<style data-wildcrane-fixed-canvas>html,body{margin:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none}' +
  'img{-webkit-user-drag:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}</style>'

export const head = `${metaHead}${fluidStyle}`
export const fixedCanvasHead = `${metaHead}${fixedCanvasStyle}`

export const previewHead = (fixedCanvas: boolean): string => (fixedCanvas ? fixedCanvasHead : head)

export function dressPage(html: string): string {
  const pageHead = previewHead(Boolean(previewCanvasSize(html)))
  const at = /^\uFEFF?\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\b[^>]*>)?/i.exec(html)![0].length
  return /<!doctype\b|<html[\s>]|<head[\s>]/i.test(html) ? html.slice(0, at) + pageHead + html.slice(at) : `<!doctype html><html><head>${pageHead}</head><body>${html}</body></html>`
}

export function scopedMockup(html: string): string {
  const policy = previewPolicy.replace(/(script-src|style-src|img-src|media-src|font-src) /g, "$1 'self' ")
  return html.replace(previewPolicy, policy)
}
