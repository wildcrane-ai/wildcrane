
import fs from 'node:fs'
import path from 'node:path'

import { locate, locateArchived } from './cards'
import { parseFrontmatter } from './frontmatter'
import { planHeading, readPlan, type PlanFile } from './plans'
import { parseSourceRef, type SourceRef } from './source'
import type { Meta } from './types'
import type { SourceLink } from './view/types'

// A plan by its id, in `plans/` or `plans/archive/`: `readPlan` follows the id, not the name.
function planById(id: number): PlanFile | null {
  const found = readPlan(`plans/${id}-.md`)
  return found?.text.trim() ? found : null
}

const planLink = (id: number): SourceLink | null => {
  const plan = planById(id)
  return plan && { kind: 'plan', ref: String(id), title: planHeading(plan.text) }
}

function cardLink(id: number): SourceLink | null {
  const open = locate(id)
  const found = open ?? locateArchived(id)
  if (!found) return null
  try {
    const file = found.kind === 'group' ? path.join(found.target, 'root.md') : found.target
    const title = parseFrontmatter(fs.readFileSync(file, 'utf8')).meta?.title ?? ''
    return { kind: 'card', ref: String(id), title, ...(open ? {} : { archived: true }) }
  } catch {
    return null
  }
}

function urlLink(url: string): SourceLink {
  let host = url
  try {
    host = new URL(url).host
  } catch {
    // drawn under the address itself
  }
  return { kind: 'url', ref: url, title: host }
}

function link(ref: SourceRef): SourceLink | null {
  if (ref.kind === 'plan') return planLink(ref.id)
  if (ref.kind === 'card') return cardLink(ref.id)
  return urlLink(ref.url)
}

/** Resolve only the card's stored sources. */
export function cardSources(meta: Pick<Meta, 'source'>): SourceLink[] {
  const out: SourceLink[] = []
  const put = (found: SourceLink | null) => {
    if (found && !out.some((have) => have.kind === found.kind && have.ref === found.ref)) out.push(found)
  }
  for (const raw of meta.source) {
    const ref = parseSourceRef(raw)
    if (ref) put(link(ref))
  }
  return out
}

// The plan or item behind one link, whole.
