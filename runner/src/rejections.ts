import fs from 'node:fs'
import path from 'node:path'

import { formatStamp } from '../../cli/src/lib/cadence'
import { yamlScalar } from '../../cli/src/lib/yaml'
import { REJECTIONS_TO_REVIEW } from '../../cli/src/lib/paths'
import { slugify } from '../../cli/src/lib/slug'
import * as api from './api'

const rejectedDir = (board: string) => path.join(board, '.archive', REJECTIONS_TO_REVIEW)

const stamp = (at: string | null) => formatStamp(at ? new Date(at) : new Date())

/** What a review was handed, to mark learned once it is sent back. */
export interface Laid {
  tasks: string[]
}

/** The archived cards supplied to the rejection review. */
export function layOut(board: string, rejections: { tasks: api.Rejection[] }): Laid {
  const dir = rejectedDir(board)
  fs.mkdirSync(dir, { recursive: true })
  for (const t of rejections.tasks) {
    fs.writeFileSync(path.join(dir, `${t.number}-${slugify(t.title)}-${t.id}.md`), [
      '---', `title: ${yamlScalar(t.title)}`, 'status: todo', 'rejected: true', `rejected_reason: ${yamlScalar(t.reason)}`,
      `rejected_at: ${yamlScalar(stamp(t.cancelled_at))}`, 'rejected_by: user', '---', '', t.request.trim(), '',
    ].join('\n'))
  }
  return { tasks: rejections.tasks.map((t) => t.id) }
}
