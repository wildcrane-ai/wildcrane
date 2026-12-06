import { createHash } from 'node:crypto'

import index from '../docs/index.md'
import studioMd from '../docs/studio-md.md'
import akbCli from '../docs/akb-cli.md'
import previews from '../docs/previews.md'
import previewFrames from '../docs/preview-frames.md'
import dashboard from '../docs/dashboard.md'
import { componentCacheFiles } from './components'
import { bundledCacheDirectory, materializeReadOnlyCache } from './machine/read-only-cache'
import { DOC_TOPICS } from './shared/guide-topics'
import { SKILL_VERSION } from '../version'

export const documents = {
  index,
  'studio-md': studioMd,
  'akb-cli': akbCli,
  previews,
  'preview-frames': previewFrames,
  dashboard,
} satisfies Record<typeof DOC_TOPICS[number], string>

const sources = [...Object.entries(documents).map(([topic, text]) => [`${topic}.md`, text] as const),
  ...componentCacheFiles().map(([name, text]) => [`components/${name}`, text] as const)]
const hash = createHash('sha256').update(JSON.stringify(sources)).digest('hex').slice(0, 12)

export function materializeDocs(): string {
  const files = new Map(sources.map(([name, text]) => [name, Buffer.from(text)]))
  return materializeReadOnlyCache(bundledCacheDirectory(`docs@${SKILL_VERSION}-${hash}`), files)
}
