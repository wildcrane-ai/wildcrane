import fs from 'node:fs'
import { cardFile } from '../cards'
import { parseFrontmatter } from '../frontmatter'
import { maskPreviewLines, scanCardLines } from '../shared/card-lines'

// Sections included in the agent's approved requirements context.
const APPROVED = [
  /^##\s+Worth noting\s*$/i,
  /^##\s+Done when\s*$/i,
  /^##\s+Scope\s*$/i,
  /^##\s+Scope out\s*$/i,
  // `skill` is the word a spec section carries now; `agent` is the word it carried before
  // #403, and a card written by an older release still has to travel whole.
  /^##\s+By\s+`[^`]+`\s+(skill|agent)\s*$/i,
]

const isApproved = (heading: string): boolean => APPROVED.some((re) => re.test(heading))

export function readApprovedRequirements(cardId: number): string {
  const file = cardFile(cardId)
  if (!file) return ''
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  const { meta, body } = parseFrontmatter(text)
  if (!meta) return ''
  const out: string[] = []
  if (meta.title) out.push(`# ${meta.title}`, '')
  // The opening paragraph is everything before the first heading. The `<!-- agent -->`
  // boundary is a marker, not content, so it never travels.
  const opening: string[] = []
  const sections: string[] = []
  let keeping = false
  let started = false
  let implementationNotes = false
  const lines = body.split('\n')
  const { visible } = scanCardLines(lines)
  const previews = maskPreviewLines(body, visible)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const previewEnd = implementationNotes ? previews.get(index) : undefined
    if (previewEnd !== undefined) {
      const approved = sections.length ? sections : opening
      approved.push('', lines.slice(index, previewEnd).join('\n'), '')
      index = previewEnd - 1
      continue
    }
    const heading = visible[index]!
    if (/^ {0,3}##\s/.test(heading)) {
      started = true
      const title = heading.trim().replace(/\s*#+$/, '')
      keeping = isApproved(title)
      implementationNotes = /^##\s+Worth noting after implementation$/i.test(title)
      if (keeping) sections.push('', line)
      continue
    }
    if (/^\s*<!--\s*agent\s*-->\s*$/.test(heading)) {
      implementationNotes = false
      continue
    }
    if (!started) opening.push(line)
    else if (keeping) sections.push(line)
  }
  out.push(opening.join('\n').trim())
  out.push(sections.join('\n').trim())
  // A dropped section leaves the blank lines that framed it, so the copy is squeezed back
  // to one blank line between blocks — it is read by a person as well as by an agent.
  return out.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}
