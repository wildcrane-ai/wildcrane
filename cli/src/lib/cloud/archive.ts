import fs from 'node:fs'
import path from 'node:path'
import { requireCompleteArchiveTodos } from '../agent/delivery-archive'
import { assetsFile, BOARD_FILE_LIMIT, numberOfCard } from '../shared/board-files'
import { normalizeCardFrontmatter, parseFrontmatter } from '../frontmatter'
import { preparePathAssets } from './prepare-path-assets'
import { pathAssetTransfers, readTaskAssetManifest } from './path-assets-api'
import { cloudError, temporaryCloudFailure } from './response'

import type { ArchiveInput } from '../shared/delivery-evidence'

function readOptional(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function prepareLocalArchiveInput(board: string, project: string, task: string, number: number, file: string,
  requireCompleteTodos = false,
): () => Promise<ArchiveInput> {
  const refuse = (code: string, message: string): never => { throw cloudError({ code, message, retryable: false }) }
  const base = JSON.parse(fs.readFileSync(path.join(board, '..', 'base.json'), 'utf8')) as {
    files?: Record<string, { seq: number; content: string }>
    deleted?: Record<string, number>
  }
  const root = `projects/${project}/`
  const cardPath = path.relative(board, file).split(path.sep).join('/')
  const original = fs.readFileSync(file, 'utf8')
  const content = normalizeCardFrontmatter(original)
  const { meta, body } = parseFrontmatter(content)
  if (!meta || meta.rejected || !!meta.archived !== cardPath.startsWith('.archive/')) {
    refuse('conflict', 'The local task card is ineligible. Repair its frontmatter or restore the removed task before archiving.')
  }
  if (meta?.questions.length) refuse('conflict', 'Resolve the open questions before archiving.')
  if (requireCompleteTodos) requireCompleteArchiveTodos(body)
  if (Buffer.byteLength(content) > BOARD_FILE_LIMIT) refuse('payload_too_large', 'The card is too large. Move long results into attachments and retry.')
  const tracked = Object.entries(base.files ?? {}).filter(([name]) => name.startsWith(root)
    && numberOfCard(name.slice(root.length)) === number)
  const card = tracked.find(([name]) => name === root + cardPath) ?? (tracked.length === 1 ? tracked[0] : undefined)
  if (!card) return refuse('version_conflict', 'The local card has no synchronized version. Refresh the linked board and retry archiving.')
  const manifest = root + assetsFile(task)
  const saved = base.files?.[manifest]
  const manifestFile = path.join(board, assetsFile(task))
  const local = readOptional(manifestFile)
  return async () => {
    const current = await readTaskAssetManifest(task)
    const uploaded = current.ok
      ? await preparePathAssets({ board, number, task, project }, file, content, current.value, pathAssetTransfers, project)
      : current
    if (!uploaded.ok) {
      throw cloudError({
        code: uploaded.code === 'local_changed' ? 'version_conflict' : uploaded.code ?? 'unreachable', status: uploaded.status,
        message: `${uploaded.error} Fix the attachment or reconnect to Cloud, then retry archiving.`,
        retryable: temporaryCloudFailure(uploaded),
      })
    }
    if (readOptional(file) !== original || readOptional(manifestFile) !== local || !uploaded.value.matches()) {
      refuse('version_conflict', 'The local card or attachment list changed during archiving. Read the current files and try again.')
    }
    const assets = JSON.stringify(uploaded.value.write)
    const writeAssets = !!Object.keys(uploaded.value.write.entries).length || !!(current.ok && Object.keys(current.value.entries).length)
    return {
      card: { path: cardPath, content, base_seq: card[1].seq },
      ...(writeAssets ? { asset_sync: 2, assets: { content: assets, base_seq: saved?.seq ?? base.deleted?.[manifest] ?? 0 } } : {}),
    }
  }
}
