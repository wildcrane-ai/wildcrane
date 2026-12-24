import type { CanvasSize } from './preview-canvas';
import { htmlTags, htmlValue } from './web-references';

export function hasHyperframeRoot(html: string): boolean {
  let templates = 0;
  for (const { name, attributes, closing } of htmlTags(html, true)) {
    if (name === 'template') templates = Math.max(0, templates + (closing ? -1 : 1));
    if (!templates && !closing && attributes.has('data-composition-id')) return true;
  }
  return false;
}

function parseHyperframeDimension(value: string | undefined): number | undefined {
  if (!value) return;
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(value.trim());
  if (!match) return;
  const number = Number(match[1]);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

export function hyperframeMetaSize(value: unknown): CanvasSize | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { width, height } = value as Partial<CanvasSize>;
  if (typeof width === 'number' && Number.isFinite(width) && width > 0 &&
      typeof height === 'number' && Number.isFinite(height) && height > 0) return { width, height };
}

export function hyperframeSize(html: string): CanvasSize | undefined {
  let templates = 0;
  let first: Map<string, { src: string }> | undefined;
  let root: Map<string, { src: string }> | undefined;
  for (const { name, attributes, closing } of htmlTags(html, true)) {
    if (name === 'template') templates = Math.max(0, templates + (closing ? -1 : 1));
    if (templates || closing || !attributes.has('data-composition-id')) continue;
    if (!first) first = attributes;
    if (htmlValue(attributes.get('data-root')?.src ?? '').trim() === 'true') {
      root = attributes;
      break;
    }
  }
  const target = root ?? first;
  if (!target) return;
  const width = parseHyperframeDimension(htmlValue(target.get('data-width')?.src ?? ''));
  const height = parseHyperframeDimension(htmlValue(target.get('data-height')?.src ?? ''));
  return width !== undefined && height !== undefined ? { width, height } : undefined;
}

/** Insert before author resources, keeping the doctype and the document's opening tags. */
export function prependToHead(html: string, content: string): string {
  const leading = /^(?:\s|<!--[\s\S]*?-->)*(?:<!doctype\s[^>]*>)?(?:\s|<!--[\s\S]*?-->)*/i.exec(html)![0];
  let at = leading.length;
  const root = htmlTags(html.slice(at)).next().value;
  if (root?.name === 'html' && root.start === 0) at += root.end;
  const head = /^(?:\s|<!--[\s\S]*?-->)*<head(?=[\s>])(?:"[^"]*"|'[^']*'|[^"'<>])*>/i.exec(html.slice(at));
  at += head?.[0].length ?? 0;
  return html.slice(0, at) + content + html.slice(at);
}

export function previewBundleUrl(value: string | undefined) {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:' && !url.port
    && /^(?:t-[a-z0-9]{20}|p-[a-f0-9]{48})\.wildcraneusercontent\.com$/.test(url.hostname)) {
    return url;
  }
  if (url.protocol === 'https:' && (!url.port || url.port === '47823')
    && /^t-[a-z0-9]{20}\.(?:lan|ts)\.m-[a-z0-9]{16}\.lan\.wildcraneusercontent\.com$/.test(url.hostname)) {
    return url;
  }
  if (url.protocol === 'http:' && url.port === '47822'
    && /^t-[a-z0-9]{20}\.localhost$/.test(url.hostname)) {
    return url;
  }
  return null;
}

export function bundleBaseTag(url: URL) {
  return `<base href="${url.href.replace(/[&"]/g, c => c === '&' ? '&amp;' : '&quot;')}">`;
}

function policy(origin: string | undefined) {
  const host = origin ? ' ' + origin : '';
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'${host}; style-src 'unsafe-inline' blob:${host}; img-src data: blob:${host}; media-src data: blob:${host}; font-src data: blob:${host}; connect-src data:${host}; base-uri ${origin ?? "'none'"}; form-action 'none'">`;
}
export function motionPreviewDocument(html: string, bundleBase: string | undefined, thumbnail: boolean, loop: boolean): string {
  const base = previewBundleUrl(bundleBase);
  const view = thumbnail ? `<script>document.documentElement.dataset.motionThumbnail="${loop ? 'loop' : 'still'}"</script>` : '';
  return prependToHead(html, policy(base?.origin) + (base ? bundleBaseTag(base) : '') + view);
}

/** Inject same-origin CSP and root-relative `<base>` for a compiled motion page served from `t-{sandbox}`. */
export function motionSandboxDocument(html: string, baseHref: string): string {
  const escaped = baseHref.replace(/[&"]/g, c => c === '&' ? '&amp;' : '&quot;');
  return prependToHead(html, policy("'self'") + `<base href="${escaped}">`);
}
