import type { CanvasSize } from './preview-canvas';

export const TASK_ASSET_SYNC = 1;

export type TaskAssetRef =
  | { artifact: string; version: number; dependencies?: string[]; error?: string }
  | { error: string; artifact?: never; version?: never; dependencies?: never };

const PREFIX = 'asset:';
const LEGACY = '.assets/';
const PROJECT_PREFIX = 'project:';
const BLOCKED_PROJECT_SEGMENTS = new Set(['.git', '.akb', '.ssh', '.aws', '.npmrc', '.netrc']);

export const isAssetRef = (source: string) => source.startsWith(PREFIX);
export const isLegacyAssetRef = (source: string) => source.startsWith(LEGACY);
export const isProjectRef = (source: string) => source.startsWith(PROJECT_PREFIX);
export const isTaskAssetRef = (source: string) => isAssetRef(source) || isLegacyAssetRef(source);

export function isBlockedProjectRelPath(relPath: string): boolean {
  for (const seg of relPath.split('/')) {
    const lower = seg.toLowerCase();
    if (BLOCKED_PROJECT_SEGMENTS.has(lower)) return true;
    if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) return true;
    if (lower.endsWith('.pem') || lower.endsWith('.key')) return true;
  }
  return false;
}

export function decodeFilePath(source: string): string {
  try { return decodeURIComponent(source); } catch { return source; }
}

export const assetRef = (file: string) => PREFIX + file.split('/').map(encodeURIComponent).join('/');
export const projectRef = (file: string) => PROJECT_PREFIX + file.split('/').map(encodeURIComponent).join('/');

/** The project-relative path encoded by a `project:<rel-path>` reference, blocking traversal and sensitive paths. */
export function projectAssetPath(source: string): string | null {
  if (!isProjectRef(source)) return null;
  const file = decodeFilePath(source.slice(PROJECT_PREFIX.length));
  if (!file || file.length > 1024 || file.startsWith('/') || file.endsWith('/') || /[\\:\u0000-\u001f\u007f]/.test(file)) return null;
  if (file.split('/').some(part => !part || part === '.' || part === '..')) return null;
  if (isBlockedProjectRelPath(file)) return null;
  return file;
}

/** The asset-folder path encoded by a card reference. An id checks legacy ownership. */
export function taskAssetPath(source: string, id?: number): string | null {
  const legacy = isLegacyAssetRef(source);
  const name = legacy ? /^\.assets\/([1-9]\d*)\/(.+)$/.exec(source) : null;
  if (legacy && (!name || (id !== undefined && name[1] !== String(id)))) return null;
  if (!legacy && !isAssetRef(source)) return null;
  const file = decodeFilePath(name ? name[2]! : source.slice(PREFIX.length));
  if (/[\\:\u0000-\u001f]/.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return file;
}

/** Resolve a dependency against its owning asset, without stepping above the task folder. */
export function relativeAssetRef(source: string, owner: string): string | null {
  const file = taskAssetPath(owner);
  if (file === null) return null;
  const relative = decodeFilePath(source);
  if (relative.startsWith('/') || /[\\:\u0000-\u001f]/.test(relative)) return null;
  const parts = file.split('/').slice(0, -1);
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length ? assetRef(parts.join('/')) : null;
}

export type AssetKey = { task: string; path: string };
export type AudioRef = AssetKey & { sha256: string };
export type BlobInput = { sha256: string; size: number };
export type AssetImageSize = { width: number; height: number };
type PathSourceMeta = Record<string, unknown> & { image_size?: AssetImageSize; canvas_size?: CanvasSize };
export type PathVariantInput =
  | { sha256: string; content_type?: string; meta?: Record<string, unknown> }
  | { derivation: { profile: string; params?: Record<string, unknown> }; content_type?: string };
export type PathAssetEntry = {
  kind: string;
  source: BlobInput & { content_type: string; local_handle?: string; meta?: PathSourceMeta };
  variants: Record<string, PathVariantInput>;
  default_variant?: string;
  dependencies?: string[];
  preview_scope?: { prefix: string; paths: string[] };
  error?: string;
};
export type PathEntryInput = PathAssetEntry | { error: string; source?: never };
export type PathEntryInfo = (Omit<PathAssetEntry, 'source' | 'variants'> & {
  source: BlobInput & { content_type: string; local_available: boolean; meta?: PathSourceMeta };
  variants: Record<string, import('./asset-store.js').VariantInfo & { sha256?: string }>;
  component?: { name: string; version: string };
}) | { error: string; source?: never };
export type TaskAssetManifest = { revision: number; entries: Record<string, PathEntryInfo> };
export type TaskAssetWrite = { base_revision: number; entries: Record<string, PathEntryInput> };
export type UploadReceipt = {
  id: string;
  method: 'PUT' | 'POST';
  url: string;
  expires_at: string;
  parts?: { count: number; size: number; url: string };
};
export type UploadStatus =
  | { state: 'ready'; receipt: string }
  | { state: 'missing'; upload: UploadReceipt }
  | { state: 'pending'; claim_url: string; retry_after_ms: number };
export type UploadCheck = { sha256: string } & (UploadStatus | { state: 'rejected'; error: { code: string; message: string } });

export function isTaskAssetPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024
    && /^(files|board|tools|project)\//.test(value) && !/[\\:\u0000-\u001f\u007f]/.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

export function cardAssetPath(source: string, card: string, number?: number): string | null {
  const name = source.split(/[?#]/, 1)[0]!;
  const projectFile = projectAssetPath(name);
  if (projectFile !== null) return 'project/' + projectFile;
  const taskFile = taskAssetPath(name, number);
  if (taskFile !== null) return 'files/' + taskFile;
  if (isTaskAssetRef(name) || isProjectRef(name) || /^(?:[a-z][\w+.-]*:|\/)/i.test(name)) return null;
  const decoded = decodeFilePath(name);
  if (!decoded || /^[\/]/.test(decoded) || /[\\:\u0000-\u001f\u007f]/.test(decoded)) return null;
  const parts = card.replace(/^\.archive\//, 'todo/').split('/').slice(0, -1);
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  const result = 'board/' + parts.join('/');
  return isTaskAssetPath(result) ? result : null;
}

export function isPathAssetManifest(value: unknown): value is TaskAssetManifest {
  if (!value || typeof value !== 'object' || !('revision' in value) || !('entries' in value)) return false;
  const { revision, entries } = value;
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
    && !!entries && typeof entries === 'object' && !Array.isArray(entries);
}
