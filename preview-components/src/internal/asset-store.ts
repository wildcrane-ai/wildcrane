export type AssetMeta = Record<string, unknown>
export type VariantName = string
export type DerivationProfile = string
export type AssetSource = { sha256: string; size: number; content_type: string; local_handle?: string; meta?: AssetMeta }
export type VariantInput =
  | { upload: string; content_type?: string; meta?: AssetMeta }
  | { derivation: { profile: DerivationProfile; params?: AssetMeta }; content_type?: string }
export type AssetEntryInput = { source: AssetSource; default_variant?: VariantName; variants: Record<VariantName, VariantInput> }
export type AssetInput =
  | { layout: 'file'; entry: AssetEntryInput }
  | { layout: 'manifest'; entrypoint: string; entries: Record<string, AssetEntryInput> }
export type VariantInfo = { state: 'ready' | 'preparing' | 'unavailable'; content_type?: string; size?: number; meta?: AssetMeta }
export type EntryInfo = {
  source: Omit<AssetSource, 'local_handle'> & { local_available: boolean }
  default_variant?: VariantName
  variants: Record<VariantName, VariantInfo>
}
export type AssetInfo =
  | { layout: 'file'; entry: EntryInfo }
  | { layout: 'manifest'; entrypoint: string; entries: Record<string, EntryInfo> }

export type AccessRequest = { path?: string; variants?: string[]; sources?: string[]; mode?: 'direct' | 'bundle'; motion?: boolean; root?: string; dirBundle?: boolean }
export type AccessCandidate =
  | { source: string; variant: string; state: 'ready'; url: string; content_type: string; size?: number; expires_at?: string; meta?: AssetMeta; inline_html?: string }
  | { source: string; variant: string; state: 'preparing'; retry_after_ms: number }
  | { source: string; variant: string; state: 'unavailable' }
export type AssetAccess = { candidates: AccessCandidate[] }

export type DerivationClaim = {
  id: string; lease: string; expires_at: string; profile: string; params: AssetMeta;
  source: { sha256: string; content_type: string; handle?: string; url?: string; task?: string; path?: string; revision?: number };
  target: { artifact: string; version: number; path?: string } | import('./task-assets.js').AssetKey;
  project?: string;
}

export const assetSlug = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const assetDigest = /^[a-f0-9]{64}$/
export const assetHandle = /^[a-f0-9]{48}$/
export const assetPath = (path: string) =>
  path.length > 0 && path.length <= 1024 && !/[\\\u0000-\u001f\u007f]/.test(path)
  && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
