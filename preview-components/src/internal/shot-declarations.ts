import type { Collected } from './collect';
import { splitFileReference } from './file-references';
import { readShotList, validateShotList, type ReadYaml } from './format/shots';
import { isObject, parseShotsAttribute, previewComponents, TYPES, variantsOf } from './references';

import { previewDeclarations } from './asset-declarations';

function isVideo(src: unknown): boolean {
  if (typeof src !== 'string') return false;
  const ext = /\.[^./]+$/.exec(splitFileReference(src)[0])?.[0].toLowerCase() ?? '';
  return !!TYPES[ext]?.startsWith('video/');
}

export function shotDeclarations(body: string, graph: Collected[], readText: (file: string) => string, readYaml: ReadYaml) {
  const checked = new Map<string, string | undefined>();
  const problems: { file?: string; line: number; message: string }[] = [];
  for (const { name, attrs, file, line, at, column, nodeOf } of previewDeclarations(body, graph)) {
    const motion = attrs.frame === 'motion';
    if ((name !== previewComponents.asset.name && name !== 'Mockup') || !Object.hasOwn(attrs, 'shots')) continue;
    const report = (message: string) => problems.push({ file, line, message: `${column ? `Column ${column}. ` : ''}${at ? `${at}: ` : ''}${message}` });
    let variants: unknown = attrs.variants;
    try { if (typeof variants === 'string') variants = JSON.parse(variants); }
    catch { variants = null; }
    // Motion source types are checked along with their frame declaration.
    if (!motion) {
      const videos = [attrs.src, ...(isObject(variants) ? Object.values(variants) : [])];
      for (const src of new Set(videos)) {
        const file = typeof src === 'string' ? nodeOf(src)?.file : undefined;
        if (!isVideo(src) || (file && !isVideo(file))) report(`${src || 'src'}: shots requires a video file.`);
      }
      if (attrs.bundle !== undefined || (attrs.variants !== undefined && !isObject(variants))) {
        report('shots requires a video src and video variants.');
      }
    }
    const primary = typeof attrs.src === 'string' && attrs.src ? attrs.src : typeof attrs.bundle === 'string' ? attrs.bundle : '';
    const shots = parseShotsAttribute(attrs.shots, variantsOf(attrs.variants, primary));
    if (!shots) {
      report('Expected shots to name a .yaml, .yml or .json file, or a JSON map keyed by the variant labels.');
      continue;
    }
    for (const src of new Set(typeof shots === 'string' ? [shots] : Object.values(shots))) {
      const node = nodeOf(src);
      if (!node?.file) {
        report(`${src}: shot list is missing.`);
        continue;
      }
      const file = node.file;
      const key = node.key;
      if (!checked.has(key)) {
        try {
          if (node.error) continue;
          const data = /\.json$/i.test(src) && /\.json$/i.test(file) ? node.data : readShotList(readText(file), src, readYaml);
          checked.set(key, validateShotList(data).problem);
        } catch {
          checked.set(key, 'Could not read a valid YAML or JSON shot list.');
        }
      }
      const problem = checked.get(key);
      if (problem) report(`${src}: ${problem}`);
    }
  }
  return problems;
}
