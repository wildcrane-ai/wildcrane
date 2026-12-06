import { studioById, studios } from '../lib/agent/studios'
import type { StudioPreview } from '../lib/agent/studio-def'
import { say } from '../lib/io'
import { die } from '../lib/paths'
import { studioDescriptionFor } from '../lib/shared/studio-description'
import type { MoveResult } from '../lib/types'

export function showPreviews(catalog: readonly StudioPreview[]): StudioPreview[] {
  const english = (copy?: Record<string, string>) => copy
    ? studioDescriptionFor(Object.values(copy)[0] ?? '', copy, 'en')
    : ''
  const previews = catalog.map(({ id, title, description, icon }) => ({
    id, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(icon ? { icon } : {}),
  }))
  say(previews.map(({ id, title, description }) =>
    [[id, english(title)].filter(Boolean).join(' · '), english(description)].filter(Boolean).join('\n  ')).join('\n'))
  return previews
}

export function listPreviews(studio?: string): MoveResult {
  const flow = studio ? studioById(studio) : undefined
  if (studio && !flow) die(`No Studio ${studio}`, 'no-such-studio')
  return { previews: showPreviews((flow ? [flow] : studios()).flatMap(item => item.previews)) }
}
