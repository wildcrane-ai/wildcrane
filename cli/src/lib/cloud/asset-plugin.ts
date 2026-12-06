import type { AssetMeta, DerivationProfile, VariantName } from '../../../../preview-components/src/internal/asset-store'

export type AssetPlan = {
  upload_original: boolean
  default_variant?: VariantName
  source_meta?: AssetMeta
  variants?: Record<VariantName,
    | { produce: () => Promise<{ path: string; content_type: string; meta?: AssetMeta }> }
    | { profile: DerivationProfile; params?: AssetMeta; content_type?: string }>
  bundle_files?: string[]
}

export interface AssetPlugin {
  id: string
  plan?(input: { path: string; size: number; content_type: string }): Promise<AssetPlan | null>
  derivations?: Record<DerivationProfile, {
    available(): Promise<boolean>
    run(input: { sourcePath: string; content_type: string; params: AssetMeta; signal: AbortSignal }): Promise<{ path: string; content_type: string; meta?: AssetMeta }>
  }>
}
