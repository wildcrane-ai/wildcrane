import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { connectionIdentity } from '../agent/connection-process'
import { BoardError } from '../io'
import { pidAlive } from '../lock'
import { realPathOf } from '../machine/project'
import { atomicJson } from './board-conflicts'

export const SYNC_REPAIR_ENV = 'AI4KANBAN_SYNC_REPAIR'

export function openSyncRepair(dir: string, board: string, task: string, number: number | null) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  atomicJson(path.join(dir, 'session.json'), { board: realPathOf(board), task, number, pid: process.pid, owner: connectionIdentity(process.pid) })
}

export function readSyncRepairFailure(dir: string): string | undefined {
  for (const folder of [dir, dir + '.closed']) {
    try { return fs.readFileSync(path.join(folder, 'failure'), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}

// Renaming the directory closes the race with a command publishing its reason.
export function closeSyncRepair(dir: string): string | undefined {
  try { fs.renameSync(dir, dir + '.closed') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return readSyncRepairFailure(dir)
}

export function markSyncRepairFailed(task: string, reason: string, board?: string): void {
  const inactive = () => new BoardError('No active Runner synchronization repair session.', { kind: 'sync-repair-inactive' })
  const dir = process.env[SYNC_REPAIR_ENV]
  if (!dir || !path.isAbsolute(dir)) throw inactive()
  if (!reason.trim()) throw new BoardError('Provide a specific failure reason.', { kind: 'invalid-usage' })
  const saveError = () => new BoardError('Could not save the synchronization failure reason.', { kind: 'sync-repair-save-failed' })
  try {
    const session = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')) as {
      board: string; task: string; number: number | null; pid: number; owner?: string
    }
    if (!pidAlive(session.pid) || session.owner && session.owner !== connectionIdentity(session.pid)) throw inactive()
    if (!(task === session.task || session.number !== null && task === String(session.number)) ||
        board && realPathOf(board) !== session.board) {
      throw new BoardError('The task or board does not match this synchronization repair session.', { kind: 'sync-repair-task-mismatch' })
    }
    const temp = path.join(dir, randomUUID() + '.tmp')
    try {
      const fd = fs.openSync(temp, 'wx', 0o600)
      try { fs.writeFileSync(fd, reason.trim()); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.linkSync(temp, path.join(dir, 'failure'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      try { fs.rmSync(temp, { force: true }) } catch { /* The Runner removes the closed session. */ }
    }
  } catch (error) {
    if (error instanceof BoardError) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw inactive()
    throw saveError()
  }
}
