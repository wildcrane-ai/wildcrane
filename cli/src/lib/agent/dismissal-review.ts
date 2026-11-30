// What the user explicitly removed with a reason, from the Runner or local board.

import fs from 'node:fs'
import path from 'node:path'

import { walkMd } from '../cards'
import { parseFrontmatter } from '../frontmatter'
import { ARCHIVE, REJECTIONS_TO_REVIEW, rel } from '../paths'
import { archivedId } from '../view/archive'

/** One rejected card the review has to read. */
export interface RejectionToReview {
  id: number
  title: string
  /** The archived card's file, repo-relative. */
  file: string
  reason: string
  rejectedAt: string
}

/** One dismissal the review has to read. */
/** The user's rejections with a reason, from what a Runner laid out: Cloud decides what is new.
 *  A discard and an agent's rejection are never learned from. */
export function rejectionsToReview(): RejectionToReview[] {
  const scratch = process.env.AI4KANBAN_REJECTION_INPUT
  const dir = path.join(scratch ? path.join(scratch, '.archive') : ARCHIVE, REJECTIONS_TO_REVIEW)
  if (!fs.existsSync(dir)) return []
  const found: RejectionToReview[] = []
  for (const file of walkMd(dir)) {
    const id = archivedId(file)
    if (id === null) continue
    try {
      const { meta } = parseFrontmatter(fs.readFileSync(file, 'utf8'))
      if (!meta?.rejected || meta.rejected_by !== 'user' || !meta.rejected_reason.trim()) continue
      found.push({ id, title: meta.title, file: rel(file), reason: meta.rejected_reason.trim(), rejectedAt: meta.rejected_at })
    } catch {
      continue
    }
  }
  return found.sort((a, b) => a.rejectedAt.localeCompare(b.rejectedAt) || a.id - b.id)
}
