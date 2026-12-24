import fs from 'node:fs'
import path from 'node:path'
import { BOARD_FILE_LIMIT, numberOfCard } from '../shared/board-files'
import { normalizeCardFrontmatter, parseFrontmatter } from '../frontmatter'
import { cloudError } from './response'

import type { ArchiveInput } from '../shared/delivery-evidence'

function readOptional(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function prepareLocalArchiveInput(board: string, project: string, _task: string, number: number, file: string): () => Promise<ArchiveInput> {
  const refuse = (code: string, message: string): never => { throw cloudError({ code, message, retryable: false }) }
  const base = JSON.parse(fs.readFileSync(path.join(board, '..', 'base.json'), 'utf8')) as {
    files?: Record<string, { seq: number; content: string }>
    deleted?: Record<string, number>
  }
  const root = `projects/${project}/`
  const cardPath = path.relative(board, file).split(path.sep).join('/')
  const original = fs.readFileSync(file, 'utf8')
  const content = normalizeCardFrontmatter(original)
  const { meta } = parseFrontmatter(content)
  if (!meta || meta.rejected || !!meta.archived !== cardPath.startsWith('.archive/')) {
    refuse('conflict', 'The local task card is ineligible. Repair its frontmatter or restore the removed task before archiving.')
  }
  if (meta?.questions.length) refuse('conflict', 'Resolve the open questions before archiving.')
  if (Buffer.byteLength(content) > BOARD_FILE_LIMIT) refuse('payload_too_large', 'The card is too large. Move long results into attachments and retry.')
  const tracked = Object.entries(base.files ?? {}).filter(([name]) => name.startsWith(root)
    && numberOfCard(name.slice(root.length)) === number)
  const card = tracked.find(([name]) => name === root + cardPath) ?? (tracked.length === 1 ? tracked[0] : undefined)
  if (!card) return refuse('version_conflict', 'The local card has no synchronized version. Refresh the linked board and retry archiving.')
  return async () => {
    if (readOptional(file) !== original) {
      refuse('version_conflict', 'The local card changed during archiving. Read the current file and try again.')
    }
    return {
      card: { path: cardPath, content, base_seq: card[1].seq },
    }
  }
}
