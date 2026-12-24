// Card tags, file types and references. This module runs in Node and the browser.
import { markdownDestinations } from './markdown-destinations.ts';

export const previewComponents = {
  asset: { name: 'Asset' },
  compare: { name: 'Compare', summary: 'Compare two Assets' },
  storyboard: { name: 'Storyboard', summary: 'Ordered list of Assets in YAML (.yaml / .yml)' },
  set: { name: 'Set', summary: 'Group related Assets' },
} as const;

export const previewComponentNames = Object.values(previewComponents).map(component => component.name);
export type PreviewComponent = typeof previewComponentNames[number];

const { asset, compare, storyboard, set } = previewComponents;
const sourceTags = [...previewComponentNames.filter(name => name !== set.name), 'Mockup'].join('|');

/** A file the card body names, with the types a JSON file there may be. */
export type Source = { src: string; types: string[]; link?: true; bundle?: string; overlay?: true };

const STORYBOARD = ['storyboard'];
// Any other JSON stays a plain file.
const ASSET = ['asset'];
export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export type Variant = { label: string; src: string };

export function assetRequiredProblem(src: unknown, bundle: unknown, label: unknown): string | undefined {
  if (!(typeof src === 'string' && src || typeof bundle === 'string' && bundle) ||
      typeof label !== 'string' || !label.trim()) return 'Use a non-empty label and a src (or bundle for an Asset).';
}

export function assetVariantsProblem(variants: unknown, src: string): string | undefined {
  if (!isObject(variants)) return 'variants must be a mapping.';
  const files = Object.values(variants);
  if (files.length < 2 || files.some(file => typeof file !== 'string' || !file)) {
    return 'variants needs at least two labels, each naming a file.';
  }
  if (!files.includes(src)) return `src="${src}" is not one of the variants. Set src to the version shown first.`;
}

/** `variants` as written: two or more, `src` among them — anything else is no variants. */
function mapping(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return; }
  }
  if (isObject(raw)) return raw;
}

export function variantsOf(raw: unknown, src: string): Variant[] {
  const parsed = mapping(raw);
  if (!isObject(parsed)) return [];
  const list = Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1]);
  if (list.length < 2 || !list.some(([, s]) => s === src)) return [];
  return list.map(([label, s]) => ({ label, src: s }));
}

export type Captions = string | Record<string, string>;

export function captionsPath(captions: Captions | undefined, label: string | null): string | undefined {
  if (typeof captions === 'string') return captions;
  if (captions && label !== null && Object.hasOwn(captions, label)) return captions[label];
}

function isCaptionPath(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('asset:') || value.startsWith('project:') || !/^(?:[a-z][\w+.-]*:|\s|[/\\])/i.test(value)) && !/[?#\\]/.test(value) && /\.(?:srt|vtt)$/i.test(value);
}

export function parseCaptions(raw: unknown, variants: Variant[]): Captions | undefined {
  if (!raw) return;
  if (!variants.length) return isCaptionPath(raw) ? raw : undefined;
  const value = mapping(raw);
  if (!value || Object.keys(value).length !== variants.length) return;
  const labels = variants.map(({ label }) => label);
  if (labels.every(label => Object.hasOwn(value, label) && isCaptionPath(value[label]))) {
    return Object.fromEntries(labels.map(label => [label, value[label] as string]));
  }
}

export type Overlay = string | Record<string, string>;

function isOverlayPath(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('asset:') || value.startsWith('project:') || !/^(?:[a-z][\w+.-]*:|[/\\#])/i.test(value)) && /\.html?(?:[?#].*)?$/i.test(value);
}

export function parseOverlay(raw: unknown): Overlay | undefined {
  if (isOverlayPath(raw)) return raw;
  const value = mapping(raw);
  if (value) {
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => isOverlayPath(entry[1])));
  }
}

export function overlayPath(overlay: Overlay | undefined, label: string | null) {
  if (typeof overlay === 'string') return overlay;
  if (overlay && label !== null && Object.hasOwn(overlay, label)) return overlay[label];
}

export type Shots = string | Record<string, string>;
export const shotsPath = overlayPath;

function isShotsPath(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('asset:') || value.startsWith('project:') || !/^(?:[a-z][\w+.-]*:|\s|[/\\])/i.test(value)) && !/[?#\\]/.test(value) && /\.(?:ya?ml|json)$/i.test(value);
}

export function parseShotsAttribute(raw: unknown, variants: Variant[]): Shots | undefined {
  if (isShotsPath(raw)) return raw;
  const value = mapping(raw);
  if (value && variants.length && Object.keys(value).length === variants.length &&
      variants.every(({ label }) => Object.hasOwn(value, label) && isShotsPath(value[label]))) {
    return value as Record<string, string>;
  }
}

function visibleBody(body: string): string {
  const newlines = (text: string) => text.replace(/[^\n]/g, '');
  const lines = body.replace(/<!--[^]*?-->/g, newlines).split(/\r?\n/);
  let fence = '';
  let inTag = false;
  const visible: string[] = [];
  for (const line of lines) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (delimiter && delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = '';
      visible.push(''); continue;
    }
    if (delimiter) { fence = delimiter; visible.push(''); continue; }
    const kept = inTag || !/^(?: {4}|\t)/.test(line);
    visible.push(kept ? line : '');
    if (kept && TAG_START.test(line)) inTag = true;
    if (line.includes('/>')) inTag = false;
  }
  return visible.join('\n').replace(/(`+)[^]*?\1/g, newlines);
}

const TAG = new RegExp(`<(${sourceTags})\\b([^<>]*?)\\/>`, 'g');
const TAG_START = new RegExp(`^ {0,3}<(?:${sourceTags})\\b`);
const TAG_BLOCK = new RegExp(`^ {0,3}(?:<(?:${sourceTags})\\b[^<>]*?\\/>[ \t]*(?:\n[ \t]*)?)+$`, 'gm');

function* componentTags(text: string) {
  const blocks = text.matchAll(TAG_BLOCK);
  for (const block of blocks) {
    for (const match of block[0].matchAll(TAG)) {
      const attrs: Record<string, string> = {};
      for (const p of match[2]!.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[p[1]!] = (p[2] ?? p[3])!;
      yield { name: match[1]!, attrs, offset: block.index + match.index };
    }
  }
}

export function* bodyComponentTags(body: string) {
  const text = visibleBody(body);
  for (const tag of componentTags(text)) {
    yield { ...tag, line: text.slice(0, tag.offset).split('\n').length };
  }
}

export function assetSources(attrs: Record<string, unknown>): Source[] {
  const src = typeof attrs.src === 'string' ? attrs.src : '';
  const bundle = typeof attrs.bundle === 'string' && attrs.bundle ? attrs.bundle : undefined;
  const source = src || bundle;
  if (!source) return [];
  const out: Source[] = [{ src: source, types: ASSET, ...(bundle && { bundle }) }];
  for (const src of Object.values(mapping(attrs.variants) ?? {})) {
    if (typeof src === 'string' && src) out.push({ src, types: ASSET });
  }
  const variants = variantsOf(attrs.variants, source);
  const add = (paths: Captions | undefined, overlay?: true) => {
    for (const src of typeof paths === 'string' ? [paths] : Object.values(paths ?? {})) {
      out.push({ src, types: overlay ? [] : ASSET, ...(overlay && { overlay }) });
    }
  };
  add(parseOverlay(attrs.overlay), true);
  add(parseCaptions(attrs.captions, variants));
  add(parseShotsAttribute(attrs.shots, variants));
  return out;
}

export function bodyReferences(body: string, located?: (src: string, line: number) => void): Source[] {
  const text = visibleBody(body);
  const out: Source[] = [];
  const add = (ref: Source, offset: number) => {
    out.push(ref);
    if (located) located(ref.src, text.slice(0, offset).split('\n').length);
  };
  for (const { name, attrs, offset } of componentTags(text)) {
    if (name === compare.name) {
      if (!attrs.a || !attrs.b) continue;
      for (const src of [attrs.a, attrs.b, attrs.shots]) if (src) add({ src, types: ASSET }, offset);
    } else if (name === storyboard.name) {
      if (attrs.src) add({ src: attrs.src, types: STORYBOARD }, offset);
    } else {
      for (const ref of assetSources(name === asset.name ? attrs : { ...attrs, bundle: undefined })) add(ref, offset);
    }
  }
  const markdown = text.replace(TAG, tag => tag.replace(/[^\n]/g, ' '));
  const images = new Set(Array.from(markdownDestinations(markdown, true), image => image.start));
  for (const { src, offset, start } of markdownDestinations(markdown)) add({ src, types: [], ...(!images.has(start) && { link: true }) }, offset);
  return out;
}
export const bodySources = (body: string): string[] => [...new Set(bodyReferences(body).map(r => r.src))];

export const TSX = '.tsx';
export const GLB = 'model/gltf-binary';

export const TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.pdf': 'application/pdf',
  '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.aiff': 'audio/aiff', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska',
  '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.avif': 'image/avif',
  '.heic': 'image/heic', '.heif': 'image/heif',
  '.html': 'text/html', '.htm': 'text/html', '.md': 'text/markdown', '.mdx': 'text/markdown',
  '.json': 'application/json', '.yaml': 'application/yaml', '.yml': 'application/yaml', '.txt': 'text/plain', '.srt': 'application/x-subrip', '.vtt': 'text/vtt',
  '.otf': 'font/otf', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.css': 'text/css',
  '.glb': GLB,
  '.tmx': 'application/xml', '.tmj': 'application/json', '.tsj': 'application/json',
};
export type Kind = 'html' | 'markdown' | 'image' | 'video' | 'asset' | 'storyboard' | 'compare';
export function kindOf(ext: string): Kind {
  const type = TYPES[ext] ?? '';
  if (ext === TSX || type === 'text/html') return 'html';
  if (type === 'text/markdown') return 'markdown';
  if (type.startsWith('image/')) return 'image';
  return type.startsWith('video/') || type.startsWith('audio/') ? 'video' : 'asset';
}
