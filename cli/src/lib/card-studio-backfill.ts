// Every open card written before #494 names no studio and ran on Coding. Write that down
// once, so no studio has to be a default.

import fs from 'node:fs'
import path from 'node:path'

import { normalizeCardFrontmatter } from './frontmatter'
import { walkMd } from './cards'
import { BOARD_STATE, TODO } from './paths'

const MARK = 'card-studios-backfilled'

/** Give each open card with no `studio:` the `coding` one, once per board. Never throws. */
export function backfillCardStudios(): void {
  if (!TODO || !BOARD_STATE) return
  const mark = path.join(BOARD_STATE, MARK)
  try {
    if (fs.existsSync(mark) || !fs.existsSync(TODO)) return
    for (const file of walkMd(TODO)) {
      const text = fs.readFileSync(file, 'utf8')
      if (!text.startsWith('---\n')) continue
      const end = text.indexOf('\n---', 3)
      if (end < 0) continue
      const head = text.slice(0, end)
      if (!/\ntitle:/.test(head) || /\nstudio:/.test(head)) continue
      fs.writeFileSync(file, normalizeCardFrontmatter(`${head}\nstudio: coding${text.slice(end)}`))
    }
    fs.mkdirSync(BOARD_STATE, { recursive: true })
    fs.writeFileSync(mark, '')
  } catch {
    // Tried again on the next command.
  }
}
