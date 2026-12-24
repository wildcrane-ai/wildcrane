import type { Previews } from './previews';
import { assetRequiredProblem, assetSources, assetVariantsProblem, isObject } from './references';
import { assetTag, type MockupTag } from './tags';
import { decodeFilePath, isProjectRef, projectAssetPath } from './task-assets';
import { storyboardMigration } from './format/storyboard';

export type StoryboardView = { items: MockupTag[]; previews: Previews };

export type ReadStoryboardYaml = (text: string, options: { prettyErrors: false }) => {
  contents: unknown;
  errors: readonly { message: string; pos: readonly number[] }[];
  getIn: (path: Iterable<unknown>, keepScalar: true) => unknown;
  toJS: () => unknown;
};

type Location = { line: number; column: number; at?: string };
type StoryboardItem = { attrs: Record<string, unknown>; tag: MockupTag; location: Location };

const fields = new Set(['src', 'bundle', 'label', 'alt', 'loop', 'frame', 'variants', 'captions', 'overlay', 'shots']);
const maps = new Set(['variants', 'captions', 'overlay', 'shots']);

export function readStoryboard(text: string, readYaml: ReadStoryboardYaml) {
  const items: StoryboardItem[] = [];
  const problems: (Location & { message: string })[] = [];
  const location = (offset: number, index?: number): Location => {
    const before = text.slice(0, offset);
    return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n'), ...(index !== undefined && { at: `Item ${index + 1}` }) };
  };
  const document = readYaml(text, { prettyErrors: false });
  if (document.errors.length) {
    for (const error of document.errors) {
      const offset = error.pos[0] ?? 0;
      const index = isObject(document.contents) && Array.isArray(document.contents.items)
        ? document.contents.items.reduce((index: number, node: unknown, i: number) =>
          isObject(node) && Array.isArray(node.range) && node.range[0] <= offset ? i : index, -1)
        : -1;
      problems.push({ ...location(offset, index < 0 ? undefined : index), message: error.message });
    }
    return { items, problems };
  }
  let data: unknown;
  try { data = document.toJS(); }
  catch (error) {
    problems.push({ ...location(0), message: error instanceof Error ? error.message : String(error) });
    return { items, problems };
  }
  if (!Array.isArray(data) || !data.length) {
    problems.push({ ...location(0), message: storyboardMigration });
    return { items, problems };
  }
  for (const [index, attrs] of data.entries()) {
    const at = (key?: string) => {
      const node = document.getIn(key ? [index, key] : [index], true);
      return location(isObject(node) && Array.isArray(node.range) ? node.range[0] : 0, index);
    };
    const problem = (message: string, key?: string) => problems.push({ ...at(key), message });
    if (!isObject(attrs)) { problem('Expected an Asset mapping.'); continue; }
    const prior = problems.length;
    for (const [key, value] of Object.entries(attrs)) {
      if (!fields.has(key)) problem(`Unknown Asset parameter "${key}".`, key);
      else if (key === 'loop' ? typeof value !== 'boolean' : typeof value !== 'string' && !(maps.has(key) && isObject(value))) {
        problem(`${key} must be ${key === 'loop' ? 'a boolean' : maps.has(key) ? 'a path or mapping' : 'a string'}.`, key);
      }
    }
    const required = assetRequiredProblem(attrs.src, attrs.bundle, attrs.label);
    if (required) problem(required);
    const tag = assetTag(attrs);
    if (tag) {
      if (attrs.variants !== undefined) {
        const variants = assetVariantsProblem(attrs.variants, tag.src);
        if (variants) problem(variants, 'variants');
      }
      if (attrs.captions !== undefined && !tag.captions) problem('Use a .srt or .vtt path for captions, or a mapping matching the variant labels.', 'captions');
      if (attrs.overlay !== undefined && (!tag.overlay || isObject(attrs.overlay) && Object.keys(tag.overlay).length !== Object.keys(attrs.overlay).length)) {
        problem('Use an HTML path for overlay, or a mapping of labels to HTML paths.', 'overlay');
      }
      if (attrs.shots !== undefined && !tag.shots) problem('Use a .yaml, .yml or .json path for shots, or a mapping matching the variant labels.', 'shots');
      if (typeof attrs.bundle === 'string' && !attrs.bundle.endsWith('/')) problem('bundle must name a directory ending with /.', 'bundle');
      for (const ref of assetSources(attrs)) {
        if (isProjectRef(ref.src)) {
          if (!projectAssetPath(ref.src.split(/[?#]/, 1)[0]!)) {
            problem(`"${ref.src}" is not a valid project: path.`);
          }
          continue;
        }
        if (/^(?:[a-z][\w+.-]*:|\/|#)|[\\\u0000-\u001f]/i.test(decodeFilePath(ref.src))) {
          problem(`"${ref.src}" must be a path relative to the Storyboard.`);
        }
      }
      if (problems.length === prior) items.push({ attrs, tag, location: at() });
    }
  }
  return { items, problems };
}
