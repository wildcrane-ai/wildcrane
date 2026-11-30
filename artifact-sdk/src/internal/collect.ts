import { fileManifest, splitFileReference } from './file-references';
import { manifestOf, referencesOf, typeOf, type Found } from './manifest';
import { bodyReferences, kindOf, type Source } from './references';

/** File diagnostics located by text line or JSON path. */
export interface Problem {
  src: string;
  line?: number;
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
  resolve: (src: string, owner: string) => { key: string; file: string | null } | null;
  /** The text a file's references are read from: a page as it will be drawn. */
  read: (file: string, kind: string) => string | Promise<string>;
  nativeBundle?: (src: string, file: string) => boolean;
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
  const roots = new Map<string, ReturnType<CollectorHost['resolve']>>();
  const resolve = (src: string, owner: string) => {
    const root = owner === card ? roots.get(src) : undefined;
    return root === undefined ? host.resolve(src, owner) : root;
  };
  if (sources.some(source => source.overlay)) {
    const pages = new Set<string>();
    for (const source of sources) {
      if (source.link) continue;
      try {
        const [path] = splitFileReference(source.src);
        const ref = resolve(path, card);
        roots.set(path, ref);
        if (ref) (source.overlay ? overlays : pages).add(ref.key);
      } catch { /* The visit below reports invalid references. */ }
    }
    for (const key of pages) overlays.delete(key);
  }
  const visit = async (src: string, types: string[], owner: string, partial = false, optional = false): Promise<{ key: string | null; error?: string; optional?: true }> => {
    const [path] = splitFileReference(src);
    let resolved: ReturnType<CollectorHost['resolve']>;
    try { resolved = resolve(path, owner); }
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
      if (partial) return { key: null, error };
      throw new Error(error);
    }
    const json = !!file && extOf(file) === '.json';
    const held = nodes.get(key);
    if (held) {
      if (owner === card) held.aliases.add(src);
      if (held.error || !json || !types.length || held.kind !== 'asset') return { key, error: held.error };
      // 同一个 JSON 可能先作为附件、再作为分镜被引用。
      out.splice(out.indexOf(held), 1);
    }
    const node: Collected = { key, file, kind: 'asset', problems: [], dependencies: new Map(), optionalDependencies: new Set(), aliases: held?.aliases ?? new Set([key]), ...(overlays.has(key) && { overlay: true }) };
    if (owner === card) node.aliases.add(src);
    nodes.set(key, node);
    active.add(key);
    const child = async (ref: Found | Source, from: string) => {
      const partialStudio = node.kind === 'studio' && (node.data as { version?: number })?.version === 2;
      const optional = node.overlay === true && 'overlayAudio' in ref && ref.overlayAudio === true;
      const found = await visit(ref.src, ref.types, from, partial || partialStudio, optional);
      if (found.key) {
        if (optional && !node.dependencies.has(ref.src)) node.optionalDependencies.add(ref.src);
        if (!optional) node.optionalDependencies.delete(ref.src);
        node.dependencies.set(ref.src, found.key);
      } else if (found.error) {
        node.problems.push({ src: ref.src, ...('line' in ref ? { line: ref.line } : {}), ...('at' in ref ? { at: ref.at } : {}), message: found.error, ...(found.optional && { optional: true }) });
      }
      if (!partialStudio && !found.optional) node.error ??= found.error;
    };
    if (file) {
      if (json) {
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
      node.error = node.problems[0]?.message;
      if (!node.error && !host.nativeBundle?.(src, file)) for (const ref of referencesOf(fileManifest(node.kind, file), node.data)) await child(ref, file);
    } else {
      for (const ref of host.retained(key, types)) await child(ref, card);
    }
    active.delete(key);
    out.push(node);
    return { key, error: node.error };
  };
  for (const ref of sources) await visit(ref.src, ref.types, card);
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

export const problemText = (p: Problem): string => `${p.line ? `line ${p.line}: ` : p.at ? `${p.at}: ` : ''}${p.src}: ${p.message}`;
