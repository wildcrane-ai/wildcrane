import fs from 'node:fs'
import path from 'node:path'

import { AGENT_MEMORY, MEMORY } from './paths'
import { PLANNER, PLANNING_FILE, PLANNING_STARTER } from './planning-memory'

// What a scaffold made: the path, the files it wrote, and whether the folder itself is new.
export interface Scaffolded {
  dir: string
  made: string[]
  fresh: boolean
}

const PLANNER_MEMORY_FILES = [PLANNING_FILE] as const

export const BOARD_MEMORY_FILES = ['readme.md', 'project.md', 'goal-suggestions.md'] as const

// Each starter is a short header telling the next reader what the file is for; the flows
// fill in the rest over time. Plain language, to match the skill.
const STARTERS: Record<string, string> = {
  'readme.md': `# Shipped

User-facing work that has shipped, one line each — a link to the published doc that
covers it, or a plain-words note.

_(nothing recorded yet — the first finished task fills it in.)_
`,
  [PLANNING_FILE]: PLANNING_STARTER,
  // Only a header: `describe-project` writes the body, and runs while there is none (#1268).
  'project.md': `# Project

What the project is today, from its users' side. Rewritten whole by \`akb memory describe-project\`;
edits here do not last.
`,
  'goal-suggestions.md': '# Goal suggestions\n',
}

const setOf = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, STARTERS[name]!]))

export function scaffoldProjectMemory(): Scaffolded | null {
  const board = scaffoldMemoryDir(MEMORY, setOf(BOARD_MEMORY_FILES))
  const planner = scaffoldMemoryDir(agentMemoryDir(PLANNER), setOf(PLANNER_MEMORY_FILES))
  return board ?? planner
}

function scaffoldMemoryDir(dir: string, set: Record<string, string>): Scaffolded | null {
  const existed = fs.existsSync(dir)
  fs.mkdirSync(dir, { recursive: true })
  const made: string[] = []
  for (const [name, body] of Object.entries(set)) {
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, body)
      made.push(name)
    }
  }
  if (!existed) return { dir, made, fresh: true }
  return made.length ? { dir, made, fresh: false } : null
}

/** Where agent memories live. */
export const RESERVED_MEMORY_DIR = 'agents'
/** Where each studio's memory lives (#656), `memory/studios/<studio>/`. */
export const STUDIO_MEMORY_DIR = 'studios'

export const agentMemoryDir = (agent: string): string =>
  path.join(AGENT_MEMORY, agent)

export const agentMemoryFile = (agent: string, name: string): string => path.join(agentMemoryDir(agent), name)

// The `.md` files actually in one agent's folder, sorted.
const writtenMemoryNames = (agent: string): string[] => {
  try {
    return fs
      .readdirSync(agentMemoryDir(agent), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

/** The files an agent owns, by name — the planner's record, or what a spec agent has written. */
export const memoryNamesOf = (agent: string): readonly string[] =>
  agent === PLANNER ? PLANNER_MEMORY_FILES : writtenMemoryNames(agent)

/** Those files' paths — what a roster lists and a delete removes. */
export const agentMemoryFiles = (agent: string): string[] =>
  memoryNamesOf(agent).map((name) => agentMemoryFile(agent, name))

/** Directory hints only; memory contents stay on disk for on-demand reads. */
export function memoryDirectories(board?: string): string[] {
  const root = board ? path.join(board, 'memory') : MEMORY
  const walk = (dir: string, depth: number, scoped = true): string[] => {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
    return entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).flatMap(e => {
      const target = path.join(dir, e.name)
      return depth === 1 ? (!scoped || ['project', 'workspace'].includes(e.name) ? [target] : []) : walk(target, depth - 1, scoped)
    })
  }
  return [
    root,
    ...walk(path.join(root, 'previews'), 3),
    ...walk(path.join(root, 'studios'), 1, false),
    path.join(root, 'agents', PLANNER),
  ].filter(dir => fs.existsSync(dir)).map(dir => `${dir}/`)
}
