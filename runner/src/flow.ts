import { requiresOriginalSession } from '../../cli/src/lib/agent/harnesses'
import { jobImagePath, writeJobImages } from './attachments'
import verifyDelivery from '../../cli/src/prompts/verify-delivery.md'

import { assetRef } from '../../preview-components/src/internal/task-assets'
import { STUDIO_SNAPSHOT_ENV, studioSessionOwnedByTask } from '../../cli/src/lib/agent/cloud-studios'
import { readCheckpoint, type BoardRunSpend } from './recovery'
import { agentRecovery, antigravityProviderFailure, clipDetail, clipSummary, isSessionMissingFailure, makeFailure, MAX_RETRY_ATTEMPTS, mergeRetryHistory, planRetry, RETRY_FILE_ENV, readRetryPause, resumeBlocked, unconfirmedRecoveryPrompt, type ExecutionFailure, type FailureDetail, type RetryPause, type RetryRecord } from '../../cli/src/lib/agent/retry'
import { stoppedCleanupConfirmed } from '../../cli/src/lib/agent/harnesses/shared/cleanup'
import { flowSessionKind, type CloudExecution, type FlowSessionKind } from '../../cli/src/lib/cloud/execution'
// A flow job (#2020): one board verb, run with the akb the Runner carries on the task's board
// and followed to its end — for `implement`, until the delivery has landed. A periodic agent's
// job (#2068) runs its own command the same way, on the project's board.

import { cloudLanguage } from '../../cli/src/lib/agent/language'
import { processesStopped, runMark } from '../../cli/src/lib/agent/stop'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { ContextAction } from '../../cli/src/lib/agent/context'
import { DELIVERY_ID_ENV, DELIVERY_PHASE_ENV, REVIEW_FINGERPRINT_ENV, SAVED_PREVIEW_FILE_ENV, SESSION_COST_ENV, TASK_IMAGES_ENV, TASK_REQUEST_ENV } from '../../cli/src/lib/agent/env'
import { reviewFingerprint } from '../../cli/src/lib/agent/runtime-context'
import { EXECUTION_RUNTIMES_ENV, GLOBAL_ID, GLOBAL_NAME, type ExecutionRuntimes } from '../../cli/src/lib/agent/runtimes'
import { resumeSessionId, type ReconcileResult } from '../../cli/src/lib/agent/sessions'
import { readStoreAt } from '../../cli/src/lib/agent/store'
import { isBoardDir } from '../../cli/src/lib/board-cli'
import type { DeliveryEnding, DeliveryStatus, RunRecord } from '../../cli/src/lib/agent/types'
import { parseFrontmatter } from '../../cli/src/lib/frontmatter'
import { asEvent, type RunEvent } from '../../cli/src/lib/agent/harnesses/shared/events'
import { reviewOf as cardReviewOf } from '../../cli/src/lib/card-review'
import type * as api from './api'
import { FLOW_VERBS, type AgentJob, type Flow, type Job, type JobReport, type RuntimeReport } from './api'
import { answerOf, runAkb, type Akb, type Ran } from './akb'
import { containsCommit, lockDeliveryProject, verifiedDeliveryWorkspace } from '../../cli/src/lib/agent/delivery-workspace'
import { resolveForkStrategy, usesProtocolFork } from '../../cli/src/lib/agent/harnesses/launch'
import { LABELS, providerKey, providerOf, secretKeys, settingKeys } from './runtimes'
import { runtimeCredentialsFile, secretsOf } from './secrets'
import { akbCardOf, cardAssetsDir, cardFile, findCard, pull, pullTaskChanges, push, workspaceOf, type TaskFolder } from './task-folder'
import { implementationDiscussionFile, studioName } from '../../cli/src/lib/shared/board-files.ts'
import { projectStateDir } from '../../cli/src/lib/machine/project'
import { hasRunState } from '../../cli/src/lib/machine/run-state'
import { agentReview, isFlatReviewPlan, isWaitingReview, reviewAllows, reviewAuthorization } from '../../cli/src/lib/shared/review-plan'
import { stageSavedPreviews } from './saved-previews'
import { pinReviewSnapshot } from './review-snapshots'
import { layOut, type Laid } from './rejections'
import { removeLegacyKanbanSkill } from './kanban-skill'
import { installCommitHook } from '../../cli/src/lib/skill/hook'
import { syncRefusal, syncStopped, type Sync, type SyncStep } from './sync-retry'
import { logChildOutput } from './runner-log'

/** Why the runtime a job names cannot run here; null when it can. */
export function unavailable(wanted: Job['runtime'], reports: RuntimeReport[]): string | null {
  const report = reports.find((r) => r.name === wanted)
  if (!report?.installed) return `${LABELS[wanted]} is not installed on this computer.`
  if (report.loggedIn === false) return `${LABELS[wanted]} is not signed in on this computer.`
  return null
}

export interface FlowDeps {
  machineId: string
  akb: Akb
  runtimes: () => Promise<RuntimeReport[]>
  api: Pick<typeof api, 'readTask' | 'readRejections' | 'markReviewed'>
  /** How long stopping the job's board runs may take. */
  stopMs: number
}

export interface FlowIo {
  show: (text: string) => void
  event: (event: RunEvent) => void
  timing?: (timing: api.ExecutionTiming) => void
  track: (child: ChildProcess) => void
  /** What stopping the job does beyond its own processes: the board runs it started. */
  onStop: (stop: () => Promise<void>) => void
  lost: () => boolean
  asked?: () => boolean
  diagnostic?: string
  executionRuntimes?: string
  repairDelivery?: boolean
  resetSession?: boolean
  sync?: Sync
  boardSync?: <T>(operation: () => Promise<api.Call<T>>, phase?: 'preparation' | 'writeback', saved?: JobReport) => Promise<api.Call<T>>
  retryFile?: string
  recover?: <T>(failure: ExecutionFailure, operation: () => Promise<api.Call<T>>) => Promise<api.Call<T>>
  waitForLogin?: () => Promise<boolean>
  starting?: () => void | Promise<void>
  flowRun?: import('./recovery').Checkpoint['flowRun']
}

const stopping = (io: FlowIo) => io.lost() || !!io.asked?.()
export const attemptSync = <T>(io: FlowIo, step: SyncStep, operation: () => Promise<api.Call<T>>) => io.sync ? io.sync(step, operation) : operation()

export const prepareBoard = <T>(io: FlowIo, operation: () => Promise<api.Call<T>>) =>
  io.boardSync ? io.boardSync(operation) : attemptSync(io, 'prepare', operation)

export function refusedSync(job: Job, problem: Extract<api.Call<unknown>, { ok: false }>): string {
  if (problem.code === 'stopped') return ''
  console.error('runner: task sync refused', { job: job.id, code: problem.code, error: problem.error })
  return syncRefusal(job, problem)
}


export type FlowEnd = { ok: true; report: JobReport; reviewed?: Laid } | { ok: false; reason: string; stopped?: boolean; exhausted?: boolean; safeToRetry?: boolean; failure?: ExecutionFailure; report?: JobReport }

type Delivery = { id?: string; status?: DeliveryStatus; commit?: string; branch?: string; ending?: DeliveryEnding }

export function commandFailure(ran: Ran): Extract<api.Call<never>, { ok: false }> {
  const error = answerOf<{ error?: { message?: string; kind?: string; code?: string; status?: number } }>(ran)?.error
  return { ok: false, error: error?.message ?? refusal(ran),
    code: error?.code ?? error?.kind ?? (ran.code === null ? undefined : 'command_failed'), status: error?.status }
}

interface Run extends BoardRunSpend {
  cardId?: number | null
  parentId?: string
  cloudExecution?: CloudExecution
  sessionKind?: FlowSessionKind
  sessionCostUsd?: number
  harness?: string
  cwd?: string
  unspawned?: boolean
  submitted?: boolean
  unsubmitted?: boolean
  resumeId?: string
  resumedFrom?: string
  continues?: { resumeId: string; fork?: boolean }
  canResume?: boolean
  pendingWrites?: boolean
  blocker?: RunRecord['blocker']
  failure?: ExecutionFailure
  retryPause?: RetryPause
  retry?: { attempt: number; of: number; reason: string }
  retryHistory?: RetryRecord[]
  cleanup?: import('../../cli/src/lib/agent/harnesses/shared/cleanup').Cleanup
  agentPid?: number
  agentStartedAt?: number
  action?: string
  deliveryPhase?: RunRecord['deliveryPhase']
  status?: string
  endedAt?: number
  deliveryId?: string
  result?: string
}

/** What the runs this job started spent, summed and split by runtime (#629), and the context window
 *  the latest one counting it left (#52); each part left out when none reported it. */
export function spentBy(runs: Run[], job: Pick<Job, 'runtime' | 'runtimeId'>): Pick<JobReport, 'usage' | 'costUsd' | 'context' | 'runtimeCosts' | 'costIncomplete'> {
  const used = runs.filter((r) => r.usage)
  const costed = runs.filter((r) => typeof r.costUsd === 'number')
  const sum = (key: keyof api.Usage) => used.reduce((n, r) => n + (r.usage![key] || 0), 0)
  const costUsd = costed.reduce((n, r) => n + r.costUsd!, 0)
  const context = runs
    .filter((r) => r.context?.used !== undefined && r.context.limit)
    .reduce<Run | undefined>((last, r) => (!last || (r.startedAt ?? 0) >= (last.startedAt ?? 0) ? r : last), undefined)?.context
  return {
    ...(used.length ? { usage: { input: sum('input'), cacheCreation: sum('cacheCreation'), cacheRead: sum('cacheRead'), output: sum('output') } } : {}),
    ...(costed.length ? { costUsd, runtimeCosts: [{ runtimeId: job.runtimeId ?? null, runtime: job.runtime, costUsd }] } : {}),
    ...(runs.some(r => r.costIncomplete && job.runtime === 'antigravity'
      || costed.length > 0 && (r.costUsd === undefined || r.costIncomplete)) ? { costIncomplete: true } : {}),
    ...(context ? { context: { used: context.used!, limit: context.limit! } } : {}),
  }
}

/** 卡片当前是否待审，以及首个带选项的问题。 */
export function reviewOf(file: string): ReturnType<typeof cardReviewOf> {
  try {
    const meta = parseFrontmatter(fs.readFileSync(file, 'utf8')).meta
    return meta ? cardReviewOf(meta) : null
  } catch {
    return null
  }
}

export function isSuccessfulArchive(file: string): boolean {
  const { meta } = parseFrontmatter(fs.readFileSync(file, 'utf8'))
  return !!meta?.archived && !meta.rejected
}

export function isRejectedArchive(file: string): boolean {
  try {
    return parseFrontmatter(fs.readFileSync(file, 'utf8')).meta?.rejected === true
  } catch {
    return false
  }
}

/** Whether the card holds a question for the user. */
export function asks(file: string): boolean {
  try {
    return (parseFrontmatter(fs.readFileSync(file, 'utf8')).meta?.questions ?? []).length > 0
  } catch {
    return false
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function runCommand(akb: Akb, ws: TaskFolder, args: string[]) {
  return runAkb(akb, ['run', ...args, '--board', ws.board], { cwd: ws.cwd, board: ws.board })
}

async function boardRuns(akb: Akb, ws: TaskFolder, scope: string[]): Promise<Run[] | undefined> {
  const ran = await runCommand(akb, ws, ['list', '--all', ...scope])
  const parsed = answerOf<{ runs?: Run[]; error?: { kind?: string } }>(ran)
  if (parsed?.runs) return parsed.runs
  if (parsed?.error?.kind === 'no-board'
      && !fs.existsSync(path.join(ws.board, 'config.md'))
      && !fs.existsSync(path.join(ws.board, 'todo'))
      && !hasRunState(projectStateDir(ws.board))) {
    return []
  }
  return undefined
}

const jobOwns = (run: Run, job: string, machine: string) =>
  run.cloudExecution?.job === job && run.cloudExecution.machine === machine
const onTask = (run: Pick<Run, 'cardId' | 'cloudExecution'>, card: number) =>
  run.cardId === card && (run.cloudExecution?.card === undefined || run.cloudExecution.card === card)

/** Legacy runs may have the right lease and the wrong card. Check and stop them by lease. */
export async function stopFlowRuns(ws: TaskFolder, job: Job, deps: FlowDeps): Promise<boolean> {
  const until = Date.now() + deps.stopMs
  do {
    const runs = await boardRuns(deps.akb, ws, ['--execution', job.id])
    if (!runs) return false
    const owned = runs.filter(r => jobOwns(r, job.id, deps.machineId))
    if (owned.every(runStopped)) return true
    for (const run of owned) {
      if (run.status === 'running' && !run.parentId) await runCommand(deps.akb, ws, ['stop', run.sessionId])
    }
    await wait(250)
  } while (Date.now() < until)
  return false
}

/** A resume refusal meaning there is no delivery to carry on, so the card is built afresh. */
const FRESH_BUILD = new Set(['deliveryNotFound', 'deliveryCancelled', 'deliveryFinished'])

/** What the task page says when a resume cannot go on, with the button to press next. */
const RESUME_REFUSED: Record<string, string> = {
  deliveryHeld: '另一次构建正在处理这张卡，请等它结束后再点「续跑」。',
  deliveryTakenOver: '这张卡已由新的一次构建接手，请查看最新的执行。',
  deliveryRunGoing: '上次的运行还没停下，请稍后再点「续跑」。',
  deliveryCardGone: '这张卡已不在看板上，没有可续跑的内容，请点「重新发起」。',
}

export const isArchived = (ws: TaskFolder, id: number) =>
  path.relative(ws.board, findCard(ws.board, id) ?? ws.board).split(path.sep)[0] === '.archive'

export const refusal = (ran: Ran) => ran.last.replace(/^akb( raw)?: /, '').slice(0, 300) || 'akb stopped with an error.'
// Every line but stack frames, so a list of problems reaches the task page whole.
const reasonOf = (text?: string) => (text ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/^at\s/.test(l)).join('\n').slice(0, 300) || undefined

/** Forward live events and render the final receipt's text for the task log. */
function logLines(show: (text: string) => void, event: (event: RunEvent) => void, timing?: FlowIo['timing']) {
  let held = ''
  const said = (line: string) => {
    if (line.startsWith('{"kind":')) {
      let parsed: RunEvent | undefined
      try {
        const value = JSON.parse(line)
        if (value?.kind === 'execution_timing') {
          const run = value.data
          if (typeof run?.id === 'string' && Number.isSafeInteger(run.startedAt) &&
              (run.endedAt === undefined || Number.isSafeInteger(run.endedAt))) timing?.(run)
          return ''
        }
        parsed = asEvent(value)
      } catch {
        // not one after all
      }
      if (parsed) {
        event(parsed)
        return ''
      }
    }
    if (!line.startsWith('{"ok":')) return `${line}\n`
    let output = ''
    try {
      output = String((JSON.parse(line) as { output?: unknown }).output ?? '')
    } catch {
      return ''
    }
    return output.split('\n').filter((l) => !/^\s+(follow|stop) it:/.test(l)).map((l) => `${l}\n`).join('')
  }
  return {
    push: (chunk: string) => {
      const lines = (held + chunk).split('\n')
      held = lines.pop()!
      for (const line of lines) {
        const out = said(line)
        if (out) show(out)
      }
    },
    end: () => {
      const out = held ? said(held) : ''
      if (out) show(out)
    },
  }
}

export function effectiveFlowVerb(job: Pick<Job, 'sessionKind' | 'taskReview'> & { flow: Flow }): Exclude<Flow['verb'], 'create'> {
  const { flow } = job
  if (flow.verb !== 'create') return flow.verb
  const initial = job.taskReview && reviewAuthorization(job.taskReview, flow.review_stages)
  const skipPlan = job.sessionKind ? job.sessionKind === 'implement'
    : initial ? initial.kind === 'unreviewed' || initial.kind === 'flat' && flow.skip_plan : flow.skip_plan
  return skipPlan ? 'implement' : 'refine'
}

export function effectiveFlowAction(job: Pick<Job, 'sessionKind' | 'taskReview'> & { flow: Flow }): Exclude<ContextAction, 'card-chat'> | null {
  if (job.flow.phase === 'land') return 'land'
  const verb = effectiveFlowVerb(job)
  return verb === 'discard' ? null : verb
}

export type BoardAkb = (args: string[], show?: boolean, env?: NodeJS.ProcessEnv) => Promise<Ran>

/** akb, run on the task's board and followed to its end; with `task`, for that Cloud task. */
export function boardAkb(job: Job, ws: TaskFolder, deps: FlowDeps, io: FlowIo, task?: string): BoardAkb {
  return async (args: string[], show = false, env?: NodeJS.ProcessEnv) => {
    const refused = (last: string): Ran => ({ code: 1, out: '', last })
    if (stopping(io)) return refused('Task preparation stopped.')
    const at = args.includes('--') ? args.indexOf('--') : args.length
    const full = [...args.slice(0, at), '--board', ws.board, ...args.slice(at)]
    const log = show ? logLines(io.show, io.event, io.timing) : undefined
    if (show) await io.starting?.()
    if (stopping(io)) return refused('Task preparation stopped.')
    const ran = await runAkb(deps.akb, full, {
      cwd: ws.cwd, board: ws.board, task, language: cloudLanguage(job), show: log?.push, track: child => {
        logChildOutput(child, 'task', { job: job.id, source: job.runtime })
        io.track(child)
      },
      env: {
        ...env,
        [DELIVERY_PHASE_ENV]: env?.[DELIVERY_PHASE_ENV] ?? job.flow?.phase ?? (job.flow?.verb === 'resolve' && (job.sessionKind === 'implement' || job.flow.land_from) ? 'resolve' : undefined),
        [DELIVERY_ID_ENV]: env?.[DELIVERY_ID_ENV] ?? job.flow?.delivery_id,
        [RETRY_FILE_ENV]: io.retryFile,
        [EXECUTION_RUNTIMES_ENV]: io.executionRuntimes,
        AI4KANBAN_SYNC_DIAGNOSTIC: env?.AI4KANBAN_SYNC_DIAGNOSTIC ?? io.diagnostic,
        AI4KANBAN_REVIEW_STAGES: job.flow?.review_stages ? JSON.stringify(job.flow.review_stages) : undefined,
        AI4KANBAN_TASK_REVIEW: job.taskReview ? JSON.stringify(agentReview(job.taskReview)) : undefined,
        [REVIEW_FINGERPRINT_ENV]: job.taskReview ? reviewFingerprint(job.taskReview) : undefined,
        [STUDIO_SNAPSHOT_ENV]: task && ws.studioSnapshot ? JSON.stringify(ws.studioSnapshot) : undefined,
        AI4KANBAN_EXECUTION: JSON.stringify({ job: job.id, machine: deps.machineId,
          sessionKind: flowSessionKind(job.sessionKind),
          ...(task && job.flow && ws.number ? { card: ws.number } : {}) }),
      },
    })
    log?.end()
    return ran
  }
}

export async function prepareFlowBoard(job: Job, ws: TaskFolder, deps: FlowDeps, io: FlowIo, akb: BoardAkb): Promise<string | null> {
  const config = path.join(ws.board, 'config.md')
  if (!fs.existsSync(config)) {
    const init = await attemptSync(io, 'init', async () => {
      const ran = await akb(['raw', 'init'])
      return ran.code === 0 ? { ok: true, value: undefined } : commandFailure(ran)
    })
    if (!init.ok) return refusedSync(job, init)
  }
  removeLegacyKanbanSkill(ws.cwd)
  const hook = installCommitHook(ws.cwd, ws.board)
  if (hook.note) io.show(`${hook.note}\n`)
  const pulled = await prepareBoard(io, () => pull(ws, deps.machineId, () => stopping(io), job.flow?.phase === 'land' ? 'land' : ws.materialIssues ? 'implement' : undefined))
  if (!pulled.ok) return refusedSync(job, pulled) || 'Task preparation stopped.'
  return null
}

/** The board made, brought up to Cloud and set to run on the job's runtime; the refusal when not. */
async function setUp(job: Job, ws: TaskFolder, deps: FlowDeps, io: FlowIo): Promise<string | null> {
  const akb = boardAkb(job, ws, deps, io)
  const runtime = job.runtime
  const replayingReceipt = job.flow?.verify_delivery?.confirmed === true ||
    job.flow?.phase === 'land' && !!ws.number && isArchived(ws, ws.number) && !asks(cardFile(ws))
  if (!io.flowRun?.finished && !replayingReceipt) {
    let missing = unavailable(runtime, await deps.runtimes())
    if (missing?.endsWith(' is not signed in on this computer.') && io.waitForLogin) {
      if (!await io.waitForLogin()) return stopping(io) ? '' : missing
      missing = unavailable(runtime, await deps.runtimes())
    }
    if (missing) return missing
  }

  const failed = await prepareFlowBoard(job, ws, deps, io, akb)
  if (failed) return failed
  if (io.flowRun?.finished && job.flow?.phase !== 'land') return null
  const runtimes: ExecutionRuntimes = {
    default: {
      id: GLOBAL_ID, name: GLOBAL_NAME, harness: runtime,
      ...runtimeSettings(runtime, job.model, job.settings ?? {}, job.runtimeId),
    },
    picks: {},
    credentialsFile: runtimeCredentialsFile(),
  }
  io.executionRuntimes = JSON.stringify(runtimes)
  return null
}

function runtimeSettings(runtime: Job['runtime'], model: string | null | undefined, given: Record<string, string>, credentialId: string | null | undefined) {
  const values: Record<string, string> = { ...given, model: model ?? '' }
  const provider = providerKey(runtime)
  if (provider) values[provider] = providerOf(runtime, model, { settings: given, secrets: secretsOf(credentialId) }) ?? ''
  const privateKeys = new Set(secretKeys(runtime))
  const settings = Object.fromEntries(settingKeys(runtime).filter(key => !privateKeys.has(key) && values[key]).map(key => [key, values[key]!]))
  return { settings, ...(credentialId ? { credentialId } : {}) }
}

function sessionOfRun(run: Run | undefined, retryOriginal = false): string | undefined {
  if (!run) return
  if (isSessionMissingFailure(run.failure)) {
    return retryOriginal && requiresOriginalSession(run.harness) && run.failure?.code === 'session_not_found'
      ? resumeSessionId(run as RunRecord) : undefined
  }
  return run.resumeId
    ?? (run.continues && !run.continues.fork ? run.continues.resumeId : undefined)
    ?? (run.harness ? resumeSessionId(run as RunRecord) : undefined)
    ?? (run.canResume ? run.sessionId : undefined)
}

function runStopped(run: Run): boolean {
  if (!run.status || run.status === 'running') return false
  const root = run.agentPid ? { pid: run.agentPid, since: run.agentStartedAt ?? run.startedAt ?? 0 } : undefined
  return processesStopped(runMark(run.sessionId, run.agentStartedAt ?? run.startedAt), root)
}

function runHasUnconfirmedCleanup(run: Pick<Run, 'status' | 'pendingWrites' | 'cleanup'> | undefined): boolean {
  if (!run) return false
  const cleanupUnconfirmed = run.cleanup
    ? (run.status === 'stopped' ? !stoppedCleanupConfirmed(run.cleanup) : run.cleanup.status === 'unconfirmed')
      || !!run.cleanup.kept?.length
    : false
  return !!run.pendingWrites || cleanupUnconfirmed
}

function canReplaySetupRun(run: Run | undefined): boolean {
  if (!run || run.deliveryPhase === 'land' || run.submitted === true || run.result) return false
  if (run.resumedFrom || run.continues && !run.continues.fork) return false
  if (run.blocker || runHasUnconfirmedCleanup(run)) return false
  if (run.failure?.code === 'idle_timeout') return false
  if (requiresOriginalSession(run.harness) && isSessionMissingFailure(run.failure)) return false
  return run.unspawned === true || run.unsubmitted === true
}

function failedRunResumeDiagnostic(
  run: Run | undefined,
  stopped: boolean,
  zh: boolean,
  manual = false,
): string | undefined {
  const session = sessionOfRun(run, manual)
  const exited = stopped && !!run?.endedAt
    && (run.status === 'error' || run.status === 'stopped' || run.status === 'interrupted')
  const unconfirmedCleanup = !!run?.blocker || runHasUnconfirmedCleanup(run)
  if (manual && exited && run?.failure?.code !== 'session_mismatch') {
    if (session) return
    if (!unconfirmedCleanup && (!requiresOriginalSession(run?.harness) || canReplaySetupRun(run))) return
  }
  return resumeBlocked({
    stopped: exited,
    session,
    unconfirmedCleanup,
  }, zh)
}

function recoveryArgs(run: NonNullable<FlowIo['flowRun']>): string[] {
  return run.finished ? ['run', 'log', run.id] : ['run', 'resume', run.id, run.freshSession ? '--fresh' : '--require-session']
}

function runsSpent(runs: Run[], since: number, job: Job, io: FlowIo, machine: string, card?: number): Run[] {
  const source = job.flow?.session_from ?? (job.flow?.historical_recovery ? undefined : job.flow?.sync_recovery_of ?? job.syncRecoveryOf ?? io.flowRun?.from)
  const current = runs.filter(r => (card === undefined || onTask(r, card)) &&
    (jobOwns(r, job.id, machine) || !!source && jobOwns(r, source, machine)
    || card === undefined && !r.cloudExecution && (r.startedAt ?? 0) >= since))
  // The CLI replaces an interrupted run record when it opens the resumed attempt.
  const saved = job.flow?.historical_recovery || card !== undefined && io.flowRun?.card !== card ? [] : io.flowRun?.priorSpend ?? []
  return [...new Map([...saved, ...current].map(run => [run.sessionId, run])).values()]
}

/** A review of these archived tasks, each `<task>:<card>` (#2065, #165), on the project's board. */
export async function runReview(job: Job, ws: TaskFolder, tasks: string[], deps: FlowDeps, io: FlowIo): Promise<FlowEnd> {
  const since = Date.now()
  const failed = await setUp(job, ws, deps, io)
  if (failed) return { ok: false, reason: failed, safeToRetry: !io.flowRun }
  const akb = boardAkb(job, ws, deps, io)
  const args = io.flowRun ? recoveryArgs(io.flowRun) : ['memory', 'review', '--task', ...tasks]
  const ran = await akb([...args, '--follow', '--events'], true)
  if (io.lost()) return { ok: false, reason: '' }
  const answer = answerOf<{ result?: string; error?: { message?: string } }>(ran)
  if (ran.code !== 0) return { ok: false, reason: reasonOf(answer?.error?.message?.replace(/^run \S+ ended \w+: /, '')) ?? refusal(ran) }
  const runs = answerOf<{ runs?: Run[] }>(await akb(['run', 'list', '--all']))?.runs ?? []
  return { ok: true, report: { ...(answer?.result?.trim() ? { reply: answer.result.trim() } : {}), ...spentBy(runsSpent(runs, since, job, io, deps.machineId), job) } }
}

/** What the workspace's rejection review has not learned (#2067), laid out on the board,
 *  reviewed, sent back and marked learned. Its runs are answered, to count in what the job spent. */
async function reviewRejections(job: Job, ws: TaskFolder, deps: FlowDeps, io: FlowIo): Promise<{ runs: Run[]; failure?: string; laid?: Laid; session?: string }> {
  const workspace = workspaceOf(ws)
  if (!workspace) return { runs: [] }
  const read = await attemptSync(io, 'prepare', () => deps.api.readRejections(workspace))
  if (!read.ok) return { runs: [], failure: read.error }
  if (!read.value.tasks.length || stopping(io)) return { runs: [] }
  const since = Date.now()
  const akb = boardAkb(job, ws, deps, io)
  const directory = path.join(ws.board, '.sync')
  fs.mkdirSync(directory, { recursive: true })
  const scratch = fs.mkdtempSync(path.join(directory, 'rejection-review-'))
  try {
    const laid = layOut(scratch, read.value)
    await akb(['run', 'list', '--all'])
    const ran = await akb(['raw', 'review-dismissals', '--follow', '--events'], true, { AI4KANBAN_REJECTION_INPUT: scratch })
    const runs = (await boardRuns(deps.akb, ws, ['--execution', job.id]) ?? []).filter(r => (r.startedAt ?? 0) >= since &&
      r.cardId == null && jobOwns(r, job.id, deps.machineId))
    if (stopping(io)) return { runs }
    if (ran.code !== 0) return { runs, failure: refusal(ran) }
    return { runs, laid, session: answerOf<{ agentSession?: string }>(ran)?.agentSession }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
}

/** A project's periodic agent (#2068): its command on the project's board, followed to its end. */
export async function runAgent(job: Job & { agent: AgentJob }, ws: TaskFolder, deps: FlowDeps, io: FlowIo): Promise<FlowEnd> {
  const { name, studio, tasks } = job.agent
  if (studio) return { ok: false, reason: 'Studio roles no longer run on their own.' }
  const since = Date.now()
  const failed = await setUp(job, ws, deps, io)
  if (failed) return { ok: false, reason: failed, safeToRetry: !io.flowRun }
  // An interrupted review has no saved result or marking batch. Read a fresh batch.
  if (name === 'review-dismissals') {
    const { runs, failure, laid, session } = await reviewRejections(job, ws, deps, io)
    if (io.lost()) return { ok: false, reason: '' }
    return failure ? { ok: false, reason: failure } : { ok: true, report: { session, ...spentBy(runs, job) }, reviewed: laid }
  }
  if (io.flowRun) {
    const args = recoveryArgs(io.flowRun)
    const akb = boardAkb(job, ws, deps, io)
    const ran = await akb([...args, '--follow', '--events'], true)
    if (ran.code !== 0 || stopping(io)) return { ok: false, reason: refusal(ran) }
    const answer = answerOf<{ result?: string; agentSession?: string }>(ran)
    const runs = answerOf<{ runs?: Run[] }>(await akb(['run', 'list', '--all']))?.runs ?? []
    return { ok: true, report: { reply: answer?.result, session: answer?.agentSession,
      ...spentBy(runsSpent(runs, since, job, io, deps.machineId), job) } }
  }
  if (name === 'reflect' && !tasks?.length) return { ok: true, report: {} }
  const args = name === 'reflect' ? ['raw', 'reflect', '--cards', ...tasks!.map((t) => String(t.number))]
    : name === 'describe-project' ? ['memory', name] : ['raw', ...(name === 'prune-memory' ? ['memory', 'prune'] : [name])]
  const akb = boardAkb(job, ws, deps, io, ws.cloudTask ?? undefined)
  // Listing reaps a run a stopped Runner left recorded as live, which would hold the agent for good.
  await akb(['run', 'list', '--all'])
  const ran = await akb([...args, '--follow', '--events'], true)
  if (io.lost()) return { ok: false, reason: '' }
  const answer = answerOf<{ result?: string; agentSession?: string; error?: { message?: string } }>(ran)
  if (ran.code !== 0) return { ok: false, reason: reasonOf(answer?.error?.message?.replace(/^run \S+ ended \w+: /, '')) ?? refusal(ran) }
  const runs = answerOf<{ runs?: Run[] }>(await akb(['run', 'list', '--all']))?.runs ?? []
  return { ok: true, report: { ...(answer?.agentSession ? { session: answer.agentSession } : {}), ...(answer?.result?.trim() ? { reply: answer.result.trim() } : {}), ...spentBy(runsSpent(runs, since, job, io, deps.machineId), job) } }
}

export function saveTaskDiscussion(ws: Pick<TaskFolder, 'board' | 'task'>, transcript?: string | null): string | undefined {
  if (!transcript) return undefined
  const file = path.join(ws.board, implementationDiscussionFile(ws.task))
  const temporary = `${file}.${randomUUID()}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.writeFileSync(temporary, `${transcript}\n`, { mode: process.platform === 'win32' ? 0o600 : 0o400 })
    if (process.platform === 'win32' && fs.existsSync(file)) fs.chmodSync(file, 0o600)
    fs.renameSync(temporary, file)
  } finally {
    if (process.platform === 'win32' && fs.existsSync(file)) fs.chmodSync(file, 0o400)
    fs.rmSync(temporary, { force: true })
  }
  return file
}

/** The request's pictures (#2182), laid in the card's asset folder and shown on it. */
export function pictures(job: Pick<Job, 'id' | 'attachments'>, ws: TaskFolder, id: number): string {
  const dir = cardAssetsDir(ws, id)
  if (!job.attachments.length || !dir) return ''
  fs.mkdirSync(dir, { recursive: true })
  return job.attachments.map((a, i) => {
    const file = `${i + 1}-${path.basename(a.name).replace(/[^\w.-]+/g, '-')}`
    const target = path.join(dir, file)
    if (a.content === undefined) fs.copyFileSync(jobImagePath(job, a.name, i), target)
    else fs.writeFileSync(target, Buffer.from(a.content, 'base64'))
    return `\n<Asset src="${assetRef(file)}" label="${a.name.replace(/["<>]/g, '') || file}" />\n`
  }).join('')
}

/** `raw create`'s flags for a task's card fields: `related` and `blocked_by` name only the cards
 *  still open on this board, as akb takes them. */
export function cardFlags(ws: TaskFolder, fields: api.CardFields | undefined): string[] {
  if (!fields) return []
  const open = (keys: string[] | undefined) => (keys ?? []).map((k) => Number(/(\d+)$/.exec(k)?.[1]))
    .filter((n) => n > 0 && n !== ws.number && findCard(ws.board, n)?.startsWith(path.join(ws.board, 'todo') + path.sep))
  const lists: [string, (string | number)[]][] = [['--related', open(fields.related)], ['--blocked-by', open(fields.blocked_by)]]
  return [
    ...(fields.previews !== undefined ? ['--previews', fields.previews.join(',')] : []),
    ...lists.flatMap(([flag, list]) => list.length ? [flag, list.join(',')] : []),
  ]
}

export async function runFlow(job: Job & { flow: Flow }, ws: TaskFolder, deps: FlowDeps, io: FlowIo): Promise<FlowEnd> {
  const { flow } = job
  const since = Date.now()
  const fail = (reason: string): FlowEnd => ({ ok: false, reason })
  if (job.task !== ws.cloudTask || !ws.number || job.number !== undefined && job.number !== ws.number) {
    return fail('The task and its execution workspace do not match.')
  }
  if (!FLOW_VERBS.includes(flow.verb)) return fail('This task action is no longer supported.')
  const akb = boardAkb(job, ws, deps, io, ws.task)

  if (flow.verb === 'discard') return discardBuilds()
  if ('sessionKind' in job && !flowSessionKind(job.sessionKind)) {
    return fail('This task execution has no session kind.')
  }
  if (io.flowRun && io.flowRun.card !== ws.number) return unverifiedResume()
  if (io.flowRun?.failure) {
    const failure = io.flowRun.failure
    const pause = io.flowRun.retryPause ?? 'unsafe'
    const resumable = io.flowRun.resumeDiagnostic === null
    const diagnostic = resumable ? undefined : io.flowRun.resumeDiagnostic
      ?? resumeBlocked({ stopped: true, unconfirmedCleanup: true }, cloudLanguage(job) === 'zh')
    const detail = [diagnostic, failure.detail].filter(Boolean).join('\n')
    if (diagnostic) io.show(`[recovery] ${diagnostic}\n`)
    const failureDetail: FailureDetail = {
      summary: failure.summary,
      ...(detail ? { detail: clipDetail(detail) } : {}),
      ...(failure.code ? { code: failure.code } : {}),
      source: failure.source,
      runtime: { connector: job.runtime, name: null, model: job.model ?? null },
      attempt: 1,
      maxAttempts: MAX_RETRY_ATTEMPTS,
      pauseReason: pause,
      safeToRetry: resumable,
      sessionAction: resumable ? (io.flowRun.agentSession ? 'resume' : 'reset_replay') : 'pause_unsafe',
      history: [],
    }
    return { ok: false, reason: failure.summary, exhausted: failure.code === 'retry_exhausted' || io.flowRun.retryPause === 'limit', failure, report: { ...spentBy(runsSpent([], since, job, io, deps.machineId, ws.number), job), failure: failureDetail } }
  }

  const dispatchedReview = job.reviewAtDispatch ? job.taskReview : undefined
  const hasReview = !!job.taskReview || flow.review_stages !== undefined
  const verb = effectiveFlowVerb(job)

  if (verb === 'implement') ws.materialIssues = {}

  let currentTask: Extract<Awaited<ReturnType<typeof api.readTask>>, { ok: true }>['value'] | undefined

  async function refreshReview(action = verb): Promise<string | undefined> {
    if (!hasReview) return
    const current = await attemptSync(io, 'review', () => deps.api.readTask(ws.task))
    if (!current.ok) return refusedSync(job, current)
    const review = dispatchedReview ? {
      ...dispatchedReview,
      execution_authorized: current.value.review?.execution_authorized ?? dispatchedReview.execution_authorized,
    } : current.value.review
    currentTask = current.value
    if (!review || ['stopped', 'done', 'cancelled'].includes(current.value.status ?? '')) {
      return 'This execution no longer has review authorization.'
    }
    const authorization = reviewAuthorization(review, flow.review_stages, dispatchedReview ? undefined : flow.review_revision)
    if (authorization.kind === 'changed' || action === 'refine' && !reviewAllows(authorization, action) && !(job.sessionKind === 'refine' && flow.resume && authorization.kind === 'delivery')) {
      return 'Review authorization changed. Read the task again.'
    }
    if (action === 'implement') {
      if (!reviewAllows(authorization, action)) return 'Finish the agreed review stages before delivery.'
      if (flow.review_revision !== undefined && (flow.verify_delivery || flow.phase === 'land'
        ? flow.review_revision !== current.value.review?.revision : !dispatchedReview && flow.review_revision !== review.revision)) {
        return 'Review authorization changed. Read the task again.'
      }
    }
    job.taskReview = review
    if (ws.number && currentTask?.card_version && (review.execution_authorized === true || review.stages.some(s => s.status === 'approved' || s.status === 'done'))) {
      try {
        const card = cardFile(ws)
        const cardRelPath = path.relative(ws.board, card).split(path.sep).join('/')
        const cardBody = fs.existsSync(card) ? fs.readFileSync(card, 'utf8') : undefined
        pinReviewSnapshot({
          projectDir: ws.cwd,
          boardDir: ws.board,
          stateDir: projectStateDir(ws.board, ws.cwd),
          taskNumber: ws.number,
          rev: currentTask.card_version,
          cardRelPath,
          cardBody,
        })
      } catch { /* best-effort snapshot pinning */ }
    }
  }

  let previewDirectory: string | undefined
  async function launch(args: string[], show = false, env?: NodeJS.ProcessEnv, action = verb): Promise<Ran & { reviewRefused?: string }> {
    const denied = await refreshReview(action)
    const refuse = (reason: string) => ({ code: 1, out: '', last: reason, reviewRefused: reason })
    if (denied || stopping(io)) return { code: 1, out: '', last: denied || 'Task preparation stopped.', reviewRefused: denied }
    const review = job.taskReview
    const task = currentTask
    const startsDelivery = ['run resume', 'task implement'].includes(args.slice(0, 2).join(' '))
      || args.slice(0, 3).join(' ') === 'task __build resume'
    if (review && action === 'implement' && startsDelivery) {
      previewDirectory ??= fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-previews-'))
      const inputs = task?.preview_inputs
      const staged = await prepareBoard(io, () => stageSavedPreviews(previewDirectory!, ws, review, inputs, () => stopping(io)))
      if (!staged.ok) return refuse(refusedSync(job, staged))
      const changed = await refreshReview(action)
      if (changed) return refuse(changed)
      if (!isDeepStrictEqual(job.taskReview, review)) return refuse('Review authorization changed. Read the task again.')
      if (!dispatchedReview && (!Array.isArray(review.plan) || !review.plan.length) && (currentTask?.card_version !== task?.card_version || !isDeepStrictEqual(currentTask?.preview_inputs, inputs))) {
        return refuse('The saved Previews changed. Read the task again.')
      }
      if (staged.value) env = { ...env, [SAVED_PREVIEW_FILE_ENV]: staged.value }
    }
    return akb(args, show, env)
  }

  const failed = await setUp(job, ws, deps, io)
  if (failed) return { ok: false, reason: failed, safeToRetry: !io.flowRun }

  let id = akbCardOf(ws)
  if (flow.phase === 'land') {
    try { return id ? await land(id) : fail('This task has no card in the Land workspace.') }
    finally { if (previewDirectory) fs.rmSync(previewDirectory, { recursive: true, force: true }) }
  }
  const sourceDiscussion = job.sessionKind === 'implement' && verb === 'implement'
    ? saveTaskDiscussion(ws, job.transcript)
    : undefined
  let newRequest: string | undefined
  const existedBeforeCreate = flow.verb !== 'create' || !!id
  if (flow.verb === 'create' && !id && !flow.resume_execution) {
    // Cloud sends the title and the request with the job; the task is read only when it did not.
    let said = { title: flow.title?.trim() ?? '', request: flow.text ?? '' }
    if (!said.title) {
      const task = await attemptSync(io, 'review', () => deps.api.readTask(ws.task))
      if (!task.ok) return fail(refusedSync(job, task))
      said = { title: task.value.title?.trim() ?? '', request: task.value.request ?? '' }
    }
    const title = said.title || 'Untitled'
    const body = path.join(ws.board, '.sync', `${ws.task}.request.md`)
    fs.mkdirSync(path.dirname(body), { recursive: true })
    // The card takes the task's number (#2063), and no other.
    if (!ws.number) return fail('This task has no number yet.')
    const created = await attemptSync(io, 'create', async () => {
      if (stopping(io)) return syncStopped
      const existing = akbCardOf(ws)
      if (existing) return { ok: true as const, value: existing }
      fs.writeFileSync(body, `${said.request.trim() || title}\n${pictures(job, ws, ws.number!)}`)
      try {
        const ran = await akb(['raw', 'create', '--title', title, '--studio', studioName(flow.studio), '--body-file', body,
          '--id', String(ws.number), ...cardFlags(ws, flow.metadata)])
        const saved = akbCardOf(ws)
        if (saved) return { ok: true as const, value: saved }
        return commandFailure(ran)
      } finally { fs.rmSync(body, { force: true }) }
    })
    if (stopping(io)) return fail('')
    if (!created.ok) return fail(created.error)
    id = created.value
    newRequest = said.request.trim() ? said.request : undefined
  }
  if (flow.verb === 'create' && id && !flow.resume_execution && !stopping(io)) {
    const card = id
    const claim = { id: job.id, machineId: deps.machineId }
    const sent = await prepareBoard(io, async () => {
      const pushed = await push(ws, claim, () => stopping(io))
      return pushed.ok ? { ok: true, value: undefined } : pushed
    })
    if (!sent.ok) return fail(refusedSync(job, sent))
    if (stopping(io)) return fail('')
    const ended = await onCard(card)
    // A saved claim may predate the migration that retired card-only creation.
    return ended.ok && verb === 'refine' ? { ...ended, report: { ...ended.report, refined: true } } : ended
  }
  if (stopping(io)) return fail('')
  if (!id) return flow.resume_execution ? unverifiedResume() : fail('This task has no card on this computer.')
  return onCard(id)

  function unverifiedResume(diagnostic = cloudLanguage(job) === 'zh' ? '找不到原执行记录。' : 'The original execution record could not be found.'): FlowEnd {
    io.show(`[recovery] ${diagnostic}\n`)
    return { ok: false, reason: 'task_recovery_unverified',
      failure: makeFailure('runner', diagnostic, { code: 'task_recovery_unverified', detail: diagnostic }) }
  }

  async function reconcileDelivery(card: number, recover?: string): Promise<ReconcileResult> {
    let deliveryId: string | undefined
    const checked = await attemptSync(io, 'reconcile', async () => {
      const ran = await akb(['task', '__build', 'reconcile', String(card), ...(recover ? ['--recover', recover] : [])])
      if (stopping(io)) return syncStopped
      const parsed = answerOf<ReconcileResult & { error?: { message?: string } }>(ran)
      deliveryId = parsed && 'deliveryId' in parsed ? parsed.deliveryId : undefined
      if (ran.code === 0 && parsed?.kind && ['running', 'completed', 'resumable', 'none'].includes(parsed.kind)) {
        return { ok: true, value: parsed }
      }
      return { ok: false, error: (parsed?.kind === 'unverified' ? parsed.diagnostic : parsed?.error?.message) ?? refusal(ran),
        ...(parsed?.kind === 'unverified' && parsed.retryable === false ? { code: 'task_recovery_unverified' } : {}) }
    })
    return checked.ok ? checked.value : stopping(io) ? { kind: 'none' } : { kind: 'unverified', deliveryId, diagnostic: checked.error }
  }

  async function land(card: number): Promise<FlowEnd> {
    io.onStop(async () => {
      if (!await stopFlowRuns(ws, job, deps)) throw new Error('The Land session did not stop.')
    })
    const localArchive = () => isArchived(ws, card) && !asks(cardFile(ws))
      && isSuccessfulArchive(cardFile(ws))
    const cloudArchive = async (phase: 'preparation' | 'writeback', saved?: JobReport): Promise<api.Call<boolean>> => {
      if (localArchive()) return { ok: true, value: true }
      const operation = () => pullTaskChanges(ws, () => stopping(io))
      const refresh = io.boardSync ? await io.boardSync(operation, phase, saved) : await operation()
      return refresh.ok ? { ok: true, value: localArchive() } : refresh
    }
    const reason = await refreshReview('implement')
    const archived = currentTask?.status === 'done' ? await cloudArchive('preparation') : undefined
    if (archived && !archived.ok) return fail(refusedSync(job, archived))
    const confirmed = archived?.value
    if (stopping(io) || reason && !confirmed) return fail(reason ?? '')

    let resume = io.flowRun
    if (!job.sessionKind && !resume && flow.sync_recovery_of) {
      if (!await stopFlowRuns(ws, { ...job, id: flow.sync_recovery_of }, deps)) {
        return fail('The previous Land session has not stopped.')
      }
      const previous = await flowRunEvidence(ws, job, deps, flow.sync_recovery_of)
      if (!previous.stopped) return fail('The previous Land session has not stopped.')
      resume = previous.run
    }

    const readRuns = async () => answerOf<{ runs?: Run[] }>(
      await akb(['run', 'list', '--card', String(card), '--all']),
    )?.runs ?? []
    const landSpent = (runs: Run[]) => {
      const owned = runs.filter(r => onTask(r, card) && jobOwns(r, job.id, deps.machineId))
      const prior = io.flowRun?.card === card && (!io.flowRun.from || io.flowRun.from === job.id)
        ? io.flowRun.priorSpend ?? [] : []
      return [...new Map([...prior, ...owned].map(run => [run.sessionId, run])).values()]
    }
    let deliveryId: string | undefined
    const wroteArchive = async (runs: Run[]): Promise<FlowEnd> => {
      const release = await lockDeliveryProject(ws.cwd, () => stopping(io))
      if (!release) return fail('')
      let saved: Awaited<ReturnType<typeof reconcileDelivery>>
      try { saved = await reconcileDelivery(card) } finally { release() }
      if (saved.kind === 'unverified') return fail(saved.diagnostic)
      if (deliveryId && (saved.kind !== 'completed' || saved.deliveryId !== deliveryId)) {
        return fail('The confirmed archive could not be matched to this build.')
      }
      const landing = saved.kind === 'completed' && saved.deliveryId === deliveryId && saved.commit && saved.branch
        ? { commit: saved.commit, branch: saved.branch } : undefined
      const owned = landSpent(runs)
      const last = runs.filter(r => onTask(r, card) && jobOwns(r, job.id, deps.machineId) && !r.parentId).at(-1)
      return { ok: true, report: { ...spentBy(owned, job), card, deliveryId, landing,
        reply: last?.result, session: sessionOfRun(last) } }
    }
    let implementation: VerifiedImplementation | undefined
    let alreadyArchived = false
    let confirmArchive = false
    const release = await lockDeliveryProject(ws.cwd, () => stopping(io))
    if (!release) return fail('')
    try {
      const observed = await reconcileDelivery(card)
      deliveryId = 'deliveryId' in observed ? observed.deliveryId : undefined
      if (stopping(io)) return fail('')
      if (flow.delivery_id && flow.delivery_id !== deliveryId) return fail('The saved implementation does not match this Land job.')
      if (observed.kind === 'unverified') return fail(observed.diagnostic)
      const hasArchive = localArchive()
      alreadyArchived = hasArchive && (deliveryId
        ? observed.kind === 'completed' || observed.kind === 'resumable'
        : !flow.delivery_id && observed.kind === 'none')
      const recoverArchive = !!job.sessionKind && observed.kind === 'completed' && !hasArchive
      const unverified = 'The saved implementation workspace or its run could not be verified.'
      if (!alreadyArchived) {
        if (observed.kind !== 'resumable' && observed.kind !== 'completed') return fail(unverified)
        if (observed.kind === 'resumable' && !observed.implementationSessionId) {
          return fail('Land requires a completed Implement session.')
        }
        const saved = await verifiedImplementation(ws, job, deps, observed)
        if (typeof saved === 'string') return fail(saved)
        if (!recoverArchive && !savedWorkspace(observed, saved.run.cwd)) return fail(unverified)
        if (job.resume && job.resume !== saved.session) {
          return fail('The Land session does not match the original Implement session.')
        }
        implementation = saved
      }
      if (recoverArchive) {
        const saved = await slotRun(card)
        if ('ok' in saved) return saved
        if (observed.commit || observed.branch
          ? !observed.commit || !observed.branch || !containsCommit(ws.cwd, observed.commit, `refs/heads/${observed.branch}`)
          : currentTask?.status !== 'done') {
          return fail(unverified)
        }
      }
      if (recoverArchive || alreadyArchived && observed.kind === 'resumable') {
        if (!recoverArchive && !savedWorkspace(observed)) return fail('The saved implementation workspace could not be verified.')
        confirmArchive = true
      }
      if (alreadyArchived && observed.kind === 'completed') confirmArchive = true
    } finally { release() }
    if (confirmArchive) {
      const operation = async (): Promise<api.Call<void>> => {
        const saved = await akb(['task', 'archive', String(card)], true, { [DELIVERY_ID_ENV]: deliveryId })
        if (saved.code !== 0) return commandFailure(saved)
        return localArchive() ? { ok: true, value: undefined } : pullTaskChanges(ws, () => stopping(io))
      }
      const synced = io.boardSync ? await io.boardSync(operation, 'writeback', { card, deliveryId }) : await operation()
      if (!synced.ok || !localArchive()) return fail(synced.ok ? 'The saved archive is unavailable.' : refusedSync(job, synced))
      alreadyArchived = true
    }
    if (alreadyArchived) return wroteArchive(await readRuns())

    if (job.sessionKind && !resume) {
      const saved = await slotRun(card)
      if ('ok' in saved) return saved
      resume = saved.run
    }
    if (!implementation) return fail('The saved implementation workspace or its run could not be verified.')
    const targetSession = implementation.session
    if (resume) {
      if (resume.agentSession && resume.agentSession !== targetSession) {
        return fail('The Land session does not match the original Implement session.')
      }
      if (resume.freshSession) {
        resume = undefined
      }
    }
    while (!stopping(io)) {
      const carry = ['--session', targetSession]
      const args = resume
        ? ['run', 'resume', resume.id, '--require-session']
        : ['task', 'implement', String(card), ...carry]
      const env = { ...(resume ? {} : sessionSpend(carry, implementation.run.sessionCostUsd)), [DELIVERY_ID_ENV]: deliveryId }
      const ran = await launch([...args, '--follow', '--events'], true, env, 'implement')
      if (stopping(io)) return fail('')
      if (ran.reviewRefused) return fail(ran.reviewRefused)
      const runs = await readRuns()
      const owned = landSpent(runs)
      const recent = runs.filter(r => onTask(r, card) && jobOwns(r, job.id, deps.machineId) && !r.parentId).at(-1)
      const report = { ...spentBy(owned, job), card, deliveryId, session: sessionOfRun(recent), reply: recent?.result }
      const archived = await cloudArchive('writeback', report)
      if (!archived.ok) return { ok: false, reason: refusedSync(job, archived), report }
      if (archived.value) return wroteArchive(runs)
      if (ran.code !== 0 && await missingSession(ran, recent)) {
        const reason = requiresOriginalSession(recent?.harness) && recent?.failure?.summary || 'The original Implement session is unavailable.'
        return { ok: false, reason, failure: recent?.failure ?? makeFailure('runtime', reason, { code: 'session_not_found' }), report }
      }
      if (asks(cardFile(ws))) {
        const review = reviewOf(cardFile(ws))
        return { ok: true, report: { ...report, review: review && review !== true ? review : {} } }
      }
      if (ran.code !== 0) return { ok: false, reason: refusal(ran), failure: recent?.failure, report }
      const diagnostic = `The Land session ended before task #${card} was archived. Verify saved results and run akb task archive ${card}.`
      const failure = makeFailure('validation', diagnostic, { code: 'land_archive_missing' })
      const saved = await flowRunEvidence(ws, job, deps, job.id, io.flowRun)
      if (!io.recover || !saved.stopped || !saved.run?.finished) return { ok: false, reason: diagnostic, failure, report }
      const retry = await io.recover(failure, async () => ({ ok: true, value: undefined }))
      if (!retry.ok) return { ok: false, reason: retry.error, failure, exhausted: retry.code === 'retry_exhausted', report }
      resume = saved.run
      io.flowRun = saved.run
      io.diagnostic = diagnostic
    }
    return fail('')
  }

  function savedWorkspace(observed: Awaited<ReturnType<typeof reconcileDelivery>>, cwd?: string): observed is Extract<
    Awaited<ReturnType<typeof reconcileDelivery>>, { kind: 'resumable' }
  > {
    return observed.kind === 'resumable' && observed.status === 'active' && !!verifiedDeliveryWorkspace(ws.cwd, observed, cwd)
  }

  async function missingSession(ran: Ran, recent: Run | undefined): Promise<{ run?: string } | undefined> {
    if (stopping(io)) return
    if (recent && isSessionMissingFailure(recent.failure) && runStopped(recent) && !recent.pendingWrites &&
        (!recent.cleanup || stoppedCleanupConfirmed(recent.cleanup))) {
      return { run: recent.sessionId }
    }
    if (answerOf<{ error?: { reason?: string } }>(ran)?.error?.reason === 'runSessionMissing') return {}
  }

  async function slotRun(card: number): Promise<{ run?: FlowIo['flowRun'] } | FlowEnd> {
    const runs = await boardRuns(deps.akb, ws, ['--card', String(card)])
    if (!runs || runs.some(run => onTask(run, card) && !runStopped(run) && !jobOwns(run, job.id, deps.machineId))) {
      return unverifiedResume(resumeBlocked({ stopped: false }, cloudLanguage(job) === 'zh'))
    }
    if (!flow.session_from || flow.replan) return {}
    if (process.platform !== 'win32') {
      const eachStopped = [job.sessionKind, undefined].every(sessionKind => processesStopped({
        name: 'AI4KANBAN_EXECUTION',
        value: JSON.stringify({ job: flow.session_from, machine: deps.machineId, sessionKind, card }),
      }))
      if (!eachStopped) return unverifiedResume(resumeBlocked({ stopped: false }, cloudLanguage(job) === 'zh'))
    }
    const saved = await flowRunEvidence(ws, job, deps, flow.session_from)
    if (!saved.stopped || saved.mismatched || saved.diagnostic) return unverifiedResume(saved.diagnostic)
    if (!saved.run) {
      const checkpoint = readCheckpoint(flow.session_from)
      if (checkpoint?.pending.length || checkpoint?.cleanup?.status === 'unconfirmed' || checkpoint?.boardContinuation) {
        return unverifiedResume(resumeBlocked({ stopped: true, unconfirmedCleanup: true }, cloudLanguage(job) === 'zh'))
      }
      if (process.platform === 'win32' && flow.phase !== 'land' && job.resume && !job.fork) return unverifiedResume()
    }
    if (saved.run && (job.fork || flow.session_reset)) return {}
    return { run: saved.run }
  }

  async function runSlot(card: number): Promise<FlowEnd> {
    let observed = job.sessionKind === 'implement' ? await reconcileDelivery(card) : undefined
    let recovered: VerifiedImplementation | undefined
    if (observed) {
      if (observed.kind === 'unverified') return unverifiedResume(observed.diagnostic)
      if (observed.kind === 'running') return unverifiedResume('The previous implementation is still running.')
      const expected = flow.delivery_id
      if (expected && (!('deliveryId' in observed) || observed.deliveryId !== expected)) {
        if (!flow.resume || flow.replan) return unverifiedResume('The saved implementation workspace could not be verified.')
        const denied = await refreshReview('implement')
        if (denied) return fail(denied)
        observed = await reconcileDelivery(card, expected)
        if (observed.kind === 'unverified') return unverifiedResume(observed.diagnostic)
        if (observed.kind === 'running') return unverifiedResume('The previous implementation is still running.')
        if (observed.kind === 'none' || observed.deliveryId !== expected) {
          return unverifiedResume('The saved build could not be verified.')
        }
        if (observed.recoveredFrom) {
          const saved = await verifiedImplementation(ws, job, deps, observed, true)
          if (typeof saved === 'string') return unverifiedResume(saved)
          if (observed.kind === 'resumable' && !savedWorkspace(observed, saved.run.cwd)) {
            return unverifiedResume('The saved implementation workspace could not be verified.')
          }
          recovered = saved
        }
      }
      if (observed.kind === 'resumable' && !savedWorkspace(observed)) {
        return unverifiedResume('The saved implementation workspace could not be verified.')
      }
      if (observed.kind === 'completed') return recoveredImplementation(card, observed)
      if (observed.kind === 'resumable' && observed.implementationSessionId && verb === 'implement' && flow.session_from &&
          !flow.replan && !flow.session_reset && !job.fork && !asks(cardFile(ws))) {
        const implementation = await verifiedImplementation(ws, job, deps, observed)
        if (typeof implementation !== 'string' && implementation.run.sessionId === observed.sessionId &&
            savedWorkspace(observed, implementation.run.cwd)) {
          return recoveredImplementation(card, observed, {}, implementation)
        }
      }
    }
    const saved = io.flowRun ? { run: io.flowRun } : await slotRun(card)
    if ('ok' in saved) return saved
    const original = recovered ? undefined : saved.run
    if (!recovered && observed?.kind === 'resumable' && !observed.implementationSessionId &&
        (original?.finished || original && observed.sessionId !== original.id || !original && observed.sessionId)) {
      const savedImplement = await verifiedImplementation(ws, job, deps, observed, true)
      if (typeof savedImplement === 'string' || !savedWorkspace(observed, savedImplement.run.cwd)) {
        if (!original && observed.sessionId && (await boardRuns(deps.akb, ws, ['--card', String(card)]))
            ?.some(run => run.sessionId === observed.sessionId && onTask(run, card) && canReplaySetupRun(run))) {
          return workOn(card, observed, undefined, undefined)
        }
        return unverifiedResume(typeof savedImplement === 'string' ? savedImplement : undefined)
      }
      if (job.resume && job.resume !== savedImplement.session) return unverifiedResume('The saved Implement session does not match this job.')
      return workOn(card, observed, undefined, savedImplement)
    }
    return workOn(card, observed, original, recovered)
  }

  async function onCard(card: number): Promise<FlowEnd> {
    try {
      if (job.sessionKind) return await runSlot(card)
      if (flow.resume_execution && !io.flowRun) {
        const saved = await flowRunEvidence(ws, job, deps, flow.resume_execution)
        if (stopping(io)) return fail('')
        if (!saved.stopped || saved.mismatched || saved.diagnostic) return unverifiedResume(saved.diagnostic)
        if (saved.run) return await workOn(card, undefined, saved.run)
      }
      const verification = flow.verify_delivery
      if (verification) {
        const denied = await refreshReview('implement')
        if (denied) return fail(denied)
        if (stopping(io)) return fail('')
        if (verification.confirmed && verification.id) {
          return { ok: true, report: { card, deliveryId: verification.id, deliveryCompleted: true,
            ...(verification.landing ? { landing: verification.landing } : {}) } }
        }
      }
      const reconciled = (!io.flowRun || verification) && existedBeforeCreate ? await reconcileDelivery(card) : undefined
      if (io.lost()) return fail('')
      if (verification) {
        if (flow.phase === 'implement' && reconciled?.kind === 'completed' &&
            (!verification.id || verification.id === reconciled.deliveryId)) {
          return recoveredImplementation(card, reconciled)
        }
        const saved = await flowRunEvidence(ws, job, deps, flow.sync_recovery_of, io.flowRun)
        const receipt = reconciled && 'deliveryId' in reconciled ? reconciled.deliveryId : undefined
        const expected = verification.id ?? saved.run?.deliveryId
        if (!saved.stopped || !expected || receipt !== expected || reconciled?.kind !== 'completed' &&
            (reconciled?.kind !== 'resumable' || !saved.run || saved.run.id !== reconciled.sessionId || !reconciled.hasSession)) {
          const reason = reconciled?.kind === 'unverified' ? reconciled.diagnostic : 'No delivery receipt or safe session matches the original run.'
          return { ok: false, reason, failure: makeFailure('sync', reason, { code: 'task_delivery_unverified' }) }
        }
        if (reconciled.kind === 'resumable') {
          io.flowRun = saved.run
          io.repairDelivery = true
          io.diagnostic = verifyDelivery.trim()
          return workOn(card, reconciled)
        }
      }
      if (reconciled?.kind === 'unverified') {
        io.show(`[recovery] could not verify the saved build: ${reconciled.diagnostic}\n`)
        const runs = answerOf<{ runs?: Run[] }>(await akb(['run', 'list', '--card', String(card), '--all']))?.runs ?? []
        return {
          ok: false,
          reason: reconciled.diagnostic,
          failure: makeFailure('sync', reconciled.diagnostic, { code: 'task_recovery_unverified' }),
          report: spentBy(runsSpent(runs, since, job, io, deps.machineId, card), job),
        }
      }
      if (flow.delivery_id && reconciled && 'deliveryId' in reconciled && reconciled.deliveryId !== flow.delivery_id) {
        return unverifiedResume('The saved build does not match this task execution.')
      }
      if (reconciled?.kind === 'completed') {
        const denied = await refreshReview('implement')
        if (denied) return fail(denied)
        if (io.lost()) return fail('')
        const runs = answerOf<{ runs?: Run[] }>(await akb(['run', 'list', '--card', String(card), '--all']))?.runs ?? []
        const spent = spentBy(runsSpent(runs, since, job, io, deps.machineId, card), job)
        if (flow.phase === 'implement') {
          return recoveredImplementation(card, reconciled, spent)
        }
        return {
          ok: true,
          report: {
            ...spent,
            card,
            deliveryCompleted: true,
            deliveryId: reconciled.deliveryId,
            ...(reconciled.commit ? { landing: { commit: reconciled.commit, branch: reconciled.branch ?? '' } } : {}),
          },
        }
      }
      if (flow.phase === 'implement' && verb === 'implement' && (!reconciled || reconciled.kind === 'none')
          && isArchived(ws, card) && !asks(cardFile(ws)) && isSuccessfulArchive(cardFile(ws))) {
        const denied = await refreshReview('implement')
        if (denied) return fail(denied)
        if (io.lost()) return fail('')
        const runs = answerOf<{ runs?: Run[] }>(await akb(['run', 'list', '--card', String(card), '--all']))?.runs ?? []
        const spent = spentBy(runsSpent(runs, since, job, io, deps.machineId, card), job)
        return { ok: true, report: { ...spent, card, landReady: {} } }
      }
      const runs = await boardRuns(deps.akb, ws, ['--card', String(card)])
      if (!runs) return unverifiedResume(resumeBlocked({ stopped: false }, cloudLanguage(job) === 'zh'))
      if (runs.some(run => !jobOwns(run, job.id, deps.machineId) && !runStopped(run))) return fail(`#${card} is already being worked on`)
      if (reconciled?.kind === 'running') {
        const run = runs.find(r => r.sessionId === reconciled.sessionId && onTask(r, card) && r.deliveryId === reconciled.deliveryId)
        if (!run || run.cloudExecution && !jobOwns(run, job.id, deps.machineId)) return unverifiedResume()
        const denied = await refreshReview()
        if (denied) return fail(denied)
        if (io.lost()) return fail('')
      } else if (!await confirmFlowStopped(ws, job, deps)) {
        return unverifiedResume(resumeBlocked({ stopped: false }, cloudLanguage(job) === 'zh'))
      }
      if (io.lost()) return fail('')
      if (flow.resume && !flow.replan && !flow.resume_execution && !io.flowRun && (!reconciled || reconciled.kind === 'none')) {
        const zh = cloudLanguage(job) === 'zh'
        const latest = runs
          .filter(r => !r.parentId && onTask(r, card) && (!r.cloudExecution || r.cloudExecution.machine === deps.machineId))
          .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
        if (latest && latest.status !== 'done') {
          const session = sessionOfRun(latest, true)
          if (session && !await taskSessionMatches(ws, deps, session)) {
            return unverifiedResume(zh ? '原会话归属无法核实。' : 'Could not verify that the session belongs to this task.')
          }
          const diagnostic = failedRunResumeDiagnostic(latest, true, zh, true)
          if (diagnostic && (session || requiresOriginalSession(latest.harness) || runHasUnconfirmedCleanup(latest))) {
            return unverifiedResume(diagnostic)
          }
          if (requiresOriginalSession(latest.harness) && isSessionMissingFailure(latest.failure)) {
            if (!session) return unverifiedResume(latest.failure?.summary)
            return await workOn(card, reconciled, { id: latest.sessionId, finished: false, card, deliveryId: latest.deliveryId })
          }
          if (!diagnostic && session && verb === 'refine' && !flow.text?.trim() && !(!hasReview && reviewOf(cardFile(ws)))) {
            return await workOn(card, reconciled, { id: latest.sessionId, finished: false, card, deliveryId: latest.deliveryId })
          }
        }
      }
      return await workOn(card, reconciled)
    } finally {
      if (previewDirectory) fs.rmSync(previewDirectory, { recursive: true, force: true })
    }
  }

  async function recoveredImplementation(card: number, delivery: SavedImplementationDelivery, spent: JobReport = {},
    verified?: VerifiedImplementation): Promise<FlowEnd> {
    const denied = await refreshReview('implement')
    if (denied || stopping(io)) return fail(denied ?? '')
    const implementation = verified ?? await verifiedImplementation(ws, job, deps, delivery)
    if (typeof implementation === 'string') return unverifiedResume(implementation)
    return { ok: true, report: { ...spent, card, deliveryId: delivery.deliveryId, landReady: { deliveryId: delivery.deliveryId },
      session: implementation.session, sessionCostUsd: implementation.run.sessionCostUsd } }
  }

  async function workOn(id: number, reconciled?: ReconcileResult, original?: FlowIo['flowRun'], recovered?: VerifiedImplementation): Promise<FlowEnd> {
    io.onStop(async () => {
      if (!await stopFlowRuns(ws, job, deps)) throw new Error('The task processes could not be confirmed stopped.')
    })

    const text = flow.verb === 'create' || !flow.text?.trim() ? '' : flow.text
    // A resume follows where the card actually is, not the step the last job was on.
    const archived = !job.sessionKind && !original && !io.flowRun && flow.resume && isArchived(ws, id)
    if (archived && (verb !== 'implement' || parseFrontmatter(fs.readFileSync(cardFile(ws), 'utf8')).meta?.rejected)) {
      return { ok: true, report: { card: id, ...(verb === 'implement' ? { deliveryCompleted: false } : {}) } }
    }
    if (!job.sessionKind && !original && !io.flowRun && flow.resume && verb === 'refine' && !hasReview && (!reconciled || reconciled.kind === 'none')) {
      const review = reviewOf(cardFile(ws))
      if (review) return { ok: true, report: { card: id, ...(review === true ? {} : { review }) } }
    }
    // A build held on a question carries on with the answer: resolved first, else handed to the
    // build as its note. A resumed one (#2128) resolved it already, and puts an ended delivery
    // back to work first.
    let note = verb === 'resolve' || verb === 'revise' ? text : ''
    const isRejected = () => isArchived(ws, id) && parseFrontmatter(fs.readFileSync(cardFile(ws), 'utf8')).meta?.rejected === true
    let ran: Awaited<ReturnType<typeof launch>> | undefined
    let continuation: string[] | undefined
    let expectedDelivery = flow.delivery_id ?? (reconciled?.kind === 'resumable' ? reconciled.deliveryId : undefined)
    const deliveryEnv = () => ({ [DELIVERY_ID_ENV]: expectedDelivery })
    let effectiveVerb = verb
    if (io.flowRun && verb === 'refine' && flow.review_stages?.length && flow.review_revision !== undefined) {
      const recorded = await attemptSync(io, 'review', () => deps.api.readTask(ws.task))
      if (!recorded.ok) return fail(refusedSync(job, recorded))
      const review = recorded.value.review
      const beforePlan = job.taskReview?.plan
      const currentPlan = review?.plan
      const submitted = flow.review_stages.every(stage => {
        const current = review?.stages.find(state => state.id === stage)
        const before = Array.isArray(beforePlan) ? beforePlan.find(node => node.id === stage) : undefined
        return current && current.revision > flow.review_revision! &&
          (isWaitingReview(current.status) || current.status === 'approved' || current.status === 'done')
          && (!before || isDeepStrictEqual(before, (Array.isArray(currentPlan) ? currentPlan.find(node => node.id === stage) : undefined)))
      })
      if (submitted) {
        return { ok: true, report: { card: id, session: io.flowRun.agentSession, ...spentBy(io.flowRun.priorSpend ?? [], job) } }
      }
    }
    const mismatchedReceipt = cloudLanguage(job) === 'en'
      ? 'The receipt belongs to a different delivery.' : '续跑返回了其他交付的结果，原交付保持未完成。'
    const resumeExistingDelivery = async () => {
      const restored = await launch(['task', '__build', 'resume', String(id), '--follow', '--events'], true, deliveryEnv(), 'implement')
      if (restored.reviewRefused) return fail(restored.reviewRefused)
      const resumed = answerOf<{ landed?: boolean; deliveryId?: string; sessionId?: string; delivery?: Delivery; error?: { message?: string; reason?: string; sessionId?: string; args?: { id?: string } } }>(restored)
      if (io.lost()) return fail('')
      if (restored.code === 0 && resumed?.deliveryId && reconciled?.kind === 'resumable' && resumed.deliveryId !== reconciled.deliveryId) {
        return fail(mismatchedReceipt)
      }
      if (restored.code === 0 && resumed?.landed && resumed.deliveryId) {
        if (flow.phase === 'implement') return recoveredImplementation(id, { deliveryId: resumed.deliveryId })
        return { ok: true as const, report: { card: id, deliveryCompleted: true, deliveryId: resumed.deliveryId, ...landingOf(resumed.delivery) } }
      }
      if (resumed?.sessionId || resumed?.error?.sessionId) {
        expectedDelivery = reconciled?.kind === 'resumable' ? reconciled.deliveryId : resumed.deliveryId
        ran = restored
        return undefined
      }
      const reason = restored.code === 0 ? undefined : resumed?.error?.reason
      if (restored.code !== 0 && !reason) return fail(refusal(restored))
      // No delivery left to carry on: build afresh, and the builder picks up what is on disk.
      if (reason && reason !== 'deliveryActive' && !FRESH_BUILD.has(reason)) {
        return fail(RESUME_REFUSED[reason] ?? resumed?.error?.message ?? refusal(restored))
      }
      if (archived && reconciled?.kind === 'none' && reason && FRESH_BUILD.has(reason)) {
        return { ok: true as const, report: { card: id, deliveryCompleted: false } }
      }
      const deliveryId = reason && reason !== 'deliveryActive' ? undefined : resumed?.deliveryId ?? resumed?.error?.args?.id
      expectedDelivery = deliveryId ?? (reconciled?.kind === 'resumable' ? reconciled.deliveryId : undefined)
      if (deliveryId) {
        const previous = answerOf<{ runs?: Run[] }>(await akb(['run', 'list', '--card', String(id), '--all']))?.runs
          ?.filter((r) => ['implement', 'conflict', 'hook'].includes(r.action ?? '') && r.deliveryId === deliveryId)
          .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
        // With no run to rejoin, a fresh build run works inside the same delivery.
        if (previous) {
          const allowFreshMissing = !requiresOriginalSession(job.runtime) && !!flow.resume_execution && isSessionMissingFailure(previous.failure)
            && !previous.pendingWrites && (!previous.cleanup || stoppedCleanupConfirmed(previous.cleanup))
          continuation = ['run', 'resume', previous.sessionId, allowFreshMissing ? '--fresh' : '--require-session']
        }
      }
      return undefined
    }
    if (original) {
      expectedDelivery ??= original.deliveryId
      if (!job.sessionKind && expectedDelivery) effectiveVerb = 'implement'
      continuation = recoveryArgs(original)
      if (job.sessionKind && original.freshSession) io.resetSession = true
    } else if (!job.sessionKind && io.flowRun) {
      expectedDelivery ??= io.flowRun.deliveryId
      if (expectedDelivery) effectiveVerb = 'implement'
      continuation = io.repairDelivery ? ['run', 'resume', io.flowRun.id, '--require-session'] : recoveryArgs(io.flowRun)
    } else if (!job.sessionKind && reconciled?.kind === 'running') {
      expectedDelivery = reconciled.deliveryId
      if (!job.sessionKind && expectedDelivery) effectiveVerb = 'implement'
      continuation = ['run', 'log', reconciled.sessionId]
    } else if (!job.sessionKind && reconciled?.kind === 'resumable') {
      const denied = hasReview ? await refreshReview('revise') : undefined
      if (denied) return fail(denied)
      if (verb === 'implement') {
        const done = await resumeExistingDelivery()
        if (done) return done
      } else if (!(verb === 'resolve' && flow.land_from)) {
        const released = await akb(['task', '__build', 'release', String(id)], false, deliveryEnv())
        if (released.code !== 0) {
          io.show(`[recovery] could not release the build lock: ${refusal(released)}\n`)
          return {
            ok: false,
            reason: 'task_recovery_unverified',
            failure: makeFailure('validation', 'task_recovery_unverified', { code: 'task_recovery_unverified' }),
          }
        }
      }
    } else if (!job.sessionKind && verb === 'implement' && flow.resume) {
      const done = await resumeExistingDelivery()
      if (done) return done
    } else if (!job.sessionKind && verb === 'implement' && text) {
      const resolved = await launch(['task', 'resolve', String(id), '--follow', '--events', '--', text], true)
      if (resolved.reviewRefused) return fail(resolved.reviewRefused)
      if (io.lost()) return fail('')
      if (isRejected()) ran = resolved
      else if (resolved.code !== 0) note = text
      else if (asks(cardFile(ws))) {
        const review = reviewOf(cardFile(ws))
        return { ok: true, report: { card: id, deliveryCompleted: false, ...(review && review !== true ? { review } : {}) } }
      }
    }
    if (effectiveVerb === 'revise' && !text) return fail('Say what to change.')
    const imageFiles = writeJobImages(job)
    const fresh = (fromTranscript = false) => {
      const carry = recovered && !fromTranscript ? ['--session', recovered.session] : carryArgs(effectiveVerb, fromTranscript)
      const env = {
        ...deliveryEnv(),
        ...sessionSpend(carry, recovered?.run.sessionCostUsd),
        ...(recovered && !fromTranscript && runHasUnconfirmedCleanup(recovered.run) && !io.diagnostic
          ? { AI4KANBAN_SYNC_DIAGNOSTIC: unconfirmedRecoveryPrompt } : {}),
        [TASK_IMAGES_ENV]: imageFiles.length ? JSON.stringify(imageFiles) : undefined,
        [TASK_REQUEST_ENV]: newRequest ?? (effectiveVerb === 'refine' ? text || undefined : undefined),
      }
      return launch(['task', effectiveVerb, String(id), '--follow', '--events', ...carry, ...(note ? ['--', note] : [])], true, env, effectiveVerb)
    }
    ran ??= await (continuation ? launch([...continuation, '--follow', '--events'], true, deliveryEnv(), effectiveVerb) : fresh())
    if (ran.reviewRefused) return fail(ran.reviewRefused)
    if (io.lost()) return fail('')
    type Ended = {
      ok?: boolean
      result?: string
      sessionId?: string
      lastSessionId?: string
      agentSession?: string
      delivery?: Delivery
      error?: { message?: string; reason?: string; result?: string; sessionId?: string; lastSessionId?: string; agentSession?: string; delivery?: Delivery }
    }
    const readRuns = async () => (await boardRuns(deps.akb, ws, ['--card', String(id)]) ?? []).filter(r => onTask(r, id))
    const lastRun = (answer: Ended | null) => answer?.lastSessionId ?? answer?.error?.lastSessionId ?? answer?.sessionId ?? answer?.error?.sessionId
    const logged = continuation?.[1] === 'log' ? continuation[2] : undefined
    let answer = answerOf<Ended>(ran)
    let runs = await readRuns()
    if (!requiresOriginalSession(job.runtime) && flow.resume && !io.repairDelivery && ran.code !== 0 && continuation?.[1] === 'resume' && continuation.includes('--require-session') && !stopping(io)) {
      const missing = runs.find(run => run.sessionId === lastRun(answer) && jobOwns(run, job.id, deps.machineId) &&
        run.deliveryId === expectedDelivery && isSessionMissingFailure(run.failure)
        && !run.pendingWrites && (!run.cleanup || stoppedCleanupConfirmed(run.cleanup)))
      // Once a resume starts, its record replaces the previous attempt's.
      const confirmed = job.sessionKind ? await missingSession(ran, missing) : undefined
      const retryFrom = job.sessionKind ? confirmed && (confirmed.run ?? continuation[2])
        : missing?.sessionId ?? (answer?.error?.reason === 'runSessionMissing' ? continuation[2] : undefined)
      if (retryFrom) {
        if (job.sessionKind) io.resetSession = true
        ran = await launch(['run', 'resume', retryFrom, '--fresh', '--follow', '--events'], true, undefined, effectiveVerb)
        if (ran.reviewRefused) return fail(ran.reviewRefused)
        if (io.lost()) return fail('')
        answer = answerOf<Ended>(ran)
        runs = await readRuns()
      }
    }
    const allowSessionRestart = !requiresOriginalSession(job.runtime) && !(usesProtocolFork(job.runtime) && job.fork && !recovered)
    if (allowSessionRestart && job.sessionKind && (job.resume || recovered) && !continuation && ran.code !== 0 && await missingSession(ran,
      runs.find(run => run.sessionId === lastRun(answer) && jobOwns(run, job.id, deps.machineId)))) {
      if (recovered) return unverifiedResume('The saved implementation session is unavailable.')
      io.resetSession = true
      ran = await fresh(true)
      if (ran.reviewRefused) return fail(ran.reviewRefused)
      answer = answerOf<Ended>(ran)
      runs = await readRuns()
    }
    const missingFork = allowSessionRestart && ran.code !== 0 && !continuation && !io.resetSession && job.fork && (job.sessionKind || job.transcript) && !stopping(io)
      ? runs.find(run => run.sessionId === lastRun(answer) && jobOwns(run, job.id, deps.machineId) && isSessionMissingFailure(run.failure))
      : undefined
    if (missingFork?.failure && await missingSession(ran, missingFork)) {
      if (job.sessionKind) io.resetSession = true
      if (io.recover) {
        const result = await io.recover(missingFork.failure, async () => ({ ok: true, value: await fresh(true) }))
        if (!result.ok) return fail(result.error)
        ran = result.value
      } else ran = await fresh(true)
      if (ran.reviewRefused) return fail(ran.reviewRefused)
      if (io.lost()) return fail('')
      answer = answerOf<Ended>(ran)
      runs = await readRuns()
    }
    const delivery = job.sessionKind === 'refine' ? undefined : answer?.delivery ?? answer?.error?.delivery
    const last = lastRun(answer)
    const followed = logged ? runs.find(r => r.sessionId === logged) : undefined
    const fromThisJob = runs.filter(r => !r.parentId && jobOwns(r, job.id, deps.machineId))
    const recent = last ? runs.find(r => !r.parentId && r.sessionId === last &&
      (fromThisJob.includes(r) || r === followed || !!followed?.cloudExecution &&
        jobOwns(r, followed.cloudExecution.job, followed.cloudExecution.machine))) : fromThisJob.at(-1)
    if (last && !recent) return unverifiedResume('The final run does not belong to this task execution.')
    if (delivery && !recent) return unverifiedResume('The delivery has no verified run in this task execution.')
    const rejected = isRejected()
    const deliveryId = job.sessionKind === 'refine' ? undefined : expectedDelivery ?? recent?.deliveryId ?? delivery?.id
    if (!rejected && deliveryId && delivery?.id && delivery.id !== deliveryId) {
      return { ok: false, reason: mismatchedReceipt, report: { deliveryId, deliveryCompleted: false } }
    }
    const executed = runsSpent(runs, since, job, io, deps.machineId, id)
    const spent = spentBy(executed, job)
    const history = mergeRetryHistory(...executed.map(run => run.retryHistory), recent?.retryHistory)
    const providerFailed = antigravityProviderFailure(recent?.failure)
    const managedBuild = job.sessionKind === 'implement' && effectiveVerb === 'implement' || flow.phase === 'implement' && effectiveVerb === 'implement'
    if (!providerFailed && !rejected && effectiveVerb !== 'implement' && job.sessionKind !== 'implement' &&
        (isFlatReviewPlan(job.taskReview?.plan) || job.taskReview?.plan === null && effectiveVerb === 'refine')) {
      const saved = await attemptSync(io, 'review', () => deps.api.readTask(ws.task))
      if (!saved.ok) return fail(refusedSync(job, saved))
      const review = saved.value.review
      if (review?.stages.some(stage => stage.job === job.id)) {
        const session = recent?.resumeId ?? (recent ? answer?.agentSession ?? answer?.error?.agentSession : undefined)
        return { ok: true, report: {
          ...spent, card: id, deliveryCompleted: false,
          ...(session ? { session } : {}), ...(recent?.result ? { reply: recent.result } : {}),
        } }
      }
    }
    if (!providerFailed && ran.code !== 0 && !recent?.retryPause && (ran.code === null || recent?.status === 'interrupted')) {
      const reason = recent?.failure?.summary ?? 'The task command was interrupted.'
      return { ok: false, reason, failure: makeFailure('runner', reason, { code: 'board_command_interrupted', detail: ran.last }),
        report: { ...spent, session: sessionOfRun(recent), deliveryId } }
    }
    if ((!providerFailed || delivery?.ending?.kind === 'stopped') && effectiveVerb === 'implement' && !rejected) {
      const ending = delivery?.ending
      if (ending?.kind === 'stopped') return { ok: false, reason: '', stopped: true,
        report: { ...spent, ...(deliveryId ? { deliveryId, deliveryCompleted: false } : {}) } }
      if (ending?.kind === 'discarded') return fail('The build was discarded.')
      if (ending?.kind === 'blocked') return { ok: false, reason: ending.reason,
        report: { ...spent, ...(deliveryId ? { deliveryId, deliveryCompleted: false } : {}) } }
    }
    const asked = effectiveVerb === 'implement' && !rejected && asks(cardFile(ws))
    const completed = !rejected && !asked && delivery?.status === 'finished' ? delivery.id : undefined
    const tracked = job.sessionKind === 'implement' ? { deliveryCompleted: false, ...(deliveryId ? { deliveryId } : {}) }
      : deliveryId || delivery ? { deliveryCompleted: !providerFailed && !!completed, ...(deliveryId ? { deliveryId } : {}) } : {}
    const waiting = rejected ? null : reviewOf(cardFile(ws))
    const review = waiting && waiting !== true ? waiting : undefined
    // A build held on the user's question is reported as one, like a plan's.
    if (providerFailed || !rejected && ran.code !== 0 && !completed &&
        (recent?.retryPause || !(effectiveVerb === 'refine' && waiting) && !(answer?.error && asked))) {
      const failure = recent?.failure
      const rawReason = failure?.summary ?? reasonOf(answer?.error?.message?.replace(/^run \S+ ended \w+: /, '')) ?? refusal(ran)
      const pause = readRetryPause(recent?.retryPause) ?? 'unsafe'
      const stopped = recent?.cloudExecution?.job === job.id && recent.cloudExecution.machine === deps.machineId && runs
        .filter(run => run.cloudExecution?.job === job.id).every(runStopped)
      const session = sessionOfRun(recent, true)
      const owned = !session || await taskSessionMatches(ws, deps, session)
      const zh = cloudLanguage(job) === 'zh'
      const diagnostic = !owned
        ? (zh ? '原会话归属无法核实。' : 'Could not verify that the session belongs to this task.')
        : failedRunResumeDiagnostic(recent, stopped, zh, true)
      const replayable = !diagnostic && !session && canReplaySetupRun(recent)
      const effectivePause: RetryPause = pause === 'unsafe' && !diagnostic && (!!session || replayable) ? 'manual' : pause
      const detail = [diagnostic, failure?.detail ?? (rawReason.length > 300 ? rawReason : undefined)].filter(Boolean).join('\n')
      if (diagnostic) io.show(`[recovery] ${diagnostic}\n`)
      const failureDetail: FailureDetail = {
        summary: clipSummary(rawReason) || 'The run failed.',
        ...(detail ? { detail: clipDetail(detail) } : {}),
        ...(failure?.code ? { code: failure.code } : {}),
        source: failure?.source ?? 'runtime',
        runtime: { connector: job.runtime, name: null, model: job.model ?? null },
        attempt: Math.max(1, (recent?.retry?.attempt ?? history.length) - 1),
        maxAttempts: recent?.retry?.of ?? MAX_RETRY_ATTEMPTS,
        pauseReason: effectivePause,
        safeToRetry: !diagnostic,
        sessionAction: diagnostic ? 'pause_unsafe' : replayable ? 'reset_replay' : 'resume',
        history,
      }
      return {
        ok: false,
        reason: rawReason,
        exhausted: recent?.retryPause === 'limit',
        failure,
        report: { ...spent, ...tracked, session: sessionOfRun(recent), failure: failureDetail },
      }
    }
    if (managedBuild && !rejected && !asked && !waiting) {
      const saved = completed ?? deliveryId
      if (!saved || !recent || !runStopped(recent)) return fail('The implementation result or delivery workspace was not saved.')
      const report = { ...spent, reply: recent.result, ...(history.length ? { retries: history } : {}) }
      const observed = await reconcileDelivery(id)
      if (observed.kind === 'unverified') return unverifiedResume(observed.diagnostic)
      if ((observed.kind !== 'resumable' && observed.kind !== 'completed') || observed.deliveryId !== saved ||
          observed.implementationSessionId !== recent.sessionId) {
        return unverifiedResume('The delivery has no completion record for this Implement session.')
      }
      return recoveredImplementation(id, observed, report)
    }
    if (!job.sessionKind && !rejected && !completed && !asked && !waiting && (deliveryId || delivery)) {
      const reason = 'The run ended without a delivery receipt. Verify the saved work and finish the original delivery.'
      return { ok: false, reason, failure: makeFailure('validation', reason, { code: 'delivery_incomplete', detail: reason }), report: { ...spent, ...tracked } }
    }
    const said = (recent?.result ?? (recent ? answer?.result ?? answer?.error?.result : undefined))?.trim()
    const direct = !job.sessionKind && effectiveVerb === 'implement' && !deliveryId && !delivery && !rejected && !asked && !waiting
    const state = rejected && effectiveVerb === 'implement' || asked && !deliveryId && !delivery ? { deliveryCompleted: false }
      : direct ? { deliveryCompleted: true, deliveryDirect: true } : tracked
    const landing = completed ? landingOf(delivery) : {}
    const session = recent?.resumeId ?? (recent ? answer?.agentSession ?? answer?.error?.agentSession : undefined)
    const retries = history.length ? history : undefined
    return { ok: true, report: { ...(said ? { reply: said } : {}), ...(session ? { session } : {}), ...spent, ...(retries ? { retries } : {}), card: id, ...state, ...(review ? { review } : {}), ...landing } }
  }

  async function discardBuilds(): Promise<FlowEnd> {
    const pulled = await prepareBoard(io, () => pull(ws, deps.machineId, () => stopping(io)))
    if (!pulled.ok) return fail(refusedSync(job, pulled))
    const card = ws.number
    if (!card) return { ok: true, report: {} }
    const ran = await akb(['task', '__build', 'discard', String(card)], true)
    return ran.code === 0 ? { ok: true, report: { card } } : fail(refusal(ran))
  }

  function carryArgs(verb: string, fromTranscript: boolean): string[] {
    if (flow.replan) return ['--new-session']
    if (verb === 'implement') {
      const transcript = sourceDiscussion ?? (flow.verb === 'create' && saveTaskDiscussion(ws, job.transcript))
      return [...(job.sessionKind ? boundSessionArgs(fromTranscript) : []), ...(transcript ? ['--transcript', transcript] : [])]
    }
    if (!['refine', 'resolve', 'revise'].includes(verb)) return []
    const transcript = saveTaskDiscussion(ws, job.transcript)
    const freshSession = fromTranscript || job.fork && resolveForkStrategy(job.runtime, job.resume) === 'transcript_fallback' || !!job.sessionKind && !job.resume
    return [
      ...(freshSession ? ['--new-session'] : job.resume ? ['--session', job.resume, ...(job.fork ? ['--fork'] : [])] : []),
      ...(transcript ? ['--transcript', transcript] : []),
    ]
  }

  function boundSessionArgs(fresh: boolean): string[] {
    return fresh || !job.resume ? ['--new-session'] : ['--session', job.resume]
  }

  function sessionSpend(carry: string[], localCost?: number): NodeJS.ProcessEnv {
    const cost = job.resumeCostUsd ?? localCost
    return { [SESSION_COST_ENV]: carry.includes('--session') && typeof cost === 'number' ? String(cost) : undefined }
  }
}

type SavedImplementationDelivery = { deliveryId: string; sessionId?: string; implementationSessionId?: string }
type VerifiedImplementation = { run: Run; session: string }

async function verifiedImplementation(ws: TaskFolder, job: Job, deps: FlowDeps, delivery: SavedImplementationDelivery, resume = false):
  Promise<VerifiedImplementation | string> {
  const unverified = 'The saved implementation workspace or its run could not be verified.'
  const card = ws.number
  if (!card) return unverified
  const runs = await boardRuns(deps.akb, ws, ['--card', String(card)])
  if (!runs?.every(runStopped)) return unverified
  const implementations = runs.filter(run => onTask(run, card) && !run.parentId && run.action === 'implement' &&
    run.deliveryId === delivery.deliveryId && run.deliveryPhase !== 'land')
  const candidates = implementations.filter(run => (resume || !run.blocker) && (resume || run.status === 'done' && !run.failure &&
    (delivery.implementationSessionId === undefined || run.sessionId === delivery.implementationSessionId)) &&
    (!run.cloudExecution || run.cloudExecution.machine === deps.machineId) &&
    (run.cloudExecution?.sessionKind ?? run.sessionKind ?? 'implement') === 'implement')
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  if (!candidates.length) return unverified
  const recorded = implementations.find(run => run.sessionId ===
    (delivery.implementationSessionId ?? delivery.sessionId))
  if (recorded && !candidates.includes(recorded)) return unverified
  const sessions = new Set(candidates.map(run => sessionOfRun(run, resume)).filter(Boolean))
  const resumeSession = resume ? job.resume : undefined
  const run = recorded ?? candidates.find(candidate => {
    const session = sessionOfRun(candidate, resume)
    return !!session && (resumeSession ? session === resumeSession : sessions.size === 1)
  })
  if (!run) return sessions.size ? unverified : 'The original Implement session is unavailable.'
  if (run.harness && run.harness !== job.runtime) {
    return resume ? 'The saved implementation runtime does not match this execution.' : 'The original Implement runtime does not match this Land job.'
  }
  const session = sessionOfRun(run, resume)
  if (!session) return 'The original Implement session is unavailable.'
  if (!await taskSessionMatches(ws, deps, session)) return unverified
  if (!resume && (run.retryPause || runHasUnconfirmedCleanup(run))) return unverified
  return { run, session }
}

export async function recoveredImplementationSession(ws: TaskFolder, job: Job, deps: FlowDeps, deliveryId: string) {
  const saved = await verifiedImplementation(ws, job, deps, { deliveryId })
  if (typeof saved !== 'string') return { session: saved.session, sessionCostUsd: saved.run.sessionCostUsd }
}

function landingOf(delivery?: Delivery): Pick<JobReport, 'landing'> {
  return delivery?.commit ? { landing: { commit: delivery.commit, branch: delivery.branch ?? '' } } : {}
}

export async function stoppedFlowSession(ws: TaskFolder, job: Job, deps: FlowDeps): Promise<Partial<JobReport> | undefined> {
  if (!ws.number) return
  const runs = await boardRuns(deps.akb, ws, ['--execution', job.id])
  const last = runs?.filter(r => !r.parentId && onTask(r, ws.number!) && jobOwns(r, job.id, deps.machineId)).at(-1)
  if (!last || !runStopped(last)) return
  const session = sessionOfRun(last)
  if (!session || job.fork && session === job.resume) return
  return { session, sessionCostUsd: last.sessionCostUsd, deliveryId: last.deliveryId }
}

export async function deliverySession(ws: TaskFolder, job: Job, deps: FlowDeps, report: JobReport) {
  const card = ws.number
  if (!card || report.card !== undefined && report.card !== card || !report.deliveryId && !report.session) return undefined
  const ran = await runAkb(deps.akb, ['run', 'list', '--card', String(card), '--all', '--board', ws.board], { cwd: ws.cwd, board: ws.board })
  const runs = answerOf<{ runs?: RunRecord[] }>(ran)?.runs ?? []
  return runs.flatMap(r => {
    if (!onTask(r, card) || r.parentId || r.status !== 'done' || r.harness !== job.runtime) return []
    const source = job.flow?.sync_recovery_of ?? job.syncRecoveryOf
    if (r.cloudExecution && !jobOwns(r, job.id, deps.machineId) && (!source || !jobOwns(r, source, deps.machineId))) return []
    const session = resumeSessionId(r)
    if (!session || (report.session ? session !== report.session : r.deliveryId !== report.deliveryId || r.action !== 'implement')) return []
    return [{ session, sessionCostUsd: r.sessionCostUsd, startedAt: r.startedAt, cwd: r.cwd, deliveryId: r.deliveryId }]
  }).sort((a, b) => b.startedAt - a.startedAt)[0]
}

export async function taskSessionMatches(ws: TaskFolder, deps: FlowDeps, session: string, readOnly = false): Promise<boolean> {
  const card = ws.number
  if (!card) return false
  if (!studioSessionOwnedByTask(ws.cloudTask ?? ws.task, session)) return false
  // The conversation can originate outside the board. Reject a known foreign card,
  // while leaving an unrecorded discussion or reply session eligible for normal resume.
  const foreign = (r: Pick<Run, 'cardId' | 'cloudExecution'>) =>
    (r.cardId != null || r.cloudExecution?.card !== undefined) && !onTask(r, card)
  if (readOnly) {
    if (!isBoardDir(ws.board)) return false
    try {
      const { runs } = readStoreAt(projectStateDir(ws.board, ws.cwd))
      return !runs.some(r => foreign(r) && resumeSessionId(r) === session)
    } catch { return false }
  }
  const ran = await runCommand(deps.akb, ws, ['list', '--conversation', session, '--all'])
  const runs = answerOf<{ runs?: Run[] }>(ran)?.runs
  return !!runs && !runs.some(foreign)
}

export async function confirmFlowStopped(ws: TaskFolder, job: Job, deps: FlowDeps): Promise<boolean> {
  const runs = await boardRuns(deps.akb, ws, ['--execution', job.id])
  if (!runs) return false
  const owned = runs.filter(r => jobOwns(r, job.id, deps.machineId))
  return owned.every(runStopped)
}

export async function flowRunEvidence(ws: TaskFolder, job: Job, deps: FlowDeps, execution = job.id,
  prior?: FlowIo['flowRun']): Promise<{ stopped: boolean; run?: FlowIo['flowRun']; cwd?: string; harness?: string; diagnostic?: string; mismatched?: boolean }> {
  const slotSource = job.flow?.session_from === execution && !!job.sessionKind
  const manual = slotSource || job.flow?.resume_execution === execution || (job.manualRecovery === true && execution !== job.id)
  const zh = cloudLanguage(job) === 'zh'
  const id = job.flow && ws.number
  if (job.flow && !id) return { stopped: false }
  const executions = prior?.from && prior.from !== execution ? [execution, prior.from] : [execution]
  const [byExecution, onCard] = await Promise.all([
    boardRuns(deps.akb, ws, ['--execution', ...executions]),
    id ? boardRuns(deps.akb, ws, ['--card', String(id)]) : Promise.resolve([]),
  ])
  if (!byExecution || !onCard) return { stopped: false }
  const bound = byExecution.filter(run => jobOwns(run, execution, deps.machineId) ||
    run.sessionId === prior?.id && !!prior?.from && jobOwns(run, prior.from, deps.machineId))
  const owned = bound.filter(run => !id || onTask(run, id))
  const mismatched = !!id && bound.some(run => run.cardId != null && !onTask(run, id))
  const allProbes = [...new Map([...onCard, ...bound].map(run => [run.sessionId, run])).values()]
  if (!allProbes.every(runStopped)) {
    return { stopped: false, mismatched, diagnostic: resumeBlocked({ stopped: false }, zh) }
  }
  const candidates = owned
    .filter(run => !run.parentId)
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  const fallbackOnCard = manual && !slotSource && id && candidates.length === 0
    ? onCard
        .filter(run => !run.parentId && onTask(run, id) && (!run.cloudExecution || run.cloudExecution.machine === deps.machineId))
        .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
    : undefined
  const previous = candidates.find(run => run.cloudExecution?.job === execution)
    ?? candidates.find(run => run.sessionId === prior?.id)
    ?? candidates[0]
    ?? (fallbackOnCard && fallbackOnCard.status !== 'done' ? fallbackOnCard : undefined)
  if (!previous || (manual && previous !== fallbackOnCard && previous.cloudExecution?.job !== execution)) {
    return { stopped: true, mismatched }
  }
  if (manual && !slotSource && id && isArchived(ws, id) && !asks(cardFile(ws)) && isSuccessfulArchive(cardFile(ws))) {
    return { stopped: true, mismatched }
  }
  if (slotSource && (previous.cloudExecution?.sessionKind && previous.cloudExecution.sessionKind !== job.sessionKind ||
      job.flow?.delivery_id && previous.deliveryId && previous.deliveryId !== job.flow.delivery_id)) {
    return { stopped: true, mismatched: true }
  }
  const session = sessionOfRun(previous, manual)
  if (slotSource && job.resume && !job.fork && !job.flow?.session_reset && session && session !== job.resume) {
    return { stopped: true, mismatched: true }
  }
  if (session && (id ? !await taskSessionMatches(ws, deps, session) : !studioSessionOwnedByTask(ws.cloudTask ?? ws.task, session))) {
    return { stopped: true, mismatched: true, diagnostic: zh ? '原会话归属无法核实。' : 'Could not verify that the session belongs to this task.' }
  }
  const resumeDiagnostic = failedRunResumeDiagnostic(previous, true, zh, manual)
  if (manual) {
    if (slotSource && previous.status === 'done' && !runHasUnconfirmedCleanup(previous)) {
      return { stopped: true, mismatched, cwd: previous.cwd, harness: previous.harness, run: { id: previous.sessionId, finished: true, from: execution,
        agentSession: session, deliveryId: previous.deliveryId, card: id || undefined } }
    }
    if (!session && canReplaySetupRun(previous)) {
      if (!previous.deliveryId && (!slotSource || job.fork || job.flow?.session_reset)) {
        return { stopped: true, mismatched }
      }
      return { stopped: true, mismatched, cwd: previous.cwd, harness: previous.harness, run: {
        id: previous.sessionId, finished: false, freshSession: false, from: execution, card: id || undefined, deliveryId: previous.deliveryId,
      } }
    }
    if (resumeDiagnostic || requiresOriginalSession(previous.harness) && isSessionMissingFailure(previous.failure) && !session) {
      return { stopped: true, diagnostic: resumeDiagnostic ?? previous.failure?.summary }
    }
    return { stopped: true, mismatched, cwd: previous.cwd, harness: previous.harness, run: {
      id: previous.sessionId, finished: false, freshSession: !session, from: execution, agentSession: session, card: id || undefined, deliveryId: previous.deliveryId,
    } }
  }
  const retryableUnsafe = !requiresOriginalSession(previous.harness) && previous.retryPause === 'unsafe' && !resumeDiagnostic && !!session && !!previous.failure
    && 'plan' in planRetry(previous.failure, previous.retry?.attempt ?? 1, Date.now(), undefined, true)
  const pause = retryableUnsafe ? undefined : previous.retryPause
  const interruptedAntigravity = previous.harness === 'antigravity' && previous.status === 'interrupted'
  const terminal = job.flow && (previous.status === 'error' && pause || interruptedAntigravity)
    ? previous.failure ?? (interruptedAntigravity ? makeFailure('runner', zh
      ? 'Antigravity 已中断，无法确认本轮结果。' : 'Antigravity was interrupted before the turn result could be confirmed.') : undefined)
    : undefined
  const failure = terminal && pause === 'limit' ? { ...terminal, code: terminal.code ?? 'retry_exhausted' } : terminal
  const unconfirmedCleanup = (!!previous.retryPause && !retryableUnsafe) || runHasUnconfirmedCleanup(previous)
  const replayable = !failure && canReplaySetupRun(previous)
  const recovery = agentRecovery({
    stopped: true,
    completed: previous.status === 'done' || !!failure,
    session,
    replayable,
    unconfirmedCleanup,
  })
  if (recovery === 'unsafe') return { stopped: true, mismatched }
  const manualDiagnostic = failure ? failedRunResumeDiagnostic(previous, true, zh, true) : undefined
  const effectivePause = pause === 'unsafe' && !manualDiagnostic && (!!session || canReplaySetupRun(previous)) ? 'manual' : pause
  const { sessionId, runtime, startedAt, usage, costUsd, costIncomplete, context } = previous
  const priorSpend = new Map((!id || prior?.card === id ? prior?.priorSpend : undefined)?.map(spend => [spend.sessionId, spend]))
  priorSpend.set(sessionId, { sessionId, runtime, startedAt, usage, costUsd, costIncomplete, context })
  return { stopped: true, mismatched, cwd: previous.cwd, harness: previous.harness, run: { id: sessionId, finished: recovery === 'report', from: previous.cloudExecution?.job, card: id || undefined,
    ...(session ? { agentSession: session } : {}),
    ...(previous.deliveryId ? { deliveryId: previous.deliveryId } : {}),
    ...(failure ? { failure, resumeDiagnostic: manualDiagnostic ?? null } : {}),
    retryPause: effectivePause ?? (interruptedAntigravity ? 'manual' : undefined), priorSpend: [...priorSpend.values()] } }
}
