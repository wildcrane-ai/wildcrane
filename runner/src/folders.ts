// 本机 projects.json 保存允许运行的项目目录；插件管理列表，Cloud 只能移除目录。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { readSession } from '../../cli/src/lib/cloud/session'
import { adoptLegacyAccountState, allowedRunnerProjects, readLegacyOwner, readRunnerGrants as readGrants, runnerGrantsFile as projectsFile, runnerGrantsFor, scopedStateDir } from '../../cli/src/lib/machine/runner'
import { runnerHome } from './home'

function realpath(p: string): string | null {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

/** 锁内合并、原子替换，防止两个插件丢失对方的目录更新。 */
function update(change: (list: string[]) => string[]): string[] {
  const home = runnerHome()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const subject = readSession(home)?.subject
  if (subject) adoptLegacyAccountState(home, subject)
  const lock = `${projectsFile(home)}.lock`
  let fd: number
  const until = Date.now() + 2000
  for (;;) {
    try { fd = fs.openSync(lock, 'wx', 0o600); fs.writeFileSync(fd, String(process.pid)); break }
    catch {
      try {
        const pid = Number(fs.readFileSync(lock, 'utf8'))
        if (pid > 0) { try { process.kill(pid, 0) } catch { fs.rmSync(lock, { force: true }) } }
      } catch {}
      if (Date.now() > until) throw new Error('authorization_busy')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  try {
    const held = readGrants(home)
    const before = runnerGrantsFor(held, subject, home)
    const after = [...new Set(change(before))]
    if (subject) {
      if (!held.accounts) {
        const owner = held.legacyOwner ?? readLegacyOwner(home) ?? subject
        held.accounts = { [owner]: held.projects }
        held.legacyOwner = owner
      }
      held.accounts[subject] = after
      held.projects = []
    } else if (!held.accounts) {
      held.projects = after
    }
    const tmp = `${projectsFile(home)}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(held, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, projectsFile(home))
    return before.filter((p) => !after.includes(p))
  } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }) }
}

export function adoptLegacy(): void {
  const home = runnerHome()
  const subject = readSession(home)?.subject
  if (!subject) return
  adoptLegacyAccountState(home, subject)
  if (!readGrants(home).accounts) update((list) => list)
}

export function allowedProjects(subject = readSession(runnerHome())?.subject): string[] {
  return allowedRunnerProjects(runnerHome(), subject)
}

const MANAGED_PROJECT_ID = /^prj_[A-Za-z0-9_-]{1,80}$/

function normPath(p: string): string {
  const n = path.normalize(p).replace(/[\\/]+$/, '') || path.sep
  return process.platform === 'win32' ? n.toLowerCase() : n
}

function withinPath(target: string, root: string): boolean {
  const [t, r] = [normPath(target), normPath(root)]
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep)
}

/** Account-scoped root for Runner-managed project folders (`~/.wildcrane/accounts/<account>/projects`). */
export function managedProjectsRoot(subject = readSession(runnerHome())?.subject, create = false): string | null {
  const state = scopedStateDir(runnerHome(), subject)
  if (!state) return null
  const root = path.join(state, 'projects')
  if (create) {
    if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) return null
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  const stat = fs.lstatSync(root, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) return null
  return realpath(root) ?? path.resolve(root)
}

/** Exact managed folder path for a single project ID under the active account's managed root. */
export function managedProjectDir(project: string, subject = readSession(runnerHome())?.subject): string | null {
  if (!MANAGED_PROJECT_ID.test(project)) return null
  const root = managedProjectsRoot(subject, false)
  if (!root) return null
  return path.join(root, project)
}

/** Existing managed project directories on disk for the active account. */
export function existingManagedProjects(subject = readSession(runnerHome())?.subject): string[] {
  const root = managedProjectsRoot(subject, false)
  if (!root) return []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !MANAGED_PROJECT_ID.test(entry.name)) continue
    const real = realpath(path.join(root, entry.name))
    if (real && withinPath(real, root) && normPath(path.dirname(real)) === normPath(root)) out.push(real)
  }
  return out
}

/** Whether `dir` is an exact managed folder (or subpath inside it) for `project` (or an existing managed project). */
export function isManagedProjectPath(dir: string, project?: string | null, subject = readSession(runnerHome())?.subject): boolean {
  const real = realpath(dir)
  if (!real) return false
  const root = managedProjectsRoot(subject, false)
  if (!root || !withinPath(real, root) || normPath(real) === normPath(root)) return false
  if (project) {
    if (!MANAGED_PROJECT_ID.test(project)) return false
    const expected = path.join(root, project)
    const stat = fs.lstatSync(expected, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false
    const expectedReal = realpath(expected)
    return Boolean(expectedReal && normPath(path.dirname(expectedReal)) === normPath(root) && withinPath(real, expectedReal))
  }
  return existingManagedProjects(subject).some((managed) => withinPath(real, managed))
}

/** Lazily create and authorize only the exact `<managedRoot>/<projectId>` folder. */
export function ensureManagedProjectFolder(dir: string | null | undefined, project: string | null | undefined, subject = readSession(runnerHome())?.subject): string | null {
  if (!dir || !project || !MANAGED_PROJECT_ID.test(project)) return null
  const root = managedProjectsRoot(subject, true)
  if (!root) return null
  const expected = path.join(root, project)
  if (normPath(path.resolve(dir)) !== normPath(expected)) return null
  const stat = fs.lstatSync(expected, { throwIfNoEntry: false })
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) return null
  if (!stat) fs.mkdirSync(expected, { recursive: true, mode: 0o700 })
  const real = realpath(expected)
  if (!real || normPath(path.dirname(real)) !== normPath(root)) return null
  return real
}

/** Resolve and verify `dir` against explicit user grants or the exact managed folder for `project`. */
export function isAuthorizedProjectPath(dir: string | null | undefined, project?: string | null, subject = readSession(runnerHome())?.subject): string | null {
  if (!dir) return null
  const real = realpath(dir)
  if (!real) return null
  if (allowedProjects(subject).some((root) => withinPath(real, root))) return real
  if (isManagedProjectPath(real, project, subject)) return real
  return null
}

export function otherAccountProjects(subject?: string): string[] {
  const home = runnerHome()
  const held = readGrants(home)
  const dirs: string[] = []
  if (held.accounts) {
    for (const [owner, list] of Object.entries(held.accounts)) {
      if (owner !== subject) dirs.push(...list)
    }
  }
  return [...new Set(dirs.flatMap(dir => {
    const real = realpath(dir)
    try { return real && fs.statSync(real).isDirectory() ? [real] : [] } catch { return [] }
  }))]
}

export const allow = (dir: string) => { update((list) => [...list, dir]) }
export const disallow = (dir: string) => {
  const target = realpath(dir) ?? dir
  return update((list) => list.filter((p) => p !== dir && (realpath(p) ?? p) !== target))
}

export type Refusal = 'home' | 'disk' | 'system' | 'missing'

const SYSTEM_MAC = ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/var', '/private', '/opt', '/cores', '/dev']
const SYSTEM_WIN = ['Windows', 'Program Files', 'Program Files (x86)', 'ProgramData']

export interface Where {
  platform: NodeJS.Platform
  home: string
  /** Resolves links; null when the folder is not there. */
  resolve: (p: string) => string | null
}

const here = (): Where => ({ platform: process.platform, home: os.homedir(), resolve: realpath })

/** Why a picked folder cannot be a project, or null when it can. A project is one folder of
 *  the user's: not the home folder or one holding it, not a disk, not the system's or ours. */
export function refusal(picked: string, where: Where = here()): Refusal | null {
  const win = where.platform === 'win32'
  const p = win ? path.win32 : path.posix
  const real = where.resolve(picked)
  if (!real || !p.isAbsolute(real) || (where.resolve === realpath && !fs.statSync(real).isDirectory())) return 'missing'
  const norm = (d: string) => {
    const n = p.normalize(d).replace(/[\\/]+$/, '') || p.sep
    return win ? n.toLowerCase() : n
  }
  const within = (dir: string, root: string) => {
    const [d, r] = [norm(dir), norm(root)]
    return d === r || d.startsWith(r.endsWith(p.sep) ? r : r + p.sep)
  }
  const forms = [picked, real]
  if (forms.some((f) => norm(f) === norm(where.home))) return 'home'
  if (forms.some((f) => norm(f) === norm(p.parse(f).root)) || (!win && forms.some((f) => /^\/Volumes(\/[^/]+)?\/?$/.test(f)))) {
    return 'disk'
  }
  if (forms.some((f) => within(where.home, f))) return 'home'
  if (forms.some((f) => within(f, runnerHome()))) return 'system'
  const system = win ? SYSTEM_WIN.map((s) => p.join(p.parse(real).root, s)) : SYSTEM_MAC
  return forms.some((f) => system.some((s) => within(f, s))) ? 'system' : null
}
