// Where the Runner keeps its files: the sign-in, this computer's id, the versions the
// launcher downloaded, the allowed project folders and the Runner's own working folder.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readSession } from '../../cli/src/lib/cloud/session'
import { readRunnerMachineId, runnerHome, runnerMachineFile, scopedStateDir } from '../../cli/src/lib/machine/runner'
import { followProxy } from './proxy'

export { runnerHome }

/** Background children must not inherit a project or version directory an updater can remove. */
export function runnerCwd(): string {
  const dir = runnerHome()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** The CLI's session code reads its folder from `AI4KANBAN_HOME`; point it here. Every entry calls this, so the proxy is re-read here too. */
export function useRunnerHome(): void {
  process.env.AI4KANBAN_HOME = runnerHome()
  followProxy()
  setInterval(followProxy, 60_000).unref()
}

function writeMachineFile(file: string, id: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify({ id })}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** This computer's id for the signed-in account, minted once per account. */
export function machineId(subject = readSession(runnerHome())?.subject): string {
  const home = runnerHome()
  const held = readRunnerMachineId(home, subject)
  if (held) return held
  const dir = scopedStateDir(home, subject)
  if (!dir) throw new Error('signed_out')
  const id = crypto.randomUUID()
  writeMachineFile(runnerMachineFile(home, subject), id)
  return id
}

/** Anonymous machine id for pre-sign-in launcher update bucketing; never touches account state. */
export function launcherMachineId(): string {
  const home = runnerHome()
  const subject = readSession(home)?.subject
  if (subject) return machineId(subject)
  const file = path.join(home, 'launcher-machine.json')
  try {
    const { id } = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) return id
  } catch { /* Not minted yet. */ }
  const id = crypto.randomUUID()
  writeMachineFile(file, id)
  return id
}

export const machineName = (): string => os.hostname().replace(/\.local$/, '')
