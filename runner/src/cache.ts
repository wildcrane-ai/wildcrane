// What the Runner keeps of a project here is a cache, rebuilt from Cloud by the next job (#2147):
// a linked folder keeps it in `.akb/`; `cache/<project>/` is left from before tasks needed one (#516).
// A project unused for 7 days, or no longer the account's, goes — the whole cache folder, or a
// linked folder's `.akb/` alone — unless a job runs there, a delivery is paused there (#2128), or
// its last write to Cloud failed.

import { pendingConflicts } from '../../cli/src/lib/shared/board-conflicts'

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { sweepVersions } from '../../cli/src/lib/agent/cloud-studios'
import { readSession } from '../../cli/src/lib/cloud/session'
import { linkedProject } from '../../cli/src/lib/cloud/tasks'
import { hasLegacyProjectState, projectStateDir } from '../../cli/src/lib/machine/project'
import { readDeliveryRows } from '../../cli/src/lib/machine/run-state'
import { scopedStateDir, signedOutStateDir } from '../../cli/src/lib/machine/runner'
import * as api from './api'
import { allowedProjects, otherAccountProjects } from './folders'
import { runnerHome } from './home'

export const IDLE_MS = 7 * 24 * 60 * 60_000
export const SWEEP_MS = 24 * 60 * 60_000

const PROJECT_ID = /^[\w-]{1,100}$/

export const cacheRoot = () => path.join(scopedStateDir(runnerHome()) ?? signedOutStateDir(runnerHome()), 'cache')

export function cacheDir(project: string): string {
  if (!PROJECT_ID.test(project)) throw new Error('This job names no project.')
  return path.join(cacheRoot(), project)
}

const akbDir = (dir: string) => path.join(dir, '.akb')
const projectFile = (dir: string) => path.join(akbDir(dir), 'project.json')
const usedFile = (dir: string) => path.join(akbDir(dir), 'used.json')
const unsentFile = (dir: string) => path.join(akbDir(dir), 'unsent')

export function markUsed(dir: string, at = Date.now()): void {
  fs.mkdirSync(akbDir(dir), { recursive: true })
  fs.writeFileSync(usedFile(dir), `${JSON.stringify({ at })}\n`)
}

function usedAt(dir: string): number | null {
  try {
    const at = (JSON.parse(fs.readFileSync(usedFile(dir), 'utf8')) as { at?: unknown }).at
    return typeof at === 'number' ? at : null
  } catch {
    return null
  }
}

/** The folder's last write to Cloud failed. */
export const unsent = (dir: string) => fs.existsSync(unsentFile(dir))

/** Whether the folder's last write to Cloud failed. */
export function markUnsent(dir: string, unsent: boolean): void {
  if (!unsent) return void fs.rmSync(unsentFile(dir), { force: true })
  fs.mkdirSync(akbDir(dir), { recursive: true })
  fs.writeFileSync(unsentFile(dir), '')
}

const holds = new Map<string, number>()

/** Keep `dir` while a job works there; the answer lets it go. */
const holdsDir = () => path.join(runnerHome(), 'holds')
const holdFile = (dir: string) => path.join(holdsDir(), `${crypto.createHash('sha256').update(dir).digest('hex')}.${process.pid}`)

export function hold(dir: string): () => void {
  dir = realpath(dir)
  fs.mkdirSync(holdsDir(), { recursive: true, mode: 0o700 })
  fs.writeFileSync(holdFile(dir), '', { mode: 0o600 })
  holds.set(dir, (holds.get(dir) ?? 0) + 1)
  let held = true
  return () => {
    if (!held) return
    held = false
    const left = holds.get(dir)! - 1
    if (left) holds.set(dir, left)
    else { holds.delete(dir); fs.rmSync(holdFile(dir), { force: true }) }
  }
}

/** A delivery akb still holds open on the folder's board: one stopped by the user, kept for a resume. */
function paused(dir: string): boolean {
  try {
    const state = projectStateDir(path.join(akbDir(dir), 'kanban'))
    return [...readDeliveryRows(state).values()].some(d => d && !['finished', 'failed', 'cancelled'].includes(String(d.status)))
  } catch {
    return true
  }
}

/** A job works in the folder. */
export function busy(dir: string): boolean {
  dir = realpath(dir)
  if (holds.has(dir)) return true
  const prefix = path.basename(holdFile(dir)).split('.')[0] + '.'
  try {
    return fs.readdirSync(holdsDir()).filter((file) => file.startsWith(prefix)).some((file) => {
      try { process.kill(Number(file.split('.')[1]), 0); return true }
      catch { fs.rmSync(path.join(holdsDir(), file), { force: true }); return false }
    })
  } catch { return false }
}

function conflicted(dir: string): boolean {
  try { return pendingConflicts(path.join(dir, '.akb', 'kanban')).length > 0 } catch { return true }
}
function legacyState(dir: string): boolean {
  try { return hasLegacyProjectState(path.join(akbDir(dir), 'kanban')) } catch { return true }
}
export const kept = (dir: string) => busy(dir) || unsent(dir) || legacyState(dir) || paused(dir) || conflicted(dir)

function hasDeliveryWorkspaces(dir: string): boolean {
  try {
    return !!fs.lstatSync(path.join(akbDir(dir), 'worktrees'), { throwIfNoEntry: false })
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' }
}

function hasDirEntries(target: string): boolean {
  try {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!stat) return false
    return stat.isDirectory() ? fs.readdirSync(target).length > 0 : true
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' }
}

/** Read local project ownership from `.akb/base.json`, falling back to `.akb/project.json`. */
export function localProject(dir: string): string | null {
  dir = realpath(dir)
  const linked = linkedProject(dir)
  if (linked.ok && linked.value && PROJECT_ID.test(linked.value)) return linked.value
  try {
    const marker = JSON.parse(fs.readFileSync(projectFile(dir), 'utf8')) as { project?: unknown }
    const id = typeof marker?.project === 'string' ? marker.project.trim() : ''
    if (id && PROJECT_ID.test(id)) return id
  } catch {
    // No marker file.
  }
  return null
}

/** Write the minimal non-sensitive `.akb/project.json` ownership marker. */
export function writeProjectMarker(dir: string, project: string): void {
  if (!PROJECT_ID.test(project)) return
  dir = realpath(dir)
  const file = projectFile(dir)
  const content = `${JSON.stringify({ project })}\n`
  try {
    if (fs.readFileSync(file, 'utf8') === content) return
  } catch { /* Not written yet. */ }
  fs.mkdirSync(akbDir(dir), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, file)
}

/** Whether `dir` is kept for `project` specifically; residue from another project never deadlocks unbind. */
export function keptForProject(dir: string, project: string): boolean {
  dir = realpath(dir)
  if (busy(dir)) return true
  const owner = localProject(dir)
  if (owner && owner !== project) return false
  return kept(dir)
}

/** Empty `.akb/` only when it belongs to `project` (or has no recorded owner). */
export function clearAkbForProject(dir: string, project: string): boolean {
  dir = realpath(dir)
  const owner = localProject(dir)
  if (owner && owner !== project) return false
  return clearAkb(dir)
}

const SIGN_OUT_KEEP = new Set(['project.json', 'worktrees', 'handoffs'])

/** Layered cleanup on sign-out / account switch: drop rebuildable sensitive caches while keeping
 *  the minimal `.akb/project.json` marker, unfinished `worktrees/` / `handoffs/`, and unsent work. */
export function cleanAkbForSignOut(dir: string): boolean {
  dir = realpath(dir)
  const akb = akbDir(dir)
  const stat = fs.lstatSync(akb, { throwIfNoEntry: false })
  if (!stat?.isDirectory()) return false
  const owner = localProject(dir)
  if (kept(dir)) {
    if (owner) writeProjectMarker(dir, owner)
    return false
  }
  if (owner) writeProjectMarker(dir, owner)
  let entries: string[]
  try {
    entries = fs.readdirSync(akb)
  } catch {
    return false
  }
  for (const name of entries) {
    if (SIGN_OUT_KEEP.has(name)) continue
    fs.rmSync(path.join(akb, name), { recursive: true, force: true })
  }
  return true
}

const lastSubjectFile = () => path.join(runnerHome(), 'accounts', '.last-subject')

/** Track the active account and run layered `.akb/` cleanup on previously used folders when switching accounts. */
export function noteActiveAccount(subject = readSession(runnerHome())?.subject): string[] {
  if (!subject) return []
  const file = lastSubjectFile()
  let previous = ''
  try { previous = fs.readFileSync(file, 'utf8').trim() } catch { /* First recorded login. */ }
  const cleaned: string[] = []
  if (previous && previous !== subject) {
    for (const dir of otherAccountProjects(subject)) {
      if (cleanAkbForSignOut(dir)) cleaned.push(dir)
    }
  }
  if (previous !== subject) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${subject}\n`, { mode: 0o600 })
    fs.renameSync(tmp, file)
  }
  return cleaned
}

/** Whether `.akb/` holds unmerged workspaces, handoffs, unsent writes, conflicts or paused deliveries. */
export function dirtyAkb(dir: string): boolean {
  dir = realpath(dir)
  return unsent(dir) || legacyState(dir) || paused(dir) || conflicted(dir)
    || hasDirEntries(path.join(akbDir(dir), 'worktrees'))
    || hasDirEntries(path.join(akbDir(dir), 'handoffs'))
}

export interface LocalAkbStatus {
  project: string | null
  busy: boolean
  dirty: boolean
}

export function inspectAkb(dir: string): LocalAkbStatus {
  dir = realpath(dir)
  return { project: localProject(dir), busy: busy(dir), dirty: dirtyAkb(dir) }
}

/** Empty a linked folder's `.akb/`, its own files untouched; false when it is kept. */
export function clearAkb(dir: string): boolean {
  dir = realpath(dir)
  if (kept(dir) || hasDeliveryWorkspaces(dir) || fs.existsSync(path.join(akbDir(dir), 'handoffs'))) return false
  let entries: string[]
  try {
    entries = fs.readdirSync(akbDir(dir))
  } catch {
    return true
  }
  for (const name of entries) fs.rmSync(path.join(akbDir(dir), name), { recursive: true, force: true })
  return true
}

/** Force-empty `.akb/` after user confirmation; refuses while a job holds the folder. */
export function forceClearAkb(dir: string): boolean {
  dir = realpath(dir)
  if (busy(dir)) return false
  const akb = akbDir(dir)
  const stat = fs.lstatSync(akb, { throwIfNoEntry: false })
  if (!stat) return true
  if (stat.isSymbolicLink()) {
    fs.rmSync(akb, { force: true })
    return true
  }
  const hadWorktrees = !!fs.lstatSync(path.join(akb, 'worktrees'), { throwIfNoEntry: false })
  let entries: string[]
  try {
    entries = fs.readdirSync(akb)
  } catch {
    return true
  }
  for (const name of entries) fs.rmSync(path.join(akb, name), { recursive: true, force: true })
  if (hadWorktrees) {
    try {
      execFileSync('git', ['-C', dir, 'worktree', 'prune'], { timeout: 15_000, stdio: 'ignore' })
    } catch {
      // Not a Git repository or git unavailable.
    }
  }
  return true
}

interface Access {
  projects: Set<string>
  folders: Map<string, string>
}

/** The account's projects and this computer's folders; null when Cloud cannot say. */
async function readAccess(machineId: string): Promise<Access | null> {
  if (!readSession()) return null
  const [folders, elsewhere] = await Promise.all([api.listFolders(machineId), api.listElsewhere(machineId)])
  if (!folders.ok || !elsewhere.ok) return null
  return {
    projects: new Set([...folders.value.folders.map((f) => f.project), ...elsewhere.value.projects.map((p) => p.project)]),
    folders: new Map(folders.value.folders.map((f) => [realpath(f.path), f.project])),
  }
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

/** Unused for longer than `IDLE_MS`. A folder with no record starts counting now. */
function idle(dir: string, now: number, stampMissing = true): boolean {
  const at = usedAt(dir)
  if (at === null && stampMissing) markUsed(dir, now)
  return at !== null && now - at > IDLE_MS
}

/** Clean the cache; answers the folders it cleaned. */
export async function sweepCache(machineId: string, now = Date.now()): Promise<string[]> {
  if (!scopedStateDir(runnerHome())) return []
  const access = await readAccess(machineId)
  const swept: string[] = []
  let cached: fs.Dirent[] = []
  try {
    cached = fs.readdirSync(cacheRoot(), { withFileTypes: true })
  } catch {
    // Nothing cached yet.
  }
  for (const e of cached) {
    const dir = path.join(cacheRoot(), e.name)
    if (!e.isDirectory() || kept(dir) || fs.existsSync(path.join(dir, '.git'))) continue
    const gone = access && !access.projects.has(e.name)
    if ((idle(dir, now) || gone) && !hasDeliveryWorkspaces(dir) && !fs.existsSync(path.join(akbDir(dir), 'handoffs'))) {
      fs.rmSync(dir, { recursive: true, force: true })
      swept.push(dir)
    }
  }
  const allowed = allowedProjects()
  for (const rawDir of allowed) {
    const dir = realpath(rawDir)
    let held: string[] = []
    try {
      held = fs.readdirSync(akbDir(dir))
    } catch {
      // Never worked in.
    }
    if (!held.length) continue
    const owner = localProject(dir)
    const bound = access?.folders.get(dir)
    // Never touch or clear `.akb/` belonging to a different project/account.
    if (owner && access && (bound ? bound !== owner : !access.projects.has(owner))) continue
    const gone = Boolean(access && !bound)
    if ((idle(dir, now, Boolean(access)) || gone) && clearAkb(dir)) swept.push(dir)
  }
  return swept
}

/** Keep versions used by unfinished tasks and saved task conversations. */
export const sweepStudios = (): Promise<string[]> =>
  sweepVersions(async (task) => {
    const read = await api.readTask(task)
    if (read.ok) return read.value.status === 'done' || read.value.status === 'cancelled'
    return read.code === 'not_found' ? 'gone' : null
  })
