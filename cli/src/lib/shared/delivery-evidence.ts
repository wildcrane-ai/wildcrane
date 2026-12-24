export interface ArchiveCompletion {
  task: string
  path: string
  seq: number
}

export type ArchiveCompletionReceipt = { task: string } & (
  { status: 'confirmed' } |
  { status: 'pending' | 'rejected'; code: string; message: string }
)

export const ARCHIVE_COMPLETION_BATCH = 100

interface ArchiveFile { content: string; base_seq: number }
export interface ArchiveInput {
  card?: ArchiveFile & { path: string }
  delivery_id?: string
  landing?: { commit: string; branch: string }
}
