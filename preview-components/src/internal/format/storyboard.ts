const TAG = /^<Storyboard\b([^<>]*?)\/>$/;
const ATTR = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export const storyboardExtension = (src: string) => /\.ya?ml$/i.test(src);

export const storyboardMigration = 'Use a .yaml or .yml file containing an ordered list of Assets. Move frame= to frame on each applicable item.';

export function storyboardAttributes(raw: string): Record<string, string> | null {
  const tag = TAG.exec(raw.trim());
  if (!tag) return null;
  const attrs: Record<string, string> = Object.create(null);
  for (const match of tag[1]!.matchAll(ATTR)) {
    if (Object.hasOwn(attrs, match[1]!)) return null;
    attrs[match[1]!] = (match[2] ?? match[3])!;
  }
  return tag[1]!.replace(ATTR, '').trim() ? null : attrs;
}

export function storyboardAttrs(raw: string): { src: string; label?: string } | null {
  const attrs = storyboardAttributes(raw);
  if (!attrs?.src || Object.keys(attrs).some(key => key !== 'src' && key !== 'label')) return null;
  return { src: attrs.src, label: attrs.label?.trim() || undefined };
}
