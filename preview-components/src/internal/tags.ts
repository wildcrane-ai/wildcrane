import { frameWeb, parsePreviewFrame, type PreviewFrame } from './frame-variants';
import { parseCaptions, parseOverlay, parseShotsAttribute, previewComponents, variantsOf, type Captions, type Overlay, type Shots, type Variant } from './references';

const { asset, set } = previewComponents;

/** A mockup as a card body points at it. */
export type MockupTag = {
  src: string;
  bundle?: string;
  /** The name on the frame. Empty when the tag carries none. */
  label: string;
  alt: string;
  /** A bare `loop` (#1595): a video that plays muted, looping and without controls. */
  loop: boolean;
  variants: Variant[];
  frame?: PreviewFrame;
  overlay?: Overlay;
  captions?: Captions;
  shots?: Shots;
};

export { variantsOf, type Variant } from "./references";

// A self-closing tag with no `<` or `>` inside it.
const TAG = new RegExp(`<(?:${asset.name}|Mockup)\\b([^<>]*?)\\/>`, "g");
const ATTR = /(\w+)\s*=\s*"([^"]*)"|(\w+)\s*=\s*'([^']*)'/g;
const LOOP = /(?:^|\s)loop(?=\s|$)/;

export function assetTag(attrs: Record<string, unknown>): MockupTag | null {
  const bundle = typeof attrs.bundle === 'string' && attrs.bundle ? attrs.bundle : undefined;
  const src = attrs.src || bundle;
  if (typeof src !== 'string' || !src) return null;
  const variants = variantsOf(attrs.variants, src);
  const frame = parsePreviewFrame(attrs.frame);
  return {
    src,
    ...(bundle && { bundle }),
    frame: [src, ...variants.map(v => v.src)].every(source => frameWeb(source, frame) || source.endsWith('/')) ? frame : undefined,
    label: typeof attrs.label === 'string' ? attrs.label : '',
    alt: typeof attrs.alt === 'string' ? attrs.alt : '',
    loop: attrs.loop === true,
    variants,
    overlay: parseOverlay(attrs.overlay),
    captions: parseCaptions(attrs.captions, variants),
    shots: parseShotsAttribute(attrs.shots, variants),
  };
}

/** Every mockup tag in a run of raw HTML, in the order they appear. */
export function mockupTags(raw: string): MockupTag[] {
  const found: MockupTag[] = [];
  for (const match of raw.matchAll(TAG)) {
    const attrs: Record<string, unknown> = {};
    for (const a of match[1]!.matchAll(ATTR)) {
      attrs[(a[1] ?? a[3])!] = (a[2] ?? a[4])!;
    }
    attrs.loop = LOOP.test(match[1]!.replace(ATTR, ""));
    const tag = assetTag(attrs);
    if (tag) found.push(tag);
  }
  return found;
}

/** The tags in a block that holds nothing but tags — `null` when anything else is in there. */
export function mockupBlock(raw: string): MockupTag[] | null {
  const tags = mockupTags(raw);
  if (tags.length === 0) return null;
  return raw.replace(TAG, "").trim() === "" ? tags : null;
}

/** A `<Set label="...">` block: its Asset lines, then `</Set>`, nothing else (#587). */
export type SetTag = { label: string; tags: MockupTag[] };

const SET = new RegExp(`^[ \t]*<${set.name}\\b([^<>]*)>[ \t]*\n([^]*?)\n[ \t]*</${set.name}>[ \t]*$`);

export function setBlock(raw: string): SetTag | null {
  const m = SET.exec(raw.trim());
  if (!m) return null;
  let label = "";
  for (const a of m[1]!.matchAll(ATTR)) if ((a[1] ?? a[3]) === "label") label = (a[2] ?? a[4])!;
  const tags = mockupBlock(m[2]!);
  return label && tags ? { label, tags } : null;
}

export type SetItem = { label: string; tags: MockupTag[] };

export const isDiff = (src: string) => /\.(?:diff|patch)$/i.test(src);

export function setItems(tags: MockupTag[]): SetItem[] {
  const items: SetItem[] = [];
  const files = new Map<string, SetItem[]>();
  const diffs = new Map<string, SetItem[]>();
  for (const tag of tags) {
    const isPatch = isDiff(tag.src);
    const key = tag.label ? `label:${tag.label}` : `src:${tag.src}`;
    const pair = (isPatch ? files : diffs).get(key)?.shift();
    if (pair) {
      pair.tags.push(tag);
      continue;
    }
    const item = { label: tag.label, tags: [tag] };
    items.push(item);
    const waiting = isPatch ? diffs : files;
    const pending = waiting.get(key) ?? [];
    pending.push(item);
    waiting.set(key, pending);
  }
  return items;
}
