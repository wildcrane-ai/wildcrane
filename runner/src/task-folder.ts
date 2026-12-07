import { guidePath } from '../../cli/src/lib/guide'
import type { TaskAssetManifest, TaskAssetWrite } from '../../preview-components/src/internal/task-assets'
import { localPathOfAsset, preparePathAssets, readPathAssetManifest } from '../../cli/src/lib/cloud/prepare-path-assets'
import { fetchPathAssets, placePathAssets, type PathCopies } from './path-assets'
import { assetPath as validAssetPath } from '../../preview-components/src/internal/asset-store'
import { planAsset } from './asset-plugins'
import { registerLocalAsset } from './local-assets'
import { ARCHIVE_COMPLETION_BATCH, type ArchiveCompletion, type ArchiveCompletionReceipt } from '../../cli/src/lib/shared/delivery-evidence'
import { hasText, isRecord, invalidResponse } from '../../cli/src/lib/cloud/response'
import { readRemoval, taskOfRemoval, writeRemoval } from '../../cli/src/lib/cloud/task-operation'
import { stampLeavingIn } from '../../cli/src/lib/leaving'
import { normalizeCardFrontmatter, parseFrontmatter } from '../../cli/src/lib/frontmatter'
import { landArchiveMarker, landArchiveOwners, readLandArchiveOwner, restoreLandBlockers, writeLandArchiveOwner } from '../../cli/src/lib/shared/land-archives'
// 按 seq 同步；仅自动合并无冲突修改，内容冲突留给当前任务 Agent。

import { isAssetRef, isLegacyAssetRef } from '../../preview-components/src/internal/task-assets'
import { bodyReferences, type Kind } from '../../preview-components/src/internal/references'
import { fileManifest, splitFileReference } from '../../preview-components/src/internal/file-references'
import { mapReferences } from '../../preview-components/src/internal/manifest'

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { captureConflict, conflictList, pendingConflicts, withSyncLock, type ConflictFile } from '../../cli/src/lib/shared/board-conflicts'

import { diff3Merge } from 'node-diff3'

import { isLegacyPlanningPath, mergePlanningMemory, PLANNING_PATH, planningFileAt, savePlanningMemory } from '../../cli/src/lib/planning-memory'
import { BOARD_COMMIT_FILE_LIMIT, BOARD_FILE_LIMIT, LEGACY_MODULE_MAP, assetsFile, cardFront, groupOfCard, isBoardPath, isSettingsPath, numberOfCard, taskOfAssets } from '../../cli/src/lib/shared/board-files.ts'
import { describeTaskPreviewProblems } from '../../cli/src/lib/shared/task-preview-validation'
import type { SourceProblem } from '../../cli/src/lib/shared/preview-blocks'
import { migrateHistoricalArchive } from '../../cli/src/lib/shared/studio-migration'
import { makeFailure, type ExecutionFailure } from '../../cli/src/lib/agent/retry'
import { ensureProjectState, projectStateDir, realPathOf } from '../../cli/src/lib/machine/project'
import { resolveBoardAsset } from '../../cli/src/lib/machine/asset-path'
import { loadPublishedStudio, missingStudioVersion, readPin, readVersion, savePin, type StudioPin } from '../../cli/src/lib/agent/cloud-studios'
import { safeStudioPath } from '../../cli/src/lib/shared/studio-files'
import * as api from './api'
import type { Job } from './api'
import { assetsOf, assetsText, bundleDigest, type AssetRecord, type Assets } from '../../cli/src/lib/cloud/task-assets-upload'
import { kept as cacheKept, markUsed, markUnsent, unsent } from './cache'
import { coordinateBoard } from './board-sync'
import { allowedProjects } from './folders'
import { runnerHome } from './home'
import { syncStopped } from './sync-retry'
import { keepOutOfGit } from './kanban-skill'
import { sharedMemory, type Shared } from './memory-files'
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
  studioSnapshot?: StudioPin
  bindStudio?: (snapshot: StudioPin) => void
  materialIssues?: Record<string, string>
}

/** What this computer keeps of one task beside the board: its assets and its studio's tools. */
interface Record_ extends AssetRecord {
  pathCopies?: PathCopies
  pathInterest?: string[]
  pathAssetPush?: { revision: number; digest: string }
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
  tools?: { skills: { [path: string]: string } }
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
export function openTaskFolder(job: Pick<Job, 'task' | 'project' | 'number'>, projectDir: string | null): TaskFolder {
  const task = job.task ?? ''
  if (!TASK_ID.test(task)) throw new Error('This job names no task.')
  if (!job.project) throw new Error('This job names no project.')
  if (!projectDir) throw new Error(NO_FOLDER)
  const board = openBoard(projectDir)
  return { task, cloudTask: task, board, cwd: projectDir, project: job.project, number: job.number ?? null }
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
  }
}

/** A discussion's folder (#2110): the project's board, as an agent job's. */
export function openDiscussionFolder(job: Pick<Job, 'project'>, projectDir: string): TaskFolder {
  if (!job.project) throw new Error('This job names no project.')
  const board = openBoard(projectDir)
  return { task: 'discussion', cloudTask: null, board, cwd: projectDir, project: job.project, number: null }
}

/** The board itself, for no task: what a change made outside a job goes back as (#59). */
const boardFolder = (ws: Pick<TaskFolder, 'board' | 'cwd' | 'project'>): TaskFolder =>
  ({ task: 'board', cloudTask: null, board: ws.board, cwd: ws.cwd, project: ws.project, number: null })

/** The board a project folder here keeps for Cloud, once read from it; null when never read. */
export function keptBoard(cwd: string): TaskFolder | null {
  const board = path.join(cwd, '.akb', 'kanban')
  const base = readBase({ cwd })
  const project = base.project ?? /^projects\/([^/]+)\//.exec(Object.keys(base.files).find((p) => p.startsWith('projects/')) ?? '')?.[1]
  return base.head_seq === null || !project ? null : boardFolder({ board, cwd, project })
}

const projectTurns = new Map<string, Promise<unknown>>()
const taskTurns = new Map<string, Promise<unknown>>()
const activeSyncs = new Set<Promise<unknown>>()

function inTurn<T>(turns: Map<string, Promise<unknown>>, key: string, work: () => Promise<T>): Promise<T> {
  const next = (turns.get(key) ?? Promise.resolve()).then(work)
  const held = next.catch(() => {})
  turns.set(key, held)
  void held.then(() => { if (turns.get(key) === held) turns.delete(key) })
  return next
}

const inProject = <T>(ws: TaskFolder, work: () => Promise<T>) => inTurn(projectTurns, realPathOf(ws.cwd), work)
const taskKeyPrefix = (ws: TaskFolder) => `${realPathOf(ws.cwd)}\0`
const inTask = <T>(ws: TaskFolder, task: string, work: () => Promise<T>) => inTurn(taskTurns, taskKeyPrefix(ws) + task, work)
const inFolderTask = <T>(ws: TaskFolder, work: () => Promise<T>) => inTask(ws, ws.cloudTask ?? ws.task, work)
const boardPhase = <T>(ws: TaskFolder, work: () => Promise<T>) => inProject(ws, () => withSyncLock(ws.board, work))

export async function drainBoardSync(): Promise<void> {
  await Promise.allSettled(activeSyncs)
}

type PullMode = 'chat' | 'implement' | 'land'
type Stopped = () => boolean
type WriteJob = { id: string | null; machineId: string }
type BoardAction = ['pull', string, PullMode?] | ['refresh', string?] | ['push', WriteJob] | ['pushBoard', string, string[]?]
  | ['materials', Assets] | ['protectArchive', string] | ['confirmArchive', string]

function syncBoard<T>(ws: TaskFolder, action: BoardAction, cancelled: T, stopped: Stopped | undefined, work: (stopped: Stopped) => Promise<T>): Promise<T> {
  const ended = stopped ?? (() => false)
  const request = () => {
    const { bindStudio: _, ...folder } = ws
    return { folder, action }
  }
  return coordinateBoard<{ result: T; materialIssues?: TaskFolder['materialIssues'] }>(request, ended, { result: cancelled },
    async () => {
      const pending = Promise.resolve().then(() => ended() ? cancelled : work(ended))
      activeSyncs.add(pending)
      try { return { result: await pending } } finally { activeSyncs.delete(pending) }
    }, snapshot => {
      ws.studioSnapshot = snapshot
      ws.bindStudio?.(snapshot)
    }).then(({ result, materialIssues }) => {
    if (materialIssues) ws.materialIssues = materialIssues
    return result
  })
}

export async function runBoardRequest(request: unknown, stopped: Stopped, bindStudio: (snapshot: StudioPin) => void) {
  const { folder, action } = request as { folder: TaskFolder; action: BoardAction }
  const cwd = realPathOf(folder.cwd)
  const work = realPathOf(path.join(runnerHome(), 'work'))
  if (!allowedProjects().some(dir => cwd === dir || cwd.startsWith(dir + path.sep)) && path.dirname(cwd) !== work) {
    throw new Error('This Runner is not allowed to synchronize that folder.')
  }
  if (!TASK_ID.test(folder.task) || !TASK_ID.test(folder.project) || folder.cloudTask !== null && !TASK_ID.test(folder.cloudTask)
      || folder.number !== null && !Number.isSafeInteger(folder.number)) throw new Error('Invalid board task or project.')
  const ws = { ...folder, cwd, board: path.join(cwd, '.akb', 'kanban'), bindStudio }
  const result = await (() => {
    switch (action[0]) {
      case 'pull': return pull(ws, action[1], stopped, action[2])
      case 'refresh': return pullChanges(ws, stopped, action[1])
      case 'push': return push(ws, action[1], stopped)
      case 'pushBoard': return pushBoard(ws, action[1], action[2], stopped)
      case 'materials': return pullMaterials(ws, action[1], stopped)
      case 'protectArchive': return protectLandArchive(ws, action[1], stopped)
      case 'confirmArchive': return confirmLandArchive(ws, action[1], stopped)
      default: throw new Error('Unknown board synchronization operation.')
    }
  })()
  return { result, materialIssues: ws.materialIssues }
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
} = {}): Promise<Set<string>> {
  if (!candidates.length || options.stopped?.()) return new Set()
  const confirmed = await checkOrphanTasks(candidates, options.stopped)
  if (!confirmed.size || options.stopped?.()) return new Set()
  return boardPhase(ws, async () => {
    if (options.stopped?.()) return new Set()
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
  const manifest = readPathAssetManifest(list)
  const at = (name: string) => { try { return manifest ? localPathOfAsset(ws, name) : assetPath(ws, name, card) } catch { return null } }
  return new Set(Object.keys(manifest?.entries ?? assetsOf(list)).map(at).filter((f): f is string => !!f)
    .map((f) => path.relative(ws.board, f).split(path.sep).join('/')))
}

const assetsListOf = (ws: TaskFolder, base: Base) => base.files[rootOf(ws) + assetsFile(ws.task)]?.content

const localFiles = (ws: TaskFolder, base: Base) => {
  const assets = new Set([...assetFiles(ws, assetsListOf(ws, base)), ...assetFiles(ws, readText(path.join(ws.board, assetsFile(ws.task))))])
  return filesUnder(ws.board, ws.board, path.join(ws.board, 'deliveries')).filter((p) => kept(p) && !assets.has(p))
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
  if (files !== null) {
    removePlacedSkills(ws, record.tools?.skills ?? {})
    delete record.tools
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
export function pull(ws: TaskFolder, machineId: string, stopped?: Stopped, mode?: PullMode): Promise<api.Call<void>> {
  return syncBoard<api.Call<void>>(ws, ['pull', machineId, mode], syncStopped, stopped, stopped => catchBoardBusy(async () => {
    if (mode === 'implement') ws.materialIssues = {}
    const taskChat = mode === 'chat' ? ws.task : undefined
    if (mode === 'land') return inFolderTask(ws, () => prepareTask(ws, stopped, undefined, ws.task, machineId))
    for (let pass = 0; pass < 3; pass++) {
      const started = performance.now()
      const chatNumber = mode === 'chat' ? (ws.number ?? readRecord(ws).number ?? null) : undefined
      const sent = await sendBoard(boardFolder(ws), machineId, {
        taskChat, ...(mode === 'chat' ? { taskNumber: chatNumber } : {}),
      }, stopped)
      if (!sent.ok && sent.code === 'stopped') return syncStopped
      logSync('board.push.done', { ms: Math.round(performance.now() - started), ok: sent.ok })
      let validation: ExecutionFailure | undefined
      if (!sent.ok) {
        const previews = sent.previews?.filter(p => numberOfCard(p.file) === ws.number)
        const refused = sent.tasks?.[ws.cloudTask ?? ''] ?? (sent.tasks || sent.previews ? undefined : { ...sent, blocking: true })
        if (previews?.length) validation = validationFailure(describeTaskPreviewProblems(previews))
        else if (refused?.failure?.source === 'validation') validation = refused.failure
        else if (refused && refused.blocking !== false) {
          if (sent.conflict) {
            const prepared = await inFolderTask(ws, () => prepareConflictTask(ws, stopped))
            if (!prepared.ok) return prepared
            if (prepared.value === 'resolved') continue
          }
          return { ok: false, error: `This computer's board changes could not be sent: ${refused.error}`, ...(refused.offline ? {} : { code: sent.conflict ? 'board_content_conflict' : refused.code ?? 'version_conflict' }) }
        }
      }
      const readAt = performance.now()
      try {
        const read = await inFolderTask(ws, () => prepareTask(ws, stopped, taskChat, undefined, machineId))
        if (!read.ok && read.code === 'board_content_conflict') {
          const prepared = await inFolderTask(ws, () => prepareConflictTask(ws, stopped))
          if (!prepared.ok) return prepared
          if (prepared.value === 'resolved') continue
        }
        return read.ok && validation ? { ok: false, code: 'bad_request', error: validation.summary, failure: validation } : read
      } finally { logSync('board.pull.done', { ms: Math.round(performance.now() - readAt) }) }
    }
    return { ok: false, code: 'board_content_conflict', error: 'Resolve the saved board content conflicts before refreshing.' }
  }))
}

async function prepareConflictTask(ws: TaskFolder, stopped?: () => boolean): Promise<api.Call<'prepared' | 'resolved'>> {
  if (!ws.cloudTask) return { ok: true, value: 'prepared' }
  const refused = (error: string): Extract<api.Call<never>, { ok: false }> => ({ ok: false, code: 'conflict', error })
  const checked = await boardPhase<api.Call<'prepared' | 'resolved'>>(ws, async () => {
    if (stopped?.()) return syncStopped
    const conflicts = pendingConflicts(ws.board)
    if (!conflicts.length) return { ok: true, value: 'resolved' }
    if (conflicts.some(r => r.project !== ws.project)) return refused('The saved conflicts do not belong to this project.')
    return { ok: true, value: 'prepared' }
  })
  if (!checked.ok || checked.value === 'resolved') return checked

  const task = await api.readTask(ws.cloudTask)
  if (!task.ok) return task
  if (stopped?.()) return syncStopped
  if (task.value.project !== ws.project) return refused('This task no longer belongs to this project.')
  if (typeof task.value.request !== 'string') return refused('The actual task request could not be read.')
  const read = await readSyncedBoard(ws, null)
  if (!read.ok) return read
  if (stopped?.()) return syncStopped
  const studio = await fetchStudioFiles(ws)
  if (!studio.ok) return studio
  if (stopped?.()) return syncStopped

  const placed = await boardPhase<api.Call<'prepared' | 'resolved'>>(ws, async () => {
    if (stopped?.()) return syncStopped
    const conflicts = pendingConflicts(ws.board)
    if (!conflicts.length) return { ok: true, value: 'resolved' }
    if (conflicts.some(r => r.project !== ws.project)) return refused('The saved conflicts do not belong to this project.')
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
    return { ok: true, value: 'prepared' }
  })
  if (!placed.ok || placed.value === 'resolved') return placed
  const prepared = await prepareTaskAssets(ws, stopped, {}, (_, record) => applyStudioFiles(ws, record, studio.value))
  return prepared.ok ? placed : prepared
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
    if (taskOfAssets(p) || privateArchive(p) || pending.has(p) || !kept(p) || remoteOf(ws, shared, p) !== f.path) return false
    return !!mergeFile(base.files[f.path]?.content ?? null, readText(path.join(ws.board, p)), f.content).conflict
  })
  if (!conflicting) return false
  const changed = new Map(files.map(f => [f.path, f]))
  const candidates = new Set([...localFiles(ws, base), ...viewOf(ws, base, shared).keys()])
  const facts: ConflictFile[] = []
  for (const p of candidates) {
    if (taskOfAssets(p) || privateArchive(p) || pending.has(p)) continue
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
export const pullChanges = (ws: TaskFolder, stopped?: Stopped, machineId?: string): Promise<api.Call<void>> =>
  syncBoard<api.Call<void>>(ws, ['refresh', machineId], syncStopped, stopped, stopped => catchBoardBusy(async () => {
    const refreshed = await refreshBoard(ws, stopped, undefined, undefined, true)
    if (refreshed.ok && machineId) await retireBoardPlanning(ws, machineId, stopped)
    return refreshed.ok ? { ok: true, value: undefined } : refreshed
  }))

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
  // Apply the combined file before its source tombstones.
  const plan = files.find(f => f.path === root + PLANNING_PATH && f.content !== null)
  const ordered = plan ? [plan, ...files.filter(f => f !== plan)] : files
  for (const f of ordered) {
    const p = f.path.startsWith(root) ? f.path.slice(root.length) : f.path
    paths.push(p)
    if (index) rememberDirectories(index.directories, p)
    if (!snapshot && kept(p) && remoteOf(ws, shared, p) === f.path) {
      const file = path.join(ws.board, p)
      const here = readText(file)
      if (taskOfAssets(p) && !privateArchive(p)) {
        const next = here === (base.files[f.path]?.content ?? null) ? f.content
          : mergeAssetManifest(base.files[f.path]?.content ?? null, here, f.content)
        if (next !== here) {
          if (next === null) fs.rmSync(file, { force: true })
          else write(file, next)
        }
      } else if (here !== f.content) {
        const retiredArchive = f.content === null && !base.files[f.path] && p.startsWith('.archive/') &&
          numberOfCard(p) !== null && !heldArchives.has(p)
        if (retiredArchive && here !== null) {
          write(path.join(ws.board, '.sync', 'retired-archives', String(f.seq), hashOf(here), p), here)
        } else if (!restored.has(p) && !moved.has(p) && here !== (base.files[f.path]?.content ?? null)) {
          if (f === plan) return localChanged
          skipped = true
          continue
        }
        if (f.content === null) fs.rmSync(file, { force: true })
        else if (f === plan) {
          if (!savePlanningMemory(ws.board, f.content, here)) return localChanged
        } else write(file, f.content)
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
    if (!resetBoardSnapshot(ws, base, snapshot, shared, privateArchive)) return localChanged
  }
  confirmPulledArchives(ws, base, archives, confirmations)
  if (!skipped) base.head_seq = board.head_seq
  base.project = ws.project
  writeBase(ws, base)
  writeIndex(ws.board)
  const tasks = index?.ready ? affectedTasks(ws, paths) : undefined
  if (ws.cloudTask === ws.task) tasks?.add(ws.task)
  return { ok: true, value: cleanRecordsLocal(ws, base, { removed, tasks, taskChat }) }
}

function resetBoardSnapshot(ws: TaskFolder, base: Base, before: Base['files'], shared: Shared, privateArchive: (p: string) => boolean): boolean {
  const root = rootOf(ws)
  const deferred = new Set(base.deferred)
  const view = viewOf(ws, base, shared)
  for (const p of new Set([PLANNING_PATH, ...localFiles(ws, base), ...view.keys()])) {
    if (!kept(p) || privateArchive(p)) continue
    const file = path.join(ws.board, p)
    const here = readText(file)
    const content = view.get(p) ?? null
    const previous = before[root + p]
    if (here === content || (here !== (previous?.content ?? null) &&
        (deferred.has(p) || previous && content === null && p.startsWith('.archive/')))) continue
    if (content !== null) {
      if (p === PLANNING_PATH) {
        if (!savePlanningMemory(ws.board, content, here)) return false
      } else write(file, content)
    } else if (previous || !isSettingsPath(p) && !p.startsWith('memory/agents/planner/')) fs.rmSync(file, { force: true })
  }
  return true
}

const bindingChanged = { ok: false, code: 'board-busy', error: 'The board project binding changed. Try again.' } as const
const localChanged = { ok: false, code: 'local_changed', error: 'Local files changed during synchronization. Try again.' } as const

async function refreshBoard(ws: TaskFolder, stopped?: Stopped, taskChat?: string, landTask?: string, changesOnly = false) {
  const refreshed = await inProject(ws, async () => {
    if (stopped?.()) return syncStopped
    const before = readBase(ws)
    if (changesOnly && (before.head_seq === null || before.project && before.project !== ws.project)) return { ok: true as const, value: null }
    if (before.project && before.project !== ws.project) return bindingChanged
    let workspace = before.workspace
    if (workspace === undefined) {
      const project = await api.readProject(ws.project)
      if (!project.ok) return project
      if (stopped?.()) return syncStopped
      workspace = project.value.workspace ?? null
    }
    const read = await readSyncedBoard(ws, before.head_seq)
    if (!read.ok) return read
    if (stopped?.()) return syncStopped
    if (before.head_seq !== null && before.head_seq > read.value.head_seq) return { ok: true as const, value: null }
    const confirmations = await readArchiveConfirmations(ws, before, read.value.files)
    return withSyncLock(ws.board, async () => {
      if (stopped?.()) return syncStopped
      const base = readBase(ws)
      if (base.project && base.project !== ws.project || base.head_seq !== before.head_seq) return bindingChanged
      if (base.workspace === undefined) base.workspace = workspace
      return reconcileBoard(ws, base, read.value, sharedMemory(ws.board), taskChat, landTask, confirmations)
    })
  })
  if (!refreshed.ok) return refreshed
  if (!refreshed.value) return { ok: true as const, value: false }
  const retired = await verifyOrphanRecords(ws, refreshed.value.orphanCandidates, { taskChat, stopped })
  return stopped?.() ? syncStopped : { ok: true as const, value: retired.has(ws.task) || refreshed.value.retired.has(ws.task) }
}

async function prepareTask(ws: TaskFolder, stopped?: Stopped, taskChat?: string, landTask?: string, machineId?: string): Promise<api.Call<void>> {
  const refreshed = await refreshBoard(ws, stopped, taskChat, landTask)
  if (!refreshed.ok) return refreshed
  if (refreshed.value) return { ok: true, value: undefined }
  if (machineId) await retireBoardPlanning(ws, machineId, stopped)
  const studio = await fetchStudioFiles(ws)
  if (!studio.ok) return studio
  return prepareTaskAssets(ws, stopped, {}, (base, record) => {
    const shared = sharedMemory(ws.board)
    applyStudioFiles(ws, record, studio.value)
    const studioShared = sharedMemory(ws.board)
    const previousView = viewOf(ws, base, shared)
    for (const [p, content] of viewOf(ws, base, studioShared)) {
      if (!kept(p) || !p.startsWith(MEMORY) || remoteOf(ws, studioShared, p) === remoteOf(ws, shared, p)) continue
      const file = path.join(ws.board, p)
      if (readText(file) === (previousView.get(p) ?? null) && previousView.get(p) !== content) write(file, content)
    }
  })
}

async function prepareTaskAssets(ws: TaskFolder, stopped: Stopped | undefined, materials: Assets,
  applyStudio?: (base: Base, record: Record_) => void): Promise<api.Call<void>> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const folder = { ...ws, materialIssues: ws.materialIssues && { ...ws.materialIssues } }
    const snapshot = await boardPhase(ws, async () => {
      if (stopped?.()) return syncStopped
      const base = readBase(ws)
      if (base.project && base.project !== ws.project) return bindingChanged
      const files = taskAssetFiles(ws, base)
      const record = readRecord(ws)
      const text = files.listText ?? assetsListOf(ws, base)
      const manifest = readPathAssetManifest(text)
      const assets = { ...(manifest ? {} : assetsOf(text)), ...materials }
      return { ok: true as const, files, record, manifest, identity: boardIdentity(ws), plan: planPullAssets(folder, record, assets) }
    })
    if (!snapshot.ok) return snapshot
    const { files, record, identity, plan, manifest } = snapshot
    const current = ws.cloudTask ? await api.readTaskAssetManifest(ws.cloudTask) : null
    const desired = current?.ok ? current.value : manifest
    const raw = desired ? await fetchPathAssets(folder, desired, record.pathCopies ?? {}, stopped) : null
    if (raw && !raw.ok) return raw
    if (current && !current.ok && !manifest && current.status !== 404) return current
    const downloaded = desired && desired.revision > 0
      ? { ok: true as const, value: { items: [], skipped: {} } }
      : await downloadPlannedAssets(folder, plan, stopped)
    if (!downloaded.ok) return downloaded
    const applied = await boardPhase(ws, async () => {
      if (stopped?.()) return syncStopped
      const base = readBase(ws)
      if (base.project && base.project !== ws.project || boardIdentity(ws) !== identity) return bindingChanged
      if (!taskAssetFilesMatch(ws, base, files) || !isDeepStrictEqual(readRecord(ws), record)) return localChanged
      applyStudio?.(base, record)
      if (!desired || desired.revision === 0) applyDownloadedAssets(folder, record, plan, downloaded.value, plan.assets)
      if (raw?.ok) placePathAssets(folder, raw.value, record.pathCopies ??= {})
      writeRecord(ws, record)
      indexTask(ws, record)
      ws.materialIssues = folder.materialIssues
      return { ok: true as const, value: undefined }
    })
    if (applied.ok || applied.code !== localChanged.code) return applied
  }
  return localChanged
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
  ref: Extract<Assets[string], { artifact: string }>
  held: Record_['assets'][string] | undefined
  target: string
  expectedLocalHash: string | null
  version: number | undefined
  kind: Kind | undefined
  needArtifact: boolean
  current: boolean
}

interface AssetPullPlan {
  assets: Assets
  cardPath: string
  kept: Record_['assets']
  downloads: PlannedAssetDownload[]
}

interface DownloadedAsset {
  name: string
  ref: Extract<Assets[string], { artifact: string }>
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

function planPullAssets(ws: TaskFolder, record: Record_, assets: Assets): AssetPullPlan {
  const cardPath = cardFile(ws)
  const kept: Record_['assets'] = {}
  const downloads: PlannedAssetDownload[] = []
  for (const [name, ref] of Object.entries(assets)) {
    const held = record.assets[name]
    if (!ref.artifact) {
      if (ws.materialIssues) ws.materialIssues[name] = ref.error ?? 'The attachment is unavailable.'
      continue
    }
    if (isAssetRef(name) && name.endsWith('/')) {
      if (held?.artifact === ref.artifact && held.version === ref.version) kept[name] = held
      continue
    }
    let target: string | null
    try { target = assetPath(ws, name, cardPath) } catch (error) {
      if (ws.materialIssues && error instanceof Error) ws.materialIssues[name] = error.message
      if (held) kept[name] = held
      continue
    }
    if (!target) continue
    const kind = held?.artifact === ref.artifact ? held.kind : undefined
    const version = ref.version
    let localHash: string | null
    try { localHash = hashFile(target) } catch (error) {
      if (ws.materialIssues && error instanceof Error) ws.materialIssues[name] = error.message
      if (held) kept[name] = held
      continue
    }
    if (ws.materialIssues && localHash !== null) {
      if (held) kept[name] = held
      continue
    }
    if (ws.materialIssues?.[name]) { if (held) kept[name] = held; continue }
    const unpublished = held?.artifact === ref.artifact && held.version > (version ?? 0)
    if (localHash !== null && (unpublished || !held || localHash !== (held.localHash ?? held.hash))) {
      if (held) kept[name] = held
      continue
    }
    const current = held?.artifact === ref.artifact && held.version === version && localHash === (held.localHash ?? held.hash)
    const needArtifact = version === undefined || !kind || (!current && kind !== 'html')
    if (!needArtifact && held?.artifact === ref.artifact && held.version === version && current) {
      kept[name] = { ...held, kind }
      continue
    }
    downloads.push({ name, ref, held, target, expectedLocalHash: localHash, version, kind, needArtifact, current })
  }
  return { assets, cardPath, kept, downloads }
}

async function downloadPlannedAssets(ws: TaskFolder, plan: AssetPullPlan, stopped?: () => boolean): Promise<api.Call<AssetDownloadResult>> {
  const items: DownloadedAsset[] = []
  const skipped: Record_['assets'] = {}
  for (const item of plan.downloads) {
    if (stopped?.()) return { ok: false, code: 'stopped', error: 'Task preparation stopped.' }
    const { name, ref, held, target, expectedLocalHash } = item
    let { kind, version } = item
    const issue = (error: string) => {
      if (ws.materialIssues) ws.materialIssues[name] = error
      if (held) skipped[name] = held
    }
    if (item.needArtifact) {
      const latest = await api.readArtifact(ref.artifact)
      if (!latest.ok) { issue(latest.error); continue }
      version ??= latest.value.latest_version ?? undefined
      kind = latest.value.type
    }
    if (!kind || !version) { issue(ref.error ?? 'The attachment is unavailable.'); continue }
    if (held?.artifact === ref.artifact && held.version === version && item.current) {
      items.push({ name, ref, held, target, expectedLocalHash, kind, version, metadataOnly: true })
      continue
    }
    let found = await api.readVersion(ref.artifact, version)
    if (!found.ok && (found.code === 'not_found' || found.status === 404)) {
      const latest = await api.readArtifact(ref.artifact)
      if (latest.ok && latest.value.latest_version && latest.value.latest_version !== version) {
        version = latest.value.latest_version
        kind = latest.value.type
        found = await api.readVersion(ref.artifact, version)
      }
    }
    if (!found.ok) { issue(found.error); continue }
    const bytes = await versionBytes(found.value)
    if (!bytes.ok) { issue(bytes.error); continue }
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
        try { child = assetPath(ws, depName, plan.cardPath) } catch { /* 留作原引用。 */ }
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
    if (item.held && item.held.artifact === item.ref.artifact && item.held.version === item.version && !item.held.localHash && item.isJson) {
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
    try { write(item.target, local) } catch (error) {
      if (ws.materialIssues && error instanceof Error) ws.materialIssues[item.name] = error.message
      if (currentHeld ?? item.held) out[item.name] = (currentHeld ?? item.held)!
      continue
    }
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

export const pullMaterials = (ws: TaskFolder, assets: Assets, stopped: Stopped): Promise<api.Call<void>> =>
  syncBoard<api.Call<void>>(ws, ['materials', assets], syncStopped, stopped, stopped => catchBoardBusy(() => inFolderTask(ws, () => {
    ws.materialIssues ??= {}
    return prepareTaskAssets(ws, stopped, assets)
  })))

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

async function versionBytes(held: { content: unknown; file: { url: string } | null; asset?: import('../../preview-components/src/internal/asset-store').AssetInfo }, textField?: 'html'): Promise<api.Call<Uint8Array>> {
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

function finishedPreviewWrite(problem: { code?: string; error: string }): boolean {
  return problem.code === 'conflict' && /(?:^|: )This task has finished\.$/.test(problem.error)
}

async function pushPathAssets(ws: TaskFolder, file: string, body: string, manifest: TaskAssetManifest & { transferScope?: string }) {
  const started = performance.now()
  const result = await preparePathAssets(ws, file, body, manifest, api.pathAssetTransfers, manifest.transferScope ?? workspaceOf(ws) ?? ws.project, {
    plan: planAsset,
    local: registerLocalAsset,
    optionalAssetMissing: reason => logSync('assets.optionalAssetMissing', { task: ws.task, reason }),
  })
  logSync('assets.end', { project: ws.project, task: ws.task, ms: Math.round(performance.now() - started) })
  return result
}

function mergeAssetManifest(base: string | null, mine: string | null, theirs: string | null): string | null {
  if (readPathAssetManifest(theirs) || readPathAssetManifest(mine)) return mine === base ? theirs : mine
  const before = assetsOf(base), local = assetsOf(mine), remote = assetsOf(theirs)
  const merged: Assets = Object.create(null)
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const own = local[key], other = remote[key]
    const next = isDeepStrictEqual(own, before[key]) ||
      (own?.artifact && own.artifact === other?.artifact && own.version < other.version) ? other : own
    if (next) merged[key] = next
  }
  return !Object.keys(merged).length && (mine === null || theirs === null) ? null : assetsText(merged)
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
  error: `Board content conflicts require explicit resolution: ${conflictList(ws.board).map(r => `${r.id} (${r.paths.join(', ')})`).join('; ')}. Read ${guidePath('resolve-conflict')} on the Runner.` })

const pushStopped = { ...syncStopped, conflict: false } as const

export const push = (ws: TaskFolder, job: WriteJob, stopped?: Stopped): Promise<Pushed> =>
  syncBoard<Pushed>(ws, ['push', job], pushStopped, stopped, stopped => catchBoardBusyPush(() => sendMarked(ws, job, {}, stopped)))

/** What changed on the board, for no job (#59). */
export const pushBoard = (ws: TaskFolder, machineId: string, paths?: string[], stopped?: Stopped): Promise<Pushed> =>
  syncBoard<Pushed>(ws, ['pushBoard', machineId, paths], pushStopped, stopped, stopped =>
    catchBoardBusyPush(async () => {
      const sent = await sendBoard(ws, machineId, { paths }, stopped)
      if (!sent.ok) return sent
      const migrated = await retireBoardPlanning(ws, machineId, stopped)
      return { ok: true, changed: sent.changed || migrated }
    }))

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

export function protectLandArchive(ws: TaskFolder, job: string, stopped: Stopped): Promise<api.Call<void>> {
  return syncBoard<api.Call<void>>(ws, ['protectArchive', job], syncStopped, stopped, stopped => catchBoardBusy(() => inFolderTask(ws, () => boardPhase(ws, async () => {
    if (stopped()) return syncStopped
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
  }))))
}

export const confirmLandArchive = (ws: TaskFolder, job: string, stopped?: Stopped) =>
  syncBoard(ws, ['confirmArchive', job], undefined, stopped, stopped => inFolderTask(ws, () => boardPhase(ws, async () => {
    if (stopped()) return
    const file = landArchiveMarker(ws.board, ws.task)
    if (readLandArchiveOwner(file)?.job === job) fs.rmSync(file, { force: true })
    if (ws.number) fs.rmSync(landArchiveMarker(ws.board, `unowned-${ws.number}`), { force: true })
  })).catch(error => { if (!isBoardBusy(error)) throw error }))

type BoardWriteScope = { paths?: string[]; taskChat?: string; taskNumber?: number | null }

/** Never before the board was first read: everything here would go up as new. */
async function sendBoard(ws: TaskFolder, machineId: string, scope: BoardWriteScope, stopped: Stopped): Promise<Pushed> {
  if (!await inProject(ws, async () => readBase(ws).head_seq !== null)) return { ok: true, changed: false }
  return sendMarked(ws, { id: null, machineId }, scope, stopped)
}

function sendMarked(ws: TaskFolder, job: WriteJob, scope: BoardWriteScope, stopped: Stopped): Promise<Pushed> {
  const task = ws.cloudTask ?? scope.taskChat
  const work = () => sendWithRetries(ws, job, scope, stopped)
  return task ? inTask(ws, task, work) : work()
}

async function sendWithRetries(ws: TaskFolder, job: WriteJob, scope: BoardWriteScope, stopped: Stopped): Promise<Pushed> {
  const fields = { stage: 'push', task: ws.number, job: job.id }
  const hadUnsent = (!!job.id || !!ws.cloudTask || !!scope.taskChat) && unsent(ws.cwd)
  let changed = false
  const state = { concurrentLocalEdit: false }
  try {
    let pushed: Pushed = pushStopped
    for (let attempt = 0; attempt < 3 && !stopped(); attempt++) {
      state.concurrentLocalEdit = false
      try { pushed = await send(ws, job, scope, stopped, state) }
      catch (error) {
        if (!(error instanceof PushInterrupted)) throw error
        pushed = { ...error.problem, ok: false, conflict: false, ...(error.problem.code === 'board-busy' ? { offline: true } : {}) }
      }
      if (pushed.ok) changed ||= pushed.changed
      if (pushed.ok ? !state.concurrentLocalEdit : pushed.code !== 'local_changed') break
    }
    if (pushed.ok && state.concurrentLocalEdit) pushed = stopped() ? pushStopped : { ...localChanged, conflict: false }
    if (!pushed.ok) logRunner('board', 'failed', { ...fields, code: pushed.code ?? (pushed.offline ? 'unreachable' : 'unknown_error'), status: pushed.status })
    await inProject(ws, async () => {
      const base = readBase(ws)
      const scoped = !!job.id || !!ws.cloudTask || !!scope.taskChat
      markUnsent(ws.cwd, hadUnsent || scoped && unsent(ws.cwd) || !pushed.ok || !!base.pendingAssets?.length || !!base.pendingPreviews?.length
        || !!Object.keys(base.pendingArchives ?? {}).length || !!base.pendingRemovals?.length || pendingLandArchives(ws, base).length > 0)
    })
    return pushed.ok ? { ok: true, changed } : pushed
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
  for (const key of new Set([...Object.keys(record.pathCopies ?? {}), ...(record.pathInterest ?? [])])) {
    try {
      const file = localPathOfAsset(ws, key)
      if (file) paths.add(file)
    } catch { /* Invalid references are reported during transfer. */ }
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

class PushInterrupted extends Error {
  constructor(readonly problem: { code: string; error: string }) { super(problem.error) }
}

/** Protect disk updates against explicit CLI operations. Network I/O stays outside this lock. */
function pushPhase<T>(ws: TaskFolder, work: (base: Base) => T, stopped?: Stopped): Promise<T> {
  return withSyncLock(ws.board, async () => {
    if (stopped?.()) throw new PushInterrupted(syncStopped)
    const base = readBase(ws)
    if (base.project && base.project !== ws.project) throw new PushInterrupted(bindingChanged)
    return work(base)
  })
}

function taskAssetFiles(ws: TaskFolder, base: Base, cardFilePath = cardFile(ws)) {
  const listPath = assetsFile(ws.task)
  const remote = rootOf(ws) + listPath
  return {
    cardFilePath, cardText: readText(cardFilePath), listPath, listText: readText(path.join(ws.board, listPath)),
    beforeManifestSeq: base.files[remote]?.seq ?? base.deleted?.[remote] ?? 0,
  }
}

function taskAssetFilesMatch(ws: TaskFolder, base: Base, snapshot: ReturnType<typeof taskAssetFiles>): boolean {
  const current = taskAssetFiles(ws, base, snapshot.cardFilePath)
  return current.cardText === snapshot.cardText && current.listText === snapshot.listText && current.beforeManifestSeq === snapshot.beforeManifestSeq
    && (current.cardText !== null || cardFile(ws) === snapshot.cardFilePath)
}

/** Use an independent versioned commit so a migration conflict does not hold up card writes. */
async function retireBoardPlanning(ws: TaskFolder, machineId: string, stopped?: Stopped): Promise<boolean> {
  if (stopped?.()) return false
  const root = rootOf(ws)
  const phase = <T>(work: (base: Base) => T) => boardPhase(ws, async () => work(readBase(ws)))
  const snapshot = await phase(base => {
    if (base.head_seq === null || base.project !== ws.project || pendingConflicts(ws.board).length) return
    const sources = new Map<string, string>()
    const shared = sharedMemory(ws.board)
    for (const [remote, row] of Object.entries(base.files)) {
      if (!remote.startsWith(root)) continue
      const file = remote.slice(root.length)
      if (isLegacyPlanningPath(file) && !shared(file.slice(MEMORY.length)) && planningFileAt(ws.board, file) === row.content) sources.set(file, row.content)
    }
    const map = planningFileAt(ws.board, LEGACY_MODULE_MAP)
    const mapRow = base.files[root + LEGACY_MODULE_MAP]
    if (!sources.size && !mapRow && map === null) return
    const local = planningFileAt(ws.board, PLANNING_PATH)
    const plan = base.files[root + PLANNING_PATH]
    const { content, merged } = mergePlanningMemory(local, sources)
    const writes: api.BoardWrite[] = []
    if (merged.length && content !== null && !shared(PLANNING_PATH.slice(MEMORY.length))) {
      if (Buffer.byteLength(content) > BOARD_FILE_LIMIT || merged.length + 2 > BOARD_COMMIT_FILE_LIMIT) {
        logRunner('board', 'failed', { stage: 'planning-memory', code: 'board_limit' })
      } else {
        writes.push({ path: root + PLANNING_PATH, content, base_seq: plan?.seq ?? base.deleted?.[root + PLANNING_PATH] ?? 0 })
        for (const file of merged) writes.push({ path: root + file, content: null, base_seq: base.files[root + file]!.seq })
      }
    }
    if (mapRow || map !== null) writes.push({
      path: root + LEGACY_MODULE_MAP, content: null, base_seq: mapRow?.seq ?? base.deleted?.[root + LEGACY_MODULE_MAP] ?? 0,
    })
    return { identity: boardIdentity(ws), local, sources, map, writes }
  })
  if (!snapshot?.writes.length || stopped?.()) return false
  const receipt = await api.commitBoard(ws.project, null, machineId, snapshot.writes)
  if (!receipt.ok) {
    logRunner('board', 'failed', { stage: 'planning-memory', code: receipt.code ?? 'unreachable' })
    return false
  }
  const files = receipt.value?.files
  if (!Array.isArray(files)) return false
  const versions = new Map(files.map(file => [file.path, file.seq]))
  if (snapshot.writes.some(write => {
    const seq = versions.get(write.path)
    return seq === undefined || !Number.isSafeInteger(seq) || seq < write.base_seq || write.content !== null && seq === 0
  })) return false
  return phase(base => {
    if (base.project !== ws.project || snapshot.identity !== boardIdentity(ws)) return false
    // If another local sync won, its newer versions and local files take precedence.
    if (snapshot.writes.some(write => (base.files[write.path]?.seq ?? base.deleted?.[write.path] ?? 0) > write.base_seq)) return false
    const saved = snapshot.writes.find(write => write.path === root + PLANNING_PATH)
    if (saved && saved.content !== null) {
      const here = planningFileAt(ws.board, PLANNING_PATH)
      if (here !== saved.content && (here !== snapshot.local || !savePlanningMemory(ws.board, saved.content, here))) return false
    }
    base.deleted ??= {}
    for (const write of snapshot.writes) {
      const seq = versions.get(write.path)!
      if (write.content === null) {
        const file = write.path.slice(root.length)
        const expected = file === LEGACY_MODULE_MAP ? snapshot.map : snapshot.sources.get(file)
        if (expected != null && planningFileAt(ws.board, file) === expected) fs.rmSync(path.join(ws.board, file), { force: true })
        delete base.files[write.path]
        base.deleted[write.path] = seq
      } else {
        base.files[write.path] = { seq, content: write.content }
        delete base.deleted[write.path]
      }
    }
    writeBase(ws, base)
    return true
  })
}

async function send(ws: TaskFolder, job: { id: string | null; machineId: string }, { paths, taskChat, taskNumber }: BoardWriteScope, stopped: Stopped,
  state: { concurrentLocalEdit: boolean }, retryRestore = true): Promise<Pushed> {
  const fail = (error: string, conflict = false, code?: string, status?: number): Pushed =>
    ({ ok: false, conflict, error, code, ...(status === undefined ? {} : { status }), ...(api.temporaryCloudFailure({ code, status }) ? { offline: true } : {}) })

  const boardSync = !job.id && !ws.cloudTask
  const root = rootOf(ws)

  interface AssetJob extends ReturnType<typeof taskAssetFiles> {
    folder: TaskFolder
    card: string
    cardText: string
    before: Assets
    recordSnapshot: Record_
    recordText: string | null
    archive: boolean
    restoredAt: string | undefined
    baseHeadSeq: number | null
  }

  const scanLocal = (checkExternal: boolean) => inProject(ws, () => pushPhase(ws, base => {
    if (pendingConflicts(ws.board).length) return { kind: 'conflict' as const }
    const record = readRecord(ws)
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
    const names = selected ? new Set([...(base.pendingAssets ?? []), ...(fullBoardSync ? Object.keys(base.pendingArchives ?? {}) : [])]) : null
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
    }
    if (checkExternal && (cleaned.orphanCandidates.length || landChecks.length)) {
      return { kind: 'precheck' as const, orphanCandidates: cleaned.orphanCandidates, landChecks }
    }
    const singleFolder = singleTask ? { ...ws, task: singleTask.task, cloudTask: singleTask.task, number: singleTask.number } : null
    const singleRecord = singleFolder && singleFolder.task !== ws.task ? readRecord(singleFolder) : record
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
          .flatMap(([name, ref]) => ref.artifact ? [[name, { artifact: ref.artifact, version: ref.version, hash: '' }]] : [])) }
        writeRecord({ ...ws, task: known.task }, held)
      }
      if (!held.task || !TASK_ID.test(held.task) || !held.number) return []
      return [{ folder: { ...ws, task: held.task, cloudTask: held.task, number: held.number }, record: held }]
    })
    if (!syncIndex(ws)) taskIndexes.set(ws.cwd, newIndex(ws))
    const archives = new Map<string, string>()
    const pendingAssets = new Set(base.pendingAssets)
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
      const files = taskAssetFiles(item.folder, base, path.join(ws.board, card))
      const { cardText, listPath, listText } = files
      const priorList = assetsListOf(item.folder, base)
      const before = readPathAssetManifest(priorList) ? {} : assetsOf(priorList)
      const newer = Object.entries(before).some(([name, ref]) => {
        const held = item.record.assets[name]
        return !!held && held.artifact === ref.artifact && (ref.version ?? 0) > held.version
      })
      const clean = () => Object.entries(item.record.pathCopies ?? {}).every(([key, hash]) => {
        try {
          const file = localPathOfAsset(item.folder, key)
          return !file || hashFile(file) === hash
        } catch { return false }
      }) && Object.entries(item.record.assets).every(([name, entry]) => {
        try {
          const file = assetPath(item.folder, name, path.join(ws.board, card))
          return !file || hashFile(file) === (entry.localHash ?? entry.hash)
        } catch { return false }
      })
      const archive = fullBoardSync && card.startsWith('.archive/') && !item.record.deleted
      const syncedCard = base.files[root + card]?.content
      const restoredAt = syncedCard ? parseFrontmatter(syncedCard).meta?.restored : undefined
      if (item.record.previewClosedAt !== undefined) {
        if (restoredAt && restoredAt !== item.record.previewClosedAt) {
          delete item.record.previewClosedAt
          writeRecord(item.folder, item.record)
        }
      }
      if (item.record.assetsClosed && !card.startsWith('.archive/')) {
        delete item.record.assetsClosed
        writeRecord(item.folder, item.record)
      }
      const unchangedBase = listText === (base.files[root + listPath]?.content ?? null)
        && cardText === syncedCard
      if (!singleTask && item.record.assetsClosed && card.startsWith('.archive/')) {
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
      const archived = confirmedArchive || (!selected && readyArchive && !pendingAssets.has(item.folder.task))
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
          ...files,
          folder: item.folder,
          card,
          cardText,
          before,
          recordSnapshot: structuredClone(item.record),
          recordText: readText(recordFile(item.folder)),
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
      tasks,
      archives,
      identity: boardIdentity(ws),
      deferredCards,
      deferredLists,
      protectedCards,
      protectedLists,
      processed,
      assetJobs,
      retiredCards: new Set(tasks.filter(item => item.record.deleted).map(item => item.folder.number)),
      retiredLists: new Set(tasks.filter(item => item.record.deleted).map(item => assetsFile(item.folder.task))),
    }
  }, stopped))

  // Phase 1 & 2A: scan local state under short lock; only re-scan if orphan/land Cloud checks run.
  let scan = await scanLocal(true)
  if (scan.kind === 'precheck') {
    const { orphanCandidates, landChecks } = scan
    const [confirmedOrphans, finishedLand] = await Promise.all([
      checkOrphanTasks(orphanCandidates, stopped),
      (async () => {
        const done = new Set<string>()
        for (let i = 0; i < landChecks.length; i += 8) {
          if (stopped?.()) break
          await Promise.all(landChecks.slice(i, i + 8).map(async item => {
            const current = await api.readTask(item.task)
            if (current.ok && (current.value.status === 'done' || current.value.status === 'cancelled')) done.add(item.file)
          }))
        }
        return done
      })(),
    ])
    if (confirmedOrphans.size || finishedLand.size) {
      await inProject(ws, () => pushPhase(ws, base => {
        if (confirmedOrphans.size) cleanRecordsLocal(ws, base, { tasks: confirmedOrphans, taskChat, confirmedOrphans })
        for (const item of landChecks) {
          if (!finishedLand.has(item.file) || readText(item.file) !== item.marker) continue
          if (readText(path.join(ws.board, item.archived)) === base.files[root + item.archived]?.content) {
            fs.rmSync(item.file, { force: true })
          }
        }
      }, stopped))
    }
    scan = await scanLocal(false)
  }
  if (scan.kind === 'conflict') return conflictFailure(ws)
  if (scan.kind !== 'scanned') return fail('Board scan did not complete.', false, 'board-busy')

  const {
    singleTask, singleFolder, fullBoardSync, selected, tasks, archives, identity,
    deferredCards, deferredLists, protectedCards, protectedLists, processed, assetJobs, retiredCards, retiredLists,
  } = scan
  const assetErrors: Record<string, SyncProblem> = {}
  const transferred = new Map<AssetJob, { recordText: string | null; write?: TaskAssetWrite; matches?: () => boolean }>()
  const retryAssets = new Set<string>()
  const clearedAssets = new Set(processed)
  const excludedTasks = new Set<string>()
  const excludedNumbers = new Set<number>()
  const exclude = (task: string, number: number, busy = false) => {
    if (excludedTasks.has(task)) return
    excludedTasks.add(task)
    excludedNumbers.add(number)
    archives.delete(task)
    clearedAssets.delete(task)
    if (processed.delete(task)) {
      retryAssets.add(task)
      if (!busy) state.concurrentLocalEdit = true
    }
    delete assetErrors[task]
  }

  const assetPhase = <T>(work: (base: Base) => T) => inProject(ws, () => pushPhase(ws, base => {
    if (boardIdentity(ws) !== identity) throw new PushInterrupted(bindingChanged)
    return work(base)
  }, stopped))

  // Phase 2B: run asset downloads, uploads and Office preview renders outside the lock.
  const transfer = async (assetJob: AssetJob) => {
    const folder = assetJob.folder
    const stale = () => {
      exclude(folder.task, folder.number!)
      return { next: 'continue' as const }
    }
    const recordPath = recordFile(folder)
    let expected = assetJob.recordText
    const recordMatches = () => readText(recordPath) === expected
    const inputMatches = (base: Base) => recordMatches() && taskAssetFilesMatch(folder, base, assetJob)
    if (!(await assetPhase(inputMatches))) return stale()
    const workRecord = assetJob.recordSnapshot
    let assets: api.Call<{ write: TaskAssetWrite; matches: () => boolean } | undefined> = { ok: true, value: undefined }
    const hasAssets = assetJob.listText !== null || bodyReferences(assetJob.cardText).some(ref => !ref.link || isAssetRef(ref.src) || isLegacyAssetRef(ref.src))
    const current = hasAssets ? await api.readTaskAssetManifest(folder.task) : null
    if (current && !current.ok) assets = current
    if (current?.ok) {
      const raw = await fetchPathAssets(folder, current.value, workRecord.pathCopies ?? {}, stopped)
      if (!raw.ok) assets = raw
      else {
        const applied = await assetPhase(base => {
          if (!inputMatches(base)) return false
          placePathAssets(folder, raw.value, workRecord.pathCopies ??= {})
          writeRecord(folder, workRecord)
          expected = readText(recordPath)
          return true
        })
        if (!applied) return stale()
        assets = await pushPathAssets(folder, assetJob.cardFilePath, assetJob.cardText, current.value)
        if (!assets.ok && assets.code === localChanged.code) return stale()
      }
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

    return assetPhase(base => {
      if (!recordMatches()) return stale()
      if (assets.ok && assets.value) workRecord.pathInterest = Object.keys(assets.value.write.entries).sort()
      writeRecord(folder, workRecord)
      indexTask(folder, workRecord)
      if (!taskAssetFilesMatch(folder, base, assetJob)) return stale()
      if (assets.ok) {
        transferred.set(assetJob, { recordText: readText(recordPath), ...assets.value })
        if (assetJob.archive) archives.set(assetJob.folder.task, assetJob.card)
        selected?.add(assetJob.listPath)
        return { next: 'continue' as const }
      }
      if (restoreRead && (base.head_seq ?? 0) <= restoreRead.board.head_seq
          && matchingArchives(ws, base, restoreRead.board.files).some(move => move.number === assetJob.folder.number)) {
        const refreshed = reconcileBoard(ws, base, restoreRead.board, sharedMemory(ws.board), taskChat, undefined, restoreRead.confirmations)
        if (!refreshed.ok) return { next: 'conflict' as const }
        return { next: 'retry' as const, orphanCandidates: refreshed.value.orphanCandidates }
      }
      if (!boardSync && !assets.failure) return { next: 'return' as const, result: fail(assets.error, false, assets.code, assets.status) }
      if (job.id && ws.cloudTask && assets.failure) return { next: 'return' as const, result: { ok: false as const, conflict: false, error: assets.error, failure: assets.failure } }
      if (finishedPreviewWrite(assets)) {
        if (assetJob.card.startsWith('.archive/')) {
          workRecord.assetsClosed = true
          writeRecord(assetJob.folder, workRecord)
        }
        if (fullBoardSync && closedTaskCheck?.ok && (closedTaskCheck.value.status === 'done' || closedTaskCheck.value.status === 'cancelled')) {
          workRecord.previewClosedAt = assetJob.restoredAt ?? null
          writeRecord(assetJob.folder, workRecord)
        }
      } else {
        retryAssets.add(assetJob.folder.task)
        clearedAssets.delete(assetJob.folder.task)
        assetErrors[assetJob.folder.task] = { error: assets.error, failure: assets.failure, code: assets.code, ...(api.temporaryCloudFailure(assets) ? { offline: true } : {}) }
      }
      transferred.set(assetJob, { recordText: readText(recordPath) })
      deferredCards.add(assetJob.folder.number!)
      deferredLists.add(assetJob.listPath)
      return { next: 'continue' as const }
    })
  }

  const jobs = assetJobs.values()
  const workers = Array.from({ length: Math.min(assetJobs.length, 4) }, async () => {
    for (const assetJob of jobs) {
      if (stopped()) break
      const result = await (singleTask ? transfer(assetJob) : inFolderTask(assetJob.folder, () => transfer(assetJob)))
      if (result.next !== 'continue') return result
    }
  })
  for (const outcome of await Promise.allSettled(workers)) {
    if (outcome.status === 'rejected') throw outcome.reason
    const applied = outcome.value
    if (applied?.next === 'conflict') return conflictFailure(ws)
    if (applied?.next === 'return') return applied.result
    if (applied?.next === 'retry') {
      if (applied.orphanCandidates.length) await verifyOrphanRecords(ws, applied.orphanCandidates, { taskChat, stopped })
      return send(ws, job, { paths, taskChat, taskNumber }, stopped, state, false)
    }
  }

  const submitted = await inProject(ws, submit)
  if ('orphanCandidates' in submitted) {
    await verifyOrphanRecords(ws, submitted.orphanCandidates, { taskChat, stopped })
    return send(ws, job, { paths, taskChat, taskNumber }, stopped, state, false)
  }
  return submitted

  async function submit(): Promise<Pushed | { orphanCandidates: string[] }> {
    // Phase 3A: assemble board changes under short lock.
    const built = await pushPhase(ws, base => {
      if (pendingConflicts(ws.board).length) return { kind: 'conflict' as const }
      if (boardIdentity(ws) !== identity) throw new PushInterrupted(bindingChanged)
      const prefix = taskKeyPrefix(ws)
      const index = syncIndex(ws)
      // A sweep releases each task after transfer. Its batch can only use drafts that are still current.
      for (const key of taskTurns.keys()) {
        if (!key.startsWith(prefix)) continue
        const task = key.slice(prefix.length)
        if (task === singleTask?.task) continue
        const number = index?.tasks.get(task)?.number ?? readRecord({ ...ws, task }).number
        if (number) exclude(task, number, true)
        else excludedTasks.add(task)
      }
      const assetLists = new Map<string, { local: string | null; content: string }>()
      const assetPushes = new Map<string, { folder: TaskFolder; content: string; digest: string }>()
      const generatedAssets = new Set<string>()
      for (const [assetJob, { recordText, write, matches }] of transferred) {
        const { folder, listPath, listText } = assetJob
        if (excludedTasks.has(folder.task)) continue
        if (!taskAssetFilesMatch(folder, base, assetJob) || readText(recordFile(folder)) !== recordText || matches && !matches()) {
          exclude(folder.task, folder.number!)
          continue
        }
        if (!write || listText === null && !Object.keys(write.entries).length) continue
        const content = JSON.stringify(write, null, 2) + '\n'
        for (const key of Object.keys(write.entries)) {
          const file = localPathOfAsset(folder, key)
          if (file) generatedAssets.add(path.relative(folder.board, file).split(path.sep).join('/'))
        }
        const digest = hashOf(JSON.stringify(write.entries))
        const previous = assetJob.recordSnapshot.pathAssetPush
        if (previous?.revision === write.base_revision && previous.digest === digest
            && listText === base.files[root + listPath]?.content) continue
        assetLists.set(listPath, { local: listText, content })
        assetPushes.set(root + listPath, { folder, content, digest })
      }
      const excluded = (p: string) => excludedNumbers.has(numberOfCard(p) ?? 0) || excludedTasks.has(taskOfAssets(p) ?? '')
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
        if (excluded(p) || outOfTaskScope(p)) return true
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
        const original = list?.content ?? readText(path.join(ws.board, p))
        if (original === null) continue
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
        baseDeferred.has(p) || excluded(p) || outOfTaskScope(p)
        || protectedCards.has(numberOfCard(p) ?? 0) || protectedCards.has(groupOfCard(p) ?? 0) || protectedLists.has(p)
        || (selected !== undefined && !selected.has(p))
      )))
      if (oversize.size) holdCardsLocal(ws, base, changes, localOf, heldPreviews, oversize)
      return {
        kind: 'ready' as const,
        changes,
        localOf,
        localBefore,
        assetPushes,
        stale,
        previews,
        heldPreviews,
        evaluatedPreviews,
        addedDeferred,
        clearedDeferred,
        baseHeadSeq: base.head_seq,
      }
    }, stopped)
    if (built.kind === 'conflict') return conflictFailure(ws)
    if (built.kind === 'return') return built.result

    const {
      changes, localOf, localBefore, assetPushes, stale, previews, heldPreviews, evaluatedPreviews,
      addedDeferred, clearedDeferred, baseHeadSeq,
    } = built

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
        await pushPhase(ws, base => {
          if (applyPendingMeta(base)) writeBase(ws, base)
        })
      }
      let operations: Record<string, SyncProblem> = {}
      if (fullBoardSync && !stopped()) {
        const archived = await reconcileArchives(ws, archives, processed, assetErrors, job.machineId, stopped, excludedTasks)
        const removed = await reconcileRemovals(ws, selected, stopped, excludedTasks)
        operations = { ...archived, ...removed }
        await pushPhase(ws, () => {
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

    const filesChanged = () => changes.some(c => {
      const file = localOf.get(c.path)
      return file !== undefined && readText(path.join(ws.board, file)) !== localBefore.get(c.path)
    })
    const retryLocal = () => new PushInterrupted(localChanged)

    type CommitCall = Awaited<ReturnType<typeof api.commitBoard>>
    const commit = async (): Promise<CommitCall | null> => {
      while (changes.length) {
        if (stopped()) throw new PushInterrupted(syncStopped)
        if (filesChanged() || [...transferred.values()].some(held => held.matches && !held.matches())) throw retryLocal()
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
            for (const n of candidates) {
              const task = taskOfCardNumber(ws, n)
              if (!task) continue
              const current = await api.readTask(task)
              if (current.ok && current.value.status === 'done') doneNumbers.add(n)
            }
          }
          const isolated = await pushPhase(ws, base => {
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
                retryAssets.delete(task)
              }
            }
            if (!isolatedNumbers.size) return 0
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
              if (heldPreviews.has(file) || excludedNumbers.has(numberOfCard(file) ?? 0)
                  || protectedCards.has(numberOfCard(file) ?? 0) || protectedCards.has(groupOfCard(file) ?? 0) || protectedLists.has(file)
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
            return isolatedNumbers.size
          })
          if (isolated) continue
        }
        if (sent.ok || !sent.previewProblems?.length) return sent
        logRunner('board', 'failed', { stage: 'push', task: ws.number, job: job.id, code: sent.code ?? 'bad_request', status: sent.status })
        const problems = sent.previewProblems
        const submitted = new Set(changes.filter(f => f.content !== null).map(f => localOf.get(f.path)))
        if (problems.some(p => typeof p?.file !== 'string' || numberOfCard(p.file) === null || !submitted.has(p.file))) return sent
        const numbers = new Set(problems.map(p => numberOfCard(p.file)))
        for (const problem of problems) previews.push(problem)
        await pushPhase(ws, base => {
          if (filesChanged()) throw retryLocal()
          // Keep both sides of a move and the attachment pins with the refused card.
          holdCardsLocal(ws, base, changes, localOf, heldPreviews, numbers)
        })
        const own = previews.filter(p => numberOfCard(p.file) === singleTask?.number)
        if (job.id && own.length) return { ...sent, error: describeTaskPreviewProblems(own) }
      }
      return null
    }

    let sent = await commit()
    if (sent === null) return finishSuccess(false)
    if (!sent.ok && sent.files) {
      const deletedCards = new Set(sent.files.filter(f => f.content === null && f.path.startsWith(root))
        .map(f => numberOfCard(f.path.slice(root.length))).filter(number => number !== null))
      if (retryRestore && deletedCards.size) {
        const read = await readSyncedBoard(ws, baseHeadSeq)
        if (read.ok) {
          const confirmations = await readArchiveConfirmations(ws, readBase(ws), read.value.files)
          const restored = await pushPhase(ws, base => {
            if (!(matchingArchives(ws, base, read.value.files).some(card => deletedCards.has(card.number))
                || boardSync && restoredCards(ws, base, read.value.files).some(card => deletedCards.has(card.number)))) {
              return { action: 'none' as const }
            }
            const refreshed = reconcileBoard(ws, base, read.value, sharedMemory(ws.board), taskChat, undefined, confirmations)
            if (!refreshed.ok) return { action: 'conflict' as const }
            return { action: 'retry' as const, orphanCandidates: refreshed.value.orphanCandidates }
          })
          if (restored.action === 'conflict') return conflictFailure(ws, sent.status)
          if (restored.action === 'retry') return { orphanCandidates: restored.orphanCandidates }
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
      const merged = await pushPhase(ws, base => {
        if (pendingConflicts(ws.board).length) return { kind: 'conflict' as const }
        if (filesChanged() || changes.some(c => (base.files[c.path]?.seq ?? base.deleted?.[c.path] ?? 0) !== c.base_seq)) throw retryLocal()
        const remote = new Map(sentFiles.map(f => [f.path, f]))
        const facts: ConflictFile[] = changes.map(c => {
          const theirs = remote.get(c.path) ?? { content: base.files[c.path]?.content ?? null, seq: c.base_seq }
          const before = base.files[c.path]?.content ?? null
          const p = localOf.get(c.path) ?? c.path.slice(root.length)
          const resolved = taskOfAssets(p) ? { content: mergeAssetManifest(before, c.content, theirs.content) }
            : mergeFile(before, c.content, theirs.content)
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
        for (const [i, f] of facts.entries()) {
          const content = f.automatic!.content
          changes[i] = { path: f.remotePath,
            content: content !== null && numberOfCard(f.path) !== null ? normalizeCardFrontmatter(content) : content,
            base_seq: f.remote.seq }
        }
        return { kind: 'commit' as const, facts }
      })
      if (merged.kind === 'conflict') return conflictFailure(ws, sentStatus)
      const facts = merged.facts
      sent = await commit()
      if (sent === null) return finishSuccess(false)
      if (!sent.ok && sent.files) {
        const conflictFiles = sent.files
        const secondStatus = sent.status
        await pushPhase(ws, () => {
          if (filesChanged()) throw retryLocal()
          const remaining = facts.filter(f => !heldPreviews.has(f.path) && !taskOfAssets(f.path))
          for (const f of remaining) {
            const newer = conflictFiles.find(v => v.path === f.remotePath)
            if (newer) { f.remote = { content: newer.content, seq: newer.seq }; f.conflicted = true; f.reason = 'both-modified' }
          }
          if (remaining.some(f => f.conflicted)) captureConflict(ws.board, ws.project, remaining)
        })
        if (sent.files.every(file => taskOfAssets(file.path.slice(root.length)))) throw retryLocal()
        return conflictFailure(ws, secondStatus)
      }
    }
    if (!sent.ok && sent.previewProblems?.length) return { ok: false, conflict: false, error: sent.error, code: sent.code, status: sent.status, failure: validationFailure(sent.error), previews: sent.previewProblems }
    if (!sent.ok) return fail(sent.error, sent.code === 'version_conflict', sent.code, sent.status)

    const committed = sent.value
    const versions = new Map(Array.isArray(committed?.files) ? committed.files.filter(f => f && Number.isSafeInteger(f.seq) && f.seq >= 0)
      .map(f => [f.path, f]) : [])
    if (!Number.isSafeInteger(committed?.head_seq) || changes.some(c => !versions.has(c.path) || versions.get(c.path)?.seq === 0 && c.content !== null)) {
      const problem = invalidResponse('a board write receipt for every file')
      return fail(problem.message, false, problem.code)
    }

    // Phase 3C: verify versions and write back committed changes under short lock.
    await pushPhase(ws, base => {
      // The base keeps its `head_seq`: what others wrote meanwhile is read at the next pull.
      for (const c of changes) {
        const saved = versions.get(c.path)!
        const { seq } = saved
        const assetPush = assetPushes.get(c.path)
        const manifest = assetPush?.content === c.content && readPathAssetManifest(saved.content ?? null)
        if (saved.content !== undefined && taskOfAssets(c.path.slice(root.length))) c.content = saved.content
        const existingSeq = base.files[c.path]?.seq ?? base.deleted?.[c.path] ?? 0
        if (existingSeq > seq) continue
        base.deleted ??= {}
        if (c.content === null) { delete base.files[c.path]; base.deleted[c.path] = seq }
        else { base.files[c.path] = { seq, content: c.content }; delete base.deleted[c.path] }
        const p = localOf.get(c.path)
        if (p) {
          const file = path.join(ws.board, p)
          const local = readText(file)
          if (local === localBefore.get(c.path)) {
            if (c.content !== local) {
              if (c.content === null) fs.rmSync(file, { force: true })
              else write(file, c.content)
            }
            if (assetPush && manifest) {
              const record = readRecord(assetPush.folder)
              record.pathAssetPush = { revision: manifest.revision, digest: assetPush.digest }
              writeRecord(assetPush.folder, record)
            }
          } else {
            state.concurrentLocalEdit = true
          }
        }
      }
      applyPendingMeta(base)
      writeBase(ws, base)
    })
    return finishSuccess(true)
  }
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

async function reconcileRemovals(ws: TaskFolder, selected: Set<string> | undefined, stopped: Stopped, excluded: ReadonlySet<string>): Promise<Record<string, SyncProblem>> {
  type PendingRemoval = { status: 'pending'; reason: string; discard: boolean; code?: string; message?: string }
  const snapshot = await pushPhase(ws, base => {
    const paths = selected ?? filesUnder(path.join(ws.board, '.sync'), ws.board)
    const tasks = [...new Set([...(base.pendingRemovals ?? []), ...Array.from(paths, taskOfRemoval).filter((task): task is string => !!task)])]
      .filter(task => !excluded.has(task))
    const items: { task: string; held: PendingRemoval; linked: boolean }[] = []
    for (const task of tasks) {
      const held = readRemoval(ws.board, task)
      if (held?.status !== 'pending') continue
      const record = readRecord({ ...ws, task })
      items.push({ task, held: { ...held, status: 'pending' }, linked: record.task === task && !record.deleted })
    }
    return { items, tasks }
  })

  const errors: Record<string, SyncProblem> = {}
  const retryTasks = new Set<string>()
  for (const { task, held, linked } of snapshot.items) {
    if (stopped()) return errors
    const sent = linked ? await api.cancelTask(task, held.reason, held.discard)
      : { ok: false as const, code: 'not_found', error: 'This task is no longer linked to the board.' }
    const current = !sent.ok && sent.code === 'conflict' ? await api.readTask(task) : null
    const confirmed = sent.ok && sent.value?.id === task && sent.value.status === 'cancelled'
      || current?.ok && current.value?.status === 'cancelled' && (current.value.cancel_reason ?? '') === held.reason
    const problem = confirmed ? null
      : sent.ok ? { error: invalidResponse('confirmation that the task was removed').message, code: 'invalid_response' } : sent
    const retry = !!problem && (api.temporaryCloudFailure(problem) || !!current && !current.ok && api.temporaryCloudFailure(current))

    await pushPhase(ws, () => {
      const latest = readRemoval(ws.board, task)
      if (latest?.status !== 'pending') return
      if (confirmed && latest.reason === held.reason && latest.discard === held.discard) {
        writeRemoval(ws.board, task, { status: 'confirmed', reason: held.reason, discard: held.discard })
        return
      }
      if (!isDeepStrictEqual(latest, held)) {
        retryTasks.add(task)
        return
      }
      if (retry) retryTasks.add(task)
      writeRemoval(ws.board, task, { reason: held.reason, discard: held.discard,
        status: retry ? 'pending' : 'rejected', code: problem!.code ?? 'unreachable', message: problem!.error })
      if (held.code !== problem!.code || held.message !== problem!.error || !retry) {
        errors[task] = { error: `Remove ${task}: ${problem!.error}`, code: problem!.code ?? 'unreachable', offline: retry, blocking: false }
      }
    })
  }

  await pushPhase(ws, base => {
    const checked = new Set(snapshot.tasks)
    const nextPending = [
      ...(base.pendingRemovals ?? []).filter(task => !checked.has(task)),
      ...retryTasks,
    ]
    const deduped = [...new Set(nextPending)]
    if (!isDeepStrictEqual(base.pendingRemovals ?? [], deduped)) {
      base.pendingRemovals = deduped
      writeBase(ws, base)
    }
  })
  return errors
}

async function reconcileArchives(ws: TaskFolder, archives: Map<string, string>, processed: ReadonlySet<string>, assetErrors: Record<string, SyncProblem>,
  machine: string, stopped: Stopped, excluded: ReadonlySet<string>): Promise<Record<string, SyncProblem>> {
  const root = rootOf(ws)
  const planned = await pushPhase(ws, base => {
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
      if (excluded.has(task)) continue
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
      writeBase(ws, base)
    }
    return cards
  })
  const cards = planned
  const errors: Record<string, SyncProblem> = {}
  for (let i = 0; i < cards.length && !stopped(); i += ARCHIVE_COMPLETION_BATCH) {
    const batch = cards.slice(i, i + ARCHIVE_COMPLETION_BATCH)
    const result = await api.completeArchives(ws.project, machine, batch)
    const applied = await pushPhase(ws, base => {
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
        writeBase(ws, base)
        return { stop: true }
      }
      const received = new Map<string, ArchiveCompletionReceipt>()
      const repeated = new Set<string>()
      for (const receipt of Array.isArray(result.value?.receipts) ? result.value.receipts : []) {
        if (!isRecord(receipt) || !hasText(receipt.task)) continue
        if (received.has(receipt.task)) repeated.add(receipt.task)
        if (receipt.status === 'confirmed' || (['pending', 'rejected'].includes(receipt.status)
            && 'code' in receipt && hasText(receipt.code) && hasText(receipt.message))) received.set(receipt.task, receipt)
      }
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
        if (receipt.status === 'rejected' || receipt.status === 'pending' && receipt.code === 'invalid_response') {
          errors[task] = { error: `Archive ${task}: ${receipt.message}`, code: receipt.code, offline: receipt.status === 'pending', blocking: false }
        }
      }
      base.pendingArchives = Object.fromEntries(pending)
      writeBase(ws, base)
      return { stop: false }
    })
    if (applied.stop) break
  }
  return errors
}
