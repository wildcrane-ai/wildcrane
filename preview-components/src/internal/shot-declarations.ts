import type { Collected } from './collect';
import { splitFileReference } from './file-references';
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
    if ((name !== previewComponents.asset.name && name !== 'Mockup') || !Object.hasOwn(attrs, 'shots')) continue;
    const report = (message: string) => problems.push({ line, message });
    let variants: unknown;
    try { variants = attrs.variants ? JSON.parse(attrs.variants) : undefined; }
    catch { variants = null; }
    const videos = [attrs.src, ...(isObject(variants) ? Object.values(variants) : [])];
    for (const src of new Set(videos)) {
      const file = typeof src === 'string' ? roots.get(src)?.file : undefined;
      if (!isVideo(src) || (file && !isVideo(file))) report(`${src || 'src'}: shots requires a video file.`);
    }
    if (attrs.bundle !== undefined || (attrs.variants !== undefined && !isObject(variants))) {
      report('shots requires a video src and video variants.');
    }
    const shots = parseShotsAttribute(attrs.shots, variantsOf(attrs.variants, attrs.src ?? ''));
    if (!shots) {
      report('Expected shots to name a .yaml, .yml or .json file, or a JSON map keyed by the variant labels.');
      continue;
    }
    for (const src of new Set(typeof shots === 'string' ? [shots] : Object.values(shots))) {
      const node = roots.get(src);
      if (!node?.file) {
        report(`${src}: shot list is missing.`);
        continue;
      }
      const file = node.file;
      if (!checked.has(src)) {
        try {
          const problem = node.error ? undefined : validateShotList(
            /\.json$/i.test(src) && /\.json$/i.test(file) ? node.data : readShotList(readText(file), src, readYaml),
          ).problem;
          checked.set(src, problem);
        } catch {
          checked.set(src, 'Could not read a valid YAML or JSON shot list.');
        }
      }
      const problem = checked.get(src);
      if (problem) report(`${src}: ${problem}`);
    }
  }
  return problems;
}
