import { numberOfCard } from '../shared/board-files'
import { activeDelivery, completedImplementationSession, IMPLEMENT_BEFORE_LAND, taskBuild } from './deliveries'
import { cacheEnv, cachePaths, cachePathsText, type CachePaths } from './cache-context'
import { reviewBoundary } from '../shared/review-plan'
import { inPlaceLanding, recordImplementationCommit } from './delivery-archive'
import { DELIVERY_ID_ENV, DELIVERY_PHASE_ENV, deliveryPhase, taskReviewContext } from './env'
import { deliveryFor, findDelivery, openQuestions } from './deliveries'
import { lockDeliveryProject, PROJECT_CHECKOUT, verifiedDeliveryWorkspace } from './delivery-workspace'
import { deliveryCwd } from './commit-mode'
import { cleanupCodingWorkspace } from '../studios/coding-delivery'
import { isCodingStudio, studioName } from '../shared/board-files'
import { headCommit } from './worktree'
import { studioForRun } from './runner'
import { runnerProject, workspaceTask } from '../cloud/tasks'
import { missingStudioVersion, readRuntimeContext, readVersion, saveRuntimeContext, saveStudioSession, STUDIO_SNAPSHOT_ENV, type HeldVersion } from './cloud-studios'
import { listedStudioVersion, studioContextBlocks } from './studio-shared'
import { applyPromptBlocks, configurationBlock, contextFingerprint, contextUpdate, reviewBlock, type ContextBlock } from './runtime-context'
import { buildTaskContext, readTaskSnapshot, taskAction } from './context'
import { promptCommand } from './command'
import { studioDefinitionSource } from '../shared/studio-files'
import { parseStudioFile, studioDelivery, studioWorkflow } from './studio-def'
import { studioFor } from './studios'
// The process that watches one run.
//
// A run has to outlive the command that started it: close the terminal and the agent keeps
// working, and the run is still there to follow and to stop. So the command writes the run
// down and spawns this — detached, with nothing attached to the terminal — and returns.
// This is what actually starts the agent, writes its log, and does the bookkeeping either
// side of it.
//
// It is one process per run. That is what makes a stop a real signal to a real process,
// and what lets a run queued behind the shared-file lock keep waiting after whoever asked
// for it has gone home.

import type { ChildProcessByStdio, StdioNull, StdioPipe } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import fs from 'node:fs'
import path from 'node:path'

import { conflictInstructions, pendingConflicts, conflictPrompt } from '../shared/board-conflicts'

import { BOARD_STATE, KANBAN, REPO_ROOT, SESSIONS_DIR } from '../paths'
import { eventsPathOf, readRuns, withStore } from './store'
import { lastSessionTotal, reportsSessionTotal } from './own-cost'
import { cleanupDiscardedCards } from '../../commands/remove'
import { buildRun, discardedCardsPrompt, resumePrompt, studioRulesBlock } from './prompts'
import { contextLimit, refreshCatalog } from './catalog'
import { runEnv } from './flow'
import { spawnPrepared } from './spawnable'
import { endAgent, killMarked, processesStopped, runMark } from './stop'
import { refineRunsAfter } from './follow'
import { queueCompleted } from './propose'
import { costLine, durationLine, modelLine, RESULT_MARKER, usageLine } from './log'
import { harnessByName, requiresOriginalSession } from './harnesses'
import { openPlan } from './resolve'
import { executeHarnessTurn, promptInput, type HarnessPlan } from './harnesses/launch'
import { spawnOpenCode } from './harnesses/opencode-startup'
import type { HarnessTurnResult } from './harnesses/transport'
import { createIdleWatchdog, idleFailure } from './idle'
import { agentRecovery, antigravityProviderFailure, backoffMs, isSessionMissingFailure, makeFailure, MAX_RETRY_ATTEMPTS, pauseLine, planRetry, retryBudget, RETRY_FILE_ENV, retryContinuePrompt, retryLine, retryRecord, resumeBlocked, recoveryPrompt, waitForRetry, type ExecutionFailure, type RetryPause, type RetryRecord, type RetryRuntime, type SessionAction } from './retry'
import { runtimeById } from './runtimes'
import { executionFailure } from './harnesses/shared/failures'
import { isNonWritingWaitTool, turnSubmitted, type RunEvent } from './harnesses/shared/events'
import { executionHeld, executionOf } from '../cloud/execution'
import {
  claimChanges,
  markBoard,
  refinementScope,
  refinementRunsAfter,
  type BoardMarks,
  type RefinementFollowUp,
} from './refine'
import {
  acquireIndexLock,
  claimCard,
  clearAsks,
  carriesSession,
  closeRun,
  needsIndexLock,
  patch,
  peekRun,
  readRefineAsks,
  readSpec,
  stopSubRuns,
  resumeSessionId,
  setCardStatus,
  requestOf,
  type CardClaim,
} from './sessions'
import { startResume, startRun } from './start'
import { retiredStudioRun, type AgentRequest, type ContextWindow, type RunReason, type RunRecord, type RunStatus } from './types'

// How long a run gets to end on its own after a stop asks it to, before it is killed
// outright.
const STOP_GRACE_MS = 5_000
// And how long after that before the run is closed out whatever the child's pipes are
// doing. See the note beside giveUp.
const STOP_CLOSE_MS = 2_000
// And how long the ending path itself gets to write the board out before the process
// leaves anyway.
const STOP_FINISH_MS = 10_000


export async function watchRun(sessionId: string, resume = startResume, retryBackoff = backoffMs): Promise<number> {
  const phase = peekRun(sessionId)?.deliveryPhase
  const prior = deliveryPhase()
  if (phase) process.env[DELIVERY_PHASE_ENV] = phase
  try { return await watch(sessionId, resume, retryBackoff) }
  finally {
    if (prior === undefined) delete process.env[DELIVERY_PHASE_ENV]
    else process.env[DELIVERY_PHASE_ENV] = prior
  }
}

async function watch(sessionId: string, resume: typeof startResume, retryBackoff: typeof backoffMs): Promise<number> {
  const spec = readSpec(sessionId)
  const run = peekRun(sessionId)
  if (!run || !spec) {
    // Nothing to watch. Either the record has gone (a stop that landed before this process
    // was up closed it) or the plan was never written.
    if (run?.status === 'running') await closeRun(sessionId, { status: 'interrupted', code: null })
    return 1
  }

  if (run.stopping) {
    await closeRun(sessionId, { status: 'stopped', code: null })
    return 1
  }

  const retired = retiredStudioRun(run.action)
  if (retired) {
    await closeRun(sessionId, { status: 'interrupted', code: null, error: retired.error })
    return 1
  }

  const taskFlow = taskAction(run.action, run.cardId)
  const delivery = run.deliveryId ? findDelivery(run.deliveryId) : undefined
  let studio: HeldVersion | undefined
  try {
    const pin = run.studioPin
    if (pin) process.env[STUDIO_SNAPSHOT_ENV] = JSON.stringify(pin)
    if (!taskFlow) {
      if (pin) {
        const held = readVersion(pin.studio, pin.version)
        if (!held) throw new Error(missingStudioVersion(pin))
        studio = held
      } else {
        studio = listedStudioVersion(studioForRun({ action: run.action, id: run.cardId ?? undefined, studio: run.studio }))
      }
    }
  } catch (error) {
    await closeRun(sessionId, { status: 'error', code: null, error: error instanceof Error ? error.message : String(error) })
    return 1
  }

  // A stop can reach a run before it ever spawns, and an index run can wait a long time for
  // its turn — so the record, not this process's own memory, is what says whether to carry
  // on. It is re-read at every step.
  const stopping = (): boolean => peekRun(sessionId)?.status !== 'running'
  const stoppingProject = (): boolean => stopping() || !!peekRun(sessionId)?.stopping

  const land = run.action === 'implement' && deliveryPhase() === 'land'
  const coding = isCodingStudio(delivery?.studio?.id ?? run.studioPin?.studio ?? studio?.id ?? run.studio)
  const codingLand = coding && land
  const localImplement = coding && run.deliveryPhase === 'implement' && !run.cloudExecution && !workspaceTask() && run.cardId !== null
  const inPlace = run.action === 'implement' && delivery?.worktree === PROJECT_CHECKOUT
  const resolving = run.action === 'resolve' && run.cloudExecution?.sessionKind === 'implement' && !!delivery?.worktree
  let releaseProject: (() => void) | undefined
  let implementationHead: string | null = null
  try {
    if (run.action === 'implement' && (inPlace || land || !deliveryPhase()) ||
        resolving && delivery.worktree === PROJECT_CHECKOUT) {
      releaseProject = await lockDeliveryProject(REPO_ROOT, stoppingProject)
      if (!releaseProject || stoppingProject()) {
        releaseProject?.()
        await closeRun(sessionId, { status: 'stopped', code: null })
        return 1
      }
    }
    if ((resolving || run.action === 'implement' && (delivery?.worktree || land)) &&
        (!delivery || !verifiedDeliveryWorkspace(REPO_ROOT, delivery, codingLand ? undefined : run.cwd) ||
          codingLand && (run.cwd !== REPO_ROOT || spec.plan.cwd !== REPO_ROOT))) {
      throw new Error('The saved delivery workspace is unavailable.')
    }
    if (land && (!delivery || !completedImplementationSession(delivery) ||
        run.cardId !== null && (openQuestions(run.cardId) || !taskBuild(run.cardId, delivery.deliveryId) ||
          activeDelivery(run.cardId)?.deliveryId !== delivery.deliveryId))) {
      throw new Error(IMPLEMENT_BEFORE_LAND)
    }
    if (inPlace && land && !inPlaceLanding(delivery)) {
      throw new Error('The saved implementation commit could not be verified on the target branch.')
    }
    if (inPlace && !land) {
      implementationHead = headCommit()
      if (delivery.sessions[0] === sessionId && delivery.base !== implementationHead) {
        withStore(store => {
          const saved = store.deliveries.find(d => d.deliveryId === delivery.deliveryId)
          if (saved) saved.base = implementationHead ?? undefined
        })
      }
    }
  } catch (error) {
    await closeRun(sessionId, { status: 'error', code: null, error: error instanceof Error ? error.message : String(error) })
    releaseProject?.()
    return 1
  }

  let releaseIndex: (() => void) | null = null
  if (needsIndexLock(run.action)) {
    releaseIndex = await acquireIndexLock(stopping)
    if (!releaseIndex) {
      // Stopped while queued, or waited past all reason. Either way nothing spawned.
      if (!stopping()) await closeRun(sessionId, { status: 'interrupted', code: null })
      return 0
    }
  }
  const letGo = () => {
    if (releaseIndex) releaseIndex()
    releaseIndex = null
    releaseProject?.()
    releaseProject = undefined
  }

  if (stopping()) {
    letGo()
    return 0
  }

  // Save the stage before the agent touches the card, so anything reading the board
  // mid-run finds it already marked. The record keeps what was there, so the end of the run
  // can put it back.
  //
  // Two steps, because `patch` holds the run record's lock across its callback and the
  // board write is awaited: the record remembers the prior stage under the lock, and the
  // card is marked once the lock is back.
  let claim: CardClaim | undefined
  const claimed = patch(sessionId, (r) => {
    claim = claimCard(r)
  })
  const record = claimed ?? run
  // A sub-run leaves the board's bookkeeping to its parent (#1421): no card hold, no checks,
  // no landing and no follow-ups.
  const sub = record.action === 'sub'
  const retryFile = record.cloudExecution && !sub && process.env[RETRY_FILE_ENV]
  const budget = retryFile ? retryBudget(retryFile, record.retry?.attempt) : undefined
  if (claim) await setCardStatus(claim.cardId, claim.status)

  // The log is machine state like the record it belongs to, so a folder that refuses writes
  // costs this run its log and nothing else (#622) — the stream swallows what it cannot
  // write rather than throwing an error nothing here is listening for.
  fs.mkdirSync(SESSIONS_DIR, { recursive: true })
  const logFile = fs.createWriteStream(record.logPath, { flags: 'a' })
  logFile.on('error', () => {})
  // Beside the log, the run's structured events (#2059): what the agent did, from a source
  // that reports it, and every other line of the log as `log`.
  const eventsFile = fs.createWriteStream(eventsPathOf(sessionId), { flags: 'a' })
  eventsFile.on('error', () => {})
  let observeActivity = (_e: RunEvent) => {}
  const pendingOperations = new Set<string>()
  let hadEffects = false
  let submitted = record.submitted === true
  let saveContext = () => {}
  const event = (e: RunEvent) => {
    observeActivity(e)
    const hadPending = pendingOperations.size > 0
    if (e.kind === 'tool_call' && !isNonWritingWaitTool(e.data.title, e.data.kind)) {
      const mayWrite = !['read', 'search', 'fetch'].includes(e.data.kind)
      hadEffects ||= mayWrite
      if ((mayWrite || record.harness === 'antigravity') && !['completed', 'failed'].includes(e.data.status)) pendingOperations.add(e.data.toolCallId)
    }
    if ((e.kind === 'tool_call' || e.kind === 'tool_call_update') && ['completed', 'failed'].includes(e.data.status ?? '')) pendingOperations.delete(e.data.toolCallId)
    const newSubmission = !submitted && turnSubmitted(e)
    const operationsChanged = (record.cloudExecution || record.harness === 'antigravity') && hadPending !== (pendingOperations.size > 0)
    if (newSubmission || operationsChanged) patch(sessionId, run => {
      if (newSubmission) {
        run.submitted = true
        delete run.unsubmitted
      }
      if (operationsChanged) run.pendingWrites = pendingOperations.size > 0
    })
    submitted ||= newSubmission
    if (newSubmission) saveContext()
    eventsFile.write(`${JSON.stringify(e)}\n`)
  }
  const runtimeInfo = (): RetryRuntime => ({
    connector: record.harness,
    name: record.runtime ? (runtimeById(record.runtime)?.name ?? null) : null,
    model: peekRun(sessionId)?.model ?? record.model ?? null,
  })
  const log = {
    write(text: string) {
      logFile.write(text)
      if (text.trim()) event({ kind: 'log', data: { text } })
    },
    end: (closed?: () => void) => {
      eventsFile.end()
      logFile.end(closed)
    },
  }
  // Runtime notes precede the agent's output.
  for (const note of spec.notes ?? []) log.write(`[board] ${note}\n`)

  // The keys are read here and nowhere else: the plan on disk carries the command and the
  // agent's name, never a key, and this is the one moment one is needed.
  let active: ReturnType<typeof openPlan>
  try {
    active = openPlan(spec.plan, record.pictures)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.write(`[board] ${message}\n`)
    log.end()
    try {
      await closeRun(sessionId, { status: 'error', code: null, error: message })
    } finally {
      letGo()
    }
    return 1
  }
  if (active.startNote) log.write(`[board] ${active.startNote}\n`)
  const workDir = active.cwd ?? REPO_ROOT
  // Resume the recorded action, not another phase of the same delivery. A resume that could
  // only open a new session (#1321) brings the whole ask instead.
  const basePrompt = record.resumedFrom ? spec.prompt || resumePrompt(record.deliveryId, record.action, record.cardId ?? undefined) : spec.prompt
  const task = workspaceTask()
  const scope = task ?? 'board-' + contextFingerprint(KANBAN)
  const fromSession = record.continues?.resumeId ?? (carriesSession(record) ? active.resumeId : undefined)
  const previous = fromSession && !(taskFlow && record.continues?.fork)
    ? readRuntimeContext(scope, record.harness, fromSession) : undefined
  const project = runnerProject(KANBAN)
  const savedWorkspaceDir = deliveryCwd(delivery ?? {})
  const retryDiag = record.retry && carriesSession(record)
    ? record.failure
      ? retryContinuePrompt(record.failure, record.retry.attempt, record.retry.of)
      : [`Previous execution failed: ${record.retry.reason}`, recoveryPrompt].join('\n\n')
    : ''
  let paths: CachePaths
  let taskContext: ReturnType<typeof buildTaskContext> | undefined
  try {
    if (taskFlow) {
      const snapshot = readTaskSnapshot({
        action: taskFlow, board: KANBAN, project, task, number: record.cardId!,
        current: true, studioId: record.studio, studioPin: record.studioPin, deliveryId: record.deliveryId,
        transcript: spec.taskTurn?.transcript ?? spec.again?.carry?.transcript,
        notes: !record.resumedFrom || spec.taskTurn ? record.input : undefined,
      })
      if (!snapshot.card) throw new Error(`Cannot read card #${record.cardId}. Restore the card before retrying.`)
      taskContext = buildTaskContext(snapshot, promptCommand(KANBAN, workDir))
    }
    paths = taskContext?.env ?? cachePaths({ board: KANBAN, project, studio })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.write(`[board] ${message}\n`)
    log.end()
    try { await closeRun(sessionId, { status: 'error', code: null, error: message }) }
    finally { letGo() }
    return 1
  }

  const legacyBlocks = (prior: typeof previous): ContextBlock[] => {
    const studioRequest = {
      action: record.action,
      id: record.cardId ?? undefined,
      deliveryId: record.deliveryId,
      studio: record.studio,
    }
    const action = land ? 'land' : record.action
    const parsed = studio && parseStudioFile(studioName(studio.id), studioDefinitionSource(studio.files), 'STUDIO.md')
    const definition = parsed && 'def' in parsed ? parsed.def : undefined
    const studioBlocks = studio ? studioContextBlocks(studio, action, definition?.name ?? studio.name, KANBAN, project) : []
    const phase = deliveryPhase()
    const work = record.action === 'implement' && phase === 'implement'
    const studioRules = definition?.rules ?? delivery?.studio?.rules ?? ''
    const workRules = work && studioWorkflow(studioRules)
    const launchStudio = !land && (!work || !studioRules) && (spec.studioAtLaunch || record.resumedFrom)
      ? studioRulesBlock(studioRequest, !studio) : ''
    const reviewContext = taskReviewContext()
    const review = reviewContext?.review
    const studioPreviews = review?.preview_definitions?.length
      ? (deliveryFor(studioRequest)?.studio ?? studioFor(studioForRun(studioRequest)))?.previews
      : undefined
    const boundary = review ? reviewBoundary(review, reviewContext.assigned, studioPreviews,
      { phase: phase === 'resolve' ? 'implement' : action }) : ''
    const landRules = land && studioDelivery(studioRules)
    const landingContext = land ? [
      `Project folder: ${REPO_ROOT}. Saved workspace: ${savedWorkspaceDir}.`,
      landRules && `## Delivery\n\n${landRules}\n\nRead linked Studio files under $WILDCRANE_STUDIO_DIR.`,
    ].filter(Boolean).join('\n\n') : ''
    return [
      ['cache-paths', cachePathsText(paths, KANBAN, BOARD_STATE)],
      ['delivery-studio', (work || land) && studio ? 'Studio: ' + studio.name + '.' : ''],
      ...studioBlocks.filter(([key]) => !land && (key === 'studio' && !work || key === 'skills')),
      reviewBlock(boundary, reviewContext?.fingerprint, prior),
      studioBlocks.find(([key]) => key === 'config') ?? configurationBlock(''),
      ['inline-studio', launchStudio],
      ['work', workRules ? `## Workflow\n\n${workRules}\n\nRead linked Studio files under $WILDCRANE_STUDIO_DIR.` : ''],
      ['implement-workspace', work && delivery?.worktree ? `Saved workspace: ${savedWorkspaceDir}.` : ''],
      ['land', landingContext],
    ]
  }
  const contextFor = (prior: typeof previous) => {
    if (!taskContext) return contextUpdate(prior, legacyBlocks(prior))
    const guide = taskContext.blocks[0]!.key
    const changed = prior?.['task-guide'] !== guide
    const held = changed ? undefined : { ...prior }
    // The same text can be a new request. Send it on every turn that supplies it.
    if (held) delete held['task-notes']
    const context = applyPromptBlocks(taskContext.blocks, held, 'all-changes')
    context.sent['task-guide'] = guide
    return context
  }
  const context = contextFor(previous)
  const conflict = record.cloudExecution && record.cardId !== null
    ? conflictInstructions(pendingConflicts(KANBAN).filter(row => row.files.some(file => numberOfCard(file.path) === record.cardId)))
    : conflictPrompt(KANBAN)
  const diagnostics = [process.env.AI4KANBAN_SYNC_DIAGNOSTIC ?? '', retryDiag, conflict]
  const carried = taskFlow && taskFlow !== 'implement' && record.continues
    ? [
        record.continues.fork ? 'Follow the current task in this copy of an earlier discussion.' : 'This session previously refined the card.',
        'Follow the card as it reads now and re-read it before editing.',
      ].join(' ')
    : ''
  const rest = [discardedCardsPrompt(record.discardedCards)]
  const assemble = (base: string, parts: string[], carry = carried) =>
    [...diagnostics, ...(taskFlow ? [base, carry, ...parts] : [...parts, base]), ...rest].filter(Boolean).join('\n\n')
  let prompt = assemble(basePrompt, context.parts)
  let forkPending = !spec.plan.resumeId && !!spec.plan.forkSource

  // Cloud dispatches changes to the shared board independently of this task.
  const scansBoard = !sub && !(record.cloudExecution && (record.cardId !== null || record.action === 'review-dismissals'))
  const before = scansBoard ? markBoard() : new Map<number, string>()
  // The catalogue the context ring's window comes from (#675), pulled behind the run rather
  // than in front of it: this supervisor outlives the download, and a run must never wait on
  // a network the board doesn't need. Whatever is already on disk answers until it lands.
  void refreshCatalog()
  const restartBase = record.cardId !== null || record.retry?.launching ? undefined
    : record.continues && !record.continues.fork ? spec.prompt : undefined
  const freshContext = restartBase ? contextFor(undefined) : undefined
  const restart = restartBase && freshContext ? assemble(restartBase, freshContext.parts) : undefined
  let plan: HarnessPlan = active
  let child: ChildProcessByStdio<Writable | null, Readable, Readable> | undefined
  let agentStartedAt = Date.now()
  if (record.retry?.launching && !await executionHeld(executionOf())) {
    log.end()
    await closeRun(sessionId, { status: 'error', code: null, error: joinNotes(record.retry.reason, pauseLine('authorization')), retryPause: 'authorization', failure: record.failure })
    letGo()
    return 1
  }
  if (record.retry?.launching && peekRun(sessionId)?.stopping) {
    log.end()
    await closeRun(sessionId, { status: 'stopped', code: null })
    letGo()
    return 1
  }
  if (record.retry?.launching) {
    const nextAttempt = budget ? budget.take() : record.retry.attempt + 1
    if (nextAttempt === undefined || nextAttempt > MAX_RETRY_ATTEMPTS + 1) {
      log.end()
      await closeRun(sessionId, { status: 'error', code: null, error: joinNotes(record.retry.reason, pauseLine('limit')), retryPause: 'limit', failure: record.failure })
      letGo()
      return 1
    }
    patch(sessionId, (r) => {
      if (!r.retry?.launching) return
      r.retry.attempt = nextAttempt
      delete r.retry.launching
      if (r.harness === 'antigravity') delete r.failure
    })
    event({
      kind: 'retry',
      data: {
        state: 'retrying',
        source: record.failure?.source ?? 'runtime',
        runtime: runtimeInfo(),
        attempt: nextAttempt - 1,
        maxAttempts: record.retry.of,
        summary: record.failure?.summary ?? record.retry.reason,
        ...(record.failure?.detail ? { detail: record.failure.detail } : {}),
        ...(record.failure?.code ? { code: record.failure.code } : {}),
        sessionAction: record.resumedFrom ? 'resume' : 'reset_replay',
        at: new Date().toISOString(),
      },
    })
  }
  const completed = () => !!record.deliveryId && findDelivery(record.deliveryId)?.status === 'finished'
  const append = (str: string) => {
    if (plan.transport.structured) logFile.write(str)
    else log.write(str)
  }
  // Both ids are written into the record the first time the stream names them, and never
  // looked for again — every write takes the record's lock, and a run's output arrives in
  // hundreds of chunks.
  const bindStudioSession = (id: string | undefined) => {
    if (task && id && record.studioPin) saveStudioSession(task, id, record.studioPin)
  }
  let runtimeSession = resumeSessionId(record)
  let sent = context.sent
  let recordedSession: string | undefined
  saveContext = () => {
    if (!runtimeSession || runtimeSession === recordedSession || !Object.keys(sent).length) return
    saveRuntimeContext(scope, record.harness, runtimeSession, sent)
    recordedSession = runtimeSession
  }
  let sawResumeId = !!record.resumeId
  bindStudioSession(resumeSessionId(record))
  let sawModel = false
  const gotResumeId = (id: string | undefined, restarted = false) => {
    if (restarted || !sawResumeId) {
      sawResumeId = catchResumeId(sessionId, id, restarted)
      if (sawResumeId) {
        runtimeSession = id
        if (restarted && freshContext) sent = freshContext.sent
        bindStudioSession(id)
        if (submitted) saveContext()
      }
    }
  }
  const gotModel = (model: string | undefined) => {
    if (!sawModel) sawModel = catchModel(sessionId, model)
  }
  // How full the window is, written down again every time the reading moves (#675) — unlike
  // the two above, which are caught once. It is what makes a long run's ring climb while it
  // works.
  //
  // The reading only moves when a request comes back, and a run's output arrives in hundreds
  // of chunks that say nothing new — so a chunk that repeats the last reading stops here,
  // before the record is read or written. The exceptions are a window still unknown — where a
  // connector names none it comes from the model, and the model can arrive long after the
  // first reading does (OpenCode names one only once its stream has ended) — and one the
  // connector names late: Claude Code's arrives after its reading, and outranks the catalogue.
  let lastUsed = 0
  let lastLimit: number | undefined
  const gotContext = (reading: ContextWindow | undefined) => {
    if (reading?.used === undefined) return
    if (reading.used === lastUsed && lastLimit !== undefined && (reading.limit ?? lastLimit) === lastLimit) return
    lastUsed = reading.used
    // A connector's own window, or the catalogue's for the model this run named — so a run
    // with neither carries a reading with no window and draws no ring.
    const limit = reading.limit ?? contextLimit(record.harness, peekRun(sessionId)?.model)
    lastLimit = limit
    patch(sessionId, (r) => {
      r.context = { used: reading.used, limit }
    })
  }

  let spawnError: string | undefined
  let spawnFailure: ExecutionFailure | undefined
  let spawnWhy: RunReason | undefined
  const totals = reportsSessionTotal(record.harness)
  const carriedId = record.continues?.resumeId
  const totalFrom = !totals
    ? undefined
    : record.resumedFrom
      ? record.sessionCostFrom
      : carriedId
        ? record.sessionCostFrom ?? lastSessionTotal(carriedId, readRuns())
        : undefined

  return await new Promise<number>((resolve) => {
    // Whichever path gets here first wins and the rest are no-ops: the child's own close,
    // and the backstop below.
    let done = false
    let turn: HarnessTurnResult | undefined
    let timeoutFailure: ExecutionFailure | undefined
    let uncertainAtIdle = false
    let recordedProgress = 0
    let watchdog: ReturnType<typeof createIdleWatchdog> | undefined
    // How a wait between retry attempts is cut short (#525). Set only while one is going,
    // and it is what a stop reaches then: there is no child left to signal.
    let wakeUp: (() => void) | undefined
    const sleep = (ms: number): Promise<void> =>
      new Promise((wake) => {
        const t = setTimeout(() => {
          wakeUp = undefined
          wake()
        }, ms)
        wakeUp = () => {
          clearTimeout(t)
          wakeUp = undefined
          wake()
        }
      })
    const finish = async (code: number | null, wanted: boolean): Promise<void> => {
      if (done) return
      done = true
      let asked = wanted
      watchdog?.close()
      const silent = !!timeoutFailure
      // Its sub-runs end first, so what they leave is in the folder this close reads.
      const subRunsStopped = await stopSubRuns(sessionId)
      if (silent && !subRunsStopped) patch(sessionId, run => { run.cleanup = { status: 'unconfirmed' } })
      const taskCompleted = completed()
      if (taskCompleted || releaseProject || localImplement || record.harness === 'codex') {
        endChild()
        const mark = runMark(sessionId, agentStartedAt)
        const root = child?.pid ? { pid: child.pid, since: agentStartedAt } : undefined
        const isDown = () => !root || processesStopped(mark, root)
        const until = Date.now() + STOP_GRACE_MS + STOP_CLOSE_MS
        while (!isDown() && Date.now() < until) await sleep(100)
        if (!isDown()) {
          spawnError = 'The agent\'s background processes could not be confirmed stopped.'
          code = 1
        }
      }
      const endedAt = Date.now()
      if (child?.pid) patch(sessionId, (r) => { r.agentEndedAt = endedAt })
      // A run somebody ended exits non-zero — we killed it — but that is not a failure, so
      // the ask, not the code it died with, names the outcome.
      // An implementation may exit cleanly after recording that it cannot continue. The
      // blocker, not its shell code, makes that run unfinished and keeps the delivery ready
      // for Resume rather than landing incomplete work.
      const blocker = peekRun(sessionId)?.blocker
      // And the same for a CLI that reports a failure on its stream and still exits 0.
      // Only Claude Code does (harnesses/claude-code/stream.ts) — read after the flush above, so the
      // closing event is in. A run that failed this way must not close as done: its card
      // would advance and the refinements behind it would run on work that never happened.
      const held = peekRun(sessionId) ?? record
      const backgroundActive = !taskCompleted && (turn?.backgroundActive || !!plan.transport.background?.())
      const rendered = backgroundActive ? 'The agent exited with unfinished background tasks.' : undefined
      if (inPlace && !land && !taskCompleted) {
        try {
          const saved = recordImplementationCommit(delivery.deliveryId, sessionId, implementationHead)
          if (!saved && code === 0 && deliveryPhase() === 'implement' &&
              !openQuestions(delivery.cardId)) {
            spawnError = 'Commit the task changes on the saved target branch before finishing implementation.'
            spawnFailure = makeFailure('validation', spawnError, { code: 'implementation_commit_missing' })
            code = 1
          }
        } catch (error) {
          spawnError = error instanceof Error ? error.message : String(error)
          code = 1
        }
      }
      const unfinishedSubRuns = record.action === 'implement' && !land && !subRunsStopped
      const said = timeoutFailure?.summary ?? spawnError ?? turn?.error ?? rendered ??
        (unfinishedSubRuns ? 'Implementation sub-runs could not be confirmed stopped.' : undefined)
      const failed = code !== 0 || turn?.ok === false || !!rendered || silent || !!blocker || unfinishedSubRuns
      const failure: ExecutionFailure | undefined = failed && !asked
        ? timeoutFailure ?? spawnFailure ?? turn?.failure
          ?? (!blocker ? held.validationFailure : undefined)
          ?? makeFailure('runtime', said ?? blocker?.cause ?? `Agent exited with code ${code}.`, {
            code: blocker ? 'execution_blocked' : 'execution_failed',
            detail: said ?? blocker?.cause ?? `Agent exited with code ${code}.`,
          })
        : undefined
      const result = turn?.result
      let retryPause: RetryPause | undefined
      let retrying = false
      let resumeDiagnostic: string | undefined
      let retryHistory: RetryRecord[] | undefined = held.retryHistory ? [...held.retryHistory] : undefined
      let sessionAction: SessionAction | undefined
      let unsubmitted = false
      if (failure && !sub && !taskCompleted) {
        const attempt = Math.max(held.retry?.attempt ?? 1, budget?.attempt() ?? 1)
        const missingSession = isSessionMissingFailure(failure)
        const mark = runMark(sessionId, agentStartedAt)
        const root = child?.pid ? { pid: child.pid, since: agentStartedAt } : undefined
        const stopped = () => processesStopped(mark, root)
        const until = Date.now() + STOP_GRACE_MS + STOP_CLOSE_MS
        while (!stopped() && Date.now() < until) await sleep(100)
        const isStopped = stopped()
        const session = plan.transport.structured && !spawnFailure && !missingSession ? resumeSessionId(held) : undefined
        const subRunUnconfirmed = readRuns().some(r => r.parentId === sessionId && (r.pendingWrites || r.cleanup?.status === 'unconfirmed'))
        const unconfirmedCleanup = pendingOperations.size > 0 || !subRunsStopped || subRunUnconfirmed || !!blocker
          || backgroundActive || turn?.cleanup?.status === 'unconfirmed'
          || (silent && (uncertainAtIdle || plan.idleRecovery && turn?.cleanup?.status !== 'confirmed'))
        const tracksSubmission = plan.transport.promptInput === 'protocol'
          || (!requiresOriginalSession(record.harness) && plan.transport.structured)
        unsubmitted = !land && !silent && isStopped && !unconfirmedCleanup && !pendingOperations.size
          && !submitted && !hadEffects && !held.result
          && (held.unspawned === true || tracksSubmission)
        const canResetReplay = unsubmitted && !carriesSession(record)
          && !(requiresOriginalSession(record.harness) && missingSession)
        const recovery = missingSession
          ? (canResetReplay ? 'replay' : 'unsafe')
          : canResetReplay
            ? 'replay'
            : agentRecovery({
                stopped: isStopped,
                session,
                replayable: canResetReplay,
                unconfirmedCleanup,
              })
        sessionAction = recovery === 'unsafe' ? 'pause_unsafe' : recovery === 'replay' ? 'reset_replay' : 'resume'
        const failedAttempt = retryRecord(failure, attempt, runtimeInfo(), sessionAction)
        retryHistory = [...(retryHistory ?? []), failedAttempt]
        if (recovery === 'unsafe') {
          retryPause = 'unsafe'
          resumeDiagnostic = resumeBlocked({ stopped: isStopped, session, unconfirmedCleanup })
          if (resumeDiagnostic) {
            const text = `[recovery] ${resumeDiagnostic} Saved work was preserved.`
            log.write(`\n${text}\n`)
            event({ kind: 'log', data: { text } })
          }
        } else {
          const decision = planRetry(failure, attempt, Date.now(), retryBackoff, !!held.cloudExecution, record.harness)
          if ('pause' in decision) {
            retryPause = decision.pause
          } else {
            const pending = { ...decision.plan, sessionAction }
            patch(sessionId, r => {
              r.failure = failure
              r.error = said ?? failure.summary
              r.retryHistory = retryHistory
              if (unsubmitted) r.unsubmitted = true
              if (sessionAction === 'reset_replay') {
                r.resumeId = undefined
                if (!unsubmitted) r.unspawned = true
              }
              r.retry = { attempt, of: pending.of, reason: failure.summary, at: pending.at, since: held.retry?.since ?? held.startedAt, pending }
            })
            event({
              kind: 'retry',
              data: {
                state: 'waiting',
                source: failure.source,
                runtime: runtimeInfo(),
                attempt,
                maxAttempts: pending.of,
                summary: failure.summary,
                ...(failure.detail ? { detail: failure.detail } : {}),
                ...(failure.code ? { code: failure.code } : {}),
                nextRetryAt: new Date(pending.at).toISOString(),
                sessionAction,
                at: failedAttempt.at,
              },
            })
            log.write(`\n[board] ${retryLine(pending, attempt)}\n`)
            if (!stoppedByUser()) {
              const stopped = new Promise<void>(resolve => { wakeUp = resolve })
              await waitForRetry(pending.at, stopped)
              wakeUp = undefined
            }
            retrying = true
          }
        }
        if (retryPause && !stoppedByUser()) {
          const pause = retryPause
          if (record.harness === 'antigravity') patch(sessionId, r => {
            r.failure = failure
            r.retryPause = pause
            r.error = joinNotes(failure.summary, resumeDiagnostic ?? pauseLine(pause))
            r.retryHistory = retryHistory
            if (unsubmitted) r.unsubmitted = true
            if (sessionAction === 'reset_replay') r.resumeId = undefined
            if (r.retry) delete r.retry.pending
          })
          event({
            kind: 'retry',
            data: {
              state: 'paused',
              source: failure.source,
              runtime: runtimeInfo(),
              attempt,
              maxAttempts: held.retry?.of ?? MAX_RETRY_ATTEMPTS,
              summary: failure.summary,
              ...(failure.detail ? { detail: failure.detail } : {}),
              ...(failure.code ? { code: failure.code } : {}),
              sessionAction,
              at: failedAttempt.at,
            },
          })
        }
      } else if (asked && !sub && !taskCompleted) {
        const mark = runMark(sessionId, agentStartedAt)
        const root = child?.pid ? { pid: child.pid, since: agentStartedAt } : undefined
        const isStopped = processesStopped(mark, root)
        const subRunUnconfirmed = readRuns().some(r => r.parentId === sessionId && (r.pendingWrites || r.cleanup?.status === 'unconfirmed'))
        const unconfirmedCleanup = pendingOperations.size > 0 || !subRunsStopped || subRunUnconfirmed || !!blocker
          || backgroundActive || turn?.cleanup?.status === 'unconfirmed'
        unsubmitted = !land && !silent && isStopped && !unconfirmedCleanup && !submitted && !hadEffects && !held.result
          && (held.unspawned === true || plan.transport.promptInput === 'protocol')
      }
      asked ||= stoppedByUser()
      retrying &&= !asked
      const error = asked ? undefined : joinNotes(said ?? failure?.summary, resumeDiagnostic ?? (retryPause ? pauseLine(retryPause) : undefined))
      const status: RunStatus = asked ? 'stopped' : failed || code !== 0 ? 'error' : 'done'
      if (status === 'done' && !sub && retryHistory?.length) {
        const lastRetry = retryHistory[retryHistory.length - 1]!
        event({
          kind: 'retry',
          data: {
            state: 'recovered',
            source: lastRetry.source,
            runtime: runtimeInfo(),
            attempt: Math.max(1, (held.retry?.attempt ?? retryHistory.length + 1) - 1),
            maxAttempts: held.retry?.of ?? MAX_RETRY_ATTEMPTS,
            summary: lastRetry.summary,
            ...(lastRetry.code ? { code: lastRetry.code } : {}),
            at: new Date().toISOString(),
          },
        })
      }
      const sessionTotal = turn?.sessionCostUsd
      if (status === 'done') saveContext()
      const totalCost = turn?.costUsd
      const usage = turn?.usage
      gotContext(turn?.context)
      if (!sub) cleanupDiscardedCards(sessionId)
      const changed = scansBoard ? claimChanges(before, sessionId).filter((id) => !peekRun(sessionId)?.discardedCards?.some((c) => c.id === id)) : []
      const original = before
      // The log is closed here and not before it, so what the board had to say about the run
      // sits with the agent's output rather than after the marker that ends it.
      //
      // Stamp the elapsed time through the same stream (not an append after the stream is
      // closed, which would race its pending flush), and hand the same instant to the
      // record so the file and the record agree.
      logFile.write(durationLine(endedAt - record.startedAt))
      if (totalCost !== undefined) logFile.write(costLine(totalCost))
      if (usage) logFile.write(usageLine(usage))
      const model = peekRun(sessionId)?.model
      if (model) logFile.write(modelLine(model))
      // The final message goes to the log behind a marker line, so the file alone is the
      // complete durable record and a later read can split events from message again.
      if (result) logFile.write(`\n${RESULT_MARKER}\n${result}\n`)
      await new Promise<void>((closed) => log.end(closed))

      patch(sessionId, (r) => {
        if (harnessByName(record.harness)?.contextFromResult && submitted && turn && !turn.context) delete r.context
        if (totalCost !== undefined) r.costUsd = totalCost
        r.costSource = turn?.costSource
        r.costIncomplete = turn?.costIncomplete || undefined
        if (sessionTotal !== undefined) r.sessionCostUsd = sessionTotal
        if (typeof totalFrom === 'number') r.sessionCostFrom = totalFrom
        if (usage) r.usage = usage
        if (result) r.result = result
      })
      // The refines themselves are only for a run that finished. One that failed or was
      // ended left the board half-written, and a refine of half a card is a refine you throw
      // away.
      //
      // Worked out BEFORE the record closes, so anything watching for the run to end sees
      // the note it ended with rather than catching the record a beat too early.
      const settled = status === 'done' && !sub ? settleBoard(record, changed, original) : null
      const note = status === 'done' ? settled?.stalled : undefined
      const noteWhy: RunReason[] = status === 'done' ? settled?.stalledWhy ?? [] : []
      // Only what the board said in its own words has a kind; an agent's own error has none,
      // and a screen shows nothing for it (#1241).
      const errorWhy: RunReason[] = [
        ...(spawnWhy ? [spawnWhy] : []),
        ...(!asked && silent ? [{ kind: 'silent' as const, args: { n: String(plan.idleTimeoutMs / 60_000) } }] : []),
      ]
      if (sub) {
        await closeRun(sessionId, {
          status,
          ok: asked ? undefined : status === 'done',
          code: asked ? null : code,
          error,
          failure,
          errorWhy,
          endedAt,
        })
        finishWatch(status === 'done' ? 0 : 1)
        return
      }
      await closeRun(sessionId, {
        status,
        // `ok` stays unset on a stopped run, as it does on one that was cut off: it
        // neither passed nor failed, it was ended.
        ok: asked ? undefined : status === 'done',
        code: asked ? null : code,
        // What went wrong, in whoever's words know: ours when the command wouldn't start or
        // when it went quiet, the agent's own when the conversation ended badly or its
        // stream said so. That cause leads; a card it left half-written follows.
        error,
        failure,
        retryPause,
        retryHistory,
        unsubmitted: unsubmitted || undefined,
        note,
        errorWhy,
        noteWhy,
        endedAt,
      })
      if (codingLand && record.deliveryId && record.cardId !== null && completed() && !asked) {
        const warning = subRunsStopped && !spawnError
          ? cleanupCodingWorkspace(record.deliveryId, record.cardId)
          : `Archive confirmed. Cleanup deferred for ${savedWorkspaceDir} because delivery processes may still be active.`
        if (warning) patch(sessionId, r => { r.result = joinNotes(r.result, warning) })
      }
      letGo()
      if (localImplement && status === 'done' && subRunsStopped && !taskCompleted && record.deliveryId &&
          record.cardId !== null && !openQuestions(record.cardId)) {
        const owner = peekRun(sessionId)
        const active = findDelivery(record.deliveryId)
        if (owner && active?.status === 'active' && completedImplementationSession(active) === sessionId) {
          const continuation = resumeSessionId(owner)
          let diagnostic = 'The original Implement session is unavailable.'
          if (continuation) {
            process.env[DELIVERY_PHASE_ENV] = 'land'
            try {
              const started = await startRun({ action: 'implement', id: record.cardId, deliveryId: record.deliveryId,
                studio: record.studio, runtime: record.runtime, carry: { resumeId: continuation, landFrom: owner.sessionId, costFrom: owner.sessionCostUsd } })
              diagnostic = 'error' in started ? started.error : started.spawned ? '' : 'Could not start the Land run watcher.'
            } catch (error) {
              diagnostic = error instanceof Error ? error.message : String(error)
            } finally { process.env[DELIVERY_PHASE_ENV] = 'implement' }
          }
          if (diagnostic) patch(sessionId, r => { r.note = joinNotes(r.note, diagnostic) })
        }
      }
      if (retrying) {
        const next = await resume(sessionId, { automatic: true })
        if ('error' in next) patch(sessionId, (r) => {
          if (r.retry) delete r.retry.pending
          r.error = joinNotes(r.error, `Could not try again: ${next.error}`)
          r.errorWhy = [...r.errorWhy ?? [], { kind: 'retryUnstarted', refusals: [next] }]
        })
      }
      if (!land && !requiresOriginalSession(record.harness) && status === 'error' && failure?.code === 'session_not_found' && spec.missingSessionRecovery &&
          record.deliveryId && !submitted && !hadEffects && subRunsStopped && !stoppedByUser()) {
        const next = await resume(sessionId, { deliveryId: record.deliveryId, exact: true, notes: spec.missingSessionRecovery.notes })
        if ('error' in next) patch(sessionId, r => { r.error = joinNotes(r.error, next.error) })
      }
      // And the proposer's queue (#534, #1467): every card that reached the archive while this
      // run was up — the one it archived itself, the one its landing completed, a group closed
      // by either. `before` is the board as it stood at the spawn, which is the only record of
      // what was still open then. The board's timer starts the reflection (#1475).
      if (status === 'done') queueCompleted(before.keys())
      if (status === 'done') await followUp(record, settled?.runs ?? [])
      finishWatch(status === 'done' ? 0 : 1)
    }

    // Ending the command ourselves — a stop asked, the silence window ran out, or the
    // conversation is over. It gets a moment to end on its own, then it is killed, and the
    // commands it started go with it (#1302, #1499).
    let ending = false
    const endChild = () => {
      if (ending || !child) return
      ending = true
      try {
        child.stdin?.end()
      } catch {
        // already gone
      }
      endAgent(child, runMark(sessionId), STOP_GRACE_MS)
    }

    // Putting the command down and declaring the run over whether or not its pipes come
    // with it. Both endings take this path: a stop, and the silence window running out.
    //
    // Declaring it is not belt and braces. The child's `close` waits on the output PIPE,
    // not on the process: a tool the agent left behind inherits that pipe and can hold it
    // open long after the agent itself is gone, which would leave the run reading as
    // running and its card locked for good.
    const giveUp = (asked: boolean) => {
      endChild()
      after(STOP_GRACE_MS + STOP_CLOSE_MS, () => {
        if (done) return
        // Nothing else is waiting on this process, and something is still holding a pipe
        // open — so leave rather than sit here for as long as it does. The ending path
        // writes the board, so it is awaited first: exiting on the same tick would drop
        // the card's stage, a stopped run's question, and the delivery's next run. The
        // second timer is the bound — a landing that hangs cannot hold the process open.
        after(STOP_FINISH_MS, () => process.exit(0))
        cancellation.abort()
        after(0, () => void finish(null, asked).finally(() => process.exit(0)))
      })
    }

    const cancellation = new AbortController()
    let stopped = false
    const stoppedByUser = () => stopped || peekRun(sessionId)?.stopping === true
    const askToStop = () => {
      if (stopped) return
      stopped = true
      watchdog?.close()
      if (plan.transport.promptInput === 'protocol' || plan.transport.prepareEnv) cancellation.abort()
      // Waiting between retry attempts (#525): there is no child to signal, so the wait is
      // cut short and the close it was holding open carries on as a stop.
      if (wakeUp) {
        wakeUp()
        return
      }
      if (done) return
      giveUp(true)
    }
    const finishWatch = (code: number) => {
      process.off('SIGTERM', askToStop)
      process.off('SIGINT', askToStop)
      resolve(code)
    }
    process.on('SIGTERM', askToStop)
    process.on('SIGINT', askToStop)

    const startAttempt = async (): Promise<void> => {
      const attempt = plan
      const { command: cmd, args } = promptInput(attempt, prompt)
      const stdio: [StdioNull | StdioPipe, StdioPipe, StdioPipe] = [
        attempt.transport.promptInput === 'argument' ? 'ignore' : 'pipe', 'pipe', 'pipe',
      ]
      try {
        let env = runEnv({
          ...attempt.env, ...cacheEnv(paths), [DELIVERY_PHASE_ENV]: deliveryPhase(),
          ...(taskFlow === 'implement' && record.deliveryId ? { [DELIVERY_ID_ENV]: record.deliveryId } : {}),
        }, sessionId)
        if (attempt.transport.prepareEnv) {
          env = await attempt.transport.prepareEnv(env, workDir, text => log.write(text), cancellation.signal)
          if (done) return
          if (stoppedByUser()) return finish(null, true)
        }
        const start = () => spawnPrepared(cmd, args, {
          cwd: workDir, env,
          shell: false, stdio,
        }, attempt.prepare) as NonNullable<typeof child>
        child = attempt.harness === 'opencode'
          ? await spawnOpenCode(start, env, workDir, cancellation.signal)
          : start()
      } catch (error) {
        patch(sessionId, r => { r.unspawned = true })
        spawnFailure = executionFailure(error)
        spawnError = spawnFailure.summary
        await finish(null, stoppedByUser())
        return
      }
      const proc = child!
      const since = agentStartedAt = Date.now()
      if (proc.pid) patch(sessionId, r => {
        r.agentPid = proc.pid
        r.agentStartedAt = since
      })
      proc.on('error', err => {
        spawnFailure = executionFailure(err)
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
        spawnError = missing ? `${cmd} isn't installed, or isn't on this run's PATH. Install it with: ${active.install}` : String(err)
        spawnWhy = missing ? { kind: 'notInstalled', args: { cmd, install: active.install } } : undefined
        if (!proc.pid) patch(sessionId, r => { r.unspawned = true })
        log.write(`\n[error] ${spawnError}`)
      })
      proc.once('exit', () => {
        if (!ending) killMarked(runMark(sessionId), proc.pid ? { pid: proc.pid, since } : undefined)
      })
      const idle = new AbortController()
      const attemptWatch = watchdog = createIdleWatchdog(() => {
        if (done || stoppedByUser()) return
        const failure = timeoutFailure = idleFailure(attempt.idleTimeoutMs)
        log.write(`\n[board] ${failure.summary}\n`)
        uncertainAtIdle = pendingOperations.size > 0
        patch(sessionId, run => {
          run.failure = failure
          if (attempt.idleRecovery || uncertainAtIdle) run.cleanup = { status: 'unconfirmed' }
        })
        if (attempt.idleRecovery) idle.abort(failure)
        else { if (attempt.transport.promptInput === 'protocol') cancellation.abort(); giveUp(false) }
      }, {
        milliseconds: attempt.idleTimeoutMs,
        onProgress: record.parentId ? at => {
          if (at - recordedProgress < 1000) return
          recordedProgress = at
          patch(sessionId, run => { run.lastProgressAt = at })
        } : undefined,
        childProgress: () => readRuns().reduce((latest, run) =>
          run.parentId === sessionId ? Math.max(latest, run.lastProgressAt ?? 0) : latest, 0),
        activeCommand: record.action === 'implement' && !land ? () => attempt.transport.activeCommand?.() ?? false : undefined,
      })
      observeActivity = attemptWatch.event
      const end = await executeHarnessTurn(attempt, {
        child: proc, prompt, cwd: workDir, restartPrompt: restart,
        resumeId: carriesSession(record) ? record.resumeId : undefined,
        signal: cancellation.signal, idleSignal: idle.signal, completed,
        onLog: append, onStderr: log.write, onEvent: event, onSession: gotResumeId,
        onModel: gotModel, onContext: gotContext, onActivity: attemptWatch.touch,
        onTerminalFailure: () => { attemptWatch.close(); giveUp(false) },
      }, { previousSessionCostUsd: totalFrom })
      attemptWatch.close()
      if (done) return
      if (end.canFallback && attempt.fallback && (!forkPending || spec.again) &&
          !spawnFailure && !submitted && !hadEffects && !timeoutFailure && !stoppedByUser()) {
        endChild()
        const root = proc.pid ? { pid: proc.pid, since } : undefined
        const stopped = () => !root || processesStopped(runMark(sessionId, since), root)
        const until = Date.now() + STOP_GRACE_MS + STOP_CLOSE_MS
        while (!stopped() && Date.now() < until && !stoppedByUser()) await sleep(100)
        if (!done && !stoppedByUser() && stopped()) {
          try {
            plan = attempt.fallback()
            if (forkPending && spec.again) {
              const fresh = contextFor(undefined)
              prompt = assemble(taskFlow ? '' : buildRun({ ...spec.again, runtime: record.runtime }, workDir), fresh.parts, '')
              sent = fresh.sent
              forkPending = false
              log.write(`[board] ${end.error} Starting a fresh session with the task context.\n`)
            }
          } catch (error) {
            spawnFailure = executionFailure(error)
            spawnError = spawnFailure.summary
            turn = end
            await finish(1, false)
            return
          }
          runtimeSession = plan.resumeId ?? undefined
          sawResumeId = !!runtimeSession
          sawModel = false
          patch(sessionId, r => {
            r.resumeId = runtimeSession
            if (spec.plan.forkSource) delete r.continues
            if (r.model !== record.model) r.model = record.model
          })
          if (plan.startNote) log.write(`[board] ${plan.startNote}\n`)
          ending = false
          return startAttempt()
        }
      }
      if (done) return
      turn = end
      if (antigravityProviderFailure(end.failure) && !stoppedByUser() && !timeoutFailure) {
        patch(sessionId, r => {
          r.failure = end.failure
          r.error = end.error
          r.usage = end.usage
          r.costUsd = end.costUsd
          r.costIncomplete = end.costIncomplete
          r.costSource = end.costSource
          r.context = end.context
        })
      }
      if (end.cleanup) patch(sessionId, r => {
        r.cleanup = uncertainAtIdle || timeoutFailure && pendingOperations.size ? { ...end.cleanup!, status: 'unconfirmed' } : end.cleanup
      })
      if (plan.transport.promptInput === 'protocol') endChild()
      await finish(end.code !== undefined ? end.code : end.ok ? 0 : 1, stoppedByUser())
    }
    void startAttempt()

  })
}

const joinNotes = (...parts: (string | null | undefined)[]): string | undefined =>
  parts.filter(Boolean).join('\n\n') || undefined

// The refinement sessions this run leaves behind, worked out but not started, plus
// `stalled` — a refinement loop that ended with its card unsettled (agent/refine.ts). The
// pass's own call on the status stands: nothing out here has read the card.
function settleBoard(
  run: RunRecord,
  changed: readonly number[],
  before: BoardMarks,
): RefinementFollowUp | null {
  try {
    return refinementRunsAfter(run, changed, before)
  } catch {
    // an unreadable board — the run it followed is done either way
    return null
  }
}

// What follows this run: the refinements it requested, and
// refinement on each card it wrote, changed, or set free. Each one is an ordinary run of its
// own, so it shows in the panel with its own log and can be stopped.
//
// Every one joins this run's flow, so the panel shows one job with its sessions on a
// timeline rather than a scatter of unrelated rows.
//
// What was asked for by name goes first — a refine nobody asked for was inferred.
//
// A refusal is not worth reporting: the only one that comes up is a card that already has a
// run on it, and that run is doing more than this one would have. Nothing here can fail the
// run that just ended — it is over.
async function followUp(
  run: RunRecord,
  runs: AgentRequest[],
): Promise<void> {
  const { sessionId, flowId } = run
  // A request that already names its flow keeps it — a refinement pass carries its loop's
  // id, and that loop is this flow anyway.
  const join = (req: AgentRequest): AgentRequest =>
    req.flowId || !flowId ? req : { ...req, flowId }
  try {
    const allowed = refinementScope(run)
    const asked = refineRunsAfter(readRefineAsks(sessionId))
    for (const req of asked) {
      if (allowed(req.id)) await startRun(join(req))
    }
    clearAsks(sessionId)
    for (const req of runs) if (allowed(req.id)) await startRun(join(req))
  } catch {
    // a spawn that wouldn't — the run it followed is done either way
  }
}

// setTimeout that can't hold this process open on its own.
function after(ms: number, fn: () => void): void {
  const t = setTimeout(fn, ms)
  if (typeof t.unref === 'function') t.unref()
}

// An agent that mints its own session id reports it out of its output stream, so the id
// shows up partway through the run. Save it the moment it does — a stop or a crash a
// second later would otherwise leave a run with no way to continue it. First one wins: an
// agent that names its id more than once is still one conversation.
//
// `restarted` is the one exception: a session opened because the resumed one was gone is a
// DIFFERENT conversation, and the id the run is holding no longer resolves — so it is
// written over, or every resume after this one would reseed from scratch again (#395).
function catchResumeId(sessionId: string, id: string | undefined, restarted = false): boolean {
  if (!id) return false
  patch(sessionId, (r) => {
    if (restarted || !r.resumeId) r.resumeId = id
  })
  return true
}

// The model the agent named for this run, taken the instant its output says one — the
// opening banner, seconds in — so a live run can show what it is working with instead of
// waiting for the end.
function catchModel(sessionId: string, model: string | undefined): boolean {
  if (!model) return false
  patch(sessionId, (r) => {
    if (!r.model) r.model = model
  })
  return true
}
