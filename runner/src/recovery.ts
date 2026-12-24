import { closeSyncRepair } from '../../cli/src/lib/shared/sync-repair'
import { requiresOriginalSession } from '../../cli/src/lib/agent/harnesses'
import { usesProtocolFork } from '../../cli/src/lib/agent/harnesses/launch'
import fs from 'node:fs'
import path from 'node:path'

import { killMarked, processesStopped, type Mark } from '../../cli/src/lib/agent/stop'
import { agentRecovery, antigravityProviderFailure, isSessionMissingFailure, MAX_RETRY_ATTEMPTS, pauseLine, readFailure, readRetryHistory, readRetryPause, readRetryPlan, type ExecutionFailure, type RetryPause, type RetryPlan, type RetryRecord } from '../../cli/src/lib/agent/retry'
import type { LocalReplyPart } from '../../cli/src/lib/shared/reply-parts'
import { isNonWritingWaitTool, turnSubmitted, type RunEvent } from '../../cli/src/lib/agent/harnesses/shared/events'
import { cloudLanguage } from '../../cli/src/lib/agent/language'
import type { Cleanup } from '../../cli/src/lib/agent/harnesses/shared/cleanup'
import { studioSessionOwnedByTask } from '../../cli/src/lib/agent/cloud-studios'
import * as api from './api'
import type { Job, JobReport, ReplyContext } from './api'
import { runnerHome } from './home'
import type { SyncStep } from './sync-retry'

export const recoveryBlocked = (job: Job) => cloudLanguage(job) === 'zh'
  ? '无法核对上次执行，已有成果已保留。' : 'The previous execution could not be verified. Saved work was preserved.'

export interface BoardRunSpend extends Pick<JobReport, 'usage' | 'costUsd' | 'costIncomplete'> {
  sessionId: string
  runtime?: string
  startedAt?: number
  context?: Partial<NonNullable<JobReport['context']>>
}

export interface Checkpoint {
  executionTimingClaim?: string
  executionTimings?: api.ExecutionTiming[]
  studioSnapshot?: import('../../cli/src/lib/agent/cloud-studios').StudioPin
  retryRound?: string
  syncRetries?: Partial<Record<SyncStep, { attempt: number; at: number; record?: RetryRecord }>>
  boardSync?: {
    rounds: number
    active?: { dir: string; mark: Mark; process?: Checkpoint['process'] }
    terminal?: string
    terminalCode?: string
  }
  syncFailure?: { failure: ExecutionFailure; pause: RetryPause; safe: boolean }
  ending?: { outcome: 'done' | 'failed' | 'conflict' | 'stopped'; reason: string; report?: JobReport; unconfirmed?: boolean; refreshArchive?: boolean }
  reconcileRetry?: { attempt: number; at: number }
  taskRecovery?: api.TaskRecovery
  verifyingDelivery?: boolean
  boardRepair?: { reason: string; run: string }
  flowRun?: { id: string; finished: boolean; freshSession?: boolean; card?: number; agentSession?: string; deliveryId?: string; from?: string; failure?: ExecutionFailure; retryPause?: RetryPause; resumeDiagnostic?: string | null; priorSpend?: BoardRunSpend[] }
  forkSource?: string
  reviewMarks?: ReturnType<typeof import('./chats').reviewMarks>
  reviewedRejections?: import('./rejections').Laid
  boardContinuation?: { report: JobReport; facts: string; prompt: string; validation?: boolean; sessionTotal?: number | null; freshSession?: boolean }
  replyInitializing?: boolean
  replyReviewRevision?: number
  replyContext?: ReplyContext
  mark?: Mark
  cleanup?: Cleanup
  process?: { pid: number; since: number }
  updating?: boolean
  interrupted?: true
  flowResume?: boolean
  session?: string
  sessionReset?: boolean
  submitted?: boolean
  submissionUnknown?: boolean
  started?: boolean
  opaque?: boolean
  tracksSubmission?: boolean
  effects?: boolean
  retry?: { since: number; attempt: number; pending?: RetryPlan; at?: number }
  retryHistory?: RetryRecord[]
  failure?: ExecutionFailure
  retryPause?: RetryPause
  launching?: true
  attempts?: (Pick<JobReport, 'session' | 'usage' | 'costUsd' | 'costIncomplete'> & { resume?: string | null })[]
  partialReply?: string
  replyParts?: { cwd: string; parts: LocalReplyPart[] }
  replyImages?: { job: string; files: Record<string, { id?: string; status: 'saved' | 'not_saved' }> }
  pending: string[]
  completed?: { outcome: 'done' | 'failed'; reason?: string; report: JobReport }
}

const checkpointDir = () => path.join(runnerHome(), 'checkpoints')

export const retryFileOf = (id: string) => path.join(checkpointDir(), `${encodeURIComponent(id)}.retry`)

const fileOf = (id: string) => path.join(checkpointDir(), `${encodeURIComponent(id)}.json`)

function readCheckpointFile(file: string) {
  const held = JSON.parse(fs.readFileSync(file, 'utf8')) as Checkpoint & {
    syncRetry?: { step: SyncStep; attempt: number; at: number }
  }
  if (!held || !Array.isArray(held.pending) || !held.pending.every((id) => typeof id === 'string')) throw new Error('进度格式错误')
  return held
}

export function readCheckpoint(id: string): Checkpoint | null {
  try {
    const held = readCheckpointFile(fileOf(id))
    const pending = held.syncRetry
    if (pending && Number.isSafeInteger(pending.attempt) && pending.attempt >= 1 && Number.isFinite(pending.at)) {
      held.syncRetries ??= {}
      held.syncRetries[pending.step] ??= { attempt: pending.attempt, at: pending.at }
    }
    delete held.syncRetry
    held.failure = readFailure(held.failure)
    held.retryPause = readRetryPause(held.retryPause)
    held.retryHistory = readRetryHistory(held.retryHistory)
    if (held.retry?.pending) {
      const pending = readRetryPlan(held.retry.pending, held.retry.attempt)
      if (!pending) held.retry.at = held.retry.pending.at ?? 0
      held.retry.pending = pending
    }
    return held
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    // 损坏的进度不能当成从未执行。
    return { updating: true, started: true, pending: ['unknown'] }
  }
}

export function saveCheckpoint(id: string, checkpoint: Checkpoint): void {
  const file = fileOf(id)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(checkpoint), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}

export function reviewCheckpoints(): { id: string; marks: NonNullable<Checkpoint['reviewMarks']> }[] {
  const dir = checkpointDir()
  let files: string[]
  try {
    files = fs.readdirSync(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  return files.filter(file => file.endsWith('.json')).flatMap(file => {
    try {
      const marks = readCheckpointFile(path.join(dir, file)).reviewMarks
      return marks ? [{ id: decodeURIComponent(path.basename(file, '.json')), marks }] : []
    } catch {
      return []
    }
  })
}

export function clearCheckpoint(id: string, { keepReviewMarks = false } = {}): void {
  const checkpoint = readCheckpoint(id)
  if (keepReviewMarks && checkpoint?.reviewMarks) return
  fs.rmSync(fileOf(id), { force: true })
  if (checkpoint) fs.rmSync(retryFileOf(checkpoint.retryRound ?? id), { force: true })
}

export function settleCheckpointPending(checkpoint: Checkpoint, event: RunEvent): boolean {
  if ((event.kind !== 'tool_call' && event.kind !== 'tool_call_update')
    || !['completed', 'failed'].includes(event.data.status)) return false
  const next = checkpoint.pending.filter((id) => id !== event.data.toolCallId)
  if (next.length === checkpoint.pending.length) return false
  checkpoint.pending = next
  return true
}

export function checkpointEvent(checkpoint: Checkpoint, event: RunEvent, runtime?: Job['runtime']): void {
  if (turnSubmitted(event)) checkpoint.submitted = true
  if (event.kind === 'tool_call' && !isNonWritingWaitTool(event.data.title, event.data.kind)) {
    const { toolCallId, status, kind } = event.data
    const mayWrite = !['read', 'search', 'fetch'].includes(kind)
    if (mayWrite) checkpoint.effects = true
    if ((mayWrite || runtime === 'antigravity') && !['completed', 'failed'].includes(status)
      && !checkpoint.pending.includes(toolCallId)) checkpoint.pending.push(toolCallId)
  }
  settleCheckpointPending(checkpoint, event)
}

/** 恢复前确认所有带本轮标记的进程已结束。 */
export async function stopReply(id: string, timeout: number): Promise<boolean> {
  const checkpoint = readCheckpoint(id)
  if (!await stopCheckpointProcess(checkpoint?.boardSync?.active, timeout)) return false
  return stopCheckpointProcess(checkpoint, timeout)
}

export async function stopCheckpointProcess(held: Pick<Checkpoint, 'mark' | 'process'> | null | undefined, timeout: number) {
  if (!held?.mark) return true
  killMarked(held.mark, held.process)
  const until = Date.now() + timeout
  while (!processesStopped(held.mark, held.process)) {
    if (Date.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return true
}

export function finishSyncRepair(id: string, checkpoint: Checkpoint) {
  const held = checkpoint.boardSync
  if (!held?.active) return held?.terminal
  const { dir } = held.active
  const reason = closeSyncRepair(dir)
  if (reason) held.terminal = reason
  delete held.active
  saveCheckpoint(id, checkpoint)
  try { fs.rmSync(dir + '.closed', { recursive: true, force: true }) } catch { /* The reason is already in the checkpoint. */ }
  return held.terminal
}

export function checkpointHasUnconfirmedCleanup(checkpoint: Pick<Checkpoint, 'pending' | 'cleanup'>): boolean {
  return checkpoint.pending.length > 0 || checkpoint.cleanup?.status === 'unconfirmed' || !!checkpoint.cleanup?.kept?.length
}

export function replayable(checkpoint: Checkpoint): boolean {
  return !checkpoint.submissionUnknown && checkpoint.submitted !== true && checkpoint.effects !== true
    && (checkpoint.effects === false || checkpoint.started === false)
    && !checkpointHasUnconfirmedCleanup(checkpoint) && !checkpoint.opaque && !checkpoint.launching
}

export const isReply = (job: Job) => !job.flow && !!(job.chat || job.discussion)
export const usesBoardRun = (job: Job, checkpoint: Checkpoint) =>
  !checkpoint.boardContinuation && !!(job.flow || job.agent || job.review)

export function checkpointRecovery(
  job: Job,
  checkpoint: Checkpoint,
  stopped: boolean,
  failure?: ExecutionFailure,
  manual = false,
) {
  const board = usesBoardRun(job, checkpoint)
  if (!board && checkpoint.session && !isSessionMissingFailure(failure) && !studioSessionOwnedByTask(job.task, checkpoint.session)) {
    return 'unsafe'
  }
  const unconfirmedCleanup = checkpointHasUnconfirmedCleanup(checkpoint)
  const carriesExistingSession = !!job.resume && !job.fork && !checkpoint.sessionReset
  const canReplay = failure?.code !== 'idle_timeout' && replayable(checkpoint) && (!board || checkpoint.started === false)
    && (!requiresOriginalSession(job.runtime)
      ? !(usesProtocolFork(job.runtime) && job.fork && isSessionMissingFailure(failure) && !checkpoint.session)
      : !isSessionMissingFailure(failure) && !carriesExistingSession
        && (checkpoint.started === false || checkpoint.tracksSubmission === true))
  const session = board ? checkpoint.flowRun?.id : checkpoint.opaque && !checkpoint.boardContinuation ? undefined : checkpoint.session
  if (isSessionMissingFailure(failure)) {
    if (!stopped || unconfirmedCleanup) return 'unsafe'
    return canReplay ? 'replay' : 'unsafe'
  }
  if (requiresOriginalSession(job.runtime) && stopped && !unconfirmedCleanup
    && !checkpoint.ending && !checkpoint.completed && !(board && checkpoint.flowRun?.finished)
    && canReplay && !carriesExistingSession) {
    return 'replay'
  }
  return agentRecovery({
    stopped,
    completed: !!checkpoint.ending || !!checkpoint.completed || board && checkpoint.flowRun?.finished,
    session,
    replayable: canReplay,
    unconfirmedCleanup: manual && !!session ? false : unconfirmedCleanup,
  })
}

export function replyRecovery(
  job: Job,
  checkpoint: Checkpoint,
  stopped: boolean,
): NonNullable<JobReport['recovery']> {
  const safe = checkpointRecovery(job, checkpoint, stopped, checkpoint.failure, false) === 'replay'
  const resumable = checkpointRecovery(job, checkpoint, stopped, checkpoint.failure, true) === 'resume'
  return { safe, stopped, resumable }
}

/** Both the Runner and a detached worker sweep use the same handoff after checking ownership and process exit. */
export async function recoverInterruptedJob(machine: string, job: Job, checkpoint: Checkpoint | null,
  stopped: boolean, valid: () => boolean, reason?: string) {
  if (!valid() || !stopped && (job.flow || checkpoint?.boardSync?.active || checkpoint?.boardSync?.terminal)) return
  if (stopped && checkpoint?.boardSync) {
    const terminal = finishSyncRepair(job.id, checkpoint)
    if (terminal) {
      const saved = checkpoint.ending?.report ?? checkpoint.completed?.report ?? checkpoint.boardContinuation?.report
      const result = await api.finishJob(machine, job.id, 'failed', terminal, { ...saved, processesStopped: true })
      if (!valid() || !result.ok) return
      if (result.value.finished && checkpoint.completed?.outcome !== 'done' && !checkpoint.boardContinuation) clearCheckpoint(job.id)
      return result.value
    }
    // Land retains its project lease until Cloud reclaims the ended worker.
    if (job.flow?.phase === 'land' && checkpoint.boardSync.rounds) return
  }
  const effectiveFailure = checkpoint ? (checkpoint.retry?.pending?.failure ?? checkpoint.failure) : undefined
  const recovery = checkpoint ? checkpointRecovery(job, checkpoint, stopped, effectiveFailure) : 'unsafe'
  const proof = stopped ? { processesStopped: true } : undefined
  const reply = isReply(job)
  const report: JobReport | undefined = reply && checkpoint ? {
    ...proof, session: checkpoint.session,
    reply: antigravityProviderFailure(effectiveFailure) ? undefined : checkpoint.partialReply, ...replySpent(checkpoint, job.runtime),
    recovery: replyRecovery(job, checkpoint, stopped),
  } : proof
  const knownFailure = job.runtime === 'antigravity' && !checkpoint?.retry?.pending && antigravityProviderFailure(effectiveFailure)
  if (checkpoint && (recovery !== 'unsafe' || stopped && knownFailure) && job.flow?.phase !== 'land') {
    const prepared = await api.finishJob(machine, job.id, 'update_prepare', '', report)
    if (!valid() || !prepared.ok) return
    if (prepared.value.finished) {
      clearCheckpoint(job.id, { keepReviewMarks: true })
      return prepared.value
    }
    if (!prepared.value.prepared) return
    if (!checkpoint.updating) checkpoint.interrupted = true
    if (job.flow) checkpoint.flowResume ??= job.flow.resume === true
    checkpoint.updating = true
    saveCheckpoint(job.id, checkpoint)
    const resumed = await api.finishJob(machine, job.id, 'update_resume', '', report && { ...report, session: undefined })
    if (!valid() || !resumed.ok) return
    if (resumed.value.finished) clearCheckpoint(job.id, { keepReviewMarks: true })
    return resumed.value
  }
  // A failed renewal can still allow Cloud to settle a lapsed claim with proof of exit.
  const renewed = await api.renewJob(machine, job.id)
  if (!valid() || !renewed.ok) return
  const requestedStop = renewed.value.stop
  if (requestedStop && !stopped) return
  const manualResumable = reply && report?.recovery?.resumable === true
  const message = reason ?? (manualResumable
    ? effectiveFailure?.summary ?? pauseLine('manual', cloudLanguage(job) === 'zh')
    : reply ? 'recovery_unsafe' : recoveryBlocked(job))
  const finalReport: JobReport | undefined = manualResumable && report ? {
    ...report,
    failure: {
      summary: message,
      ...(effectiveFailure?.detail && effectiveFailure.detail !== message ? { detail: effectiveFailure.detail } : {}),
      ...(effectiveFailure?.code ? { code: effectiveFailure.code } : {}),
      source: effectiveFailure?.source ?? 'runner',
      runtime: { connector: job.runtime, name: null, model: job.model ?? null },
      attempt: Math.max(1, checkpoint?.retry?.attempt ?? 1),
      maxAttempts: MAX_RETRY_ATTEMPTS,
      pauseReason: 'manual',
      safeToRetry: true,
      sessionAction: 'resume',
      history: checkpoint?.retryHistory ?? [],
    },
  } : report
  const result = await api.finishJob(machine, job.id, requestedStop ? 'stopped' : 'failed', requestedStop ? '' : message, finalReport)
  if (!valid() || !result.ok) return
  if (result.value.finished && checkpoint) {
    if (requestedStop) clearCheckpoint(job.id)
    else if (reply && finalReport && !checkpoint.completed) {
      checkpoint.completed = { outcome: 'failed', reason: message, report: finalReport }
      saveCheckpoint(job.id, checkpoint)
    }
  }
  return result.value
}

/** Tokens are per attempt; Claude's prices remain session totals for Cloud to subtract. */
export function replySpent(checkpoint: Checkpoint, runtime: string): Pick<JobReport, 'usage' | 'costUsd' | 'attemptCosts' | 'costIncomplete'> {
  const attempts = checkpoint.attempts ?? []
  const used = attempts.filter(a => a.usage)
  const costed = attempts.filter(a => a.costUsd !== undefined)
  const sum = (key: keyof NonNullable<JobReport['usage']>) => used.reduce((n, a) => n + a.usage![key], 0)
  const incomplete = attempts.some(a => a.costIncomplete && runtime === 'antigravity'
    || costed.length > 0 && (a.costUsd === undefined || a.costIncomplete))
  const spent = {
    ...(incomplete ? { costIncomplete: true } : {}),
    ...(used.length ? { usage: { input: sum('input'), cacheCreation: sum('cacheCreation'), cacheRead: sum('cacheRead'), output: sum('output') } } : {}),
    ...(costed.length ? { costUsd: costed.reduce((n, a) => n + a.costUsd!, 0) } : {}),
  }
  if (runtime !== 'claude-code' || !attempts.length) return spent
  return {
    ...(incomplete ? { costIncomplete: true } : {}),
    ...(spent.usage ? { usage: spent.usage } : {}),
    ...(attempts.at(-1)?.costUsd !== undefined ? { costUsd: attempts.at(-1)!.costUsd } : {}),
    attemptCosts: attempts.map(({ resume, session, costUsd }) => ({ resume, session, costUsd })),
  }
}
