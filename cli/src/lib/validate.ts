// ---- validation (guards against hallucinated meta) -------------------------
//
// Reading the command line is Commander's (lib/cli/), and so is refusing an unknown option
// or a value outside a fixed set. What is left here is the checking a command line cannot
// do on its own, such as whether an ID names an open card.

import fs from 'node:fs'
import path from 'node:path'

import { die } from './paths'
import { idPrefix, locate, walkMd } from './cards'
import { STATUSES, parseFrontmatter } from './frontmatter'

export { slugify } from './slug'


// The stages a card can rest in, in order: `todo` (raw), `ready` (plan concrete,
// no open questions, someone could start now), `implementing`. `reject`/`archive`
// take the card off the board, so they are not statuses — a live run's action is
// tracked in the UI registry, not here. A missing status reads as `todo`, so cards
// written before this field still parse.
export { STATUSES }

export function parseTaskNumbers(raw: string[], name: string): number[] {
  const parts = raw.map((s) => s.trim().replace(/^#/, '')).filter(Boolean)
  return parts.map((p) => {
    if (!/^\d+$/.test(p)) die(`--${name} takes task ids (numbers), got "${p}"`)
    return Number(p)
  })
}

export function parseIdList(raw: string[], name: string): number[] {
  const numbers = parseTaskNumbers(raw, name)
  for (const n of numbers) {
    if (!locate(n)) die(`--${name} points at #${n}, which is not an open card.`)
  }
  return numbers
}

// The path `id → dep → … → id` that making `id` wait on `dep` would close, or null.
// Follows open cards only: a closed card no longer blocks anything. A group also waits on
// every card inside it, since it closes only once they do.
export function dependencyCycle(id: number, dep: number): number[] | null {
  const seen = new Set<number>()
  const walk = (at: number): number[] | null => {
    if (at === id) return [id]
    if (seen.has(at)) return null
    seen.add(at)
    const found = locate(at)
    if (!found) return null
    const file = found.kind === 'group' ? path.join(found.target, 'root.md') : found.target
    const nexts = parseFrontmatter(fs.readFileSync(file, 'utf8')).meta?.blocked_by ?? []
    if (found.kind === 'group') nexts.push(...groupMembers(found.target))
    for (const next of nexts) {
      const rest = walk(next)
      if (rest) return [at, ...rest]
    }
    return null
  }
  const rest = walk(dep)
  return rest && [id, ...rest]
}

function groupMembers(dir: string): number[] {
  return walkMd(dir)
    .filter((f) => f !== path.join(dir, 'root.md'))
    .map((f) => idPrefix(path.basename(path.basename(f) === 'root.md' ? path.dirname(f) : f)))
    .filter((n): n is number => n !== null)
}
