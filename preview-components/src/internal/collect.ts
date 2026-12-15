import { fileManifest, splitFileReference } from './file-references';
import { manifestOf, referencesOf, typeOf, type Found } from './manifest';
import { assetSources, bodyReferences, kindOf, type Source } from './references';
import { readStoryboard, type ReadStoryboardYaml } from './storyboard';
import { storyboardExtension } from './format/storyboard';
import { taskAssetPath } from './task-assets';

/** File diagnostics located by text line or JSON path. */
export interface Problem {
  src: string;
  line?: number;
  column?: number;
  at?: string;
  message: string;
  optional?: true;
}

export class MissingAssetFile extends Error {}

export interface Collected {
  key: string;
  file: string | null;
  /** Its component type: declared by whoever names it, else from its extension. */
  kind: string;
  /** Parsed JSON, or the text its references were read from. */
  data?: unknown;
  storyboard?: ReturnType<typeof readStoryboard>['items'];
  /** Why this node, or a file it references, cannot be shown. */
  error?: string;
  /** This file's own problems, each where it stands. */
  problems: Problem[];
  dependencies: Map<string, string>;
  optionalDependencies: Set<string>;
  aliases: Set<string>;
  overlay?: true;
}
export interface CollectorHost {
  /** Throws MissingAssetFile for absent files and an Error for refused paths. */
  resolve: (src: string, owner: string, bundle?: string) => { key: string; file: string | null } | null;
  /** The text a file's references are read from: a page as it will be drawn. */
  read: (file: string, kind: string) => string | Promise<string>;
  isolate?: boolean;
  nativeBundle?: (src: string, file: string) => boolean;
  readYaml: ReadStoryboardYaml;
  retained: (key: string, types: string[]) => Source[];
}

const extOf = (file: string) => /\.[^./\\]+$/.exec(file)?.[0].toLowerCase() ?? '';
const why = (error: unknown) => (error instanceof Error ? error.message : String(error));
// A schema checks JSON only, so a type declaring one never names another file.
const textKind = (ext: string, types: string[]) => types.find(t => { const m = manifestOf(t); return m && !m.schema; }) ?? kindOf(ext);
const kindAt = (src: string, types: string[]) => (extOf(src) === '.json' ? (types.includes('asset') ? 'asset' : types[0] ?? 'asset') : textKind(extOf(src), types));

/** 依赖优先的可达节点。文件的问题记在该节点上，并传给引用它的节点；只有循环抛错。 */
export function collect(body: string, card: string, host: CollectorHost): Promise<Collected[]> {
  return collectSources(bodyReferences(body), card, host);
}

export async function collectSources(sources: Source[], card: string, host: CollectorHost): Promise<Collected[]> {
  const nodes = new Map<string, Collected>();
  const active = new Set<string>();
  const out: Collected[] = [];
  const overlays = new Set<string>();
  const pages = new Set<string>();
  const resolutions = new Map<string, ReturnType<CollectorHost['resolve']> | Error>();
  const resolve = (ref: Source, owner: string) => {
    const [path] = splitFileReference(ref.src);
    const key = JSON.stringify([owner, path, ref.bundle]);
    if (!resolutions.has(key)) {
      try { resolutions.set(key, host.resolve(path, owner, ref.bundle)); }
      catch (error) { resolutions.set(key, error instanceof Error ? error : new Error(why(error))); }
    }
    const result = resolutions.get(key);
    if (result instanceof Error) throw result;
    return result ?? null;
  };
  const markPages = (refs: Source[], owner: string) => {
    for (const ref of refs) {
      if (ref.link) continue;
      try {
        const resolved = resolve(ref, owner);
        if (resolved) (ref.overlay ? overlays : pages).add(resolved.key);
      } catch { /* The visit reports invalid references. */ }
    }
  };
  const visit = async (ref: Source, owner: string, optional = false): Promise<{ key: string | null; error?: string; optional?: true }> => {
    const { src, types } = ref;
    const [path] = splitFileReference(src);
    const storyboard = types.includes('storyboard');
    if (storyboard && (!taskAssetPath(path) || path !== src || !storyboardExtension(path))) return { key: null };
    let resolved: ReturnType<CollectorHost['resolve']>;
    try { resolved = resolve(ref, owner); }
    catch (error) {
      if (owner !== card) return { key: null, error: why(error), ...(optional && error instanceof MissingAssetFile && { optional: true }) };
      if (!nodes.has(src)) {
        const node: Collected = { key: src, file: null, kind: kindAt(path, types), error: why(error), problems: [], dependencies: new Map(), optionalDependencies: new Set(), aliases: new Set([src]) };
        nodes.set(src, node);
        out.push(node);
      }
      return { key: src, error: nodes.get(src)!.error };
    }
    if (!resolved) return { key: null };
    const { key, file } = resolved;
    if (active.has(key)) {
      const error = `${owner}: ${src}: circular asset dependency`;
      if (host.isolate) return { key: null, error };
      throw new Error(error);
    }
    const json = !!file && extOf(file) === '.json';
    const held = nodes.get(key);
    if (held) {
      if (owner === card) held.aliases.add(src);
      const promote = storyboard ? !held.storyboard && !!file : json && types.some(type => type !== 'asset') && held.kind === 'asset';
      if (held.error || !promote) return { key, error: held.error };
      out.splice(out.indexOf(held), 1);
    }
    const node: Collected = { key, file, kind: 'asset', problems: [], dependencies: new Map(), optionalDependencies: new Set(), aliases: held?.aliases ?? new Set([key]), ...(overlays.has(key) && !pages.has(key) && { overlay: true }) };
    if (owner === card) node.aliases.add(src);
    nodes.set(key, node);
    active.add(key);
    const child = async (ref: Source & Partial<Found> & { column?: number }, from: string) => {
      const optional = node.overlay === true && 'overlayAudio' in ref && ref.overlayAudio === true;
      const found = await visit(ref, from, optional);
      if (found.key) {
        if (optional && !node.dependencies.has(ref.src)) node.optionalDependencies.add(ref.src);
        if (!optional) node.optionalDependencies.delete(ref.src);
        node.dependencies.set(ref.src, found.key);
      }
      if (found.error && (!found.key || ref.column !== undefined)) {
        const { src, line, column, at } = ref;
        node.problems.push({ src, line, column, at, message: found.error, ...(found.optional && { optional: true }) });
      }
      if (!found.optional && found.error) node.error ??= ref.column === undefined ? found.error
        : problemText({ ...ref, src: from, message: `${ref.src}: ${found.error}` });
    };
    if (file) {
      if (storyboard) {
        try {
          const parsed = readStoryboard(await host.read(file, 'asset'), host.readYaml);
          node.storyboard = parsed.items;
          node.problems.push(...parsed.problems.map(problem => ({ src: file, ...problem })));
        } catch (error) { node.problems.push({ src: file, message: why(error) }); }
      } else if (json) {
        try {
          node.data = JSON.parse(await host.read(file, node.kind)) as unknown;
          const typed = typeOf(node.data, types);
          node.kind = typed.type ?? 'asset';
          if (typed.problem) node.problems.push({ src: file, message: `${typed.problem}: ${file}` });
        } catch {
          node.problems.push({ src: file, message: `not valid JSON: ${file}` });
        }
      } else {
        node.kind = textKind(extOf(file), types);
        try { if (fileManifest(node.kind, file)?.references) node.data = await host.read(file, node.kind); }
        catch (error) { node.problems.push({ src: file, message: why(error) }); }
      }
      const first = node.problems[0];
      node.error = first && (storyboard ? problemText(first) : first.message);
      if (!node.error && !host.nativeBundle?.(src, file)) {
        const refs = node.storyboard
          ? node.storyboard.flatMap(({ attrs, location }) => assetSources(attrs).map(ref => ({ ...ref, ...location })))
          : referencesOf(fileManifest(node.kind, file), node.data);
        if (node.storyboard) markPages(refs, file);
        for (const ref of refs) await child(ref, file);
      }
    } else {
      for (const ref of host.retained(key, types)) await child(ref, card);
    }
    active.delete(key);
    out.push(node);
    return { key, error: node.error };
  };
  markPages(sources, card);
  for (const ref of sources) await visit(ref, card);
  const sorted: Collected[] = [];
  const done = new Set<string>();
  const order = (node: Collected) => {
    if (done.has(node.key)) return;
    done.add(node.key);
    for (const key of node.dependencies.values()) { const child = nodes.get(key); if (child) order(child); }
    sorted.push(node);
  };
  for (const node of out) order(node);
  return sorted;
}

export const problemText = (p: Problem): string => `${p.src}${p.line ? `:${p.line}${p.column ? `:${p.column}` : ''}` : ''}: ${p.at ? `${p.at}: ` : ''}${p.message}`;
