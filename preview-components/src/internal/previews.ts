import { frameScreenshot, frameVideo, frameWeb, motionAspectForSize, parsePreviewFrame, type MotionAspect, type PreviewFrame } from './frame-variants';
import { legacyDevicePreview } from './legacy-device-preview';
import type { AccessCandidate, AccessRequest, AssetAccess, AssetInfo, AssetMeta, EntryInfo } from './asset-store';
import type { BridgeContext } from './bridge-context';
import { delimitedOf, documentExtension, modelOf, textLang, TEXT_LIMIT, workbookExtension } from './asset-formats';
import { OFFICE_TYPES, PDF } from './document';
import { fileManifest, fileNameOf, relativeFileReference, splitFileReference } from './file-references';
import { manifestOf, referencesOf, type Manifest } from './manifest';
import { htmlTags, htmlValue } from './web-references';
import { bundleBaseTag, hasHyperframeRoot, hyperframeMetaSize, hyperframeSize, prependToHead, previewBundleUrl } from './hyperframe-document';
import { canvasSize, previewCanvasSize } from './preview-canvas';
import { parseCues } from './format/captions';
import { schemaProblem } from './schema';
import { compareShotList, parseShots, type Shot } from './format/compare';
import { readShotList, validateShotList, type ReadYaml, type VideoShot } from './format/shots';
import { AssetPreparing, type ArchiveEntry, type ArchiveResult, type CaptionFile, type CompareSide, type CompareSides, type CompareSpec, type ComponentSpec, type Drawn, type InlineImage, type MockupView } from './mockup-tag';
import { assetRef, decodeFilePath, isAssetRef, isLegacyAssetRef, isProjectRef, isTaskAssetRef, projectAssetPath, relativeAssetRef, taskAssetPath, cardAssetPath, isTaskAssetPath, type TaskAssetManifest, type TaskAssetRef } from './task-assets';
import { GLB, kindOf, TSX, TYPES } from './references';
import { readStoryboard, type ReadStoryboardYaml, type StoryboardView } from './storyboard';
import { storyboardExtension, storyboardMigration } from './format/storyboard';
import { assetSources } from './references';

export type ArtifactVersion = { version: number; content: unknown; file: { url: string; content_type: string } | null; component?: { name: string; version: string } | null; asset?: AssetInfo; pathRef?: { path: string; revision: number; route: string } };
export type Artifact = { id: string; type: string; name: string; latest_version: number | null; versions: ArtifactVersion[] };
export type SharedComponent = { schema: unknown; url: string; references?: Manifest['references'] };
export type Shared = { artifacts: Artifact[]; card: { assets?: Record<string, TaskAssetRef>; pathAssets?: TaskAssetManifest; path?: string } | null };
export type FileCacheKey = { scope: string; artifactId: string; version: number };
export type Services = {
  accessAsset?: (url: string, options: AccessRequest) => Promise<AssetAccess>;
  readYaml: ReadYaml;
  readYamlDocument: ReadStoryboardYaml;
  headFile?: (url: string) => Promise<unknown>;
  readFile: (url: string, cacheKey?: FileCacheKey, signal?: AbortSignal, reload?: boolean) => Promise<Blob>;
  listBundleFiles?: (assetRoute: string, prefix: string) => Promise<string[] | null>;
  evictFile?: (key: FileCacheKey) => Promise<void>;
  preparingDelay?: (error: unknown) => number | undefined;
  saveVersion: (id: string, content: unknown) => Promise<{ version: number }>;
  errorCode: (error: unknown) => string;
  locale: BridgeContext['locale'];
  copy: { card: { mockup: { missing: (name: string) => string; undrawn: (name: string, why: string) => string; previewFailed: string }; compare: { nested: string }; save: Record<'invalid' | 'tooLarge' | 'closed' | 'refused' | 'offline' | 'failed', string> } };
};

type Ref = { art: Artifact; version: ArtifactVersion };
type ArticleImages = {
  files: Map<string, FileCacheKey | undefined>;
  loaders: Map<string, InlineImage>;
  stale: boolean;
};
export type OverlayAudioRead = (signal: AbortSignal) => Promise<ArrayBuffer>;
export type VideoOverlayFile = { html: string; audioOfSrc: (src: string) => OverlayAudioRead | undefined };
export type LoadVideoOverlay = () => Promise<VideoOverlayFile | null>;
export type LoadVideoShots = () => Promise<VideoShot[] | null>;
export type { ArchiveEntry, ArchiveResult };
export type ArchiveOptions = {
  bundles?: readonly string[];
  exclude?: readonly string[];
  onProgress?: (done: number, total: number) => void;
};

const urls = new WeakMap<Blob, string>();
const urlOf = (blob: Blob) => {
  let url = urls.get(blob);
  if (!url) urls.set(blob, (url = URL.createObjectURL(blob)));
  return url;
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const entryOf = (asset: AssetInfo | undefined) => asset?.layout === 'file' ? asset.entry : asset?.entries[asset.entrypoint];
const GATEWAY_PATH_RE = /^((?:\/g\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)?\/v1\/tasks\/[^/]+\/gateway)\/(?:files|board|tools|project)\/.+$/;
export const gatewayPrefixOf = (pathname: string) => GATEWAY_PATH_RE.exec(pathname)?.[1];

function motionRootFor(entryPath: string | undefined, scopePrefix: string | undefined): string | undefined {
  if (!entryPath || !scopePrefix) return undefined;
  const slash = entryPath.indexOf('/');
  if (slash <= 0) return undefined;
  const scope = entryPath.slice(0, slash);
  const entryDir = entryPath.slice(0, entryPath.lastIndexOf('/'));
  if (scopePrefix === entryDir) return undefined;
  if (scopePrefix === scope) return '.';
  if (scopePrefix.startsWith(scope + '/')) return scopePrefix.slice(scope.length + 1);
  return undefined;
}

function readyCandidates(candidates: AccessCandidate[]) {
  const ready = candidates.filter((c): c is Extract<AccessCandidate, { state: 'ready' }> => c.state === 'ready');
  if (ready.length) return ready;
  const wait = Math.min(...candidates.flatMap(c => c.state === 'preparing' ? [c.retry_after_ms] : []));
  if (Number.isFinite(wait)) throw new AssetPreparing(wait);
  return [];
}

function readyCandidate(candidates: AccessCandidate[]) {
  return readyCandidates(candidates)[0];
}

/** What a component may do on this page: `saved` runs after a save landed; no `component` reader, no component. */
export type Host = {
  component: ((art: Artifact, v: ArtifactVersion) => Promise<SharedComponent>) | null;
  canSave: boolean;
  saved: () => void;
  /** An artifact not yet in hand: still being read, or its read failed. */
  status?: (id: string) => "loading" | "failed" | undefined;
  retry?: (id: string) => void;
  /** Permission-isolated cache scope for persistent local file caching. */
  cacheScope?: string;
  /** Monotonic refresh generation (e.g. incremented on `card.updated`) to refresh live gateway previews. */
  refreshKey?: number;
  assetRoute?: string;
  loadArtifact?: (id: string, version?: number, reload?: boolean) => Promise<Artifact>;
  reloadArtifact?: (id: string, version?: number) => Promise<Artifact | null>;
};

export { textLang } from './asset-formats';

function stripAudioElements(html: string): string {
  let out = '';
  let last = 0;
  let depth = 0;
  let dropStart = -1;
  for (const tag of htmlTags(html, true)) {
    if (tag.name !== 'audio') continue;
    if (!tag.closing) {
      if (depth === 0) dropStart = tag.start;
      if (html.slice(tag.start, tag.end).trimEnd().endsWith('/>')) {
        if (depth === 0) {
          out += html.slice(last, dropStart);
          last = tag.end;
          dropStart = -1;
        }
      } else {
        depth++;
      }
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && dropStart >= 0) {
        out += html.slice(last, dropStart);
        last = tag.end;
        dropStart = -1;
      }
    }
  }
  if (depth > 0 && dropStart >= 0) {
    const firstTagEnd = html.indexOf('>', dropStart);
    if (firstTagEnd >= 0) {
      out += html.slice(last, dropStart);
      last = firstTagEnd + 1;
    }
  }
  return out + html.slice(last);
}

function overlayHasNonAudioSubresources(html: string): boolean {
  for (const { src } of referencesOf(manifestOf('html'), stripAudioElements(html), true)) {
    const trimmed = src.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(trimmed)) continue;
    return true;
  }
  return false;
}

const SAVE_LIMIT = 256 * 1024;
const artifactId = /^art_[0-9a-z_]{1,64}$/;
export class Previews {
  private byId: Map<string, Artifact>;
  private paths = new Map<string, TaskAssetRef>();
  private gatewayTaskRoute?: string;
  private gatewayRefs = new Map<string, Ref>();
  private reloadSeq = 0;
  private readonly reloadTag: number;
  constructor(
    private shared: Shared,
    private host: Host,
    private services: Services,
    private previous?: Previews,
  ) {
    this.reloadTag = previous ? ++previous.reloadSeq : 0;
    this.byId = new Map(shared.artifacts.map((a) => [a.id, a]));
    const manifest = shared.card?.pathAssets;
    if (!manifest) {
      if (host.assetRoute?.startsWith('/v1/tasks/')) this.gatewayTaskRoute = host.assetRoute;
      return;
    }
    if (!host.assetRoute) return;
    for (const [path, entry] of Object.entries(manifest.entries)) {
      if (!entry.source) { this.paths.set(path, { error: entry.error }); continue; }
      const revision = manifest.revision;
      const id = path;
      const query = new URLSearchParams({ path, rev: String(revision) });
      const selected = entry.variants[entry.default_variant ?? 'original'];
      const content_type = selected?.content_type ?? entry.source.content_type;
      const digest = selected?.sha256 ?? entry.source.sha256;
      if (digest) query.set('sha256', digest);
      const file = { url: `${host.assetRoute}/assets/file?${query}`, content_type };
      const asset: AssetInfo = entry.preview_scope
        ? { layout: 'manifest', entrypoint: path, entries: { [path]: entry } }
        : { layout: 'file', entry };
      this.byId.set(id, { id, name: path, type: entry.kind, latest_version: revision,
        versions: [{ version: revision, file, asset, content: null, component: entry.component,
          pathRef: { path, revision, route: host.assetRoute } }] });
      this.paths.set(path, { artifact: id, version: revision, error: entry.error, dependencies: entry.dependencies });
    }
  }

  /** Give one preview fresh loaders without replacing any of its neighbors. */
  async reload(sources: readonly string[]): Promise<Previews> {
    const previous = this.previous ?? this;
    const fresh = new Previews(this.shared, this.host, this.services, previous);
    fresh.byId = new Map(this.byId);
    fresh.gatewayRefs = new Map(this.gatewayRefs);
    const reads = new Map<string, { id: string; version?: number }>();
    const files = new Map<string, FileCacheKey | undefined>();
    const resetGatewayRef = (src: string) => {
      const path = this.gatewayPathOf(src);
      if (!path) return;
      if (fresh.gatewayRefs.delete(path)) fresh.byId.delete(path);
      if (path.endsWith('/index.html')) {
        const htmPath = path.slice(0, -1);
        if (fresh.gatewayRefs.delete(htmPath)) fresh.byId.delete(htmPath);
      }
    };
    for (const src of sources) {
      previous.overlays.delete(src);
      previous.images.delete(src);
      const pin = this.pinOfSrc(src);
      const ref = this.refOfSrc(src);
      this.addFile(files, src);
      resetGatewayRef(src);
      if (ref?.art.type === 'markdown') {
        const key = this.fileKey(ref.art.id, ref.version.version).key;
        const images = previous.articleImages.get(key);
        if (images) {
          images.stale = true;
          previous.articleImages.delete(key);
          for (const [key, cache] of images.files) files.set(key, cache);
        }
        for (const dependency of pin?.dependencies ?? []) {
          this.addFile(files, dependency);
          resetGatewayRef(dependency);
        }
      }
      const id = ref?.art.id ?? pin?.artifact ?? (artifactId.test(src) ? src : undefined);
      if (!id || fresh.paths.has(id) || this.gatewayRefs.has(id) || isTaskAssetPath(id)) continue;
      const version = ref?.version.version ?? pin?.version;
      reads.set(JSON.stringify([id, version]), { id, version });
    }
    await Promise.all([...files].map(([key, cache]) => {
      previous.blobs.delete(key);
      if (cache) return this.services.evictFile?.(cache);
    }));
    const loadArtifact = this.host.reloadArtifact ?? this.host.loadArtifact;
    if (!loadArtifact) return fresh;
    await Promise.all([...reads.values()].map(async ({ id, version }) => {
      const artifact = await loadArtifact(id, version, true).catch(error => {
        if (this.services.errorCode(error) !== 'not_found') throw error;
        return null;
      });
      const previous = fresh.byId.get(id);
      if (artifact) {
        const prior = previous?.versions.filter(v => !artifact.versions.some(next => next.version === v.version)) ?? [];
        fresh.byId.set(id, { ...artifact, latest_version: version === undefined ? artifact.latest_version : previous?.latest_version ?? artifact.latest_version,
          versions: [...prior, ...artifact.versions] });
      } else if (previous) {
        fresh.byId.set(id, { ...previous, versions: previous.versions.filter(v => v.version !== (version ?? previous.latest_version)) });
      }
    }));
    return fresh;
  }

  // Drop a version across reloads while keeping each preview's reads separate.
  private blobs = new Map<string, WeakMap<Previews, Promise<Blob>>>();
  private async readFile(url: string, cacheKey?: FileCacheKey) {
    try {
      return await this.services.readFile(url, cacheKey, undefined, !!this.previous);
    } catch (error) {
      const wait = this.services.preparingDelay?.(error);
      if (wait !== undefined) throw new AssetPreparing(wait);
      throw error;
    }
  }

  private fileKey(artifactId: string, version: number) {
    const scope = this.host.cacheScope;
    return {
      key: JSON.stringify([artifactId, version]),
      cache: scope && version > 0 ? { scope, artifactId, version } : undefined,
    };
  }

  private evictionKey(artifactId: string, version: number) {
    const scope = this.host.cacheScope;
    return {
      key: JSON.stringify([artifactId, version]),
      cache: scope ? { scope, artifactId, version } : undefined,
    };
  }

  private addFile(files: Map<string, FileCacheKey | undefined>, src: string) {
    const ref = this.refOfSrc(src);
    if (ref && !ref.version.file) return;
    const pin = ref ? { artifact: ref.art.id, version: ref.version.version } : this.pinOfSrc(src);
    if (pin?.artifact) {
      const { key, cache } = this.evictionKey(pin.artifact, pin.version);
      files.set(key, cache);
      const mime = ref?.version.file?.content_type.split(';')[0]?.trim().toLowerCase();
      const docExt = documentExtension(ref?.art.name ?? '') ?? documentExtension(src);
      const isOffice = (!!docExt && docExt !== '.pdf') || (!!mime && Object.values(OFFICE_TYPES).some(type => type === mime));
      if (isOffice) {
        const pdf = this.evictionKey(`${pin.artifact}:pdf`, pin.version);
        files.set(pdf.key, pdf.cache);
      }
    }
  }

  private blobOf(art: Artifact, version: ArtifactVersion): Promise<Blob> {
    const { key, cache } = this.fileKey(art.id, version.version);
    const versions = (this.previous ?? this).blobs;
    let blobs = versions.get(key);
    if (!blobs) versions.set(key, (blobs = new WeakMap()));
    let value = blobs.get(this);
    if (!value) {
      if (this.previous) blobs.delete(this.previous);
      const bucket = blobs;
      value = this.readFile(version.file!.url, cache).catch(error => {
        if (bucket.get(this) === value) bucket.delete(this);
        throw error;
      });
      blobs.set(this, value);
    }
    return value;
  }

  private resource(art: Artifact, v: ArtifactVersion) {
    const blob = () => v.file
      ? this.blobOf(art, v).then(value => value.type === v.file!.content_type ? value : value.slice(0, value.size, v.file!.content_type))
      : Promise.resolve(new Blob([JSON.stringify(v.content, null, 2)], { type: 'application/json' }));
    return {
      context: async (): Promise<BridgeContext> => {
        const file = v.file ? { data: await (await blob()).arrayBuffer(), contentType: v.file.content_type } : undefined;
        return { artifact: { type: art.type, name: art.name, version: v.version, ...(file ? { file } : { content: v.content }),
          ...(v.pathRef && file && /(?:^application\/json$|\+json$)/.test(file.contentType)
            ? { content: JSON.parse(new TextDecoder().decode(file.data)) } : {}) }, readOnly: !this.host.canSave, locale: this.services.locale, theme: 'light' };
      },
      text: async (field: string) => {
        if (v.file) return (await blob()).text();
        if (isObj(v.content) && typeof v.content[field] === 'string') return v.content[field] as string;
        return typeof v.content === 'string' ? v.content : null;
      },
      json: async () => {
        if (v.file) return JSON.parse(await (await blob()).text()) as unknown;
        return typeof v.content === 'string' ? JSON.parse(v.content) as unknown : v.content;
      },
      blob,
    };
  }

  private textOf(v: ArtifactVersion, field: string) {
    const art = [...this.byId.values()].find(a => a.versions.includes(v))!;
    return this.resource(art, v).text(field);
  }
  private accessOf(v: ArtifactVersion, options: AccessRequest) {
    if (v.asset && v.file && this.services.accessAsset) return () => this.services.accessAsset!(v.file!.url, options);
  }

  private async bundleCandidate(
    version: ArtifactVersion,
    options?: { motion?: boolean; root?: string; dirBundle?: boolean },
  ): Promise<{ url?: string; inlineHtml?: string; meta?: AssetMeta } | undefined> {
    if (version.asset?.layout !== 'manifest') return;
    const access = this.accessOf(version, {
      mode: 'bundle',
      ...(options?.dirBundle ? { dirBundle: true } : {}),
      ...(options?.motion ? { motion: true, ...(options.root ? { root: options.root } : {}) } : {}),
    });
    const candidate = readyCandidate((await access?.())?.candidates ?? []);
    if (candidate?.inline_html !== undefined) {
      return { inlineHtml: candidate.inline_html, meta: candidate.meta };
    }
    const parsed = previewBundleUrl(candidate?.url);
    const url = parsed?.href;
    if (url && candidate && version.file && this.services.headFile && !gatewayPrefixOf(parsed!.pathname)) {
      const [route, suffix] = version.file.url.split('?', 2);
      const query = new URLSearchParams(suffix);
      if (candidate.variant !== query.get('variant')) {
        query.set('variant', candidate.variant);
        query.delete('sha256');
      }
      await this.services.headFile(route + '?' + query).catch(error => {
        const wait = this.services.preparingDelay?.(error);
        if (wait !== undefined) throw new AssetPreparing(wait);
        throw error;
      });
    }
    return url ? { url, meta: candidate?.meta } : undefined;
  }

  private async bundlePage(version: ArtifactVersion, options?: { motion?: boolean; root?: string }) {
    return (await this.bundleCandidate(version, options))?.url;
  }

  private originalBlob(v: ArtifactVersion, entry: EntryInfo) {
    if (!v.file || entry.variants.original?.state !== 'ready') return;
    const [route, suffix] = v.file.url.split('?', 2);
    const query = new URLSearchParams(suffix);
    query.set('variant', 'original');
    if (v.pathRef) query.set('sha256', entry.source.sha256);
    else query.delete('sha256');
    return this.readFile(route + '?' + query);
  }

  private fileOf(art: Artifact, v: ArtifactVersion, name?: string) {
    const entry = entryOf(v.asset);
    const original = entry?.default_variant && entry.default_variant !== 'original' && entry.variants.original?.state === 'ready'
      ? entry : undefined;
    const filename = name ?? withExt(
      v.pathRef?.path.split('/').at(-1) ?? (isTaskAssetRef(art.name) || isProjectRef(art.name) ? fileNameOf(art.name) : art.name),
      original?.source.content_type ?? v.file?.content_type ?? 'application/json',
    );
    return { name: filename, load: async () => {
      const bytes = original && this.originalBlob(v, original);
      return urlOf(await (bytes ?? this.resource(art, v).blob()));
    } };
  }

  protected relative(src: string, owner: string): string {
    if (isProjectRef(src)) {
      const [name, suffix] = splitFileReference(src);
      const proj = projectAssetPath(name);
      if (!proj) return '';
      return this.paths.size || this.gatewayTaskRoute ? `project/${proj}${suffix}` : src;
    }
    if (this.paths.size && src.startsWith('/project/')) {
      const [name, suffix] = splitFileReference(src);
      const proj = projectAssetPath('project:' + name.slice('/project/'.length));
      if (proj && this.paths.has(`project/${proj}`)) return `project/${proj}${suffix}`;
    }
    if (isTaskAssetPath(owner) && (this.paths.has(owner) || !!this.gatewayTaskRoute)) {
      if (/^(?:[a-z][\w+.-]*:|\/|#)/i.test(src)) return '';
      const [name, suffix] = splitFileReference(src);
      const next = relativeFileReference(decodeFilePath(name), owner);
      return isTaskAssetPath(next) && next.split('/')[0] === owner.split('/')[0] ? next + suffix : '';
    }
    if (isAssetRef(src)) return '';
    if (this.byId.has(src) || (this.host.loadArtifact && artifactId.test(src)) || isLegacyAssetRef(src) || /^[a-z][\w+.-]*:/i.test(src)) return src;
    if (isTaskAssetRef(owner)) {
      const resolved = relativeAssetRef(src, owner);
      if (!resolved) return '';
      if (this.shared.card?.assets?.[resolved]) return resolved;
      if (isLegacyAssetRef(owner)) return owner.split('/').slice(0, 2).join('/') + '/' + taskAssetPath(resolved);
      return resolved;
    }
    return this.shared.card?.assets?.[src] ? src : relativeFileReference(src, owner);
  }

  /** The version shown: the one `card.assets` pins, else the latest. */
  private ref(id: string, version?: number): Ref | null {
    const assets = this.shared.card?.assets ?? {};
    const pin = assets[id] ?? Object.values(assets).find(ref => ref.artifact === id);
    const art = this.byId.get(pin?.artifact ?? id);
    const n = version ?? pin?.version ?? art?.latest_version;
    const v = art?.versions.find((x) => x.version === n);
    return art && v ? { art, version: v } : null;
  }

  private gatewayPathOf(src: string): string | undefined {
    if (!this.gatewayTaskRoute) return undefined;
    const [source] = splitFileReference(src);
    if (!source) return undefined;
    const raw = source.endsWith('/') ? source.slice(0, -1) : source;
    if (/^(?:files|board|tools|project)\//.test(raw) && isTaskAssetPath(raw)) {
      return source.endsWith('/') ? `${raw}/index.html` : raw;
    }
    const proj = projectAssetPath(raw);
    if (proj !== null) return source.endsWith('/') ? `project/${proj}/index.html` : `project/${proj}`;
    const file = taskAssetPath(raw);
    if (file !== null) return source.endsWith('/') ? `files/${file}/index.html` : `files/${file}`;
    if (!/^(?:[a-z][\w+.-]*:|\/|#)/i.test(source) && !artifactId.test(source) && this.shared.card?.path) {
      const key = cardAssetPath(raw, this.shared.card.path);
      if (key) return source.endsWith('/') ? `${key}/index.html` : key;
    }
    return undefined;
  }

  private gatewayRef(assetPath: string): Ref {
    let ref = this.gatewayRefs.get(assetPath);
    if (ref) return ref;
    const route = this.gatewayTaskRoute!;
    const ext = assetPath.toLowerCase().match(/(\.[a-z0-9]+)$/)?.[1] ?? '';
    const kind = kindOf(ext);
    const content_type = ext === TSX
      ? 'text/tsx'
      : TYPES[ext] ?? OFFICE_TYPES[ext as keyof typeof OFFICE_TYPES] ?? 'application/octet-stream';
    const query = new URLSearchParams({ path: assetPath });
    const refresh = (this.host.refreshKey ?? 0) > 0 || this.reloadTag > 0
      ? `${this.host.refreshKey ?? 0}-${this.reloadTag}`
      : undefined;
    if (refresh) query.set('r', refresh);
    const file = { url: `${route}/assets/file?${query}`, content_type };
    const maybeMotion = kind === 'html' && (ext === '.html' || ext === '.htm');
    const entry: EntryInfo = {
      source: { sha256: '', size: 0, content_type, local_available: true },
      variants: {
        original: { state: 'ready', size: 0, content_type, ...(maybeMotion ? { meta: { motion_preview: true } } : {}) },
      },
      default_variant: 'original',
    };
    const asset: AssetInfo = kind === 'html'
      ? { layout: 'manifest', entrypoint: assetPath, entries: { [assetPath]: entry } }
      : { layout: 'file', entry };
    const version: ArtifactVersion = {
      version: 0,
      file,
      asset,
      content: null,
      pathRef: { path: assetPath, revision: 0, route },
    };
    const art: Artifact = { id: assetPath, name: assetPath, type: kind, latest_version: 0, versions: [version] };
    ref = { art, version };
    this.gatewayRefs.set(assetPath, ref);
    this.byId.set(assetPath, art);
    return ref;
  }

  private pinOfSrc(src: string) {
    const [source] = splitFileReference(src);
    const assets = this.shared.card?.assets;
    if (this.paths.has(source)) return this.paths.get(source);
    if (this.paths.size) {
      const proj = projectAssetPath(source.endsWith('/') ? source.slice(0, -1) : source);
      if (proj !== null) {
        const key = 'project/' + proj;
        if (!source.endsWith('/')) return this.paths.get(key) ?? assets?.[source];
        const selected = this.paths.get(key + '/index.html') ?? this.paths.get(key + '/index.htm');
        if (selected) return selected;
      }
      const file = taskAssetPath(source.endsWith('/') ? source.slice(0, -1) : source);
      if (file !== null) {
        const key = 'files/' + file;
        if (!source.endsWith('/')) return this.paths.get(key) ?? assets?.[source];
        const selected = this.paths.get(key + '/index.html') ?? this.paths.get(key + '/index.htm');
        if (selected) return selected;
      } else if (!/^(?:[a-z][\w+.-]*:|\/|#)/i.test(source)) {
        const cardPath = this.shared.card?.path ?? '';
        const key = cardAssetPath(source, cardPath);
        if (key && this.paths.has(key)) return this.paths.get(key);
        if (cardPath.startsWith('.archive/')) {
          const archived = relativeFileReference(decodeFilePath(source), 'board/' + cardPath);
          if (isTaskAssetPath(archived) && archived.startsWith('board/') && this.paths.has(archived)) {
            return this.paths.get(archived);
          }
        }
      }
    }
    if (assets && Object.hasOwn(assets, src)) return assets[src];
    if (this.gatewayTaskRoute) {
      const path = this.gatewayPathOf(src);
      if (path && (this.gatewayRefs.has(path) || !this.byId.has(src))) {
        this.gatewayRef(path);
        return { artifact: path, version: 0 };
      }
    }
    if (!isTaskAssetRef(source)) return undefined;
    const file = taskAssetPath(source);
    return file === null || !assets ? undefined : assets[assetRef(file)]
      ?? Object.entries(assets).find(([key]) => taskAssetPath(key) === file)?.[1];
  }

  /** The artifact a body path names, through `card.assets`. */
  refOfSrc(src: string): Ref | null {
    const at = this.pinOfSrc(src);
    return at ? at.artifact ? this.ref(at.artifact, at.version) : null : this.ref(src);
  }

  private artifactReads = new Map<string, Promise<void>>();

  /** Resolve legacy versions only when the current view or its renderer reaches them. */
  async prepare(src: string): Promise<void> {
    const load = this.host.loadArtifact;
    if (!load) return;
    const assets = this.shared.card?.assets ?? {};
    const pin = this.pinOfSrc(src) ?? Object.values(assets).find(ref => ref.artifact === src);
    const id = pin?.artifact ?? (!pin && artifactId.test(src) ? src : undefined);
    if (!id || this.ref(id, pin?.version)) return;
    const key = JSON.stringify([id, pin?.version]);
    let pending = this.artifactReads.get(key);
    if (!pending) {
      pending = load(id, pin?.version).then(found => {
        const versions = this.byId.get(id)?.versions ?? [];
        this.byId.set(id, { ...found, versions: [...versions, ...found.versions.filter(v => !versions.some(old => old.version === v.version))] });
      }).finally(() => this.artifactReads.delete(key));
      this.artifactReads.set(key, pending);
    }
    await pending;
  }

  private async prepareReference(src: string) {
    try {
      await this.prepare(src);
    } catch (error) {
      if (this.services.errorCode(error) !== 'not_found') throw error;
    }
  }

  attachmentOfSrc(src: string, image = false) {
    const pin = this.pinOfSrc(src);
    if (!pin?.artifact) return undefined;
    const ref = this.ref(pin.artifact, pin.version);
    if (!ref || (image && !ref.version.file?.content_type.startsWith('image/'))) return undefined;
    return this.fileOf(ref.art, ref.version, fileNameOf(src));
  }

  private images = new Map<string, InlineImage>();
  private articleImages = new Map<string, ArticleImages>();

  imageOfSrc(src: string): InlineImage | undefined {
    const pin = this.pinOfSrc(src);
    if (!pin && !isTaskAssetRef(src) && !isProjectRef(src)) return;
    return this.inlineImage(src);
  }

  private inlineImage(src: string, article?: ArticleImages): InlineImage {
    const loaders = article?.loaders ?? this.images;
    let image = loaders.get(src);
    if (!image) {
      const pin = this.pinOfSrc(src);
      const id = pin?.artifact;
      const ref = this.refOfSrc(src);
      const lazy = !ref && this.host.loadArtifact && (id || !pin && artifactId.test(src));
      if (article && !article.stale) this.addFile(article.files, src);
      image = ref?.version.file || lazy ? { load: async () => {
        if (lazy) await this.prepare(src);
        const ready = ref ?? this.refOfSrc(src);
        if (!ready?.version.file) throw new Error("Image unavailable");
        if (lazy && article && !article.stale) this.addFile(article.files, src);
        const access = article && this.accessOf(ready.version, { sources: ['local', 'cloud'] });
        if (access) return { access };
        // Legacy metadata can finish loading after its document was refreshed.
        const blob = article?.stale ? this.readFile(ready.version.file.url) : this.blobOf(ready.art, ready.version);
        return { url: urlOf(await blob) };
      } } : { pending: !!id && this.host.status?.(id) === "loading", retry: id ? this.retryOf(id) : undefined };
      loaders.set(src, image);
    }
    return image;
  }

  /** The artifact ids the body reaches, so the rest can be listed after it. */
  referenced(srcs: string[]): Set<string> {
    const ids = new Set<string>();
    const visit = (src: string) => {
      const ref = this.refOfSrc(src);
      if (!ref || ids.has(ref.art.id)) return;
      ids.add(ref.art.id);
      for (const child of innerIds(ref)) visit(this.relative(child, ref.art.name));
    };
    for (const src of srcs) visit(src);
    // 文件形式的分镜无需额外读取就能从同步清单识别其依赖。
    for (const pin of Object.values(this.shared.card?.assets ?? {})) if (pin.artifact) ids.add(pin.artifact);
    return ids;
  }

  unreferenced(srcs: string[]): Artifact[] {
    const used = this.referenced(srcs);
    const inner = new Set(this.shared.artifacts.flatMap((a) => (used.has(a.id) ? [] : innerIdsOf(this.ref(a.id)))));
    return this.shared.artifacts.filter((a) => !used.has(a.id) && !inner.has(a.id));
  }

  missing(src: string, label?: string): MockupView {
    return { src, error: this.services.copy.card.mockup.missing(label || fileNameOf(src)) };
  }

  private retryOf(id: string) {
    return this.host.retry ? () => this.host.retry!(id) : undefined;
  }

  private absent(id: string | undefined, src: string, label?: string): MockupView {
    const status = id ? this.host.status?.(id) : undefined;
    if (status === "loading") return { src, loading: true };
    if (status === "failed" && id) return { src, error: this.services.copy.card.mockup.previewFailed, retry: this.retryOf(id) };
    return this.missing(src, label);
  }

  // One view per path or id, so a re-render never starts a load again.
  private views = new Map<string, MockupView>();
  private once(key: string, make: () => MockupView): MockupView {
    let v = this.views.get(key);
    if (!v) this.views.set(key, (v = make()));
    return v;
  }

  private pathKeyOf(src: string): string | undefined {
    const [source] = splitFileReference(src);
    if (this.paths.has(source)) return source;
    if (!this.paths.size) return undefined;
    const raw = source.endsWith('/') ? source.slice(0, -1) : source;
    const proj = projectAssetPath(raw);
    if (proj !== null) {
      const key = 'project/' + proj;
      if (!source.endsWith('/')) return this.paths.has(key) ? key : undefined;
      return [key + '/index.html', key + '/index.htm'].find(candidate => this.paths.has(candidate));
    }
    const file = taskAssetPath(raw);
    if (file !== null) {
      const key = 'files/' + file;
      if (!source.endsWith('/')) return this.paths.has(key) ? key : undefined;
      return [key + '/index.html', key + '/index.htm'].find(candidate => this.paths.has(candidate));
    }
    if (!/^(?:[a-z][\w+.-]*:|\/|#)/i.test(source)) {
      const key = cardAssetPath(source, this.shared.card?.path ?? '');
      if (key && this.paths.has(key)) return key;
    }
  }

  private bundlePrefixOf(src: string): string | undefined {
    const [source] = splitFileReference(src);
    const trimmed = source.replace(/\/+$/, '');
    if (!trimmed) return undefined;
    const proj = projectAssetPath(trimmed);
    if (proj !== null) return 'project/' + proj;
    const file = taskAssetPath(trimmed);
    if (file !== null) return 'files/' + file;
    if (/^(?:files|board|tools|project)\//.test(trimmed) && isTaskAssetPath(trimmed)) return trimmed;
    if (!/^(?:[a-z][\w+.-]*:|\/|#)/i.test(trimmed)) {
      const key = cardAssetPath(trimmed, this.shared.card?.path ?? '');
      if (key) return key;
    }
  }

  private extractArchiveDependencies(targetPath: string, ref: Ref, text: string): string[] {
    const out: string[] = [];
    const owner = ref.version.pathRef?.path ?? ref.art.name;
    const isRemote = (src: string) => /^(?:[a-z][\w+.-]*:|\/\/|\/|#)/i.test(src) && !isTaskAssetRef(src) && !isProjectRef(src);
    const resolveDep = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed || isRemote(trimmed)) return;
      const [clean] = splitFileReference(trimmed);
      if (!clean || clean.endsWith('/')) return;
      if (isTaskAssetRef(clean) || isProjectRef(clean)) {
        out.push(clean);
        return;
      }
      const rel = this.relative(clean, owner);
      if (rel) out.push(rel);
    };

    if (ref.art.type === 'markdown') {
      for (const { src } of this.fileReferences(manifestOf('markdown'), text, ref.art, ref.version)) {
        resolveDep(src);
      }
      return out;
    }

    if (ref.art.type === 'html' && /\.html?$/i.test(targetPath)) {
      for (const { src } of this.fileReferences(manifestOf('html'), text, ref.art, ref.version)) {
        resolveDep(src);
      }
      for (const tag of htmlTags(text)) {
        const mount = tag.attributes.get('data-composition-src');
        if (mount) resolveDep(htmlValue(mount.src));
        const grading = tag.attributes.get('data-color-grading');
        if (grading) {
          const raw = htmlValue(grading.src).trim();
          if (raw.startsWith('{')) {
            try {
              const parsed = JSON.parse(raw) as { lut?: unknown };
              if (typeof parsed.lut === 'string') resolveDep(parsed.lut);
              else if (parsed.lut && typeof parsed.lut === 'object' && typeof (parsed.lut as { src?: unknown }).src === 'string') {
                resolveDep((parsed.lut as { src: string }).src);
              }
            } catch { /* ignore invalid JSON */ }
          }
        }
        if (tag.name === 'object') {
          const data = tag.attributes.get('data')?.src;
          if (data) resolveDep(htmlValue(data));
        }
        if (tag.name === 'script' && tag.attributes.get('type')?.src.trim().toLowerCase() === 'importmap') {
          try {
            const parsed = JSON.parse(text.slice(tag.contentStart, tag.contentEnd)) as { imports?: unknown; scopes?: unknown };
            const collect = (map: unknown) => {
              if (!map || typeof map !== 'object' || Array.isArray(map)) return;
              for (const value of Object.values(map)) if (typeof value === 'string') resolveDep(value);
            };
            collect(parsed.imports);
            if (parsed.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)) {
              for (const scope of Object.values(parsed.scopes)) collect(scope);
            }
          } catch { /* ignore invalid importmap */ }
        }
      }
      return out;
    }

    if (/\.css$/i.test(targetPath)) {
      for (const { src } of this.fileReferences(fileManifest('asset', targetPath), text, ref.art, ref.version)) {
        resolveDep(src);
      }
    }
    return out;
  }

  async archiveFiles(sources: readonly string[], options: ArchiveOptions = {}): Promise<ArchiveResult> {
    const MAX_ARCHIVE_FILES = 2048;
    const uniqueSources = [...new Set(sources.filter(Boolean))];
    const uniqueBundles = [...new Set((options.bundles ?? []).filter(Boolean))];
    const manifestEntries = this.shared.card?.pathAssets?.entries;
    const excludedKeys = new Set<string>();
    const excludedRefs = new Set<string>();
    for (const raw of options.exclude ?? []) {
      if (!raw) continue;
      const key = this.pathKeyOf(raw) ?? this.gatewayPathOf(raw);
      if (key) excludedKeys.add(key);
      const ref = this.refOfSrc(raw);
      if (ref) excludedRefs.add(`${ref.art.id}@${ref.version.version}`);
    }
    if (this.host.loadArtifact) {
      await Promise.all([...new Set([...uniqueSources, ...uniqueBundles])].map(src => this.prepareReference(src)));
    }

    type ArchiveTarget = { key: string; path: string; isPathAsset: boolean; ref: Ref; discoverDeps: boolean };
    const targets: ArchiveTarget[] = [];
    const visitedKeys = new Set<string>();
    const visitedRefs = new Set<string>();
    const missingSet = new Set<string>();
    const liveBundles = new Set<string>();

    const visitPathKey = (key: string) => {
      if (excludedKeys.has(key) || visitedKeys.has(key) || targets.length >= MAX_ARCHIVE_FILES) return;
      visitedKeys.add(key);
      const entry = manifestEntries?.[key];
      if (!entry?.source) {
        missingSet.add(key);
        return;
      }
      const ref = this.ref(key);
      if (!ref) {
        missingSet.add(key);
        return;
      }
      const refKey = `${ref.art.id}@${ref.version.version}`;
      if (excludedRefs.has(refKey) || visitedRefs.has(refKey)) return;
      visitedRefs.add(refKey);
      targets.push({ key, path: key, isPathAsset: true, ref, discoverDeps: false });
      for (const child of entry.preview_scope?.paths ?? []) visitPathKey(child);
      for (const dep of entry.dependencies ?? []) visitPathKey(dep);
    };

    const visitSource = (src: string, recordMissing = true) => {
      if (targets.length >= MAX_ARCHIVE_FILES) return;
      const [clean] = splitFileReference(src);
      if (!clean) return;
      if (this.paths.size && manifestEntries) {
        const key = this.pathKeyOf(clean);
        if (key) {
          visitPathKey(key);
          return;
        }
        if (clean.endsWith('/')) {
          const prefix = this.bundlePrefixOf(clean);
          if (prefix) {
            const matched = Object.keys(manifestEntries).filter(path => path.startsWith(prefix + '/')).sort();
            if (matched.length) {
              for (const path of matched) visitPathKey(path);
              return;
            }
          }
        }
      }
      if (!manifestEntries && this.gatewayTaskRoute && clean.endsWith('/')) {
        const prefix = this.bundlePrefixOf(clean);
        if (prefix) {
          liveBundles.add(prefix);
          return;
        }
      }
      const gatewayKey = !manifestEntries && this.gatewayTaskRoute ? this.gatewayPathOf(clean) : undefined;
      if (gatewayKey && excludedKeys.has(gatewayKey)) return;
      const ref = this.refOfSrc(clean);
      if (!ref) {
        if (recordMissing && !excludedKeys.has(clean)) missingSet.add(clean);
        return;
      }
      const refKey = `${ref.art.id}@${ref.version.version}`;
      if (excludedRefs.has(refKey) || visitedRefs.has(refKey)) return;
      visitedRefs.add(refKey);
      const pathRef = ref.version.pathRef?.path;
      const entry = entryOf(ref.version.asset);
      const contentType = entry?.variants.original?.state === 'ready'
        ? entry.source.content_type
        : ref.version.file?.content_type ?? 'application/json';
      const fallbackPath = projectAssetPath(clean) ?? taskAssetPath(clean)
        ?? withExt(isTaskAssetRef(ref.art.name) || isProjectRef(ref.art.name) ? fileNameOf(ref.art.name) : ref.art.name, contentType);
      const targetPath = pathRef ?? fallbackPath;
      targets.push({
        key: refKey,
        path: targetPath,
        isPathAsset: !!pathRef,
        ref,
        discoverDeps: !manifestEntries && !!this.gatewayTaskRoute,
      });
      const pin = this.pinOfSrc(clean);
      for (const dep of pin?.dependencies ?? []) visitSource(dep, recordMissing);
    };

    for (const src of uniqueSources) visitSource(src);
    if (manifestEntries) {
      for (const bundle of uniqueBundles) {
        const prefix = this.bundlePrefixOf(bundle);
        if (!prefix) continue;
        const hasIndex = [prefix + '/index.html', prefix + '/index.htm'].some(path => visitedKeys.has(path));
        const matched = Object.keys(manifestEntries).filter(path => path.startsWith(prefix + '/')).sort();
        if (matched.length) {
          for (const path of matched) visitPathKey(path);
        } else if (!hasIndex) {
          missingSet.add(bundle);
        }
      }
    } else if (this.gatewayTaskRoute) {
      for (const bundle of uniqueBundles) {
        const prefix = this.bundlePrefixOf(bundle);
        if (prefix) liveBundles.add(prefix);
      }
      if (liveBundles.size) {
        await Promise.all([...liveBundles].map(async (prefix) => {
          const listed = this.services.listBundleFiles
            ? await this.services.listBundleFiles(this.gatewayTaskRoute!, prefix).catch(() => null)
            : null;
          if (listed && listed.length) {
            for (const path of listed) visitSource(path);
            return;
          }
          const hasEntry = [prefix + '/index.html', prefix + '/index.htm'].some(candidate =>
            targets.some(t => t.path === candidate));
          if (!hasEntry) visitSource(prefix + '/index.html');
        }));
      }
    }

    let done = 0;
    const loaded: ({ target: ArchiveTarget; blob: Blob } | null)[] = [];
    const preparing: string[] = [];
    const missing = [...missingSet];

    const readOne = async (target: ArchiveTarget) => {
      const { ref } = target;
      const entry = entryOf(ref.version.asset);
      const original = entry?.default_variant && entry.default_variant !== 'original' && entry.variants.original?.state === 'ready'
        ? entry : undefined;
      const bytes = original && this.originalBlob(ref.version, original);
      const blob = await (bytes ?? this.resource(ref.art, ref.version).blob());
      if (target.discoverDeps && blob.size > 0 && blob.size <= TEXT_LIMIT) {
        const isHtml = ref.art.type === 'html' && /\.html?$/i.test(target.path);
        const isCss = /\.css$/i.test(target.path);
        const isMarkdown = ref.art.type === 'markdown';
        if (isHtml || isCss || isMarkdown) {
          const text = await blob.text();
          for (const dep of this.extractArchiveDependencies(target.path, ref, text)) {
            visitSource(dep, false);
          }
        }
      }
      return { target, blob };
    };

    const maxWorkers = 4;
    let next = 0;
    let active = 0;
    await new Promise<void>((resolve) => {
      const pump = () => {
        while (active < maxWorkers && next < targets.length) {
          const index = next++;
          const target = targets[index]!;
          loaded[index] = null;
          active++;
          void readOne(target)
            .then((item) => {
              loaded[index] = item;
            })
            .catch((error) => {
              if (error instanceof AssetPreparing) preparing.push(target.path);
              else missing.push(target.path);
            })
            .finally(() => {
              done++;
              active--;
              options.onProgress?.(done, targets.length);
              pump();
            });
        }
        if (active === 0 && next >= targets.length) resolve();
      };
      pump();
    });

    const ordered = loaded.filter((item): item is { target: ArchiveTarget; blob: Blob } => item !== null);
    // Strip the deepest shared directory prefix across path assets while preserving bundle-relative paths.
    const pathDirs = ordered.filter(({ target }) => target.isPathAsset).map(({ target }) => target.path.split('/').slice(0, -1));
    let commonPrefix: string[] = [];
    if (pathDirs.length) {
      commonPrefix = [...pathDirs[0]!];
      for (const dirs of pathDirs.slice(1)) {
        let len = 0;
        while (len < commonPrefix.length && len < dirs.length && commonPrefix[len] === dirs[len]) len++;
        commonPrefix.length = len;
      }
    }

    const files: ArchiveEntry[] = ordered.map(({ target, blob }) => {
      const rel = target.isPathAsset && commonPrefix.length
        ? target.path.split('/').slice(commonPrefix.length).join('/')
        : target.path;
      return { path: rel || fileNameOf(target.path), blob };
    });

    return {
      files,
      missing,
      preparing,
    };
  }

  /** What a body path draws as. */
  viewOfSrc(src: string, label?: string, frame?: PreviewFrame, bundle?: string): MockupView {
    frame = parsePreviewFrame(frame);
    return this.once(`src:${src}:${frame ?? ""}:${bundle ?? ""}`, () => {
      const why = this.pinOfSrc(src)?.error;
      const ref = this.refOfSrc(src);
      const view = ref ? this.viewOf(ref, src, frame, bundle)
        : why ? { src, error: this.services.copy.card.mockup.undrawn(label || fileNameOf(src), why) }
        : this.absent(this.pinOfSrc(src)?.artifact, src, label);
      return { ...view, notice: ref ? why : undefined, reload: async () => (await this.reload([src])).viewOfSrc(src, label, frame, bundle) };
    });
  }

  viewOfStoryboard(src: string, label?: string): MockupView {
    return this.once(`storyboard:${src}`, () => {
      if (!taskAssetPath(src) || !storyboardExtension(src)) return { src, error: storyboardMigration };
      const ordinary = this.viewOfSrc(src, label);
      if (ordinary.error !== undefined) return ordinary;
      return {
        ...ordinary,
        download: undefined,
        deferred: undefined,
        storyboard: async () => {
          await this.prepareReference(src);
          const ref = this.refOfSrc(src);
          if (!ref) throw new Error(this.services.copy.card.mockup.previewFailed);
          return this.storyboard(ref);
        },
        reload: async () => (await this.reload([src])).viewOfStoryboard(src, label),
      };
    });
  }

  private overlays = new Map<string, LoadVideoOverlay>();

  videoOverlayOfSrc(src: string | undefined): LoadVideoOverlay | undefined {
    if (!src) return;
    const ref = this.refOfSrc(src);
    if (ref?.art.type !== 'html') return;
    let load = this.overlays.get(src);
    if (!load) {
      const { art, version } = ref;
      let page: Promise<VideoOverlayFile | null> | undefined;
      load = () => page ??= (async () => {
        const text = await this.resource(art, version).text('html');
        if (text === null) return null;
        const references = this.fileReferences(manifestOf('html'), text, art, version, true);
        let base: URL | null = null;
        if (overlayHasNonAudioSubresources(text)) {
          try {
            base = previewBundleUrl(await this.bundlePage(version));
          } catch (error) {
            if (this.services.errorCode(error) !== 'sandbox_cookie_blocked') throw error;
          }
        }
        const html = base ? prependToHead(text, bundleBaseTag(base)) : text;
        const readers = new Map<string, OverlayAudioRead>();
        const audio = new Map<string, OverlayAudioRead>();
        const assets = this.shared.card?.assets ?? {};
        for (const { src, overlayAudio } of references) {
          if (!overlayAudio || audio.has(src)) continue;
          const path = splitFileReference(src)[0];
          const key = this.byId.has(path) || isTaskAssetRef(art.name) || isTaskAssetPath(art.name) ? this.relative(path, art.name)
            : relativeFileReference(decodeFilePath(path), art.name);
          if (this.host.loadArtifact) await this.prepareReference(key);
          const pin = this.pinOfSrc(key) ?? Object.values(assets).find(ref => ref.artifact === key);
          if (!pin?.artifact) continue;
          const file = this.ref(pin.artifact, pin.version)?.version.file;
          if (!file?.content_type.startsWith('audio/')) continue;
          let read = readers.get(file.url);
          if (!read) {
            read = async signal => (await this.services.readFile(file.url, undefined, signal, !!this.previous)).arrayBuffer();
            readers.set(file.url, read);
          }
          audio.set(src, read);
        }
        return { html, audioOfSrc: (source: string) => audio.get(source) };
      })().catch(error => { page = undefined; throw error; });
      this.overlays.set(src, load);
    }
    return load;
  }

  captionsOfSrc(src: string): CaptionFile {
    const pin = this.pinOfSrc(src);
    const ref = this.refOfSrc(src);
    if (!ref?.version.file) return pin?.artifact ? {
      src, loading: this.host.status?.(pin.artifact) === 'loading' ? true : undefined, retry: this.retryOf(pin.artifact),
    } : { src };
    const { art, version } = ref;
    return {
      src,
      download: this.fileOf(art, version, fileNameOf(src)),
      load: () => this.blobOf(art, version).then(blob => blob.text()).then(parseCues),
    };
  }

  private shots = new Map<string, LoadVideoShots>();

  videoShotsOfSrc(src: string): LoadVideoShots {
    let load = this.shots.get(src);
    if (!load) {
      load = async () => {
        const ref = this.refOfSrc(src);
        if (!ref) return null;
        const { art, version } = ref;
        const resource = this.resource(art, version);
        const text = Array.isArray(version.content) ? null : await resource.text('shots');
        try {
          const data = text === null && Array.isArray(version.content) ? version.content
            : readShotList(text ?? '', src, this.services.readYaml);
          return validateShotList(data).shots ?? null;
        } catch {
          return null;
        }
      };
      this.shots.set(src, load);
    }
    return load;
  }

  viewOfArtifact(id: string): MockupView {
    return this.once(`id:${id}`, () => {
      const ref = this.ref(id);
      const view = ref ? this.viewOf(ref, ref.art.name) : this.absent(id, id);
      return { ...view, reload: async () => (await this.reload([id])).viewOfArtifact(id) };
    });
  }

  private viewOf(ref: Ref, src: string, frame?: PreviewFrame, bundle?: string): MockupView {
    const view = this.drawOf(ref, src, frame, bundle);
    if (view.component || view.error !== undefined) return view;
    const cleanSrc = splitFileReference(src)[0];
    const pathEntry = ref.version.pathRef ? this.shared.card?.pathAssets?.entries[ref.version.pathRef.path] : undefined;
    const manifestBundle = pathEntry?.source && pathEntry.source.meta?.native_bundle === true ? pathEntry.preview_scope?.prefix : undefined;
    const bundleDir = bundle || (cleanSrc.endsWith('/') ? cleanSrc : manifestBundle ? manifestBundle + '/' : undefined);
    const archive = bundleDir ? {
      fallbackName: fileNameOf(bundleDir.replace(/\/+$/, '')) || fileNameOf(ref.art.name) || 'bundle',
      load: (onProgress?: (done: number, total: number) => void) =>
        this.archiveFiles([src], { bundles: [bundleDir], onProgress }),
    } : undefined;
    return {
      ...view,
      download: view.document?.file ?? view.delimited?.file ?? view.model?.file ?? this.fileOf(ref.art, ref.version),
      ...(archive && { archive }),
    };
  }

  private pageKey(art: Artifact, version: ArtifactVersion) {
    const entries = this.shared.card?.pathAssets?.entries;
    const path = version.pathRef?.path;
    const entry = path ? entries?.[path] : undefined;
    if (!path || !entry?.source) return JSON.stringify([this.host.cacheScope, art.id, version.version, this.host.refreshKey ?? 0]);

    // The manifest revision advances for every file. A page only depends on the files in its scope.
    const scope = entry.preview_scope;
    const files = [...new Set([path, ...(scope?.paths ?? [])])].sort().map(name => {
      const file = entries?.[name];
      if (!file?.source) return [name, file?.error];
      const variant = file.default_variant ?? 'original';
      const selected = file.variants[variant];
      return [name, selected?.sha256 ?? file.source.sha256, selected?.content_type ?? file.source.content_type];
    });
    return JSON.stringify([this.host.cacheScope, art.id, scope?.prefix, files]);
  }

  private drawOf({ art, version: v }: Ref, src: string, requestedFrame?: PreviewFrame, bundleAttr?: string): MockupView {
    const failed = (): Drawn => ({ src, error: this.services.copy.card.mockup.previewFailed });
    if (art.type.startsWith("@")) return { src, component: this.componentOf(art, v) };
    const resource = this.resource(art, v);
    switch (art.type) {
      case "html": {
        const entry = entryOf(v.asset);
        const variant = entry?.default_variant ?? 'original';
        const isDirBundle = splitFileReference(src)[0].endsWith('/');
        const isUnmanifestGateway = !this.paths.size && !!this.gatewayTaskRoute && v.version === 0;
        const nativeBundle = entry?.source.meta?.native_bundle === true || ((isDirBundle || !!bundleAttr) && !!this.gatewayTaskRoute);
        const size = canvasSize(entry?.variants[variant]?.meta?.canvas_size)
          ?? (variant === 'original' && /^text\/html\b/i.test(entry?.source.content_type ?? '') ? canvasSize(entry?.source.meta?.canvas_size) : undefined);
        const frame = !size && (frameWeb(src, requestedFrame) || ((nativeBundle || isDirBundle) && frameWeb(v.pathRef?.path ?? art.name, requestedFrame))) ? requestedFrame : undefined;
        const motion = frame === 'motion';
        const hasMotionPreview = entry?.variants[variant]?.meta?.motion_preview === true;
        const initialFrame = motion && entry && !hasMotionPreview ? undefined : frame;
        const motionSize = motion && hasMotionPreview ? hyperframeMetaSize(entry?.variants[variant]?.meta?.motion_size) : undefined;
        const canHaveLegacy = variant === 'preview' && !entry?.variants[variant]?.meta?.rendered_page;
        return {
          src,
          canvasSize: size,
          frame: initialFrame,
          motionSize,
          ...(nativeBundle && { nativeBundle: true }),
          deferred: {
            screen: true,
            pageKey: JSON.stringify([this.pageKey(art, v), frame, bundleAttr ?? '']),
            load: async () => {
              const legacyText = !motion && canHaveLegacy ? await resource.text("html") : null;
              const legacyDevice = legacyText ? legacyDevicePreview(legacyText) : undefined;
              if (legacyDevice) return { src, doc: legacyDevice.desktop, scripts: true, legacyDevice, frame: frame ?? 'responsive' };
              const pathEntry = v.pathRef ? this.shared.card?.pathAssets?.entries[v.pathRef.path] : undefined;
              const scopePrefix = pathEntry?.source
                ? pathEntry.preview_scope?.prefix
                : bundleAttr ? this.bundlePrefixOf(bundleAttr) : undefined;
              const loadBundle = async (
                targetVersion: ArtifactVersion,
                targetResource: ReturnType<Previews['resource']>,
                targetMotion: boolean,
              ): Promise<{ bundle: Awaited<ReturnType<Previews['bundleCandidate']>>; activeMotion: boolean; activeResource: ReturnType<Previews['resource']> }> => {
                const motionRoot = targetMotion && hasMotionPreview ? motionRootFor(targetVersion.pathRef?.path, scopePrefix) : undefined;
                try {
                  const bundle = await this.bundleCandidate(targetVersion, {
                    ...(isDirBundle || bundleAttr ? { dirBundle: true } : {}),
                    ...(targetMotion && hasMotionPreview ? { motion: true, root: motionRoot } : {}),
                  });
                  return { bundle, activeMotion: targetMotion, activeResource: targetResource };
                } catch (error) {
                  if (isUnmanifestGateway) {
                    const code = this.services.errorCode(error);
                    if (isDirBundle && targetVersion.pathRef?.path.endsWith('/index.html') && code === 'asset_not_found') {
                      const htmRef = this.gatewayRef(targetVersion.pathRef.path.slice(0, -1));
                      return loadBundle(htmRef.version, this.resource(htmRef.art, htmRef.version), targetMotion);
                    }
                    if (targetMotion && hasMotionPreview && code === 'motion_compile_failed') {
                      const rawHtml = await targetResource.text("html").catch(() => null);
                      if (rawHtml !== null && !hasHyperframeRoot(rawHtml)) {
                        return loadBundle(targetVersion, targetResource, false);
                      }
                    }
                  }
                  throw error;
                }
              };
              const { bundle, activeMotion, activeResource } = await loadBundle(v, resource, motion);
              if (bundle?.inlineHtml !== undefined) {
                const resolvedCanvas = size ?? canvasSize(bundle.meta?.canvas_size) ?? previewCanvasSize(bundle.inlineHtml);
                return { src, doc: bundle.inlineHtml, scripts: true, canvasSize: resolvedCanvas, frame: resolvedCanvas || motion ? undefined : frame, ...(nativeBundle && { nativeBundle: true }) };
              }
              const page = bundle?.url;
              if (v.asset?.layout === 'manifest' && !page) return failed();
              const parsedPage = previewBundleUrl(page);
              const gatewayPrefix = parsedPage ? gatewayPrefixOf(parsedPage.pathname) : undefined;
              const resolvedCanvas = size ?? canvasSize(bundle?.meta?.canvas_size);
              const resolvedMotionSize = motionSize ?? hyperframeMetaSize(bundle?.meta?.motion_size);
              const asPage = () => ({ src, page, scripts: true, canvasSize: resolvedCanvas, frame: resolvedCanvas || motion ? undefined : frame, ...(nativeBundle && { nativeBundle: true }) });
              if (page && !activeMotion) return asPage();
              if (activeMotion && hasMotionPreview && page && gatewayPrefix) {
                return { src, page, scripts: true, frame, motionSize: resolvedMotionSize, ...(nativeBundle && { nativeBundle: true }) };
              }
              const text = legacyText ?? await activeResource.text("html");
              if (text === null) return failed();
              const canvas = resolvedCanvas ?? previewCanvasSize(text);
              if (activeMotion && !canvas) {
                if (hasMotionPreview) {
                  const bundleBase = parsedPage && scopePrefix
                    ? `${parsedPage.origin}${gatewayPrefix ?? ''}/${scopePrefix.split('/').map(encodeURIComponent).join('/')}/`
                    : page;
                  return { src, doc: text, scripts: true, frame, bundleBase, motionSize: resolvedMotionSize ?? hyperframeSize(text), ...(nativeBundle && { nativeBundle: true }) };
                }
                if (hasHyperframeRoot(text)) return failed();
              }
              return page ? asPage() : { src, doc: text, scripts: true, canvasSize: canvas, frame: canvas || motion ? undefined : frame, ...(nativeBundle && { nativeBundle: true }) };
            },
          },
        };
      }
      case "image":
      case "video": {
        if (!v.file) return this.missing(src, art.name);
        const mediaAccess = this.accessOf(v, { sources: ['local','cloud'] });
        const kind = v.file.content_type.startsWith('audio/') ? 'audio' : 'video';
        if (mediaAccess) return {
          src, deferred: { screen: false, load: async () => art.type === 'image'
            ? { src, imageAccess: mediaAccess } : { src, mediaAccess: { kind, load: mediaAccess } } },
        };
        return {
          src,
          deferred: {
            screen: false,
            load: async () => {
              const href = urlOf(await resource.blob());
              if (art.type === "image") return { src, image: href };
              return { src, media: { kind: v.file!.content_type.startsWith("audio/") ? "audio" : "video", href } };
            },
          },
        };
      }
      case "markdown":
        return {
          src,
          deferred: {
            screen: false,
            load: async () => {
              const groups = (this.previous ?? this).articleImages;
              const key = this.fileKey(art.id, v.version).key;
              let images = groups.get(key);
              if (!images) groups.set(key, (images = { files: new Map(), loaders: new Map(), stale: false }));
              const text = await resource.text("markdown");
              if (text === null) return failed();
              const sourceOf = (path: string) => {
                if (/^(?:[a-z][\w+.-]*:|\/|#)/i.test(path) && !isTaskAssetRef(path) && !isProjectRef(path)) return;
                return isTaskAssetRef(path) || isProjectRef(path) ? path : this.relative(path, art.name);
              };
              for (const { src } of this.fileReferences(manifestOf(art.type), text, art, v)) {
                const source = sourceOf(src);
                if (source && !images.stale) this.addFile(images.files, source);
              }
              const image = (path: string) => {
                const source = sourceOf(path);
                return source === undefined ? undefined : this.inlineImage(source, images);
              };
              const href = urlOf(new Blob([text], { type: "text/markdown" }));
              return { src, article: { text, href, image } };
            },
          },
        };
      case "compare":
        return { src, compare: { label: src, aLabel: '', bLabel: '', load: async () => {
          const data = await resource.json();
          if (!isObj(data)) throw new Error(this.services.copy.card.mockup.previewFailed);
          return this.compareOf(data, src, v.pathRef?.path ?? src).load();
        } } };
      default: {
        const file = v.file;
        const documentName = [art.name, src].find(documentExtension);
        const mime = file?.content_type.split(';')[0]!.trim().toLowerCase();
        if (file && (documentName || mime === PDF || Object.values(OFFICE_TYPES).some(type => type === mime))) {
          const native = mime === PDF || documentExtension(documentName ?? '') === ".pdf";
          const name = fileNameOf(documentName ?? withExt(art.name, mime!));
          const entry = v.asset?.layout === 'file' ? v.asset.entry : undefined;
          const converted = !native && entry?.default_variant && entry.variants[entry.default_variant]?.content_type === PDF;
          const onDemandPdf = !native && !converted && !!v.pathRef && file.url.startsWith('/v1/tasks/');
          const load = converted || native
            ? () => this.blobOf(art, v)
            : onDemandPdf
              ? () => {
                  const [route, suffix] = file.url.split('?', 2);
                  const query = new URLSearchParams(suffix);
                  query.set('view', 'pdf');
                  const { cache } = this.fileKey(`${art.id}:pdf`, v.version);
                  return this.readFile(`${route}?${query}`, cache);
                }
              : null;
          return { src, document: { file: this.fileOf(art, v, name), load } };
        }
        const model = modelOf(src) ?? modelOf(art.name);
        if (file && (model || mime === GLB)) {
          const name = fileNameOf(model?.name ?? withExt(art.name, GLB));
          const format = model?.format ?? "glb";
          return { src, model: { file: this.fileOf(art, v, name), format, load: () => this.blobOf(art, v) } };
        }
        if (file && [src, art.name].some(workbookExtension)) {
          return { src, workbook: { file: this.fileOf(art, v), load: () => this.blobOf(art, v) } };
        }
        const delimited = delimitedOf(art.name) ?? delimitedOf(fileNameOf(src));
        if (file && delimited) {
          return { src, delimited: {
            file: this.fileOf(art, v, delimited.name),
            delimiter: delimited.delimiter,
            load: async () => {
              const blob = await this.blobOf(art, v);
              if (blob.size > 3 * TEXT_LIMIT + 3) return { text: null };
              const data = await blob.arrayBuffer();
              const [first, second] = new Uint8Array(data, 0, Math.min(2, data.byteLength));
              const encoding = first === 0xff && second === 0xfe ? "utf-16le"
                : first === 0xfe && second === 0xff ? "utf-16be" : "utf-8";
              try {
                const text = new TextDecoder(encoding, { fatal: true }).decode(data);
                return { text: text.length <= TEXT_LIMIT ? text : null };
              } catch {
                return { error: "encoding" };
              }
            },
          } };
        }
        const lang = textLang(src, art.name, v.file?.content_type);
        if (lang === null) return { src, file: this.fileOf(art, v) };
        return {
          src,
          deferred: {
            screen: false,
            load: async () => {
              const text = (await resource.text("")) ?? JSON.stringify(v.content, null, 2);
              if (text.length > TEXT_LIMIT) return { src, file: this.fileOf(art, v) };
              return { src, code: { text, lang, href: urlOf(new Blob([text], { type: "text/plain" })) } };
            },
          },
        };
      }
    }
  }

  /** Framed when a component is pinned and still published; the file to download otherwise. */
  private componentOf(art: Artifact, v: ArtifactVersion): ComponentSpec {
    const pin = v.component;
    const { component, canSave, saved } = this.host;
    let schema: unknown = null;
    return {
      file: this.fileOf(art, v),
      load: async () => {
        if (!pin || !component) throw new Error("no component");
        const [meta, context] = await Promise.all([component(art, v), this.resource(art, v).context()]);
        schema = meta.schema;
        const files = await this.filesOf({ name: art.name, types: [art.type], references: meta.references }, context.artifact.content, art, v);
        return { url: meta.url, context: files.size ? { ...context, files: await this.contents(files) } : context };
      },
      save: canSave
        ? async (content) => {
            const t = this.services.copy.card.save;
            let text: string | undefined;
            try {
              text = JSON.stringify(content);
            } catch {
              /* unserializable: refused below */
            }
            if (text === undefined) throw new Error(t.invalid);
            if (new TextEncoder().encode(text).length > SAVE_LIMIT) throw new Error(t.tooLarge);
            if (schemaProblem(schema, JSON.parse(text))) throw new Error(t.invalid);
            try {
              const decoded = JSON.parse(text);
              const made = await this.services.saveVersion(art.id, decoded);
              saved();
              return { version: made.version };
            } catch (e) {
              const code = this.services.errorCode(e);
              throw new Error(
                code === "conflict" ? t.closed
                : code === "owner_only" || code === "not_found" || code === "unauthenticated" ? t.refused
                : code === "payload_too_large" ? t.tooLarge
                : code === "bad_request" ? t.invalid
                : code === "offline" ? t.offline
                : t.failed,
              );
            }
          }
        : null,
    };
  }

  private async side(ref: Ref): Promise<CompareSide | null> {
    const view = this.viewOf(ref, ref.art.name);
    if (view.deferred) {
      const drawn = await view.deferred.load();
      if (!drawn.mediaAccess && !drawn.imageAccess) return { ...drawn, download: view.download, ...(view.archive && { archive: view.archive }) };
      const access = this.accessOf(ref.version, { sources: ['cloud'] });
      const candidates = (await access?.())?.candidates ?? [];
      const readyList = readyCandidates(candidates);
      if (!readyList.length) return null;
      const [ready, ...rest] = readyList;
      const fallbacks = [...new Set(rest.map(c => c.url).filter(url => url !== ready!.url))];
      if (drawn.mediaAccess) {
        await this.services.headFile?.(ready!.url);
        return {
          src: drawn.src,
          media: {
            kind: drawn.mediaAccess.kind,
            href: ready!.url,
            ...(fallbacks.length ? { fallbacks } : {}),
          },
          download: view.download,
        };
      }
      let lastError: unknown;
      for (const candidate of readyList) {
        try {
          const image = await this.readFile(candidate.url);
          return { src: drawn.src, image: urlOf(image), download: view.download };
        } catch (error) {
          lastError = error;
          if (this.services.errorCode(error) === 'runner_offline') break;
        }
      }
      throw lastError;
    }
    return view;
  }

  /** What an arrangement holds at `src`: the view an Asset would draw, or the note refusing nesting. */
  private arranged(src: string, nest: string[], frame?: PreviewFrame): MockupView {
    const type = this.refOfSrc(src)?.art.type;
    return type && nest.includes(type) ? { src, error: this.services.copy.card.compare.nested } : this.viewOfSrc(src, undefined, frame);
  }

  private compareOf(c: Record<string, unknown>, src: string, owner: string): CompareSpec {
    const s = (k: string) => (typeof c[k] === "string" ? (c[k] as string) : "");
    return this.compare({ a: s("a"), b: s("b"), shots: c.shots, label: s("label") || src, aLabel: s("a-label") || s("a_label") || s("aLabel"), bLabel: s("b-label") || s("b_label") || s("bLabel") }, (x) => this.relative(x, owner));
  }

  /** A `<Compare>` tag's sides, by body path. */
  compareOfTag(tag: { a: string; b: string; shots: string; label: string; aLabel: string; bLabel: string; frame?: PreviewFrame }): CompareSpec {
    return this.once(`cmp:${JSON.stringify(tag)}`, () => ({ src: tag.a, compare: this.compare(tag, path => path) })).compare!;
  }

  private compare(
    t: { a: string; b: string; shots: unknown; label: string; aLabel: string; bLabel: string; frame?: PreviewFrame },
    srcOf: (x: string) => string,
  ): CompareSpec {
    const aSrc = srcOf(t.a);
    const bSrc = srcOf(t.b);
    const names = [aSrc, bSrc];
    const requested = parsePreviewFrame(t.frame);
    const isWebSide = (src: string) => frameWeb(src, requested)
      || (splitFileReference(src)[0].endsWith('/') && frameWeb(this.refOfSrc(src)?.version.pathRef?.path ?? '', requested));
    const frame = (!t.shots || requested === 'motion') && names.some(isWebSide) && names.every(src =>
      isWebSide(src) || (requested === 'motion' ? frameVideo(src) : frameScreenshot(src)))
      ? requested : undefined;
    const motion = frame === 'motion';
    let motionAspect: MotionAspect | undefined;
    if (motion) {
      for (const src of names) {
        const entry = entryOf(this.refOfSrc(src)?.version.asset);
        const variant = entry?.default_variant ?? 'original';
        if (entry?.variants[variant]?.meta?.motion_preview !== true) continue;
        const aspect = motionAspectForSize(hyperframeMetaSize(entry.variants[variant]?.meta?.motion_size));
        if (aspect) {
          motionAspect = aspect;
          break;
        }
      }
    }
    return {
      label: t.label,
      aLabel: t.aLabel,
      bLabel: t.bLabel,
      ...(motion && { motion: true }),
      ...(motionAspect && { motionAspect }),
      load: async () => {
        // Matching images and videos have a specialized layout; web previews register playback after loading.
        if (this.host.loadArtifact) await Promise.all(names.map(src => this.prepareReference(src)));
        const readShots = async () => {
          if (Array.isArray(t.shots)) return { shots: compareShotList(t.shots, motion) ?? undefined };
          if (typeof t.shots !== "string" || !t.shots) return {};
          const src = srcOf(t.shots);
          if (this.host.loadArtifact) await this.prepareReference(src);
          const ref = this.refOfSrc(src);
          if (!ref) return {};
          const list = Array.isArray(ref.version.content) ? compareShotList(ref.version.content, motion)
            : parseShots((await this.textOf(ref.version, "shots")) ?? "", src, this.services.readYaml, motion);
          return { shots: list ?? undefined };
        };
        const sides = async (): Promise<{ sides: [MockupView, MockupView]; shots?: Shot[] }> => ({
          sides: [this.arranged(aSrc, ["compare"], frame), this.arranged(bSrc, ["compare"], frame)],
          shots: motion ? (await readShots()).shots : undefined,
        });
        const aRef = this.refOfSrc(aSrc);
        const bRef = this.refOfSrc(bSrc);
        if (!aRef || !bRef) return sides();
        const ta = aRef.art.type;
        const tb = bRef.art.type;
        if (ta !== tb || (ta !== "image" && ta !== "video")) return sides();
        const [left, right] = await Promise.allSettled([this.side(aRef), this.side(bRef)]);
        const values = [left, right].flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
        if (values.includes(null)) return sides();
        const errors = [left, right].flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
        const waits = errors.flatMap(error => error instanceof AssetPreparing ? [error.retryAfterMs] : []);
        if (waits.length) {
          if (errors.length > waits.length || values.some(side => side && "error" in side && side.error !== undefined)) return sides();
          throw new AssetPreparing(Math.max(...waits));
        }
        if (left.status === 'rejected') throw left.reason;
        if (right.status === 'rejected') throw right.reason;
        const { value: a } = left;
        const { value: b } = right;
        if (!a || !b) return sides();
        const out: CompareSides = { a, b };
        if (ta === "video" && a.error === undefined && b.error === undefined) Object.assign(out, await readShots());
        return out;
      },
    };
  }

  protected fileReferences(manifest: Manifest | undefined, content: unknown, _art: Artifact, _version: ArtifactVersion, includeRemote = false) {
    return referencesOf(manifest, content, includeRemote);
  }

  /** The files `content` names, as its manifest declares, each by the reference written there. */
  private async filesOf(manifest: Manifest | undefined, content: unknown, art: Artifact, version: ArtifactVersion): Promise<Map<string, Ref>> {
    const files = new Map<string, Ref>();
    const sources = this.fileReferences(manifest, content, art, version).map(({ src, text }) => ({
      src, key: this.relative(text ? splitFileReference(src)[0] : src, art.name),
    }));
    if (this.host.loadArtifact) await Promise.all(sources.map(({ key }) => this.prepareReference(key)));
    for (const { src, key } of sources) {
      const ref = this.ref(key);
      if (ref?.version.file && !files.has(src)) files.set(src, ref);
    }
    return files;
  }

  private async contents(files: Map<string, Ref>): Promise<Record<string, { data: ArrayBuffer; contentType: string }>> {
    const out: Record<string, { data: ArrayBuffer; contentType: string }> = {};
    await Promise.all([...files].map(async ([src, ref]) => { out[src] = { data: await (await this.blobOf(ref.art, ref.version)).arrayBuffer(), contentType: ref.version.file!.content_type }; }));
    return out;
  }

  private async storyboard({ art, version }: Ref): Promise<StoryboardView> {
    const text = await this.resource(art, version).text("");
    const { items, problems } = readStoryboard(text ?? "", this.services.readYamlDocument);
    if (problems.length) throw new Error(problems[0]!.message);
    const owner = version.pathRef?.path ?? art.name;
    const relative = (src: string) => this.relative(src, owner);
    const map = (paths: string | Record<string, string> | undefined) =>
      typeof paths === 'string' ? relative(paths) : paths && Object.fromEntries(
        Object.entries(paths).map(([label, src]) => [label, relative(src)]),
      );
    const list = items.map(({ attrs, tag }) => {
      const reference = relative(tag.src);
      const rawBundle = typeof attrs.bundle === 'string' && attrs.bundle ? relative(attrs.bundle) : '';
      const bundle = rawBundle ? rawBundle.replace(/\/?$/, '/') : undefined;
      const src = attrs.src ? reference
        : this.paths.size
          ? [relative(tag.src + 'index.html'), relative(tag.src + 'index.htm')]
              .find(src => !!this.pinOfSrc(src) || !!this.refOfSrc(src)) ?? (bundle ?? reference)
          : (bundle ?? reference);
      return {
        ...tag, src, ...(bundle && { bundle }), variants: tag.variants.map(variant => ({ ...variant, src: relative(variant.src) })),
        captions: map(tag.captions), overlay: map(tag.overlay), shots: map(tag.shots),
      };
    });
    if (this.host.loadArtifact) {
      const deps = items.flatMap(({ attrs }, i) => [list[i]!.src, ...assetSources({ ...attrs, bundle: undefined }).map(({ src }) => relative(src))]);
      await Promise.all([...new Set(deps)].map(src => this.prepareReference(src)));
    }
    return { items: list, previews: this };
  }

}

/** The artifact ids a JSON version draws inside itself, as its type's manifest declares. */
function innerIds({ art, version }: Ref): string[] {
  return referencesOf(manifestOf(art.type), version.content).map(ref => ref.src);
}

const innerIdsOf = (ref: Ref | null) => (ref ? innerIds(ref) : []);

const EXTS: Record<string, string> = {
  "application/json": "json",
  "application/yaml": "yaml",
  [PDF]: "pdf",
  [OFFICE_TYPES[".docx"]]: "docx",
  [OFFICE_TYPES[".pptx"]]: "pptx",
  "text/csv": "csv",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "application/zip": "zip",
  [GLB]: "glb",
};

/** The name with the extension its content type implies, unless it already ends in one. */
function withExt(name: string, contentType: string): string {
  const ext = EXTS[contentType.split(";")[0]!.trim().toLowerCase()];
  if (!ext) return name;
  const has = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const same = has === ext || (ext === "yaml" && has === "yml") || (ext === "jpeg" && has === "jpg") || (ext === "html" && (has === "htm" || has === "tsx"));
  return same ? name : `${name}.${ext}`;
}
