import { assetPath as validAssetPath } from '../../artifact-sdk/src/internal/asset-store'
import { planAsset } from './asset-plugins'
import { registerLocalAsset } from './local-assets'
import { ARCHIVE_COMPLETION_BATCH, type ArchiveCompletion, type ArchiveCompletionReceipt } from '../../cli/src/lib/shared/delivery-evidence'
import { hasText, isRecord, invalidResponse } from '../../cli/src/lib/cloud/response'
import { readRemoval, taskOfRemoval, writeRemoval } from '../../cli/src/lib/cloud/task-operation'
import { stampLeavingIn } from '../../cli/src/lib/leaving'
import { normalizeCardFrontmatter, parseFrontmatter } from '../../cli/src/lib/frontmatter'
import { landArchiveMarker, landArchiveOwners, readLandArchiveOwner, restoreLandBlockers, writeLandArchiveOwner } from '../../cli/src/lib/shared/land-archives'
import { parseStudioFile } from '../../cli/src/lib/agent/studio-def'
import { allComponents, componentDocsText } from '../../cli/src/lib/components'
// 按 seq 同步；仅自动合并无冲突修改，内容冲突留给当前任务 Agent。

import { isAssetRef, isLegacyAssetRef } from '../../artifact-sdk/src/internal/task-assets'
import type { Kind } from '../../artifact-sdk/src/internal/references'
import { fileManifest, splitFileReference } from '../../artifact-sdk/src/internal/file-references'
import { mapReferences } from '../../artifact-sdk/src/internal/manifest'

import { setTimeout as delay } from 'node:timers/promises'

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { captureConflict, conflictList, pendingConflicts, withSyncLock, type ConflictFile } from '../../cli/src/lib/shared/board-conflicts'

import { diff3Merge } from 'node-diff3'

import { BOARD_FILE_LIMIT, assetsFile, cardFront, groupOfCard, isBoardPath, isSettingsPath, numberOfCard, studioName, taskOfAssets } from '../../cli/src/lib/shared/board-files.ts'
import { studioContextBlocks } from '../../cli/src/lib/agent/studio-shared'
import type { ContextBlock } from '../../cli/src/lib/agent/runtime-context'
import { studioConfigContext } from '../../cli/src/lib/agent/studio-config.ts'
import { describeTaskPreviewProblems } from '../../cli/src/lib/shared/task-preview-validation'
import type { SourceProblem } from '../../cli/src/lib/shared/preview-blocks'
import { migrateHistoricalArchive } from '../../cli/src/lib/shared/studio-migration'
import { makeFailure, type ExecutionFailure } from '../../cli/src/lib/agent/retry'
import { ensureProjectState, projectStateDir, realPathOf } from '../../cli/src/lib/machine/project'
import { resolveBoardAsset } from '../../cli/src/lib/machine/asset-path'
import { loadPublishedStudio, missingStudioVersion, readPin, readVersion, savePin, type StudioPin } from '../../cli/src/lib/agent/cloud-studios'
import { safeStudioPath, studioSource } from '../../cli/src/lib/shared/studio-files'
import * as api from './api'
import type { Job } from './api'
import { assetsOf, assetsText, bundleDigest, uploadTaskAssets, type AssetRecord, type Assets } from '../../cli/src/lib/cloud/task-assets-upload'
import { busy, hold, kept as cacheKept, markUsed, markUnsent, unsent } from './cache'
import { queueDeliveryCleanup } from './delivery-cleanup'
import { keepOutOfGit } from './kanban-skill'
import { sharedMemory, type Shared } from './memory-files'
import { memoryDirectories } from '../../cli/src/lib/memory'
import { errno, logRunner } from './runner-log'
import { countSync, logSync, syncDebug } from './sync-debug'

export interface TaskFolder {
  /** What its records here are kept under: the task, or a periodic agent's own name. */
  task: string
  /** The Cloud task the job works for: its memory, tools and assets are that task's. Null for a
   *  periodic agent, which keeps the project's memory alone. */
  cloudTask: string | null
  /** The board: `<project>/.akb/kanban`; the project is `~/.wildcrane/cache/<project>` without a folder. */
  board: string
  /** Where the agent runs. */
  cwd: string
  project: string
  /** The task's short number, which its card file starts with. */
  number: number | null
  /** The task's studio, e.g. `wf_builtin_coding`. */
  studio: string | null
  studioSnapshot?: StudioPin
  bindStudio?: (snapshot: StudioPin) => void
  materialIssues?: Record<string, string>
}

/** What this computer keeps of one task beside the board: its assets and its studio's tools. */
interface Record_ extends AssetRecord {
  task?: string
  number?: number
  /** Cloud removed its archived card or confirmed the task is gone. */
  deleted?: string | true
  /** The Cloud restoration stamp when it refused preview writes to a finished task. */
  previewClosedAt?: string | null
  /** Cloud rejected asset writes on this archived card because the task finished. */
  assetsClosed?: boolean

  /** Legacy agents placed on the board, by file hash. */
  agents?: { [path: string]: string }
  /** Its skills written into the project, by file hash, and the MCP servers its runs get (#2030). */
  tools?: { skills: { [path: string]: string }; mcp: McpServers }
  /** The task runs on akb's own studio and agents. */
  builtin?: boolean
}

/** What the board last read from Cloud, or wrote to it: each file by its path in the workspace's
 *  board. */
interface Base {
  /** A base from before the workspace's board (#2114) is read again whole. */
  layout?: 'workspace'
  head_seq: number | null
  workspace?: string | null
  project?: string
  /** Cards with deferred assets stay excluded from later job writebacks. */
  deferred?: string[]
  pendingAssets?: string[]
  pendingArchives?: Record<string, string>
  archiveReceipts?: Record<string, Omit<ArchiveCompletion, 'task'> & ArchiveCompletionReceipt & { pulled?: true }>
  reconciledArchives?: unknown
  pendingRemovals?: string[]
  /** Recheck refused Preview drafts before applying Cloud changes to their files. */
  pendingPreviews?: string[]
  deleted?: Record<string, number>
  files: { [path: string]: { seq: number; content: string } }
}

export type Pushed =
  | { ok: true; changed: boolean }
  | { ok: false; conflict: boolean; error: string; offline?: boolean; code?: string; status?: number; failure?: ExecutionFailure; previews?: SourceProblem[]; tasks?: Record<string, SyncProblem> }

type SyncProblem = { error: string; offline?: boolean; code?: string; blocking?: boolean; failure?: ExecutionFailure }
const validationFailure = (reason: string, code = 'validation_failed'): ExecutionFailure => makeFailure('validation', reason, { code, detail: reason })

const TASK_ID = /^[\w-]{1,100}$/
export const NO_FOLDER = 'This project has no folder on this computer. Link one, then try again.'
const EMPTY: Record_ = { assets: {} }

function openBoard(projectDir: string): string {
  const board = path.join(projectDir, '.akb', 'kanban')
  ensureProjectState(board)
  fs.mkdirSync(board, { recursive: true })
  keepOutOfGit(projectDir)
  markUsed(projectDir)
  return board
}

/** A task runs only in its project's linked folder (#516). */
export function openTaskFolder(job: Pick<Job, 'task' | 'project' | 'number' | 'studio' | 'flow'>, projectDir: string | null): TaskFolder {
  const task = job.task ?? ''
  if (!TASK_ID.test(task)) throw new Error('This job names no task.')
  if (!job.project) throw new Error('This job names no project.')
  if (!projectDir) throw new Error(NO_FOLDER)
  const board = openBoard(projectDir)
  return { task, cloudTask: task, board, cwd: projectDir, project: job.project, number: job.number ?? null, studio: job.studio ?? job.flow?.studio ?? null }
}

/** A periodic agent's folder (#2068): the project's board, where a reflect works for the first
 *  task it reads. */
export function openAgentFolder(job: Pick<Job, 'project' | 'agent'>, projectDir: string): TaskFolder {
  if (!job.project || !job.agent) throw new Error('This job names no project.')
  const board = openBoard(projectDir)
  // Keep the board record key for old jobs that already reached the sync handoff.
  const recordKey = job.agent.studio ? `${job.agent.studio}-${job.agent.name}` : job.agent.name
  return {
    task: `agent-${safe(recordKey)}`,
    cloudTask: job.agent.tasks?.[0]?.id ?? null,
    board,
    cwd: projectDir,
    project: job.project,
    number: null,
    studio: null,
  }
}

/** A discussion's folder (#2110): the project's board, as an agent job's. */
export function openDiscussionFolder(job: Pick<Job, 'project'>, projectDir: string): TaskFolder {
  if (!job.project) throw new Error('This job names no project.')
  const board = openBoard(projectDir)
  return { task: 'discussion', cloudTask: null, board, cwd: projectDir, project: job.project, number: null, studio: null }
}

/** The board itself, for no task: what a change made outside a job goes back as (#59). */
const boardFolder = (ws: Pick<TaskFolder, 'board' | 'cwd' | 'project'>): TaskFolder =>
  ({ task: 'board', cloudTask: null, board: ws.board, cwd: ws.cwd, project: ws.project, number: null, studio: null })

/** The board a project folder here keeps for Cloud, once read from it; null when never read. */
export function keptBoard(cwd: string): TaskFolder | null {
  const board = path.join(cwd, '.akb', 'kanban')
  const base = readBase({ cwd })
  const project = base.project ?? /^projects\/([^/]+)\//.exec(Object.keys(base.files).find((p) => p.startsWith('projects/')) ?? '')?.[1]
  return base.head_seq === null || !project ? null : boardFolder({ board, cwd, project })
}

const turns = new Map<string, Promise<unknown>>()
const writeTurns = new Map<string, Promise<unknown>>()

/** Serialize local board-push passes in this process without holding the cross-process lock across network I/O. */
function inWriteTurn<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const next = (writeTurns.get(dir) ?? Promise.resolve()).then(work, work)
  const held = next.catch(() => {})
  writeTurns.set(dir, held)
  void held.then(() => writeTurns.get(dir) === held && writeTurns.delete(dir))
  return next
}

/** One read or write of a folder's board at a time. */
function inFolder<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const queued = performance.now()
  const run = async () => {
    const started = performance.now()
    logSync('board.start', { dir, waitMs: Math.round(started - queued) })
    try { return await withSyncLock(path.join(dir, '.akb', 'kanban'), work) }
    finally { logSync('board.end', { dir, ms: Math.round(performance.now() - started) }) }
  }
  const next = (turns.get(dir) ?? Promise.resolve()).then(run, run)
  const held = next.catch(() => {})
  turns.set(dir, held)
  void held.then(() => turns.get(dir) === held && turns.delete(dir))
  return next
}

const safe = (name: string) => name.replace(/[^\w.-]/g, '_') || 'default'

/** Managed studios execute in an ordinary directory. */
/** Where a studio's skills go in the project, beside the kanban skill. */
const SKILL_ROOTS = ['.claude/skills', '.agents/skills']

/** The card's file: akb's `todo/<number>-<slug>.md`, a group's `root.md`, or wherever akb moved it since. */
export const cardFile = (ws: TaskFolder): string =>
  (ws.number ? findCard(ws.board, ws.number) : null) ?? path.join(ws.board, 'todo', `${ws.number ?? 0}-task.md`)

/** Card `number` under `todo/` or `.archive/`, at any depth. */
export function findCard(board: string, number: number): string | null {
  const named = new RegExp(`^${number}-`)
  const walk = (dir: string): string | null => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const e of entries) {
      if (!named.test(e.name)) continue
      if (e.isFile() && e.name.endsWith('.md')) return path.join(dir, e.name)
      const root = path.join(dir, e.name, 'root.md')
      if (e.isDirectory() && fs.existsSync(root)) return root
    }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) {
      const hit = walk(path.join(dir, e.name))
      if (hit) return hit
    }
    return null
  }
  return walk(path.join(board, 'todo')) ?? walk(path.join(board, '.archive'))
}

/** The akb id of the task's card on this board, once it has one: the task's number. */
export function akbCardOf(ws: TaskFolder): number | undefined {
  return ws.number && findCard(ws.board, ws.number) ? ws.number : undefined
}

const recordFile = (ws: TaskFolder) => path.join(ws.board, '.sync', `${ws.task}.json`)

function readRecord(ws: TaskFolder): Record_ {
  try {
    return { ...EMPTY, ...(JSON.parse(fs.readFileSync(recordFile(ws), 'utf8')) as Partial<Record_>) }
  } catch {
    return structuredClone(EMPTY)
  }
}

function writeRecord(ws: TaskFolder, record: Record_): void {
  const content = `${JSON.stringify(record, null, 2)}\n`
  if (readText(recordFile(ws)) === content) return
  countSync('recordWrites')
  if (syncDebug) countSync('recordBytes', Buffer.byteLength(content))
  fs.mkdirSync(path.dirname(recordFile(ws)), { recursive: true })
  const file = recordFile(ws)
  fs.writeFileSync(`${file}.tmp`, content)
  fs.renameSync(`${file}.tmp`, file)
}

/** Only a successful Cloud read can retire an index; missing local files alone prove nothing. */
function cleanRecordsLocal(ws: TaskFolder, base: Base, options: {
  removed?: string[]
  tasks?: Iterable<string>
  taskChat?: string
  confirmedOrphans?: ReadonlySet<string>
} = {}): { retired: Set<string>; orphanCandidates: string[] } {
  const { removed = [], tasks, taskChat, confirmedOrphans } = options
  const retired = new Set<string>()
  const orphanCandidates: string[] = []
  const root = rootOf(ws)
  const removedPaths = new Set(removed)
  const numbers = new Set(Object.keys(base.files).filter(p => p.startsWith(root) && !removedPaths.has(p)).map(p => numberOfCard(p.slice(root.length))))
  const deleted = new Map(removed.filter(p => p.startsWith(root + '.archive/')).map(p => [numberOfCard(p.slice(root.length)), p.slice(root.length)]))
  for (const name of tasks ? [...tasks].map(task => `${task}.json`) : filesUnder(path.join(ws.board, '.sync'))) {
    if (!name.endsWith('.json') || name.includes('/')) continue
    let record: Record_
    try { record = JSON.parse(fs.readFileSync(path.join(ws.board, '.sync', name), 'utf8')) } catch { continue }
    if (!record.task || !TASK_ID.test(record.task) || name !== `${record.task}.json` || !record.number) continue
    if (numbers.has(record.number)) {
      if (record.deleted) { delete record.deleted; writeRecord({ ...ws, task: record.task }, record); syncIndex(ws)?.retiring.delete(record.task) }
      continue
    }
    const folder = { ...ws, task: record.task, cloudTask: record.task, number: record.number }
    const list = assetsFile(record.task)
    const before = base.files[root + list]?.content ?? null
    // Leave unrelated orphan lookups to board maintenance unless there is an unsent manifest.
    if (taskChat && record.task !== taskChat && !record.deleted && !deleted.has(record.number) &&
        readText(path.join(ws.board, list)) === before) continue
    const card = findCard(ws.board, record.number)
    if (!record.deleted && deleted.has(record.number)) {
      record.deleted = deleted.get(record.number)!
      writeRecord(folder, record)
    }
    if (!record.deleted) {
      if (card) continue
      if (!confirmedOrphans?.has(record.task)) {
        orphanCandidates.push(record.task)
        continue
      }
      record.deleted = true
      writeRecord(folder, record)
    }
    retired.add(record.task)
    const index = syncIndex(ws) ?? newIndex(ws)
    taskIndexes.set(ws.cwd, index)
    index.retiring.add(record.task)
    if (card || cacheKept(ws.cwd) || base.pendingAssets?.includes(record.task)) continue
    const here = readText(path.join(ws.board, list))
    if (here !== null && here !== before) continue
    let changed = false
    for (const [name, entry] of Object.entries(record.assets ?? {})) {
      let file: string | null
      try { file = assetPath(folder, name, typeof record.deleted === 'string' ? path.join(ws.board, record.deleted) : cardFile(folder)) } catch { changed = true; break }
      if (!file) continue
      const hash = hashFile(file)
      if (hash !== null && hash !== (entry.localHash ?? entry.hash)) { changed = true; break }
    }
    if (!changed) {
      fs.rmSync(recordFile(folder), { force: true })
      forgetTask(index, record.task)
    }
  }
  return { retired, orphanCandidates }
}

async function checkOrphanTasks(candidates: Iterable<string>, stopped?: () => boolean): Promise<Set<string>> {
  const unique = [...new Set(candidates)]
  const confirmed = new Set<string>()
  for (let i = 0; i < unique.length; i += 8) {
    if (stopped?.()) return confirmed
    await Promise.all(unique.slice(i, i + 8).map(async task => {
      const read = await api.readTask(task)
      if (!read.ok && read.code === 'not_found') confirmed.add(task)
    }))
  }
  return confirmed
}

async function verifyOrphanRecords(ws: TaskFolder, candidates: string[], options: {
  taskChat?: string
  stopped?: () => boolean
  allowPrepared?: boolean
} = {}): Promise<Set<string>> {
  if (!candidates.length || options.stopped?.()) return new Set()
  const confirmed = await checkOrphanTasks(candidates, options.stopped)
  if (!confirmed.size || options.stopped?.()) return new Set()
  return inFolder(ws.cwd, async () => {
    if (options.stopped?.() || (!options.allowPrepared && busy(preparationKey(ws)))) return new Set()
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return new Set()
    return cleanRecordsLocal(ws, base, { tasks: confirmed, taskChat: options.taskChat, confirmedOrphans: confirmed }).retired
  })
}

const baseFile = (ws: Pick<TaskFolder, 'cwd'>) => path.join(ws.cwd, '.akb', 'base.json')

function readBase(ws: Pick<TaskFolder, 'cwd'>): Base {
  try {
    const base = JSON.parse(fs.readFileSync(baseFile(ws), 'utf8')) as Base
    if (base.layout === 'workspace') return base
  } catch {
    // Never read.
  }
  return { layout: 'workspace', head_seq: null, files: {} }
}

function archiveMeta(content: string) {
  const { meta } = parseFrontmatter(content)
  return meta?.archived && !meta.rejected ? meta : null
}

function writeBase(ws: TaskFolder, base: Base): void {
  const root = rootOf(ws)
  for (const [task, receipt] of Object.entries(base.archiveReceipts ?? {})) {
    const archive = base.files[root + receipt.path]
    if (!archive || (archive.seq !== receipt.seq && !archiveMeta(archive.content))) delete base.archiveReceipts![task]
  }
  const file = baseFile(ws)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(base))
  fs.renameSync(`${file}.tmp`, file)
}

const hashOf = (bytes: Uint8Array | string) => crypto.createHash('sha256').update(bytes).digest('hex')

function hashFile(file: string): string | null {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    if (!fs.fstatSync(fd).isFile()) return null
    const hash = crypto.createHash('sha256')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    for (let count; (count = fs.readSync(fd,chunk)) > 0;) hash.update(chunk.subarray(0,count))
    return hash.digest('hex')
  } catch { return null }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}

function write(file: string, bytes: Uint8Array | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, bytes)
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** Every file under `dir`, as `/`-joined paths relative to `base`. */
function filesUnder(dir: string, base = dir, skipDirectory?: string): string[] {
  if (dir === skipDirectory) return []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap((e) => {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) return filesUnder(full, base, skipDirectory)
    return e.isFile() ? [path.relative(base, full).split(path.sep).join('/')] : []
  })
}

/** The board files Cloud keeps. */
const kept = (file: string) => isBoardPath(file) && !/^memory\/agents\/(?!planner\/)/.test(file)

const MEMORY = 'memory/'
const rootOf = (ws: TaskFolder) => `projects/${ws.project}/`

/** Where a file of this board sits in the workspace's: memory its agents share is the workspace's. */
const remoteOf = (ws: TaskFolder, shared: Shared, p: string) =>
  p.startsWith(MEMORY) && shared(p.slice(MEMORY.length)) ? p : rootOf(ws) + p

/** The board as Cloud holds it, by this board's paths: the project's files, then the shared memory
 *  over a project file at the same path. */
function viewOf(ws: TaskFolder, base: Base, shared: Shared): Map<string, string> {
  const root = rootOf(ws)
  const view = new Map<string, string>()
  for (const [p, f] of Object.entries(base.files)) if (p.startsWith(root) && kept(p.slice(root.length))) view.set(p.slice(root.length), f.content)
  for (const [p, f] of Object.entries(base.files)) if (p.startsWith(MEMORY) && shared(p.slice(MEMORY.length))) view.set(p, f.content)
  return view
}

/** The files the task's assets list names, which are artifacts', not the board's. */
function assetFiles(ws: TaskFolder, list: string | null | undefined, card = cardFile(ws)): Set<string> {
  const at = (name: string) => { try { return assetPath(ws, name, card) } catch { return null } }
  return new Set(Object.keys(assetsOf(list)).map(at).filter((f): f is string => !!f)
    .map((f) => path.relative(ws.board, f).split(path.sep).join('/')))
}

const assetsListOf = (ws: TaskFolder, base: Base) => base.files[rootOf(ws) + assetsFile(ws.task)]?.content

const localFiles = (ws: TaskFolder, base: Base) => {
  const assets = new Set([...assetFiles(ws, assetsListOf(ws, base)), ...assetFiles(ws, readText(path.join(ws.board, assetsFile(ws.task))))])
  return filesUnder(ws.board, ws.board, path.join(ws.board, 'deliveries')).filter((p) => kept(p) && !assets.has(p))
}

export interface McpServers {
  [name: string]: { command: string; args?: string[] }
}

/** Remove only unchanged files the legacy Runner recorded as its own. */
function removePlacedSkills(ws: TaskFolder, held: Record<string, string>): void {
  for (const [name, hash] of Object.entries(held)) {
    const [top, skill, ...rest] = name.split('/')
    if (top !== 'skills' || !skill || skill === 'kanban' || !rest.length || !safeStudioPath(name)) continue
    for (const root of SKILL_ROOTS) {
      const boundary = path.join(ws.cwd, root)
      const file = path.join(boundary, skill, ...rest)
      // A project skill may have been replaced by a symlink since the legacy write.
      let current = ws.cwd
      const safe = [...root.split('/'), skill, ...rest].every(part => {
        current = path.join(current, part)
        const entry = fs.lstatSync(current, { throwIfNoEntry: false })
        return current === file ? entry?.isFile() : entry?.isDirectory()
      })
      if (!safe || hashFile(file) !== hash) continue
      fs.rmSync(file, { force: true })
      for (let dir = path.dirname(file); dir !== boundary; dir = path.dirname(dir)) {
        try { fs.rmdirSync(dir) } catch { break }
      }
    }
  }
}

function studioMcp(files: Record<string, string>): McpServers {
  try {
    return (JSON.parse(files['mcp.json'] ?? '{}') as { mcpServers?: McpServers }).mcpServers ?? {}
  } catch {
    return {}
  }
}

export const mcpServersOf = (ws: TaskFolder): McpServers => {
  const pin = ws.studioSnapshot
  const held = pin && readVersion(pin.studio, pin.version)
  return held ? studioMcp(held.files) : readRecord(ws).tools?.mcp ?? {}
}

async function studioFiles(ws: TaskFolder): Promise<api.Call<Record<string, string>>> {
  const requested = ws.studioSnapshot
  const route = '/v1/tasks/' + encodeURIComponent(ws.task) + '/studio'
  const read = await loadPublishedStudio(route, route => api.request('GET', route), api.download, requested)
  if (!read.ok) {
    if (!requested || !['not_found', 'invalid_response'].includes(read.code ?? '')) return read
    const cached = readVersion(requested.studio, requested.version)
    if (!cached) return { ok: false, error: missingStudioVersion(requested), code: 'studio_version_missing' }
    ws.bindStudio?.(requested)
    return { ok: true, value: cached.files }
  }
  if (!read.value) {
    const pin = ws.studioSnapshot ?? readPin(ws.task)
    const held = pin && readVersion(pin.studio, pin.version)
    if (requested && !held) return { ok: false, code: 'studio_version_missing', error: missingStudioVersion(requested) }
    if (pin && held) {
      ws.studioSnapshot = pin
      ws.bindStudio?.(pin)
    }
    return { ok: true, value: held?.files ?? {} }
  }
  const held = read.value
  const snapshot = { studio: held.id, version: held.version, historicalPreviews: held.historicalPreviews }
  ws.studioSnapshot = snapshot
  ws.bindStudio?.(snapshot)
  if (!requested) savePin(ws.task, held, true)
  return { ok: true, value: held.files }
}

/** Fetch the task's Studio snapshot outside the board lock. */
async function fetchStudioFiles(ws: TaskFolder): Promise<api.Call<Record<string, string> | null>> {
  if (ws.cloudTask !== ws.task) return { ok: true, value: null }
  const files = await studioFiles(ws)
  if (!files.ok && (ws.studioSnapshot || files.code !== 'not_found')) return files
  return { ok: true, value: files.ok ? files.value : null }
}

/** Apply the fetched Studio snapshot and remove files placed by earlier Runners. */
function applyStudioFiles(ws: TaskFolder, record: Record_, files: Record<string, string> | null): void {
  if (ws.cloudTask === ws.task) {
    record.builtin = ws.studio?.startsWith('wf_builtin_') ?? false
    if (files !== null) {
      removePlacedSkills(ws, record.tools?.skills ?? {})
      record.tools = { skills: {}, mcp: studioMcp(files) }
    }
  }
  dropPlacedAgents(ws)
  for (const name of Object.keys(record.agents ?? {})) fs.rmSync(path.join(ws.board, name), { force: true })
  record.agents = {}
}

const agentsRecord = (ws: TaskFolder) => path.join(ws.board, '.sync', 'agents.json')

/** The studios' agents an earlier Runner placed, by file hash. */
function readPlaced(ws: TaskFolder): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(agentsRecord(ws), 'utf8')) as Record<string, string>
  } catch {
    return {}
  }
}

/** Clear unchanged agent files copied by an earlier Runner. */
function dropPlacedAgents(ws: TaskFolder): void {
  const placed = readPlaced(ws)
  for (const name of Object.keys(placed)) if (hashFile(path.join(ws.board, name)) === placed[name]) fs.rmSync(path.join(ws.board, name), { force: true })
  fs.rmSync(agentsRecord(ws), { force: true })
}

/** Resolve an asset inside this card's allowed files. */
export function assetPath(ws: TaskFolder, name: string, owner: string, dependency = false): string | null {
  return resolveBoardAsset(ws.board, projectStateDir(ws.board), ws.number, name, owner, dependency)
}

/** The task's asset folder. */
export function cardAssetsDir(ws: TaskFolder, id: number): string {
  return path.join(projectStateDir(ws.board), 'assets', String(id))
}

const isBoardBusy = (error: unknown): error is Error =>
  error instanceof Error && (error as { details?: { kind?: string } }).details?.kind === 'board-busy'

const preparationStopped = { ok: false, code: 'stopped', error: 'Task preparation stopped.' } as const

function catchBoardBusy<T>(work: () => Promise<api.Call<T>>): Promise<api.Call<T>> {
  return work().catch(error => {
    if (isBoardBusy(error)) return { ok: false, code: 'board-busy', error: error.message }
    throw error
  })
}

function catchBoardBusyPush(work: () => Promise<Pushed>): Promise<Pushed> {
  return work().catch(error => {
    if (isBoardBusy(error)) return { ok: false, conflict: false, offline: true, code: 'board-busy', error: error.message }
    throw error
  })
}

/** Send local changes, refresh the board, then prepare the task's Studio and assets. */
export function pull(ws: TaskFolder, machineId: string, stopped?: () => boolean, mode?: 'chat' | 'implement' | 'land'): Promise<api.Call<void>> {
  if (mode === 'implement') ws.materialIssues = {}
  const taskChat = mode === 'chat' ? ws.task : undefined
  return catchBoardBusy(async () => {
    if (mode === 'land') return prepareTask(ws, true, stopped, undefined, ws.task)
    const started = performance.now()
    const chatNumber = mode === 'chat' ? (ws.number ?? readRecord(ws).number ?? null) : undefined
    const sent = await sendBoard(boardFolder(ws), machineId, {
      taskChat, ...(mode === 'chat' ? { taskNumber: chatNumber } : {}),
    }, { waitPrepared: true, stopped })
    if (!sent.ok && sent.code === 'stopped') return preparationStopped
    logSync('board.push.done', { ms: Math.round(performance.now() - started), ok: sent.ok })
    let validation: ExecutionFailure | undefined
    if (!sent.ok) {
      const previews = sent.previews?.filter(p => numberOfCard(p.file) === ws.number)
      const refused = sent.tasks?.[ws.cloudTask ?? ''] ?? (sent.tasks || sent.previews ? undefined : { ...sent, blocking: true })
      if (previews?.length) validation = validationFailure(describeTaskPreviewProblems(previews))
      else if (refused?.failure?.source === 'validation') validation = refused.failure
      else if (refused && refused.blocking !== false) {
        if (sent.conflict) {
          const prepared = await prepareConflictTask(ws, stopped)
          if (!prepared.ok) return prepared
        }
        return { ok: false, error: `This computer's board changes could not be sent: ${refused.error}`, ...(refused.offline ? {} : { code: sent.conflict ? 'board_content_conflict' : refused.code ?? 'version_conflict' }) }
      }
    }
    const readAt = performance.now()
    try {
      const read = await prepareTask(ws, !!validation, stopped, taskChat)
      if (!read.ok && read.code === 'board_content_conflict') {
        const prepared = await prepareConflictTask(ws, stopped)
        if (!prepared.ok) return prepared
      }
      return read.ok && validation ? { ok: false, code: 'bad_request', error: validation.summary, failure: validation } : read
    } finally { logSync('board.pull.done', { ms: Math.round(performance.now() - readAt) }) }
  })
}

async function prepareConflictTask(ws: TaskFolder, stopped?: () => boolean): Promise<api.Call<void>> {
  if (!ws.cloudTask) return { ok: true, value: undefined }
  const refused = (error: string): Extract<api.Call<never>, { ok: false }> => ({ ok: false, code: 'conflict', error })
  const checked = await inReadyFolder<api.Call<void>>(ws, preparationStopped, async () => {
    const conflicts = pendingConflicts(ws.board)
    if (!conflicts.length || conflicts.some(r => r.project !== ws.project)) return refused('The saved conflicts do not belong to this project.')
    return { ok: true, value: undefined }
  }, stopped)
  if (!checked.ok) return checked

  const task = await api.readTask(ws.cloudTask)
  if (!task.ok) return task
  if (stopped?.()) return preparationStopped
  if (task.value.project !== ws.project) return refused('This task no longer belongs to this project.')
  if (typeof task.value.request !== 'string') return refused('The actual task request could not be read.')
  const read = await readSyncedBoard(ws, null)
  if (!read.ok) return read
  if (stopped?.()) return preparationStopped
  const studio = await fetchStudioFiles(ws)
  if (!studio.ok) return studio
  if (stopped?.()) return preparationStopped

  const planned = await inReadyFolder<api.Call<AssetPullPlan>>(ws, preparationStopped, async () => {
    const conflicts = pendingConflicts(ws.board)
    if (!conflicts.length || conflicts.some(r => r.project !== ws.project)) return refused('The saved conflicts do not belong to this project.')
    const root = rootOf(ws)
    const cards = read.value.files.filter(f => ws.number !== null && f.content !== null && f.path.startsWith(root) && numberOfCard(f.path.slice(root.length)) === ws.number)
    const missing = ws.number !== null && !akbCardOf(ws)
    if (missing && (['done', 'cancelled'].includes(task.value.status ?? '') || cards.some(f => f.path.startsWith(root + '.archive/')))) {
      return refused('This task has finished. Its saved conflicts and local work are preserved.')
    }
    if (missing && !cards.length && task.value.card_version) return refused('This task no longer has a card on this board.')
    const protectedPaths = new Set(conflicts.flatMap(r => r.files.map(f => f.path)))
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return refused('The board project binding changed.')
    let changed = false
    for (const f of read.value.files) {
      if (!f.content || !f.path.startsWith(root)) continue
      const p = f.path.slice(root.length)
      if (!kept(p)) continue
      if (!(missing && cards.includes(f)) && p !== assetsFile(ws.task)) continue
      if (protectedPaths.has(p) || readText(path.join(ws.board, p)) !== null || base.files[f.path]) continue
      write(path.join(ws.board, p), f.content)
      // Only these exact Cloud bytes were read; the board head and all other bases stay put.
      base.files[f.path] = { seq: f.seq, content: f.content }
      changed = true
    }
    if (missing && cards.length && !akbCardOf(ws)) return refused('The missing task card is part of the saved conflict batch. Resolve it before continuing.')
    if (changed) writeBase(ws, base)
    const record = readRecord(ws)
    const assets = assetsOf(readText(path.join(ws.board, assetsFile(ws.task))) ?? assetsListOf(ws, base))
    return { ok: true, value: planPullAssets(ws, record, assets, true) }
  }, stopped)
  if (!planned.ok) return planned

  const downloaded = await downloadPlannedAssets(ws, planned.value, stopped)
  if (!downloaded.ok) return downloaded

  return inReadyFolder<api.Call<void>>(ws, preparationStopped, async () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return refused('The board project binding changed.')
    const record = readRecord(ws)
    applyStudioFiles(ws, record, studio.value)
    const currentAssets = assetsOf(readText(path.join(ws.board, assetsFile(ws.task))) ?? assetsListOf(ws, base))
    applyDownloadedAssets(ws, record, planned.value, downloaded.value, currentAssets)
    writeRecord(ws, record)
    return { ok: true, value: undefined }
  }, stopped)
}

export const taskAssetsSynced = (ws: TaskFolder): boolean => !readBase(ws).pendingAssets?.includes(ws.task)

/** The Cloud card version the folder last synced. */
export function syncedCardVersion(ws: TaskFolder): number | null {
  const base = readBase(ws)
  const card = Object.entries(base.files).find(([p]) => p.startsWith(rootOf(ws) + 'todo/') && numberOfCard(p.slice(rootOf(ws).length)) === ws.number)
  return card?.[1].seq ?? null
}

export function syncedArchive(ws: TaskFolder): Omit<ArchiveCompletion, 'task'> | undefined {
  const p = path.relative(ws.board, cardFile(ws))
  if (!p.startsWith('.archive/')) return
  const base = readBase(ws)
  const root = rootOf(ws)
  const card = base.files[root + p]
  const list = assetsFile(ws.task)
  const assets = base.files[root + list]
  if (!card || !archiveMeta(card.content) || card.content !== readText(path.join(ws.board, p)) ||
      (assets?.content ?? null) !== readText(path.join(ws.board, list)) ||
      base.pendingAssets?.includes(ws.task) || base.pendingPreviews?.some(held => held === p || held === list)) return
  return { path: p, seq: card.seq, assets_seq: assets?.seq ?? base.deleted?.[root + list] ?? 0 }
}

export function syncedDeliveryArchive(cwd: string, project: string, card: number, task?: string) {
  const board = path.join(cwd, '.akb', 'kanban')
  task ??= taskOfCardNumber({ board, cwd }, card)
  if (!task || !TASK_ID.test(task)) return
  const archive = syncedArchive({ cwd, board, project, task, number: card, cloudTask: task, studio: null })
  if (!archive || numberOfCard(archive.path) !== card) return
  const receipt = readBase({ cwd }).archiveReceipts?.[task]
  const confirmed = receipt?.status === 'confirmed' && receipt.path === archive.path &&
    receipt.seq === archive.seq && receipt.assets_seq === archive.assets_seq
  return { task, archive, confirmed }
}

export const readHead = (ws: Pick<TaskFolder, 'cwd'>): number | null => readBase(ws).head_seq

function restoredCards(ws: TaskFolder, base: Base, files: api.BoardFile[]) {
  const root = rootOf(ws)
  return files.flatMap(({ path: remote, content, seq }) => {
    if (!remote.startsWith(root + 'todo/') || !content) return []
    const p = remote.slice(root.length)
    const number = numberOfCard(p)
    const stamp = /^restored:\s*(.+)$/m.exec(content)?.[1]
    const before = base.files[remote]?.content
    if (number === null || !stamp || (before && /^restored:\s*(.+)$/m.exec(before)?.[1] === stamp)) return []
    return [{ path: p, number, content, seq }]
  })
}

/** A restored card supersedes old local archive moves. Keep divergent copies outside the board. */
function applyRestorations(ws: TaskFolder, base: Base, files: api.BoardFile[]): Set<string> {
  const restored = new Set<string>()
  const root = rootOf(ws)
  for (const { path: p, number, content, seq } of restoredCards(ws, base, files)) {
    for (const local of ['todo', '.archive'].flatMap(dir => filesUnder(path.join(ws.board, dir), ws.board))) {
      if (numberOfCard(local) !== number) continue
      const here = readText(path.join(ws.board, local))
      if (here !== null && here !== base.files[root + local]?.content && here !== content) {
        write(path.join(ws.board, '.sync', 'restored', String(seq), local), here)
      }
      restored.add(local)
      if (local !== p) fs.rmSync(path.join(ws.board, local), { force: true })
    }
    write(path.join(ws.board, p), content)
    restored.add(p)
  }
  return restored
}

function observeConflicts(ws: TaskFolder, base: Base, files: api.BoardFile[], shared: Shared, privateArchive: (p: string) => boolean): boolean {
  const root = rootOf(ws)
  const pending = new Set(base.pendingPreviews)
  const conflicting = files.some(f => {
    const p = f.path.startsWith(root) ? f.path.slice(root.length) : f.path
    if (privateArchive(p) || pending.has(p) || !kept(p) || remoteOf(ws, shared, p) !== f.path) return false
    return !!mergeFile(base.files[f.path]?.content ?? null, readText(path.join(ws.board, p)), f.content).conflict
  })
  if (!conflicting) return false
  const changed = new Map(files.map(f => [f.path, f]))
  const candidates = new Set([...localFiles(ws, base), ...viewOf(ws, base, shared).keys()])
  const facts: ConflictFile[] = []
  for (const p of candidates) {
    if (privateArchive(p) || pending.has(p)) continue
    const remotePath = remoteOf(ws, shared, p)
    const before = base.files[remotePath]?.content ?? null
    const here = readText(path.join(ws.board, p))
    if (here === before) continue
    const there = changed.get(remotePath) ?? { content: before, seq: base.files[remotePath]?.seq ?? base.deleted?.[remotePath] ?? 0 }
    const merged = mergeFile(before, here, there.content)
    facts.push({ path: p, remotePath, base: { content: before, seq: base.files[remotePath]?.seq ?? base.deleted?.[remotePath] ?? 0 }, local: { content: here },
      remote: { content: there.content, seq: there.seq }, automatic: { content: merged.content }, conflicted: !!merged.conflict, reason: merged.conflict ? before === null ? 'same-name-created' : here === null || there.content === null ? 'edit-delete' : 'both-modified' : null })
  }
  if (!facts.some(f => f.conflicted)) return false
  captureConflict(ws.board, ws.project, facts); markUnsent(ws.cwd, true)
  return true
}

async function readSyncedBoard(ws: TaskFolder, head: number | null) {
  const read = await api.readBoard(ws.project, head)
  if (!read.ok) logRunner('board', 'failed', { stage: 'pull', task: ws.number, code: read.code ?? 'unreachable', status: read.status })
  return read
}

/** Between jobs, refresh the board without preparing a task. */
export const pullChanges = (ws: TaskFolder): Promise<api.Call<void>> => catchBoardBusy(async () => {
  if (busy(preparationKey(ws))) return { ok: true, value: undefined }
  const snapshot = await inFolder(ws.cwd, async () => {
    if (busy(preparationKey(ws))) return null
    const base = readBase(ws)
    if (base.head_seq === null || (base.project && base.project !== ws.project)) return null
    return { base, cursor: base.head_seq }
  })
  if (!snapshot) return { ok: true, value: undefined }
  const read = await readSyncedBoard(ws, snapshot.cursor)
  if (!read.ok) return read
  const confirmations = await readArchiveConfirmations(ws, snapshot.base, read.value.files)
  const applied = await inFolder(ws.cwd, async () => {
    const base = readBase(ws)
    if (busy(preparationKey(ws)) || base.project && base.project !== ws.project || base.head_seq === null ||
        base.head_seq < snapshot.cursor || base.head_seq > read.value.head_seq) return { ok: true as const, value: [] as string[] }
    const result = reconcileBoard(ws, base, read.value, sharedMemory(ws.board), undefined, undefined, confirmations)
    return result.ok ? { ok: true as const, value: result.value.orphanCandidates } : result
  })
  if (!applied.ok) return applied
  if (applied.value.length) await verifyOrphanRecords(ws, applied.value)
  return { ok: true, value: undefined }
})

function matchingArchives(ws: TaskFolder, base: Base, files: api.BoardFile[]) {
  const root = rootOf(ws)
  const owners = landArchiveOwners(ws.board, base.pendingArchives)
  const archived = new Map(files.filter(f => f.path.startsWith(root + '.archive/') && f.content !== null).map(f => [f.path, f]))
  const deletions = new Map<number, string>()
  for (const f of files) {
    if (f.content !== null || !f.path.startsWith(root + 'todo/')) continue
    const p = f.path.slice(root.length)
    const number = numberOfCard(p)
    if (number !== null) deletions.set(number, p)
  }
  for (const owner of owners) {
    const local = findCard(ws.board, owner.number)
    if (!local) continue
    const p = root + path.relative(ws.board, local).split(path.sep).join('/')
    const before = base.files[p]
    if (p.startsWith(root + '.archive/') && before && !archived.has(p)) archived.set(p, { path: p, ...before })
  }
  const pendingPulledNumbers = new Set<number>()
  for (const [task, p] of Object.entries(base.pendingArchives ?? {})) {
    const receipt = base.archiveReceipts?.[task]
    if (!receipt?.pulled || receipt.status !== 'pending' || !p.startsWith('.archive/')) continue
    const remote = root + p
    const before = base.files[remote]
    const number = numberOfCard(p)
    if (!before || number === null) continue
    pendingPulledNumbers.add(number)
    if (!archived.has(remote)) archived.set(remote, { path: remote, ...before })
  }
  let taskByNumber: Map<number, string> | undefined
  return [...archived.values()].flatMap(row => {
    const p = row.path.slice(root.length)
    const number = numberOfCard(p)
    const meta = row.content === null ? null : archiveMeta(row.content)
    if (number === null || !meta?.archived) return []
    const from = deletions.get(number)
    const markers = owners.filter(owner => owner.number === number)
    if (!from && !markers.length && !pendingPulledNumbers.has(number)) return []
    const equivalent = (local: string) => normalizeCardFrontmatter(stampLeavingIn(local, meta.archived!, null)) === normalizeCardFrontmatter(row.content!)
    const safe = (file: string) => {
      const here = readText(path.join(ws.board, file))
      return here === null || here === base.files[root + file]?.content || here === row.content || equivalent(here)
    }
    if (!safe(p) || from && !safe(from)) return []
    taskByNumber ??= taskNumbersMap(ws)
    return [{ number, from, p, markers, task: taskByNumber.get(number) }]
  })
}

type ArchiveVersion = Pick<ArchiveCompletion, 'path' | 'seq' | 'assets_seq'>

function confirmedArchiveVersion(base: Base, task: string, version: ArchiveVersion): boolean {
  const receipt = base.archiveReceipts?.[task]
  return receipt?.status === 'confirmed' && receipt.path === version.path && receipt.seq === version.seq && receipt.assets_seq === version.assets_seq
}

async function readArchiveConfirmations(ws: TaskFolder, base: Base, files: api.BoardFile[]): Promise<Map<string, ArchiveVersion>> {
  const root = rootOf(ws)
  const remote = new Map(files.map(file => [file.path, file]))
  const versionAt = (name: string) => {
    const before = base.files[name]?.seq ?? base.deleted?.[name] ?? 0
    const next = remote.get(name)
    return next && next.seq >= before ? next : { seq: before, content: base.files[name]?.content ?? null }
  }
  const checks = matchingArchives(ws, base, files).flatMap(({ p, task }) => {
    if (!task) return []
    const card = versionAt(root + p)
    if (card.content === null) return []
    const version = { path: p, seq: card.seq, assets_seq: versionAt(root + assetsFile(task)).seq }
    return confirmedArchiveVersion(base, task, version) ? [] : [{ task, version }]
  })
  const confirmed = new Map<string, ArchiveVersion>()
  for (let i = 0; i < checks.length; i += 8) {
    await Promise.all(checks.slice(i, i + 8).map(async ({ task, version }) => {
      const current = await api.readTask(task)
      if (current.ok && current.value.status === 'done') confirmed.set(task, version)
    }))
  }
  return confirmed
}

/** Record the Cloud receipt after its files have reached the local board. */
function confirmPulledArchives(ws: TaskFolder, base: Base, archives: ReturnType<typeof matchingArchives>, confirmations: ReadonlyMap<string, ArchiveVersion>): void {
  const root = rootOf(ws)
  for (const { p, from, task, markers } of archives) {
    if (!task || from && readText(path.join(ws.board, from)) !== null) continue
    const card = base.files[root + p]
    const list = assetsFile(task)
    const assets = base.files[root + list]
    if (!card || card.content !== readText(path.join(ws.board, p))
      || (assets?.content ?? null) !== readText(path.join(ws.board, list))) continue
    const assetsSeq = assets?.seq ?? base.deleted?.[root + list] ?? 0
    const version = { path: p, seq: card.seq, assets_seq: assetsSeq }
    if (!confirmedArchiveVersion(base, task, version) && !isDeepStrictEqual(confirmations.get(task), version)) {
      ;(base.pendingArchives ??= {})[task] = p
      const existing = base.archiveReceipts?.[task]
      if (!(existing?.status === 'rejected' && existing.path === version.path && existing.seq === version.seq && existing.assets_seq === version.assets_seq)) {
        ;(base.archiveReceipts ??= {})[task] = {
          status: 'pending', task, ...version, pulled: true, code: 'pending_confirmation', message: 'Archive confirmation is pending.',
        }
      }
      markUnsent(ws.cwd, true)
      continue
    }
    for (const marker of markers) fs.rmSync(marker.file, { force: true })
    if (base.pendingArchives) delete base.pendingArchives[task]
    base.pendingAssets = base.pendingAssets?.filter(id => id !== task)
    base.pendingPreviews = base.pendingPreviews?.filter(file => file !== p && file !== from && file !== list)
    base.deferred = base.deferred?.filter(file => file !== p && file !== from && file !== list)
    const receipts = base.archiveReceipts ??= {}
    receipts[task] = {
      status: 'confirmed', task, ...version, pulled: true,
    }
  }
}

/** Apply Cloud changes. A deferred change keeps its file base and holds the cursor for replay. */
function reconcileBoard(ws: TaskFolder, base: Base, board: { files: api.BoardFile[]; head_seq: number }, shared: Shared, taskChat?: string, landTask?: string,
  confirmations: ReadonlyMap<string, ArchiveVersion> = new Map()): api.Call<{ retired: Set<string>; orphanCandidates: string[] }> {
  const root = rootOf(ws)
  const conflict = () => {
    const code = 'board_content_conflict'
    logRunner('board', 'failed', { stage: 'pull', task: ws.number, code })
    return { ok: false as const, code, error: 'Resolve the saved board content conflicts before refreshing.' }
  }
  if (pendingConflicts(ws.board).length) return conflict()
  const files = base.head_seq === null ? board.files : board.files.filter(f => f.seq >= (base.files[f.path]?.seq ?? base.deleted?.[f.path] ?? 0))
  const restored = applyRestorations(ws, base, files)
  const archives = matchingArchives(ws, base, files)
  const moved = new Set(archives.flatMap(({ from, p }) => from ? [from, p] : [p]))
  const archiving = new Set(archives.map(({ number }) => number))
  const held = pendingLandArchives(ws, base).filter(({ task, number }) =>
    !archiving.has(number) && task !== landTask && !(landTask && number === ws.number))
  const heldArchives = new Set(held.map(({ archived }) => archived))
  const numbers = new Set(held.map(({ number }) => number))
  const manifests = new Set(held.map(({ task }) => assetsFile(task)))
  if (taskChat) {
    for (const p of filesUnder(path.join(ws.board, '.archive'), ws.board)) {
      const n = numberOfCard(p)
      if (n !== null && !archiving.has(n) && n !== ws.number && !base.files[root + p] && archiveMeta(readText(path.join(ws.board, p)) ?? '')) {
        numbers.add(n)
        const ownerTask = taskOfCardNumber(ws, n)
        if (ownerTask) manifests.add(assetsFile(ownerTask))
      }
    }
  }
  const privateArchive = (p: string) => numbers.has(numberOfCard(p) ?? 0) || numbers.has(groupOfCard(p) ?? 0) || manifests.has(p)
  const snapshot = base.head_seq === null ? base.files : undefined
  if (!snapshot && observeConflicts(ws, base, files, shared, p => moved.has(p) || privateArchive(p))) return conflict()
  if (snapshot) base.files = {}

  const index = syncIndex(ws)
  const paths: string[] = []
  const removed: string[] = []
  let skipped = false
  for (const f of files) {
    const p = f.path.startsWith(root) ? f.path.slice(root.length) : f.path
    paths.push(p)
    if (index) rememberDirectories(index.directories, p)
    if (!snapshot && kept(p) && remoteOf(ws, shared, p) === f.path) {
      const file = path.join(ws.board, p)
      const here = readText(file)
      if (here !== f.content) {
        const retiredArchive = f.content === null && !base.files[f.path] && p.startsWith('.archive/') &&
          numberOfCard(p) !== null && !heldArchives.has(p)
        if (retiredArchive && here !== null) {
          write(path.join(ws.board, '.sync', 'retired-archives', String(f.seq), hashOf(here), p), here)
        } else if (!restored.has(p) && !moved.has(p) && here !== (base.files[f.path]?.content ?? null)) {
          skipped = true
          continue
        }
        if (f.content === null) fs.rmSync(file, { force: true })
        else write(file, f.content)
      }
    }
    base.deleted ??= {}
    if (f.content === null) {
      delete base.files[f.path]
      base.deleted[f.path] = f.seq
      removed.push(f.path)
    } else {
      base.files[f.path] = { seq: f.seq, content: f.content }
      delete base.deleted[f.path]
    }
  }
  if (snapshot) {
    for (const p of Object.keys(snapshot)) if (!base.files[p]) removed.push(p)
    resetBoardSnapshot(ws, base, snapshot, shared, privateArchive)
  }
  confirmPulledArchives(ws, base, archives, confirmations)
  if (!skipped) base.head_seq = board.head_seq
  base.project = ws.project
  writeBase(ws, base)
  if (archives.length) queueDeliveryCleanup(ws.cwd)
  writeIndex(ws.board)
  const tasks = index?.ready ? affectedTasks(ws, paths) : undefined
  if (ws.cloudTask === ws.task) tasks?.add(ws.task)
  return { ok: true, value: cleanRecordsLocal(ws, base, { removed, tasks, taskChat }) }
}

function resetBoardSnapshot(ws: TaskFolder, base: Base, before: Base['files'], shared: Shared, privateArchive: (p: string) => boolean): void {
  const root = rootOf(ws)
  const deferred = new Set(base.deferred)
  const view = viewOf(ws, base, shared)
  for (const p of new Set([...localFiles(ws, base), ...view.keys()])) {
    if (!kept(p) || privateArchive(p)) continue
    const file = path.join(ws.board, p)
    const here = readText(file)
    const content = view.get(p) ?? null
    const previous = before[root + p]
    if (here === content || (here !== (previous?.content ?? null) &&
        (deferred.has(p) || previous && content === null && p.startsWith('.archive/')))) continue
    if (content !== null) write(file, content)
    else if (previous || !isSettingsPath(p)) fs.rmSync(file, { force: true })
  }
}

async function prepareTask(ws: TaskFolder, preserveAssets: boolean, stopped?: () => boolean, taskChat?: string, landTask?: string): Promise<api.Call<void>> {
  const before = await inReadyFolder<api.Call<Base>>(ws, preparationStopped, async () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) {
      return { ok: false, code: 'board-busy', error: 'The board project binding changed. Try again.' }
    }
    return { ok: true, value: base }
  }, stopped)
  if (!before.ok) return before

  let workspace = before.value.workspace
  if (workspace === undefined) {
    const project = await api.readProject(ws.project)
    if (!project.ok) return project
    if (stopped?.()) return preparationStopped
    workspace = project.value.workspace ?? null
  }
  const read = await readSyncedBoard(ws, before.value.head_seq)
  if (!read.ok) return read
  if (stopped?.()) return preparationStopped
  const confirmations = await readArchiveConfirmations(ws, before.value, read.value.files)
  if (stopped?.()) return preparationStopped

  const reconciled = await inReadyFolder<api.Call<{ retired: boolean; orphanCandidates: string[] }>>(ws, preparationStopped, async () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project ||
        before.value.head_seq !== null && (base.head_seq === null || base.head_seq < before.value.head_seq)) {
      return { ok: false, code: 'board-busy', error: 'The board changed while it was being read. Try again.' }
    }
    if (base.workspace === undefined) base.workspace = workspace
    const board = before.value.head_seq === null && base.head_seq !== null ||
      base.head_seq !== null && base.head_seq > read.value.head_seq ? undefined : read.value
    if (board) {
      const refreshed = reconcileBoard(ws, base, board, sharedMemory(ws.board), taskChat, landTask, confirmations)
      if (!refreshed.ok) return refreshed
      return { ok: true, value: { retired: refreshed.value.retired.has(ws.task), orphanCandidates: refreshed.value.orphanCandidates } }
    }
    if (pendingConflicts(ws.board).length) {
      return { ok: false, code: 'board_content_conflict', error: 'Resolve the saved board content conflicts before refreshing.' }
    }
    return { ok: true, value: { retired: false, orphanCandidates: [] } }
  }, stopped)
  if (!reconciled.ok) return reconciled

  let retired = reconciled.value.retired
  if (reconciled.value.orphanCandidates.length) {
    const extraRetired = await verifyOrphanRecords(ws, reconciled.value.orphanCandidates, { taskChat, stopped })
    if (stopped?.()) return preparationStopped
    if (extraRetired.has(ws.task)) retired = true
  }
  if (retired) return { ok: true, value: undefined }

  return prepareTaskFiles(ws, preserveAssets, stopped)
}

async function prepareTaskFiles(ws: TaskFolder, preserveAssets: boolean, stopped?: () => boolean): Promise<api.Call<void>> {
  const studio = await fetchStudioFiles(ws)
  if (!studio.ok) return studio
  if (stopped?.()) return preparationStopped

  const planned = await inReadyFolder<api.Call<AssetPullPlan>>(ws, preparationStopped, async () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) {
      return { ok: false, code: 'board-busy', error: 'The board project binding changed. Try again.' }
    }
    const record = readRecord(ws)
    return { ok: true, value: planPullAssets(ws, record, assetsOf(assetsListOf(ws, base)), preserveAssets) }
  }, stopped)
  if (!planned.ok) return planned

  const downloaded = await downloadPlannedAssets(ws, planned.value, stopped)
  if (!downloaded.ok) return downloaded

  return inReadyFolder<api.Call<void>>(ws, preparationStopped, async () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) {
      return { ok: false, code: 'board-busy', error: 'The board project binding changed. Try again.' }
    }
    const shared = sharedMemory(ws.board)
    const record = readRecord(ws)
    applyStudioFiles(ws, record, studio.value)
    const studioShared = sharedMemory(ws.board)
    const previousView = viewOf(ws, base, shared)
    for (const [p, content] of viewOf(ws, base, studioShared)) {
      if (!kept(p) || !p.startsWith(MEMORY) || remoteOf(ws, studioShared, p) === remoteOf(ws, shared, p)) continue
      const file = path.join(ws.board, p)
      if (readText(file) === (previousView.get(p) ?? null) && previousView.get(p) !== content) write(file, content)
    }
    applyDownloadedAssets(ws, record, planned.value, downloaded.value, assetsOf(assetsListOf(ws, base)))
    writeRecord(ws, record)
    return { ok: true, value: undefined }
  }, stopped)
}

/** `todo/README.md`, which Cloud never keeps, written again from the cards in `todo/`: each card
 *  there, and each group by its root. */
function writeIndex(board: string): void {
  const todo = path.join(board, 'todo')
  const cards: { id: number; title: string; link: string }[] = []
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(todo, { withFileTypes: true })
  } catch {
    // No cards yet.
  }
  for (const e of entries) {
    const id = /^(\d+)-/.exec(e.name)?.[1]
    if (!id) continue
    const link = e.isDirectory() ? `${e.name}/root.md` : e.name.endsWith('.md') ? e.name : null
    const text = link && readText(path.join(todo, link))
    if (text === null || !link) continue
    cards.push({ id: Number(id), title: cardFront(text).title ?? e.name.replace(/\.md$/, ''), link })
  }
  cards.sort((a, b) => a.id - b.id)
  const list = cards.length ? cards.map((c) => `- [#${c.id} ${c.title}](${c.link})`).join('\n') : '_(none)_'
  const text = `# Board\n\nOpen tasks for the kanban board. One card per file. Ids are global and never reused —\nthe number at the front of a filename is the task id.\n\n## Tasks\n\n${list}\n`
  if (readText(path.join(todo, 'README.md')) !== text) write(path.join(todo, 'README.md'), text)
}

/** The task's workspace, as its last pull read it. */
export const workspaceOf = (ws: TaskFolder): string | null => readBase(ws).workspace ?? null

interface PlannedAssetDownload {
  name: string
  ref: Assets[string]
  held: Record_['assets'][string] | undefined
  target: string
  expectedLocalHash: string | null
  version: number | undefined
  kind: Kind | undefined
  needArtifact: boolean
  current: boolean
  file: string
}

interface AssetPullPlan {
  assets: Assets
  file: string
  preserve: boolean
  kept: Record_['assets']
  downloads: PlannedAssetDownload[]
}

interface DownloadedAsset {
  name: string
  ref: Assets[string]
  held: Record_['assets'][string] | undefined
  target: string
  expectedLocalHash: string | null
  kind: Kind
  version: number
  metadataOnly?: boolean
  bytes?: Uint8Array
  local?: Uint8Array
  dependencies?: string[]
  isJson?: boolean
  isStringData?: boolean
  managedHash?: string
  children?: { target: string; bytes: Uint8Array }[]
}

interface AssetDownloadResult {
  items: DownloadedAsset[]
  skipped: Record_['assets']
}

function planPullAssets(ws: TaskFolder, record: Record_, assets: Assets, preserve = false): AssetPullPlan {
  const file = cardFile(ws)
  const kept: Record_['assets'] = {}
  const downloads: PlannedAssetDownload[] = []
  for (const [name, ref] of Object.entries(assets)) {
    const held = record.assets[name]
    if (isAssetRef(name) && name.endsWith('/')) {
      if (held?.artifact === ref.artifact && held.version === ref.version) kept[name] = held
      continue
    }
    // Implementation keeps usable files even when Cloud metadata is incomplete.
    if (ref.error && !ref.version && !ws.materialIssues) {
      if (held?.artifact === ref.artifact) kept[name] = held
      continue
    }
    // One preview that cannot come down keeps its record; the next push names why (#516).
    let target: string | null
    try { target = assetPath(ws, name, file) } catch (error) {
      if (ws.materialIssues && error instanceof Error) ws.materialIssues[name] = error.message
      if (held) kept[name] = held
      continue
    }
    if (!target) continue
    const kind = held?.artifact === ref.artifact ? held.kind : undefined
    const version = ref.version
    const localHash = hashFile(target)
    if (ws.materialIssues && localHash !== null) {
      if (held) kept[name] = held
      continue
    }
    if (ws.materialIssues?.[name]) { if (held) kept[name] = held; continue }
    if (ws.materialIssues && (typeof ref.artifact !== 'string' || !/^art_[a-z0-9]+$/i.test(ref.artifact))) {
      ws.materialIssues[name] = ref.error || 'Missing asset record.'
      if (held) kept[name] = held
      continue
    }
    const unpublished = held?.artifact === ref.artifact && held.version > (version ?? 0)
    if (preserve && localHash !== null && (unpublished || !held || localHash !== (held.localHash ?? held.hash))) {
      if (held) kept[name] = held
      continue
    }
    const current = held?.artifact === ref.artifact && held.version === version && localHash === (held.localHash ?? held.hash)
    const needArtifact = version === undefined || !kind || (!current && kind !== 'html')
    if (!needArtifact && kind === 'html' && held?.artifact === ref.artifact && localHash !== null) {
      kept[name] = { ...held, kind, version: version! }
      continue
    }
    if (!needArtifact && held?.artifact === ref.artifact && held.version === version && current) {
      kept[name] = { ...held, kind }
      continue
    }
    downloads.push({ name, ref, held, target, expectedLocalHash: localHash, version, kind, needArtifact, current, file })
  }
  return { assets, file, preserve, kept, downloads }
}

async function downloadPlannedAssets(ws: TaskFolder, plan: AssetPullPlan, stopped?: () => boolean): Promise<api.Call<AssetDownloadResult>> {
  const items: DownloadedAsset[] = []
  const skipped: Record_['assets'] = {}
  for (const item of plan.downloads) {
    if (stopped?.()) return { ok: false, code: 'stopped', error: 'Task preparation stopped.' }
    const { name, ref, held, target, expectedLocalHash, file } = item
    let { kind, version } = item
    const unavailable = (failure: Extract<api.Call<unknown>, { ok: false }>) => {
      if (!ws.materialIssues || ['unauthenticated', 'forbidden', 'unauthorized', 'permission_denied'].includes(failure.code ?? '')) return false
      ws.materialIssues[name] = failure.error
      if (held) skipped[name] = held
      return true
    }
    if (item.needArtifact) {
      const latest = await api.readArtifact(ref.artifact)
      if (!latest.ok && unavailable(latest)) continue
      if (!latest.ok && latest.code === 'not_found') { if (held) skipped[name] = held; continue }
      if (!latest.ok) return latest
      version ??= latest.value.latest_version ?? 0
      kind = latest.value.type
      if (!kind) {
        const failure = { ok: false as const, code: 'bad_request', error: `${name}: 资源类型缺失` }
        if (unavailable(failure)) continue
        return failure
      }
    }
    if (kind === 'html' && held?.artifact === ref.artifact && expectedLocalHash !== null) {
      items.push({ name, ref, held, target, expectedLocalHash, kind, version: version!, metadataOnly: true })
      continue
    }
    if (held?.artifact === ref.artifact && held.version === version && item.current) {
      items.push({ name, ref, held, target, expectedLocalHash, kind: kind!, version: version!, metadataOnly: true })
      continue
    }
    const found = await api.readVersion(ref.artifact, version!)
    if (!found.ok && unavailable(found)) continue
    if (!found.ok && found.code === 'not_found') { if (held) skipped[name] = held; continue }
    if (!found.ok) return found
    const bytes = await versionBytes(found.value)
    if (!bytes.ok && unavailable(bytes)) continue
    if (!bytes.ok && bytes.code === 'not_found') { if (held) skipped[name] = held; continue }
    if (!bytes.ok) return bytes
    let local = bytes.value
    const asset = found.value.asset
    if (asset?.layout === 'manifest') {
      const root = path.resolve(target, ...asset.entrypoint.split('/').map(() => '..'))
      const children: NonNullable<DownloadedAsset['children']> = []
      const taskRoot = realPathOf(path.join(projectStateDir(ws.board,ws.cwd),'assets',String(ws.number)))
      if (validAssetPath(asset.entrypoint) && path.join(root,asset.entrypoint) === target
        && (root === taskRoot || root.startsWith(taskRoot + path.sep)) && found.value.file) {
        for (const [relative, child] of Object.entries(asset.entries)) {
          if (relative === asset.entrypoint || !validAssetPath(relative) || child.variants.original?.state !== 'ready') continue
          const dest = path.join(root,...relative.split('/'))
          if (realPathOf(dest) !== dest || fs.existsSync(dest)) continue
          const response = await api.download(found.value.file.url + '?variant=original&path=' + encodeURIComponent(relative))
          if (response.ok && hashOf(response.value) === child.source.sha256) children.push({ target:dest,bytes:response.value })
        }
      }
      items.push({ name,ref,held,target,expectedLocalHash,kind:kind!,version:version!,bytes:local,local,children,
        dependencies:ref.dependencies,
        managedHash:bundleDigest(asset.entrypoint,Object.entries(asset.entries).map(([relative,e]) => [relative,e.source.sha256,e.source.content_type])) })
      continue
    }
    const dependencies: string[] = []
    const manifest = fileManifest(kind!, name)
    let data: unknown
    if (manifest?.references && !manifest.references.some(rule => 'web' in rule)) {
      data = Buffer.from(local).toString()
      if (manifest.references.some(r => 'json' in r)) {
        try { data = JSON.parse(data as string) } catch { data = undefined /* 无效 JSON 保持原字节。 */ }
      }
    }
    if (data !== undefined) {
      let changed = false
      const ownerName = name
      const restored = mapReferences(manifest, data, (src, found) => {
        const [refId, suffix] = found.text ? splitFileReference(src) : [src, '']
        const depName = Object.entries(plan.assets).find(([, r]) => r.artifact === refId)?.[0]
        if (!depName) return src
        let child: string | null = null
        try { child = assetPath(ws, depName, file) } catch { /* 留作原引用。 */ }
        if (!child) return src
        dependencies.push(depName)
        const relative = path.relative(path.dirname(target), child).split(path.sep)
        const back = found.text
          ? relative.map(encodeURIComponent).join('/') + suffix
          : isLegacyAssetRef(depName) && !isAssetRef(ownerName) ? depName : relative.join('/')
        if (back !== src) changed = true
        return back
      })
      if (changed) local = Buffer.from(typeof restored === 'string' ? restored : JSON.stringify(restored))
    }
    items.push({
      name, ref, held, target, expectedLocalHash, kind: kind!, version: version!,
      bytes: bytes.value, local, dependencies: ref.dependencies ?? dependencies, managedHash: asset?.entry.source.sha256, isJson: data !== undefined && typeof data !== 'string', isStringData: typeof data === 'string',
    })
  }
  return { ok: true, value: { items, skipped } }
}

function applyDownloadedAssets(ws: TaskFolder, record: Record_, plan: AssetPullPlan, downloaded: AssetDownloadResult, currentAssets: Assets): void {
  if (ws.cloudTask && ws.number) { record.task = ws.cloudTask; record.number = ws.number }
  const out: Record_['assets'] = {}
  for (const [name, entry] of Object.entries(plan.kept)) {
    const current = record.assets[name]
    out[name] = current && !isDeepStrictEqual(current, entry) && current.artifact === entry.artifact && current.version > entry.version ? current : entry
  }
  for (const [name, entry] of Object.entries(downloaded.skipped)) {
    out[name] = record.assets[name] ?? entry
  }
  const children: NonNullable<DownloadedAsset['children']> = []
  for (const item of downloaded.items) {
    const currentHeld = record.assets[item.name]
    const currentRef = currentAssets[item.name]
    if (currentRef && (currentRef.artifact !== item.ref.artifact || (currentRef.version ?? 0) > item.version)) {
      if (currentHeld) out[item.name] = currentHeld
      continue
    }
    if (currentHeld && !isDeepStrictEqual(currentHeld, item.held)) {
      out[item.name] = currentHeld
      continue
    }
    if (item.metadataOnly) {
      const baseEntry = currentHeld ?? item.held
      if (baseEntry) out[item.name] = { ...baseEntry, kind: item.kind, version: item.version }
      continue
    }
    let local = item.local!
    const currentLocalHash = hashFile(item.target)
    if (item.held?.artifact === item.ref.artifact && item.held.version === item.version && !item.held.localHash && item.isJson) {
      const source = readText(item.target)
      if (source !== null) {
        // 旧记录没有本地哈希：确认内容等价后才补记，保留源码及尚未上传的修改。
        let same = false
        try { same = JSON.stringify(JSON.parse(source)) === JSON.stringify(JSON.parse(Buffer.from(local).toString())) } catch { /* 留给上传校验。 */ }
        if (!same) {
          out[item.name] = { ...item.held, kind: item.kind }
          continue
        }
        local = Buffer.from(source)
      }
    } else if (currentLocalHash !== item.expectedLocalHash) {
      if (currentHeld ?? item.held) out[item.name] = (currentHeld ?? item.held)!
      continue
    }
    if (ws.materialIssues && currentLocalHash !== null) {
      if (currentHeld ?? item.held) out[item.name] = (currentHeld ?? item.held)!
      continue
    }
    write(item.target, local)
    children.push(...item.children ?? [])
    // 改写过引用的页面以本地内容为准，推送时据此认出它没变。
    const hash = hashOf(item.isStringData ? local : item.bytes!)
    out[item.name] = { ...(currentHeld ?? item.held), kind: item.kind, dependencies: [...new Set(item.dependencies ?? [])], artifact: item.ref.artifact, version: item.version, hash: item.managedHash ?? hash, ...(item.managedHash ? { managed: true } : {}), localHash: hashOf(local) }
  }
  for (const child of children) {
    if (realPathOf(child.target) === child.target && !fs.existsSync(child.target)) write(child.target,child.bytes)
  }
  for (const [name, entry] of Object.entries(record.assets)) {
    if (!out[name] && currentAssets[name]) out[name] = entry
  }
  record.assets = out
}

export async function pullMaterials(ws: TaskFolder, assets: Assets, stopped: () => boolean): Promise<api.Call<void>> {
  return catchBoardBusy(async () => {
    const planned = await inReadyFolder<api.Call<AssetPullPlan>>(ws, preparationStopped, async () => {
      ws.materialIssues ??= {}
      const record = readRecord(ws)
      return { ok: true, value: planPullAssets(ws, record, { ...assetsOf(assetsListOf(ws, readBase(ws))), ...assets }, true) }
    }, stopped)
    if (!planned.ok) return planned

    const downloaded = await downloadPlannedAssets(ws, planned.value, stopped)
    if (!downloaded.ok) return downloaded

    return inReadyFolder<api.Call<void>>(ws, preparationStopped, async () => {
      const record = readRecord(ws)
      applyDownloadedAssets(ws, record, planned.value, downloaded.value, { ...assetsOf(assetsListOf(ws, readBase(ws))), ...assets })
      writeRecord(ws, record)
      return { ok: true, value: undefined }
    }, stopped)
  })
}

export function localMaterials(ws: TaskFolder) {
  const card = cardFile(ws)
  const { assets } = readRecord(ws)
  return (source: string) => {
    try {
      const file = assetPath(ws, source, card)
      const hash = file && hashFile(file)
      if (!file || !hash) return null
      const held = assets[source]
      return { file, pin: held && hash === (held.localHash ?? held.hash) ? held : undefined }
    } catch { return null }
  }
}

export async function readAsset(artifact: string, version: number, textField?: 'html'): Promise<api.Call<Uint8Array>> {
  const held = await api.readVersion(artifact, version)
  return held.ok ? versionBytes(held.value,textField) : held
}

async function versionBytes(held: { content: unknown; file: { url: string } | null; asset?: import('../../artifact-sdk/src/internal/asset-store').AssetInfo }, textField?: 'html'): Promise<api.Call<Uint8Array>> {
  if (held.file) {
    const asset = held.asset
    if (!asset) return { ok: false, code: 'not_found', error: 'This attachment was retired.' }
    const entry = asset.layout === 'file' ? asset.entry : asset.entries[asset.entrypoint]
    if (entry?.variants.original?.state !== 'ready') return { ok: false, code: 'not_found', error: 'The original is held on its source computer.' }
    return api.download(held.file.url + '?variant=original')
  }
  const content = held.content
  if (content === undefined) return { ok: false, code: 'bad_request', error: 'The version has no saved content.' }
  if (textField && typeof content !== 'string') {
    const text = content && typeof content === 'object' ? (content as Record<string, unknown>)[textField] : undefined
    if (typeof text !== 'string') return { ok: false, code: 'bad_request', error: 'The version has no HTML content.' }
    return { ok: true, value: Buffer.from(text) }
  }
  return { ok: true, value: Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)) }
}

/** The card's previews that cannot be drawn, each with why. */
export const undrawnPreviews = (ws: TaskFolder): string[] =>
  Object.entries(assetsOf(readText(path.join(ws.board, assetsFile(ws.task))))).flatMap(([key, ref]) => ref.error ? [`${key}: ${ref.error}`] : [])

function previewFailure<T extends { code?: string; status?: number }>(
  stage: 'create_artifact' | 'create_upload' | 'upload' | 'complete_upload' | 'commit_version', task: number | null, failure: T,
): T {
  logRunner('preview', 'failed', { stage, task, code: failure.code ?? 'unreachable', status: failure.status })
  return failure
}

function finishedPreviewWrite(problem: { code?: string; error: string }): boolean {
  return problem.code === 'conflict' && /(?:^|: )This task has finished\.$/.test(problem.error)
}

function mergeAssetRecord(current: Record_, original: Record_, updated: Record_, ws: TaskFolder): boolean {
  let changed = false
  if (ws.cloudTask && ws.number && (current.task !== ws.cloudTask || current.number !== ws.number)) {
    current.task = ws.cloudTask
    current.number = ws.number
    changed = true
  }
  for (const [key, value] of Object.entries(updated.assets)) {
    if (isDeepStrictEqual(value, original.assets[key])) continue
    const held = current.assets[key]
    if (!held || isDeepStrictEqual(held, original.assets[key]) || (held.artifact === value.artifact && value.version > held.version)) {
      current.assets[key] = value
      changed = true
    }
  }
  const orig = original.pendingAssets ?? {}
  const next = updated.pendingAssets ?? {}
  const held = current.pendingAssets ?? {}
  for (const key of new Set([...Object.keys(orig), ...Object.keys(next)])) {
    if (isDeepStrictEqual(orig[key], next[key]) || !isDeepStrictEqual(held[key], orig[key])) continue
    if (!next[key]) delete held[key]
    else held[key] = next[key]
    changed = true
  }
  if (!Object.keys(held).length) delete current.pendingAssets
  else current.pendingAssets = held
  return changed
}

async function pushAssetsOffLock(ws: TaskFolder, file: string, body: string, record: Record_, before: Assets): Promise<api.Call<{ refs: Assets } | undefined>> {
  const started = performance.now()
  logSync('assets.start', { project: ws.project, task: ws.task, entries: Object.keys(record.assets).length })
  if (ws.cloudTask && ws.number && (record.task !== ws.cloudTask || record.number !== ws.number)) {
    record.task = ws.cloudTask
    record.number = ws.number
  }
  const result = await uploadTaskAssets(ws, file, body, record, before, api, {
    failed: (stage, problem) => { previewFailure(stage, ws.number, problem) },
    plan: planAsset,
    local: registerLocalAsset,
    optionalAssetMissing: reason => {
      logRunner('preview', 'optional_asset_missing', { task: ws.number, code: 'not_found' })
      logSync('assets.optionalAssetMissing', { task: ws.task, reason })
    },
  })
  logSync('assets.end', { project: ws.project, task: ws.task, ms: Math.round(performance.now() - started) })
  return result
}

/** Only unambiguous three-way changes can synchronize without a content decision. */
export function mergeFile(base: string | null, mine: string | null, theirs: string | null): { content: string | null; conflict?: true } {
  if (mine === theirs || theirs === base) return { content: mine }
  if (mine === base) return { content: theirs }
  if (mine === null || theirs === null) return { content: mine, conflict: true }
  const lines: string[] = []
  for (const block of diff3Merge(mine.split('\n'), (base ?? '').split('\n'), theirs.split('\n'), { excludeFalseConflicts: true })) {
    if (block.conflict) return { content: mine, conflict: true }
    if (block.ok) lines.push(...block.ok)
  }
  return { content: lines.join('\n') }
}

const conflictFailure = (ws: TaskFolder, status?: number): Pushed => ({ ok: false, conflict: true, code: 'board_content_conflict',
  ...(status === undefined ? {} : { status }),
  error: `Board content conflicts require explicit resolution: ${conflictList(ws.board).map(r => `${r.id} (${r.paths.join(', ')})`).join('; ')}. Read akb guide resolve-conflict.` })

interface SendAccess {
  allowPrepared?: boolean
  waitPrepared?: boolean
  markUnsentIfPreparing?: boolean
  stopped?: () => boolean
}

type LockResult<T> = { ok: true; value: T } | { ok: false; result: Pushed }

async function lockSend<T>(ws: TaskFolder, access: SendAccess, work: () => T): Promise<LockResult<T>> {
  while (true) {
    if (access.stopped?.()) return { ok: false, result: { ok: false, conflict: false, code: 'stopped', error: 'Task preparation stopped.' } }
    const step = await inFolder(ws.cwd, async () => {
      if (access.stopped?.()) return { status: 'stopped' as const }
      if (!access.allowPrepared && busy(preparationKey(ws))) {
        if (access.markUnsentIfPreparing) markUnsent(ws.cwd, true)
        return { status: 'preparing' as const }
      }
      return { status: 'ok' as const, value: work() }
    })
    if (step.status === 'ok') return { ok: true, value: step.value }
    if (step.status === 'stopped') return { ok: false, result: { ok: false, conflict: false, code: 'stopped', error: 'Task preparation stopped.' } }
    if (!access.waitPrepared) return { ok: false, result: { ok: false, conflict: false, offline: true, error: 'Task content is still being prepared.' } }
    await delay(100)
  }
}

export const push = (ws: TaskFolder, job: { id: string; machineId: string }, stopped?: () => boolean): Promise<Pushed> =>
  catchBoardBusyPush(() => sendMarked(ws, job, {}, { stopped }))

const preparationKey = (ws: TaskFolder) => path.join(projectStateDir(ws.board), 'preparing')

/** Wait outside the synchronization lock so the owner can publish and release it. */
async function inReadyFolder<T>(ws: TaskFolder, cancelled: T, work: () => Promise<T>, stopped = () => false): Promise<T> {
  while (!stopped()) {
    const result = await inFolder(ws.cwd, async () => {
      if (stopped()) return { value: cancelled }
      if (!busy(preparationKey(ws))) return { value: await work() }
    })
    if (result) return result.value
    await delay(100)
  }
  return cancelled
}

/** Preparation stays private to its task until its files can be sent. */
export async function withBoard<T>(ws: TaskFolder, work: (send: (job: { id: string; machineId: string }) => Promise<Pushed>) => Promise<T>, stopped?: () => boolean): Promise<T | undefined> {
  const release = await inReadyFolder(ws, undefined, async () => hold(preparationKey(ws)), stopped)
  if (!release) return
  try {
    if (!stopped?.()) return await work(job => catchBoardBusyPush(() => sendMarked(ws, job, {}, { allowPrepared: true })))
  } finally { release() }
}

/** What changed on the board, for no job (#59). */
export const pushBoard = (ws: TaskFolder, machineId: string, paths?: string[]): Promise<Pushed> =>
  catchBoardBusyPush(() => sendBoard(ws, machineId, { paths }, { markUnsentIfPreparing: true }))

function taskNumbersMap(ws: Pick<TaskFolder, 'board' | 'cwd'>): Map<number, string> {
  const map = new Map<number, string>()
  for (const t of syncIndex(ws as TaskFolder)?.tasks.values() ?? []) map.set(t.number, t.task)
  for (const name of filesUnder(path.join(ws.board, '.sync'))) {
    if (!name.endsWith('.json') || name.includes('/') || taskOfRemoval('.sync/' + name)) continue
    try {
      const held = JSON.parse(fs.readFileSync(path.join(ws.board, '.sync', name), 'utf8')) as Partial<Record_>
      if (held.number && held.task && TASK_ID.test(held.task) && !map.has(held.number)) map.set(held.number, held.task)
    } catch { /* ignore */ }
  }
  return map
}

function taskOfCardNumber(ws: Pick<TaskFolder, 'board' | 'cwd'>, number: number): string | undefined {
  const indexed = [...(syncIndex(ws as TaskFolder)?.tasks.values() ?? [])].find(t => t.number === number)?.task
  if (indexed) return indexed
  for (const name of filesUnder(path.join(ws.board, '.sync'))) {
    if (!name.endsWith('.json') || name.includes('/') || taskOfRemoval('.sync/' + name)) continue
    try {
      const held = JSON.parse(fs.readFileSync(path.join(ws.board, '.sync', name), 'utf8')) as Partial<Record_>
      if (held.number === number && held.task && TASK_ID.test(held.task)) return held.task
    } catch { /* ignore */ }
  }
}

function pendingLandArchives(ws: TaskFolder, base: Base) {
  return landArchiveOwners(ws.board, base.pendingArchives).flatMap(owner => {
    const card = findCard(ws.board, owner.number)
    const archived = card && path.relative(ws.board, card).split(path.sep).join('/')
    return archived?.startsWith('.archive/') ? [{ ...owner, archived }] : []
  })
}

function repairLandBlockers(ws: TaskFolder, base: Base, pending: ReadonlySet<number>, selected?: Set<string>) {
  if (!pending.size) return
  const root = rootOf(ws)
  const previous = new Map<number, string>()
  for (const [name, row] of Object.entries(base.files)) {
    if (row.seq <= 0 || !name.startsWith(root + 'todo/')) continue
    const number = numberOfCard(name.slice(root.length))
    if (number !== null) previous.set(number, row.content)
  }
  for (const file of filesUnder(path.join(ws.board, 'todo'), ws.board)) {
    const number = numberOfCard(file)
    const before = number === null ? undefined : previous.get(number)
    if (!before) continue
    const target = path.join(ws.board, file)
    const text = readText(target)
    if (text === null) continue
    const repaired = restoreLandBlockers(text, before, pending)
    if (repaired === text) continue
    write(target, repaired)
    selected?.add(file)
  }
}

export function protectLandArchive(ws: TaskFolder, job: string, stopped: () => boolean): Promise<api.Call<void>> {
  return catchBoardBusy(() => inFolder(ws.cwd, async () => {
    if (stopped()) return { ok: false, code: 'stopped', error: 'Task preparation stopped.' }
    if (!ws.number) return { ok: true, value: undefined }
    const file = landArchiveMarker(ws.board, ws.task)
    if (!isDeepStrictEqual(readLandArchiveOwner(file), { job, number: ws.number })) {
      writeLandArchiveOwner(file, { job, number: ws.number })
    }
    for (const other of landArchiveOwners(ws.board)) {
      if (other.number === ws.number && other.task !== ws.task) fs.rmSync(other.file, { force: true })
    }
    const base = readBase(ws)
    if (pendingLandArchives(ws, base).some(owner => owner.task === ws.task)) {
      repairLandBlockers(ws, base, new Set([ws.number]))
    }
    const receipt = base.archiveReceipts?.[ws.task]
    if (receipt && receipt.status !== 'confirmed') {
      delete base.archiveReceipts![ws.task]
      writeBase(ws, base)
    }
    return { ok: true, value: undefined }
  }))
}

export const confirmLandArchive = (ws: Pick<TaskFolder, 'board' | 'cwd' | 'task'> & { number?: number | null }, job: string) => inFolder(ws.cwd, async () => {
  const file = landArchiveMarker(ws.board, ws.task)
  if (readLandArchiveOwner(file)?.job === job) fs.rmSync(file, { force: true })
  if (ws.number) fs.rmSync(landArchiveMarker(ws.board, `unowned-${ws.number}`), { force: true })
}).catch(error => { if (!isBoardBusy(error)) throw error })

type BoardWriteScope = { paths?: string[]; taskChat?: string; taskNumber?: number | null }

/** Never before the board was first read: everything here would go up as new. */
async function sendBoard(ws: TaskFolder, machineId: string, scope: BoardWriteScope, access: SendAccess = {}): Promise<Pushed> {
  const once = (stepAccess: SendAccess) => inWriteTurn(ws.cwd, async () => {
    const ready = await lockSend(ws, stepAccess, () => readBase(ws).head_seq !== null)
    if (!ready.ok) return ready.result
    if (!ready.value) return { ok: true as const, changed: false }
    return runSendMarked(ws, { id: null, machineId }, scope, stepAccess)
  })
  if (!access.waitPrepared) return once(access)
  while (!access.stopped?.()) {
    if (busy(preparationKey(ws))) {
      await delay(100)
      continue
    }
    const result = await once({ ...access, waitPrepared: false })
    if (!result.ok && result.offline && result.error === 'Task content is still being prepared.') {
      await delay(100)
      continue
    }
    return result
  }
  return { ok: false, conflict: false, code: 'stopped', error: 'Task preparation stopped.' }
}

function sendMarked(ws: TaskFolder, job: { id: string | null; machineId: string }, scope: BoardWriteScope = {}, access: SendAccess = {}): Promise<Pushed> {
  return inWriteTurn(ws.cwd, () => runSendMarked(ws, job, scope, access))
}

async function runSendMarked(ws: TaskFolder, job: { id: string | null; machineId: string }, scope: BoardWriteScope = {}, access: SendAccess = {}): Promise<Pushed> {
  const fields = { stage: 'push', task: ws.number, job: job.id }
  const fullBoardSync = !job.id && !ws.cloudTask && !scope.taskChat
  const hadUnsent = !fullBoardSync && unsent(ws.cwd)
  const state = { concurrentLocalEdit: false }
  try {
    const precheck = await lockSend(ws, access, () => pendingConflicts(ws.board).length > 0)
    if (!precheck.ok) return precheck.result
    const pushed = precheck.value ? conflictFailure(ws) : await send(ws, job, scope, access, state)
    if (!pushed.ok) logRunner('board', 'failed', { ...fields, code: pushed.code ?? (pushed.offline ? 'unreachable' : 'unknown_error'), status: pushed.status })
    await inFolder(ws.cwd, async () => {
      const base = readBase(ws)
      markUnsent(ws.cwd, hadUnsent || state.concurrentLocalEdit || !pushed.ok || !!base.pendingAssets?.length || !!base.pendingPreviews?.length
        || !!Object.keys(base.pendingArchives ?? {}).length || !!base.pendingRemovals?.length || pendingLandArchives(ws, base).length > 0)
    })
    return pushed
  } catch (error) {
    logRunner('board', 'failed', { ...fields, code: errno(error) })
    throw error
  }
}

interface TaskIndex {
  task: string
  deleted?: Record_['deleted']
  number: number
  paths: Set<string>
}

interface SyncIndex {
  identity: string
  directories: Set<string>
  ready: boolean
  archivesReady: boolean
  retiring: Set<string>
  tasks: Map<string, TaskIndex>
  files: Map<string, Set<string>>
}
const boardIdentity = (ws: TaskFolder) => {
  const stat = fs.statSync(ws.board)
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
}
function rememberDirectories(directories: Set<string>, file: string): void {
  for (let dir = path.posix.dirname(file); dir !== '.' && dir !== '/'; dir = path.posix.dirname(dir)) directories.add(dir)
}
function newIndex(ws: TaskFolder): SyncIndex {
  const directories = new Set<string>()
  for (const p of Object.keys(readBase(ws).files)) {
    if (p.startsWith(rootOf(ws))) rememberDirectories(directories, p.slice(rootOf(ws).length))
  }
  return { identity: boardIdentity(ws), directories, ready: false, archivesReady: false, retiring: new Set(), tasks: new Map(), files: new Map() }
}
const taskIndexes = new Map<string, SyncIndex>()

function syncIndex(ws: TaskFolder): SyncIndex | undefined {
  const index = taskIndexes.get(ws.cwd)
  if (index && index.identity !== boardIdentity(ws)) {
    taskIndexes.delete(ws.cwd)
    return undefined
  }
  return index
}

function forgetTask(index: SyncIndex, task: string): void {
  for (const file of index.tasks.get(task)?.paths ?? []) {
    const tasks = index.files.get(file)!
    tasks.delete(task)
    if (!tasks.size) index.files.delete(file)
  }
  index.tasks.delete(task)
  index.retiring.delete(task)
}

function indexTask(ws: TaskFolder, record: Record_, card = cardFile(ws)): void {
  if (!ws.cloudTask || !ws.number) return
  const paths = new Set([card, path.join(ws.board, assetsFile(ws.task)), recordFile(ws)])
  for (const name of Object.keys(record.assets)) {
    try {
      const file = assetPath(ws, name, card)
      if (file) paths.add(file)
    } catch { /* Invalid references are reported by pushAssets. */ }
  }
  for (const file of [...paths]) {
    for (let dir = path.dirname(file); dir.startsWith(ws.cwd + path.sep); dir = path.dirname(dir)) paths.add(dir)
  }
  const index = syncIndex(ws) ?? newIndex(ws)
  for (const file of index.tasks.get(ws.task)?.paths ?? []) {
    const tasks = index.files.get(file)!
    tasks.delete(ws.task)
    if (!tasks.size) index.files.delete(file)
  }
  index.tasks.set(ws.task, { task: ws.task, number: ws.number, deleted: record.deleted, paths })
  for (const file of paths) {
    const tasks = index.files.get(file) ?? new Set<string>()
    tasks.add(ws.task)
    index.files.set(file, tasks)
  }
  taskIndexes.set(ws.cwd, index)
}

function affectedTasks(ws: TaskFolder, paths: Iterable<string>): Set<string> {
  const index = syncIndex(ws)
  const tasks = new Set<string>(index?.retiring)
  for (const p of paths) {
    for (const task of index?.files.get(path.resolve(ws.board, p)) ?? []) tasks.add(task)
    const task = taskOfRemoval(p) ?? /^\.sync\/([\w-]+)\.json$/.exec(p)?.[1]
    if (task) tasks.add(task)
  }
  return tasks
}

async function send(ws: TaskFolder, job: { id: string | null; machineId: string }, { paths, taskChat, taskNumber }: BoardWriteScope, access: SendAccess = {},
  state: { concurrentLocalEdit: boolean } = { concurrentLocalEdit: false }, retryRestore = true): Promise<Pushed> {
  const fail = (error: string, conflict = false, code?: string, status?: number): Pushed =>
    ({ ok: false, conflict, error, code, ...(status === undefined ? {} : { status }), ...(api.temporaryCloudFailure({ code, status }) ? { offline: true } : {}) })

  const boardSync = !job.id && !ws.cloudTask
  const root = rootOf(ws)

  interface AssetJob {
    folder: TaskFolder
    card: string
    cardFilePath: string
    cardText: string
    listPath: string
    listText: string | null
    before: Assets
    beforeManifestSeq: number
    recordSnapshot: Record_
    pullPlan: AssetPullPlan | null
    archive: boolean
    restoredAt: string | undefined
    baseHeadSeq: number | null
  }

  const scanUnderLock = (checkExternal: boolean) => lockSend(ws, access, () => {
    if (pendingConflicts(ws.board).length) return { kind: 'conflict' as const }
    const record = readRecord(ws)
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return { kind: 'projectChanged' as const }
    const singleTask = ws.cloudTask
      ? { task: ws.cloudTask, number: ws.number ?? record.number ?? null, chat: false }
      : taskChat
        ? { task: taskChat, number: taskNumber ?? readRecord({ ...ws, task: taskChat }).number ?? null, chat: true }
        : null
    const fullBoardSync = boardSync && !singleTask
    const discoverArchives = fullBoardSync && !syncIndex(ws)?.archivesReady
    const effectivePaths = fullBoardSync && (!syncIndex(ws)?.ready || discoverArchives) ? undefined : paths
    const heldTaskPreviews = (base.pendingPreviews ?? []).filter(p => !singleTask
      || taskOfAssets(p) === singleTask.task
      || (singleTask.number !== null && (numberOfCard(p) === singleTask.number || groupOfCard(p) === singleTask.number)))
    const selected = effectivePaths && new Set([...effectivePaths, ...heldTaskPreviews])
    const pendingArchives = new Map(Object.entries(base.pendingArchives ?? {}))
    const names = selected ? new Set([...(base.pendingAssets ?? []), ...(fullBoardSync ? pendingArchives.keys() : [])]) : null
    if (selected) for (const task of affectedTasks(ws, selected)) names!.add(task)
    const cleaned = cleanRecordsLocal(ws, base, { tasks: singleTask ? [singleTask.task] : names ?? undefined, taskChat })
    const landChecks: { task: string; file: string; archived: string; marker: string | null }[] = []
    const protectedCards = new Set<number>()
    const protectedLists = new Set<string>()
    const pendingBlockers = new Set<number>()
    for (const { task, file, job: owner, number, archived } of pendingLandArchives(ws, base)) {
      const ownsArchive = owner !== null && owner === job.id && singleTask?.task === task && !singleTask.chat
      const supersededUnowned = task.startsWith('unowned-') && singleTask && !singleTask.chat && job.id
        && number === singleTask.number && readLandArchiveOwner(landArchiveMarker(ws.board, singleTask.task))?.job === job.id
      if (supersededUnowned) {
        fs.rmSync(file, { force: true })
        continue
      }
      const knownTask = task.startsWith('unowned-') ? taskOfCardNumber(ws, number) : task
      if (checkExternal && !ownsArchive && fullBoardSync && knownTask && (owner === null || base.files[root + archived])) {
        landChecks.push({ task: knownTask, file, archived, marker: readText(file) })
      }
      pendingBlockers.add(number)
      if (ownsArchive) continue
      protectedCards.add(number)
      protectedLists.add(assetsFile(knownTask ?? task))
      pendingArchives.delete(knownTask ?? task)
    }
    if (checkExternal && (cleaned.orphanCandidates.length || landChecks.length)) {
      return { kind: 'precheck' as const, orphanCandidates: cleaned.orphanCandidates, landChecks }
    }
    const singleFolder = singleTask ? { ...ws, task: singleTask.task, cloudTask: singleTask.task, number: singleTask.number } : null
    const singleRecord = singleFolder ? (ws.cloudTask ? record : readRecord(singleFolder)) : record
    if (cleaned.retired.has(singleFolder?.task ?? ws.task)) singleRecord.deleted = true
    const records = singleFolder ? [] : names ? [...names].map(task => `${task}.json`) : [...new Set([
      ...filesUnder(path.join(ws.board, '.sync')).filter(name => name.endsWith('.json') && !taskOfRemoval('.sync/' + name)),
      ...[...(syncIndex(ws)?.tasks.keys() ?? [])].map(task => `${task}.json`),
    ])]
    const tasks = singleFolder
      ? (singleFolder.number !== null ? [{ folder: singleFolder, record: singleRecord }] : [])
      : records.flatMap(name => {
      let held: Record_
      try { held = JSON.parse(fs.readFileSync(path.join(ws.board, '.sync', name), 'utf8')) as Record_ }
      catch {
        const known = syncIndex(ws)?.tasks.get(name.replace(/\.json$/, ''))
        if (!known) return []
        const before = assetsOf(assetsListOf({ ...ws, task: known.task }, base))
        held = { task: known.task, number: known.number, deleted: known.deleted ?? (syncIndex(ws)?.retiring.has(known.task) ? true : undefined), assets: Object.fromEntries(Object.entries(before)
          .map(([name, ref]) => [name, { artifact: ref.artifact, version: ref.version ?? 0, hash: '' }])) }
        writeRecord({ ...ws, task: known.task }, held)
      }
      if (!held.task || !TASK_ID.test(held.task) || !held.number) return []
      return [{ folder: { ...ws, task: held.task, cloudTask: held.task, number: held.number }, record: held }]
    })
    if (!syncIndex(ws)) taskIndexes.set(ws.cwd, newIndex(ws))
    const archives = new Map<string, string>()
    const retryAssets = new Set(base.pendingAssets)
    const deferredCards = new Set<number>()
    const deferredLists = new Set<string>()
    repairLandBlockers(ws, base, pendingBlockers, selected)
    const processed = new Set<string>()
    const assetJobs: AssetJob[] = []
    const cards = !selected && !singleFolder ? new Map(
      ['.archive', 'todo'].flatMap(dir => filesUnder(path.join(ws.board, dir), ws.board))
        .flatMap(p => { const number = numberOfCard(p); return number ? [[number, p] as const] : [] }),
    ) : null
    for (const item of tasks) {
      if (protectedCards.has(item.folder.number!)) continue
      processed.add(item.folder.task)
      if (processed.size === 1 || processed.size % 25 === 0) logSync('board.progress', { project: ws.project, processed: processed.size, total: tasks.length })
      const card = cards?.get(item.folder.number!) ?? path.relative(ws.board, cardFile(item.folder)).split(path.sep).join('/')
      indexTask(item.folder, item.record, path.join(ws.board, card))
      selected?.add(card)
      const before = assetsOf(assetsListOf(item.folder, base))
      const newer = Object.entries(before).some(([name, ref]) => {
        const held = item.record.assets[name]
        return held?.artifact === ref.artifact && (ref.version ?? 0) > held.version
      })
      const clean = () => Object.entries(item.record.assets).every(([name, entry]) => {
        try {
          const file = assetPath(item.folder, name, path.join(ws.board, card))
          return !file || hashFile(file) === (entry.localHash ?? entry.hash)
        } catch { return false }
      })
      const archive = fullBoardSync && card.startsWith('.archive/') && !item.record.deleted
      const listPath = assetsFile(item.folder.task)
      const syncedCard = base.files[root + card]?.content
      const restoredAt = syncedCard ? parseFrontmatter(syncedCard).meta?.restored : undefined
      if (item.record.previewClosedAt !== undefined) {
        if (restoredAt && restoredAt !== item.record.previewClosedAt) {
          delete item.record.previewClosedAt
          writeRecord(item.folder, item.record)
        }
      }
      const cardFilePath = path.join(ws.board, card)
      const cardText = readText(cardFilePath)
      const listText = readText(path.join(ws.board, listPath))
      if (item.record.assetsClosed && !card.startsWith('.archive/')) {
        delete item.record.assetsClosed
        writeRecord(item.folder, item.record)
      }
      const unchangedBase = listText === (base.files[root + listPath]?.content ?? null)
        && cardText === syncedCard
      if (!singleTask && item.record.assetsClosed && card.startsWith('.archive/')) {
        retryAssets.delete(item.folder.task)
        if (archive && unchangedBase) archives.set(item.folder.task, card)
        deferredCards.add(item.folder.number!)
        deferredLists.add(listPath)
        continue
      }
      const previewClosed = fullBoardSync && item.record.previewClosedAt !== undefined
      const receipt = base.archiveReceipts?.[item.folder.task]
      const readyArchive = archive && unchangedBase
        && !Object.keys(item.record.pendingAssets ?? {}).length
        && !newer && clean()
      const confirmedArchive = (readyArchive || receipt?.pulled && card.startsWith('.archive/') && unchangedBase)
        && receipt?.status === 'confirmed'
        && receipt.path === card
        && receipt.seq === base.files[root + card]?.seq
        && receipt.assets_seq === (base.files[root + listPath]?.seq ?? base.deleted?.[root + listPath] ?? 0)
      const archived = confirmedArchive || (!selected && readyArchive && !retryAssets.has(item.folder.task))
      retryAssets.delete(item.folder.task)
      if (!previewClosed && !archived && !item.record.deleted) {
        if (cardText === null) {
          if (item.folder.cloudTask && item.folder.number && (item.record.task !== item.folder.cloudTask || item.record.number !== item.folder.number)) {
            item.record.task = item.folder.cloudTask
            item.record.number = item.folder.number
            writeRecord(item.folder, item.record)
          }
          if (archive) archives.set(item.folder.task, card)
          selected?.add(listPath)
          continue
        }
        assetJobs.push({
          folder: item.folder,
          card,
          cardFilePath,
          cardText,
          listPath,
          listText,
          before,
          beforeManifestSeq: base.files[root + listPath]?.seq ?? base.deleted?.[root + listPath] ?? 0,
          recordSnapshot: structuredClone(item.record),
          pullPlan: newer && clean() ? planPullAssets(item.folder, item.record, before, true) : null,
          archive,
          restoredAt,
          baseHeadSeq: base.head_seq,
        })
        continue
      }
      if (archive && archived && !previewClosed && !(confirmedArchive && receipt?.pulled)) archives.set(item.folder.task, card)
      deferredCards.add(item.folder.number!)
      deferredLists.add(listPath)
    }
    return {
      kind: 'scanned' as const,
      singleTask,
      singleFolder,
      fullBoardSync,
      selected,
      pendingArchives,
      tasks,
      archives,
      retryAssets,
      deferredCards,
      deferredLists,
      protectedCards,
      protectedLists,
      processed,
      assetJobs,
      retiredCards: new Set(tasks.filter(item => item.record.deleted).map(item => item.folder.number)),
      retiredLists: new Set(tasks.filter(item => item.record.deleted).map(item => assetsFile(item.folder.task))),
    }
  })

  // Phase 1 & 2A: scan local state under short lock; only re-scan if orphan/land Cloud checks run.
  let scan = await scanUnderLock(true)
  if (!scan.ok) return scan.result
  if (scan.value.kind === 'precheck') {
    const { orphanCandidates, landChecks } = scan.value
    const [confirmedOrphans, finishedLand] = await Promise.all([
      checkOrphanTasks(orphanCandidates, access.stopped),
      (async () => {
        const done = new Set<string>()
        for (let i = 0; i < landChecks.length; i += 8) {
          if (access.stopped?.()) break
          await Promise.all(landChecks.slice(i, i + 8).map(async item => {
            const current = await api.readTask(item.task)
            if (current.ok && (current.value.status === 'done' || current.value.status === 'cancelled')) done.add(item.file)
          }))
        }
        return done
      })(),
    ])
    if (confirmedOrphans.size || finishedLand.size) {
      const applied = await lockSend(ws, access, () => {
        const base = readBase(ws)
        if (base.project && base.project !== ws.project) return
        if (confirmedOrphans.size) cleanRecordsLocal(ws, base, { tasks: confirmedOrphans, taskChat, confirmedOrphans })
        for (const item of landChecks) {
          if (!finishedLand.has(item.file) || readText(item.file) !== item.marker) continue
          if (readText(path.join(ws.board, item.archived)) === base.files[root + item.archived]?.content) {
            fs.rmSync(item.file, { force: true })
          }
        }
      })
      if (!applied.ok) return applied.result
    }
    scan = await scanUnderLock(false)
    if (!scan.ok) return scan.result
  }
  if (scan.value.kind === 'conflict') return conflictFailure(ws)
  if (scan.value.kind === 'projectChanged') return fail('The board project binding changed. Try again.', false, 'board-busy')
  if (scan.value.kind !== 'scanned') return fail('Board scan did not complete.', false, 'board-busy')

  const {
    singleTask, singleFolder, fullBoardSync, selected, pendingArchives, tasks, archives, retryAssets,
    deferredCards, deferredLists, protectedCards, protectedLists, processed, assetJobs, retiredCards, retiredLists,
  } = scan.value
  const assetErrors: Record<string, SyncProblem> = {}
  const assetLists = new Map<string, { local: string | null; content: string; cardFilePath: string; cardText: string; beforeManifestSeq: number; task: string; number: number }>()
  const generatedAssets = new Set<string>()
  const clearedAssets = new Set<string>()
  for (const task of processed) if (!retryAssets.has(task)) clearedAssets.add(task)

  // Phase 2B: run asset downloads, uploads and Office preview renders outside the lock.
  for (const assetJob of assetJobs) {
    let originalRecord = assetJob.recordSnapshot
    let workRecord = structuredClone(originalRecord)
    let assets: api.Call<{ refs: Assets } | undefined>
    if (assetJob.pullPlan?.downloads.length) {
      const downloaded = await downloadPlannedAssets(assetJob.folder, assetJob.pullPlan, access.stopped)
      if (!downloaded.ok) {
        assets = downloaded
      } else {
        const synced = await lockSend(ws, access, () => {
          const base = readBase(ws)
          if (base.project && base.project !== ws.project) return null
          const currentRecord = readRecord(assetJob.folder)
          applyDownloadedAssets(assetJob.folder, currentRecord, assetJob.pullPlan!, downloaded.value, assetsOf(assetsListOf(assetJob.folder, base)))
          writeRecord(assetJob.folder, currentRecord)
          return structuredClone(currentRecord)
        })
        if (!synced.ok) return synced.result
        if (!synced.value) return fail('The board project binding changed. Try again.', false, 'board-busy')
        originalRecord = synced.value
        workRecord = structuredClone(originalRecord)
        assets = await pushAssetsOffLock(assetJob.folder, assetJob.cardFilePath, assetJob.cardText, workRecord, assetJob.before)
      }
    } else {
      assets = await pushAssetsOffLock(assetJob.folder, assetJob.cardFilePath, assetJob.cardText, workRecord, assetJob.before)
    }

    let restoreRead: { board: { files: api.BoardFile[]; head_seq: number }; confirmations: Map<string, ArchiveVersion> } | undefined
    let closedTaskCheck: Awaited<ReturnType<typeof api.readTask>> | undefined
    if (!assets.ok && finishedPreviewWrite(assets)) {
      if (retryRestore) {
        const read = await readSyncedBoard(ws, assetJob.baseHeadSeq)
        if (read.ok) {
          const confirmations = await readArchiveConfirmations(ws, readBase(ws), read.value.files)
          restoreRead = { board: read.value, confirmations }
        }
      }
      if (fullBoardSync) closedTaskCheck = await api.readTask(assetJob.folder.task)
    }

    const applied = await lockSend(ws, access, () => {
      const base = readBase(ws)
      if (base.project && base.project !== ws.project) return { projectChanged: true as const }
      const currentRecord = readRecord(assetJob.folder)
      const recordChanged = mergeAssetRecord(currentRecord, originalRecord, workRecord, assetJob.folder)
      if (recordChanged) writeRecord(assetJob.folder, currentRecord)
      if (assets.ok) {
        const cardNow = readText(assetJob.cardFilePath)
        const listNow = readText(path.join(ws.board, assetJob.listPath))
        const seqNow = base.files[root + assetJob.listPath]?.seq ?? base.deleted?.[root + assetJob.listPath] ?? 0
        if (cardNow !== assetJob.cardText || listNow !== assetJob.listText || seqNow !== assetJob.beforeManifestSeq) {
          retryAssets.add(assetJob.folder.task)
          clearedAssets.delete(assetJob.folder.task)
          deferredCards.add(assetJob.folder.number!)
          deferredLists.add(assetJob.listPath)
          state.concurrentLocalEdit = true
          return { next: 'continue' as const }
        }
        indexTask(assetJob.folder, currentRecord)
        if (assetJob.archive) archives.set(assetJob.folder.task, assetJob.card)
        const refs = assets.value?.refs
        if (refs && (listNow !== null || Object.keys(refs).length)) {
          const content = isDeepStrictEqual(assetsOf(listNow), refs) && listNow !== null ? listNow : assetsText(refs)
          assetLists.set(assetJob.listPath, {
            local: listNow, content, cardFilePath: assetJob.cardFilePath, cardText: assetJob.cardText,
            beforeManifestSeq: assetJob.beforeManifestSeq, task: assetJob.folder.task, number: assetJob.folder.number!,
          })
          for (const file of assetFiles(assetJob.folder, content, assetJob.cardFilePath)) generatedAssets.add(file)
        }
        selected?.add(assetJob.listPath)
        return { next: 'continue' as const }
      }
      if (restoreRead && matchingArchives(ws, base, restoreRead.board.files).some(move => move.number === assetJob.folder.number)) {
        const refreshed = reconcileBoard(ws, base, restoreRead.board, sharedMemory(ws.board), taskChat, undefined, restoreRead.confirmations)
        if (!refreshed.ok) return { next: 'conflict' as const }
        return { next: 'retry' as const, orphanCandidates: refreshed.value.orphanCandidates }
      }
      if (!boardSync && !assets.failure) return { next: 'return' as const, result: fail(assets.error, false, assets.code, assets.status) }
      if (job.id && ws.cloudTask && assets.failure) return { next: 'return' as const, result: { ok: false as const, conflict: false, error: assets.error, failure: assets.failure } }
      if (finishedPreviewWrite(assets)) {
        if (assetJob.card.startsWith('.archive/')) {
          currentRecord.assetsClosed = true
          writeRecord(assetJob.folder, currentRecord)
        }
        if (fullBoardSync && closedTaskCheck?.ok && (closedTaskCheck.value.status === 'done' || closedTaskCheck.value.status === 'cancelled')) {
          currentRecord.previewClosedAt = assetJob.restoredAt ?? null
          writeRecord(assetJob.folder, currentRecord)
        }
      } else {
        retryAssets.add(assetJob.folder.task)
        clearedAssets.delete(assetJob.folder.task)
        assetErrors[assetJob.folder.task] = { error: assets.error, failure: assets.failure, code: assets.code, ...(api.temporaryCloudFailure(assets) ? { offline: true } : {}) }
      }
      deferredCards.add(assetJob.folder.number!)
      deferredLists.add(assetJob.listPath)
      return { next: 'continue' as const }
    })
    if (!applied.ok) return applied.result
    if ('projectChanged' in applied.value && applied.value.projectChanged) return fail('The board project binding changed. Try again.', false, 'board-busy')
    if (applied.value.next === 'conflict') return conflictFailure(ws)
    if (applied.value.next === 'return') return applied.value.result
    if (applied.value.next === 'retry') {
      if (applied.value.orphanCandidates.length) await verifyOrphanRecords(ws, applied.value.orphanCandidates, { taskChat, stopped: access.stopped, allowPrepared: access.allowPrepared })
      return send(ws, job, { paths, taskChat, taskNumber }, access, state, false)
    }
  }

  // Phase 3A: assemble board changes under short lock.
  const built = await lockSend(ws, access, () => {
    if (pendingConflicts(ws.board).length) return { kind: 'conflict' as const }
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return { kind: 'projectChanged' as const }
    if (fullBoardSync) syncIndex(ws)!.ready = true
    const scoped = selected && [...new Set([...selected].flatMap(p => {
      if (!isBoardPath(p) && !fs.statSync(path.join(ws.board, p), { throwIfNoEntry: false })?.isDirectory()) return []
      const file = path.join(ws.board, p)
      return fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ? filesUnder(file, ws.board).filter(kept) : kept(p) ? [p] : []
    }))].filter(p => fs.statSync(path.join(ws.board, p), { throwIfNoEntry: false })?.isFile())
    for (const p of scoped ?? []) rememberDirectories(syncIndex(ws)!.directories, p)
    const ownCardPath = singleFolder && singleFolder.number !== null
      ? path.relative(ws.board, cardFile(singleFolder)).split(path.sep).join('/') : null
    const ownArchived = !!ownCardPath?.startsWith('.archive/')
    const ownGroup = singleTask && singleTask.number !== null ? (
      (ownCardPath ? groupOfCard(ownCardPath) : null)
      ?? Object.keys(base.files).flatMap(k => {
        if (!k.startsWith(root)) return []
        const rel = k.slice(root.length)
        return numberOfCard(rel) === singleTask.number ? [groupOfCard(rel)] : []
      }).find(g => g !== null) ?? null
    ) : null
    const outOfTaskScope = (p: string): boolean => {
      if (!singleTask) return false
      const assetTask = taskOfAssets(p)
      if (assetTask !== null) return assetTask !== singleTask.task
      const cardNum = numberOfCard(p), groupNum = groupOfCard(p)
      if (cardNum === null) return false
      if (singleTask.number === null) return true
      if (cardNum === singleTask.number || groupNum === singleTask.number) return false
      if (p.startsWith('.archive/') || singleTask.chat) return true
      if (!fs.statSync(path.join(ws.board, p), { throwIfNoEntry: false })?.isFile()) return true
      if (ownGroup !== null && cardNum === ownGroup) return false
      if (ownArchived) {
        const before = base.files[root + p]?.content
        const meta = before ? parseFrontmatter(before).meta : null
        if (meta && (meta.blocked_by.includes(singleTask.number) || meta.related.includes(singleTask.number))) return false
      }
      return true
    }

    // Drop any asset manifest whose card or manifest changed between Phase 2 and Phase 3.
    for (const [listPath, entry] of [...assetLists]) {
      const cardNow = readText(entry.cardFilePath)
      const listNow = readText(path.join(ws.board, listPath))
      const seqNow = base.files[root + listPath]?.seq ?? base.deleted?.[root + listPath] ?? 0
      if (cardNow !== entry.cardText || listNow !== entry.local || seqNow !== entry.beforeManifestSeq) {
        assetLists.delete(listPath)
        retryAssets.add(entry.task)
        clearedAssets.delete(entry.task)
        deferredCards.add(entry.number)
        deferredLists.add(listPath)
        state.concurrentLocalEdit = true
      }
    }

    const shared = sharedMemory(ws.board)
    const clearedDeferredNumbers = new Set<number>()
    const clearedDeferredLists = new Set<string>()
    for (const item of tasks) {
      if (processed.has(item.folder.task) && !deferredCards.has(item.folder.number!)) {
        clearedDeferredNumbers.add(item.folder.number!)
        clearedDeferredLists.add(assetsFile(item.folder.task))
      }
    }
    const clearedDeferred = (p: string) => clearedDeferredLists.has(p) || clearedDeferredNumbers.has(numberOfCard(p) ?? -1)
    const addedDeferred = new Set<string>()
    const baseDeferred = new Set((base.deferred ?? []).filter(p => !clearedDeferred(p)))
    const defer = (p: string) => {
      if (outOfTaskScope(p)) return true
      if (protectedCards.has(numberOfCard(p) ?? 0) || protectedCards.has(groupOfCard(p) ?? 0) || protectedLists.has(p)) return true
      if (retiredCards.has(numberOfCard(p) ?? 0) || retiredLists.has(p)) { baseDeferred.add(p); addedDeferred.add(p); return true }
      if (!fullBoardSync) return baseDeferred.has(p)
      if (!deferredLists.has(p) && !deferredCards.has(numberOfCard(p) ?? 0)) return baseDeferred.has(p)
      baseDeferred.add(p); addedDeferred.add(p)
      return true
    }
    const previews: SourceProblem[] = []
    const heldPreviews = new Set<string>()
    const oversize = new Set<number>()
    const local = new Set([...(scoped ?? localFiles(singleFolder ?? ws, base)), ...assetLists.keys()])
    const localOf = new Map<string, string>()
    const localBefore = new Map<string, string | null>()
    const changes: api.BoardWrite[] = []
    for (const p of local) {
      if (defer(p) || generatedAssets.has(p)) continue
      if (selected && tasks.some(item => assetFiles(item.folder, assetsListOf(item.folder, base)).has(p))) continue
      const list = assetLists.get(p)
      const original = list?.content ?? fs.readFileSync(path.join(ws.board, p), 'utf8')
      const remote = remoteOf(ws, shared, p)
      const held = base.files[remote]
      const content = p.startsWith('.archive/') && numberOfCard(p) !== null ? migrateHistoricalArchive(original, held?.content) : original
      if (content !== original && readText(path.join(ws.board, p)) === original) {
        const backup = path.join(ws.board, '.sync', 'legacy-previews', hashOf(Buffer.from(original)), p)
        write(backup, original)
        write(path.join(ws.board, p), content)
      }
      localOf.set(remote, p)
      localBefore.set(remote, list ? list.local : content)
      if (held?.content === content && (!list || list.local === content)) continue
      if (Buffer.byteLength(content) > BOARD_FILE_LIMIT) {
        const error = `${p}:1 — File exceeds ${BOARD_FILE_LIMIT / 1024} KB. Move large results to assets and link them from the card.`
        const number = numberOfCard(p)
        if (number === null || number === singleTask?.number) return { kind: 'return' as const, result: { ok: false as const, conflict: false, error, failure: validationFailure(error, 'card_too_large') } }
        previews.push({ file: p, line: 1, column: 1, code: 'card_too_large', path: '', message: error, hint: 'Shorten the card.' })
        oversize.add(number)
        heldPreviews.add(p)
        continue
      }
      changes.push({
        path: remote, content: numberOfCard(p) === null ? content : normalizeCardFrontmatter(content),
        base_seq: held?.seq ?? base.deleted?.[remote] ?? 0,
      })
    }
    const previous = selected ? new Set([...selected].flatMap(p => {
      if (base.files[remoteOf(ws, shared, p)]) return [p]
      if (!syncIndex(ws)?.directories.has(p) && !fs.statSync(path.join(ws.board, p), { throwIfNoEntry: false })?.isDirectory()) return []
      return [...viewOf(ws, base, shared).keys()].filter(file => file.startsWith(p + '/'))
    })) : viewOf(ws, base, shared).keys()
    for (const p of previous) {
      const remote = remoteOf(ws, shared, p)
      if (!defer(p) && kept(p) && !localOf.has(remote) && base.files[remote]) {
        localOf.set(remote, p)
        localBefore.set(remote, null)
        changes.push({ path: remote, content: null, base_seq: base.files[remote]!.seq })
      }
    }
    // A project's copy of a file declared the workspace's would bring a deleted one back (#2099).
    const memory = root + MEMORY
    const stale = new Set(Object.keys(base.files).filter((p) => p.startsWith(memory) && shared(p.slice(memory.length))))
    for (const p of stale) changes.push({ path: p, content: null, base_seq: base.files[p]!.seq })
    const evaluatedPreviews = new Set((base.pendingPreviews ?? []).filter(p => !(
      baseDeferred.has(p) || outOfTaskScope(p)
      || protectedCards.has(numberOfCard(p) ?? 0) || protectedCards.has(groupOfCard(p) ?? 0) || protectedLists.has(p)
      || (selected !== undefined && !selected.has(p))
    )))
    if (oversize.size) holdCardsLocal(ws, base, changes, localOf, heldPreviews, oversize)
    return {
      kind: 'ready' as const,
      changes,
      localOf,
      localBefore,
      stale,
      previews,
      heldPreviews,
      evaluatedPreviews,
      addedDeferred,
      clearedDeferred,
      baseHeadSeq: base.head_seq,
    }
  })
  if (!built.ok) return built.result
  if (built.value.kind === 'conflict') return conflictFailure(ws)
  if (built.value.kind === 'projectChanged') return fail('The board project binding changed. Try again.', false, 'board-busy')
  if (built.value.kind === 'return') return built.value.result

  const {
    changes, localOf, localBefore, stale, previews, heldPreviews, evaluatedPreviews,
    addedDeferred, clearedDeferred, baseHeadSeq,
  } = built.value

  const applyPendingMeta = (base: Base): boolean => {
    const nextDeferred = [...new Set([...(base.deferred ?? []).filter(p => !clearedDeferred(p)), ...addedDeferred])]
    const nextPendingAssets = [...new Set([...(base.pendingAssets ?? []).filter(t => !clearedAssets.has(t)), ...retryAssets])]
    const nextPendingPreviews = [...new Set([...heldPreviews, ...(base.pendingPreviews ?? []).filter(p => !evaluatedPreviews.has(p))])]
    let dirty = false
    if (!isDeepStrictEqual(nextDeferred, base.deferred ?? [])) { base.deferred = nextDeferred; dirty = true }
    if (!isDeepStrictEqual(nextPendingAssets, base.pendingAssets ?? [])) { base.pendingAssets = nextPendingAssets; dirty = true }
    if (!isDeepStrictEqual(nextPendingPreviews, base.pendingPreviews ?? [])) { base.pendingPreviews = nextPendingPreviews; dirty = true }
    return dirty
  }

  const finishSuccess = async (changed: boolean): Promise<Pushed> => {
    if (!changed) {
      const saved = await lockSend(ws, access, () => {
        const base = readBase(ws)
        if (base.project && base.project !== ws.project) return
        if (applyPendingMeta(base)) writeBase(ws, base)
      })
      if (!saved.ok) return saved.result
    }
    let operations: Record<string, SyncProblem> = {}
    if (fullBoardSync) {
      const archived = await reconcileArchives(ws, archives, processed, assetErrors, job.machineId, access)
      if (!archived.ok) return archived.result
      const removed = await reconcileRemovals(ws, selected, access)
      if (!removed.ok) return removed.result
      operations = { ...archived.value, ...removed.value }
      await lockSend(ws, access, () => {
        const index = syncIndex(ws)
        if (index) index.archivesReady = true
      })
    }
    const reported = !singleTask ? previews : previews.filter(p => numberOfCard(p.file) === singleTask.number)
    const allTasks = { ...assetErrors, ...operations }
    const firstError = Object.values(allTasks)[0]
    if (reported.length) {
      const error = describeTaskPreviewProblems(reported)
      return { ok: false, conflict: false, error, failure: validationFailure(error), previews: reported, tasks: assetErrors }
    }
    if (firstError && (boardSync || firstError.failure)) return { ok: false, conflict: false, ...firstError, tasks: allTasks }
    return { ok: true, changed }
  }

  if (!changes.length) return finishSuccess(false)

  // Phase 3B: commit loop outside lock with short-lock state updates.
  type CommitCall = Awaited<ReturnType<typeof api.commitBoard>>
  const commit = async (): Promise<CommitCall | { aborted: Pushed } | null> => {
    while (changes.length) {
      const sent = await api.commitBoard(ws.project, job.id, job.machineId, changes)
      if (!sent.ok && sent.code === 'conflict' && sent.error === 'The current Land job must synchronize this archive.') {
        const candidates = [...new Set(changes.flatMap(c => {
          const p = localOf.get(c.path)
          const n = p?.startsWith('.archive/') ? numberOfCard(p) : null
          return n !== null && !(singleTask && !singleTask.chat && job.id && n === singleTask.number
            && readLandArchiveOwner(landArchiveMarker(ws.board, singleTask.task))?.job === job.id) ? [n] : []
        }))]
        const doneNumbers = new Set<number>()
        if (candidates.length > 1) {
          const lookup = await lockSend(ws, access, () => candidates.map(n => ({ n, task: taskOfCardNumber(ws, n) })))
          if (!lookup.ok) return { aborted: lookup.result }
          for (const { n, task } of lookup.value) {
            if (!task) continue
            const current = await api.readTask(task)
            if (current.ok && current.value.status === 'done') doneNumbers.add(n)
          }
        }
        const isolated = await lockSend(ws, access, () => {
          const base = readBase(ws)
          if (base.project && base.project !== ws.project) return { projectChanged: true as const }
          const shared = sharedMemory(ws.board)
          const isolatedNumbers = new Set<number>()
          const isolatedTasks = new Set<string>()
          for (const n of candidates) {
            if (doneNumbers.has(n)) continue
            const task = taskOfCardNumber(ws, n)
            writeLandArchiveOwner(landArchiveMarker(ws.board, task ?? `unowned-${n}`), { job: null, number: n })
            isolatedNumbers.add(n)
            protectedCards.add(n)
            if (task) {
              isolatedTasks.add(task)
              protectedLists.add(assetsFile(task))
              archives.delete(task)
              pendingArchives.delete(task)
              retryAssets.delete(task)
            }
          }
          if (!isolatedNumbers.size) return { projectChanged: false as const, count: 0 }
          const repaired = new Set<string>()
          repairLandBlockers(ws, base, isolatedNumbers, repaired)
          for (let i = changes.length - 1; i >= 0; i--) {
            const file = localOf.get(changes[i]!.path)
            if (!file) continue
            const assetTask = taskOfAssets(file)
            const cardNum = numberOfCard(file), groupNum = groupOfCard(file)
            if ((assetTask && isolatedTasks.has(assetTask))
                || (cardNum !== null && isolatedNumbers.has(cardNum))
                || (groupNum !== null && isolatedNumbers.has(groupNum))) {
              changes.splice(i, 1)
            }
          }
          for (const file of repaired) {
            if (heldPreviews.has(file) || protectedCards.has(numberOfCard(file) ?? 0) || protectedCards.has(groupOfCard(file) ?? 0) || protectedLists.has(file)
                || retiredCards.has(numberOfCard(file) ?? 0) || retiredLists.has(file)
                || (base.deferred?.includes(file) && !clearedDeferred(file))) continue
            const content = readText(path.join(ws.board, file))
            if (content === null || Buffer.byteLength(content) > BOARD_FILE_LIMIT) continue
            const remote = remoteOf(ws, shared, file)
            const held = base.files[remote]
            localOf.set(remote, file)
            localBefore.set(remote, content)
            const entry = { path: remote, content: normalizeCardFrontmatter(content), base_seq: held?.seq ?? base.deleted?.[remote] ?? 0 }
            const existing = changes.findIndex(c => c.path === remote)
            if (held?.content === content) {
              if (existing >= 0) changes.splice(existing, 1)
            } else if (existing >= 0) changes[existing] = entry
            else changes.push(entry)
          }
          return { projectChanged: false as const, count: isolatedNumbers.size }
        })
        if (!isolated.ok) return { aborted: isolated.result }
        if (isolated.value.projectChanged) return { aborted: fail('The board project binding changed. Try again.', false, 'board-busy') }
        if (isolated.value.count) continue
      }
      if (sent.ok || !sent.previewProblems?.length) return sent
      logRunner('board', 'failed', { stage: 'push', task: ws.number, job: job.id, code: sent.code ?? 'bad_request', status: sent.status })
      const problems = sent.previewProblems
      const submitted = new Set(changes.filter(f => f.content !== null).map(f => localOf.get(f.path)))
      if (problems.some(p => typeof p?.file !== 'string' || numberOfCard(p.file) === null || !submitted.has(p.file))) return sent
      const numbers = new Set(problems.map(p => numberOfCard(p.file)))
      for (const problem of problems) previews.push(problem)
      const held = await lockSend(ws, access, () => {
        const base = readBase(ws)
        if (base.project && base.project !== ws.project) return
        // Keep both sides of a move and the attachment pins with the refused card.
        holdCardsLocal(ws, base, changes, localOf, heldPreviews, numbers)
      })
      if (!held.ok) return { aborted: held.result }
      const own = previews.filter(p => numberOfCard(p.file) === singleTask?.number)
      if (job.id && own.length) return { ...sent, error: describeTaskPreviewProblems(own) }
    }
    return null
  }

  let sent = await commit()
  if (sent && 'aborted' in sent) return sent.aborted
  if (sent === null) return finishSuccess(false)
  if (!sent.ok && sent.files) {
    const deletedCards = new Set(sent.files.filter(f => f.content === null && f.path.startsWith(root))
      .map(f => numberOfCard(f.path.slice(root.length))).filter(number => number !== null))
    if (retryRestore && deletedCards.size) {
      const read = await readSyncedBoard(ws, baseHeadSeq)
      if (read.ok) {
        const confirmations = await readArchiveConfirmations(ws, readBase(ws), read.value.files)
        const restored = await lockSend(ws, access, () => {
          const base = readBase(ws)
          if (base.project && base.project !== ws.project) return { action: 'none' as const }
          if (!(matchingArchives(ws, base, read.value.files).some(card => deletedCards.has(card.number))
              || boardSync && restoredCards(ws, base, read.value.files).some(card => deletedCards.has(card.number)))) {
            return { action: 'none' as const }
          }
          const refreshed = reconcileBoard(ws, base, read.value, sharedMemory(ws.board), taskChat, undefined, confirmations)
          if (!refreshed.ok) return { action: 'conflict' as const }
          return { action: 'retry' as const, orphanCandidates: refreshed.value.orphanCandidates }
        })
        if (!restored.ok) return restored.result
        if (restored.value.action === 'conflict') return conflictFailure(ws, sent.status)
        if (restored.value.action === 'retry') {
          if (restored.value.orphanCandidates.length) await verifyOrphanRecords(ws, restored.value.orphanCandidates, { taskChat, stopped: access.stopped, allowPrepared: access.allowPrepared })
          return send(ws, job, { paths, taskChat, taskNumber }, access, state, false)
        }
      }
    }
    // Obsolete project copies cannot take ownership from shared memory.
    for (const f of sent.files) if (stale.has(f.path)) {
      const at = changes.findIndex(c => c.path === f.path)
      if (at >= 0) changes.splice(at, 1)
    }
    if (!changes.length) return finishSuccess(false)
    const sentFiles = sent.files
    const sentStatus = sent.status
    const merged = await lockSend(ws, access, () => {
      if (pendingConflicts(ws.board).length) return { kind: 'conflict' as const }
      const base = readBase(ws)
      if (base.project && base.project !== ws.project) return { kind: 'fail' as const, result: fail('The board project binding changed. Try again.', false, 'board-busy') }
      if (changes.some(c => (base.files[c.path]?.seq ?? base.deleted?.[c.path] ?? 0) > c.base_seq)) {
        return { kind: 'fail' as const, result: fail('Local board state changed during synchronization. Try again.', false, 'local_changed') }
      }
      const remote = new Map(sentFiles.map(f => [f.path, f]))
      const facts: ConflictFile[] = changes.map(c => {
        const theirs = remote.get(c.path) ?? { content: base.files[c.path]?.content ?? null, seq: c.base_seq }
        const before = base.files[c.path]?.content ?? null
        const resolved = mergeFile(before, c.content, theirs.content)
        const p = localOf.get(c.path) ?? c.path.slice(root.length)
        const lifecycle = remote.has(c.path) && theirs.content === null && c.content !== null && numberOfCard(p) !== null
        const local = localBefore.get(c.path)
        return { path: p, remotePath: c.path, base: { content: before, seq: c.base_seq }, local: { content: local === undefined ? c.content : local },
          remote: { content: theirs.content, seq: theirs.seq }, automatic: { content: resolved.content }, conflicted: !!resolved.conflict || lifecycle,
          reason: lifecycle ? 'lifecycle' : resolved.conflict ? before === null ? 'same-name-created' : c.content === null || theirs.content === null ? 'edit-delete' : 'both-modified' : null }
      })
      if (facts.some(f => f.conflicted)) {
        captureConflict(ws.board, ws.project, facts)
        return { kind: 'conflict' as const }
      }
      if (facts.some(f => readText(path.join(ws.board, f.path)) !== f.local.content)) {
        return { kind: 'fail' as const, result: fail('Local files changed during synchronization. Try again.', false, 'local_changed') }
      }
      for (const [i, f] of facts.entries()) {
        const content = f.automatic!.content
        changes[i] = { path: f.remotePath,
          content: content !== null && numberOfCard(f.path) !== null ? normalizeCardFrontmatter(content) : content,
          base_seq: f.remote.seq }
      }
      return { kind: 'commit' as const, facts }
    })
    if (!merged.ok) return merged.result
    if (merged.value.kind === 'conflict') return conflictFailure(ws, sentStatus)
    if (merged.value.kind === 'fail') return merged.value.result
    const facts = merged.value.facts
    sent = await commit()
    if (sent && 'aborted' in sent) return sent.aborted
    if (sent === null) return finishSuccess(false)
    if (!sent.ok && sent.files) {
      const conflictFiles = sent.files
      const secondStatus = sent.status
      const saved = await lockSend(ws, access, () => {
        const remaining = facts.filter(f => !heldPreviews.has(f.path))
        for (const f of remaining) {
          const newer = conflictFiles.find(v => v.path === f.remotePath)
          if (newer) { f.remote = { content: newer.content, seq: newer.seq }; f.conflicted = true; f.reason = 'both-modified' }
        }
        captureConflict(ws.board, ws.project, remaining)
      })
      if (!saved.ok) return saved.result
      return conflictFailure(ws, secondStatus)
    }
  }
  if (!sent.ok && sent.previewProblems?.length) return { ok: false, conflict: false, error: sent.error, code: sent.code, status: sent.status, failure: validationFailure(sent.error), previews: sent.previewProblems }
  if (!sent.ok) return fail(sent.error, sent.code === 'version_conflict', sent.code, sent.status)

  const committed = sent.value
  const versions = new Map(Array.isArray(committed?.files) ? committed.files.filter(f => f && Number.isSafeInteger(f.seq) && f.seq >= 0)
    .map(f => [f.path, f.seq]) : [])
  if (!Number.isSafeInteger(committed?.head_seq) || changes.some(c => !versions.has(c.path) || versions.get(c.path) === 0 && c.content !== null)) {
    const problem = invalidResponse('a board write receipt for every file')
    return fail(problem.message, false, problem.code)
  }

  // Phase 3C: verify versions and write back committed changes under short lock.
  const written = await lockSend(ws, access, () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return false
    // The base keeps its `head_seq`: what others wrote meanwhile is read at the next pull.
    for (const c of changes) {
      const seq = versions.get(c.path)!
      const existingSeq = base.files[c.path]?.seq ?? base.deleted?.[c.path] ?? 0
      if (existingSeq > seq) continue
      base.deleted ??= {}
      if (c.content === null) { delete base.files[c.path]; base.deleted[c.path] = seq }
      else { base.files[c.path] = { seq, content: c.content }; delete base.deleted[c.path] }
      const p = localOf.get(c.path)
      if (p) {
        if (readText(path.join(ws.board, p)) === localBefore.get(c.path)) {
          if (c.content === null) fs.rmSync(path.join(ws.board, p), { force: true })
          else write(path.join(ws.board, p), c.content)
        } else {
          state.concurrentLocalEdit = true
        }
      }
    }
    applyPendingMeta(base)
    writeBase(ws, base)
    return true
  })
  if (!written.ok) return written.result
  if (!written.value) return fail('The board project binding changed. Try again.', false, 'board-busy')
  return finishSuccess(true)
}

function holdCardsLocal(ws: TaskFolder, base: Base, changes: api.BoardWrite[], localOf: Map<string, string>, heldPreviews: Set<string>, numbers: Set<number | null>): void {
  const index = syncIndex(ws)
  if (index) {
    for (const task of index.tasks.values()) if (numbers.has(task.number)) heldPreviews.add(assetsFile(task.task))
  }
  for (let i = changes.length - 1; i >= 0; i--) {
    const file = localOf.get(changes[i]!.path)
    if (!file) continue
    const task = taskOfAssets(file)
    const number = task ? index?.tasks.get(task)?.number ?? readRecord({ ...ws, task }).number : numberOfCard(file)
    if (number == null || !numbers.has(number)) continue
    heldPreviews.add(file)
    changes.splice(i, 1)
  }
  const pendingPreviews = [...new Set([...(base.pendingPreviews ?? []), ...heldPreviews])]
  if (!isDeepStrictEqual(pendingPreviews, base.pendingPreviews ?? [])) {
    base.pendingPreviews = pendingPreviews
    writeBase(ws, base)
  }
}

async function reconcileRemovals(ws: TaskFolder, selected: Set<string> | undefined, access: SendAccess): Promise<LockResult<Record<string, SyncProblem>>> {
  type PendingRemoval = { status: 'pending'; reason: string; discard: boolean; code?: string; message?: string }
  const snapshot = await lockSend(ws, access, () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return { items: [] as { task: string; held: PendingRemoval; linked: boolean }[], tasks: [] as string[] }
    const paths = selected ?? filesUnder(path.join(ws.board, '.sync'), ws.board)
    const tasks = [...new Set([...(base.pendingRemovals ?? []), ...Array.from(paths, taskOfRemoval).filter((task): task is string => !!task)])]
    const items: { task: string; held: PendingRemoval; linked: boolean }[] = []
    for (const task of tasks) {
      const held = readRemoval(ws.board, task)
      if (held?.status !== 'pending') continue
      const record = readRecord({ ...ws, task })
      items.push({ task, held: { ...held, status: 'pending' }, linked: record.task === task && !record.deleted })
    }
    return { items, tasks }
  })
  if (!snapshot.ok) return snapshot

  const errors: Record<string, SyncProblem> = {}
  const retryTasks = new Set<string>()
  const doneTasks = new Set<string>()
  for (const { task, held, linked } of snapshot.value.items) {
    const sent = linked ? await api.cancelTask(task, held.reason, held.discard)
      : { ok: false as const, code: 'not_found', error: 'This task is no longer linked to the board.' }
    const current = !sent.ok && sent.code === 'conflict' ? await api.readTask(task) : null
    const confirmed = sent.ok && sent.value?.id === task && sent.value.status === 'cancelled'
      || current?.ok && current.value?.status === 'cancelled' && (current.value.cancel_reason ?? '') === held.reason
    const problem = confirmed ? null
      : sent.ok ? { error: invalidResponse('confirmation that the task was removed').message, code: 'invalid_response' } : sent
    const retry = !!problem && (api.temporaryCloudFailure(problem) || !!current && !current.ok && api.temporaryCloudFailure(current))

    const applied = await lockSend(ws, access, () => {
      const base = readBase(ws)
      if (base.project && base.project !== ws.project) return
      const latest = readRemoval(ws.board, task)
      if (!latest) {
        doneTasks.add(task)
        return
      }
      if (!isDeepStrictEqual(latest, held)) {
        if (latest.status === 'confirmed') { doneTasks.add(task); return }
        if (latest.status === 'pending' && confirmed && latest.reason === held.reason && latest.discard === held.discard) {
          writeRemoval(ws.board, task, { status: 'confirmed', reason: latest.reason, discard: latest.discard })
          doneTasks.add(task)
          return
        }
        if (latest.status === 'pending') retryTasks.add(task)
        else doneTasks.add(task)
        return
      }
      if (confirmed) {
        writeRemoval(ws.board, task, { status: 'confirmed', reason: held.reason, discard: held.discard })
        doneTasks.add(task)
        return
      }
      if (retry) retryTasks.add(task)
      else doneTasks.add(task)
      writeRemoval(ws.board, task, { reason: held.reason, discard: held.discard,
        status: retry ? 'pending' : 'rejected', code: problem!.code ?? 'unreachable', message: problem!.error })
      if (held.code !== problem!.code || held.message !== problem!.error || !retry) {
        errors[task] = { error: `Remove ${task}: ${problem!.error}`, code: problem!.code ?? 'unreachable', offline: retry, blocking: false }
      }
    })
    if (!applied.ok) return applied
  }

  const saved = await lockSend(ws, access, () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return
    const checked = new Set(snapshot.value.tasks)
    const nextPending = [
      ...(base.pendingRemovals ?? []).filter(task => !checked.has(task) && !doneTasks.has(task)),
      ...retryTasks,
    ]
    const deduped = [...new Set(nextPending)]
    if (!isDeepStrictEqual(base.pendingRemovals ?? [], deduped)) {
      base.pendingRemovals = deduped
      writeBase(ws, base)
    }
  })
  if (!saved.ok) return saved
  return { ok: true, value: errors }
}

async function reconcileArchives(ws: TaskFolder, archives: Map<string, string>, processed: ReadonlySet<string>, assetErrors: Record<string, SyncProblem>,
  machine: string, access: SendAccess): Promise<LockResult<Record<string, SyncProblem>>> {
  const root = rootOf(ws)
  const planned = await lockSend(ws, access, () => {
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) return [] as ArchiveCompletion[]
    const pending = new Map(Object.entries(base.pendingArchives ?? {}))
    for (const task of processed) {
      if (!archives.has(task) && !assetErrors[task]) pending.delete(task)
    }
    const receipts = base.archiveReceipts ?? {}
    for (const [task, p] of archives) {
      const receipt = receipts[task]
      const list = assetsFile(task)
      const assetsSeq = base.files[root + list]?.seq ?? base.deleted?.[root + list] ?? 0
      if (receipt && receipt.status !== 'pending' && receipt.path === p && receipt.seq === base.files[root + p]?.seq &&
          receipt.assets_seq === assetsSeq && !pending.has(task)) continue
      pending.set(task, p)
    }
    const cards: ArchiveCompletion[] = []
    const held = new Set(base.pendingPreviews)
    const pendingAssets = new Set(base.pendingAssets)
    for (const [task, p] of pending) {
      const list = assetsFile(task)
      if (held.has(p) || held.has(list) || pendingAssets.has(task)) continue
      const archive = base.files[root + p]
      const local = readText(path.join(ws.board, p))
      if (local === null || !archiveMeta(local)) {
        pending.delete(task)
        continue
      }
      const manifest = base.files[root + list]
      if (!archive || archive.content !== local || readText(path.join(ws.board, list)) !== (manifest?.content ?? null)) continue
      cards.push({ task, path: p, seq: archive.seq, assets_seq: manifest?.seq ?? base.deleted?.[root + list] ?? 0 })
    }
    const next = Object.fromEntries(pending)
    if (!isDeepStrictEqual(next, base.pendingArchives ?? {})) {
      base.pendingArchives = next
      base.archiveReceipts = receipts
      delete base.reconciledArchives
      writeBase(ws, base)
    }
    return cards
  })
  if (!planned.ok) return planned

  const cards = planned.value
  const errors: Record<string, SyncProblem> = {}
  for (let i = 0; i < cards.length; i += ARCHIVE_COMPLETION_BATCH) {
    const batch = cards.slice(i, i + ARCHIVE_COMPLETION_BATCH)
    const result = await api.completeArchives(ws.project, machine, batch)
    const applied = await lockSend(ws, access, () => {
      const base = readBase(ws)
      if (base.project && base.project !== ws.project) return { stop: true, confirmed: false }
      const pending = new Map(Object.entries(base.pendingArchives ?? {}))
      const receipts = base.archiveReceipts ??= {}
      const stillCurrent = (card: ArchiveCompletion) => {
        const archive = base.files[root + card.path]
        const list = assetsFile(card.task)
        const assetsSeq = base.files[root + list]?.seq ?? base.deleted?.[root + list] ?? 0
        return !!archive && archive.seq === card.seq && assetsSeq === card.assets_seq
      }
      if (!result.ok) {
        const retry = api.temporaryCloudFailure(result)
        const code = result.code ?? 'unreachable'
        for (const card of cards.slice(i)) {
          if (!stillCurrent(card) || confirmedArchiveVersion(base, card.task, card)) {
            if (confirmedArchiveVersion(base, card.task, card)) pending.delete(card.task)
            continue
          }
          receipts[card.task] = { ...card, status: retry ? 'pending' : 'rejected', code, message: result.error }
          if (!retry) pending.delete(card.task)
          errors[card.task] = { error: `Archive ${card.task}: ${result.error}`, code, offline: retry, blocking: false }
        }
        logSync('board.archive_completion', { project: ws.project, code, pending: pending.size })
        base.pendingArchives = Object.fromEntries(pending)
        delete base.reconciledArchives
        writeBase(ws, base)
        return { stop: true, confirmed: false }
      }
      const received = new Map<string, ArchiveCompletionReceipt>()
      const repeated = new Set<string>()
      for (const receipt of Array.isArray(result.value?.receipts) ? result.value.receipts : []) {
        if (!isRecord(receipt) || !hasText(receipt.task)) continue
        if (received.has(receipt.task)) repeated.add(receipt.task)
        if (receipt.status === 'confirmed' || (['pending', 'rejected'].includes(receipt.status)
            && 'code' in receipt && hasText(receipt.code) && hasText(receipt.message))) received.set(receipt.task, receipt)
      }
      let anyConfirmed = false
      for (const card of batch) {
        const { task, ...version } = card
        if (!stillCurrent(card)) continue
        if (confirmedArchiveVersion(base, task, version)) {
          pending.delete(task)
          continue
        }
        const found = received.get(task)
        const receipt = !found || repeated.has(task)
          ? { task, status: 'pending' as const, code: 'invalid_response', message: invalidResponse('an archive receipt for this task').message }
          : found
        receipts[task] = { ...version, ...receipt }
        if (receipt.status !== 'pending') pending.delete(task)
        if (receipt.status === 'confirmed') anyConfirmed = true
        if (receipt.status === 'rejected' || receipt.status === 'pending' && receipt.code === 'invalid_response') {
          errors[task] = { error: `Archive ${task}: ${receipt.message}`, code: receipt.code, offline: receipt.status === 'pending', blocking: false }
        }
      }
      base.pendingArchives = Object.fromEntries(pending)
      delete base.reconciledArchives
      writeBase(ws, base)
      return { stop: false, confirmed: anyConfirmed }
    })
    if (!applied.ok) return applied
    if (applied.value.confirmed) queueDeliveryCleanup(ws.cwd)
    if (applied.value.stop) break
  }
  return { ok: true, value: errors }
}

export function taskStudio(ws: TaskFolder) {
  if (!ws.cloudTask) return null
  const pin = ws.studioSnapshot ?? readPin(ws.cloudTask), held = pin && readVersion(pin.studio, pin.version)
  if (!held) throw new Error(pin ? missingStudioVersion(pin) : 'The task Studio version is not downloaded.')
  const read = parseStudioFile(studioName(held.id), studioSource(held.files), 'STUDIO.md')
  if ('problem' in read) throw new Error(read.problem)
  return { held, def: read.def }
}

export function taskContextBlocks(ws: TaskFolder, action: string, canonicalCommands = true) {
  const studio = taskStudio(ws)
  if (!studio) return []
  const blocks = studioContextBlocks(studio.held, action, studio.def, ws.board, ws.project,
    canonicalCommands ? 'akb studio file' : 'akb raw file')
  if (action !== 'chat') return blocks
  const previews = studio.def.previews.map(({ id, title }) => {
    const titles = [title?.en, title?.zh].map(text => text?.replace(/\s+/g, ' ').trim()).filter(Boolean)
    return '- ' + id + (titles.length ? ' · ' + titles.join(' / ') : '')
  })
  const catalog = previews.length
    ? ['Studio Previews:', ...previews, 'Add any listed Preview to the review plan with `akb task review <id> --add-previews <ids>`.'].join('\n')
    : 'Studio Previews: none.'
  return blocks.flatMap((block): ContextBlock[] => block[0] === 'skills'
    ? [['studio-previews', catalog], ['skills', block[1] || 'Studio skills: none.']]
    : [block])
}

export function taskStudioContext(ws: TaskFolder, { docs = true, canonicalCommands = true, config = true } = {}): string {
  const studio = taskStudio(ws)
  if (!studio) return ''
  const { held, def } = studio
  const studioFile = canonicalCommands ? 'akb studio file' : 'akb raw file'
  return ['<studio>', def.rules,
    ...def.previews.map(({ id, instructions }) => `<Preview id="${id}">\n${instructions}\n</Preview>`),
    `Follow \`akb guide board\` for task context. Do not write memory in task runs. Read linked Studio files with \`${studioFile} ${def.id} <path>\`.`,
    held.files['shared/RULES.md'] ?? '', '</studio>',
    config && studioConfigContext(held.id, ws.project, 'implement', file => readText(path.join(ws.board, file)) ?? undefined),
    ...memoryDirectories(ws.board).map(dir => `Memory directory: ${dir}`),
    docs && taskStudioComponents(canonicalCommands),
  ].filter(Boolean).join('\n\n')
}

export function taskStudioComponents(canonicalCommands: boolean): string {
  const components = componentDocsText(allComponents())
  return 'Preview Components\n\n' + (canonicalCommands ? components : components.replace('akb studio preview', 'akb raw studio preview'))
}
