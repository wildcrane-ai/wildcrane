import { htmlTags } from './web-references';

export type HyperframeSize = { width: number; height: number };
export const DEFAULT_HYPERFRAME_SIZE: HyperframeSize = { width: 1920, height: 1080 };

export function hyperframeSize(html: string): HyperframeSize | undefined {
  for (const { attributes } of htmlTags(html)) {
    if (!attributes.has('data-composition-id')) continue;
    const width = Number(attributes.get('data-width')?.src);
    const height = Number(attributes.get('data-height')?.src);
    if (width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)) return { width, height };
    return undefined;
  }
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
const inline = (script: string) => script.replace(/<\/script/gi, tag => '<\\/' + tag.slice(2));
const runtimeMarker = 'data-hyperframes-preview-runtime';

export function hyperframeDocument(html: string, scripts: { runtime: string; gsap: string }, bundleBase?: string): string {
  let hasGsap = false;
  let last = 0;
  let doc = '';
  for (const tag of htmlTags(html)) {
    if (tag.name !== 'script') continue;
    const { attributes, start, end, contentStart, contentEnd } = tag;
    const src = attributes.get('src')?.src.trim();
    if (!src && !hasGsap) {
      const header = /^\s*\/\*([\s\S]*?)\*\//.exec(html.slice(contentStart, contentEnd))?.[1];
      if (header && /\b(?:GSAP\s+\d+(?:\.\d+)+|GreenSock)\b/.test(header)) hasGsap = true;
    }
    if (!src || !/^(?:https?:)?\/\//i.test(src)) continue;
    const path = src.split(/[?#]/, 1)[0]!;
    if (!/\/(?:gsap(?:-\d+(?:\.\d+)*)?(?:\.min)?|hyperframe\.runtime\.iife)\.js$/i.test(path)) continue;
    doc += html.slice(last, start);
    last = end;
  }
  doc += html.slice(last);
  const gsap = hasGsap ? '' : `<script>${inline(scripts.gsap)}</script>`;
  const runtime = `<script ${runtimeMarker}>
    addEventListener("DOMContentLoaded", async () => {
      await document.fonts.ready;
      if (window.__player) return;
      ${inline(scripts.runtime)}
    }, { once: true });
  </script>`;
  const base = previewBundleUrl(bundleBase);
  return prependToHead(doc, policy(base?.origin) + (base ? bundleBaseTag(base) : '') + gsap + runtime);
}
