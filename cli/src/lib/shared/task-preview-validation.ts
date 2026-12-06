import { numberOfCard } from './board-files.ts'
import type { SourceProblem } from './preview-blocks.ts'

export const describeTaskPreviewProblems = (problems: readonly SourceProblem[]): string =>
  problems.map(p => `#${numberOfCard(p.file)} ${p.file}:${p.line}:${p.column} — ${p.message}. ${p.hint}`).join('\n')
