// Batch local edits and Cloud hints. While a job holds a folder, space pushes and defer pulls.

import fs from 'node:fs'
import path from 'node:path'

import { ensureProjectState } from '../../cli/src/lib/machine/project'
import { taskOfRemoval } from '../../cli/src/lib/cloud/task-operation'
import { isBoardPath } from '../../cli/src/lib/shared/board-files.ts'
import { busy, cacheRoot, markUnsent, unsent } from './cache'
import { allowedProjects } from './folders'
import { errno, logRunner } from './runner-log'
import { initialPullPending, keptBoard, pullChanges, pushBoard, readHead, type TaskFolder } from './task-folder'

/** How often new folders, and writes that failed, are looked at again. */
const LOOK_MS = 60_000
/** Hints this close together read once. */
const PULL_MS = 2_000
/** A folder's writes this far apart while a job works there. */
const BUSY_MS = 30_000

export interface BoardWatch {
  /** Look for folders read since, send what failed, and send and read what waited on a job. */
  look(): void
  /** Cloud's board for `project` is at `head` now, pushed by `machine` when a computer did. */
  hint(project: string, head: number, machine?: string): void
  /** Read what changed on every board kept here: when no hint can arrive. */
  pullAll(): void
  close(): void
}

/** The project folders here with a board read from Cloud. */
function keptFolders(): TaskFolder[] {
  let cached: string[] = []
  try {
    cached = fs.readdirSync(cacheRoot()).map((name) => fs.realpathSync(path.join(cacheRoot(), name)))
  } catch {
    // No cache yet.
  }
  return [...new Set([...allowedProjects(), ...cached])].flatMap((dir) => [keptBoard(dir)].filter((ws): ws is TaskFolder => !!ws))
}

interface Watched {
  watchers: fs.FSWatcher[]
  timer?: ReturnType<typeof setTimeout>
  /** The timer waits out `BUSY_MS`, so a job's later changes join it rather than delay it. */
  spaced: boolean
  /** When the last write that changed Cloud's board started. */
  sentAt: number
  retryAt: number
  paths: Set<string>
  full: boolean
  sending: boolean
}

export function watchBoards(machineId: string, ms: number, lookMs = LOOK_MS, pullMs = PULL_MS, busyMs = BUSY_MS): BoardWatch {
  // Recursive watchers can deliver one filesystem burst in separate callbacks.
  ms = Math.max(ms, 200)
  const watched = new Map<string, Watched>()
  const due = new Map<string, ReturnType<typeof setTimeout>>()
  const afterJob = new Set<string>()
  const pulling = new Set<string>()
  let closed = false

  const pull = async (ws: TaskFolder) => {
    if (closed) return
    if (busy(ws.cwd) || pulling.has(ws.cwd)) return void afterJob.add(ws.cwd)
    afterJob.delete(ws.cwd)
    pulling.add(ws.cwd)
    try {
      const read = await pullChanges(ws, () => closed, machineId)
      if (!closed && !read.ok && read.code) console.error(`runner: the board in ${ws.cwd} was not read: ${read.error}`)
    } catch (error) {
      logRunner('board', 'failed', { stage: 'pull', code: errno(error) })
      console.error(`runner: the board in ${ws.cwd} was not read: ${error}`)
    } finally {
      pulling.delete(ws.cwd)
      if (afterJob.has(ws.cwd)) void pull(ws)
    }
  }

  const schedulePush = (ws: TaskFolder, held: Watched, delay: number) => {
    const job = busy(ws.cwd)
    if (job && held.spaced && held.timer) return
    clearTimeout(held.timer)
    held.spaced = job
    const now = Date.now()
    held.timer = setTimeout(() => void flush(ws), Math.max(delay, held.retryAt - now, job ? held.sentAt + busyMs - now : 0))
  }

  const flush = async (ws: TaskFolder) => {
    const held = watched.get(ws.cwd)
    if (!held) return
    clearTimeout(held.timer)
    held.timer = undefined
    if (held.sending || initialPullPending(ws)) return
    held.sending = true
    const paths = [...held.paths]
    held.paths.clear()
    held.spaced = false
    const last = held.sentAt
    let retry = false
    held.sentAt = Date.now()
    try {
      const sent = await pushBoard(ws, machineId, held.full ? undefined : paths, () => closed)
      if (!closed && !sent.ok && !sent.offline) console.error(`runner: the board in ${ws.cwd} was not sent: ${sent.code ? `[${sent.code}] ` : ''}${sent.error}`)
      if (!sent.ok || !sent.changed) held.sentAt = last
      if (sent.ok || (!sent.offline && !sent.conflict && !!(sent.tasks || sent.previews))) held.full = false
      retry = !sent.ok
    } catch (error) {
      retry = true
      markUnsent(ws.cwd, true)
      console.error(`runner: the board in ${ws.cwd} was not sent: ${error}`)
    } finally {
      held.retryAt = retry ? Date.now() + lookMs : 0
      if (retry) for (const p of paths) held.paths.add(p)
      held.sending = false
      if (!closed && held.paths.size && !held.timer) schedulePush(ws, held, retry ? lookMs : ms)
    }
  }

  const watch = (ws: TaskFolder) => {
    const watchers: fs.FSWatcher[] = []
    try {
      const state = ensureProjectState(ws.board)
      const parent = path.dirname(ws.board)
      const assets = path.relative(ws.board, path.join(state, 'assets')).split(path.sep).join('/')
      const watchRoot = (root: string) => fs.watch(root, { recursive: true }, (_event, name) => {
        const p = name && path.relative(ws.board, path.join(root, String(name))).split(path.sep).join('/')
        const held = watched.get(ws.cwd)
        if (closed || !p || !held) return
        const syncRecord = /^\.sync\/[\w-]+\.json$/.test(p)
        if (!isBoardPath(p) && !/^(?:todo|\.archive|memory|assets|studios|rules)(?:\/|$)/.test(p)
          && p !== assets && !p.startsWith(`${assets}/`)
          && !taskOfRemoval(p) && !syncRecord) return
        if (p === 'todo/README.md') return
        if (syncRecord && (held.sending || Date.now() < held.retryAt) && fs.existsSync(path.join(ws.board, p))) return
        if (!p.startsWith('.sync/')) held.retryAt = 0
        held.paths.add(p)
        schedulePush(ws, held, ms)
      })
      watchers.push(watchRoot(parent))
      if (!state.startsWith(parent + path.sep)) watchers.push(watchRoot(state))
    } catch (error) {
      for (const watcher of watchers) watcher.close()
      console.error(`runner: the board in ${ws.cwd} could not be watched: ${error}`)
      return false
    }
    const close = () => {
      clearTimeout(watched.get(ws.cwd)?.timer)
      for (const watcher of watchers) watcher.close()
      watched.delete(ws.cwd)
    }
    for (const watcher of watchers) watcher.on('error', close)
    watched.set(ws.cwd, { watchers, spaced: false, sentAt: 0, retryAt: 0, paths: new Set(), full: true, sending: false })
    return true
  }

  const look = () => {
    if (closed) return
    for (const ws of keptFolders()) {
      const fresh = !watched.has(ws.cwd) && watch(ws)
      const jobOver = watched.get(ws.cwd)?.spaced && !busy(ws.cwd)
      if (initialPullPending(ws)) void pull(ws)
      else if (fresh || jobOver || (watched.has(ws.cwd) && unsent(ws.cwd))) void flush(ws)
      if (afterJob.has(ws.cwd)) void pull(ws)
    }
  }
  look()
  const timer = setInterval(look, lookMs)
  timer.unref?.()

  return {
    look,
    hint: (project, head, machine) => {
      if (closed || machine === machineId) return
      for (const ws of keptFolders()) {
        if (ws.project !== project || due.has(ws.cwd) || (readHead(ws) ?? Infinity) >= head) continue
        due.set(ws.cwd, setTimeout(() => {
          due.delete(ws.cwd)
          void pull(ws)
        }, pullMs))
      }
    },
    pullAll: () => {
      for (const ws of keptFolders()) if (!due.has(ws.cwd)) void pull(ws)
    },
    close: () => {
      closed = true
      clearInterval(timer)
      for (const t of due.values()) clearTimeout(t)
      due.clear()
      for (const held of watched.values()) {
        clearTimeout(held.timer)
        for (const watcher of held.watchers) watcher.close()
      }
      watched.clear()
    },
  }
}
