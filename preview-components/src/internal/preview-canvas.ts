import { htmlTags, htmlValue } from './web-references';

export type CanvasSize = { width: number; height: number };
export const PREVIEW_CANVAS = 'wildcrane-preview-canvas';
export const DEFAULT_PREVIEW_CANVAS = { width: 1280, height: 800 };

export function canvasSize(value: unknown): CanvasSize | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { width, height } = value as Partial<CanvasSize>;
  if (typeof width === 'number' && Number.isSafeInteger(width) && width > 0 &&
      typeof height === 'number' && Number.isSafeInteger(height) && height > 0) return { width, height };
}

export function previewCanvasSize(html: string): CanvasSize | undefined {
  let inHead = false;
  let inert = 0;
  for (const { name, closing, attributes } of htmlTags(html, true)) {
    if (!inert && (name === 'body' || (name === 'head' && closing))) return;
    if (name === 'head') inHead = true;
    if (!inHead) continue;
    if (name === 'template' || name === 'noscript') inert = Math.max(0, inert + (closing ? -1 : 1));
    if (inert || closing || name !== 'meta' || htmlValue(attributes.get('name')?.src ?? '').toLowerCase() !== PREVIEW_CANVAS) continue;
    const size = /^(\d+)x(\d+)$/.exec(htmlValue(attributes.get('content')?.src ?? '').trim());
    return size ? canvasSize({ width: Number(size[1]), height: Number(size[2]) }) : undefined;
  }
}
