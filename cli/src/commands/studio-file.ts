import { deliveryPhase } from '../lib/agent/env'
import { studioWorkflow } from '../lib/agent/studio-def'
import { isCodingStudio } from '../lib/shared/board-files'
import { say } from '../lib/io'
import { die } from '../lib/paths'
import { studioFiles } from '../lib/agent/studio-shared'
import { isAboutFile, safeStudioPath, studioSkills, VERSION_FILE } from '../lib/shared/studio-files'
import type { MoveResult } from '../lib/types'

export function cmdStudioFile(askedStudio: string, askedFile: string): MoveResult {
  const studio = askedStudio.trim()
  const files = studioFiles(studio)
  if (!files) die(`no studio ${studio}`, { kind: 'no-such-studio', studio })
  const file = askedFile.trim().replace(/^\.\//, '')
  const codingWork = deliveryPhase() === 'implement' && isCodingStudio(studio)
  const readable = Object.keys(files!).filter(f => safeStudioPath(f) && f !== VERSION_FILE && !isAboutFile(f) &&
    !(codingWork && f === 'references/land.md')).sort()
  if (!readable.includes(file)) {
    die(`${studio} has no ${file}. It has: ${readable.join(', ')}.`, { kind: 'no-such-studio-file', studio, file })
  }
  let text = files![file]!
  if (deliveryPhase() === 'implement') {
    if (file === 'STUDIO.md') text = studioWorkflow(text.replace(/^---\r?\n[^]*?\r?\n---(?:\r?\n|$)/, ''))
    if (codingWork && file === 'references/implement.md') {
      text = text.split('\n').filter(line => !/\]\((?:\.\/)?land\.md\)/.test(line)).join('\n')
    }
  }
  say(text)
  return { studio, file, text }
}

export function cmdStudioSkills(studio: string): MoveResult {
  const files = studioFiles(studio.trim())
  if (!files) die('no studio ' + studio, { kind: 'no-such-studio', studio })
  const skills = studioSkills(files!)
  for (const { name, description } of skills) say(name + '  ' + description)
  return { skills }
}
