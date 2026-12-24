// Batch local edits and Cloud hints. While a job holds a folder, space pushes and defer pulls.

import fs from 'node:fs'
import path from 'node:path'

import { ensureProjectState } from '../../cli/src/lib/machine/project'
import { readSession } from '../../cli/src/lib/cloud/session'
import { taskOfRemoval } from '../../cli/src/lib/cloud/task-operation'
import { isBoardPath } from '../../cli/src/lib/shared/board-files.ts'
import * as api from './api'
import { busy, cacheRoot, localProject, markUnsent, unsent } from './cache'
import { allowedProjects, existingManagedProjects, isAuthorizedProjectPath } from './folders'
import { errno, logRunner } from './runner-log'
import { initialPullPending, keptBoard, pullChanges, pushBoard, readHead, type TaskFolder } from './task-folder'

/** How often new folders, and writes that failed, are looked at again. */
const LOOK_MS = 60_000
/** Hints this close together read once. */
const PULL_MS = 2_000
/** A folder's writes this far apart while a job works there. */
const BUSY_MS = 30_000

const BINDING_ERROR_CODES = new Set(['binding_changed', 'binding_mismatch', 'unauthenticated', 'forbidden', 'not_found'])

function realpath(p: string): string {
  try { return fs.realpathSync(p) } catch { return p }
}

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
function keptFolders(subject?: string): TaskFolder[] {
  if (subject && readSession()?.subject !== subject) return []
  let cached: string[] = []
  try {
    cached = fs.readdirSync(cacheRoot()).map((name) => realpath(path.join(cacheRoot(), name)))
  } catch {
    // No cache yet.
  }
  return [...new Set([...allowedProjects(subject), ...existingManagedProjects(subject), ...cached])].flatMap((dir) => [keptBoard(dir)].filter((ws): ws is TaskFolder => !!ws))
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
  const sessionSubject = readSession()?.subject
  const watched = new Map<string, Watched>()
  const due = new Map<string, ReturnType<typeof setTimeout>>()
  const afterJob = new Set<string>()
  const pulling = new Set<string>()
  let bindings: Map<string, string> | null = null
  let refreshingBindings: Promise<Map<string, string> | null> | null = null
  let looking = false
  let lookAgain = false
  let closed = false

  const accountActive = () => !closed && (!sessionSubject || readSession()?.subject === sessionSubject)

  const unwatch = (cwd: string) => {
    const held = watched.get(cwd)
    if (held) {
      clearTimeout(held.timer)
      for (const watcher of held.watchers) watcher.close()
      watched.delete(cwd)
    }
    const pending = due.get(cwd)
    if (pending) {
      clearTimeout(pending)
      due.delete(cwd)
    }
    afterJob.delete(cwd)
  }

  const isCacheFolder = (cwd: string): boolean => {
    const root = realpath(cacheRoot())
    const dir = realpath(cwd)
    return dir === root || dir.startsWith(root + path.sep)
  }

  const refreshBindings = (): Promise<Map<string, string> | null> => {
    if (!accountActive()) return Promise.resolve(null)
    if (refreshingBindings) return refreshingBindings
    refreshingBindings = (async () => {
      const list = await api.listFolders(machineId)
      if (!accountActive()) return null
      if (!list.ok) {
        if (list.code === 'unauthenticated') {
          bindings = null
          for (const cwd of [...watched.keys()]) unwatch(cwd)
        }
        return bindings
      }
      bindings = new Map(list.value.folders.map((f) => [realpath(f.path), f.project]))
      return bindings
    })().finally(() => { refreshingBindings = null })
    return refreshingBindings
  }

  const verifyBinding = async (ws: TaskFolder, forceRefresh = false): Promise<boolean> => {
    if (!accountActive()) { unwatch(ws.cwd); return false }
    const owner = localProject(ws.cwd)
    if (owner && owner !== ws.project) { unwatch(ws.cwd); return false }
    if (isCacheFolder(ws.cwd)) return true
    const dir = realpath(ws.cwd)
    if (!isAuthorizedProjectPath(dir, ws.project, sessionSubject)) { unwatch(ws.cwd); return false }
    const current = forceRefresh || !bindings ? await refreshBindings() : bindings
    if (!accountActive()) { unwatch(ws.cwd); return false }
    if (!current) return false
    if (current.get(dir) !== ws.project) { unwatch(ws.cwd); return false }
    return true
  }

  const pull = async (ws: TaskFolder) => {
    if (closed) return
    if (!(await verifyBinding(ws))) return
    if (busy(ws.cwd) || pulling.has(ws.cwd)) return void afterJob.add(ws.cwd)
    afterJob.delete(ws.cwd)
    pulling.add(ws.cwd)
    try {
      const read = await pullChanges(ws, () => closed || !accountActive(), machineId)
      if (!closed && !read.ok && read.code) {
        if (BINDING_ERROR_CODES.has(read.code)) await verifyBinding(ws, true)
        else console.error(`runner: the board in ${ws.cwd} was not read: ${read.error}`)
      }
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
    if (!(await verifyBinding(ws))) return
    if (watched.get(ws.cwd) !== held) return
    held.sending = true
    const paths = [...held.paths]
    held.paths.clear()
    held.spaced = false
    const last = held.sentAt
    let retry = false
    held.sentAt = Date.now()
    try {
      const sent = await pushBoard(ws, machineId, held.full ? undefined : paths, () => closed || !accountActive())
      if (!sent.ok && sent.code && BINDING_ERROR_CODES.has(sent.code)) {
        const valid = await verifyBinding(ws, true)
        if (!valid) return
      }
      if (!closed && !sent.ok && !sent.offline) console.error(`runner: the board in ${ws.cwd} was not sent: ${sent.code ? `[${sent.code}] ` : ''}${sent.error}`)
      if (!sent.ok || !sent.changed) held.sentAt = last
      if (sent.ok || (!sent.offline && !sent.conflict && !!(sent.tasks || sent.previews))) held.full = false
      retry = !sent.ok
    } catch (error) {
      if (accountActive() && localProject(ws.cwd) === ws.project) {
        retry = true
        markUnsent(ws.cwd, true)
      }
      console.error(`runner: the board in ${ws.cwd} was not sent: ${error}`)
    } finally {
      held.retryAt = retry ? Date.now() + lookMs : 0
      if (retry) for (const p of paths) held.paths.add(p)
      held.sending = false
      if (!closed && watched.get(ws.cwd) === held && held.paths.size && !held.timer) schedulePush(ws, held, retry ? lookMs : ms)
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
        if (closed || !p || !held || !accountActive()) return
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
    const close = () => unwatch(ws.cwd)
    for (const watcher of watchers) watcher.on('error', close)
    watched.set(ws.cwd, { watchers, spaced: false, sentAt: 0, retryAt: 0, paths: new Set(), full: true, sending: false })
    return true
  }

  const syncLook = async () => {
    if (closed) return
    if (looking) { lookAgain = true; return }
    looking = true
    try {
      if (!accountActive()) {
        for (const cwd of [...watched.keys()]) unwatch(cwd)
        return
      }
      await refreshBindings()
      if (!accountActive()) return
      const current = keptFolders(sessionSubject)
      const validDirs = new Set<string>()
      for (const ws of current) {
        if (!(await verifyBinding(ws))) continue
        validDirs.add(ws.cwd)
        const fresh = !watched.has(ws.cwd) && watch(ws)
        const jobOver = watched.get(ws.cwd)?.spaced && !busy(ws.cwd)
        if (initialPullPending(ws)) void pull(ws)
        else if (fresh || jobOver || (watched.has(ws.cwd) && unsent(ws.cwd))) void flush(ws)
        if (afterJob.has(ws.cwd)) void pull(ws)
      }
      for (const cwd of [...watched.keys()]) {
        if (!validDirs.has(cwd)) unwatch(cwd)
      }
    } finally {
      looking = false
      if (lookAgain && !closed) {
        lookAgain = false
        void syncLook()
      }
    }
  }

  const look = () => { void syncLook() }
  look()
  const timer = setInterval(look, lookMs)
  timer.unref?.()

  return {
    look,
    hint: (project, head, machine) => {
      if (closed || machine === machineId || !accountActive()) return
      for (const ws of keptFolders(sessionSubject)) {
        if (ws.project !== project || due.has(ws.cwd) || (readHead(ws) ?? Infinity) >= head) continue
        due.set(ws.cwd, setTimeout(() => {
          due.delete(ws.cwd)
          void pull(ws)
        }, pullMs))
      }
    },
    pullAll: () => {
      if (!accountActive()) return
      void (async () => {
        await refreshBindings()
        for (const ws of keptFolders(sessionSubject)) {
          if (!due.has(ws.cwd)) void pull(ws)
        }
      })()
    },
    close: () => {
      closed = true
      clearInterval(timer)
      for (const cwd of [...watched.keys()]) unwatch(cwd)
      for (const t of due.values()) clearTimeout(t)
      due.clear()
    },
  }
}
