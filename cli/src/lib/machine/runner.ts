import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { readSession } from '../cloud/session'

export const runnerHome = (): string => process.env.WILDCRANE_HOME || path.join(os.homedir(), '.wildcrane')

const ACCOUNTS_DIR = 'accounts'
const LEGACY_OWNER_FILE = '.legacy-owner.json'
const ADOPT_LOCK = '.adopt.lock'
const LEGACY_ENTRIES = ['machine.json', 'secrets.json', 'cache', 'chats', 'studios', path.join('plugin', 'chats.json')] as const

interface LegacyOwnerRecord {
  owner: string
  migrated: boolean
}

export function accountKey(subject: string): string {
  const trimmed = subject.trim()
  if (/^[A-Za-z0-9_-]{1,100}$/.test(trimmed)) return trimmed.toLowerCase()
  const prefix = trimmed.replace(/[^\w-]/g, '_').slice(0, 40) || 'acct'
  return `${prefix}-${createHash('sha256').update(trimmed).digest('hex').slice(0, 12)}`
}

const accountsRoot = (home = runnerHome()): string => path.join(home, ACCOUNTS_DIR)
const legacyOwnerFile = (home = runnerHome()): string => path.join(accountsRoot(home), LEGACY_OWNER_FILE)

function readLegacyOwnerRecord(home = runnerHome()): LegacyOwnerRecord | null {
  try {
    const held = JSON.parse(fs.readFileSync(legacyOwnerFile(home), 'utf8')) as Partial<LegacyOwnerRecord>
    if (typeof held.owner === 'string' && held.owner.trim()) {
      return { owner: held.owner.trim(), migrated: held.migrated === true }
    }
  } catch { /* No adoption record yet. */ }
  return null
}

function readGrantsLegacyOwner(home = runnerHome()): string | undefined {
  try {
    const held = JSON.parse(fs.readFileSync(runnerGrantsFile(home), 'utf8')) as { legacyOwner?: unknown }
    if (typeof held.legacyOwner === 'string' && held.legacyOwner.trim()) return held.legacyOwner.trim()
  } catch { /* No grants file yet. */ }
}

export function readLegacyOwner(home = runnerHome()): string | undefined {
  return readLegacyOwnerRecord(home)?.owner ?? readGrantsLegacyOwner(home)
}

export function hasMultiAccountState(home = runnerHome()): boolean {
  return fs.existsSync(accountsRoot(home)) || Boolean(readLegacyOwner(home))
}

function writeLegacyOwnerRecord(home: string, record: LegacyOwnerRecord): void {
  const dir = accountsRoot(home)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = legacyOwnerFile(home)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function moveLegacyEntry(src: string, dst: string): void {
  const srcStat = fs.lstatSync(src, { throwIfNoEntry: false })
  if (!srcStat) return
  const dstStat = fs.lstatSync(dst, { throwIfNoEntry: false })
  if (dstStat) {
    if (srcStat.isDirectory() && dstStat.isDirectory()) {
      for (const entry of fs.readdirSync(src)) moveLegacyEntry(path.join(src, entry), path.join(dst, entry))
      try { fs.rmdirSync(src) } catch { /* Non-empty directory kept. */ }
    }
    return
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 })
  try {
    fs.renameSync(src, dst)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    fs.cpSync(src, dst, { recursive: true })
    fs.rmSync(src, { recursive: true, force: true })
  }
}

function withAdoptLock<T>(home: string, work: () => T): T {
  const dir = accountsRoot(home)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = path.join(dir, ADOPT_LOCK)
  let fd: number
  const until = Date.now() + 2_000
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600)
      fs.writeFileSync(fd, String(process.pid))
      break
    } catch {
      try {
        const pid = Number(fs.readFileSync(lock, 'utf8'))
        if (pid > 0) {
          try { process.kill(pid, 0) } catch { fs.rmSync(lock, { force: true }) }
        }
      } catch {}
      if (Date.now() > until) throw new Error('account_adoption_busy')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  try { return work() } finally {
    fs.closeSync(fd)
    fs.rmSync(lock, { force: true })
  }
}

/** One-time adoption of legacy root-level state by the first/legacy owner account. */
export function adoptLegacyAccountState(home = runnerHome(), subject = readSession(home)?.subject): string | undefined {
  if (!subject) return undefined
  const target = path.join(accountsRoot(home), accountKey(subject))
  const existing = readLegacyOwnerRecord(home)
  if (existing && (existing.owner !== subject || existing.migrated)) return target
  return withAdoptLock(home, () => {
    const held = readLegacyOwnerRecord(home)
    if (held && (held.owner !== subject || held.migrated)) return target
    const owner = held?.owner ?? readGrantsLegacyOwner(home) ?? subject
    if (owner !== subject) {
      if (!held) writeLegacyOwnerRecord(home, { owner, migrated: false })
      return target
    }
    fs.mkdirSync(target, { recursive: true, mode: 0o700 })
    for (const rel of LEGACY_ENTRIES) {
      moveLegacyEntry(path.join(home, rel), path.join(target, rel))
    }
    writeLegacyOwnerRecord(home, { owner: subject, migrated: true })
    return target
  })
}

/** Per-account state directory, or `home` for unsigned-in local-only environments with no multi-account state. */
export function scopedStateDir(home = runnerHome(), subject = readSession(home)?.subject): string | undefined {
  if (subject) return adoptLegacyAccountState(home, subject)
  return hasMultiAccountState(home) ? undefined : home
}

export const signedOutStateDir = (home = runnerHome()): string => path.join(accountsRoot(home), '_signed_out')

export function runnerMachineFile(home = runnerHome(), subject = readSession(home)?.subject): string {
  const dir = scopedStateDir(home, subject) ?? signedOutStateDir(home)
  return path.join(dir, 'machine.json')
}

export function readRunnerMachineId(home = runnerHome(), subject = readSession(home)?.subject): string | undefined {
  const dir = scopedStateDir(home, subject)
  if (!dir) return undefined
  try {
    const { id } = JSON.parse(fs.readFileSync(path.join(dir, 'machine.json'), 'utf8'))
    if (typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) return id
  } catch { /* No readable identity. */ }
}

export function runnerSocketPath(home = runnerHome()): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\wildcrane-${createHash('sha256').update(home).digest('hex').slice(0, 16)}`
  return path.join(home, 'runner.sock')
}

export function probeRunner(file: string): Promise<true | string | undefined> {
  return new Promise(resolve => {
    const socket = net.connect(file)
    const finish = (result?: true | string) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    const timer = setTimeout(finish, 1_000)
    socket.once('connect', () => finish(true))
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code))
  })
}

export const runnerGrantsFile = (home = runnerHome()): string => path.join(home, 'projects.json')

export interface Grants { projects: string[]; accounts?: Record<string, string[]>; legacyOwner?: string }

export function readRunnerGrants(home = runnerHome()): Grants {
  try {
    const held = JSON.parse(fs.readFileSync(runnerGrantsFile(home), 'utf8')) as Grants
    if (!Array.isArray(held.projects)) throw new Error('invalid_projects')
    return held
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { projects: [] }
    throw error
  }
}

export function runnerGrantsFor(held: Grants, subject?: string, home?: string): string[] {
  if (held.accounts) return subject ? held.accounts[subject] ?? [] : []
  const legacyOwner = held.legacyOwner ?? (home ? readLegacyOwner(home) : undefined)
  if (!subject) return legacyOwner || (home && hasMultiAccountState(home)) ? [] : held.projects
  if (legacyOwner && legacyOwner !== subject) return []
  return held.projects
}

export function allowedRunnerProjects(home: string, subject?: string): string[] {
  return runnerGrantsFor(readRunnerGrants(home), subject, home).flatMap(dir => {
    try {
      const real = fs.realpathSync(dir)
      return fs.statSync(real).isDirectory() ? [real] : []
    } catch { return [] }
  })
}
