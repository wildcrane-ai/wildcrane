import { SYNC_REPAIR_ENV, openSyncRepair, readSyncRepairFailure } from '../../cli/src/lib/shared/sync-repair'
import { shellWord } from '../../cli/src/lib/paths'
import { attachmentsOf, downloadJobImages, writeJobImages } from './attachments'
import { missingStudioVersion, readPin, readVersion, readRuntimeContext, readStudioSession, saveRuntimeContext, saveStudioSession, STUDIO_SNAPSHOT_ENV } from '../../cli/src/lib/agent/cloud-studios'
import { reviewAllows, reviewAuthorization } from '../../cli/src/lib/shared/review-plan'
import { CONTEXT_HISTORY_FILE_ENV, DELIVERY_PHASE_ENV, DISCUSSION_ENV } from '../../cli/src/lib/agent/env'
import { cacheEnv, cachePaths, type CachePaths } from '../../cli/src/lib/agent/cache-context'
import { cachePathBlock, goalDiscussionUpdate, goalStudioCatalog } from '../../cli/src/lib/agent/context'
import { randomUUID } from 'node:crypto'
import { ownCost, reportsSessionTotal } from '../../cli/src/lib/agent/own-cost'
import { attachmentPaths } from '../../cli/src/lib/agent/pictures'
import type { ChatTextFile } from '../../cli/src/lib/shared/chat-content'
import { conflictInstructions } from '../../cli/src/lib/shared/board-conflicts'
import { boardProtocolRefusal } from '../../cli/src/lib/shared/board-sync-refusals'
import { createIdleWatchdog, idleFailure } from '../../cli/src/lib/agent/idle'
import { antigravityPausedFailure, antigravityProviderFailure, clipDetail, clipSummary, isSessionMissingFailure, makeFailure, MAX_RETRY_ATTEMPTS, mergeRetryHistory, pauseLine, planRetry, recoveryTurnPrompt, resumeBlocked, retryBudget, retryContinuePrompt, retryRecord, syncRepairPrompt, waitForRetry, type ExecutionFailure, type FailureDetail, type RetryPause, type RetryRecord, type RetryRuntime, type SessionAction } from '../../cli/src/lib/agent/retry'
import { ExecutionError, executionFailure } from '../../cli/src/lib/agent/harnesses/shared/failures'
import { applyPromptBlocks, type PromptBlock, type SentContext } from '../../cli/src/lib/agent/runtime-context'
import { conversationProgress } from './conversation-progress'
import { readSession } from '../../cli/src/lib/cloud/session'
import { accountGeneration } from './settings-control'
import { CONVERSATION_MS } from '../../cli/src/lib/shared/conversation'
import { isDigest } from '../../cli/src/lib/shared/studio-package'
import { executeHarnessTurn, resolveForkStrategy, usesProtocolFork } from '../../cli/src/lib/agent/harnesses/launch'
import { spawnOpenCode } from '../../cli/src/lib/agent/harnesses/opencode-startup'
import { harnessByName, requiresOriginalSession } from '../../cli/src/lib/agent/harnesses'
import type { HarnessTurnResult } from '../../cli/src/lib/agent/harnesses/transport'
import { saveReplyImages } from './reply-images'
import { replyPrompt, writeReplyHistory, writeReplyPrompt } from './reply-input'
// 领取作业、运行并回写；断网只能运行到租约到期，失效后停止本地执行。

import { cloudLanguage } from '../../cli/src/lib/agent/language'
import { authorizedFolder, progressEvidence, progressFolder, restartFolder } from './handoff'
import { markEnv, stopMark } from '../../cli/src/lib/agent/stop'
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process'
import { spawnPrepared } from '../../cli/src/lib/agent/spawnable'
import fs from 'node:fs'
import path from 'node:path'

import { contextLimit, refreshCatalog } from '../../cli/src/lib/agent/catalog'
import { confirmLandArchive, protectLandArchive, syncedArchive } from './task-folder'
import { akbEnv, readAkbContext, type Akb } from './akb'
import { currentAkb } from './akb-version'
import { turnSubmitted, type RunEvent } from '../../cli/src/lib/agent/harnesses/shared/events'
import * as api from './api'
import type { AgentJob, ExecutionTiming, Flow, Job, JobEvent, JobReport, ReplyContext, RuntimeReport } from './api'
import { keepChat, keepCloudChat, keepDecisions, markReviewed, reviewMarks } from './chats'
import { confirmFlowStopped, flowRunEvidence, recoveredImplementationSession, runAgent, runFlow, runReview, saveTaskDiscussion, stoppedFlowSession, stopFlowRuns, taskSessionMatches, type FlowIo } from './flow'
import { runFlowViaOrca, shouldDispatchFlowToOrca } from './orca-dispatch'
import { hold, writeProjectMarker } from './cache'
import { ensureManagedProjectFolder, isAuthorizedProjectPath } from './folders'
import { studioSnapshot } from './studio-catalog'
import { replySpent, checkpointEvent, checkpointHasUnconfirmedCleanup, checkpointRecovery, clearCheckpoint, finishSyncRepair, readCheckpoint, recoveryBlocked, retryFileOf, saveCheckpoint, settleCheckpointPending, stopCheckpointProcess, stopReply, isReply, replyRecovery, replayable, usesBoardRun, type Checkpoint } from './recovery'
import { runnerHome } from './home'
import { logChildOutput, logRunner } from './runner-log'
import { landArchiveRefusal, resumeArchive, retryableSync, syncBackoff, syncRefusal, syncStopped, writeBlock, type SyncStep, type Sync } from './sync-retry'
import { logSync } from './sync-debug'
import { trackSubagents } from './subagents'
import { followProxy } from './proxy'
import { detectRuntimes, plan as realPlan, type Plan, type Settings } from './runtimes'
import { keepSecrets, secretsOf } from './secrets'
import { NO_FOLDER, openAgentFolder, openDiscussionFolder, openTaskFolder, pull, pullTaskChanges, push, syncConflicts, type TaskFolder } from './task-folder'

/** Output goes every 2 seconds or 32 KB while a page watches and not at all while none does:
 *  the job's log object costs nothing until someone opens it (#228). */
const FLUSH_MS = 2_000
const FLUSH_CHARS = 32 * 1024
/** Cloud's caps: events per message, and the text one event keeps. */
const BATCH_EVENTS = 500
const BATCH_CHARS = 512 * 1024
const EVENT_CHARS = 64 * 1024
const END_MS = 10_000
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000]
/** Well inside the service's 15-minute lease. */
const RENEW_MS = 5 * 60_000
/** A silent socket gets no error until written to, and a page opening the log waits on it. */
const LOG_PING_MS = 30_000
/** cloud/src/config.ts's RUNNER_LEASE_SECONDS: a job not renewed for this long is no longer ours. */
const LEASE_MS = 15 * 60_000
/** How often a result waiting offline tries Cloud again. */
const RETRY_MS = 30_000
const CANCEL_DRAIN_MS = 250
const KILL_GRACE_MS = 5_000
/** Board changes this close together go to Cloud as one write (#59). */
const WATCH_MS = 1_000
/** How long stopping a job's board runs may take before the Runner exits anyway. */
export const STOP_MS = 10_000
/** A connection test's limit; cloud/src/config.ts's RUNTIME_TEST_SECONDS matches it. */
export const TEST_MS = 30_000

interface Shared {
  authorize?: (job: Job, checkCloudFolder?: boolean) => Promise<boolean | api.Call<boolean>>
  onChatKept?: () => void
  machineId: string
  api: Pick<typeof api, 'claimJob' | 'renewJob' | 'openLog' | 'finishJob' | 'readTask' | 'listStudios' | 'readRejections' | 'markReviewed' | 'readChat' | 'readDecisions' | 'listChats' | 'uploadReplyImage' | 'readReplyHistory' | 'downloadJobAttachment'> & Partial<Pick<typeof api, 'ackJobAttachments'>>
  plan: typeof realPlan
  /** How often output goes while a page watches. */
  flushMs: number
  logPingMs: number
  /** How long the end waits for the log to be stored before finishing anyway. */
  endMs: number
  testMs: number
  renewMs: number
  leaseMs: number
  retryMs: number
  replyBackoff?: (attempt: number) => number
  syncBackoff?: (attempt: number) => number
  stopMs: number
  /** How long a board change waits for the next before it goes; null watches no board. */
  watchMs: number | null
  runtimes: () => Promise<RuntimeReport[]>
}

export interface Deps extends Shared {
  /** The akb a new step starts on. */
  akb: () => Akb
}

/** One step's, its akb chosen once: a release mid-step reaches the next one (#171). */
interface StepDeps extends Shared {
  akb: Akb
}

export const defaultDeps = (machineId: string): Deps => ({
  machineId,
  api,
  plan: realPlan,
  flushMs: FLUSH_MS,
  logPingMs: LOG_PING_MS,
  endMs: END_MS,
  renewMs: RENEW_MS,
  leaseMs: LEASE_MS,
  retryMs: RETRY_MS,
  testMs: TEST_MS,
  stopMs: STOP_MS,
  watchMs: WATCH_MS,
  akb: currentAkb,
  runtimes: detectRuntimes,
})

export const ownFolder = () => path.join(runnerHome(), 'work')

/** Where a job runs, or why it may not. A named folder must be inside one the user allowed
 *  or the exact Runner-managed `<managedRoot>/<projectId>` folder; links and `..` are resolved first. */
export function folderFor(job: Pick<Job, 'id' | 'projectDir'> & { project?: string | null }): { cwd: string } | { refused: string } {
  if (!job.projectDir) {
    const cwd = path.join(ownFolder(), job.id)
    fs.mkdirSync(cwd, { recursive: true })
    return { cwd }
  }
  const managed = ensureManagedProjectFolder(job.projectDir, job.project)
  if (managed) {
    if (job.project) writeProjectMarker(managed, job.project)
    return { cwd: managed }
  }
  const real = isAuthorizedProjectPath(job.projectDir, job.project)
  if (real) return { cwd: real }
  return { refused: `This Runner is not allowed to work in ${job.projectDir}.` }
}

function writeAttachments(job: Job, textFiles: ChatTextFile[]) {
  const dir = attachmentsOf(job)
  const files = writeJobImages(job)
  if (textFiles.length) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const textDir = textFiles.length ? fs.mkdtempSync(path.join(dir, 'text-')) : dir
  const textPaths = textFiles.map((a, index) => {
    const file = path.join(textDir, `${index + 1}-${path.basename(a.name)}`)
    fs.writeFileSync(file, a.text, { mode: 0o600, flag: 'wx' })
    return file
  })
  return { textFiles: attachmentPaths(textPaths), files }
}

const cut = (text: string) => (text.length > EVENT_CHARS ? text.slice(0, EVENT_CHARS) : text)

/** Events as Cloud keeps them: neighbouring log text joined, long text cut, one `seq` each. */
export function toWire(events: RunEvent[], first: number): JobEvent[] {
  const out: JobEvent[] = []
  let log = ''
  const endLog = () => {
    for (let at = 0; at < log.length; at += EVENT_CHARS) out.push({ seq: first + out.length, kind: 'log', text: log.slice(at, at + EVENT_CHARS) })
    log = ''
  }
  for (const e of events) {
    if (e.kind === 'log') {
      if (e.data.text.startsWith('[chat-recovery] ')) {
        endLog()
        out.push({ seq: first + out.length, kind: 'log', text: e.data.text })
        continue
      }
      log += e.data.text
      continue
    }
    endLog()
    const data: Record<string, unknown> = { ...e.data, eventAt: 'eventAt' in e.data ? e.data.eventAt : new Date().toISOString() }
    for (const key of ['text', 'result'] as const) if (typeof data[key] === 'string') data[key] = cut(data[key] as string)
    if (e.kind === 'retry') {
      if (typeof data.summary === 'string') data.summary = clipSummary(data.summary)
      if (typeof data.detail === 'string') data.detail = clipDetail(data.detail)
    }
    out.push({ seq: first + out.length, kind: e.kind, text: '', data })
  }
  endLog()
  return out
}

/** When the lease was last renewed: the job is Cloud's again `leaseMs` after. */
interface Lease {
  at: number
  monotonic: number
  lost?: boolean
  finished?: boolean
  finishing?: Promise<boolean>
}

const leaseNow = (): Lease => ({ at: Date.now(), monotonic: performance.now() })

/** Output sent back over the job's log stream while a page watches, and the lease kept; a lost
 *  lease stops what it adopted and what it was told to stop. Every event stays here, so a page
 *  or a new connection gets what the log does not have yet. Cloud asking to stop, over the log
 *  or on a renewal, stops what it adopted too, the job still ours to finish. */
function streamOut(deps: Shared, { id, runtime }: Pick<Job, 'id' | 'runtime'>, lease: Lease) {
  const fields = { job: id, source: runtime }
  const wire: JobEvent[] = []
  let firstContent = false
  let bufferedChars = 0
  let firstSeq: number | null = null
  let pending: RunEvent[] = []
  let size = 0
  let lost = false
  let ending = false
  let closed = false
  let flushedAt = Date.now()
  const log = { ws: null as WebSocket | null, after: null as number | null, watched: false, heard: 0, tries: 0, retry: undefined as ReturnType<typeof setTimeout> | undefined }
  let ended = () => {}
  const stored = new Promise<void>((resolve) => (ended = resolve))
  const children = new Set<ChildProcess>()
  const groups = new Set<number>()
  const cancelChildren = new WeakMap<ChildProcess, () => Promise<unknown> | undefined>()
  const childStops = new WeakMap<ChildProcess, Promise<void>>()
  let stopConfirmed = true
  const killed = new Set<Promise<void>>()
  const kill = (child: ChildProcess) => {
    const pending = childStops.get(child)
    if (pending) return pending
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()))
    childStops.set(child, exited)
    killed.add(exited)
    void exited.then(() => killed.delete(exited))
    stop(child, cancelChildren.get(child)?.())
    return exited
  }
  let halt: (() => Promise<void>) | null = null
  let stopping = Promise.resolve()
  const messages: string[] = []
  let asked = false
  let onAsked = () => {}
  const askedOnce = new Promise<void>((resolve) => (onAsked = resolve))
  const stopWork = () => {
    for (const child of children) kill(child)
    const stop = halt
    halt = null
    if (stop) stopping = Promise.all([stopping, stop()]).then(() => {}).catch(() => { stopConfirmed = false })
    onAsked()
  }
  const ask = (channel: 'ws' | 'renew') => {
    if (asked || lost || lease.finished) return
    asked = true
    logRunner('task', 'stopping', { ...fields, reason: 'cloud_stop', channel })
    stopWork()
  }
  const interrupt = (reason?: 'lease_lost') => {
    if (!lost && !lease.finished) {
      lost = true
      lease.lost = true
      if (reason) logRunner('task', 'stopping', { ...fields, reason })
      stopWork()
      stopping = Promise.all([stopping, ...killed]).then(() => {})
    }
    return stopping
  }
  const loseLease = () => interrupt('lease_lost')
  const valid = () => {
    if (!held(deps, lease)) void loseLease()
    return !lost
  }

  /** What the log does not have yet, then the end once asked for. */
  const send = () => {
    if (!valid()) return
    const ws = log.ws
    if (!ws || ws.readyState !== WebSocket.OPEN || log.after === null || firstSeq === null) return
    const after = log.after
    const unsent = log.watched ? wire.slice(Math.max(0, after + 1 - firstSeq)) : []
    let batch: JobEvent[] = []
    let chars = 0
    const out = () => {
      if (batch.length) ws.send(JSON.stringify({ type: 'events', events: batch }))
      batch = []
      chars = 0
    }
    for (const e of unsent) {
      const n = JSON.stringify(e).length
      if (batch.length === BATCH_EVENTS || chars + n > BATCH_CHARS) out()
      batch.push(e)
      chars += n
    }
    out()
    if (unsent.length) log.after = unsent[unsent.length - 1]!.seq
    if (ending) ws.send(JSON.stringify({ type: 'end' }))
  }
  const flush = () => {
    flushedAt = Date.now()
    if (firstSeq !== null && pending.length) {
      wire.push(...toWire(pending, firstSeq + wire.length))
      pending = []
    }
    size = 0
    send()
  }
  const connect = async () => {
    log.retry = undefined
    const ws = await deps.api.openLog(deps.machineId, id).catch(() => null)
    if (closed || !valid()) return ws?.close()
    if (!ws) return reconnect()
    log.ws = ws
    log.heard = Date.now()
    ws.addEventListener('message', (m) => {
      log.heard = Date.now()
      let said: { type?: string; after?: number; watched?: boolean; on?: boolean }
      try {
        said = JSON.parse(String(m.data))
      } catch {
        return
      }
      if (said.type === 'hello') {
        log.tries = 0
        log.after = Number.isInteger(said.after) ? said.after! : -1
        firstSeq ??= log.after + 1
        log.watched = said.watched === true
        flush()
      } else if (said.type === 'watched') {
        log.watched = said.on === true
        if (log.watched) flush()
      } else if (said.type === 'ended') ended()
      else if (said.type === 'stop') ask('ws')
    })
    ws.addEventListener('close', () => drop(ws))
    ws.addEventListener('error', () => {})
  }
  const drop = (ws: WebSocket) => {
    if (log.ws !== ws) return
    log.ws = null
    log.after = null
    reconnect()
  }
  const reconnect = () => {
    if (log.retry || lost || closed) return
    log.retry = setTimeout(() => void connect(), RECONNECT_MS[Math.min(log.tries++, RECONNECT_MS.length - 1)])
  }
  void connect()

  const event = (e: RunEvent) => {
    if (!valid()) return
    if (e.kind === 'message') messages.push(e.data.text)
    const content = ['message', 'tool_call', 'tool_call_update', 'plan'].includes(e.kind) || e.kind === 'phase' && !!e.data.contentAt || e.kind === 'status' && e.data.state === 'thinking'
    const immediate = e.kind === 'phase' || e.kind === 'status' || e.kind === 'retry' || content && !firstContent
    firstContent ||= content
    const stamped = Object.assign({}, e, { data: { ...e.data, eventAt: 'eventAt' in e.data ? e.data.eventAt : new Date().toISOString() } })
    const chars = JSON.stringify(stamped).length
    // Match RunLog's retention cap, including while disconnected or unwatched.
    if (bufferedChars + chars > 16 * 1024 * 1024) return
    bufferedChars += chars
    pending.push(stamped)
    size += chars
    if (immediate || log.watched && (e.kind === 'message' || size >= FLUSH_CHARS)) flush()
  }
  const flusher = setInterval(() => {
    if (log.watched && pending.length && Date.now() - flushedAt >= deps.flushMs) flush()
  }, Math.min(deps.flushMs, 1_000))
  const pinger = setInterval(() => {
    const ws = log.ws
    if (ws?.readyState !== WebSocket.OPEN) return
    if (Date.now() - log.heard <= deps.logPingMs * 2) return ws.send('ping')
    drop(ws)
    ws.close()
  }, deps.logPingMs)
  // 不依赖网络响应；休眠唤醒后的回调也必须先检查截止时间。
  const expiry = setInterval(valid, Math.min(1_000, deps.leaseMs))
  let renewing = false
  const renewer = setInterval(async () => {
    if (renewing || !valid()) return
    renewing = true
    const requestedAt = leaseNow()
    const renewed = await deps.api.renewJob(deps.machineId, id).catch(() => null).finally(() => { renewing = false })
    if (closed || !valid() || !renewed || lease.finished) return
    if (renewed.ok && !renewed.value.renewed) {
      // Cloud may have accepted the finish while its receipt is still in flight.
      if (!await lease.finishing && !lease.finished) await loseLease()
      return
    }
    if (!renewed.ok) return
    Object.assign(lease, requestedAt)
    if (renewed.value.stop) ask('renew')
    // A run quiet for a while is still running: its log must not end itself.
    if (!ending && log.ws?.readyState === WebSocket.OPEN) log.ws.send(JSON.stringify({ type: 'alive' }))
  }, deps.renewMs)
  return {
    event,
    out: (text: string) => {
      if (text) event({ kind: 'log', data: { text } })
    },
    adopt: (child: ChildProcess, cancel?: () => Promise<unknown> | undefined) => {
      if (child.pid) groups.add(child.pid)
      if (cancel) cancelChildren.set(child, cancel)
      children.add(child)
      child.on('close', () => children.delete(child))
      if (!valid() || asked) void kill(child)
    },
    stopChild: kill,
    idleTimeout: () => logRunner('task', 'stopping', { ...fields, reason: 'idle_timeout' }),
    onStop: (stop: () => Promise<void>) => {
      halt = stop
      if (lost || asked) stopWork()
    },
    /** What stopping the job's board runs is still doing. */
    halted: () => stopping,
    confirmed: async () => {
      await stopping
      if (!stopConfirmed) return false
      const until = Date.now() + deps.stopMs
      if (process.platform === 'win32') return children.size === 0
      while ([...groups].some(groupAlive)) {
        if (Date.now() >= until) return false
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return true
    },
    stop: loseLease,
    shutdown: () => interrupt(),
    requestStop: () => ask('renew'),
    lost: () => !valid(),
    asked: () => asked,
    whenAsked: askedOnce,
    /** The agent's messages so far. */
    said: () => messages.join('\n\n'),
    /** The rest sent and the log stored, or given up on after a while: `finish` comes after. */
    end: async () => {
      if (closed) return
      clearInterval(flusher)
      clearInterval(pinger)
      clearInterval(renewer)
      clearInterval(expiry)
      ending = !lost
      flush()
      if (ending) {
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([stored, new Promise<void>((resolve) => (timer = setTimeout(resolve, deps.endMs)))])
        clearTimeout(timer)
      }
      closed = true
      clearTimeout(log.retry)
      const ws = log.ws
      log.ws = null
      ws?.close()
      await stopping
    },
  }
}

/** Claim and run one job. Only a changed queue requires an immediate reread. */
export async function runJob(id: string, deps: Deps, track: (stop: () => Promise<void>) => void = () => {}, stopped = () => false, reply = false): Promise<'changed' | 'unchanged' | 'retry'> {
  followProxy()
  const lease = leaseNow()
  const claim = await deps.api.claimJob(deps.machineId, id, reply)
  if (!claim.ok) return api.temporaryCloudFailure(claim) ? 'retry' : 'unchanged'
  if (!claim.value.claimed) return claim.value.retired ? 'changed' : 'unchanged'
  const job = claim.value.job
  if (stopped()) return 'changed'
  if (!held(deps, lease)) {
    logRunner('task', 'stopping', { job: id, source: job.runtime, reason: 'lease_lost' })
    return 'changed'
  }
  if (!harnessByName(job.runtime)) {
    await finishOnCloud(job, deps, 'failed', 'This runtime is unavailable. Choose a supported runtime.')
    return 'changed'
  }
  if (job.chat || job.discussion) console.info('reply-dispatch', { event: 'claimed', job: id, at: new Date().toISOString() })
  const releases: (() => void)[] = []
  try {
    const akb = deps.akb()
    releases.push(hold(path.dirname(akb.shim)))
    releases.push(hold(akb.shim))
    await runClaimed(job, { ...deps, akb }, track, (dir) => releases.push(hold(dir)), lease)
  } finally {
    for (const release of releases) release()
    fs.rmSync(attachmentsOf(job), { recursive: true, force: true })
  }
  return 'changed'
}

interface JobScope {
  progress?: ReturnType<typeof conversationProgress>
  cancelTiming?: () => void
  waitingStream?: ReturnType<typeof streamOut>
}

/** `keep` keeps a project folder out of the cache's cleanup until the job ends. */
async function runClaimed(job: Job, deps: StepDeps, track: (stop: () => Promise<void>) => void, keep: (dir: string) => void, lease: Lease, replyStream?: ReturnType<typeof streamOut>): Promise<void> {
  const scope: JobScope = {}
  try { await runClaimedStep(job, deps, track, keep, lease, scope, replyStream) }
  finally {
    scope.progress?.cancel()
    scope.cancelTiming?.()
    await scope.waitingStream?.end()
  }
}

async function runClaimedStep(job: Job, deps: StepDeps, track: (stop: () => Promise<void>) => void, keep: (dir: string) => void,
  lease: Lease, scope: JobScope, replyStream?: ReturnType<typeof streamOut>): Promise<void> {
  const id = job.id
  const local = readCheckpoint(id)
  const sourceId = job.flow?.sync_recovery_of ?? job.syncRecoveryOf ?? job.recoveryOf
  const sourceCheckpoint = sourceId ? readCheckpoint(sourceId) : null
  const source = job.flow?.phase !== 'land' ? sourceCheckpoint : null
  const previous = local ?? source
  const priorExecution = !!previous && previous.started !== false
  const checkpoint: Checkpoint = previous ?? { pending: [], started: false, effects: false }
  const manual = job.manualRecovery === true
  if (!local && !manual && job.flow?.phase === 'land' && (job.attempt ?? 0) > 0) {
    const landed = sourceCheckpoint ?? (job.flow.session_from ? readCheckpoint(job.flow.session_from) : null)
    if (landed?.boardSync) checkpoint.boardSync = landed.boardSync
  }
  if (manual && !local) {
    delete checkpoint.retryRound
    delete checkpoint.syncRetries
    delete checkpoint.boardSync
    delete checkpoint.reconcileRetry
    delete checkpoint.syncFailure
    delete checkpoint.ending
    delete checkpoint.retryHistory
  }
  const verification = job.flow?.verify_delivery
  if (verification && !local) {
    delete checkpoint.ending
    delete checkpoint.syncFailure
    if (checkpoint.completed?.outcome !== 'done' || !verification.confirmed || checkpoint.completed.report.deliveryId !== verification.id) {
      delete checkpoint.completed
    }
  }
  checkpoint.retryRound ??= manual && !local ? id : sourceId ?? id
  const retryFile = retryFileOf(checkpoint.retryRound)
  const legacyAttempt = Math.max(1 + Math.max(job.flow?.recovery_attempts ?? 0, manual ? 0 : verification?.attempts ?? 0), manual && !local ? 1 : checkpoint.retry?.attempt ?? 1,
    ...Object.values(checkpoint.syncRetries ?? {}).map(retry => retry?.attempt ?? 1), checkpoint.reconcileRetry?.attempt ?? 1)
  const budget = retryBudget(retryFile, Math.min(MAX_RETRY_ATTEMPTS + 1, legacyAttempt))
  if (job.flow && checkpoint.flowResume !== undefined) job = { ...job, flow: { ...job.flow, resume: checkpoint.flowResume } }
  const flow = job.flow
  let ws: TaskFolder | null = null
  let verifiedFlow = false
  if (flow?.historical_recovery && source && !local) {
    for (const saved of [checkpoint.completed, checkpoint.boardContinuation]) {
      if (!saved) continue
      const { usage, costUsd, costIncomplete, runtimeCosts, attemptCosts, ...report } = saved.report
      saved.report = report
    }
  }
  // A legacy result can contain the last run of another card. Check the saved command's
  // ownership before replaying its report or turning a flow into a writeback conversation.
  if (flow && (priorExecution || sourceId) && job.projectDir) {
    const folder = folderFor(job)
    if (folder && !('refused' in folder)) {
      const ws = openTaskFolder(job, folder.cwd)
      const execution = local ? id : sourceId!
      if (!await stopFlowRuns(ws, { ...job, id: execution }, deps)) return
      const saved = await flowRunEvidence(ws, job, deps, execution, checkpoint.flowRun)
      if (!saved.stopped) return
      verifiedFlow = true
      checkpoint.flowRun = saved.run
      const reports = [checkpoint.completed?.report, checkpoint.ending?.report, checkpoint.boardContinuation?.report]
      if (saved.mismatched || reports.some(report => report?.card !== undefined && report.card !== ws.number)) {
        delete checkpoint.completed
        delete checkpoint.ending
        delete checkpoint.boardContinuation
        delete checkpoint.session
        delete checkpoint.retryHistory
        delete checkpoint.syncFailure
      }
    }
  }
  if (checkpoint.boardContinuation) job = { ...job, task: job.task ?? job.review?.tasks[0], flow: undefined, review: undefined, handoff: undefined, prompt: checkpoint.boardContinuation.prompt, resume: checkpoint.session, fork: false }
  const reply = !flow && isReply(job)
  const cardChat = reply && !!job.chat && !job.discussion
  const replyInput = reply && !checkpoint.boardContinuation ? job.replyInput : undefined
  const account = readSession()?.subject
  const generation = accountGeneration()
  const sameAccount = () => readSession()?.subject === account && accountGeneration() === generation
  const discussion = replyInput && job.discussion
  const discussionScope = discussion && account ? { account, discussion: discussion.id } : undefined
  let sessionContext: SentContext | undefined
  let replyContext: ReplyContext | undefined
  let replyReviewRevision: number | undefined
  const spent = (): JobReport | undefined => reply && checkpoint.attempts?.length && !(job.recoveryOf && !local && checkpoint.completed)
    ? { session: checkpoint.session, ...replySpent(checkpoint, job.runtime) } : undefined
  const retryHistory = (report?: JobReport) => mergeRetryHistory(checkpoint.retryHistory, report?.retries)
  const checkingArchive = cloudLanguage(job) === 'zh' ? '正在同步已保存的归档。' : 'Synchronizing the saved archive.'
  const finishClaimed: FinishJob = async (outcome, reason = '', said, landed) => {
    if (outcome === 'failed' && checkpoint.boardSync?.terminal) {
      reason = checkpoint.boardSync.terminal
      const taskFinished = checkpoint.boardSync.terminalCode === 'task_finished'
      const base = taskFinished && said ? (({ recovery: _, ...rest }) => rest)(said) : said
      said = {
        ...base,
        ...(!flow || flow.phase !== 'land' ? { processesStopped: true } : {}),
        ...(taskFinished ? { failure: taskFinishedFailure(reason) } : {}),
      }
    }
    const before = spent()
    let report = before ? { ...before, ...said } : said
    if (outcome === 'done' && ws && flow?.phase === 'implement' && report?.landReady?.deliveryId && !report.session) {
      const session = await recoveredImplementationSession(ws, job, deps, report.landReady.deliveryId)
      if (session) report = { ...report, ...session }
    }
    if (job.sessionKind === 'card_chat' && checkpoint.sessionReset && !report?.session) {
      report = { ...report, sessionReset: true }
    }
    if (flow && (flow.phase === 'land' || outcome === 'stopped') && !report?.processesStopped) {
      const stream = watching()
      if (stream.asked()) await stream.halted()
      if (!await stream.confirmed() || ws && !await confirmFlowStopped(ws, job, deps)) return
      report = { ...report, processesStopped: true }
    }
    if (reply && (outcome === 'stopped' || report?.stopped) && !report?.reply && checkpoint.partialReply) {
      report = { ...report, reply: checkpoint.partialReply }
    }
    if (reply && outcome === 'failed' && !report?.stopped && checkpoint.completed?.outcome !== 'done') {
      if (report) report = { ...report, reply: undefined, parts: undefined }
      delete checkpoint.replyParts
    }
    if (reply && checkpoint.replyParts && report) {
      const stream = watching()
      const parts = await saveReplyImages(checkpoint.replyParts.parts, checkpoint.replyParts.cwd, async (key, bytes, mime) => {
        const saved = checkpoint.replyImages?.job === id ? checkpoint.replyImages.files[key] : undefined
        if (saved) return saved
        if (outcome !== 'done' || report?.stopped || checkpoint.syncFailure || stream.asked() || stream.lost()) return { status: 'not_saved' }
        const uploaded = await sync(`reply-image:${key}`, () => deps.api.uploadReplyImage(deps.machineId, id, key, bytes, mime))
        if (!uploaded.ok) return { status: 'not_saved' }
        if (checkpoint.replyImages?.job !== id) checkpoint.replyImages = { job: id, files: {} }
        checkpoint.replyImages.files[key] = uploaded.value
        persist()
        return uploaded.value
      })
      if (stream.lost()) return
      if (parts) report = { ...report, parts, reply: parts.filter(p => p.type === 'text').map(p => p.text).join('') }
      if (outcome === 'done' && checkpoint.syncFailure) outcome = 'failed'
    }
    if (outcome === 'failed' && checkpoint.syncFailure && !checkpoint.boardSync?.terminal) {
      const { failure: saved, pause, safe } = checkpoint.syncFailure
      const failure = saved.summary === checkingArchive && flow?.phase === 'land' ? { ...saved, summary: resumeArchive(job) } : saved
      const recovery = report?.recovery ?? (reply && safe && (checkpoint.completed?.outcome === 'done' || checkpoint.ending)
        ? { safe: false, resumable: true, stopped: true } : reply && safe ? replyRecovery(job, checkpoint, true) : undefined)
      report = { ...report, failure: buildFailureDetail(failure, pause, safe), ...(recovery ? { recovery } : {}) }
      if (pause === 'limit' && job.flow) reason = 'task_retry_exhausted: ' + failure.summary
      else reason = failure.summary
    }
    const alreadyMerged = !!said?.deliveryCompleted || !!said?.landReady
      || !!said?.deliveryId && said.deliveryId === checkpoint.boardContinuation?.report.deliveryId
    if (checkpoint.boardContinuation && (checkpoint.boardContinuation.report.deliveryCompleted || checkpoint.boardContinuation.freshSession) && !alreadyMerged) {
      report = continuationResult(report ?? {})
    }
    if (reply && outcome === 'failed' && !report?.recovery && report?.failure?.safeToRetry !== false && checkpoint.started === false
        && (!(job.recoveryOf || job.manualRecovery) || previous || job.retryReplay === true)
        && checkpointRecovery(job, checkpoint, true) === 'replay') {
      report = { ...report, recovery: replyRecovery(job, checkpoint, true) }
      saveCheckpoint(id, checkpoint)
    }
    const retries = retryHistory(report)
    if (outcome === 'done' && retries.length) report = { ...report, retries }
    const recoveryAttempts = budget.attempt() - 1
    if (flow && report && !report.review &&
        (report.deliveryId && report.deliveryCompleted === false ||
         recoveryAttempts > 0 && (report.deliveryId || report.deliveryCompleted === false || flow.verify_delivery))) {
      report = { ...report, recoveryAttempts }
    }
    if (before && outcome === 'failed' && checkpoint.completed?.outcome !== 'done') {
      checkpoint.completed = { outcome, reason, report: report! }
      saveCheckpoint(id, checkpoint)
    }
    if (await settle(outcome, reason, report)) landed?.()
  }
  if (replyInput && manual && !previous && !job.retryReplay) checkpoint.submissionUnknown = true
  const updating = checkpoint.updating === true
  const recovering = updating || !!checkpoint.taskRecovery || !!sourceId || manual || !!checkpoint.retry?.pending || !!previous?.boardContinuation
  const persist = () => {
    checkpoint.updating ||= readCheckpoint(id)?.updating
    saveCheckpoint(id, checkpoint)
  }
  const failBoardSync = (reason: string, code: string) => {
    const state = checkpoint.boardSync ??= { rounds: 0 }
    state.terminal ??= reason
    state.terminalCode ??= code
    persist()
    return { ok: false as const, code: state.terminalCode, error: state.terminal }
  }
  const claim = job.claim
  if (checkpoint.executionTimingClaim !== claim) {
    checkpoint.executionTimings = checkpoint.executionTimings?.filter(run => run.endedAt !== undefined)
    checkpoint.executionTimingClaim = claim
  }
  let timingRequest: ReturnType<typeof api.renewJob> | undefined
  let timingRetry: ReturnType<typeof setTimeout> | undefined
  let timingClosed = false
  scope.cancelTiming = () => {
    timingClosed = true
    clearTimeout(timingRetry)
  }
  async function publishTimings() {
    if (!claim || timingClosed || !held(deps, lease)) return
    if (timingRequest) return timingRequest
    const batch = checkpoint.executionTimings?.slice(0, 50)
    if (!batch?.length) return
    clearTimeout(timingRetry)
    const sentAt = leaseNow()
    timingRequest = (async () => {
      const result = await deps.api.renewJob(deps.machineId, id, { claim, executionTimings: batch })
      if (timingClosed || !held(deps, lease)) return result
      if (result.ok) {
        if (!result.value.renewed) { await watching().stop(); return result }
        if (sentAt.monotonic > lease.monotonic) Object.assign(lease, sentAt)
        checkpoint.executionTimings = checkpoint.executionTimings?.filter(timing => !batch.includes(timing))
        persist()
        if (result.value.stop) watching().requestStop()
      }
      if (checkpoint.executionTimings?.length) {
        timingRetry = setTimeout(() => void publishTimings(), result.ok && result.value.renewed ? 0 : 5_000)
        timingRetry.unref()
      }
      return result
    })().finally(() => { timingRequest = undefined })
    return timingRequest
  }
  const recordTiming = (timing: ExecutionTiming) => {
    if (!job.task || !claim || timingClosed || !held(deps, lease)) return
    const previous = checkpoint.executionTimings?.find(run => run.id === timing.id)
    if (previous && (previous.endedAt !== undefined || timing.endedAt === undefined)) return
    checkpoint.executionTimings = [...(checkpoint.executionTimings ?? []).filter(run => run.id !== timing.id), timing]
    persist()
    void publishTimings()
  }
  const starting = () => {
    checkpoint.started = true
    delete checkpoint.updating
    delete checkpoint.interrupted
    saveCheckpoint(id, checkpoint)
  }
  if (manual && !local && checkpoint.completed?.outcome !== 'done') {
    if (checkpoint.completed?.outcome === 'failed') {
      delete checkpoint.completed
      delete checkpoint.attempts
      delete checkpoint.partialReply
    }
    checkpoint.retry = { since: Date.now(), attempt: 1 }
    delete checkpoint.retryPause
    delete checkpoint.failure
    delete checkpoint.launching
  }
  const protocolFork = usesProtocolFork(job.runtime) && job.fork === true
  const forkSource = checkpoint.sessionReset ? undefined : job.fork ? job.resume : checkpoint.forkSource
  if (forkSource && checkpoint.submitted !== true) {
    checkpoint.forkSource = forkSource
    if (checkpoint.session === forkSource) delete checkpoint.session
  } else if (checkpoint.sessionReset) {
    delete checkpoint.forkSource
  }
  // A Cloud replay receipt describes a turn that never ran, not the carried conversation.
  if (manual && !local && job.retryReplay && !checkpoint.completed && replayable(checkpoint)) delete checkpoint.session
  if (!forkSource && !checkpoint.sessionReset && (!previous || checkpoint.started === false) && !job.retryReplay) checkpoint.session ??= job.resume ?? undefined

  const runtimeInfo = (): RetryRuntime => ({ connector: job.runtime, name: null, model: job.model ?? null })
  const buildFailureDetail = (
    failure: ExecutionFailure | undefined,
    pause: RetryPause,
    safeToRetry: boolean,
    sessionAction?: SessionAction,
    fallbackSummary?: string,
  ): FailureDetail => {
    const history = retryHistory(checkpoint.completed?.report)
    const summary = clipSummary(failure?.summary || fallbackSummary || pauseLine(pause, cloudLanguage(job) === 'zh')) || 'Execution failed.'
    const detail = clipDetail(failure?.detail)
    return {
      summary,
      ...(detail && detail !== summary ? { detail } : {}),
      ...(failure?.code ? { code: failure.code } : {}),
      source: failure?.source ?? 'runtime',
      runtime: runtimeInfo(),
      attempt: Math.min(MAX_RETRY_ATTEMPTS, Math.max(1, budget.attempt() - 1)),
      maxAttempts: MAX_RETRY_ATTEMPTS,
      pauseReason: pause,
      safeToRetry,
      ...(sessionAction ? { sessionAction } : {}),
      history,
    }
  }

  const pauseRecovery = (pause: RetryPause, stopped: boolean) => {
    const recovery = replyRecovery(job, checkpoint, stopped)
    const effectivePause: RetryPause = pause === 'unsafe' && (recovery.resumable || recovery.safe) ? 'manual' : pause
    checkpoint.retryPause = effectivePause
    if (checkpoint.retry) delete checkpoint.retry.pending
    persist()
    const safeToRetry = effectivePause !== 'unsafe' && (recovery.safe || recovery.resumable)
    const sessionAction: SessionAction | undefined = effectivePause === 'unsafe' ? 'pause_unsafe' : recovery.safe ? 'reset_replay' : recovery.resumable ? 'resume' : undefined
    const zh = cloudLanguage(job) === 'zh'
    const diagnostic = effectivePause === 'unsafe' ? resumeBlocked({
      stopped, session: checkpoint.session,
      unconfirmedCleanup: checkpointHasUnconfirmedCleanup(checkpoint),
    }, zh) : undefined
    const note = diagnostic || pauseLine(effectivePause, zh)
    const failureDetail = buildFailureDetail(checkpoint.failure, effectivePause, safeToRetry, sessionAction, note)
    const reason = [checkpoint.failure?.summary, note].filter(Boolean).join('\n')
    return finishClaimed('failed', effectivePause === 'unsafe' && reply ? 'recovery_unsafe' : reason, {
      ...(reply ? { recovery } : {}),
      failure: failureDetail,
    })
  }
  const watching = () => {
    const stream = replyStream ?? (scope.waitingStream ??= streamOut(deps, job, lease))
    track(stream.shutdown)
    return stream
  }
  const recoveryState = async (state: api.TaskRecovery | null) => {
    if (state) checkpoint.taskRecovery = state
    else delete checkpoint.taskRecovery
    persist()
    const stream = watching()
    const sentAt = leaseNow()
    const renewed = await deps.api.renewJob(deps.machineId, id, { taskRecovery: state })
    if (renewed.ok) {
      if (!renewed.value.renewed) await stream.stop()
      else {
        if (state?.code !== 'allowance') Object.assign(lease, sentAt)
        if (renewed.value.stop) stream.requestStop()
      }
    }
    if (renewed.ok && renewed.value.projectDir && !job.projectDir) job = { ...job, projectDir: renewed.value.projectDir }
    return renewed
  }
  const waitForAccess = async (code: 'folder' | 'login', ready: () => boolean | Promise<boolean>) => {
    const stream = watching()
    while (!stream.asked() && !stream.lost()) {
      if (await ready()) {
        if (checkpoint.taskRecovery?.code === code) await recoveryState(null)
        return !stream.asked() && !stream.lost()
      }
      const status = await recoveryState({ code })
      if (status.ok && !status.value.renewed) return false
      await waitForRetry(Date.now() + deps.retryMs, stream.whenAsked)
    }
    return false
  }
  function retryEvent(stream: ReturnType<typeof streamOut>, record: RetryRecord, state: 'waiting' | 'retrying' | 'recovered' | 'paused',
    attempt: number, at?: number) {
    stream.event({ kind: 'retry', data: { ...record, state, attempt: Math.max(1, attempt), maxAttempts: MAX_RETRY_ATTEMPTS,
      ...(at === undefined ? {} : { nextRetryAt: new Date(at).toISOString() }) } })
  }
  const quietArchiveSync = (step: SyncStep) => flow?.phase === 'land' && (step === 'publish' || step === 'repair' || step === 'confirm'
    || step === 'finish' && !!checkpoint.ending?.report?.archive)
  function schedule(step: SyncStep, failure: ExecutionFailure, backoff = deps.syncBackoff ?? syncBackoff) {
    const attempt = budget.attempt()
    const record = retryRecord(failure, attempt, runtimeInfo())
    if (!quietArchiveSync(step)) checkpoint.retryHistory = [...(checkpoint.retryHistory ?? []), record]
    const decision = planRetry(failure, attempt, Date.now(), next => backoff(next - 1))
    if ('plan' in decision) {
      checkpoint.syncRetries ??= {}
      checkpoint.syncRetries[step] = { attempt, at: decision.plan.at, record }
    }
    else checkpoint.syncFailure = { failure, pause: decision.pause, safe: true }
    persist()
    return { decision, record, attempt }
  }
  const sync: Sync = async (step, operation) => {
    const stream = watching()
    const archiveSync = quietArchiveSync(step)
    const reportsStop = step === 'finish' && (checkpoint.ending?.outcome === 'stopped' || checkpoint.ending?.report?.stopped)
    const stopped = () => stream.lost() || stream.asked() && !reportsStop
    let recovered: RetryRecord | undefined
    let showedRecovery = false
    while (!stopped()) {
      const pending = checkpoint.syncRetries?.[step]
      let renewalFailure: Extract<api.Call<unknown>, { ok: false }> | undefined
      if (pending) {
        const record = pending.record ?? checkpoint.retryHistory?.at(-1)
        if (record && !archiveSync) retryEvent(stream, record, 'waiting', budget.attempt(), pending.at)
        stream.event({ kind: 'status', data: { state: 'retrying', source: 'sync' } })
        await waitForRetry(pending.at, reportsStop ? undefined : stream.whenAsked)
        if (stopped()) return syncStopped
        const next = budget.take()
        if (next === undefined) {
          const failure = record ? makeFailure(record.source, record.summary, record) : makeFailure('sync', 'The automatic retry limit was reached.')
          delete checkpoint.syncRetries![step]
          checkpoint.syncFailure = { failure, pause: 'limit', safe: true }
          persist()
          return { ok: false, error: failure.summary, code: 'retry_exhausted' }
        }
        if (record && !archiveSync) retryEvent(stream, record, 'retrying', next - 1)
        recovered = record
        if (step !== 'finish' && step !== 'renew') {
          const requestedAt = leaseNow()
          const renewed = await deps.api.renewJob(deps.machineId, id)
          if (!renewed.ok) renewalFailure = renewed
          else {
            if (!renewed.value.renewed) { await stream.stop(); return syncStopped }
            Object.assign(lease, requestedAt)
            if (renewed.value.stop) stream.requestStop()
            const waitingForWrites = checkpoint.taskRecovery?.code === 'allowance'
            if (flow && !stopped() && !verification && !waitingForWrites) {
              await recoveryState({ code: 'recovering', attempt: next - 1,
                ...(step === 'publish' || step === 'prepare' ? { step: 'sync' as const } : {}) })
              showedRecovery = true
            }
          }
          if (stopped()) return syncStopped
        }
      }
      const result = renewalFailure ?? await operation()
      if (pending && checkpoint.syncRetries?.[step] === pending) {
        delete checkpoint.syncRetries![step]
        persist()
      }
      if (stopped()) return syncStopped
      if (result.ok) {
        if (showedRecovery || checkpoint.taskRecovery?.code === 'allowance') {
          await recoveryState(null)
        }
        if (recovered) {
          if (!archiveSync) retryEvent(stream, recovered, 'recovered', budget.attempt() - 1)
          stream.event({ kind: 'status', data: { state: 'running', source: 'sync' } })
        }
        return result
      }
      const blocked = flow && !reportsStop ? writeBlock(result) : undefined
      if (archiveSync) logSync('land.archive', { step, job: id, task: job.task, code: result.code, status: result.status, error: result.error })
      const failure = archiveSync && !blocked ? makeFailure('sync', checkingArchive, { code: result.code })
        : result.failure ?? makeFailure('sync', result.error, { code: result.code })
      if (!retryableSync(result) && !blocked) {
        if (!archiveSync) {
          checkpoint.retryHistory = [...(checkpoint.retryHistory ?? []), retryRecord(failure, budget.attempt(), runtimeInfo())]
          persist()
        }
        return result
      }
      if (blocked) await recoveryState({ code: blocked })
      const { decision, record, attempt } = schedule(step, failure, blocked || step === 'finish' ? () => deps.retryMs : undefined)
      if ('pause' in decision) {
        if (!archiveSync) retryEvent(stream, record, 'paused', attempt - 1)
        return decision.pause === 'limit' ? { ...result, code: 'retry_exhausted' } : result
      }
    }
    return syncStopped
  }
  const recover = <T>(failure: ExecutionFailure, operation: () => Promise<api.Call<T>>) => {
    if (checkpoint.boardSync?.terminal) return Promise.resolve({ ok: false as const, code: checkpoint.boardSync.terminalCode ?? 'sync_repair_failed', error: checkpoint.boardSync.terminal })
    if (flow?.phase === 'land' && (failure.source === 'validation' || failure.source === 'sync')) {
      logSync('land.archive_repair', { job: id, task: job.task, failure })
      failure = makeFailure(failure.source, checkingArchive, { code: failure.code, retryAfterMs: failure.retryAfterMs })
    }
    if (!checkpoint.syncRetries?.repair && 'pause' in schedule('repair', failure).decision) {
      const error = quietArchiveSync('repair') ? resumeArchive(job) : failure.summary
      return Promise.resolve({ ok: false as const, error, code: 'retry_exhausted', failure })
    }
    return sync('repair', operation)
  }
  async function settle(outcome: Outcome, reason = '', report?: JobReport): Promise<boolean> {
    const prior = checkpoint.ending
    const archive = flow?.phase === 'land' && outcome === 'done' && report?.archive
    const ending = checkpoint.ending = { outcome, reason, report,
      unconfirmed: prior?.outcome === outcome && prior.unconfirmed,
      refreshArchive: !!archive && prior?.refreshArchive }
    persist()
    const reportFinish = async (): Promise<api.Call<boolean>> => {
      if (!held(deps, lease)) return syncStopped
      while (checkpoint.executionTimings?.length && claim && !timingClosed) {
        const timing = await publishTimings()
        if (!timing) break
        if (!timing.ok && retryableSync(timing)) return timing
        if (!timing.ok || !timing.value.renewed) break
      }
      if (!held(deps, lease)) return syncStopped
      if (ending.unconfirmed) {
        const remote = await api.readJob(id)
        if (!remote.ok) return remote
        if (remote.value.job.state === 'finished') {
          lease.finished = true
          const acknowledged = remote.value.job.outcome === outcome
          if (acknowledged) logRunner('task', 'finish', { job: id, source: job.runtime, outcome, acknowledged })
          return { ok: true, value: acknowledged }
        }
        const requestedAt = leaseNow()
        const renewed = await deps.api.renewJob(deps.machineId, id)
        if (!renewed.ok) return renewed
        if (!renewed.value.renewed) { await watching().stop(); return { ok: true, value: false } }
        Object.assign(lease, requestedAt)
        if (renewed.value.stop && outcome !== 'stopped' && !report?.stopped) {
          watching().requestStop()
          return syncStopped
        }
      }
      ending.unconfirmed = true
      persist()
      const result = await finishOnCloud(job, deps, outcome, reason, report, lease)
      if (result.ok) return { ok: true, value: result.value.finished }
      return result
    }
    let sent = ending.refreshArchive
      ? { ok: false as const, code: 'version_conflict', error: 'The saved archive versions need to be refreshed.' }
      : await sync('finish', reportFinish)
    if (archive && ws && !sent.ok && sent.code === 'version_conflict') {
      const folder = ws
      const stream = watching()
      ending.refreshArchive = true
      persist()
      sent = await repairBoardSync(folder, 'writeback', async () => {
        const stopped = () => stream.asked() || stream.lost()
        const pulled = await pullTaskChanges(folder, stopped)
        if (!pulled.ok) return pulled
        const pushed = await push(folder, { id, machineId: deps.machineId }, stopped)
        if (!pushed.ok) return pushed
        const current = syncedArchive(folder)
        if (!current) return { ok: false, code: 'land_archive_sync', error: 'The saved archive versions are not ready.' }
        report = ending.report = { ...report, archive: current }
        return reportFinish()
      }, report)
    }
    if (sent.ok && sent.value) {
      if (outcome === 'done' && checkpoint.reviewMarks) markReviewed(checkpoint.reviewMarks)
      if (archive && ws) {
        await confirmLandArchive(ws, id)
      }
      const savedWriteback = checkpoint.boardSync?.terminal && checkpoint.boardSync.terminalCode !== 'task_finished'
        && (checkpoint.completed?.outcome === 'done' || checkpoint.boardContinuation)
      if (outcome !== 'failed' || !savedWriteback && !report?.recovery && (!job.task || !report?.failure?.safeToRetry)) clearCheckpoint(id)
      return true
    }
    if (watching().asked() && outcome !== 'stopped' && !report?.stopped) return settle('stopped', '', { ...report, stopped: true })
    if (archive && !sent.ok && held(deps, lease) && !watching().asked() && sent.code !== 'stopped') {
      const stream = watching()
      if (sent.code === 'runner_job_lost') { await stream.stop(); return false }
      const protocol = boardProtocolRefusal(sent, cloudLanguage(job) === 'zh')
      if (protocol) failBoardSync(protocol, sent.code === 'task_finished' ? 'task_finished' : 'sync_repair_failed')
      const action = checkpoint.boardSync?.terminal ?? landArchiveRefusal(job, sent)
      stream.event({ kind: 'error', data: { text: action } })
      if (!checkpoint.boardSync?.terminal) await stream.end()
      if (!stream.lost()) {
        const failedReport = checkpoint.boardSync?.terminalCode === 'task_finished'
          ? { ...(report ? (({ recovery: _, ...rest }) => rest)(report) : {}), archive: undefined, failure: taskFinishedFailure(action) }
          : { ...report, archive: undefined }
        await settle('failed', action, failedReport)
      }
      return false
    }
    if (!sent.ok && sent.code === 'retry_exhausted' && checkpoint.syncFailure && outcome !== 'failed' && outcome !== 'stopped') {
      // The final failure report is separate from attempts to publish the saved result.
      const failure = checkpoint.syncFailure.failure
      const failed: JobReport = { ...report, failure: buildFailureDetail(failure, 'limit', true),
        ...(reply ? { recovery: { safe: false, resumable: true, stopped: true } } : {}) }
      const remote = await api.readJob(id)
      if (remote.ok && remote.value.job.state === 'finished') {
        clearCheckpoint(id, { keepReviewMarks: remote.value.job.outcome === 'done' })
        return remote.value.job.outcome === outcome
      }
      checkpoint.ending = { outcome: 'failed', reason: failure.summary, report: failed, unconfirmed: true }
      persist()
      if (held(deps, lease) && remote.ok) {
        const result = await finishOnCloud(job, deps, 'failed', failure.summary, failed, lease)
        if (result.ok && result.value.finished) return false
      }
    }
    return false
  }
  const replayingArchive = flow?.phase === 'land' && checkpoint.ending?.outcome === 'done' && !!checkpoint.ending.report?.archive
  if (checkpoint.boardSync?.active) {
    if (!await stopCheckpointProcess(checkpoint.boardSync.active, deps.stopMs)) return
    finishSyncRepair(id, checkpoint)
  }
  if (checkpoint.boardSync?.terminal) {
    return finishClaimed('failed', checkpoint.boardSync.terminal, {
      ...(checkpoint.ending?.report ?? checkpoint.completed?.report), processesStopped: true,
    })
  }
  if (checkpoint.ending && !replayingArchive) {
    const { outcome, reason, report } = checkpoint.ending
    await settle(outcome, reason, report)
    return
  }
  if (checkpoint.syncFailure && !replayingArchive) {
    return finishClaimed('failed', checkpoint.syncFailure.failure.summary, checkpoint.completed?.report)
  }
  if (!replyStream && previous && !usesBoardRun(job, checkpoint)
    && !await stopReply(local ? id : sourceId ?? id, deps.stopMs)) {
    return reply ? pauseRecovery('unsafe', false) : finishClaimed('failed', recoveryBlocked(job), {
      failure: buildFailureDetail(checkpoint.failure, 'unsafe', false, 'pause_unsafe', recoveryBlocked(job)),
    })
  }

  if (!usesBoardRun(job, checkpoint)) {
    const hadRetryCount = !!checkpoint.retry
    const retry = checkpoint.retry ??= { since: Date.now(), attempt: 1 }
    if (!checkpoint.completed) {
      const preSubmitReplayable = checkpointRecovery(job, checkpoint, true, retry.pending?.failure ?? checkpoint.failure, manual) === 'replay'
      if (job.runtime === 'antigravity') {
        const manualReplay = manual && (job.retryReplay === true && !previous || !!previous && preSubmitReplayable)
        const expectedSession = job.fork ? undefined : job.resume
        if (manual && !manualReplay && (!previous || !checkpoint.session || expectedSession && expectedSession !== checkpoint.session)) {
          const reason = cloudLanguage(job) === 'zh' ? '无法核实本任务的原 Antigravity 会话。'
            : 'Could not verify the original Antigravity session for this task.'
          checkpoint.failure = makeFailure('runtime', reason, { code: 'session_mismatch' })
          return pauseRecovery('unsafe', !!previous)
        }
        if (retry.pending) {
          const decision = planRetry(retry.pending.failure, budget.attempt(), Date.now(), deps.replyBackoff, false, job.runtime)
          if ('pause' in decision) {
            checkpoint.failure = retry.pending.failure
            delete retry.pending
            checkpoint.retryPause ??= decision.pause
          }
        }
        if (!manual && !retry.pending && (checkpoint.retryPause || antigravityPausedFailure(checkpoint.failure))) {
          const recovery = checkpointRecovery(job, checkpoint, true, checkpoint.failure)
          return pauseRecovery(recovery === 'unsafe' ? 'unsafe' : checkpoint.retryPause ?? 'manual', true)
        }
      }
      if (!previous && recovering && !(manual && (job.retryReplay === true || !!checkpoint.session))) return pauseRecovery('unsafe', true)
      if (retry.at !== undefined || !Number.isSafeInteger(retry.attempt) || retry.attempt < 1) return pauseRecovery('unsafe', true)
      if (requiresOriginalSession(job.runtime) && recovering && checkpoint.started && !checkpoint.session && !preSubmitReplayable) {
        const msg = `${harnessByName(job.runtime)?.label.replace(/ CLI$/, '')} did not record a conversation ID before interruption. The original session cannot be resumed.`
        return finishClaimed('failed', msg, {
          failure: buildFailureDetail(makeFailure('runtime', msg, { code: 'session_not_found' }), 'unsafe', false, 'pause_unsafe', msg),
        })
      }
      if (!replyStream && priorExecution && !(manual && !local) && !retry.pending && !checkpoint.boardContinuation) {
        if (!recovering || reply && !hadRetryCount) return pauseRecovery('unsafe', true)
        if (!updating || checkpoint.interrupted || checkpoint.failure) {
          const failure = checkpoint.failure ?? makeFailure('runner', 'The Runner was interrupted.', { code: 'runner_interrupted' })
          checkpoint.failure = failure
          const decision = planRetry(failure, budget.attempt(), Date.now(), deps.replyBackoff, false, job.runtime)
          checkpoint.retryHistory = [...(checkpoint.retryHistory ?? []), retryRecord(failure, budget.attempt(), runtimeInfo())]
          if ('pause' in decision) return pauseRecovery(decision.pause, true)
          retry.pending = decision.plan
        }
      }
      if (retry.pending) checkpoint.failure = retry.pending.failure
    }
  }
  const pendingRetry = checkpoint.retry?.pending
  const recoveryFailure = pendingRetry?.failure ?? checkpoint.failure
  const directRecovery = (recovering || priorExecution) && !usesBoardRun(job, checkpoint)
    ? checkpointRecovery(job, checkpoint, true, recoveryFailure, manual) : undefined
  if (directRecovery === 'unsafe') return reply ? pauseRecovery('unsafe', true) : finishClaimed('failed', recoveryBlocked(job), {
    failure: buildFailureDetail(checkpoint.failure, 'unsafe', false, 'pause_unsafe', recoveryBlocked(job)),
  })
  const replay = directRecovery === 'replay'
  if (directRecovery === 'resume' && checkpoint.started !== false) job = { ...job, resume: checkpoint.session, fork: false }
  if (replay) {
    const source = isSessionMissingFailure(recoveryFailure) || checkpoint.sessionReset ? null : forkSource
    if (!source) delete checkpoint.forkSource
    job = { ...job, resume: source ?? null, fork: !!source }
  }
  if (directRecovery === 'resume' && manual && !previous) job = { ...job, resume: checkpoint.session, fork: false }
  if (protocolFork && checkpoint.sessionReset && job.fork) job = { ...job, resume: null, fork: false }
  if (reply || !recovering || previous) persist()
  if (job.handoff?.kind === 'execution') {
    if (recovering) job = { ...job, handoff: { ...job.handoff, recovering: true } }
    const handoff = job.handoff!

    const runtime = (await deps.runtimes()).find((r) => r.name === job.runtime)
    if (!runtime?.installed || runtime.loggedIn === false) return finishClaimed('failed', '目标运行工具已不可用，请安装并登录后重试。')
    const managed = ensureManagedProjectFolder(job.projectDir, job.project)
    if (managed && job.project) writeProjectMarker(managed, job.project)
    const folder = managed ?? authorizedFolder(job.projectDir, job.project)
    if (!folder) return finishClaimed('failed', '目标目录授权已变化。')
    if (handoff.action === 'runtime') job = { ...job, projectDir: folder, resume: null, fork: false }
    if (handoff.action === 'continue') {
      const progress = progressFolder(job, folder)
      if (!progress || !handoff.recovering && (!handoff.evidence || progressEvidence({ ...job, flow: job.flow ? { ...job.flow, verb: handoff.verb ?? job.flow.verb } : job.flow }, progress) !== handoff.evidence)) {
        return finishClaimed('failed', '本地进度已变化，请重新检查。')
      }
      job = { ...job, projectDir: progress }
    }
    if (handoff.action === 'restart') {
      try { job = { ...job, projectDir: restartFolder(job, folder), resume: null, fork: false } }
      catch { return finishClaimed('failed', '无法准备新隔离目录，已有文件已保留。') }
    }
  }
  const authorize = async (checkCloudFolder = true) => !deps.authorize ? { ok: true as const, value: true } : sync('authorize', async () => {
    const allowed = await deps.authorize!(flow ? { ...job, flow } : job, checkCloudFolder)
    return typeof allowed === 'boolean' ? { ok: true, value: allowed } : allowed
  })
  const unauthorized = async (allowed: api.Call<boolean>, report?: JobReport) => {
    const stream = scope.waitingStream ?? replyStream
    await stream?.end()
    if (stream?.lost()) return
    if (stream?.asked()) return finishClaimed('stopped', '', report)
    return finishClaimed('failed', allowed.ok ? (cloudLanguage(job) === 'en' ? 'Project folder access changed. Confirm access and retry.' : '项目目录授权已变化，请重新确认后重试。') : syncRefusal(job, allowed), report)
  }
  const folderReady = () => !!job.projectDir && !('refused' in folderFor(job))
  if (flow?.review_revision !== undefined && flow.verb !== 'discard' && job.task && !await waitForAccess('folder', folderReady)) {
    if (watching().asked()) return finishClaimed('stopped')
    return unauthorized({ ok: true, value: false })
  }
  const allowed = await authorize()
  if (!allowed.ok || !allowed.value) return unauthorized(allowed)
  if (job.flow && job.flow.verb !== 'discard' && job.task && !folderReady()) {
    return unauthorized({ ok: true, value: false })
  }
  if (job.secret) return runSecret(job, deps)
  if (job.test) return runTest(job, deps, lease)

  const waitingStream = pendingRetry || job.task || reply ? watching() : replyStream
  if (verification && job.task) {
    const current = await sync('review', () => deps.api.readTask(job.task!))
    if (!current.ok) return unauthorized(current)
    const review = current.value.review
    if (!review || flow?.review_revision !== review.revision || !reviewAllows(reviewAuthorization(review), 'implement')) {
      return finishClaimed('failed', 'This execution no longer has review authorization.')
    }
  }
  if (verification && !checkpoint.verifyingDelivery && !manual) {
    await recoveryState({ code: 'recovering', attempt: Math.min(budget.attempt(), MAX_RETRY_ATTEMPTS) })
    const failure = makeFailure('sync', 'Checking the saved delivery and archive.', { code: 'task_delivery_unverified' })
    const ready = await recover(failure, async () => {
      checkpoint.verifyingDelivery = true
      persist()
      return { ok: true, value: undefined }
    })
    if (!ready.ok) return finishClaimed(watching().asked() ? 'stopped' : 'failed', ready.error)
  }
  if (pendingRetry && waitingStream) {
    const stream = waitingStream
    track(stream.shutdown)
    stream.event({ kind: 'log', data: { text: '[chat-recovery] waiting' } })
    stream.event({
      kind: 'retry',
      data: {
        state: 'waiting',
        source: pendingRetry.failure.source,
        runtime: runtimeInfo(),
        attempt: Math.min(MAX_RETRY_ATTEMPTS, budget.attempt()),
        maxAttempts: pendingRetry.of,
        summary: pendingRetry.failure.summary,
        ...(pendingRetry.failure.detail ? { detail: pendingRetry.failure.detail } : {}),
        ...(pendingRetry.failure.code ? { code: pendingRetry.failure.code } : {}),
        nextRetryAt: new Date(pendingRetry.at).toISOString(),
        ...(pendingRetry.sessionAction ? { sessionAction: pendingRetry.sessionAction } : {}),
        at: new Date().toISOString(),
      },
    })
    await waitForRetry(pendingRetry.at, stream.whenAsked)
    const finishWait = async (pause: RetryPause) => {
      await stream.end()
      if (stream.lost()) return
      if (stream.asked()) {
        if (checkpoint.retry) delete checkpoint.retry.pending
        persist()
        return finishClaimed(job.runtime === 'antigravity' ? 'stopped' : 'done', '', {
          session: checkpoint.session, ...(checkpoint.partialReply ? { reply: checkpoint.partialReply } : {}), stopped: true,
        })
      }
      return pauseRecovery(pause, true)
    }
    if (stream.asked() || stream.lost()) return finishWait('authorization')
    const allowed = await authorize()
    if (!allowed.ok || !allowed.value) return unauthorized(allowed)
    const requestedAt = leaseNow()
    const renewed = await sync('renew', () => deps.api.renewJob(deps.machineId, id))
    if (!renewed.ok) return unauthorized(renewed)
    if (!renewed.value.renewed) await stream.stop()
    else if (renewed.value.stop) stream.requestStop()
    if (stream.asked() || stream.lost()) return finishWait('authorization')
    Object.assign(lease, requestedAt)
  }

  if (recovering && !pendingRetry) {
    if (job.flow && !verification && !Object.keys(checkpoint.syncRetries ?? {}).length) await recoveryState({ code: 'recovering', attempt: Math.min(MAX_RETRY_ATTEMPTS, Math.max(1, budget.attempt() - 1)) })
    let requestedAt = leaseNow()
    const renewed = await sync('renew', () => {
      requestedAt = leaseNow()
      return deps.api.renewJob(deps.machineId, id)
    })
    const stream = watching()
    if (renewed.ok && !renewed.value.renewed) { await stream.stop(); return }
    if (renewed.ok && renewed.value.stop) stream.requestStop()
    if (stream.asked()) return finishClaimed('stopped', '', { ...checkpoint.completed?.report, stopped: true })
    if (!renewed.ok) return unauthorized(renewed)
    if (!renewed.value.renewed || !held(deps, lease)) return
    Object.assign(lease, requestedAt)
  }

  // A task, and a review in its first task's, runs only in the project's folder here (#516).
  const task = job.task ?? job.review?.tasks[0] ?? null
  const folder = task && !job.projectDir ? { refused: NO_FOLDER }
    : job.agent && !job.projectDir ? { refused: 'This project has no folder on this computer.' } : folderFor(job)
  if (folder && 'refused' in folder) {
    return finishClaimed('failed', folder.refused)
  }

  let cwd = folder?.cwd ?? ''
  let run: Plan | null = null
  let rebuildSession: (() => Promise<Plan>) | undefined
  let planDiscussion: (() => Plan) | undefined
  let refreshedCatalog: PromptBlock | undefined
  let discussed: string | undefined
  function continuationResult(report: JobReport): JobReport {
    const prior = checkpoint.boardContinuation?.report
    if (!prior) return report
    const fresh = checkpoint.boardContinuation?.freshSession === true
    const sum = (key: keyof NonNullable<JobReport['usage']>) => (prior.usage?.[key] ?? 0) + (report.usage?.[key] ?? 0)
    const usage = prior.usage && report.usage && !reply
      ? { input: sum('input'), cacheCreation: sum('cacheCreation'), cacheRead: sum('cacheRead'), output: sum('output') } : report.usage ?? prior.usage
    if (prior.deliveryCompleted || fresh) {
      const baseTotal = reportsSessionTotal(job.runtime)
        ? (fresh ? checkpoint.boardContinuation?.sessionTotal : checkpoint.boardContinuation?.sessionTotal ?? null)
        : undefined
      const cost = ownCost(report.costUsd, baseTotal)
      const runtimeCosts = prior.runtimeCosts?.map(row => ({ ...row })) ?? []
      if (cost !== undefined && (prior.deliveryCompleted || runtimeCosts.length)) {
        const runtimeId = job.runtimeId ?? null
        const row = runtimeCosts.find(r => r.runtimeId === runtimeId && r.runtime === job.runtime)
        if (row) row.costUsd += cost
        else runtimeCosts.push({ runtimeId, runtime: job.runtime, costUsd: cost })
      }
      return {
        ...prior,
        ...(report.failure ? { failure: report.failure } : {}),
        ...(report.stopped ? { stopped: true } : {}),
        ...(usage ? { usage } : {}),
        ...(cost !== undefined ? { costUsd: (prior.costUsd ?? 0) + cost, ...(runtimeCosts.length ? { runtimeCosts } : {}) } : {}),
        ...(report.costIncomplete || cost === undefined && report.costUsd !== undefined ? { costIncomplete: true } : {}),
      }
    }
    const costUsd = prior.costUsd !== undefined && report.costUsd !== undefined && !reply && !reportsSessionTotal(job.runtime)
      ? prior.costUsd + report.costUsd : report.costUsd ?? prior.costUsd
    return { ...prior, session: report.session ?? prior.session, ...(usage ? { usage } : {}), ...(costUsd !== undefined ? { costUsd } : {}) }
  }
  const sendResult = (report: JobReport, landed = () => {}) => {
    const completed = continuationResult(report)
    const publishingJob = flow ? { ...job, flow } : job
    const stream = watching()
    return sendBack(publishingJob, deps, ws!, completed, sync, stream, finishClaimed, landed,
      operation => repairBoardSync(ws!, 'writeback', operation, completed), async () => {
      const reviewed = checkpoint.reviewedRejections
      if (!reviewed) return { ok: true, value: undefined }
      const marked = await deps.api.markReviewed(reviewed.tasks)
      if (marked.ok) {
        delete checkpoint.reviewedRejections
        persist()
      }
      return marked
    })
  }
  async function repairBoardSync<T>(folder: TaskFolder, phase: 'preparation' | 'writeback',
    operation: () => Promise<api.Call<T>>, saved?: JobReport): Promise<api.Call<T>> {
    const stream = watching()
    const stopped = () => stream.asked() || stream.lost()
    if (checkpoint.boardSync?.terminal) return failBoardSync(checkpoint.boardSync.terminal, checkpoint.boardSync.terminalCode ?? 'sync_repair_failed')
    for (;;) {
      if (stopped()) return syncStopped
      const result = await boardOperation(operation)
      if (result.ok || stopped()) return stopped() ? syncStopped : result
      const terminal = boardProtocolRefusal(result, cloudLanguage(job) === 'zh')
      if (terminal) return failBoardSync(terminal, result.code === 'task_finished' ? 'task_finished' : 'sync_repair_failed')
      if (!folder.cloudTask) return result
      const state = checkpoint.boardSync ??= { rounds: 0 }
      const diagnostic = [`Board synchronization failed during ${phase} [${result.code ?? result.failure?.code ?? 'unknown_error'}]`,
        result.error, result.failure?.detail !== result.error ? result.failure?.detail : undefined].filter(Boolean).join('\n')
      if (state.rounds >= 2) return failBoardSync(`Synchronization still failed after two repair rounds. ${diagnostic}`, 'sync_repair_limit')
      const allowed = await deps.authorize?.(flow ? { ...job, flow } : job, false)
      if (!sameAccount() || allowed === false || typeof allowed === 'object' && (!allowed.ok || !allowed.value)
          || job.projectDir && authorizedFolder(folder.cwd, job.project) !== folder.cwd) {
        return failBoardSync('Project folder access changed. Confirm access and retry.', 'folder_not_authorized')
      }
      if (stopped()) return syncStopped
      let conflicts: string
      try { conflicts = conflictInstructions(syncConflicts(folder), '') } catch { conflicts = '' }
      const command = `akb task fail ${folder.cloudTask} "specific reason" --board ${shellWord(folder.board)}`
      const savedWork = saved ? `The result for card #${saved.card ?? folder.number} is already saved. Repair only its board writeback.`
        : 'Repair only the board synchronization. The Harness will start or resume the original task after synchronization succeeds.'
      const prompt = syncRepairPrompt([diagnostic, conflicts, savedWork,
        `Task ${folder.cloudTask}`, `Report an unrecoverable failure with: \`${command}\``].filter(Boolean).join('\n\n'))
      stream.out(`[sync] Repair ${state.rounds + 1}/2. ${diagnostic}\n`)
      const repair: NonNullable<typeof state.active> = state.active = { dir: path.join(runnerHome(), 'checkpoints', `sync-repair-${randomUUID()}`), mark: stopMark() }
      state.rounds++
      persist()
      const launched = await runSyncRepairTurn(job, deps, folder, stream, repair, prompt, persist, recordTiming)
      if (!launched.stopped) { await stream.stop(); return syncStopped }
      const reason = finishSyncRepair(id, checkpoint)
      if (reason) return failBoardSync(reason, 'sync_repair_failed')
      if (stopped()) return syncStopped
      if (launched.error) return failBoardSync(launched.error, 'sync_repair_start_failed')
    }
  }
  const keepReply = (reply: string | undefined) => {
    if (keepChat(job, reply)) deps.onChatKept?.()
  }
  const recoverBoard = async (folder: TaskFolder) => {
    if (!recovering && !priorExecution) return true
    if (checkpoint.completed) return true
    if (!verifiedFlow && !replyStream && (local || sourceId) && (!previous || checkpoint.started !== false)) {
      const evidence = await flowRunEvidence(folder, job, deps, local ? id : sourceId!, checkpoint.flowRun)
      if (!evidence.stopped) return false
      checkpoint.flowRun = evidence.run
    }
    if (!previous && !checkpoint.flowRun) return false
    const decision = checkpointRecovery(job, checkpoint, true, undefined, manual)
    if (decision === 'unsafe') return false
    if (decision === 'resume' && !manual && !Object.keys(checkpoint.syncRetries ?? {}).length && (sourceId || checkpoint.interrupted)) {
      const failure = makeFailure('runner', 'The Runner was interrupted.', { code: 'runner_interrupted' })
      const ready = await recover(failure, async () => ({ ok: true, value: undefined }))
      if (!ready.ok) return false
    }
    persist()
    return true
  }
  try {
    if (job.agent) {
      ws = openAgentFolder(job, folder.cwd)
      cwd = ws.cwd
      keep(cwd)
      if (!checkpoint.boardContinuation) {
        if (!await recoverBoard(ws)) return finishClaimed('failed', recoveryBlocked(job))
        return runAgentJob(job as Job & { agent: AgentJob }, ws, deps, watching(), sync, retryFile, checkpoint, persist, starting, sendResult, finishClaimed)
      }
    } else if (task) {
      ws = openTaskFolder({ ...job, task }, folder?.cwd ?? null)
      const readSessionRecord = cardChat && !recovering && !priorExecution
      if (job.task && job.resume && !await taskSessionMatches(ws, deps, job.resume, readSessionRecord)) {
        if (!job.fork && (replyInput || requiresOriginalSession(job.runtime)) || checkpoint.boardContinuation) {
          return finishClaimed('failed', recoveryBlocked(job))
        }
        job = { ...job, resume: null, fork: false }
      }
      const sessionStudio = job.resume ? readStudioSession(task, job.resume) : null
      ws.studioSnapshot = checkpoint.studioSnapshot ?? sessionStudio
        ?? (priorExecution || job.flow?.resume || job.resume && !job.fork ? readPin(task) ?? undefined : undefined)
      ws.bindStudio = snapshot => {
        if (checkpoint.studioSnapshot?.studio === snapshot.studio && checkpoint.studioSnapshot.version === snapshot.version) return
        checkpoint.studioSnapshot = snapshot
        persist()
      }
      cwd = ws.cwd
      keep(cwd)
      if (flow?.phase === 'land') {
        const claimed = await repairBoardSync(ws, 'preparation',
          () => protectLandArchive(ws!, id, () => watching().asked() || watching().lost()))
        if (!claimed.ok) {
          if (watching().lost()) return
          if (watching().asked()) return finishClaimed('stopped')
          return finishClaimed('failed', claimed.error)
        }
      }
      if (replayingArchive && checkpoint.ending) {
        const { outcome, reason, report } = checkpoint.ending
        await settle(outcome, reason, report)
        return
      }
      if (usesBoardRun(job, checkpoint) && flow?.phase !== 'land' && !verification && !await recoverBoard(ws)) {
        return finishClaimed('failed', job.flow?.historical_conflict ? 'Board content conflicts could not be resolved. Saved work was preserved.' : recoveryBlocked(job))
      }
      // A flow job, and a review, pulls once its board is there.
      if (!job.flow && !job.review && !checkpoint.completed && !checkpoint.boardContinuation?.report.deliveryCompleted) {
        const stream = watching()
        const pulled = await repairBoardSync(ws, 'preparation',
          () => pull(ws!, deps.machineId, () => stream.asked() || stream.lost(), job.chat ? 'chat' : undefined))
        if (!pulled.ok) {
          if (stream.lost()) return
          if (stream.asked()) return finishClaimed('stopped')
          return finishClaimed('failed', pulled.error)
        }
      }
    }
    if (checkpoint.completed) {
      const done = checkpoint.completed
      if (done.outcome === 'failed' || !ws) return finishClaimed(done.outcome, done.reason, done.report)
      return sendResult(done.report, () => keepReply(done.report.reply))
    }
    if (job.attachments.some((image) => image.content === undefined)) {
      const stream = watching()
      const abort = new AbortController()
      void stream.whenAsked.then(() => abort.abort())
      await downloadJobImages(job, deps.machineId, deps.api.downloadJobAttachment, abort.signal)
      if (stream.lost()) return
      if (stream.asked()) return finishClaimed('stopped', '', { stopped: true })
      const count = job.attachments.filter((image) => image.content === undefined).length
      if (deps.api.ackJobAttachments) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          const acked = await deps.api.ackJobAttachments(deps.machineId, job.id, count, abort.signal).catch(() => null)
          if (!acked || acked.ok || !api.temporaryCloudFailure(acked)) break
        }
      }
    }
    if (job.flow && !ws) throw new Error('This job names no task.')
    // Discussions bind the local board; background synchronization owns its freshness.
    if (job.discussion && job.projectDir && folder) {
      const board = openDiscussionFolder(job, folder.cwd)
      keep(board.cwd)
      discussed = board.board
    }
    if (!job.flow && !job.review) {
      // Behind the reply: until it lands, the catalogue on disk names the window.
      void refreshCatalog()
      const attachments = writeAttachments(job, replyInput?.textAttachments ?? [])
      const conflicts = ws && (!checkpoint.boardContinuation || checkpoint.boardContinuation.validation)
        ? conflictInstructions(syncConflicts(ws)) : ''
      const recoveringTurn = recovering && !checkpoint.boardContinuation && !replay
        && (!forkSource || checkpoint.submitted === true) && (checkpoint.started || job.recoveryOf)
      const unconfirmedCleanup = checkpointHasUnconfirmedCleanup(checkpoint)
      const recovery = pendingRetry
        ? retryContinuePrompt(pendingRetry.failure, checkpoint.retry?.attempt, pendingRetry.of, unconfirmedCleanup)
        : recoveryTurnPrompt(unconfirmedCleanup)
      const planned = async (resume: string | null | undefined, fork: boolean) => {
        let assemblePrompt: () => string
        let requiredImages = attachments.files
        const previous = ws?.cloudTask && resume ? readRuntimeContext(ws.cloudTask, job.runtime, resume) : undefined
        const held = discussionScope && resume && !fork ? readRuntimeContext(discussionScope, job.runtime, resume) : undefined
        const previousDiscussion = isDigest(held?.['discuss-goal']) && isDigest(held?.['cache-paths']) && isDigest(held?.goals) ? held : undefined
        const action = job.chat ? 'card-chat' : job.sessionKind === 'refine' || job.stage === 'plan' ? 'refine' : 'implement'
        const task = ws && !job.agent ? ws.cloudTask : null
        const board = ws?.board ?? discussed
        let paths: CachePaths | undefined
        const ensurePaths = () => {
          if (paths?.WILDCRANE_GUIDES_DIR && paths.WILDCRANE_DOCS_DIR) return paths
          const pin = task ? ws?.studioSnapshot ?? readPin(task) : null
          const studio = pin && readVersion(pin.studio, pin.version)
          if (pin && !studio && !paths?.WILDCRANE_STUDIO_DIR) throw new Error(missingStudioVersion(pin))
          paths = { ...cachePaths({ board, project: job.project, studio: studio || undefined, workspace: job.discussion?.workspace }), ...paths }
          return paths
        }
        const withPaths = (blocks: PromptBlock[]) => {
          const env = ensurePaths()
          return blocks.some(block => block.key === 'cache-paths') ? blocks : [cachePathBlock(env, board), ...blocks]
        }
        const loadContext = async (history?: string, includeDiscussion = false): Promise<PromptBlock[]> => {
          if (task && ws && includeDiscussion) saveTaskDiscussion(ws, job.transcript)
          const args = task ? ['task', 'context', task, '--action', action] : ['goal', 'context']
          const context = await readAkbContext(deps.akb, args, {
            cwd, board: (task && ws?.board) || discussed, task: task ?? undefined, language: cloudLanguage(job),
            env: {
              [STUDIO_SNAPSHOT_ENV]: ws?.studioSnapshot && JSON.stringify(ws.studioSnapshot),
              [DELIVERY_PHASE_ENV]: task && !job.chat ? job.sessionKind ?? '' : undefined,
              [CONTEXT_HISTORY_FILE_ENV]: history,
              AI4KANBAN_TASK_REVIEW: job.taskReview && JSON.stringify(job.taskReview),
              [DISCUSSION_ENV]: job.discussion?.id,
            },
          })
          paths = context.env
          return context.blocks
        }
        sessionContext = undefined
        if (replyInput) {
          const continuing = directRecovery === 'resume' && !replayable(checkpoint)
          const nativeFork = protocolFork && fork
          const fresh = !resume || fork && !nativeFork && !previous
          const retryingFirstTurn = checkpoint.replyInitializing === true && !previous?.['card-chat']
          const initialize = discussion ? !previousDiscussion
            : !continuing && (fresh || nativeFork || retryingFirstTurn || !previous?.['card-chat'] && replyInput.firstCardChat === true)
          checkpoint.replyInitializing = initialize
          if (fresh) {
            delete checkpoint.replyReviewRevision
            delete checkpoint.replyContext
          }
          let historyFile: string | undefined
          if (initialize && (discussion || !nativeFork && (fresh || retryingFirstTurn))) {
            let history: api.ReplyHistoryMessage[] | string = replyInput.history ?? ''
            if (replyInput.historyOnDemand) {
              const read = await sync('reply-history', () => deps.api.readReplyHistory(deps.machineId, id))
              if (!read.ok) throw new Error(syncRefusal(job, read))
              history = read.value.messages
            }
            historyFile = writeReplyHistory(attachmentsOf(job), history)
          }
          const context = discussion || !continuing && task && job.chat
            ? await loadContext(historyFile, protocolFork && !!job.chat && fresh && checkpoint.sessionReset === true) : []
          // AKB versions which predate discussion updates return only the initial block text.
          const blocks = withPaths(discussion ? context.map(goalDiscussionUpdate) : context)
          const changedPaths = continuing && !discussion ? applyPromptBlocks(blocks, previous, 'updates-only').parts : []
          assemblePrompt = () => {
            const catalog = refreshedCatalog
            const assembled = replyPrompt(replyInput, {
              initialize,
              blocks: catalog ? blocks.map(block => block.key === catalog.key ? catalog : block) : blocks,
              ...(task && job.chat ? { task: { previous } } : {}),
              ...(discussion ? { discussion: { previous: previousDiscussion } } : {}),
              diagnostics: [conflicts, ...changedPaths],
              textFiles: attachments.textFiles.trimStart(),
              continuation: continuing ? recovery : undefined,
            })
            sessionContext = assembled.sent
            replyContext = assembled.context
            replyReviewRevision = assembled.context ? job.taskReview?.revision : undefined
            return assembled.prompt
          }
          if (continuing) requiredImages = []
        } else {
          const initialize = !previous?.[action] || !previous['card-body']
          const blocks = withPaths(task || job.discussion && !resume ? await loadContext(undefined, initialize) : [])
          const update = applyPromptBlocks(blocks, previous, initialize ? 'initialize' : 'updates-only')
          sessionContext = task ? update.sent : undefined
          const head = [conflicts, ...update.parts].filter(Boolean).join('\n\n')
          const submitted = recoveringTurn && (checkpoint.submitted === true || checkpoint.submissionUnknown === true)
          const body = recoveringTurn ? [submitted ? '' : job.prompt, recovery].filter(Boolean).join('\n\n') : job.prompt
          const withHead = (text: string) => text.trim() ? `${text.trim()}\n\n---\n\n${body}` : body
          if (submitted) requiredImages = []
          assemblePrompt = () => withHead([head, submitted ? '' : attachments.textFiles].filter(Boolean).join('\n\n'))
        }
        const configure = (p: Plan): Plan => {
          if (ws || job.discussion) p = { ...p, env: akbEnv(deps.akb, board, ws?.cloudTask ?? undefined, cloudLanguage(job), p.env) }
          const env = { ...p.env, ...cacheEnv(ensurePaths()), [DISCUSSION_ENV]: job.discussion?.id,
            AI4KANBAN_EXECUTION: JSON.stringify({ job: job.id, machine: deps.machineId,
            ...(job.task && ws?.number ? { card: ws.number } : {}) }), AI4KANBAN_TASK: job.task ?? '', [STUDIO_SNAPSHOT_ENV]: ws?.studioSnapshot && JSON.stringify(ws.studioSnapshot) }
          const fallback = p.fallback
          return { ...p, env, fallback: fallback && (() => configure(fallback())) }
        }
        const writePrompt = replyInput ? (body: string) => writeReplyPrompt(attachmentsOf(job), body) : undefined
        return () => configure(deps.plan(job.runtime, assemblePrompt(), cwd, resume, job.model, settingsOf(job), fork,
          cloudLanguage(job), requiredImages, writePrompt))
      }
      // A discussion task's session (#2146), else a new one reading the discussion.
      const carried = !!job.resume && (!job.fork || resolveForkStrategy(job.runtime, job.resume) === 'native')
      if (!carried && checkpoint.boardContinuation?.report.deliveryCompleted && !checkpoint.boardContinuation.freshSession) {
        throw Error('The original delivery session is unavailable. Saved work was preserved.')
      }
      const launch = carried ? await planned(job.resume, !!job.fork) : await planned(null, false)
      if (job.discussion && reply) planDiscussion = launch
      else run = launch()
      if (carried && (protocolFork && job.fork || job.runtime === 'dsh' && !job.fork)) rebuildSession = async () => (await planned(null, false))()
      if (!carried) job = { ...job, resume: null, fork: false }
    }
  } catch (e) {
    await waitingStream?.end()
    if (waitingStream?.lost()) return
    if (waitingStream?.asked()) return finishClaimed('stopped', '', { stopped: true })
    return finishClaimed('failed', e instanceof Error ? e.message : String(e))
  }

  if (!cardChat) {
    const authorized = await authorize()
    if (!authorized.ok || !authorized.value) return unauthorized(authorized)
  }
  if (!held(deps, lease)) { await watching().stop(); return }
  if (reply) {
    for (let check = 0; ; check++) {
      let requestedAt = leaseNow()
      const renewed = await sync('renew', () => {
        requestedAt = leaseNow()
        return deps.api.renewJob(deps.machineId, id)
      })
      const stream = watching()
      if (renewed.ok && !renewed.value.renewed) { await stream.stop(); return }
      if (renewed.ok && renewed.value.stop) stream.requestStop()
      if (stream.asked()) {
        await stream.end()
        return finishClaimed('stopped', '', { stopped: true })
      }
      if (!renewed.ok) return unauthorized(renewed)
      if (stream.lost()) return
      Object.assign(lease, requestedAt)
      if (!job.discussion || !renewed.value.catalog || renewed.value.catalog.version === job.discussion.catalog?.version && renewed.value.catalog.account === job.discussion.catalog.account) break
      if (check >= 2) return finishClaimed('failed', 'The studio catalog keeps changing. Try again.')
      job.discussion.catalog = renewed.value.catalog
      try {
        refreshedCatalog = goalStudioCatalog(await studioSnapshot(job.discussion.workspace, renewed.value.catalog,
          (...args) => sync('studios', () => deps.api.listStudios(...args))))
      } catch (error) {
        return finishClaimed('failed', error instanceof Error ? error.message : String(error))
      }
      const authorized = await authorize()
      if (!authorized.ok || !authorized.value) return unauthorized(authorized)
    }
  }
  if (cardChat) {
    // The reply lease checks the Cloud folder binding. Recheck the account and real path locally.
    const authorized = await authorize(false)
    if (!authorized.ok || !authorized.value) return unauthorized(authorized)
    if (authorizedFolder(job.projectDir, job.project) !== folder.cwd) return unauthorized({ ok: true, value: false })
  }
  if (waitingStream?.lost()) return
  if (waitingStream?.asked()) return finishClaimed('stopped', '', { stopped: true })
  try {
    if (planDiscussion) run = planDiscussion()
  } catch (e) {
    return finishClaimed('failed', e instanceof Error ? e.message : String(e))
  }
  const stream = watching()
  if (pendingRetry) {
    if (budget.take() === undefined) return pauseRecovery('limit', true)
    stream.event({ kind: 'log', data: { text: '[chat-recovery] running' } })
    stream.event({
      kind: 'retry',
      data: {
        state: 'retrying',
        source: pendingRetry.failure.source,
        runtime: runtimeInfo(),
        attempt: budget.attempt() - 1,
        maxAttempts: pendingRetry.of,
        summary: pendingRetry.failure.summary,
        ...(pendingRetry.failure.detail ? { detail: pendingRetry.failure.detail } : {}),
        ...(pendingRetry.failure.code ? { code: pendingRetry.failure.code } : {}),
        ...(pendingRetry.sessionAction ? { sessionAction: pendingRetry.sessionAction } : {}),
        at: new Date().toISOString(),
      },
    })
  }
  if (run?.startNote) stream.out(`${run.startNote}\n`)
  let attempt: NonNullable<Checkpoint['attempts']>[number] | undefined
  const beginAttempt = () => {
    if (!reply || attempt) return
    attempt = { resume: job.resume }
    checkpoint.attempts ??= []
    checkpoint.attempts.push(attempt)
    persist()
  }
  const measure = (said: JobReport): JobReport => {
    if (!attempt) return said
    Object.assign(attempt, { session: said.session, usage: said.usage, costUsd: said.costUsd, costIncomplete: said.costIncomplete })
    persist()
    const { usage: _usage, costUsd: _cost, ...rest } = said
    return { ...rest, ...replySpent(checkpoint, job.runtime) }
  }
  const messages: string[] = []
  const retainReply = (report: JobReport): JobReport => {
    if (!reply || !stream.asked()) return report
    const result = report.reply?.trim() ?? ''
    const earlier = messages.at(-1)?.trim() === result ? messages.slice(0, -1) : messages
    const progress = earlier.join('\n\n')
    if (!progress || result === progress || result.startsWith(progress + '\n\n')) return report
    const prefix = result ? progress + '\n\n' : progress
    checkpoint.replyParts?.parts.unshift({ type: 'text', text: prefix })
    return { ...report, reply: prefix + result }
  }
  const replyAttempt = (checkpoint.retry?.attempt ?? 1) + Number(!!pendingRetry)
  const evidence = scope.progress = conversationProgress(replyAttempt, async progress => {
    const result = await deps.api.renewJob(deps.machineId, id, { ...progress, ...(job.claim ? { claim: job.claim } : {}) })
    if (!evidence.active()) return
    if (!result.ok) throw new Error(result.error)
    if (!result.value.renewed) await stream.stop()
    else if (result.value.stop) stream.requestStop()
  }, () => reply && progressValid(), () => stream.out('[chat-progress] Evidence was not confirmed.\n'))
  const progressValid = () => !stream.asked() && !stream.lost() && sameAccount()
  const subagents = trackSubagents()
  let boundSession: string | undefined
  const bindStudioSession = (session: string | undefined) => {
    if (!session || session === boundSession || !ws?.cloudTask || !ws.studioSnapshot) return
    saveStudioSession(ws.cloudTask, session, ws.studioSnapshot)
    boundSession = session
  }
  let contextSession: string | undefined
  const recordContext = (session: string | undefined) => {
    const contextScope = discussion ? discussionScope : ws?.cloudTask
    if (!session || session === contextSession || !contextScope || !sessionContext) return
    if (discussion && !sameAccount()) return
    saveRuntimeContext(contextScope, job.runtime, session, sessionContext)
    contextSession = session
    if (replyReviewRevision !== undefined) checkpoint.replyReviewRevision = replyReviewRevision
    if (replyContext) checkpoint.replyContext = replyContext
  }
  let currentSession: string | undefined
  const remember = (event: RunEvent) => {
    if (stream.lost()) {
      if (settleCheckpointPending(checkpoint, event)) persist()
      return
    }
    const at = new Date().toISOString()
    event = Object.assign({}, event, { data: { ...event.data, eventAt: at, ...(reply ? { attempt: replyAttempt } : {}) } })
    evidence.observe(event, at)
    subagents.event(event)
    checkpointEvent(checkpoint, event, job.runtime)
    if (replyInput && checkpoint.submitted) checkpoint.replyInitializing = false
    if (reply && event.kind === 'message' && event.data.text.trim()) {
      messages.push(event.data.text)
      checkpoint.partialReply = messages.join('\n\n')
    }
    const session = currentSession
    if (session && (!job.fork || session !== forkSource)) {
      checkpoint.session = session
      bindStudioSession(session)
      if (turnSubmitted(event)) recordContext(session)
    }
    persist()
    stream.event(event)
  }
  const retry = async (failure: ExecutionFailure | undefined, endTiming: () => void): Promise<boolean> => {
    if (!failure || stream.asked() || stream.lost()) return false
    if (!requiresOriginalSession(job.runtime) && isSessionMissingFailure(failure)) {
      delete checkpoint.session
      delete checkpoint.forkSource
      checkpoint.sessionReset = true
    }
    checkpoint.failure = failure
    const currentAttempt = budget.attempt()
    persist()
    const stopped = await stopReply(id, deps.stopMs) && await stream.confirmed()
    if (stopped) endTiming()
    const recovery = checkpointRecovery(job, checkpoint, stopped, failure)
    const manualResume = recovery === 'unsafe' && checkpointRecovery(job, checkpoint, stopped, failure, true) === 'resume'
    const sessionAction: SessionAction = recovery === 'unsafe' ? 'pause_unsafe' : recovery === 'replay' ? 'reset_replay' : 'resume'
    const record = retryRecord(failure, currentAttempt, runtimeInfo(), sessionAction)
    checkpoint.retryHistory = [...(checkpoint.retryHistory ?? []), record]
    const decision = recovery === 'unsafe'
      ? { pause: (manualResume ? 'manual' : 'unsafe') as RetryPause }
      : planRetry(failure, currentAttempt, Date.now(), deps.replyBackoff, false, job.runtime)
    if (sessionAction === 'reset_replay') delete checkpoint.session
    if ('pause' in decision) {
      checkpoint.retryPause = decision.pause
      if (checkpoint.retry) delete checkpoint.retry.pending
      persist()
      retryEvent(stream, record, 'paused', currentAttempt - 1)
      return false
    }
    if (stream.asked() || stream.lost()) return false
    checkpoint.retry ??= { since: Date.now(), attempt: 1 }
    checkpoint.retry.pending = { ...decision.plan, sessionAction }
    persist()
    evidence.cancel()
    scope.cancelTiming?.()
    await runClaimed({ ...job, manualRecovery: false }, deps, track, keep, lease, stream)
    await stream.end()
    return true
  }
  const complete = (outcome: 'done' | 'failed', report: JobReport, reason?: string) => {
    if (outcome === 'failed' && stream.lost()) return
    checkpoint.completed = { outcome, report, reason }
    checkpoint.session = report.session ?? checkpoint.session
    bindStudioSession(report.session)
    persist()
  }
  const told = (report: JobReport): JobReport => {
    const ran = subagents.summary()
    const revision = checkpoint.replyReviewRevision
    const context = checkpoint.replyContext
    return { ...report, ...(replyInput && revision !== undefined ? { replyReviewRevision: revision } : {}),
      ...(replyInput && context ? { replyContext: context } : {}), ...(ran ? { subagents: ran } : {}) }
  }
  track(stream.shutdown)

  const io: FlowIo = {
    repairDelivery: !!checkpoint.boardRepair && checkpoint.boardRepair.run === checkpoint.flowRun?.id,
    diagnostic: checkpoint.boardRepair?.reason,
    show: stream.out,
    event: remember,
    timing: recordTiming,
    track: stream.adopt,
    onStop: stream.onStop,
    lost: stream.lost,
    asked: stream.asked,
    sync,
    boardSync: (operation, phase = 'preparation', saved) => repairBoardSync(ws!, phase, operation, saved),
    retryFile,
    recover,
    waitForLogin: flow?.review_revision === undefined ? undefined : async () => {
      const ready = await waitForAccess('login', async () => {
        const runtime = (await deps.runtimes()).find(r => r.name === job.runtime)
        return runtime?.loggedIn !== false || !runtime.installed
      })
      if (!ready) return false
      const allowed = await authorize()
      return allowed.ok && allowed.value
    },
    starting: async () => {
      if (checkpoint.taskRecovery?.code === 'recovering') await recoveryState(null)
      if (!stream.lost() && !stream.asked()) starting()
    },
    flowRun: checkpoint.flowRun,
  }
  if (job.review) {
    // What is reviewed is what was said by now; a later message waits for the next review.
    for (const task of job.review.tasks) {
      const chat = await sync(`chat:${task}`, () => deps.api.readChat(task))
      if (!chat.ok && chat.code !== 'not_found') {
        await stream.end()
        return finishClaimed('failed', 'The complete conversation could not be read; memory review will retry.')
      }
      if (chat.ok) keepCloudChat(task, chat.value.messages)
      if (!await keepDecisions(task, (...args) => sync(`decisions:${task}`, () => deps.api.readDecisions(...args)))) {
        await stream.end()
        return finishClaimed('failed', 'Review decisions could not be read; memory review will retry.')
      }
    }
    const listed = await sync('chats', () => deps.api.listChats(deps.machineId))
    if (!listed.ok) {
      await stream.end()
      return finishClaimed('failed', listed.error)
    }
    // A task Cloud no longer lists has moved on since the review was asked for.
    const tasks = listed.value.chats.filter((c) => job.review!.tasks.includes(c.task))
    const marks = checkpoint.reviewMarks ?? (io.flowRun ? {} : reviewMarks(tasks))
    checkpoint.reviewMarks = marks
    persist()
    const refs = tasks.map((c) => `${c.task}:${c.number}`)
    const ended = refs.length || io.flowRun ? await runReview(job, ws!, refs, deps, io) : { ok: true as const, report: {} }
    if (ended.ok) complete('done', ended.report)
    if (!ended.ok) {
      await stream.end()
      if (!stream.lost()) return finishClaimed(stream.asked() ? 'stopped' : 'failed', ended.reason)
      return
    }
    return !stream.lost() ? sendResult(ended.report) : undefined
  }
  if (!run) {
    if (checkpoint.syncRetries?.repair &&
        (io.repairDelivery || checkpoint.syncRetries.repair.record?.code === 'board_command_interrupted')) {
      const ready = await sync('repair', async () => ({ ok: true, value: undefined }))
      if (!ready.ok) {
        await stream.end()
        if (!stream.lost()) return finishClaimed(stream.asked() ? 'stopped' : 'failed', ready.error)
        return
      }
    }
    const flowJob = job as Job & { flow: Flow }
    if (flow?.phase === 'land' && checkpoint.started && !io.flowRun) {
      const saved = await flowRunEvidence(ws!, job, deps, id)
      if (!saved.stopped) return finishClaimed('failed', 'The previous Land session has not stopped.')
      io.flowRun = saved.run
    }
    const orcaAttempt = shouldDispatchFlowToOrca(flowJob)
      ? await runFlowViaOrca(flowJob, ws!, deps, io)
      : { fallback: true as const, reason: 'disabled' }
    let result = 'fallback' in orcaAttempt ? await runFlow(flowJob, ws!, deps, io) : orcaAttempt
    while (!result.ok && result.failure?.code === 'board_command_interrupted' && !stream.asked() && !stream.lost()) {
      const failure = result.failure
      const saved = await flowRunEvidence(ws!, job, deps, id, checkpoint.flowRun)
      if (!saved.stopped || !saved.run || !await stream.confirmed()) {
        result = { ...result, reason: recoveryBlocked(job),
          failure: makeFailure(failure.source, recoveryBlocked(job), { code: failure.code, detail: failure.detail }) }
        break
      }
      checkpoint.flowRun = saved.run
      persist()
      if (!saved.run.finished) {
        const ready = await recover(failure, authorize)
        if (!ready.ok || !ready.value) {
          result = { ok: false, reason: ready.ok ? 'Project folder access changed. Confirm access and retry.' : syncRefusal(job, ready), failure }
          break
        }
        io.diagnostic = failure.summary
      }
      io.flowRun = saved.run
      result = await runFlow(flowJob, ws!, deps, io)
      if (saved.run.finished && !result.ok && result.failure?.code === failure.code) break
    }
    if (!result.ok && !verification && result.failure?.code === 'delivery_incomplete' && !stream.asked() && !stream.lost()) {
      const saved = await flowRunEvidence(ws!, job, deps, id, checkpoint.flowRun)
      if (saved.stopped && saved.run?.finished && await stream.confirmed()) {
        const failure = result.failure
        checkpoint.flowRun = saved.run
        checkpoint.boardRepair = { reason: failure.summary, run: saved.run.id }
        const ready = await recover(failure, async () => ({ ok: true, value: undefined }))
        if (ready.ok) {
          io.flowRun = saved.run
          io.repairDelivery = true
          io.diagnostic = failure.summary
          result = await runFlow(flowJob, ws!, deps, io)
        }
      }
    }
    if (!result.ok && checkpoint.boardSync?.terminal && !stream.lost() && !stream.asked()) {
      return finishClaimed('failed', checkpoint.boardSync.terminal, result.report)
    }
    if (result.ok) complete('done', result.report)
    const stopped = !result.ok && (stream.asked() || result.stopped === true)
    if (stopped && stream.asked()) await stream.halted()
    if (!result.ok) {
      if (result.exhausted || result.failure?.code === 'retry_exhausted') stream.event({ kind: 'error', data: { text: result.reason } })
      await stream.end()
    }
    if (stream.lost()) return
    const boardStopped = await confirmFlowStopped(ws!, job, deps)
    const evidence = job.handoff?.action === 'continue' || job.handoff?.action === 'restart' ? progressEvidence(job, ws!.cwd) : null
    if (!boardStopped || !await stream.confirmed()) return
    const session = job.sessionKind ? await stoppedFlowSession(ws!, job, deps) : undefined
    if (!result.report?.session && session?.session) result.report = { ...result.report, ...session }
    else if (session?.session === result.report?.session && session?.sessionCostUsd !== undefined) {
      result.report = { ...result.report, sessionCostUsd: session.sessionCostUsd }
    }
    const proof = { processesStopped: true, ...(io.resetSession && !result.report?.session ? { sessionReset: true as const } : {}),
      ...(evidence ? { evidence } : {}) }
    if (result.ok) complete('done', { ...result.report, ...proof })
    if (stopped) return finishClaimed('stopped', '', { ...result.report, ...proof })
    if (!result.ok) {
      const reason = result.exhausted || result.failure?.code === 'retry_exhausted' ? 'task_retry_exhausted: ' + result.reason : result.reason
      const safeToRetry = result.exhausted === true || result.safeToRetry === true
      const failureDetail = result.report?.failure ?? buildFailureDetail(
        result.failure ?? makeFailure('runtime', result.reason || 'The run failed.'),
        result.exhausted ? 'limit' : safeToRetry ? 'manual' : 'unsafe',
        safeToRetry,
        undefined,
        result.reason,
      )
      const report = { ...result.report, ...proof, failure: failureDetail }
      complete('failed', report, reason)
      return finishClaimed('failed', reason, report)
    }
    const mergedRetries = retryHistory(result.report)
    const report = { ...result.report, ...(mergedRetries.length ? { retries: mergedRetries } : {}) }
    return sendResult({ ...report, ...proof }, () => keepReply(report.reply))
  }

  const launchAttempt = async (plan: Plan) => {
    const env = plan.transport.prepareEnv ? await plan.transport.prepareEnv(plan.env, cwd, stream.out) : plan.env
    if (stream.asked() || stream.lost()) throw Error('Run preparation was cancelled.')
    const wasStarted = checkpoint.started
    const priorPending = checkpoint.pending
    const priorCleanup = checkpoint.cleanup
    checkpoint.mark = stopMark()
    checkpoint.started = true
    checkpoint.opaque = !plan.transport.structured && plan.transport.promptInput !== 'protocol'
    checkpoint.tracksSubmission = plan.transport.promptInput === 'protocol'
    const session = currentSession = plan.resumeId ?? undefined
    checkpoint.session = job.fork && session === forkSource ? undefined : session ?? (replay && !forkSource ? undefined : checkpoint.session)
    checkpoint.launching = true
    if (pendingRetry && checkpoint.retry?.pending) {
      checkpoint.retry.attempt++
      delete checkpoint.retry.pending
    }
    delete checkpoint.process
    delete checkpoint.cleanup
    checkpoint.pending = []
    starting()
    let child: ChildProcessWithoutNullStreams
    try {
      const startup = new AbortController()
      void stream.whenAsked.then(() => startup.abort())
      const launched = launch(job, plan, { cwd, env: markEnv(env, checkpoint.mark), detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] }, startup.signal)
      child = launched instanceof Promise ? await launched : launched
    } catch (error) {
      delete checkpoint.launching
      checkpoint.started = wasStarted
      checkpoint.pending = priorPending
      checkpoint.cleanup = priorCleanup
      persist()
      throw error
    }
    let endTiming = () => {}
    if (child.pid) {
      checkpoint.process = { pid: child.pid, since: Date.now() }
      if (job.task && claim) {
        const timing = { id: randomUUID(), startedAt: checkpoint.process.since }
        recordTiming(timing)
        endTiming = () => {
          endTiming = () => {}
          recordTiming({ ...timing, endedAt: Date.now() })
        }
        child.once('close', () => endTiming())
      }
    }
    delete checkpoint.launching
    delete checkpoint.failure
    delete checkpoint.retryPause
    delete checkpoint.replyParts
    delete checkpoint.replyImages
    beginAttempt()
    persist()
    return { child, endTiming: () => endTiming() }
  }
  const runAttempt = async (plan: Plan, { child, endTiming }: Awaited<ReturnType<typeof launchAttempt>>) => {
    const cancellation = new AbortController()
    const cancelBeforeSignal = plan.transport.cancelOnAbort
    let turn: Promise<HarnessTurnResult> | undefined
    stream.adopt(child, cancelBeforeSignal ? () => {
      cancellation.abort()
      return turn
    } : undefined)
    child.stdin.on('error', () => {})
    const idle = new AbortController()
    const timeoutFailure = idleFailure(plan.idleTimeoutMs)
    let uncertainAtIdle = false
    let idleExit: ReturnType<typeof setTimeout> | undefined
    let stopExit: ReturnType<typeof setTimeout> | undefined
    let attemptDone = false
    let release!: (end: HarnessTurnResult) => void
    const forced = new Promise<HarnessTurnResult>(resolve => { release = resolve })
    const closePipes = () => {
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const spawned = (error: Error) => {
      const failure = executionFailure(error)
      release({ ok: false, error: failure.summary, failure })
    }
    child.on('error', spawned)
    const idleWatch = createIdleWatchdog(() => {
      if (stream.asked() || stream.lost()) return
      stream.idleTimeout()
      uncertainAtIdle = checkpoint.pending.length > 0
      checkpoint.failure = timeoutFailure
      if (plan.idleRecovery || uncertainAtIdle) checkpoint.cleanup = { status: 'unconfirmed' }
      persist()
      idle.abort(timeoutFailure)
      if (plan.idleRecovery) return
      void stream.stopChild(child)
      idleExit = setTimeout(() => {
        cancellation.abort()
        release({ ok: false, error: timeoutFailure.summary, failure: timeoutFailure })
        closePipes()
      }, KILL_GRACE_MS * 2)
    }, { milliseconds: plan.idleTimeoutMs })
    void stream.whenAsked.then(() => {
      if (attemptDone) return
      idleWatch.close()
      cancellation.abort()
      stopExit = setTimeout(() => {
        release({ ok: false })
        if (cancelBeforeSignal) closePipes()
      }, KILL_GRACE_MS * 2)
    })
    turn = executeHarnessTurn(plan, {
      child, prompt: plan.prompt, cwd, signal: cancellation.signal, idleSignal: idle.signal,
      prepareUntil: Date.now() + CONVERSATION_MS.prepare,
      onEvent: event => { idleWatch.event(event); remember(event) },
      onLog: text => { if (!plan.transport.structured) stream.out(text) },
      onStderr: stream.out,
      onSession: (session, restarted) => {
        if (!restarted && currentSession === session) return
        currentSession = session
        if (stream.lost() || job.fork && session === forkSource) return
        checkpoint.session = session
        bindStudioSession(session)
        persist()
      },
      onActivity: idleWatch.touch,
      onTerminalFailure: () => { idleWatch.close(); void stream.stopChild(child) },
      onSnapshot: result => { if (attempt) measure(report(job, result)) },
    })
    const end = await Promise.race([forced, turn])
    idleWatch.close()
    if (cancelBeforeSignal && cancellation.signal.aborted) {
      // Wait for the signal path before stopReply force-kills any marked survivors.
      await Promise.race([stream.stopChild(child), forced])
    }
    attemptDone = true
    child.off('error', spawned)
    clearTimeout(idleExit)
    clearTimeout(stopExit)
    if (idle.signal.aborted) {
      const unconfirmed = uncertainAtIdle || checkpoint.pending.length > 0
        || (plan.idleRecovery && end.cleanup?.status !== 'confirmed')
      checkpoint.cleanup = unconfirmed
        ? { ...end.cleanup, status: 'unconfirmed' }
        : end.cleanup
      persist()
      return { child, end: { ...end, ok: false, canFallback: false, error: timeoutFailure.summary, failure: timeoutFailure }, endTiming }
    }
    checkpoint.cleanup = end.cleanup
    persist()
    if (end.ok) endTiming()
    return { child, end, endTiming }
  }
  let attemptResult: Awaited<ReturnType<typeof runAttempt>>
  try {
    attemptResult = await runAttempt(run, await launchAttempt(run))
    while (attemptResult.end.canFallback && run.fallback
      || rebuildSession && job.runtime === 'dsh' && !job.fork && isSessionMissingFailure(attemptResult.end.failure)) {
      const canRebuild = rebuildSession ? replayable(checkpoint) && checkpoint.cleanup?.status !== 'unconfirmed'
        : !checkpoint.submitted && !checkpoint.submissionUnknown
      if (!canRebuild || stream.asked() || stream.lost() || !await stopReply(id, deps.stopMs) || stream.asked() || stream.lost()) break
      attemptResult.endTiming()
      if (rebuildSession) {
        checkpoint.sessionReset = true
        checkpoint.started = false
        delete checkpoint.session
        delete checkpoint.forkSource
        job = { ...job, resume: null, fork: false }
        persist()
        stream.out(`[board] ${attemptResult.end.error} Starting a fresh session with the task context.\n`)
        run = await rebuildSession()
        rebuildSession = undefined
      } else {
        run = run.fallback!()
        if (!run.resumeId) delete checkpoint.session
      }
      if (run.startNote) stream.out(`${run.startNote}\n`)
      if (stream.asked() || stream.lost()) break
      attemptResult = await runAttempt(run, await launchAttempt(run))
    }
  } catch (error) {
    const failure = executionFailure(error)
    if (replyInput && replayable(checkpoint) && isSessionMissingFailure(failure)) {
      checkpoint.started = false
      persist()
    }
    if (!stream.asked() && !stream.lost()) complete('failed', {}, failure.summary)
    await stream.end()
    if (stream.lost()) return
    if (stream.asked()) return finishClaimed('stopped')
    return finishClaimed('failed', failure.summary)
  }
  const { child, end, endTiming } = attemptResult
  const rawFailure = end.ok ? undefined : end.failure ?? makeFailure('runtime',
    end.error ?? 'The agent did not complete the reply.', { code: 'execution_failed', detail: end.error })
  if (!stream.asked() && antigravityProviderFailure(rawFailure)) {
    checkpoint.failure = rawFailure
    delete checkpoint.partialReply
  }
  const measured = measure(report(job, end))
  if (reply && (end.replyParts || harnessByName(job.runtime)?.capabilities.replyImages)) {
    checkpoint.replyParts = { cwd, parts: end.replyParts ?? [{ type: 'text', text: measured.reply ?? '' }] }
  }
  if (!rawFailure && !stream.lost()) recordContext(measured.session)
  if (await retry(rawFailure, endTiming)) return
  const stopped = await stopReply(id, deps.stopMs)
  if (stopped) endTiming()
  if (run.transport.promptInput === 'protocol') void stream.stopChild(child)
  if (stream.asked() && (!stopped || !await stream.confirmed())) { await stream.end(); return }
  const recovery = replyRecovery(job, checkpoint, stopped)
  const unsafe = reply && !!rawFailure && !recovery.safe && !recovery.resumable
  const failure = stream.asked() ? undefined : replyReason(rawFailure, checkpoint.retryPause, job, unsafe)
  if (rawFailure && unsafe) {
    stream.event({ kind: 'error', data: { text: rawFailure.summary } })
    const diagnostic = resumeBlocked({
      stopped, session: checkpoint.session,
      unconfirmedCleanup: checkpointHasUnconfirmedCleanup(checkpoint),
    }, cloudLanguage(job) === 'zh')
    if (diagnostic) stream.out(`[recovery] ${diagnostic}\n`)
  }
  const retries = !failure && !stream.asked() && checkpoint.retryHistory?.length ? checkpoint.retryHistory : undefined
  if (retries) {
    const last = retries[retries.length - 1]!
    stream.event({
      kind: 'retry',
      data: {
        state: 'recovered',
        source: last.source,
        runtime: runtimeInfo(),
        attempt: Math.max(1, budget.attempt() - 1),
        maxAttempts: MAX_RETRY_ATTEMPTS,
        summary: last.summary,
        ...(last.code ? { code: last.code } : {}),
        at: new Date().toISOString(),
      },
    })
  }
  const failureDetail = failure && !stream.asked()
    ? buildFailureDetail(
        rawFailure,
        unsafe ? 'unsafe' : (checkpoint.retryPause ?? 'limit'),
        !unsafe && (recovery.safe || recovery.resumable),
        unsafe ? 'pause_unsafe' : recovery.safe ? 'reset_replay' : recovery.resumable ? 'resume' : undefined,
      )
    : undefined
  const said: JobReport = {
    ...told(stream.asked() ? cutShort(retainReply(measured), stream.said()) : measured),
    ...(reply ? { recovery } : {}),
    ...(retries ? { retries } : {}),
    ...(failureDetail ? { failure: failureDetail } : {}),
  }
  if (!stream.asked()) complete(failure ? 'failed' : 'done', said, failure)
  if (failure || !ws || stream.asked()) {
    await stream.end()
    if (stream.lost()) return
    if (stream.asked() && (ws && !reply || job.runtime === 'antigravity')) return finishClaimed('stopped', '', said)
    return finishClaimed(failure ? 'failed' : 'done', failure, said)
  }
  if (!stream.lost()) return sendResult(said, () => keepReply(said.reply))
}

/** A periodic agent, on the project's folder here; a job for a project with none here fails. */
async function runAgentJob(job: Job & { agent: AgentJob }, ws: TaskFolder, deps: StepDeps, stream: ReturnType<typeof streamOut>, sync: Sync, retryFile: string,
  checkpoint: Checkpoint, persist: () => void, starting: () => void, sendResult: (report: JobReport) => Promise<void>, finish: (outcome: Outcome, reason?: string, report?: JobReport) => Promise<void>): Promise<void> {
  if (stream.lost()) return
  if (checkpoint.completed) {
    const { outcome, reason, report } = checkpoint.completed
    return outcome === 'done' ? sendResult(report) : finish(outcome, reason, report)
  }
  const ended = await runAgent(job, ws, deps, { flowRun: checkpoint.flowRun, starting, show: stream.out, event: (event) => {
    if (stream.lost()) {
      if (settleCheckpointPending(checkpoint, event)) persist()
      return
    }
    checkpointEvent(checkpoint, event)
    persist()
    stream.event(event)
  }, track: stream.adopt, onStop: stream.onStop, lost: stream.lost, asked: stream.asked, sync, retryFile })
  if (ended.ok) {
    checkpoint.completed = { outcome: 'done', report: ended.report }
    checkpoint.reviewedRejections = ended.reviewed
    persist()
  }
  if (ended.ok && !stream.asked() && !stream.lost()) return sendResult(ended.report)
  await stream.end()
  if (stream.lost()) return
  if (stream.asked()) return finish('stopped')
  if (!ended.ok) return finish('failed', ended.reason)
}

async function boardOperation<T>(operation: () => Promise<api.Call<T>>): Promise<api.Call<T>> {
  try { return await operation() }
  catch (error) {
    const held = error as { code?: string; kind?: string; path?: string; details?: { code?: string } } | null
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, code: held?.details?.code ?? held?.code ?? held?.kind,
      error: held?.path && !message.includes(held.path) ? message + '\n' + held.path : message }
  }
}

async function runSyncRepairTurn(job: Job, deps: StepDeps, ws: TaskFolder, stream: ReturnType<typeof streamOut>,
  repair: NonNullable<NonNullable<Checkpoint['boardSync']>['active']>, prompt: string, persist: () => void,
  timing: (row: ExecutionTiming) => void) {
  const cancellation = new AbortController()
  let child: ChildProcessWithoutNullStreams | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let closeIdle: (() => void) | undefined
  let error: string | undefined
  const cancel = () => {
    cancellation.abort()
    if (child) void stream.stopChild(child)
  }
  const cancelled = new Promise<undefined>(resolve => {
    cancellation.signal.addEventListener('abort', () => resolve(undefined), { once: true })
  })
  try {
    const plan = deps.plan(job.runtime, prompt, ws.cwd, null, job.model, settingsOf(job), false, cloudLanguage(job))
    const base = { ...akbEnv(deps.akb, ws.board, ws.cloudTask!, cloudLanguage(job), plan.env),
      ...cacheEnv(cachePaths({ board: ws.board, project: ws.project })),
      [STUDIO_SNAPSHOT_ENV]: ws.studioSnapshot && JSON.stringify(ws.studioSnapshot),
      AI4KANBAN_TASK_REVIEW: job.taskReview && JSON.stringify(job.taskReview),
      AI4KANBAN_EXECUTION: JSON.stringify({ job: job.id, machine: deps.machineId, card: ws.number }),
    }
    timer = setInterval(() => {
      try {
        if (stream.asked() || stream.lost() || readSyncRepairFailure(repair.dir)) cancel()
      } catch (problem) {
        error = executionFailure(problem).summary
        cancel()
      }
    }, 100)
    const env = plan.transport.prepareEnv
      ? await Promise.race([plan.transport.prepareEnv(base, ws.cwd, stream.out, cancellation.signal), cancelled]) : base
    if (!env || stream.asked() || stream.lost()) return { stopped: true }
    openSyncRepair(repair.dir, ws.board, ws.cloudTask!, ws.number)
    persist()
    const launched = launch(job, plan, { cwd: ws.cwd, env: markEnv({ ...env, [SYNC_REPAIR_ENV]: repair.dir }, repair.mark),
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] }, cancellation.signal)
    child = launched instanceof Promise ? await launched : launched
    if (child.pid) {
      repair.process = { pid: child.pid, since: Date.now() }
      persist()
      const row = { id: randomUUID(), startedAt: repair.process.since }
      timing(row)
      child.once('close', () => timing({ ...row, endedAt: Date.now() }))
    }
    const idle = createIdleWatchdog(cancel, { milliseconds: plan.idleTimeoutMs })
    closeIdle = idle.close
    let began = false
    let turn: Promise<HarnessTurnResult> | undefined
    stream.adopt(child, plan.transport.cancelOnAbort ? () => {
      cancellation.abort()
      return turn
    } : undefined)
    child.stdin.on('error', () => {})
    turn = executeHarnessTurn(plan, {
      child, cwd: ws.cwd, prompt: plan.prompt, signal: cancellation.signal,
      prepareUntil: Date.now() + CONVERSATION_MS.prepare,
      onEvent: event => { began ||= turnSubmitted(event) || event.kind === 'tool_call'; idle.event(event); stream.event(event) },
      onSession: () => { began = true },
      onActivity: () => { began = true; idle.touch() },
      onLog: stream.out, onStderr: stream.out,
    })
    const ended = await Promise.race([turn, cancelled])
    if (ended && !ended.ok && !began) error = ended.error ?? 'The synchronization repair runtime could not start.'
  } catch (problem) {
    error = executionFailure(problem).summary
  } finally {
    clearInterval(timer)
    closeIdle?.()
    cancel()
  }
  const stopped = await stream.confirmed() || await stopCheckpointProcess(repair, deps.stopMs)
  return { stopped, error }
}

function replyReason(failure: ExecutionFailure | undefined, pause: RetryPause | undefined, job: Job, unsafe: boolean): string | undefined {
  if (!failure) return
  if (failure.code === 'completed_operation_failed') return failure.summary
  if (requiresOriginalSession(job.runtime) && isSessionMissingFailure(failure)) return failure.summary
  if (unsafe || pause === 'unsafe') return isReply(job) ? 'recovery_unsafe' : failure.summary
  if (isSessionMissingFailure(failure) && job.sessionFallback) return 'session_unavailable'
  return pause ? `${failure.summary}\n${pauseLine(pause, cloudLanguage(job) === 'zh')}` : failure.summary
}

/** A runtime's process, started the way Windows needs (agent/spawnable.ts). */
function launch(job: Job, plan: Plan, options: SpawnOptions, signal?: AbortSignal) {
  const start = () => {
    const child = spawnPrepared(plan.command, plan.args, options, plan.prepare) as ChildProcessWithoutNullStreams
    logChildOutput(child, 'task', { job: job.id, source: job.runtime })
    return child
  }
  return plan.harness === 'opencode'
    ? spawnOpenCode(start, options.env ?? process.env, String(options.cwd ?? process.cwd()), signal)
    : start()
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return
  if (process.platform === 'win32') {
    const kill = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    kill.on('error', () => child.kill(signal))
    kill.on('exit', (code) => code && child.exitCode === null && child.kill(signal))
    return
  }
  try { process.kill(-child.pid, signal) } catch { child.kill(signal) }
}

function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}

/** A child that never spawned has no pid: killing it would signal this whole process group. */
const stop = (child: ChildProcess, drain?: Promise<unknown>) => {
  const pid = child.pid
  if (!pid) return
  let terminating = false
  let grace: ReturnType<typeof setTimeout> | undefined
  let draining: ReturnType<typeof setTimeout> | undefined
  const terminate = () => {
    if (terminating) return
    terminating = true
    clearTimeout(draining)
    signalTree(child, 'SIGTERM')
    grace = setTimeout(() => signalTree(child, 'SIGKILL'), KILL_GRACE_MS)
    grace.unref()
  }
  child.once('close', () => {
    if (drain && process.platform !== 'win32' && groupAlive(pid)) return terminate()
    terminating = true
    clearTimeout(draining)
    clearTimeout(grace)
  })
  if (drain) {
    draining = setTimeout(terminate, CANCEL_DRAIN_MS)
    void drain.then(terminate, terminate)
  } else terminate()
}

const held = (deps: Shared, lease: Lease) => {
  if (lease.finished) return true
  // 墙上时钟覆盖休眠，单调时钟防止系统时间回拨延长租约。
  if (Math.max(Date.now() - lease.at, performance.now() - lease.monotonic) >= deps.leaseMs) lease.lost = true
  return !lease.lost
}

type Outcome = 'done' | 'failed' | 'conflict' | 'stopped'

async function finishOnCloud(job: Pick<Job, 'id' | 'runtime'>, deps: Shared, outcome: Outcome, reason: string, report?: JobReport, lease?: Lease) {
  let acknowledged = false
  try {
    const sent = deps.api.finishJob(deps.machineId, job.id, outcome, reason, report)
    if (lease) lease.finishing = sent.then(result => result.ok && result.value.finished === true, () => false)
    const result = await sent
    acknowledged = result.ok && result.value.finished === true
    if (lease && acknowledged) lease.finished = true
    return result
  } finally {
    if (lease) lease.finishing = undefined
    logRunner('task', 'finish', { job: job.id, source: job.runtime, outcome, acknowledged })
  }
}

function taskFinishedFailure(summary: string): FailureDetail {
  return {
    summary,
    code: 'task_finished',
    source: 'sync',
    attempt: 1,
    maxAttempts: MAX_RETRY_ATTEMPTS,
    pauseReason: 'unsafe',
    safeToRetry: false,
    history: [],
  }
}

function writebackRecovery(job: Job, report: JobReport, denied?: { code?: string; error: string }): JobReport {
  if (denied?.code === 'task_finished') {
    const { recovery: _, ...rest } = report
    return { ...rest, failure: taskFinishedFailure(denied.error) }
  }
  return job.chat && !job.flow ? { ...report, recovery: { safe: false, stopped: true, resumable: true, writeback: true } } : report
}

type FinishJob = (outcome: Outcome, reason?: string, report?: JobReport, landed?: () => void) => Promise<void>

/** What the job changed goes back, then how it ended; `landed` once both were taken. */
async function sendBack(job: Job, deps: StepDeps, ws: TaskFolder, report: JobReport, sync: Sync, stream: ReturnType<typeof streamOut>,
  finish: FinishJob, landed: () => void, repair: <T>(operation: () => Promise<api.Call<T>>) => Promise<api.Call<T>>,
  confirm: () => Promise<api.Call<unknown>>): Promise<void> {
  const lands = job.flow?.phase === 'land' && !report.review
  const closesTask = job.flow && !report.review && !report.landReady && (report.deliveryCompleted ??
    (job.flow.verb === 'implement' || job.flow.verb === 'create' && job.flow.skip_plan))
  const taskReply = job.chat && !job.flow
  const stopped = () => stream.asked() || stream.lost()
  const published = await repair(async () => {
    if (lands && !syncedArchive(ws)) {
      const refreshed = await pullTaskChanges(ws, stopped)
      if (!refreshed.ok) return refreshed
    }
    const pushed = await push(ws, { id: job.id, machineId: deps.machineId }, stopped)
    if (!pushed.ok) return pushed
    const archive = (lands || closesTask && report.deliveryId) ? syncedArchive(ws) : undefined
    if (lands && !archive) return { ok: false, code: 'land_archive_sync', error: 'Verify the saved card is archived and its attachments are available.' }
    return { ok: true, value: { archive } }
  })
  const confirmed = published.ok ? await sync('confirm', confirm) : undefined
  const denied = !published.ok ? published : confirmed && !confirmed.ok ? confirmed : undefined
  if (denied && !stopped()) stream.event({ kind: 'error', data: { text: denied.error } })
  if ((!denied && !lands) || stopped()) await stream.end()
  if (stream.lost()) return
  if (stream.asked()) return finish('stopped', '', report)
  if (denied) return finish('failed', denied.error, writebackRecovery(job, report, denied))
  return finish('done', '', {
    ...report,
    ...(taskReply ? { replyWriteSynced: true } : {}),
    ...(published.ok && published.value.archive ? { archive: published.value.archive } : {}),
  }, landed)
}

/** The runtime's settings and the keys this computer holds for it. */
export const settingsOf = (job: Job): Settings => ({ settings: job.settings, secrets: secretsOf(job.runtimeId) })

/** A runtime's keys (#2135), kept here and nowhere else; Cloud hears only that it is done. */
async function runSecret(job: Job, deps: Shared): Promise<void> {
  if (!job.runtimeId || !job.secrets) return void (await finishOnCloud(job, deps, 'failed', 'This job carries no keys.'))
  try {
    keepSecrets(job.runtimeId, job.secrets)
  } catch (e) {
    return void (await finishOnCloud(job, deps, 'failed', e instanceof Error ? e.message : String(e)))
  }
  await finishOnCloud(job, deps, 'done', '')
}

/** A connection test (#2074): the prompt alone, on the job's connector and model, reported as
 *  `not_installed`, `signed_out` or `timeout`, the connector's own words, or done with how long it took. */
async function runTest(job: Job, deps: Shared, lease: Lease): Promise<void> {
  const finish = async (outcome: 'done' | 'failed', reason: string, ms?: number) => {
    for (let attempt = 1; held(deps, lease); attempt++) {
      const sent = await finishOnCloud(job, deps, outcome, reason, ms === undefined ? undefined : { ms })
      if (sent.ok && sent.value.finished) { clearCheckpoint(job.id); return }
      if (sent.ok || !retryableSync(sent)) break
      const decision = planRetry(makeFailure('sync', sent.error, { code: sent.code }), attempt, Date.now(), () => deps.retryMs)
      if ('pause' in decision) break
      await waitForRetry(decision.plan.at)
    }
    console.error(`runner: connection test ${job.id}: Cloud did not accept the result.`)
  }
  const report = (await deps.runtimes()).find((r) => r.name === job.runtime)
  if (!report?.installed) return finish('failed', 'not_installed')
  if (report.loggedIn === false) return finish('failed', 'signed_out')
  const cwd = path.join(ownFolder(), 'test')
  fs.mkdirSync(cwd, { recursive: true })
  let run: Plan
  let child: ChildProcessWithoutNullStreams
  let startedAt: number
  try {
    run = deps.plan(job.runtime, job.prompt, cwd, null, job.model, settingsOf(job))
    startedAt = Date.now()
    const env = run.transport.prepareEnv ? await run.transport.prepareEnv(run.env, cwd, text => console.info(text.trimEnd())) : run.env
    const launched = launch(job, run, { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    child = launched instanceof Promise ? await launched : launched
  } catch (error) {
    return finish('failed', error instanceof Error ? error.message : String(error))
  }
  child.stdin.on('error', () => {})
  let timer: NodeJS.Timeout | undefined
  const cancellation = new AbortController()
  const end = await Promise.race([
    executeHarnessTurn(run, {
      child, cwd, prompt: run.prompt, signal: cancellation.signal,
    }),
    new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), deps.testMs) }),
    new Promise<NodeJS.ErrnoException>(resolve => child.once('error', resolve)),
  ])
  clearTimeout(timer)
  cancellation.abort()
  stop(child)
  const ms = Date.now() - startedAt
  if (end === 'timeout') return finish('failed', 'timeout', ms)
  if (end instanceof Error) return end.code === 'ENOENT' ? finish('failed', 'not_installed') : finish('failed', end.message.slice(0, 300), ms)
  if (end.ok) return finish('done', '', ms)
  return finish('failed', (end.error || 'The connector stopped.').slice(0, 300), ms)
}

function report(job: Job, turn: HarnessTurnResult): JobReport {
  const { context, model, usage, costIncomplete, sessionId, result } = turn
  const limit = context?.limit ?? contextLimit(job.runtime, model ?? job.model ?? undefined)
  // The reply and board ledgers subtract the held session total when settling.
  const costUsd = turn.sessionCostUsd ?? turn.costUsd
  return {
    reply: result,
    session: sessionId,
    ...(usage ? { usage } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costIncomplete ? { costIncomplete: true } : {}),
    ...(context?.used !== undefined && limit ? { context: { used: context.used, limit } } : {}),
  }
}

/** A reply stopped part way: what the agent said by then. */
const cutShort = (said: JobReport, text: string): JobReport => ({ ...said, reply: said.reply || text || undefined, stopped: true })
