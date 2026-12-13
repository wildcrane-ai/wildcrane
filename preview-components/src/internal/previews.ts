import { frameScreenshot, frameVideo, frameWeb, parsePreviewFrame, type PreviewFrame } from './frame-variants';
import { legacyDevicePreview } from './legacy-device-preview';
import type { AccessCandidate, AccessRequest, AssetAccess, AssetInfo, EntryInfo } from './asset-store';
import type { BridgeContext } from './bridge-context';
import { delimitedOf, documentExtension, modelOf, textLang, TEXT_LIMIT, workbookExtension } from './asset-formats';
import { OFFICE_TYPES, PDF } from './document';
import { fileNameOf, relativeFileReference, splitFileReference } from './file-references';
import { manifestOf, referencesOf, type Manifest } from './manifest';
import { bundleBaseTag, hasHyperframeRoot, prependToHead, previewBundleUrl } from './hyperframe-document';
import { canvasSize, previewCanvasSize } from './preview-canvas';
import { parseCues } from './format/captions';
import { schemaProblem } from './schema';
import { compareShotList, parseShots, storyboardShots, type Shot } from './format/compare';
import { readShotList, validateShotList, type ReadYaml, type VideoShot } from './format/shots';
import { AssetPreparing, type CaptionFile, type CompareSides, type CompareSpec, type ComponentSpec, type Drawn, type InlineImage, type MockupView } from './mockup-tag';
import { assetRef, decodeFilePath, isAssetRef, isLegacyAssetRef, isTaskAssetRef, relativeAssetRef, taskAssetPath, cardAssetPath, isTaskAssetPath, type TaskAssetManifest, type TaskAssetRef } from './task-assets';
import { GLB } from './references';
import { DEFAULT_SIZE, imageSize, parseStoryboard, type StoryboardFrame, type StoryboardFrameView, type StoryboardView } from './storyboard';

export type ArtifactVersion = { version: number; content: unknown; file: { url: string; content_type: string } | null; component?: { name: string; version: string } | null; asset?: AssetInfo; pathRef?: { path: string; revision: number; route: string } };
export type Artifact = { id: string; type: string; name: string; latest_version: number | null; versions: ArtifactVersion[] };
export type SharedComponent = { schema: unknown; url: string; references?: Manifest['references'] };
export type Shared = { artifacts: Artifact[]; card: { assets: Record<string, TaskAssetRef>; pathAssets?: TaskAssetManifest; path?: string } | null };
export type FileCacheKey = { scope: string; artifactId: string; version: number };
export type Services = {
  accessAsset?: (url: string, options: AccessRequest) => Promise<AssetAccess>;
  readYaml: ReadYaml;
  headFile?: (url: string) => Promise<unknown>;
  readFile: (url: string, cacheKey?: FileCacheKey, signal?: AbortSignal, reload?: boolean) => Promise<Blob>;
  evictFile?: (key: FileCacheKey) => Promise<void>;
  preparingDelay?: (error: unknown) => number | undefined;
  saveVersion: (id: string, content: unknown) => Promise<{ version: number }>;
  savePath?: (entry: NonNullable<ArtifactVersion['pathRef']>, content: unknown) => Promise<{ revision: number }>;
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

const urls = new WeakMap<Blob, string>();
const urlOf = (blob: Blob) => {
  let url = urls.get(blob);
  if (!url) urls.set(blob, (url = URL.createObjectURL(blob)));
  return url;
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const entryOf = (asset: AssetInfo | undefined) => asset?.layout === 'file' ? asset.entry : asset?.entries[asset.entrypoint];

function readyCandidate(candidates: AccessCandidate[]) {
  const ready = candidates.find(c => c.state === 'ready');
  if (ready) return ready;
  const wait = Math.min(...candidates.flatMap(c => c.state === 'preparing' ? [c.retry_after_ms] : []));
  if (Number.isFinite(wait)) throw new AssetPreparing(wait);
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
  assetRoute?: string;
  loadArtifact?: (id: string, version?: number, reload?: boolean) => Promise<Artifact>;
  reloadArtifact?: (id: string, version?: number) => Promise<Artifact | null>;
};

export { textLang } from './asset-formats';

const SAVE_LIMIT = 256 * 1024;
const artifactId = /^art_[0-9a-z_]{1,64}$/;
export class Previews {
  private byId: Map<string, Artifact>;
  private paths = new Map<string, TaskAssetRef>();
  constructor(
    private shared: Shared,
    private host: Host,
    private services: Services,
    private previous?: Previews,
  ) {
    this.byId = new Map(shared.artifacts.map((a) => [a.id, a]));
    const manifest = shared.card?.pathAssets;
    if (!manifest || !host.assetRoute) return;
    for (const [path, entry] of Object.entries(manifest.entries)) {
      if (!entry.source) { this.paths.set(path, { error: entry.error }); continue; }
      const revision = manifest.revision;
      const id = path;
      const query = new URLSearchParams({ path, rev: String(revision) });
      const selected = entry.variants[entry.default_variant ?? 'original'];
      const content_type = selected?.content_type ?? entry.source.content_type;
      if (selected?.sha256) query.set('sha256', selected.sha256);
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
    const reads = new Map<string, { id: string; version?: number }>();
    const files = new Map<string, FileCacheKey | undefined>();
    for (const src of sources) {
      previous.overlays.delete(src);
      previous.images.delete(src);
      const pin = this.pinOfSrc(src);
      const ref = this.refOfSrc(src);
      this.addFile(files, src);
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
        }
      }
      const id = ref?.art.id ?? pin?.artifact ?? (artifactId.test(src) ? src : undefined);
      if (!id || fresh.paths.has(id)) continue;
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
      cache: scope ? { scope, artifactId, version } : undefined,
    };
  }

  private addFile(files: Map<string, FileCacheKey | undefined>, src: string) {
    const ref = this.refOfSrc(src);
    if (ref && !ref.version.file) return;
    const pin = ref ? { artifact: ref.art.id, version: ref.version.version } : this.pinOfSrc(src);
    if (pin?.artifact) {
      const { key, cache } = this.fileKey(pin.artifact, pin.version);
      files.set(key, cache);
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

  private async bundlePage(version: ArtifactVersion) {
    if (version.asset?.layout !== 'manifest') return;
    const access = this.accessOf(version, { mode: 'bundle' });
    const candidate = readyCandidate((await access?.())?.candidates ?? []);
    const url = previewBundleUrl(candidate?.url)?.href;
    if (url && candidate && version.file && this.services.headFile) {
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
    return url;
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
      v.pathRef?.path.split('/').at(-1) ?? (isTaskAssetRef(art.name) ? fileNameOf(art.name) : art.name),
      original?.source.content_type ?? v.file?.content_type ?? 'application/json',
    );
    return { name: filename, load: async () => {
      const bytes = original && this.originalBlob(v, original);
      return urlOf(await (bytes ?? this.resource(art, v).blob()));
    } };
  }

  protected relative(src: string, owner: string): string {
    if (isTaskAssetPath(owner) && this.paths.has(owner)) {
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
      if (this.shared.card?.assets[resolved]) return resolved;
      if (isLegacyAssetRef(owner)) return owner.split('/').slice(0, 2).join('/') + '/' + taskAssetPath(resolved);
      return resolved;
    }
    return this.shared.card?.assets[src] ? src : relativeFileReference(src, owner);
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

  private pinOfSrc(src: string) {
    const [source] = splitFileReference(src);
    const assets = this.shared.card?.assets;
    if (this.paths.has(source)) return this.paths.get(source);
    if (this.paths.size) {
      const file = taskAssetPath(source.endsWith('/') ? source.slice(0, -1) : source);
      if (file !== null) {
        const key = 'files/' + file;
        if (!source.endsWith('/')) return this.paths.get(key) ?? assets?.[source];
        const selected = this.paths.get(key + '/index.html') ?? this.paths.get(key + '/index.htm');
        if (selected) return selected;
      } else if (!/^(?:[a-z][\w+.-]*:|\/|#)/i.test(source)) {
        const key = cardAssetPath(source, this.shared.card?.path ?? '');
        if (key && this.paths.has(key)) return this.paths.get(key);
      }
    }
    if (assets && Object.hasOwn(assets, src)) return assets[src];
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
    if (!pin && !isTaskAssetRef(src)) return;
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

  /** What a body path draws as. */
  viewOfSrc(src: string, label?: string, frame?: PreviewFrame): MockupView {
    frame = parsePreviewFrame(frame);
    return this.once(`src:${src}:${frame ?? ""}`, () => {
      const why = this.pinOfSrc(src)?.error;
      const ref = this.refOfSrc(src);
      const view = ref ? this.viewOf(ref, src, frame)
        : why ? { src, error: this.services.copy.card.mockup.undrawn(label || fileNameOf(src), why) }
        : this.absent(this.pinOfSrc(src)?.artifact, src, label);
      return { ...view, notice: ref ? why : undefined, reload: async () => (await this.reload([src])).viewOfSrc(src, label, frame) };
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
        const base = previewBundleUrl(await this.bundlePage(version));
        const html = base ? prependToHead(text, bundleBaseTag(base)) : text;
        const readers = new Map<string, OverlayAudioRead>();
        const audio = new Map<string, OverlayAudioRead>();
        const assets = this.shared.card?.assets ?? {};
        for (const { src, overlayAudio } of this.fileReferences(manifestOf('html'), text, art, version)) {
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

  private viewOf(ref: Ref, src: string, frame?: PreviewFrame): MockupView {
    const view = this.drawOf(ref, src, frame);
    return view.component || view.error !== undefined ? view : { ...view, download: view.document?.file ?? view.delimited?.file ?? view.model?.file ?? this.fileOf(ref.art, ref.version) };
  }

  private pageKey(art: Artifact, version: ArtifactVersion) {
    const entries = this.shared.card?.pathAssets?.entries;
    const path = version.pathRef?.path;
    const entry = path ? entries?.[path] : undefined;
    if (!path || !entry?.source) return JSON.stringify([this.host.cacheScope, art.id, version.version]);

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

  private drawOf({ art, version: v }: Ref, src: string, requestedFrame?: PreviewFrame): MockupView {
    const failed = (): Drawn => ({ src, error: this.services.copy.card.mockup.previewFailed });
    if (art.type.startsWith("@")) return { src, component: this.componentOf(art, v) };
    const resource = this.resource(art, v);
    switch (art.type) {
      case "html": {
        const entry = entryOf(v.asset);
        const variant = entry?.default_variant ?? 'original';
        const size = canvasSize(entry?.variants[variant]?.meta?.canvas_size)
          ?? (variant === 'original' && /^text\/html\b/i.test(entry?.source.content_type ?? '') ? canvasSize(entry?.source.meta?.canvas_size) : undefined);
        const frame = !size && frameWeb(src, requestedFrame) && !entry?.source.meta?.native_bundle ? requestedFrame : undefined;
        const motion = frame === 'motion';
        const canHaveLegacy = variant === 'preview' && !entry?.variants[variant]?.meta?.rendered_page;
        return {
          src,
          canvasSize: size,
          frame,
          deferred: {
            screen: true,
            pageKey: JSON.stringify([this.pageKey(art, v), frame]),
            load: async () => {
              const legacyText = !motion && canHaveLegacy ? await resource.text("html") : null;
              const legacyDevice = legacyText ? legacyDevicePreview(legacyText) : undefined;
              if (legacyDevice) return { src, doc: legacyDevice.desktop, scripts: true, legacyDevice, frame: frame ?? 'responsive' };
              const page = await this.bundlePage(v);
              if (v.asset?.layout === 'manifest' && !page) return failed();
              const asPage = () => ({ src, page, scripts: true, canvasSize: size, frame: motion ? undefined : frame });
              if (page && !motion) return asPage();
              const text = legacyText ?? await resource.text("html");
              if (text === null) return failed();
              const canvas = size ?? previewCanvasSize(text);
              if (motion && !canvas) {
                if (entry?.variants[variant]?.meta?.motion_preview === true) return { src, doc: text, scripts: true, frame, bundleBase: page };
                if (hasHyperframeRoot(text)) return failed();
              }
              return page ? asPage() : { src, doc: text, scripts: true, canvasSize: canvas, frame: canvas || motion ? undefined : frame };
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
                if (/^(?:[a-z][\w+.-]*:|\/|#)/i.test(path) && !isTaskAssetRef(path)) return;
                return isTaskAssetRef(path) ? path : this.relative(path, art.name);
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
      case "storyboard":
        return { src, storyboard: async () => this.storyboard(art, src, await this.storyboardData({ art, version: v }), requestedFrame) };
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
          const load = converted || native ? () => this.blobOf(art, v) : null;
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
              const made = v.pathRef && this.services.savePath
                ? { version: (await this.services.savePath(v.pathRef, decoded)).revision }
                : await this.services.saveVersion(art.id, decoded);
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

  private async side(ref: Ref): Promise<Drawn | StoryboardView | null> {
    const view = this.viewOf(ref, ref.art.name);
    if (view.storyboard) {
      const parsed = await this.storyboardData(ref);
      return parsed?.slides ? null : this.storyboard(ref.art, view.src, parsed);
    }
    if (view.deferred) {
      const drawn = await view.deferred.load();
      if (!drawn.mediaAccess && !drawn.imageAccess) return drawn;
      const access = this.accessOf(ref.version, { sources: ['cloud'] });
      const candidates = (await access?.())?.candidates ?? [];
      const ready = readyCandidate(candidates);
      if (!ready) return null;
      if (drawn.mediaAccess) {
        await this.services.headFile?.(ready.url);
        return { src: drawn.src, media: { kind: drawn.mediaAccess.kind, href: ready.url } };
      }
      const image = await this.readFile(ready.url);
      return { src: drawn.src, image: urlOf(image) };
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
    return {
      label: t.label,
      aLabel: t.aLabel,
      bLabel: t.bLabel,
      load: async () => {
        // Matching images and videos have a specialized layout; web previews register playback after loading.
        const aSrc = srcOf(t.a);
        const bSrc = srcOf(t.b);
        if (this.host.loadArtifact) await Promise.all([aSrc, bSrc].map(src => this.prepareReference(src)));
        const names = [aSrc, bSrc];
        const requested = parsePreviewFrame(t.frame);
        const frame = (!t.shots || requested === 'motion') && names.some(src => frameWeb(src, requested)) && names.every(src =>
          frameWeb(src, requested) || (requested === 'motion' ? frameVideo(src) : frameScreenshot(src)))
          ? requested : undefined;
        const motion = frame === 'motion';
        const readShots = async () => {
          if (Array.isArray(t.shots)) return { shots: compareShotList(t.shots, motion) ?? undefined };
          if (typeof t.shots !== "string" || !t.shots) return {};
          const src = srcOf(t.shots);
          if (this.host.loadArtifact) await this.prepareReference(src);
          const ref = this.refOfSrc(src);
          if (!ref) return {};
          if (ref.art.type === "storyboard") return { breakdown: this.storyboard(ref.art, ref.art.name, await this.storyboardData(ref)) };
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
        if (!(ta === tb ? ta === "image" || ta === "video" : ta === "video" && tb === "storyboard")) return sides();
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
        const out: CompareSides = { a: "storyboard" in a ? { src: t.a, error: this.services.copy.card.mockup.previewFailed } : a, b };
        if (out.a.error !== undefined || ("error" in b && b.error !== undefined)) return out;
        Object.assign(out, await readShots());
        if (!out.shots && !out.breakdown && "storyboard" in b && b.shots) out.shots = storyboardShots({ shots: b.shots });
        return out;
      },
    };
  }

  protected fileReferences(manifest: Manifest | undefined, content: unknown, _art: Artifact, _version: ArtifactVersion) {
    return referencesOf(manifest, content);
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

  private async storyboardData({ art, version }: Ref) {
    const data = await this.resource(art, version).json();
    this.fileReferences(manifestOf(art.type), data, art, version);
    return parseStoryboard(data);
  }

  private storyboardFrame(owner: string, f: StoryboardFrame, canvasRatio: number, variant?: PreviewFrame, mayPrepare = true): StoryboardFrameView {
    const source = this.relative(f.src, owner);
    const ref = this.refOfSrc(source);
    const reload = async () => (await this.reload([source])).storyboardFrame(owner, f, canvasRatio, variant);
    const none: StoryboardFrameView = { src: f.src, alt: f.alt, href: null, ratio: null, reload };
    if (!ref) {
      const id = this.pinOfSrc(source)?.artifact;
      if (mayPrepare && this.host.loadArtifact && (id || artifactId.test(source))) {
        return { ...none, load: async () => {
          await this.prepare(source);
          const ready = this.storyboardFrame(owner, f, canvasRatio, variant, false);
          if (ready.load) return ready.load();
          if (ready.view) return ready;
          throw new Error("Frame unavailable");
        } };
      }
      return id ? { ...none, retry: this.retryOf(id) } : none;
    }
    const file = this.fileOf(ref.art, ref.version);
    const web = ref.art.type === "html";
    if (ref.art.type !== "image" && !web) return { ...none, view: this.arranged(source, ["compare", "storyboard"]) };
    const entry = entryOf(ref.version.asset);
    const known = canvasSize(entry?.variants[entry.default_variant ?? 'original']?.meta?.image_size ?? entry?.source.meta?.image_size);
    const stub = { ...none, file, ratio: web ? canvasRatio : known ? known.width / known.height : null };
    if (!web && !ref.version.file) return stub;
    const read = async () => {
      if (web) {
        const drawn = await this.drawOf(ref, f.src, variant).deferred?.load();
        if (!drawn || drawn.error || !drawn.page && drawn.doc === undefined) throw new Error("Frame unavailable");
        return { ...stub, href: ref.art.id, html: drawn };
      }
      const blob = await this.resource(ref.art, ref.version).blob();
      const measured = stub.ratio === null ? imageSize(new Uint8Array(await blob.slice(0, 64 * 1024).arrayBuffer())) : null;
      return { ...stub, href: urlOf(blob), ratio: measured && measured.height > 0 ? measured.width / measured.height : stub.ratio };
    };
    let loaded: Promise<StoryboardFrameView> | undefined;
    return { ...stub, load: () => loaded ??= read().catch(error => { loaded = undefined; throw error; }) };
  }

  private storyboard(art: Artifact, src: string, parsed: ReturnType<typeof parseStoryboard>, variant?: PreviewFrame): StoryboardView {
    const size = parsed?.size ?? DEFAULT_SIZE;
    const canvasRatio = size.width / size.height;
    const frame = (f: StoryboardFrame) => this.storyboardFrame(art.name, f, canvasRatio, variant);
    const shots = parsed?.shots?.map(s => ({ ...s, frames: s.frames.map(f => frame(f)) })) ?? null;
    const slides = parsed?.slides?.map(s => ({ ...s, preview: frame(s.preview) })) ?? null;
    const first = [...(slides?.map(s => s.preview) ?? []), ...(shots?.flatMap(s => s.frames) ?? [])].find(f => f.ratio);
    return { src, storyboard: true, ratio: first?.ratio ?? canvasRatio, size, shots, slides };
  }
}

/** The artifact ids a JSON version draws inside itself, as its type's manifest declares. */
function innerIds({ art, version }: Ref): string[] {
  return referencesOf(manifestOf(art.type), version.content).map(ref => ref.src);
}

const innerIdsOf = (ref: Ref | null) => (ref ? innerIds(ref) : []);

const EXTS: Record<string, string> = {
  "application/json": "json",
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
  const same = has === ext || (ext === "jpeg" && has === "jpg") || (ext === "html" && has === "htm");
  return same ? name : `${name}.${ext}`;
}
