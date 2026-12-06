import type { AudioRef } from '../../../../preview-components/src/internal/task-assets'
export const STEM_MAX_BYTES = 20 * 1024 * 1024
export const STEM_MAX_SECONDS = 300
export const STEMS = ['vocals', 'drums', 'bass', 'other'] as const

export type AudioFile = AudioRef | { artifact: string; version: number }

export type StemSeparationJob = { id: string } & (
  | { status: 'queued' | 'running' }
  | {
    status: 'done'
    result: { vocals: AudioFile; background?: AudioFile; background_stems?: AudioFile[]; duration_ms: number }
    usage: {
      billable_seconds: number
      apiCharge: { rateId: string; pricingVersion: string; usage: { quantity: number; unit: 'second' }; amountUsd: string }
    }
  }
  | { status: 'failed'; error: { code: string; message: string; retryable: boolean } }
)
