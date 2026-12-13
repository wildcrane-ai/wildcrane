import type { Collected } from './collect';
import { splitFileReference } from './file-references';
import { shotsProblem } from './format/compare';
import { readShotList, validateShotList, type ReadYaml } from './format/shots';
import { bodyComponentTags, isObject, parseShotsAttribute, previewComponents, TYPES, variantsOf } from './references';

function isVideo(src: unknown): boolean {
  if (typeof src !== 'string') return false;
  const ext = /\.[^./]+$/.exec(splitFileReference(src)[0])?.[0].toLowerCase() ?? '';
  return !!TYPES[ext]?.startsWith('video/');
}

export function shotDeclarations(body: string, graph: Collected[], readText: (file: string) => string, readYaml: ReadYaml) {
  const roots = new Map(graph.flatMap(node => [...node.aliases].map(alias => [alias, node] as const)));
  const checked = new Map<string, string | undefined>();
  const problems: { line: number; message: string }[] = [];
  for (const { name, attrs, line } of bodyComponentTags(body)) {
    const motion = attrs.frame === 'motion';
    const compare = name === previewComponents.compare.name && motion;
    if ((!compare && name !== previewComponents.asset.name && name !== 'Mockup') || !Object.hasOwn(attrs, 'shots')) continue;
    const report = (message: string) => problems.push({ line, message });
    let variants: unknown;
    try { variants = attrs.variants ? JSON.parse(attrs.variants) : undefined; }
    catch { variants = null; }
    // Motion source types are checked along with their frame declaration.
    if (!motion) {
      const videos = [attrs.src, ...(isObject(variants) ? Object.values(variants) : [])];
      for (const src of new Set(videos)) {
        const file = typeof src === 'string' ? roots.get(src)?.file : undefined;
        if (!isVideo(src) || (file && !isVideo(file))) report(`${src || 'src'}: shots requires a video file.`);
      }
      if (attrs.bundle !== undefined || (attrs.variants !== undefined && !isObject(variants))) {
        report('shots requires a video src and video variants.');
      }
    }
    const shots = parseShotsAttribute(attrs.shots, compare ? [] : variantsOf(attrs.variants, attrs.src ?? ''));
    if (!shots || compare && typeof shots !== 'string') {
      report(compare ? 'Expected shots to name a .yaml, .yml or .json file.'
        : 'Expected shots to name a .yaml, .yml or .json file, or a JSON map keyed by the variant labels.');
      continue;
    }
    for (const src of new Set(typeof shots === 'string' ? [shots] : Object.values(shots))) {
      const node = roots.get(src);
      if (!node?.file) {
        report(`${src}: shot list is missing.`);
        continue;
      }
      const file = node.file;
      const key = `${compare ? 'compare' : 'asset'}:${src}`;
      if (!checked.has(key)) {
        try {
          if (node.error) continue;
          const data = /\.json$/i.test(src) && /\.json$/i.test(file) ? node.data : readShotList(readText(file), src, readYaml);
          checked.set(key, compare ? shotsProblem(data, true) ?? undefined : validateShotList(data).problem);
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
