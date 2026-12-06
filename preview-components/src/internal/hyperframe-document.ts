import { htmlTags } from './web-references';

export function hasHyperframeRoot(html: string): boolean {
  let templates = 0;
  for (const { name, attributes, closing } of htmlTags(html, true)) {
    if (name === 'template') templates += closing ? -1 : 1;
    if (!templates && !closing && attributes.has('data-composition-id')) return true;
  }
  return false;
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
  return url.protocol === 'https:' && !url.username && !url.password && !url.port
    && /^p-[a-f0-9]{48}\.wildcraneusercontent\.com$/.test(url.hostname) ? url : null;
}

export function bundleBaseTag(url: URL) {
  return `<base href="${url.href.replace(/[&"]/g, c => c === '&' ? '&amp;' : '&quot;')}">`;
}

function policy(origin: string | undefined) {
  const host = origin ? ' ' + origin : '';
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'${host}; style-src 'unsafe-inline' blob:${host}; img-src data: blob:${host}; media-src data: blob:${host}; font-src data: blob:${host}; connect-src ${origin ?? "'none'"}; base-uri ${origin ?? "'none'"}; form-action 'none'">`;
}
export function motionPreviewDocument(html: string, bundleBase: string | undefined, thumbnail: boolean, loop: boolean): string {
  const base = previewBundleUrl(bundleBase);
  const view = thumbnail ? `<script>document.documentElement.dataset.motionThumbnail="${loop ? 'loop' : 'still'}"</script>` : '';
  return prependToHead(html, policy(base?.origin) + (base ? bundleBaseTag(base) : '') + view);
}
