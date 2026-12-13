export interface ArchiveCompletion {
  task: string
  path: string
  seq: number
  assets_seq: number
}

export type ArchiveCompletionReceipt = { task: string } & (
  { status: 'confirmed' } |
  { status: 'pending' | 'rejected'; code: string; message: string }
)

export const ARCHIVE_COMPLETION_BATCH = 100

interface ArchiveFile { content: string; base_seq: number }
export interface ArchiveInput {
  card?: ArchiveFile & { path: string }
  assets?: ArchiveFile
  asset_sync?: 1 | 2
  delivery_id?: string
  landing?: { commit: string; branch: string }
}
