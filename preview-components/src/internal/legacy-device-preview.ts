import { htmlTags } from './web-references';

export type LegacyDevicePreview = {
  desktop: string;
  mobile: { doc: string; backdrop?: string; cover: boolean; light: boolean };
};

export function legacyDevicePreview(html: string): LegacyDevicePreview | undefined {
  for (const tag of htmlTags(html)) {
    if (tag.name !== 'script') continue;
    const script = html.slice(tag.contentStart, tag.contentEnd);
    if (!/^\(function [\w$]+\(/.test(script) || !/["']coding-viewport["']/.test(script)) continue;
    // Read the generated argument as JSON. The saved envelope's script is never evaluated here.
    const json = /\)\(\.\.\.(\[.*\])\)\s*$/s.exec(script)?.[1];
    if (!json) continue;
    try {
      const args = JSON.parse(json);
      const docs = Array.isArray(args) ? args[3] : undefined;
      if (typeof docs?.desktop === 'string' && typeof docs.mobile?.doc === 'string') {
        return { desktop: docs.desktop, mobile: {
          doc: docs.mobile.doc, backdrop: typeof docs.mobile.backdrop === 'string' ? docs.mobile.backdrop : undefined,
          cover: docs.mobile.cover === true, light: docs.mobile.light === true,
        } };
      }
    } catch { /* An ordinary script is not an old device envelope. */ }
  }
}
