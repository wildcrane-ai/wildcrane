import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { STUDIO_SNAPSHOT_ENV } from '../../cli/src/lib/agent/cloud-studios'
import type { ContextAction } from '../../cli/src/lib/agent/context'
import { lockDeliveryProject } from '../../cli/src/lib/agent/delivery-workspace'
import { ORCA_CONTEXT_FILE_ENV, orcaTurnContextFile, type OrcaTurnContext } from '../../cli/src/lib/agent/env'
import { cloudLanguage } from '../../cli/src/lib/agent/language'
import { makeFailure } from '../../cli/src/lib/agent/retry'
import { reviewFingerprint } from '../../cli/src/lib/agent/runtime-context'
import type { ReconcileResult } from '../../cli/src/lib/agent/sessions'
import { flowSessionKind } from '../../cli/src/lib/cloud/execution'
import { studioName } from '../../cli/src/lib/shared/board-files.ts'
import { agentReview, reviewAllows, reviewAuthorization } from '../../cli/src/lib/shared/review-plan'
import type * as api from './api'
import type { Flow, Job, JobReport } from './api'
import { akbEnv, answerOf } from './akb'
import {
  asks,
  attemptSync,
  boardAkb,
  cardFlags,
  commandFailure,
  effectiveFlowAction,
  effectiveFlowVerb,
  isArchived,
  isRejectedArchive,
  isSuccessfulArchive,
  pictures,
  prepareBoard,
  prepareFlowBoard,
  refusal,
  refusedSync,
  reviewOf,
  saveTaskDiscussion,
  type BoardAkb,
  type FlowDeps,
  type FlowEnd,
  type FlowIo,
} from './flow'
import { standaloneAkb } from './launcher'
import { dispatchToOrca, isOrcaOnlineFor, orcaSessionFor, type OrcaIsolation } from './orca-bridge'
import { orcaDispatch } from './preferences'
import { projectStateDir } from '../../cli/src/lib/machine/project'
import { pinReviewSnapshot } from './review-snapshots'
import { stageSavedPreviews } from './saved-previews'
import { syncStopped } from './sync-retry'
import { akbCardOf, cardFile, pullTaskChanges, push, type TaskFolder } from './task-folder'

const ORCA_FLOW_VERBS = new Set<Flow['verb']>(['create', 'refine', 'implement', 'revise', 'resolve'])

type OrcaFlowAction = Exclude<ContextAction, 'card-chat'>

/**
 * Interactive task flow steps (`create`/`refine`/`implement`/`revise`/`resolve`) and unmanaged `land`
 * follow-ups route to Orca. Goal discussions, Card Chat, system jobs (`reflect`/`review`/`secret`/`test`),
 * `discard`, and managed `delivery_id` landings stay on the built-in Runner.
 */
export function shouldDispatchFlowToOrca(
  job: Pick<Job, 'flow' | 'discussion' | 'chat' | 'review' | 'agent' | 'secret' | 'test' | 'projectDir' | 'task' | 'sessionKind'>,
): boolean {
  if (orcaDispatch() === 'off') return false
  if (!job.flow || job.discussion || job.chat || job.review || job.agent || job.secret || job.test) return false
  if (!ORCA_FLOW_VERBS.has(job.flow.verb)) return false
  if (job.flow.phase === 'land') {
    if (job.flow.delivery_id) return false
    if (!job.projectDir || !job.task || !isOrcaOnlineFor(job.projectDir)) return false
    const session = orcaSessionFor(job.projectDir, job.task)
    if (!session) return false
    const wanted = isolationFor({ flow: job.flow, sessionKind: job.sessionKind }, 'land', job.projectDir)
    return !session.isolation || session.isolation === wanted
  }
  return isOrcaOnlineFor(job.projectDir)
}

function orcaRuntimeOf(runtime: Job['runtime']): string {
  if (runtime === 'claude-code') return 'claude'
  return runtime
}

export function isolationFor(
  job: Pick<Job, 'sessionKind'> & { flow: Flow },
  action: OrcaFlowAction,
  projectDir: string,
): OrcaIsolation {
  const isGit = fs.existsSync(path.join(projectDir, '.git'))
  if (!isGit) return 'project'
  if (action === 'implement' || action === 'land') return 'worktree'
  if ((action === 'resolve' || action === 'revise') && (job.sessionKind === 'implement' || !!job.flow.land_from)) {
    return 'worktree'
  }
  return 'project'
}

function buildOrcaPrompt(job: Job & { flow: Flow }, ws: TaskFolder, taskKey: string, action: ContextAction): string {
  const lines = [
    `WildCrane task ${taskKey} (${ws.cloudTask}) — action: ${action}.`,
    `Run \`akb task context ${ws.cloudTask} --action ${action} --board "${ws.board}"\` first and follow the returned guide and Studio instructions.`,
  ]
  if (action === 'implement' && job.flow.phase === 'implement') {
    lines.push('Finish and verify the implementation in this workspace; leave landing and archiving for the Land phase.')
  } else if (action === 'land') {
    lines.push(`Land the verified work from the project root and run \`akb task archive ${ws.cloudTask}\`; leave this terminal's workspace cleanup to Orca.`)
  }
  if (job.flow.title) lines.push(`Title: ${job.flow.title}`)
  if (job.flow.text) lines.push(`Request:\n${job.flow.text}`)
  if (job.flow.feedback) lines.push(`Review feedback:\n${job.flow.feedback}`)
  if (job.prompt && job.prompt !== job.flow.text && job.prompt !== job.flow.feedback) {
    lines.push(`Context:\n${job.prompt}`)
  }
  return lines.join('\n\n')
}

function writeTurnContext(file: string, context: OrcaTurnContext): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(context, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

async function reconcileDelivery(
  akb: BoardAkb,
  io: FlowIo,
  card: number,
  stopped: () => boolean,
): Promise<ReconcileResult> {
  let deliveryId: string | undefined
  const checked = await attemptSync(io, 'reconcile', async () => {
    const ran = await akb(['task', '__build', 'reconcile', String(card)])
    if (stopped()) return syncStopped
    const parsed = answerOf<ReconcileResult & { error?: { message?: string } }>(ran)
    deliveryId = parsed && 'deliveryId' in parsed ? parsed.deliveryId : undefined
    if (ran.code === 0 && parsed?.kind && ['running', 'completed', 'resumable', 'none'].includes(parsed.kind)) {
      return { ok: true as const, value: parsed }
    }
    return {
      ok: false as const,
      error: (parsed?.kind === 'unverified' ? parsed.diagnostic : parsed?.error?.message) ?? refusal(ran),
      ...(parsed?.kind === 'unverified' && parsed.retryable === false ? { code: 'task_recovery_unverified' } : {}),
    }
  })
  return checked.ok ? checked.value : stopped() ? { kind: 'none' } : { kind: 'unverified', deliveryId, diagnostic: checked.error }
}

export async function runFlowViaOrca(
  job: Job & { flow: Flow },
  ws: TaskFolder,
  deps: FlowDeps,
  io: FlowIo,
): Promise<FlowEnd | { fallback: true; reason: string }> {
  if (!shouldDispatchFlowToOrca(job)) return { fallback: true, reason: 'orca_unavailable' }
  const taskId = ws.cloudTask
  if (!taskId) return { fallback: true, reason: 'missing_task' }
  if (job.task !== ws.cloudTask || !ws.number || (job.number !== undefined && job.number !== ws.number)) {
    return { ok: false, reason: 'The task and its execution workspace do not match.' }
  }
  if ('sessionKind' in job && !flowSessionKind(job.sessionKind)) {
    return { ok: false, reason: 'This task execution has no session kind.' }
  }

  const action = effectiveFlowAction(job)
  if (!action) return { fallback: true, reason: 'unsupported_action' }
  const verb = effectiveFlowVerb(job)
  const { flow } = job
  if (verb === 'implement') ws.materialIssues = {}

  const stopped = () => io.lost() || !!io.asked?.()
  const fail = (reason: string): FlowEnd => ({ ok: false, reason })
  const akb = boardAkb(job, ws, deps, io, ws.task)

  const dispatchedReview = job.reviewAtDispatch ? job.taskReview : undefined
  const hasReview = !!job.taskReview || flow.review_stages !== undefined
  let currentTask: Extract<Awaited<ReturnType<typeof api.readTask>>, { ok: true }>['value'] | undefined

  async function refreshReview(checkAction: string = action === 'land' ? 'implement' : verb): Promise<string | undefined> {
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
    if (authorization.kind === 'changed' || checkAction === 'refine' && !reviewAllows(authorization, checkAction) && !(job.sessionKind === 'refine' && flow.resume && authorization.kind === 'delivery')) {
      return 'Review authorization changed. Read the task again.'
    }
    if (checkAction === 'implement') {
      if (!reviewAllows(authorization, checkAction)) return 'Finish the agreed review stages before delivery.'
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

  const prepared = await prepareFlowBoard(job, ws, deps, io, akb)
  if (prepared) {
    if (stopped()) return { ok: false, reason: '', stopped: true }
    return { ok: false, reason: prepared, safeToRetry: true }
  }

  let id = akbCardOf(ws)
  let previewDirectory: string | undefined
  const contextFile = orcaTurnContextFile(ws.board, taskId)
  let wroteContext = false

  try {
    if (action === 'land') {
      if (!id) return fail('This task has no card in the Land workspace.')
      const localArchive = () => isArchived(ws, id!) && !asks(cardFile(ws)) && isSuccessfulArchive(cardFile(ws))
      const denied = await refreshReview('implement')
      let confirmed = false
      if (currentTask?.status === 'done') {
        if (localArchive()) {
          confirmed = true
        } else {
          const refreshed = await (io.boardSync
            ? io.boardSync(() => pullTaskChanges(ws, stopped), 'preparation')
            : pullTaskChanges(ws, stopped))
          if (!refreshed.ok) return fail(refusedSync(job, refreshed))
          confirmed = localArchive()
        }
      }
      if (stopped()) return { ok: false, reason: '', stopped: true }
      if (denied && !confirmed) return fail(denied)

      const release = await lockDeliveryProject(ws.cwd, stopped)
      if (!release) return { ok: false, reason: '', stopped: true }
      let observed: ReconcileResult
      try { observed = await reconcileDelivery(akb, io, id, stopped) } finally { release() }
      if (stopped()) return { ok: false, reason: '', stopped: true }
      if (observed.kind === 'unverified') return fail(observed.diagnostic)
      if ('deliveryId' in observed && observed.deliveryId) {
        return { fallback: true, reason: 'managed_delivery' }
      }
      if (localArchive()) {
        return { ok: true, report: { card: id } }
      }
    } else {
      if (flow.verb === 'create' && !id && !flow.resume_execution) {
        let said = { title: flow.title?.trim() ?? '', request: flow.text ?? '' }
        if (!said.title) {
          const task = await attemptSync(io, 'review', () => deps.api.readTask(ws.task))
          if (!task.ok) return fail(refusedSync(job, task))
          said = { title: task.value.title?.trim() ?? '', request: task.value.request ?? '' }
        }
        const title = said.title || 'Untitled'
        const body = path.join(ws.board, '.sync', `${ws.task}.request.md`)
        fs.mkdirSync(path.dirname(body), { recursive: true })
        const created = await attemptSync(io, 'create', async () => {
          if (stopped()) return syncStopped
          const existing = akbCardOf(ws)
          if (existing) return { ok: true as const, value: existing }
          fs.writeFileSync(body, `${said.request.trim() || title}\n${pictures(job, ws, ws.number!)}`)
          try {
            const ran = await akb([
              'raw', 'create',
              '--title', title,
              '--studio', studioName(flow.studio),
              '--body-file', body,
              '--id', String(ws.number),
              ...cardFlags(ws, flow.metadata),
            ])
            const saved = akbCardOf(ws)
            if (saved) return { ok: true as const, value: saved }
            return commandFailure(ran)
          } finally { fs.rmSync(body, { force: true }) }
        })
        if (stopped()) return { ok: false, reason: '', stopped: true }
        if (!created.ok) return fail(created.error)
        id = created.value
      }
      if (flow.verb === 'create' && id && !flow.resume_execution && !stopped()) {
        const claim = { id: job.id, machineId: deps.machineId }
        const sent = await prepareBoard(io, async () => {
          const pushed = await push(ws, claim, stopped)
          return pushed.ok ? { ok: true, value: undefined } : pushed
        })
        if (!sent.ok) return fail(refusedSync(job, sent))
        if (stopped()) return { ok: false, reason: '', stopped: true }
      }
      if (!id) return fail('This task has no card on this computer.')

      const denied = await refreshReview(verb)
      if (stopped()) return { ok: false, reason: '', stopped: true }
      if (denied) return fail(denied)
    }

    saveTaskDiscussion(ws, job.transcript)

    let savedPreviewFile: string | undefined
    const needsPreviews = action === 'implement' || action === 'land'
      || (action === 'resolve' && (job.sessionKind === 'implement' || !!flow.land_from))
    if (job.taskReview && needsPreviews) {
      const review = job.taskReview
      const task = currentTask
      const inputs = task?.preview_inputs
      previewDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-previews-'))
      const staged = await prepareBoard(io, () => stageSavedPreviews(previewDirectory!, ws, review, inputs, stopped))
      if (!staged.ok) return fail(refusedSync(job, staged))
      const changed = await refreshReview('implement')
      if (stopped()) return { ok: false, reason: '', stopped: true }
      if (changed) return fail(changed)
      if (!isDeepStrictEqual(job.taskReview, review)) return fail('Review authorization changed. Read the task again.')
      if (!dispatchedReview && (!Array.isArray(review.plan) || !review.plan.length) && (currentTask?.card_version !== task?.card_version || !isDeepStrictEqual(currentTask?.preview_inputs, inputs))) {
        return fail('The saved Previews changed. Read the task again.')
      }
      savedPreviewFile = staged.value
    }

    const isolation = isolationFor(job, action, ws.cwd)
    const existing = orcaSessionFor(ws.cwd, taskId)
    const compatibleSession = existing && (!existing.isolation || existing.isolation === isolation)
      ? existing
      : undefined
    if (action === 'land' && !compatibleSession) {
      return { fallback: true, reason: 'orca_session_missing' }
    }
    const mode: 'start' | 'followup' = compatibleSession ? 'followup' : 'start'
    const taskKey = ws.number ? `W-${ws.number}` : taskId

    const turnDeliveryPhase: OrcaTurnContext['deliveryPhase'] = flow.phase
      ?? (flow.verb === 'resolve' && (job.sessionKind === 'implement' || flow.land_from) ? 'resolve' : undefined)
    const turnContext: OrcaTurnContext = {
      version: 1,
      taskId,
      jobId: job.id,
      machineId: deps.machineId,
      board: ws.board,
      action,
      ...(turnDeliveryPhase ? { deliveryPhase: turnDeliveryPhase } : {}),
      ...(flow.delivery_id ? { deliveryId: flow.delivery_id } : {}),
      ...(action === 'land' && !flow.delivery_id ? { allowUnmanagedLandArchive: true } : {}),
      ...(job.taskReview ? {
        review: agentReview(job.taskReview),
        reviewFingerprint: reviewFingerprint(job.taskReview),
      } : {}),
      ...(flow.review_stages ? { reviewStages: flow.review_stages } : {}),
      ...(savedPreviewFile ? { savedPreviewFile } : {}),
    }
    writeTurnContext(contextFile, turnContext)
    wroteContext = true

    const baseEnv = akbEnv(deps.akb, ws.board, taskId, cloudLanguage(job))
    const akbBin = standaloneAkb()
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(baseEnv)) {
      if (typeof v === 'string') env[k] = v
    }
    if (akbBin) {
      const binDir = path.dirname(akbBin)
      env.PATH = env.PATH ? `${binDir}${path.delimiter}${env.PATH}` : binDir
      env.WILDCRANE_AKB = akbBin
    }
    env.WILDCRANE_JOB = job.id
    env.AI4KANBAN_TASK = taskId
    env.AI4KANBAN_BOARD = ws.board
    env[ORCA_CONTEXT_FILE_ENV] = contextFile
    if (ws.studioSnapshot) env[STUDIO_SNAPSHOT_ENV] = JSON.stringify(ws.studioSnapshot)

    const controller = new AbortController()
    io.onStop(async () => { controller.abort() })
    if (stopped()) return { ok: false, reason: '', stopped: true }

    await io.starting?.()
    io.show(`[orca] Dispatching ${taskKey} (${action}) to Orca (${mode})…\n`)

    const dispatched = await dispatchToOrca({
      jobId: job.id,
      mode,
      taskId,
      taskKey,
      projectDir: ws.cwd,
      runtime: orcaRuntimeOf(job.runtime),
      isolation,
      prompt: buildOrcaPrompt(job, ws, taskKey, action),
      env,
      ...(compatibleSession ? { workspaceId: compatibleSession.workspaceId, terminalId: compatibleSession.terminalId } : {}),
    }, {
      signal: controller.signal,
      onState: (event) => {
        io.show(`[orca] Session ${event.terminalId} state: ${event.state}${event.exitCode !== undefined ? ` (exit ${event.exitCode})` : ''}\n`)
      },
    })

    if (!dispatched.dispatched) {
      io.show(`[orca] Falling back to built-in Runner (${dispatched.error}).\n`)
      return { fallback: true, reason: dispatched.error }
    }

    if (dispatched.outcome === 'stopped' || stopped()) {
      return { ok: false, reason: '', stopped: true }
    }
    if (dispatched.outcome === 'disconnected') {
      return { ok: false, reason: 'Orca bridge disconnected before the session finished.', safeToRetry: true }
    }
    if (dispatched.outcome === 'exited' && typeof dispatched.exitCode === 'number' && dispatched.exitCode !== 0) {
      return { ok: false, reason: `Orca terminal exited with code ${dispatched.exitCode}.`, safeToRetry: true }
    }

    const synced = await (io.boardSync
      ? io.boardSync(() => pullTaskChanges(ws, stopped), 'writeback')
      : pullTaskChanges(ws, stopped))
    if (!synced.ok && !stopped()) {
      io.show(`[orca] Warning: could not refresh local board changes (${synced.error}).\n`)
    }
    if (stopped()) return { ok: false, reason: '', stopped: true }

    const card = akbCardOf(ws) ?? id
    const file = cardFile(ws)
    const archived = isArchived(ws, card)
    const rejected = archived && isRejectedArchive(file)
    const asked = !rejected && asks(file)
    const waiting = rejected ? null : reviewOf(file)
    const review = waiting && waiting !== true ? waiting : undefined

    if (action === 'land') {
      if (archived && !asked && isSuccessfulArchive(file)) {
        const release = await lockDeliveryProject(ws.cwd, stopped)
        if (!release) return { ok: false, reason: '', stopped: true }
        let observed: ReconcileResult
        try { observed = await reconcileDelivery(akb, io, card, stopped) } finally { release() }
        if (stopped()) return { ok: false, reason: '', stopped: true }
        if (observed.kind === 'unverified') return fail(observed.diagnostic)
        const landing = observed.kind === 'completed' && observed.commit && observed.branch
          ? { commit: observed.commit, branch: observed.branch } : undefined
        const deliveryId = observed.kind === 'completed' ? observed.deliveryId : undefined
        return {
          ok: true,
          report: {
            card,
            ...(deliveryId ? { deliveryId } : {}),
            ...(landing ? { landing } : {}),
          },
        }
      }
      if (asked) {
        return { ok: true, report: { card, review: review ?? {} } }
      }
      const diagnostic = `The Land session ended before task #${card} was archived. Verify saved results and run akb task archive ${card}.`
      return {
        ok: false,
        reason: diagnostic,
        failure: makeFailure('validation', diagnostic, { code: 'land_archive_missing' }),
        report: { card },
      }
    }

    const shouldReconcile = action === 'implement' || job.sessionKind === 'implement' || !!flow.delivery_id
    const observed = shouldReconcile ? await reconcileDelivery(akb, io, card, stopped) : undefined
    if (stopped()) return { ok: false, reason: '', stopped: true }
    if (observed?.kind === 'unverified') {
      return {
        ok: false,
        reason: observed.diagnostic,
        failure: makeFailure('sync', observed.diagnostic, { code: 'task_recovery_unverified' }),
        report: { card },
      }
    }
    if (observed?.kind === 'running') {
      return { ok: false, reason: 'A managed delivery run is still active for this task.', report: { card } }
    }

    const deliveryId = job.sessionKind === 'refine'
      ? undefined
      : (observed && 'deliveryId' in observed ? observed.deliveryId : undefined) ?? flow.delivery_id

    if (action === 'implement') {
      if (rejected) {
        return { ok: true, report: { card, deliveryCompleted: false, ...(deliveryId ? { deliveryId } : {}) } }
      }
      if (asked) {
        return {
          ok: true,
          report: {
            card,
            deliveryCompleted: false,
            ...(deliveryId ? { deliveryId } : {}),
            ...(review ? { review } : {}),
          },
        }
      }
      if (flow.phase === 'implement') {
        return {
          ok: true,
          report: {
            card,
            ...(deliveryId ? { deliveryId, deliveryCompleted: false } : {}),
            landReady: deliveryId ? { deliveryId } : {},
          },
        }
      }
      if (observed?.kind === 'completed') {
        const landing = observed.commit ? { landing: { commit: observed.commit, branch: observed.branch ?? '' } } : {}
        return {
          ok: true,
          report: {
            card,
            deliveryCompleted: true,
            deliveryId: observed.deliveryId,
            ...landing,
          },
        }
      }
      if (deliveryId) {
        return { ok: true, report: { card, deliveryCompleted: false, deliveryId } }
      }
      return { ok: true, report: { card, deliveryCompleted: true, deliveryDirect: true } }
    }

    const report: JobReport = {
      card,
      ...(flow.verb === 'create' && action === 'refine' ? { refined: true as const } : {}),
      ...(review ? { review } : {}),
      ...(job.sessionKind === 'implement'
        ? { deliveryCompleted: false, ...(deliveryId ? { deliveryId } : {}) }
        : {}),
    }
    return { ok: true, report }
  } finally {
    if (wroteContext) fs.rmSync(contextFile, { force: true })
    if (previewDirectory) fs.rmSync(previewDirectory, { recursive: true, force: true })
  }
}
