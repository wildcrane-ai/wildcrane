import { cloudFlows } from './cloud-studios'
import type { StudioDef } from './studio-def'
export { parseStudioFile, type StudioDef } from './studio-def'

export function studioFileText(def: StudioDef): string {
  const { id, rules, previews, ...meta } = def
  const fields = Object.entries(meta).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
  if (previews.length) {
    fields.push('previews:', ...previews.map(({ id, title, description, icon }) =>
      `  ${JSON.stringify(id)}: ${JSON.stringify({ title, description, icon })}`))
  }
  return `---\n${fields.join('\n')}\n---\n\n${rules}\n`
}

// ---- Cloud's -----------------------------------------------------------------

/** The official studios this board runs, read-only. */
export const builtinDefs = (): StudioDef[] => cloudFlows().filter((f) => f.builtIn).map((f) => f.def)

/** Workspace studios are read from Cloud. Drafts are ordinary local folders. */
export function boardStudioDefs(): { defs: StudioDef[]; problems: string[] } {
  return { defs: cloudFlows().filter((f) => !f.builtIn).map((f) => f.def), problems: [] }
}
