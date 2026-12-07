import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { scanCardLines } from './shared/card-lines'
import { LEGACY_MODULE_MAP } from './shared/board-files'

export const PLANNER = 'planner'
const PLANNER_DIR = 'memory/agents/planner'
export const PLANNING_FILE = 'planning.md'
export const PLANNING_PATH = `${PLANNER_DIR}/${PLANNING_FILE}`

const categories = { 'decisions.md': 'Decisions', 'rejected.md': 'Rejections', 'redesign.md': 'Redesign' } as const
export const PLANNING_STARTER = '# Planning memory\n\n' + Object.values(categories).map(title => `## ${title}\n`).join('\n')

function legacyScope(file: string) {
  if (!file.startsWith(PLANNER_DIR + '/')) return
  const parts = file.slice(PLANNER_DIR.length + 1).split('/')
  const name = parts.at(-1)!
  if (!Object.hasOwn(categories, name) || parts.length > 2) return
  const scope = parts.length === 2 ? parts[0]! : ''
  if (parts.length === 2 && (!/^[^./\\\s][^/\\\r\n]*$/.test(scope) || ['decisions', 'rejected', 'redesign'].includes(scope))) return
  return { scope, category: categories[name as keyof typeof categories] }
}

export const isLegacyPlanningPath = (file: string) => legacyScope(file) !== undefined

type Section = { title: string; start: number; end: number }

function sections(lines: string[], pattern: RegExp): Section[] {
  const out: Section[] = []
  for (const [index, line] of scanCardLines(lines).visible.entries()) {
    const header = pattern.exec(line)
    if (!header) continue
    if (out.length) out.at(-1)!.end = index
    out.push({ title: header[1]!.trim(), start: index, end: lines.length })
  }
  return out
}

function trimBlank(lines: string[]): string[] {
  const start = lines.findIndex(line => line.trim())
  if (start < 0) return []
  let end = lines.length
  while (!lines[end - 1]!.trim()) end--
  return lines.slice(start, end)
}

function insert(lines: string[], at: number, addition: string[]) {
  let end = at
  while (end > 0 && !lines[end - 1]!.trim()) end--
  lines.splice(end, at - end, ...(end ? [''] : []), ...addition, '')
}

function ensureSection(lines: string[], level: string, title: string): Section {
  const find = () => sections(lines, new RegExp(`^ {0,3}${level}[ \t]+(.+)$`)).find(section => section.title === title)
  const held = find()
  if (held) return held
  insert(lines, lines.length, [`${level} ${title}`])
  return find()!
}

// Each list item includes its continuation lines. Preserve prose and code as whole blocks.
function entries(lines: string[]): string[] {
  const visible = scanCardLines(lines).visible
  const starts = [0, ...visible.flatMap((line, i) => i && /^(?:[-*+] |\d+[.)] )/.test(line) ? [i] : [])]
  return starts.map((start, i) => trimBlank(lines.slice(start, starts[i + 1])).join('\n')).filter(Boolean)
}

function legacyTopics(text: string, scope: string) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const { visible, fence, comment } = scanCardLines(lines)
  // An unfinished code block or comment could hide all later sections in the combined file.
  if (fence || comment) return null
  for (const [index, line] of visible.entries()) {
    if (!line) continue
    const heading = /^( {0,3})(#{3,6})( +.*)$/.exec(line)
    if (heading) lines[index] = heading[1] + '#'.repeat(Math.min(heading[2]!.length + 2, 6)) + heading[3]
    if (scope) {
      // Relative link destinations were written one level deeper.
      lines[index] = lines[index]!.replace(/(\]\(<?|^ {0,3}\[[^\]]+\]:\s*<?)([^\s)>]+)/g, (match, prefix: string, target: string) =>
        /^(?:[a-z][a-z+\d.-]*:|[/#?])/i.test(target) ? match : prefix + path.posix.join(scope, target))
    }
  }
  const topics = sections(lines, /^ {0,3}#{1,2} +(.+)$/)
  return [{ title: '', start: -1, end: topics[0]?.start ?? lines.length }, ...topics]
    .map(({ title, start, end }) => ({ title, entries: entries(lines.slice(start + 1, end)) }))
}

export function mergePlanningMemory(current: string | null, sources: ReadonlyMap<string, string>) {
  const lines = (current ?? PLANNING_STARTER).replace(/\r\n/g, '\n').split('\n')
  const { fence, comment } = scanCardLines(lines)
  const merged: string[] = []
  if (fence || comment) return { content: current, merged }
  for (const [file, text] of [...sources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const legacy = legacyScope(file)
    if (!legacy) continue
    const topics = legacyTopics(text, legacy.scope)
    if (!topics) continue
    const scope = legacy.scope ? `Scope: ${legacy.scope}` : 'Project-wide'
    for (const topic of topics) {
      if (!topic.entries.length) continue
      const category = ensureSection(lines, '##', legacy.category)
      const categoryLines = lines.slice(category.start + 1, category.end)
      const bucket = ensureSection(categoryLines, '###', scope)
      const scopeLines = categoryLines.slice(bucket.start + 1, bucket.end)
      const section = ensureSection(scopeLines, '####', topic.title || 'General')
      const seen = new Set(entries(scopeLines.slice(section.start + 1, section.end)))
      const additions = [...new Set(topic.entries)].filter(entry => !seen.has(entry))
      if (additions.length) insert(scopeLines, section.end, additions.join('\n\n').split('\n'))
      categoryLines.splice(bucket.start + 1, bucket.end - bucket.start - 1, ...scopeLines)
      lines.splice(category.start + 1, category.end - category.start - 1, ...categoryLines)
    }
    merged.push(file)
  }
  return { content: merged.length ? trimBlank(lines).join('\n') + '\n' : current, merged }
}

/** Read only regular board files and avoid following legacy symlinks. */
export function planningFileAt(board: string, file: string): string | null {
  let at = board
  const parts = file.split('/')
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part)
    const stat = fs.lstatSync(at, { throwIfNoEntry: false })
    if (!stat || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) return null
  }
  return fs.readFileSync(at, 'utf8')
}

export function savePlanningMemory(board: string, content: string, expected: string | null): boolean {
  const file = path.join(board, PLANNING_PATH)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx' })
    if (planningFileAt(board, PLANNING_PATH) !== expected || expected === null && fs.lstatSync(file, { throwIfNoEntry: false })) return false
    fs.renameSync(temporary, file)
    return true
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export function upgradeLocalPlanningMemory(board: string): void {
  const dir = path.join(board, PLANNER_DIR)
  const sources = new Map<string, string>()
  if (['memory', 'memory/agents', PLANNER_DIR].every(file => fs.lstatSync(path.join(board, file), { throwIfNoEntry: false })?.isDirectory())) {
    const files = fs.readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory()
      ? fs.readdirSync(path.join(dir, item.name)).map(name => `${PLANNER_DIR}/${item.name}/${name}`)
      : [`${PLANNER_DIR}/${item.name}`])
    for (const file of files.filter(isLegacyPlanningPath)) {
      const content = planningFileAt(board, file)
      if (content !== null) sources.set(file, content)
    }
  }
  if (sources.size) {
    const current = planningFileAt(board, PLANNING_PATH)
    const { content, merged } = mergePlanningMemory(current, sources)
    if (content !== null && (content === current || savePlanningMemory(board, content, current))) {
      for (const file of merged) {
        if (planningFileAt(board, file) === sources.get(file)) fs.rmSync(path.join(board, file))
      }
    }
  }
  if (fs.lstatSync(path.join(board, LEGACY_MODULE_MAP), { throwIfNoEntry: false })?.isFile()) fs.rmSync(path.join(board, LEGACY_MODULE_MAP))
}
