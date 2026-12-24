export const STEM_MAX_BYTES = 20 * 1024 * 1024
export const STEM_MAX_SECONDS = 300
export const STEMS = ['vocals', 'drums', 'bass', 'other'] as const

export type StemTrackName = (typeof STEMS)[number] | 'background'

export interface StemTrackFile {
  track: StemTrackName
  sha256: string
  size: number
  content_type: string
  url: string
}

export type AudioFile = StemTrackFile

export type StemSeparationJob = { id: string } & (
  | { status: 'queued' | 'running' }
  | {
    status: 'done'
    result: {
      vocals: StemTrackFile
      background?: StemTrackFile
      background_stems?: StemTrackFile[]
      duration_ms: number
      expires_at: string
      outputs_available: boolean
    }
    usage: {
      billable_seconds: number
      apiCharge: { rateId: string; pricingVersion: string; usage: { quantity: number; unit: 'second' }; amountUsd: string }
    }
  }
  | { status: 'failed'; error: { code: string; message: string; retryable: boolean } }
)
