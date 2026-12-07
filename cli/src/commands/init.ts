import fs from 'node:fs'
import path from 'node:path'

import { rel, writeRootIgnoreIfMissing, KANBAN, TODO, README, CONFIG, KANBAN_GITIGNORE, ROOT_GITIGNORE } from '../lib/paths'
import { CONFIG_TEMPLATE } from '../lib/config-template'
import { say } from '../lib/io'
import { scaffoldProjectMemory, type Scaffolded } from '../lib/memory'
import { upgradeLocalPlanningMemory } from '../lib/planning-memory'
import { runnerBoardRoot } from '../lib/machine/project'
import { TASKS_HEADING } from '../lib/readme'
import { cleanRuntimeConfig } from '../lib/agent/runtimes'
import type { MoveResult } from '../lib/types'

function boardReadme(): string {
  return `# Board

Open tasks for the kanban board. One card per file. Ids are global and never reused —
the number at the front of a filename is the task id.

## ${TASKS_HEADING}

_(none)_
`
}

function writeConfigIfMissing() {
  if (fs.existsSync(CONFIG)) return false
  fs.mkdirSync(KANBAN, { recursive: true })
  fs.writeFileSync(CONFIG, CONFIG_TEMPLATE)
  return true
}

const IGNORE_RULES = [
  { line: '.env', comment: "# The board's API keys — never commit them." },
]

function writeGitignoreIfMissing(): boolean {
  fs.mkdirSync(KANBAN, { recursive: true })
  const text = fs.existsSync(KANBAN_GITIGNORE) ? fs.readFileSync(KANBAN_GITIGNORE, 'utf8') : ''
  const has = (rule: { line: string }): boolean => text.split('\n').some((line) => line.trim() === rule.line)
  const missing = IGNORE_RULES.filter((rule) => !has(rule))
  if (!missing.length) return false
  const block = missing.map((rule) => `${rule.comment}\n${rule.line}\n`).join('')
  const separator = !text || text.endsWith('\n') ? '' : '\n'
  fs.writeFileSync(KANBAN_GITIGNORE, `${text}${separator}${block}`)
  return true
}

function writeSkeletonIfMissing(): string[] {
  const added: string[] = []
  if (!fs.existsSync(TODO)) {
    fs.mkdirSync(TODO, { recursive: true })
    added.push(`${rel(TODO)}/`)
  }
  if (!fs.existsSync(README)) {
    fs.writeFileSync(README, boardReadme())
    added.push(rel(README))
  }
  return added
}

// Releases are retired (#1671): drop `releases.md` and every card's `release:` line, open or
// archived. `.release-summaries/` stays as the record of what each closed release held.
export function cmdInit(): MoveResult {
  if (fs.existsSync(KANBAN)) {
    const cleaned = cleanRuntimeConfig()
    if (!cleaned.ok) say(cleaned.error ?? 'Could not clean runtime settings.')
    const added: string[] = [
      ...writeSkeletonIfMissing(),
      writeConfigIfMissing() && rel(CONFIG),
      writeGitignoreIfMissing() && rel(KANBAN_GITIGNORE),
      writeRootIgnoreIfMissing() && rel(ROOT_GITIGNORE),
    ].filter(Boolean) as string[]
    const runnerRoot = runnerBoardRoot(KANBAN)
    if (!runnerRoot || !fs.existsSync(path.join(runnerRoot, '.akb', 'base.json'))) upgradeLocalPlanningMemory(KANBAN)
    const scaffolded: Scaffolded[] = []
    const project = scaffoldProjectMemory()
    if (project) scaffolded.push(project)
    say(added.length ? `board already exists at ${rel(KANBAN)}/ — added the missing ${added.join(', ')}` : `board already exists at ${rel(KANBAN)}/ — nothing to do`)
    return { board: rel(KANBAN), created: false, added, memory_paths: scaffolded.map((s) => rel(s.dir)) }
  }
  fs.mkdirSync(TODO, { recursive: true })
  fs.writeFileSync(README, boardReadme())
  writeConfigIfMissing()
  scaffoldProjectMemory()
  writeGitignoreIfMissing()
  writeRootIgnoreIfMissing()
  say(`initialised board at ${rel(KANBAN)}/`)
  return { board: rel(KANBAN), created: true }
}
