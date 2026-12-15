import { DELIVERY_ID_ENV, deliveryPhase } from './env'
import { idleStopConfirmed, stoppedCleanupConfirmed } from './harnesses/shared/cleanup'
import { verifyCodexStopState, type CodexStopVerification, type CodexVerifyInput } from './harnesses/codex/verify'
import { ExecutionError } from './harnesses/shared/failures'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { agentRecovery, antigravityProviderFailure, isSessionMissingFailure, pauseLine, recoveryPrompt, RETRY_FILE_ENV, resumeBlocked, retryContinuePrompt } from './retry'
import { addUsage } from './harnesses/shared/usage'
import { workspaceTask } from '../cloud/tasks'
import { activeStudioPin, missingStudioVersion, readStudioSession, readVersion } from './cloud-studios'
import { executionHeld, executionOf, WRONG_TASK, type CloudExecution } from '../cloud/execution'

import { boardCardIds, cardFile, locate, locateArchived } from '../cards'
import { parseFrontmatter } from '../frontmatter'
import { setCardStatusOn } from '../board/local'
// pidAlive lives with the lock, which needs the same question answered about whoever holds it.
import { pidAlive, withBoardLock } from '../lock'
import { warn } from '../io'
import { planFromText, planTitle, readPlan } from '../plans'
import { reportBoardNumbers, reportRun } from '../machine/usage'
import { customAgentsOn, isCustomAgent } from '../agents/roster'
import { SKILL_VERSION } from '../../version'
import { INDEX_LOCK, REPO_ROOT, SESSIONS_DIR } from '../paths'
import {
  activeDelivery,
  activeIn,
  activateDelivery,
  cardAudits,
  endedDelivery,
  findDelivery,
  joinDelivery,
  openQuestions,
  pendingDeliveryRun,
  completedImplementationSession,
  IMPLEMENT_BEFORE_LAND,
  taskBuild,
  resumableDelivery,
  resumeRecord,
  resumeRefusal,
  settleDelivery,
  settleOrphanedDeliveries,
  syncAudit,
  writeAudit,
} from './deliveries'
import { readApprovedRequirements } from './approved-requirements'
import { DELIVERY_FLOWS } from './flows'
import { deliveryCwd, prepareDelivery, type DeliveryStart } from './commit-mode'
import { PROJECT_CHECKOUT, verifiedDeliveryWorkspace, verifiedWorkspace } from './delivery-workspace'
import { inPlaceLanding } from './delivery-archive'
import { reportsSessionTotal } from './own-cost'
import { durationLine, pruneLogs, readLogTail, splitLog } from './log'
import { adoptsSessionId, harnessLabel, onOwnEndpoint, planFork, planResume, planRun, resumesUnder, shipsHarness, type RunPlan } from './resolve'
import { moveRunPictures } from './pictures'
import { buildRun, compactTaskPrompt, restartPrompt, RESUME_PROMPT, resumePrompt } from './prompts'
import { agentForRun, studioForRun } from './runner'
import { isCodingStudio } from '../shared/board-files'
import { killMarked, killTreeOnWindows, killUnderOnWindows, probeProcesses, processesStopped, runMark } from './stop'
import { readRuntimes, runRuntimeById } from './runtimes'
import { dropReflected, stampMemoryPrune, stampMemoryReview, stampProjectDescription } from './settings'
import { creationOf, eventsPathOf, logPathOf, noteRefineTried, readRuns, readStore, runIsLive, withRuns, withStore, type Store } from './store'
import { withCreationLock } from './creation-lock'
import { creationRefusal } from '../view/rules'
import { holdsCard, isRetired, refusal, retiredStudioRun } from './types'
import type {
  AgentAction,
  AgentRequest,
  AgentSession,
  DeliveryRecord,
  DirectBuild,
  RefineAsk,
  RunReason,
  RunRecord,
  RunRefusal,
  RunRefusalKind,
  RefusalArgs,
  RunStatus,
  RunView,
} from './types'

export { logPathOf, readAction, readRuns, withRuns } from './store'

const SINGLETON_ACTIONS = new Set<AgentAction>([
  'prune-memory',
  'review-memory',
  'review-dismissals',
  'describe-project',
  'reflect',
])

// Past-tense verb for the "already running" refusal, e.g. "#5 is already being
// implemented".
const VERB: Record<AgentAction, string> = {
  implement: 'implemented',
  run: 'run',
  reject: 'rejected',
  archive: 'archived',
  edit: 'edited',
  propose: 'proposed',
  clarify: 'clarified',
  resolve: 'resolved',
  approve: 'approved',
  writing: 'rewritten',
  gate: 'judged',
  decide: 'decided',
  'plan-release': 'planned',
  'prune-memory': 'pruned',
  'review-memory': 'reviewed for memory',
  'review-dismissals': 'reviewed for task removals',
  'describe-project': 'described',
  reflect: 'reflected on',
  triage: 'sorted',
  'triage-sort': 'sorted',
  spec: 'specified',
  changelog: 'written up',
  review: 'reviewed',
  hook: 'worked on by a hook',
  scheduled: 'run on its schedule',
  sub: 'worked on by a sub-run',
  unstick: 'settled',
}

// The refusal a one-at-a-time action gets when one of its own is already going, where the
// "a task is already being …" sentence doesn't fit.
const SINGLETON_BUSY: Partial<Record<AgentAction, string>> = {
  'prune-memory': 'the memory is already being pruned',
  'review-memory': 'the conversations are already being reviewed',
  'review-dismissals': 'the task removals are already being reviewed',
  'describe-project': 'the project is already being described',
  reflect: 'finished tasks are already being reviewed',
}

// A run's action maps to the saved stage it puts the card in while it goes. Only a
// delivery's own runs set one — the rest either refine the card or touch no resting
// card.
const RUN_STATUS: Partial<Record<AgentAction, string>> = {
  implement: 'implementing',
  hook: 'implementing',
}

/** Everything a watcher needs to start the run it was handed. Written beside the log so
 *  the command that starts a run and the process that runs it are not the same process. */
export interface RunSpec {
  sessionId: string
  studioAtLaunch?: boolean
  missingSessionRecovery?: { notes?: string }
  plan: RunPlan
  prompt: string
  taskTurn?: { transcript?: string }
  /** What the board owes this run's log before the agent's own output — a spec agent's
   *  setting that had to fall back, and nothing else today. The watcher writes them out as
   *  it opens the log, so the reason is above the work it changed. */
  notes?: string[]
  /** On a planning run that carried a session on (#1304): the ask to start again in a new
   *  session, should that one turn out to be gone. */
  again?: AgentRequest
}

export interface StartResult {
  ok: boolean
  sessionId?: string
  error?: string
  reason?: RunRefusalKind
  args?: RefusalArgs
}

// ---- the run's own files ---------------------------------------------------

const specPathOf = (sessionId: string): string => path.join(SESSIONS_DIR, `${sessionId}.plan.json`)
// Refinements a run asked its watcher to start.
const asksPathOf = (sessionId: string): string => path.join(SESSIONS_DIR, `${sessionId}.asks.json`)

// ---- what is still alive ---------------------------------------------------

function reap(runs: RunRecord[], reaped: RunRecord[] = [], restore: RunRecord[] = [], matches?: (run: RunRecord) => boolean): boolean {
  let changed = false
  const now = Date.now()
  for (const r of runs) {
    // `runIsLive` gives a run with no pid yet its PENDING_MS — the command that started it
    // hasn't spawned the watcher. Past that, nothing is ever going to report on it.
    if (r.status !== 'running' || matches && !matches(r) || runIsLive(r)) continue
    const failedAntigravity = r.harness === 'antigravity' && (r.retryPause || antigravityProviderFailure(r.failure))
    r.status = r.stopping ? 'stopped' : failedAntigravity ? 'error' : 'interrupted'
    r.code = r.status === 'error' ? 1 : null
    if (r.status === 'error') r.retryPause ??= 'manual'
    if ((r.status === 'stopped' || failedAntigravity) && r.retry) delete r.retry.pending
    if (r.retry?.launching) {
      r.retryPause = 'unsafe'
      r.error = [r.retry.reason, pauseLine('unsafe')].filter(Boolean).join('\n')
    }
    // Its watcher is gone, so nothing else will end what its agent started (#1302).
    if (r.pid) killMarked(runMark(r.sessionId), r.agentPid && r.agentStartedAt ? { pid: r.agentPid, since: r.agentStartedAt } : undefined)
    // We only know it ended by the time we noticed, so this duration is an upper bound.
    r.endedAt = now
    stampDuration(r, r.endedAt)
    // The card's stage is put back OUTSIDE this lock, like the delivery below it: writing
    // the board is one of the board's own operations now, and holding the record's lock
    // across it would be holding one lock while waiting on another (#312).
    restore.push({ ...r })
    // A run cut off mid-delivery is settled outside this lock: a build that was cut
    // off leaves the delivery ACTIVE and unfinished, and a review cut off stops and asks
    // (#302).
    if (r.deliveryId && r.action !== 'sub') reaped.push({ ...r })
    if (r.harness !== 'antigravity' && !hasUnsentGrokForkPrompt(r)) dropSpec(r.sessionId)
    changed = true
  }
  return changed
}

// The duration line, for the paths that don't own the log's write stream. Best-effort: a
// missing log just means the duration rests in the record alone.
function stampDuration(run: RunRecord, endedAt: number): void {
  try {
    fs.appendFileSync(run.logPath, durationLine(endedAt - run.startedAt))
  } catch {
    // no log file (never spawned, or pruned) — nothing to stamp
  }
}

// ---- the board's own bookkeeping around a run ------------------------------

export async function setCardStatus(cardId: number, status: string): Promise<void> {
  try {
    setCardStatusOn(cardId, status)
  } catch {
    // the board would not take the write — leave the stage as it is
  }
}

/** The card's stage and whether it has open questions, or null when there is no such card.
 *  Read straight off the file: this is the same board every move writes. A group root is its
 *  folder's `root.md`, which is what `cardFile` resolves. */
function cardNow(cardId: number): { status: string; questions: number; title: string } | null {
  try {
    const file = cardFile(cardId)
    if (!file) return null
    const { meta } = parseFrontmatter(fs.readFileSync(file, 'utf8'))
    if (!meta) return null
    return { status: meta.status || 'todo', questions: meta.questions.length, title: meta.title }
  } catch {
    return null
  }
}

/** The card write a claim still owes, once the run record has remembered what was there. */
export interface CardClaim {
  cardId: number
  status: string
}

export function claimCard(run: RunRecord): CardClaim | undefined {
  const wanted = run.cardId !== null ? RUN_STATUS[run.action] : undefined
  if (run.cardId === null || !wanted) return undefined
  const delivery = run.deliveryId ? activeDelivery(run.cardId) : undefined
  run.priorStatus =
    (delivery && delivery.deliveryId === run.deliveryId ? delivery.priorStatus : undefined) ??
    cardNow(run.cardId)?.status ??
    'todo'
  return { cardId: run.cardId, status: wanted }
}

async function restoreCardStatus(run: RunRecord): Promise<void> {
  if (run.cardId === null || !RUN_STATUS[run.action]) return
  if (run.cloudExecution && (run.cloudExecution.card !== undefined && run.cloudExecution.card !== run.cardId ||
      readRuns().some(other => other.sessionId !== run.sessionId && other.cardId === run.cardId &&
        holdsCard(other.action) && runIsLive(other)))) return
  // Active deliveries still own the card; finished deliveries archived it (including direct
  // Cloud archives whose local todo card awaits sync cleanup) and must not rewrite its status.
  if (run.deliveryId) {
    const delivery = findDelivery(run.deliveryId) ?? endedDelivery(run.deliveryId)
    if (delivery?.deliveryId === run.deliveryId && delivery.cardId === run.cardId &&
        (delivery.status === 'active' || delivery.status === 'finished')) return
  }
  const card = cardNow(run.cardId)
  if (!card) return // archived or rejected — nothing to restore
  await setCardStatus(run.cardId, run.priorStatus ?? 'todo')
}

async function releaseCard(delivery: DeliveryRecord): Promise<void> {
  // A build with no card held no stage, so there is none to put back (#428).
  if (delivery.cardId === null) return
  const card = cardNow(delivery.cardId)
  const latest = taskBuild(delivery.cardId, delivery.deliveryId)
  if (card?.status !== 'implementing' || !latest || latest.status === 'active') return
  await setCardStatus(delivery.cardId, delivery.priorStatus ?? 'todo')
}

// The pruner's own stamp (#514), written at the close rather than by the agent mid-flow:
// only a pass that PASSED moves it, so a prune that failed leaves the schedule due
// and the board does not fire it again on the next tick.
function recordPrune(run: RunRecord): void {
  if (run.action !== 'prune-memory' || run.status !== 'done') return
  try {
    stampMemoryPrune()
  } catch {
    // the settings file would not take the write — the run is over either way
  }
}

// And the memory review's last pass (#748), stamped with when that review STARTED: the day
// until the next round counts from there. Which conversations it read is theirs to carry (#1322).
function recordMemoryReview(run: RunRecord): void {
  if (run.action !== 'review-memory' || run.status !== 'done') return
  try {
    stampMemoryReview(new Date(run.startedAt))
  } catch {
    // the settings file would not take the write — the run is over either way
  }
}

// And the cards a reflection that passed covered (#1467): off the queue, never before.
function recordReflection(run: RunRecord): void {
  if (run.action !== 'reflect' || run.status !== 'done' || !run.cards?.length) return
  try {
    dropReflected(run.cards)
  } catch {
    // the settings file would not take the write — the run is over either way
  }
}

// And the project description's (#1268): the commits since this pass began are the next one's.
function recordProjectDescription(run: RunRecord): void {
  if (run.action !== 'describe-project' || run.status !== 'done') return
  try {
    stampProjectDescription(new Date(run.startedAt))
  } catch {
    // the settings file would not take the write — the run is over either way
  }
}

// ---- reading ---------------------------------------------------------------

function resumeIdOf(r: RunRecord): string | undefined {
  if (adoptsSessionId(r.harness) && !carriesSession(r)) return r.sessionId
  return r.resumeId
}

/** Whether this run is one more turn of a session opened before it: a resume, or planning
 *  carried on (#1304). A fork is a session of its own. */
export const carriesSession = (r: RunRecord): boolean =>
  !!(r.resumedFrom || (r.continues && !r.continues.fork))

/** The id this run's own CLI would pick its conversation up by, or nothing when there is
 *  none. Asked BEFORE a run's status is settled, by the retry that has to know whether
 *  there is anything to come back to before it holds a card through a wait (#525). */
export function resumeSessionId(run: RunRecord): string | undefined {
  return resumesUnder(run.harness) && !neverStarted(run) ? resumeIdOf(run) : undefined
}

const canPickUp = (r: RunRecord): boolean =>
  r.status === 'error' || r.status === 'interrupted' || r.status === 'stopped'

/** Why this run's delivery rules a resume out: it has ended, and the delivery itself can no
 *  longer be carried on — cancelled, finished, or its checkout gone (#930). A failed one that
 *  worked in the project itself has no checkout to lose, so its run still resumes there. */
function endedDeliveryRefusal(r: RunRecord, refusals?: Map<string, RunRefusal | undefined>): RunRefusal | undefined {
  if (!r.deliveryId) return undefined
  if (refusals?.has(r.deliveryId)) return refusals.get(r.deliveryId)
  const delivery = findDelivery(r.deliveryId)
  const ended = delivery && delivery.status !== 'active' && (delivery.status !== 'failed' || delivery.worktree)
  // A format repair only touches cards, so a delivery that already landed does not stop it.
  const repairsShipped = !!r.formatRepair && delivery?.status === 'finished'
  const why = ended && !repairsShipped ? resumeRefusal(delivery) : undefined
  refusals?.set(r.deliveryId, why)
  return why
}

// The agent's process never came up. `notInstalled` answers for a run recorded before the mark.
const neverStarted = (r: RunRecord): boolean => r.unspawned === true || !!r.errorWhy?.some((why) => why.kind === 'notInstalled')

/** Nothing stands behind this run to continue (#1321): an agent that never started, or one
 *  that never named its session. */
const lacksSession = (r: RunRecord): boolean => neverStarted(r) || !resumeIdOf(r)

function codexVerifyInput(
  run: RunRecord,
  session: string,
  allRuns?: readonly RunRecord[],
): CodexVerifyInput {
  const delivery = run.deliveryId ? findDelivery(run.deliveryId) ?? endedDelivery(run.deliveryId) : undefined
  const deliveryWorktree = !run.cwd && delivery && delivery.deliveryId === run.deliveryId && delivery.worktree && delivery.worktree !== PROJECT_CHECKOUT
    ? path.resolve(REPO_ROOT, delivery.worktree)
    : undefined
  return {
    session,
    cwd: run.cwd ?? deliveryWorktree,
    deliveryId: run.deliveryId,
    cleanup: run.cleanup,
    eventsPath: eventsPathOf(run.sessionId),
    cardId: run.cardId,
    taskId: workspaceTask(),
    runs: allRuns,
    selfSessionId: run.sessionId,
  }
}

function staticCleanupUnconfirmed(run: RunRecord, session: string | undefined, failure = run.failure): boolean {
  const cleanupUnconfirmed = run.cleanup
    ? (run.status === 'stopped' ? !stoppedCleanupConfirmed(run.cleanup) : run.cleanup.status === 'unconfirmed')
    : false
  return !!run.pendingWrites || cleanupUnconfirmed || !!run.blocker
    || run.harness === 'codex' && failure?.code === 'idle_timeout' && !idleStopConfirmed(run.cleanup, session)
}

function verifyCodexForRun(
  run: RunRecord,
  session: string | undefined,
  allRuns?: readonly RunRecord[],
): CodexStopVerification | undefined {
  if (run.harness !== 'codex' || !session) return undefined
  return verifyCodexStopState(codexVerifyInput(run, session, allRuns))
}

function sessionOwnedByCard(run: RunRecord, session: string | undefined, allRuns?: readonly RunRecord[]): boolean {
  if (!session || run.cardId === null || !allRuns) return true
  return !allRuns.some((r) =>
    r.sessionId !== run.sessionId
    && ((r.cardId !== null && r.cardId !== run.cardId) || (r.cloudExecution?.card !== undefined && r.cloudExecution.card !== run.cardId))
    && (resumeIdOf(r) === session || (r.continues?.resumeId === session && !r.continues.fork)))
}

function runRecoveryEvidence(
  run: RunRecord,
  session: string | undefined,
  failure = run.failure,
  allRuns?: readonly RunRecord[],
  codex?: CodexStopVerification,
) {
  const root = run.agentPid ? { pid: run.agentPid, since: run.agentStartedAt ?? run.startedAt } : undefined
  const stopped = run.status !== 'running' && processesStopped(runMark(run.sessionId, run.agentStartedAt ?? run.startedAt), root)
  const staticUnconfirmed = staticCleanupUnconfirmed(run, session, failure)
  const verified = codex ?? (run.harness === 'codex' && session
    ? verifyCodexStopState(codexVerifyInput(run, session, allRuns))
    : undefined)
  const ownershipOk = sessionOwnedByCard(run, session, allRuns) && (!verified || verified.ownershipOk)
  return {
    stopped,
    session,
    ownershipOk,
    unconfirmedCleanup: !!run.blocker || (verified?.found ? !verified.settled : staticUnconfirmed),
  }
}

function manualRecoveryEvidence(
  run: RunRecord,
  allRuns?: readonly RunRecord[],
  codex?: CodexStopVerification,
) {
  const failure = run.failure ?? run.retry?.pending?.failure
  const missingSession = isSessionMissingFailure(failure)
  const canRetryOriginal = run.harness === 'antigravity' && failure?.code === 'session_not_found'
  const session = missingSession && !canRetryOriginal ? undefined : resumeSessionId(run)
  const evidence = runRecoveryEvidence(run, session, failure, allRuns, codex)
  if (failure?.code === 'idle_timeout' && evidence.stopped && !run.blocker && !run.cleanup?.kept?.length && run.harness !== 'codex' && run.harness !== 'antigravity') {
    return { ...evidence, unconfirmedCleanup: false }
  }
  return evidence
}

type ManualResume = 'session' | 'fresh'

function manualResumeRefusal(run: RunRecord, evidence: ReturnType<typeof manualRecoveryEvidence>, mode: ManualResume): RunRefusal | undefined {
  if (mode === 'fresh' && evidence.stopped && !evidence.unconfirmedCleanup) return
  if (mode === 'session' && !evidence.ownershipOk) {
    return refusal('runNoSession', 'The session belongs to another task.')
  }
  const diagnostic = resumeBlocked(evidence)
  if (diagnostic) return refusal('runNoSession', diagnostic)
  if (run.runtime && runRuntimeById(run.runtime)?.harness !== run.harness) {
    return refusal('runNoSession', `The original runtime "${run.runtime}" is unavailable.`)
  }
  if (run.cwd && !fs.existsSync(run.cwd)) {
    return refusal('runNoSession', 'The original working directory is unavailable.')
  }
}

// The actions that name no card.
const CARDLESS = new Set<AgentAction>(['prune-memory', 'review-memory', 'review-dismissals', 'describe-project'])

/** The ask a run was started with, rebuilt from its record (#1321) — `runInput` read the other
 *  way. Nothing where the record does not hold it: a run that is itself a resume, nor a run
 *  whose work is done and only its format is owed. */
function retryAsk(r: RunRecord): AgentRequest | undefined {
  if (isRetired(r.action)) return undefined
  const id = r.cardId ?? undefined
  const base: AgentRequest = {
    action: r.action,
    id,
    discard: r.discard,
    specAgent: r.specAgent,
    refineRound: r.refineRound,
    flowId: r.flowId,
    studio: r.studio,
    cards: r.cards,
  }
  switch (r.action) {
    case 'implement': {
      if (id !== undefined) return { ...base, notes: r.input }
      // A build with no card is named by its delivery (#428), and by what that was handed.
      if (!r.deliveryId) return undefined
      const plan = findDelivery(r.deliveryId)?.plan
      return r.input || plan ? { ...base, deliveryId: r.deliveryId, description: r.input, plan } : undefined
    }
    case 'reflect':
      return id !== undefined || r.cards?.length ? base : undefined
    default:
      return id === undefined && !CARDLESS.has(r.action) ? undefined : { ...base, notes: r.input }
  }
}

function runSpend({ usage, costUsd, costIncomplete, retrySpend }: RunRecord): NonNullable<RunRecord['retrySpend']> {
  if (!retrySpend) return { usage, costUsd, costIncomplete }
  return {
    usage: usage && retrySpend.usage ? addUsage(retrySpend.usage, usage) : usage ?? retrySpend.usage,
    costUsd: costUsd === undefined && retrySpend.costUsd === undefined ? undefined : (costUsd ?? 0) + (retrySpend.costUsd ?? 0),
    costIncomplete: costIncomplete || retrySpend.costIncomplete,
  }
}

function toView(
  r: RunRecord,
  gone?: ReadonlySet<number>,
  refusals?: Map<string, RunRefusal | undefined>,
  allRuns?: readonly RunRecord[],
  codexMap?: ReadonlyMap<string, CodexStopVerification>,
): RunView {
  const cardOffBoard = r.status !== 'done' && r.cardId !== null && !!gone?.has(r.cardId)
  // A sub-run is started again by its parent, never on its own (#1421).
  const open = r.action !== 'sub' && !retiredStudioRun(r.action) && canPickUp(r) && !endedDeliveryRefusal(r, refusals)
  const evidence = open ? manualRecoveryEvidence(r, allRuns, codexMap?.get(r.sessionId)) : undefined
  const canResume = !!evidence && !manualResumeRefusal(r, evidence, 'session')
  const { retrySpend, ...run } = r
  return {
    ...run,
    ...(retrySpend ? { ...runSpend(r), costSource: r.costSource ?? (retrySpend.costUsd === undefined ? undefined : 'built_in_rate') } : {}),
    durationMs: r.status !== 'running' && r.endedAt ? r.endedAt - r.startedAt : undefined,
    canResume,
    canRetry: (!canResume && r.deliveryPhase !== 'land' && evidence && !manualResumeRefusal(r, evidence, 'fresh')
      && r.status !== 'stopped' && !cardOffBoard && !!retryAsk(r)) || undefined,
    cardOffBoard: cardOffBoard || undefined,
  }
}

export function leftBoardOnLanding(id: number): boolean {
  const rejected = archivedRejected(id)
  if (rejected !== null) return !rejected
  return withStore((store) => store.deliveries.some((d) => d.cardId === id && !!d.landing?.commit))
}

/** Whether card `id` was rejected off the board: filed in `.archive/`, marked `rejected`. */
export const leftBoardRejected = (id: number): boolean => archivedRejected(id) === true

/** Whether the archive's copy of card `id` is marked rejected; null when it holds none. */
function archivedRejected(id: number): boolean | null {
  const filed = locateArchived(id)
  if (!filed) return null
  const file = filed.kind === 'group' ? path.join(filed.target, 'root.md') : filed.target
  try {
    return !!parseFrontmatter(fs.readFileSync(file, 'utf8')).meta?.rejected
  } catch {
    return false
  }
}

function goneCards(runs: RunRecord[]): ReadonlySet<number> {
  const asking = new Set<number>()
  for (const run of runs) if (run.cardId !== null && canPickUp(run)) asking.add(run.cardId)
  if (asking.size === 0) return asking
  const onBoard = boardCardIds()
  const gone = new Set<number>()
  for (const id of asking) if (!onBoard.has(id)) gone.add(id)
  return gone
}

/** Every run the board knows about, oldest first. Reaping happens here, which is why this
 *  writes: a run whose watcher died has to stop reading as live for everyone, not just for
 *  whoever noticed. */
export async function listRuns(matches?: (run: RunRecord) => boolean): Promise<RunView[]> {
  const reaped: RunRecord[] = []
  const restore: RunRecord[] = []
  const runs = withRuns((all) => {
    reap(all, reaped, restore, matches)
    return (matches ? all.filter(matches) : all).map((r) => ({ ...r }))
  })
  // Both outside the record's lock. The card's stage first, then the delivery: a run reaped
  // here ended out of everyone's sight, so this is where its delivery is told — and its
  // permanent record is the only place that ending is written down.
  for (const run of restore) await restoreCardStatus(run)
  for (const run of reaped) await settleDelivery(run)
  // A sub-run whose parent is gone has nobody to report to (#1421).
  for (const sub of runs) {
    if (sub.action !== 'sub' || sub.status !== 'running' || !sub.parentId) continue
    if (!(matches ? peekRun(sub.parentId)?.status === 'running'
      : runs.some((r) => r.sessionId === sub.parentId && r.status === 'running'))) await stopRun(sub.sessionId)
  }
  // And the deliveries no row is left of at all, which reaping cannot reach: it reads the
  // record, and these are the ones the record lost.
  if (!matches && Date.now() - scannedOrphansAt >= ORPHAN_SCAN_MS) {
    scannedOrphansAt = Date.now()
    await recoverOrphanedDeliveries()
  }
  const all = matches ? readRuns() : runs
  const gone = goneCards(runs)
  const refusals = new Map<string, RunRefusal | undefined>()
  const codexMap = new Map<string, CodexStopVerification>()
  for (const r of runs) {
    if (r.action === 'sub' || retiredStudioRun(r.action) || !canPickUp(r) || r.harness !== 'codex' || endedDeliveryRefusal(r, refusals)) continue
    const failure = r.failure ?? r.retry?.pending?.failure
    const session = isSessionMissingFailure(failure) ? undefined : resumeSessionId(r)
    const verified = verifyCodexForRun(r, session, all)
    if (verified) codexMap.set(r.sessionId, verified)
  }
  return runs.map((r) => toView(r, gone, refusals, all, codexMap))
}

const ORPHAN_SCAN_MS = 60_000
let scannedOrphansAt = 0

export async function recoverOrphanedDeliveries(): Promise<DeliveryRecord[]> {
  try {

  } catch (e) {
    warn(`crash repair failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  const { failed } = settleOrphanedDeliveries()
  for (const delivery of failed) {
    if (delivery.cardId !== null && activeDelivery(delivery.cardId)) continue
    await releaseCard(delivery)
  }
  return failed
}

/** One run by id, or by any prefix of one that names exactly one run. `last` is the newest
 *  run of all — the one you almost always mean right after starting something. */
export function findRun(runs: RunRecord[], id: string): RunRecord | undefined | null {
  const key = id.trim()
  if (!key) return undefined
  if (key === 'last') return runs[runs.length - 1]
  const exact = runs.find((r) => r.sessionId === key)
  if (exact) return exact
  const hits = runs.filter((r) => r.sessionId.startsWith(key))
  if (hits.length === 1) return hits[0]
  // More than one — null says "ambiguous", which is a different answer from "no such run".
  return hits.length > 1 ? null : undefined
}

export function resolveRun(id: string, runs = readRuns(), exact = false): RunRecord | RunRefusal {
  const found = exact ? runs.find((r) => r.sessionId === id) : findRun(runs, id)
  return found ?? (found === null ? ambiguousRun(id) : unknownRun(id))
}

/** One run with its log read from the file, or null when no run answers to that id. */
export async function getRun(id: string, bytes?: number): Promise<RunView | null> {
  const restore: RunRecord[] = []
  const runs = withRuns((all) => {
    reap(all, [], restore)
    return all.map((r) => ({ ...r }))
  })
  for (const run of restore) await restoreCardStatus(run)
  const found = findRun(runs, id)
  if (!found) return null
  const failure = found.failure ?? found.retry?.pending?.failure
  const session = isSessionMissingFailure(failure) ? undefined : resumeSessionId(found)
  const codex = canPickUp(found) && !retiredStudioRun(found.action) ? verifyCodexForRun(found, session, runs) : undefined
  const codexMap = codex ? new Map([[found.sessionId, codex]]) : undefined
  const view = toView(found, goneCards([found]), undefined, runs, codexMap)
  const raw = readLogTail(found.logPath, bytes) ?? ''
  const { tail, result, durationMs, costUsd, model, usage } = splitLog(raw)
  view.tail = tail
  // The record wins where it has an answer; the stamps in the log are what is left for a
  // run whose record has been trimmed down to nothing but its file.
  if (result && found.status !== 'running' && !view.result) view.result = result
  if (view.durationMs === undefined && durationMs !== undefined && found.status !== 'running') {
    view.durationMs = durationMs
  }
  if (view.costUsd === undefined && costUsd !== undefined && found.status !== 'running') {
    view.costUsd = costUsd
  }
  if (view.usage === undefined && usage !== undefined && found.status !== 'running') view.usage = usage
  if (view.model === undefined && model !== undefined) view.model = model
  return view
}

// ---- starting --------------------------------------------------------------

// The locks every new run passes, whether it's a fresh action or a resumed one: one live
// run per card, and one live singleton across the whole board. Checked
// with the record's lock held, so two processes can't both slip past.
function lockedBy(
  runs: RunRecord[],
  action: AgentAction,
  cardId: number | null,
  discard = false,
): RunRefusal | undefined {
  if (cardId !== null && holdsCard(action)) {
    const live = runs.find((r) => r.status === 'running' && r.cardId === cardId && holdsCard(r.action))
    if (live) {
      return refusal('cardBusy', `#${cardId} is already being ${VERB[live.action]}`, {
        card: String(cardId),
        action: live.action,
      })
    }
  }
  // Wait until the card's creator has finished writing it.
  if (cardId !== null) {
    if (!(action === 'reject' && discard) && runs.some((r) => r.discardedCards?.some((c) => c.id === cardId))) {
      return refusal('cardDiscarded', `#${cardId} was discarded. Do not restore or recreate it.`, { card: String(cardId) })
    }
    const creation = creationOf(runs, cardId)
    const creating = creationRefusal(cardId, creation, action, action === 'reject' && discard)
    if (creating && creation) {
      return refusal(creation.state === 'creating' ? 'cardCreating' : 'cardUnfinished', creating, {
        card: String(cardId),
        run: creation.runId.slice(0, 8),
        action,
      })
    }
  }
  if (SINGLETON_ACTIONS.has(action)) {
    const live = runs.find((r) => r.status === 'running' && r.action === action)
    if (live) return { error: SINGLETON_BUSY[action] ?? `a task is already being ${VERB[action]}` }
  }
  return undefined
}

// The text the user typed for a run, pulled from whichever field carries it.
function runInput(req: AgentRequest): string | undefined {
  const text = req.description ?? req.reason ?? req.notes ?? ''
  return text.trim() ? text : undefined
}

/** The title of the card a run names, so its prompt can say what the task is called. */
export function titleOf(cardId: number | undefined): string | undefined {
  if (!Number.isInteger(cardId)) return undefined
  return cardNow(cardId as number)?.title
}

/** What a build with no card was handed: the sentence **Start now** typed (#428), or the
 *  plan the handoff was answered on (#481). It is the delivery's title and the whole of its
 *  frozen `approved` requirements at once, so an empty one is nothing to build and the run is
 *  refused rather than opened. Undefined when this is not a card-less build. */
function approvedDirect(req: AgentRequest): DirectBuild | RunRefusal | undefined {
  const named = req.plan?.trim()
  if (named) {
    const rel = planFromText(named)
    const text = (rel ? readPlan(rel)?.text : '')?.trim() ?? ''
    const title = planTitle(text)
    if (!title) return refusal('planEmpty', `there is nothing written in ${named} yet, so there is nothing to build.`, { path: named })
    return { title, approved: text, plan: named }
  }
  const typed = req.description?.trim()
  return typed ? { title: typed, approved: typed } : undefined
}

export function openRun(
  req: AgentRequest,
  prompt: string | undefined,
  notes: string[] = [],
  sessionId: string = randomUUID(),
  /** The session this planning run carries on or forks (#1304), in place of a fresh one. */
  said?: CarriedSession,
  studioAtLaunch = false,
): { run: RunRecord; spec: RunSpec } | RunRefusal {
  return withCreationLock(() => openRunLocked(req, prompt, notes, sessionId, said, studioAtLaunch))
}

function openRunLocked(
  req: AgentRequest, prompt: string | undefined, notes: string[], sessionId: string, said: CarriedSession | undefined, studioAtLaunch: boolean,
): { run: RunRecord; spec: RunSpec } | RunRefusal {
  const retired = retiredStudioRun(req.action)
  if (retired) return retired
  if (req.deliveryId && findDelivery(req.deliveryId)?.scheduled) return retiredStudioRun('scheduled')!
  const cardId = Number.isInteger(req.id) ? (req.id as number) : null
  const execution = executionOf()
  if (execution?.card !== undefined && execution.card !== cardId) return refusal('runContinued', WRONG_TASK)
  if (req.deliveryId && execution?.card !== undefined && findDelivery(req.deliveryId)?.cardId !== cardId) {
    return refusal('runContinued', WRONG_TASK)
  }
  // The runtime this one run was asked for (#518). Refused here rather than resolved away:
  // a pin nothing answers to would quietly run **Global default**, and a run on another
  // model than the one picked is the worst way to answer a pick.
  if (req.runtime && !runRuntimeById(req.runtime)) {
    const runtimes = readRuntimes()
      .map((r) => r.id)
      .join(', ')
    return refusal('runtimeNotFound', `this board has no runtime called "${req.runtime}". It has: ${runtimes}.`, {
      id: req.runtime,
      runtimes,
    })
  }
  const direct = req.action === 'implement' && cardId === null ? approvedDirect(req) : undefined
  if (direct && 'error' in direct) return direct
  const cardless = !!direct
  const expectedDelivery = req.action === 'implement' || req.action === 'resolve' && execution?.sessionKind === 'implement'
    ? process.env[DELIVERY_ID_ENV] : undefined
  const resolvingDelivery = req.action === 'resolve' ? expectedDelivery : undefined
  const joining = DELIVERY_FLOWS.has(req.action) || resolvingDelivery
    ? req.deliveryId
      ? findDelivery(req.deliveryId)
      : cardId !== null
        ? activeDelivery(cardId)
        : undefined
    : undefined
  if (req.deliveryId && DELIVERY_FLOWS.has(req.action) && joining?.status !== 'active') {
    return refusal('deliveryNone', 'The named delivery is no longer active.')
  }
  if (joining && (joining.cardId !== cardId || execution && joining.cloudExecution && joining.cloudExecution.machine !== execution.machine) ||
      expectedDelivery && joining?.deliveryId !== expectedDelivery) {
    return refusal('deliveryNone', 'The named delivery is no longer active.')
  }
  // A sub-run works in its parent's folder, inside its parent's delivery and flow (#1421).
  const parent = req.action === 'sub' && req.parentId ? peekRun(req.parentId) : undefined
  const task = workspaceTask()
  const carriedPin = task && said?.continues ? readStudioSession(task, said.continues) : null
  const pin = carriedPin ?? (task ? activeStudioPin(task) : null)
  if (pin && !readVersion(pin.studio, pin.version)) return refusal('studioOffline', missingStudioVersion(pin))
  const studio = joining?.studio?.id ?? pin?.studio ?? studioForRun(req) ?? (cardless ? 'coding' : undefined)
  const coding = isCodingStudio(studio)
  const needsWorkspace = resolvingDelivery || req.action === 'implement' &&
    (joining?.worktree || deliveryPhase() === 'land' || deliveryPhase() === 'implement' && joining)
  if (needsWorkspace &&
      (!joining || resolvingDelivery && resolvingDelivery !== joining.deliveryId || !verifiedDeliveryWorkspace(REPO_ROOT, joining))) {
    return refusal('deliveryNone', 'The saved delivery workspace is unavailable.')
  }
  const isLandRun = req.action === 'implement' && deliveryPhase() === 'land'
  if (isLandRun && (execution?.sessionKind || coding) && !said) {
    return refusal('runSessionMissing', 'The original Implement session is unavailable.')
  }
  const locked = lockedBy(readRuns(), req.action, cardId, req.discard)
  if (locked) return locked
  let start: DeliveryStart | undefined
  if (req.action === 'implement' && !joining && (cardless || cardId !== null)) {
    const prepared = prepareDelivery(cardId, studio)
    if ('error' in prepared) return prepared
    start = prepared.start
  }
  const cwd = parent?.cwd ?? (isLandRun && coding ? REPO_ROOT : deliveryCwd(start ?? joining ?? {}))
  prompt ??= buildRun(req, cwd)
  const plan = said
    ? { ...said.plan(cwd, sessionId), note: null }
    : planRun(sessionId, cwd, agentForRun(req), req.runtime ? { pin: req.runtime } : {})
  const away = plan.runtime ? runRuntimeById(plan.runtime)?.away : undefined
  if (away) return refusal('runtimeAway', away, { id: plan.runtime! })
  // What that agent resolved to, when the board names a connector this version can't run. It
  // goes in the log rather than being swallowed: a run on another tool than the one asked
  // for is the first thing to check when its output looks wrong.
  if (plan.note) notes = [...notes, plan.note]
  const record: RunRecord = {
    sessionId,
    cloudExecution: execution,
    sessionKind: execution?.sessionKind,
    ...(isLandRun ? { deliveryPhase: 'land' as const } :
      req.action === 'implement' && (deliveryPhase() === 'implement' || coding && cardId !== null)
        ? { deliveryPhase: 'implement' as const } : {}),
    studioPin: pin ?? undefined,
    cardId,
    action: req.action,
    deliveryId: joining?.deliveryId,
    discard: req.discard,
    status: 'running',
    startedAt: Date.now(),
    input: runInput(req),
    // What was pasted into the sheet that started it (#517), now in this run's own folder.
    pictures: req.pictures?.length ? req.pictures : undefined,
    harness: plan.harness,
    // What it ran as, recorded beside the harness (#518): the agent's own runtime, or the
    // one this run was started with.
    runtime: plan.runtime,
    agent: plan.agent,
    // And what this build was, where it worked and what it spawned (#628).
    version: SKILL_VERSION,
    cwd,
    argv: plan.argv,
    // No `resumeId` on a fresh run: one under an agent that takes our id needs none, and one
    // that mints its own has nothing to record yet. Planning carried on keeps its session's;
    // a fork is a fresh session of its own.
    ...(said && !said.fork ? { resumeId: plan.resumeId ?? undefined } : {}),
    ...(said?.continues ? { continues: { resumeId: said.continues, ...(said.fork ? { fork: true } : {}) } } : {}),
    ...(said?.continues && said.continues === req.carry?.resumeId && req.carry.costFrom !== undefined ? { sessionCostFrom: req.carry.costFrom } : {}),
    logPath: logPathOf(sessionId),
    ...(req.action === 'implement' ? { studio } : {}),
    cards: req.action === 'reflect' ? req.cards : undefined,
    // Internal refinement sessions name their position in the request. A standalone
    // resolve carries no round.
    refineRound: req.refineRound,
    flowId: parent?.flowId ?? req.flowId ?? randomUUID(),
    ...(parent ? { parentId: parent.sessionId, deliveryId: parent.deliveryId, specAgent: req.specAgent } : {}),
  }
  const out = withStore<{ run: RunRecord } | RunRefusal>(store => {
    const locked = lockedBy(store.runs, req.action, cardId, req.discard)
    if (locked) return locked
    const heldDelivery = joining && store.deliveries.find(d => d.deliveryId === joining.deliveryId && d.status === 'active')
    const expected = expectedDelivery ?? (DELIVERY_FLOWS.has(req.action) ? req.deliveryId : undefined)
    if (expected && heldDelivery?.deliveryId !== expected) {
      return refusal('deliveryNone', 'The named delivery is no longer active.')
    }
    if (req.action === 'implement' && cardId !== null &&
        (activeIn(store, cardId)?.deliveryId !== joining?.deliveryId ||
          joining && !taskBuild(cardId, joining.deliveryId, store))) {
      return refusal('runContinued', 'The delivery changed. Check its latest record before continuing.')
    }
    if (req.action === 'implement') {
      const refused = prepareImplementation(heldDelivery, record, store.runs)
      if (refused) return refused
    }
    store.runs.push(record)
    if (req.action === 'clarify' && cardId !== null) noteRefineTried(store, cardId)
    if (req.action === 'implement' && (cardId !== null || cardless || req.deliveryId)) {
      const title = cardId === null ? direct?.title ?? '' : req.title ?? cardNow(cardId)?.title ?? ''
      joinDelivery(store, record, title, req.action, start, direct)
    }
    return { run: record }
  })
  if ('error' in out) return out
  const spec: RunSpec = {
    sessionId,
    plan,
    prompt,
    studioAtLaunch,
    ...(compactTaskPrompt(req) ? { taskTurn: { transcript: req.carry?.transcript } } : {}),
    ...(notes.length ? { notes } : {}),
    ...(said?.continues ? { again: { ...req, session: 'new', flowId: record.flowId } } : {}),
  }
  writeSpec(spec)
  // A run started (#295), on the surface that asked for it: the agent's name, and nothing
  // about the card.
  reportRun('started', record.harness, isCustomAgent(record.agent))
  reportBoardNumbers(() => customAgentsOn().length)
  return { run: record, spec }
}

function prepareImplementation(delivery: DeliveryRecord | undefined, run: RunRecord, runs: RunRecord[]): RunRefusal | undefined {
  if (run.deliveryPhase === 'land') {
    const implementation = delivery && completedImplementationSession(delivery)
    if (!implementation || !delivery || delivery.cardId !== run.cardId || run.cardId !== null && openQuestions(run.cardId)) {
      return refusal('runContinued', IMPLEMENT_BEFORE_LAND)
    }
    const saved = runs.find(previous => previous.sessionId === implementation)
    if (!saved || saved.deliveryId !== delivery.deliveryId || saved.cardId !== run.cardId ||
        saved.status !== 'done' || saved.action !== 'implement' || saved.deliveryPhase === 'land' ||
        saved.harness !== run.harness || !resumeSessionId(run) || resumeSessionId(saved) !== resumeSessionId(run) ||
        !verifiedDeliveryWorkspace(REPO_ROOT, delivery, saved.cwd)) {
      return refusal('runSessionMissing', 'The original Implement session could not be verified.')
    }
    return
  }
  if (run.cardId !== null && !cardFile(run.cardId)) {
    return refusal('deliveryCardGone', 'The task card could not be found.')
  }
  if (delivery) {
    if (run.cardId !== null) delivery.approved = readApprovedRequirements(run.cardId)
    delete delivery.implementation
  }
}

/** A session a planning run carries on (#1304), resumed or — with `fork` — copied. */
interface CarriedSession {
  plan(cwd: string, sessionId: string): RunPlan
  fork: boolean
  continues: string
}

/** The planning runs: each carries the card's planning session on (#1304). */
const PLANNING = new Set<AgentAction>(['clarify', 'resolve', 'edit'])

/** The session a card's planning carries on (#1304): its last finished or safely stopped
 *  planning run's, resumed. Only one its CLI would find from `cwd`; otherwise `none` says why
 *  there is nothing to carry. */
export function planningSession(
  cardId: number,
  cwd = REPO_ROOT,
  verifiedMap?: ReadonlyMap<string, CodexStopVerification>,
): { session: AgentSession; fork: boolean } | { none: 'unrecorded' | 'elsewhere' } {
  const here = (dir: string | undefined): boolean => !dir || path.resolve(dir) === cwd
  const all = readRuns()
  const safeToContinue = (r: RunRecord): boolean => {
    const session = resumeSessionId(r)
    if (!session || !sessionOwnedByCard(r, session, all)) return false
    if (r.status === 'done') {
      if (r.harness === 'codex') {
        const codex = verifiedMap?.get(r.sessionId) ?? verifyCodexStopState(codexVerifyInput(r, session, all))
        if (!codex.ownershipOk) return false
      }
      return true
    }
    if (r.status !== 'stopped' && r.status !== 'error' && r.status !== 'interrupted') return false
    if (isSessionMissingFailure(r.failure)) return false
    const evidence = runRecoveryEvidence(r, session, r.failure, all, verifiedMap?.get(r.sessionId))
    return evidence.stopped && evidence.ownershipOk && !evidence.unconfirmedCleanup
  }
  const planned = all
    .filter((r) => r.status !== 'running' && r.cardId === cardId && PLANNING.has(r.action))
    .sort((a, b) => b.startedAt - a.startedAt)
    .find((r) => safeToContinue(r) && !!resumeSessionId(r))
  if (!planned) return { none: 'unrecorded' }
  if (!here(planned.cwd)) return { none: 'elsewhere' }
  const resumeId = resumeSessionId(planned)
  return resumeId ? { session: { harness: planned.harness, resumeId }, fork: false } : { none: 'unrecorded' }
}

export async function preparePlanningCarry(req: AgentRequest): Promise<ReadonlyMap<string, CodexStopVerification> | undefined> {
  if (!Number.isInteger(req.id) || !PLANNING.has(req.action) || req.session === 'new' || req.carry?.resumeId) {
    return undefined
  }
  const all = readRuns()
  const out = new Map<string, CodexStopVerification>()
  for (const r of all) {
    if (r.status === 'running' || r.cardId !== req.id || !PLANNING.has(r.action) || r.harness !== 'codex') continue
    const session = resumeSessionId(r)
    const verified = verifyCodexForRun(r, session, all)
    if (verified) out.set(r.sessionId, verified)
  }
  return out.size ? out : undefined
}

export function carriedSession(
  req: AgentRequest,
  verifiedMap?: ReadonlyMap<string, CodexStopVerification>,
): { note: string; carried?: CarriedSession } | undefined {
  if (typeof req.id !== 'number' || !Number.isInteger(req.id)) return undefined
  const kind = executionOf()?.sessionKind
  const isLand = req.action === 'implement' && deliveryPhase() === 'land'
  const deliveryStep = req.action === 'implement' && (kind === 'implement' || isLand)
  if (!PLANNING.has(req.action) && !isLand && !(deliveryStep && req.carry?.resumeId)) return undefined
  const delivery = deliveryStep || req.action === 'resolve' && kind === 'implement' ? activeDelivery(req.id) : undefined
  const cwd = isLand && isCodingStudio(delivery?.studio?.id ?? studioForRun(req)) ? REPO_ROOT : deliveryCwd(delivery ?? {})
  const fresh = (why: string) => ({ note: `new session — ${why}` })
  if (isLand && (req.session === 'new' || !req.carry?.resumeId)) {
    throw new ExecutionError({ source: 'runtime', code: 'session_not_found', summary: 'The original Implement session is unavailable.' })
  }
  if (req.session === 'new') return fresh('the earlier one is gone, so this step was started again')
  const agent = agentForRun(req)
  const own = planRun(randomUUID(), cwd, agent, req.runtime ? { pin: req.runtime } : {})
  // Cloud's task session (#2146) is on this step's connector and model already.
  const resumeId = req.carry?.resumeId
  const localImplement = isLand && !executionOf() ? readRuns().find(run => run.sessionId === req.carry?.landFrom) : undefined
  if (isLand && !executionOf()) {
    const previous = localImplement
    if (!delivery || !previous || previous.status !== 'done' || previous.deliveryPhase !== 'implement' ||
        previous.deliveryId !== delivery.deliveryId || previous.cardId !== req.id ||
        resumeSessionId(previous) !== resumeId || !verifiedDeliveryWorkspace(REPO_ROOT, delivery, previous.cwd)) {
      throw new ExecutionError({ source: 'runtime', code: 'session_mismatch', summary: 'The original Implement session could not be verified.' })
    }
  }
  const found = resumeId ? { session: { harness: localImplement?.harness ?? own.harness, resumeId }, fork: !isLand && req.carry?.fork === true } : planningSession(req.id as number, REPO_ROOT, verifiedMap)
  if ('none' in found) {
    return fresh(found.none === 'elsewhere' ? 'the earlier session was opened in another folder' : 'no earlier session of this card is on record')
  }
  if (!localImplement && own.harness !== found.session.harness) {
    if (isLand) {
      throw new ExecutionError({ source: 'runtime', code: 'session_mismatch',
        summary: `The original Implement session was held by ${harnessLabel(found.session.harness)}, not ${harnessLabel(own.harness)}.` })
    }
    return fresh(`the earlier session was held by ${harnessLabel(found.session.harness)}, and this step runs on ${harnessLabel(own.harness)}`)
  }
  const plan = (cwd: string, sessionId: string): RunPlan | null => {
    const session = { ...found.session, cwd }
    const pin = { pin: localImplement ? localImplement.runtime : own.runtime }
    return found.fork ? planFork(session, agent, pin, sessionId) : planResume(session, localImplement?.agent ?? agent, pin)
  }
  if (!plan(cwd, randomUUID())) {
    if (isLand) {
      throw new ExecutionError({ source: 'runtime', code: 'session_not_found',
        summary: `${harnessLabel(own.harness)} cannot continue the original Implement session.` })
    }
    return fresh(`${harnessLabel(own.harness)} cannot ${found.fork ? 'copy a session' : 'continue an earlier session'}`)
  }
  const forkNote = own.harness === 'dsh' ? 'checking DSH session fork support' : "started from a copy of the discussion's session"
  return {
    note: resumeId
      ? found.fork ? forkNote : "continuing the task's session"
      : 'continuing the session this card was last planned in',
    carried: { plan: (cwd, sessionId) => plan(cwd, sessionId)!, fork: found.fork, continues: found.session.resumeId },
  }
}

/** The planning run `sessionId` is, if it is one. Planning never builds (#1295): the build is
 *  a session of its own, and the user starts it. */
export function planningRun(sessionId: string): RunRecord | undefined {
  const run = peekRun(sessionId)
  return run?.status === 'running' && PLANNING.has(run.action) ? run : undefined
}

/** The run being resumed, back in the shape a prompt is built from. Only what the record
 *  kept: a resume drops the note the user typed, which is why a restart is offered for some
 *  actions and not others (`restartPrompt`). */
export function requestOf(record: RunRecord): AgentRequest {
  const id = record.cardId ?? undefined
  return {
    action: record.action,
    discard: record.discard,
    id,
    // A run with no card is named by its delivery (#428), and the sentence it was given is
    // what the record kept as its input — together they are its whole ask.
    ...(id === undefined && record.deliveryId
      ? { deliveryId: record.deliveryId, description: record.input }
      : {}),
    title: titleOf(id),
    // The runtime it is running as (#518), so a prompt rebuilt here calls the skill the way
    // the CLI actually spawned takes it.
    runtime: record.runtime,
    specAgent: record.specAgent,
    notes: record.input,
    studio: record.studio,
    cards: record.cards,
    refineRound: record.refineRound,
    flowId: record.flowId,
    pictures: record.pictures,
  }
}

/** What a run that opens a new session is given (#1321): the words, and what its log opens
 *  with. `retry` marks the ask started again rather than carried on. */
interface FreshStart {
  prompt: string
  notes: string[]
  retry?: boolean
  again?: AgentRequest
}

export interface ResumeOptions {
  deliveryId?: string
  notes?: string
  fresh?: boolean
  automatic?: boolean
  requireSession?: boolean
  exact?: boolean
}

function missingRunSession(run: RunRecord): boolean {
  return (run.failure ?? run.retry?.pending?.failure)?.code === 'session_not_found'
}

function deliveryForResume(store: Store, id: string, run: RunRecord): DeliveryRecord | RunRefusal {
  const delivery = resumableDelivery(store, id)
  if ('error' in delivery) {
    if (delivery.reason === 'deliveryNotFound' || delivery.reason === 'deliveryCancelled') {
      return refusal('runContinued', delivery.error, delivery.args)
    }
    return delivery
  }
  if (delivery.status === 'finished' || run.cardId !== delivery.cardId || pendingDeliveryRun(delivery, store.runs, run.cloudExecution)?.sessionId !== run.sessionId) {
    return refusal('runContinued', 'The delivery changed. Check its latest record before resuming.', { id })
  }
  return delivery
}

export async function openResume(id: string, options?: boolean | ResumeOptions): Promise<{ run: RunRecord; spec: RunSpec } | RunRefusal> {
  const opts = typeof options === 'object' ? options : undefined
  const build = opts?.deliveryId
  const store = build ? readStore() : undefined
  const restore: RunRecord[] = []
  // A refused delivery resume must leave its run and files intact.
  const runs = store?.runs ?? withRuns((all) => {
    reap(all, [], restore)
    return all.map((r) => ({ ...r }))
  })
  for (const run of restore) await restoreCardStatus(run)
  const prev = resolveRun(id, runs, opts?.exact)
  if (!('sessionId' in prev)) return prev
  const execution = executionOf()
  const delivery = prev.deliveryId ? findDelivery(prev.deliveryId) : undefined
  if (execution?.card !== undefined && (execution.card !== prev.cardId || delivery && delivery.cardId !== execution.card)) {
    return refusal('runContinued', WRONG_TASK)
  }
  if (execution && prev.cloudExecution && execution.machine !== prev.cloudExecution.machine) {
    return refusal('runContinued', 'The original run belongs to a different Runner.')
  }
  if (prev.cardId !== null && prev.deliveryId && !taskBuild(prev.cardId, prev.deliveryId)) {
    return refusal('deliveryTakenOver', 'A different build owns this task.')
  }
  if (execution?.sessionKind && prev.cloudExecution?.sessionKind && execution.sessionKind !== prev.cloudExecution.sessionKind) {
    return refusal('runContinued', 'This run belongs to a different task step.')
  }
  if (deliveryPhase() === 'land' && prev.deliveryPhase !== 'land') {
    return refusal('runContinued', 'This run belongs to a different task step.')
  }
  const automatic = opts?.automatic === true
  const isLand = deliveryPhase() === 'land' || prev.deliveryPhase === 'land'
  if (isLand && opts?.fresh === true) {
    return refusal('runSessionMissing', 'Land must resume the original Implement session.')
  }
  const recoverMissing = prev.harness !== 'antigravity' && !isLand && !!build && !opts?.requireSession
  const forced = !isLand && (opts?.fresh === true || recoverMissing && missingRunSession(prev))
  const requireSession = !forced && !automatic && (isLand || !!build || options === true || opts?.requireSession === true || prev.harness === 'antigravity')
  const manual = requireSession ? 'session' : forced ? 'fresh' : undefined
  const strictBuild = build ?? (forced && prev.action === 'implement' ? prev.deliveryId : undefined)
  const expectedDelivery = process.env[DELIVERY_ID_ENV]
  if (expectedDelivery && (prev.deliveryId !== expectedDelivery || !delivery)) {
    return refusal('runContinued', 'The saved delivery workspace is unavailable.')
  }
  if (opts?.automatic && prev.cardId !== null && prev.cloudExecution &&
      (prev.cloudExecution.job !== execution?.job || prev.cloudExecution.machine !== execution?.machine)) {
    return refusal('runContinued', 'The original Runner job owns the automatic retry.')
  }
  const pin = prev.studioPin
  if (pin && !readVersion(pin.studio, pin.version)) return refusal('studioOffline', missingStudioVersion(pin))
  if (prev.status === 'running') return refusal('runGoing', 'that run is still going')
  const retired = retiredStudioRun(prev.action)
  if (retired) return retired
  if (prev.action === 'sub') {
    return refusal('subRunResume', 'a sub-run cannot be continued on its own — the run that started it starts it again')
  }
  if (build && (prev.action !== 'implement' || prev.deliveryId !== build)) {
    return refusal('deliveryTakenOver', 'The original build belongs to a different delivery. Check the delivery before resuming.', { id: build })
  }
  const resuming = strictBuild ? deliveryForResume(store ?? readStore(), strictBuild, prev) : undefined
  if (resuming && 'error' in resuming) return resuming
  if (!strictBuild) {
    const ended = endedDeliveryRefusal(prev)
    if (ended) return ended
  }
  const pending = !manual && prev.status !== 'stopped' && (automatic || !process.env[RETRY_FILE_ENV])
    ? prev.retry?.pending : undefined
  if (automatic && !pending) return refusal('runContinued', 'The automatic retry is no longer pending.')
  const resetReplay = !isLand && pending?.sessionAction === 'reset_replay'
  let session = forced || resetReplay ? undefined : resumeSessionId(prev)
  const codex = verifyCodexForRun(prev, session, runs)
  if (manual) {
    const evidence = manualRecoveryEvidence(prev, runs, codex)
    const blocked = manualResumeRefusal(prev, evidence, manual)
    if (blocked) return blocked
    session = requireSession ? evidence.session : undefined
    if (!await executionHeld(executionOf())) return refusal('runContinued', pauseLine('authorization'))
  } else if (pending) {
    const evidence = runRecoveryEvidence(prev, session, pending.failure, runs, codex)
    if (session && !evidence.ownershipOk) {
      return retryRefusal(prev, 'unsafe')
    }
    const replayable = prev.harness !== 'antigravity' && pending.failure.code !== 'idle_timeout' && (neverStarted(prev) || resetReplay)
    if (agentRecovery({ ...evidence, replayable }) === 'unsafe') {
      return retryRefusal(prev, 'unsafe')
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(0, pending.at - Date.now())))
    if (!await executionHeld(executionOf())) return retryRefusal(prev, 'authorization')
  }
  const coding = isCodingStudio(delivery?.studio?.id ?? prev.studioPin?.studio ??
    studioForRun({ action: prev.action, id: prev.cardId ?? undefined, studio: prev.studio }))
  const codingLand = isLand && coding
  const phase = isLand ? 'land' : prev.deliveryPhase ??
    (coding && prev.action === 'implement' && prev.cardId !== null ? 'implement' : undefined)
  const cwd = codingLand ? REPO_ROOT : requireSession && prev.cwd ? prev.cwd : deliveryCwd(resuming ?? delivery ?? {})
  if ((isLand || strictBuild && forced || (resuming ?? delivery)?.worktree) &&
      !savedDeliveryCwd(resuming ?? delivery, prev, cwd, codingLand)) {
    return refusal('runNoSession', 'The saved delivery workspace is unavailable.')
  }
  const sessionId = randomUUID()
  let plan: RunPlan | null
  let fresh: FreshStart | undefined
  if (isLand && !session) {
    return refusal('runSessionMissing', 'The original Implement session is unavailable.')
  }
  if (!forced && !resetReplay && prev.harness === 'antigravity' && !session && !neverStarted(prev)) {
    return refusal('runNoSession', 'Antigravity did not record a conversation ID before interruption. The original session cannot be resumed.')
  }
  if (!session && !forced && !resetReplay && prev.cardId !== null && !neverStarted(prev)) return refusal(execution?.sessionKind ? 'runSessionMissing' : 'runNoSession', 'The original session is unavailable. Explicitly take over the saved task in a new session.')
  if (session) {
    try {
      plan = planResume({ harness: prev.harness, resumeId: session, cwd }, prev.agent, prev.runtime ? { pin: prev.runtime } : {})
    } catch (error) {
      if (requireSession && error instanceof ExecutionError && isSessionMissingFailure(error.failure)) {
        if (recoverMissing && error.failure.code === 'session_not_found') {
          return openResume(id, { ...opts, fresh: true })
        }
        return refusal(error.failure.code === 'session_not_found' ? 'runSessionMissing' : 'runNoSession', error.failure.summary)
      }
      throw error
    }
  } else {
    const again = resetReplay || forced ? readSpec(prev.sessionId)?.again : undefined
    const ask = again ?? retryAsk(prev) ?? requestOf(prev)
    const started = await planRetry(prev, ask, sessionId, cwd)
    if ('error' in started) return started
    ;({ plan, fresh } = started)
    fresh.again = again
    const restart = restartPrompt(again ?? requestOf(prev), prev.deliveryId, cwd)
    fresh.prompt = restart ?? [RESUME_PROMPT, fresh.prompt].join('\n\n')
    if (!lacksSession(prev) && !forced) fresh.retry = false
  }
  if (!plan) {
    const agent = prev.harness || 'the agent that started it'
    return refusal('runForeign', `this version can't continue a conversation ${agent} opened`, { agent })
  }

  // Read before the resumed run joins the delivery, which clears its stop.
  const buildResume = prev.action === 'implement' && prev.deliveryId ?
    resumePrompt(prev.deliveryId, prev.action, prev.cardId ?? undefined, phase) : undefined
  const opened = await resumeHeld(prev, plan, sessionId, phase, fresh, !!pending, manual, strictBuild,
    recoverMissing && requireSession ? { notes: opts?.notes } : undefined, codex)
  if ('error' in opened) return opened
  if (!opened.spec.prompt && buildResume) opened.spec.prompt = buildResume
  if (opts?.notes?.trim() && strictBuild) opened.spec.prompt = [opened.spec.prompt || resumePrompt(prev.deliveryId, prev.action, prev.cardId ?? undefined), opts.notes].join('\n\n')
  if (requireSession) {
    const cardId = prev.cardId ?? undefined
    const prompt = opened.spec.prompt || (compactTaskPrompt({ action: prev.action, id: cardId })
      ? resumePrompt(prev.deliveryId, prev.action, cardId) : '')
    opened.spec.prompt = [prev.failure ? retryContinuePrompt(prev.failure) : recoveryPrompt, prompt].filter(Boolean).join('\n\n')
  }
  if (build || buildResume || pending || requireSession) writeSpec(opened.spec)
  return opened
}

function savedDeliveryCwd(delivery: DeliveryRecord | undefined, run: RunRecord, cwd: string, codingLand = false): boolean {
  if (!delivery) return false
  const expected = codingLand ? REPO_ROOT : deliveryCwd(delivery)
  if (path.resolve(cwd) !== expected) return false
  const prior = codingLand && run.deliveryPhase === 'land' && run.cwd && path.resolve(run.cwd) === REPO_ROOT ? undefined : run.cwd
  return !!verifiedDeliveryWorkspace(REPO_ROOT, delivery, prior)
}

/** How a retry starts (#1321): a sort under the terms the board starts one itself, and every
 *  other ask on the connector and runtime it first went on, where the board still has them. */
async function planRetry(
  prev: RunRecord,
  ask: AgentRequest,
  sessionId: string,
  cwd: string,
): Promise<{ plan: RunPlan; fresh: FreshStart } | RunRefusal> {
  const runtime = prev.runtime && runRuntimeById(prev.runtime) ? prev.runtime : undefined
  const { note, ...plan } = planRun(sessionId, cwd, prev.agent ?? agentForRun(ask), {
    ...(runtime ? { pin: runtime } : {}),
    ...(shipsHarness(prev.harness) ? { harness: prev.harness } : {}),
  })
  const prompt = buildRun({ ...ask, title: titleOf(ask.id), runtime: plan.runtime, pictures: prev.pictures }, cwd)
  return { plan, fresh: { prompt, notes: note ? [note] : [], retry: true } }
}

function retryRefusal(prev: RunRecord, pause: 'unsafe' | 'authorization'): RunRefusal {
  const reason = pauseLine(pause)
  patch(prev.sessionId, run => {
    if (run.retry) delete run.retry.pending
    run.retryPause = pause
    run.error = [run.error ?? run.retry?.reason, reason].filter(Boolean).join('\n')
  })
  return refusal('runContinued', reason)
}

async function resumeHeld(
  prev: RunRecord,
  plan: RunPlan,
  sessionId: string,
  phase: RunRecord['deliveryPhase'],
  fresh?: FreshStart,
  automatic = false,
  manual?: ManualResume,
  strictBuild?: string,
  missingSessionRecovery?: RunSpec['missingSessionRecovery'],
  codex?: CodexStopVerification,
): Promise<{ run: RunRecord; spec: RunSpec } | RunRefusal> {
  const retry = fresh?.retry === true
  const pendingGrokFork = !fresh && hasUnsentGrokForkPrompt(prev) ? readSpec(prev.sessionId) : null
  const record: RunRecord = {
    sessionId,
    cloudExecution: executionOf(),
    sessionKind: executionOf()?.sessionKind ?? prev.sessionKind,
    deliveryPhase: phase,
    studioPin: prev.studioPin ?? (workspaceTask() ? activeStudioPin(workspaceTask()!) ?? undefined : undefined),
    cardId: prev.cardId,
    createdCardIds: prev.createdCardIds,
    discard: prev.discard,
    discardedCards: prev.discardedCards,
    action: prev.action,
    status: 'running',
    startedAt: Date.now(),
    // Keep the original ask available if a later resume loses its session.
    input: prev.input,
    studio: prev.studio,
    harness: plan.harness,
    runtime: plan.runtime,
    agent: plan.agent,
    // This build, not the one the run being continued went on: a resume is a fresh spawn,
    // and the version that answers for its output is the one doing the spawning.
    version: SKILL_VERSION,
    cwd: plan.cwd,
    argv: plan.argv,
    ...(retry
      ? {}
      : {
          resumeId: plan.resumeId ?? undefined,
          resumedFrom: prev.sessionId,
          ...(pendingGrokFork ? { continues: prev.continues } : {}),
          // Taken now: the run being continued is dropped once this one starts (#1483).
          sessionCostFrom: reportsSessionTotal(prev.harness) ? prev.sessionCostUsd ?? prev.sessionCostFrom : undefined,
          ...(prev.retry && prev.result ? { result: prev.result } : {}),
        }),
    failure: automatic ? prev.retry?.pending?.failure : undefined,
    retry: prev.retry && automatic ? { ...prev.retry, pending: undefined, launching: automatic ? true : undefined } : undefined,
    ...(automatic && prev.retryHistory?.length ? { retryHistory: prev.retryHistory } : {}),
    logPath: logPathOf(sessionId),
    specAgent: prev.specAgent,
    cards: prev.cards,
    refineRound: prev.refineRound,
    // The same refinement carried on, not a second one — the way a resume re-joins the
    // delivery it continues rather than opening another.
    flowId: prev.flowId,
  }
  const out = withCreationLock(() => withStore<{ run: RunRecord; previous: RunRecord } | RunRefusal>((store) => {
    const all = store.runs
    const latest = all.find((r) => r.sessionId === prev.sessionId)
    if (!latest) return refusal('runContinued', 'that run has already been continued')
    const resuming = strictBuild ? deliveryForResume(store, strictBuild, latest) : undefined
    if (resuming && 'error' in resuming) return resuming
    if (manual) {
      if (!strictBuild) {
        const ended = endedDeliveryRefusal(latest)
        if (ended) return ended
      }
      const unchanged = latest.status === prev.status && latest.pendingWrites === prev.pendingWrites
        && latest.agentPid === prev.agentPid && JSON.stringify(latest.cleanup) === JSON.stringify(prev.cleanup)
      const evidence = manualRecoveryEvidence(latest, all, unchanged ? codex : undefined)
      const blocked = manualResumeRefusal(latest, evidence, manual)
      if (blocked) return blocked
      const workspace = resuming ?? store.deliveries.find(d => d.deliveryId === latest.deliveryId)
      const codingLand = record.deliveryPhase === 'land' &&
        isCodingStudio(workspace?.studio?.id ?? latest.studioPin?.studio ?? latest.studio)
      if ((codingLand || workspace?.worktree || manual === 'fresh' && resuming) &&
          (!plan.cwd || !savedDeliveryCwd(workspace, latest, plan.cwd, codingLand))) {
        return refusal('runNoSession', 'The saved delivery workspace is unavailable.')
      }
      if (manual === 'fresh' && resuming) {
        if (all.some(r => r.sessionId !== latest.sessionId && (r.deliveryId === resuming.deliveryId ||
          r.cardId !== null && r.cardId === resuming.cardId && holdsCard(r.action)) &&
          !runRecoveryEvidence(r, undefined).stopped)) {
          return refusal('runNoSession', 'The previous execution could not be confirmed stopped.')
        }
      }
      if (manual === 'session' && (evidence.session !== plan.resumeId || latest.harness !== plan.harness
        || !!latest.runtime && latest.runtime !== plan.runtime || !!latest.cwd && latest.cwd !== plan.cwd && !codingLand
        || latest.deliveryId !== prev.deliveryId)) {
        return refusal('runContinued', 'The original run changed. Check its latest record before resuming.')
      }
    }
    if (automatic && (latest.stopping || latest.status === 'stopped' || !latest.retry?.pending)) {
      return refusal('runContinued', 'The automatic retry is no longer pending.')
    }
    if (automatic && latest.harness === 'antigravity') {
      const evidence = runRecoveryEvidence(latest, resumeSessionId(latest), latest.failure, all)
      if (!evidence.ownershipOk || evidence.session !== plan.resumeId || resumeBlocked(evidence)) {
        return refusal('runNoSession', resumeBlocked(evidence) ?? 'Could not verify the original Antigravity session.')
      }
      record.retrySpend = runSpend(latest)
    }
    if (latest.discardedCards?.some((c) => c.pending || locate(c.id))) {
      return refusal('discardUnfinished', 'A card discard did not finish. Retry discarding it before resuming creation.')
    }
    record.discardedCards = latest.discardedCards
    const heldCreation = all.find((r) => runIsLive(r) && (r.cardId !== null && (latest.createdCardIds ?? []).includes(r.cardId) || (r.createdCardIds ?? []).some((id) => (latest.createdCardIds ?? []).includes(id))))
    if (heldCreation) return refusal('creationHeld', 'A card from this creation is already being worked on. Wait for that run to finish.')
    const locked = lockedBy(all, prev.action, prev.cardId, prev.discard)
    if (locked) return locked
    const current = resuming ?? store.deliveries.find((d) => d.deliveryId === prev.deliveryId && d.status === 'active')
    if (record.action === 'implement') {
      const refused = prepareImplementation(current, record, all)
      if (refused) return refused
    }
    all.push(record)
    const delivery = resuming ? activateDelivery(store, resuming, record.startedAt, record.cloudExecution) : current
    if (delivery) {
      delivery.sessions.push(record.sessionId)
      if (!resuming) delivery.steps.push({ step: 'resume', at: record.startedAt })
      record.deliveryId = delivery.deliveryId
      // Under the delivery's own group, which is where the run it continues belongs —
      // including one recorded before the group followed the delivery (#417).
      record.flowId = delivery.deliveryId
    }
    const at = all.findIndex((r) => r.sessionId === prev.sessionId)
    if (at >= 0) all.splice(at, 1)
    return { run: record, previous: latest }
  }))
  if ('error' in out) return out
  if (record.deliveryId) syncAudit(record.deliveryId, strictBuild ? out.previous : undefined)
  if (strictBuild && record.cardId !== null) await setCardStatus(record.cardId, 'implementing')
  // The asks the run being taken over collected come with it. It never got as far as
  // starting them — that is why it is being resumed — and the flow asked once.
  const inherited = readAsks(prev.sessionId)
  if (inherited.refines.length) writeAsks(sessionId, inherited)
  clearAsks(prev.sessionId)
  const pendingZcode = !fresh && hasUnsentZcodePictures(prev)
    ? readSpec(prev.sessionId) : null
  if ((retry || pendingZcode || pendingGrokFork) && prev.pictures?.length) {
    record.pictures = moveRunPictures(prev.sessionId, sessionId, prev.pictures)
    patch(sessionId, (r) => {
      r.pictures = record.pictures
    })
  }
  // Antigravity and Grok forks can persist the session before the first task prompt.
  const pending = pendingZcode ?? pendingGrokFork ?? (prev.harness === 'antigravity' && !prev.submitted && !prev.result
    ? readSpec(prev.sessionId) : null)
  const again = fresh?.again ?? pendingGrokFork?.again
  const taskPrompt = compactTaskPrompt({ action: prev.action, id: prev.cardId ?? undefined })
  const prompt = fresh?.prompt ?? (taskPrompt ? '' : pending?.prompt) ?? ''
  const studioAtLaunch = !!fresh || !pending?.prompt || pending.studioAtLaunch === true
  const taskTurn = taskPrompt && (fresh || pending)
    ? { transcript: again?.carry?.transcript ?? (pending ?? readSpec(prev.sessionId))?.taskTurn?.transcript }
    : undefined
  const spec: RunSpec = { sessionId, plan, prompt, studioAtLaunch, missingSessionRecovery, taskTurn,
    ...(fresh?.notes.length ? { notes: fresh.notes } : {}), ...(again ? { again } : {}) }
  writeSpec(spec)
  dropSpec(prev.sessionId)
  // A resume spawns a process and works like any other run, so it counts as one — and
  // started stays ahead of finished plus failed (#295).
  reportRun('started', record.harness, isCustomAgent(record.agent))
  reportBoardNumbers(() => customAgentsOn().length)
  return { run: record, spec }
}

export function askForRefine(sessionId: string, ask: RefineAsk): 'queued' | 'already' | 'no-run' {
  if (!peekRun(sessionId)) return 'no-run'
  const file = readAsks(sessionId)
  if (file.refines.some((a) => a.cardId === ask.cardId)) return 'already'
  file.refines.push(ask)
  writeAsks(sessionId, file)
  return 'queued'
}

/** The cards this run handed to a refinement. */
export const readRefineAsks = (sessionId: string): RefineAsk[] => readAsks(sessionId).refines

/** Forget a run's asks — once they have been started, and when the run they were written
 *  for is taken over by a resume. */
export function clearAsks(sessionId: string): void {
  try {
    fs.unlinkSync(asksPathOf(sessionId))
  } catch {
    // never written, or already gone
  }
}

type AsksFile = { refines: RefineAsk[] }

function readAsks(sessionId: string): AsksFile {
  let data: unknown
  try {
    data = JSON.parse(fs.readFileSync(asksPathOf(sessionId), 'utf8'))
  } catch {
    return { refines: [] }
  }
  const raw = (data ?? {}) as { refines?: unknown }
  const refines = (Array.isArray(raw.refines) ? raw.refines : []).flatMap((entry) => {
    const a = entry as Partial<RefineAsk>
    if (!a || !Number.isInteger(a.cardId)) return []
    return [{
      cardId: a.cardId as number,
      notes: typeof a.notes === 'string' ? a.notes : undefined,
    }]
  })
  const discarded = new Set(peekRun(sessionId)?.discardedCards?.map((c) => c.id) ?? [])
  return { refines: refines.filter((a) => !discarded.has(a.cardId)) }
}

function writeAsks(sessionId: string, file: AsksFile): void {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true })
  const tmp = `${asksPathOf(sessionId)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n')
  fs.renameSync(tmp, asksPathOf(sessionId))
}

/** Record the process now watching a run, so a stop can reach it and a reader can tell a
 *  live run from one that was cut off. */
export function markSpawned(sessionId: string, pid: number | undefined): void {
  patch(sessionId, (r) => {
    if (r.status === 'running') r.pid = pid
  })
}

/** Change one run in place, under the record's lock. */
export function patch(sessionId: string, change: (run: RunRecord) => void): RunRecord | undefined {
  return withRuns((runs) => {
    const run = runs.find((r) => r.sessionId === sessionId)
    if (run) change(run)
    return run ? { ...run } : undefined
  })
}

function hasUnsentZcodePictures(run: RunRecord): boolean {
  return run.harness === 'zcode' && !run.submitted && !!run.pictures?.length
}

function hasUnsentGrokForkPrompt(run: RunRecord): boolean {
  return run.harness === 'grok' && run.continues?.fork === true && !!run.resumeId && !run.submitted && !run.result
}

/** One run as it stands right now, without reaping or locking. */
export function peekRun(sessionId: string): RunRecord | undefined {
  return readRuns().find((r) => r.sessionId === sessionId)
}

/** Close a run out: its outcome, the card's stage put back, and
 *  the old logs trimmed. Whichever path gets here first wins and the rest are no-ops. */
export async function closeRun(
  sessionId: string,
  res: {
    status: RunStatus
    ok?: boolean
    code?: number | null
    error?: string
    failure?: RunRecord['failure']
    retryPause?: RunRecord['retryPause']
    retryHistory?: RunRecord['retryHistory']
    note?: string
    errorWhy?: RunReason[]
    noteWhy?: RunReason[]
    endedAt?: number
  },
): Promise<void> {
  const closed = withStore((store) => {
    const run = store.runs.find((r) => r.sessionId === sessionId)
    if (!run || run.status !== 'running') return undefined
    run.status = res.status
    if (res.ok !== undefined) run.ok = res.ok
    run.code = res.code ?? null
    if (res.error) run.error = res.error
    run.failure = res.failure
    run.retryPause = res.retryPause
    if (res.retryHistory?.length) run.retryHistory = res.retryHistory
    if (run.retry) {
      delete run.retry.launching
      if (res.status === 'stopped' || res.retryPause && run.harness === 'antigravity') delete run.retry.pending
    }
    if (res.note) run.note = res.note
    if (res.errorWhy?.length) run.errorWhy = res.errorWhy
    if (res.noteWhy?.length) run.noteWhy = res.noteWhy
    run.endedAt = res.endedAt ?? Date.now()
    run.pid = undefined
    if (run.action === 'implement' && run.deliveryPhase !== 'land' && res.status === 'done' &&
        res.ok === true && !res.failure && !run.blocker &&
        (run.cardId === null || !openQuestions(run.cardId))) {
      const build = store.deliveries.find(row => row.deliveryId === run.deliveryId && row.cardId === run.cardId &&
        row.status === 'active' && row.sessions.includes(sessionId))
      if (build) build.implementation = { sessionId }
    }
    return { ...run }
  })
  if (!closed) return
  // …and the count of it (#295). Only the two endings the board WITNESSED: a stop is the
  // user's decision rather than an outcome, and a run nobody saw the end of never finished.
  if (closed.status === 'done' || closed.status === 'error') {
    reportRun(closed.status === 'done' ? 'finished' : 'failed', closed.harness, isCustomAgent(closed.agent), {
      model: closed.model,
      costUsd: closed.costUsd,
      ownEndpoint: onOwnEndpoint(closed.runtime),
    })
  }
  const sub = closed.action === 'sub'
  if (!sub) await settleDelivery(closed)
  await restoreCardStatus(closed)
  recordPrune(closed)
  recordMemoryReview(closed)
  recordReflection(closed)
  recordProjectDescription(closed)
  if (closed.status === 'done' || closed.harness !== 'antigravity' && !closed.retry?.pending
    && !hasUnsentZcodePictures(closed) && !hasUnsentGrokForkPrompt(closed)) dropSpec(sessionId)
  pruneLogs(new Set(readRuns().filter(runIsLive).map(run => run.sessionId)))
}

const unknownRun = (id: string): RunRefusal => refusal('runNotFound', `no run here answers to "${id}"`, { id })
const ambiguousRun = (id: string): RunRefusal =>
  refusal('runAmbiguous', `"${id}" matches more than one run — give more of the id`, { id })

export async function stopRun(id: string, execution: CloudExecution | null | undefined = executionOf()): Promise<StartResult> {
  const restore: RunRecord[] = []
  const out = withRuns((runs) => {
    reap(runs, [], restore)
    const run = findRun(runs, id)
    if (run === null) return { ok: false, ...ambiguousRun(id) }
    if (!run) return { ok: false, ...unknownRun(id) }
    if (execution && (run.cloudExecution?.job !== execution.job || run.cloudExecution.machine !== execution.machine)) {
      return { ok: false, ...refusal('runContinued', 'This run belongs to a different Runner job.') }
    }
    if (run.status !== 'running') return { ok: true, sessionId: run.sessionId }
    run.stopping = true
    return { ok: true, sessionId: run.sessionId, pid: run.pid, live: true }
  })
  for (const run of restore) await restoreCardStatus(run)
  const live = out as StartResult & { pid?: number; live?: boolean }
  if (!live.ok || !live.live) {
    return { ok: live.ok, sessionId: live.sessionId, error: live.error, reason: live.reason, args: live.args }
  }
  if (killTreeOnWindows(live.pid)) {
    // The watcher went with its agent, so the next reap records the stop.
  } else if (live.pid) {
    killUnderOnWindows(live.pid)
    try {
      process.kill(live.pid, 'SIGTERM')
    } catch {
      // gone between the read and the signal — the run is over either way, which is what
      // stopping wanted
    }
  } else {
    // Nothing to signal: the run is queued behind the shared-file lock and has not spawned
    // a watcher yet, or it died a moment ago. Nothing will ever tell us it ended.
    await closeRun(live.sessionId!, { status: 'stopped', code: null })
  }
  return { ok: true, sessionId: live.sessionId }
}

export async function cancelTaskBuild(card: number, discard = false): Promise<{ ok: boolean; deliveryId?: string; ended?: boolean } & Partial<RunRefusal>> {
  const execution = executionOf()
  if (execution?.card !== undefined && execution.card !== card) return { ok: false, ...refusal('deliveryTakenOver', WRONG_TASK) }
  const bound = process.env[DELIVERY_ID_ENV]
  const delivery = taskBuild(card, bound)
  if (bound && !delivery || delivery?.cloudExecution && execution && delivery.cloudExecution.machine !== execution.machine) {
    return { ok: false, ...refusal('deliveryTakenOver', 'The saved build does not match this task execution.') }
  }
  if (!delivery || delivery.status === 'finished' || !discard && delivery.status === 'failed') return { ok: true }
  if (execution && !await executionHeld(execution)) {
    return { ok: false, ...refusal('runContinued', 'Could not confirm permission to end the build.') }
  }
  const ended = withBoardLock(() => withStore(store => {
    const saved = taskBuild(card, delivery.deliveryId, store)
    if (!saved || saved.status === 'finished' || !discard && saved.status === 'failed') return
    const active = saved.status === 'active'
    const at = Date.now()
    if (wasSuperseded(saved) || discard && saved.status !== 'cancelled') {
      saved.steps.push({ step: 'dropped', at })
    }
    saved.status = 'cancelled'
    saved.endedAt ??= at
    if (!store.deliveries.includes(saved)) store.deliveries.push(saved)
    writeAudit(saved, store.runs)
    return { active }
  }))
  if (!ended) return { ok: true }
  // A delivery that has ended must not still be writing files.
  const live = readRuns().find((r) => r.status === 'running' && r.cardId === delivery.cardId &&
    r.deliveryId === delivery.deliveryId && r.action !== 'sub')
  if (live) {
    const stopped = await stopRun(live.sessionId, null)
    if (!stopped.ok) return { ...stopped, deliveryId: delivery.deliveryId }
  }
  // Whether or not there was one to stop: nothing is building this card now.
  await releaseCard(delivery)
  // `stopRun` signals and returns; the process takes a moment to go. Waited out here, so a
  // cancel with a run going clears its checkout now rather than at the next sweep.
  if (live) {
    await runIsDown(live.sessionId)
    if (readRuns().some((r) => r.sessionId === live.sessionId && runIsLive(r))) {
      return { ok: false, deliveryId: delivery.deliveryId, error: 'The delivery run has not stopped yet.' }
    }
  }
  syncAudit(delivery.deliveryId)
  return { ok: true, deliveryId: delivery.deliveryId, ended: ended.active }
}

// A stopped run, waited out until it is really gone. Bounded: a harness that will not go is
// not worth holding the cancel open for, and the next sweep clears the checkout anyway.
const STOP_WAIT_MS = 5_000
const STOP_POLL_MS = 100

/** The sub-runs `parentId` started that are still going (#1421). */
export const liveSubRuns = (parentId: string): RunRecord[] =>
  readRuns().filter((r) => r.parentId === parentId && runIsLive(r))

/** Stop a run's sub-runs and wait them out, before the run's own close (#1421). */
export async function stopSubRuns(parentId: string): Promise<boolean> {
  const live = liveSubRuns(parentId)
  for (const run of live) await stopRun(run.sessionId)
  const stopped = await Promise.all(live.map(async run => {
    await runIsDown(run.sessionId)
    const saved = peekRun(run.sessionId) ?? run
    const root = saved.agentPid ? { pid: saved.agentPid, since: saved.agentStartedAt ?? saved.startedAt } : undefined
    if (runIsLive(saved)) return false
    if (root && !processesStopped(runMark(saved.sessionId, root.since), root)) return false
    if (saved.harness !== 'codex' || saved.cleanup?.status !== 'unconfirmed') return true
    const subSession = resumeSessionId(saved)
    if (!subSession) return false
    const verified = verifyCodexStopState(codexVerifyInput(saved, subSession))
    return verified.found && verified.settled
  }))
  return stopped.every(Boolean) && liveSubRuns(parentId).length === 0
}

async function runIsDown(sessionId: string): Promise<void> {
  for (const until = Date.now() + STOP_WAIT_MS; Date.now() < until; ) {
    const run = readRuns().find((r) => r.sessionId === sessionId)
    if (!run || !runIsLive(run)) return
    await sleep(STOP_POLL_MS)
  }
}

type ImplementationEvidence = { implementationSessionId?: string }

export type ReconcileResult =
  | { kind: 'running'; deliveryId?: string; sessionId: string; action: AgentAction }
  | ({ kind: 'completed'; deliveryId: string; sessionId?: string; commit?: string; branch?: string; recoveredFrom?: string } & ImplementationEvidence)
  | ({
      kind: 'resumable'
      deliveryId: string
      status: DeliveryRecord['status']
      sessionId?: string
      hasSession: boolean
      worktree?: string
      branch?: string
      base?: string
      recoveredFrom?: string
    } & ImplementationEvidence)
  | { kind: 'none' }
  | { kind: 'unverified'; deliveryId?: string; diagnostic: string; retryable?: boolean }

function verifyDeliveryRunsStopped(
  runs: RunRecord[],
  deliveryId: string,
  cardId: number,
): string | undefined {
  const related = runs.filter(
    (r) =>
      r.action !== 'sub' &&
      (r.deliveryId === deliveryId || (r.cardId === cardId && holdsCard(r.action))),
  )
  for (const r of related) {
    if (r.pid || r.agentPid) {
      const probed = probeProcesses(
        runMark(r.sessionId, r.agentStartedAt ?? r.startedAt),
        r.agentPid && r.agentStartedAt ? { pid: r.agentPid, since: r.agentStartedAt } : undefined,
      )
      if (!probed.ok) return probed.error
      if (probed.alive) {
        return `Associated delivery process for run ${r.sessionId} is still alive without an active watcher.`
      }
    }
  }
  return undefined
}

function wasSuperseded(delivery: DeliveryRecord): boolean {
  return delivery.steps.some(s => s.step === 'superseded') &&
    !delivery.steps.some(s => s.step === 'dropped' || s.step === 'discarded')
}

function recoverSupersededDelivery(store: Store, deliveries: DeliveryRecord[], id: string, card: number, execution?: CloudExecution):
  DeliveryRecord | Extract<ReconcileResult, { kind: 'unverified' }> | undefined {
  const original = deliveries.find(d => d.deliveryId === id)
  if (original?.status !== 'cancelled') return
  const unverified = (diagnostic: string) => ({ kind: 'unverified' as const, deliveryId: id, diagnostic, retryable: false })
  if (!wasSuperseded(original)) return unverified('The saved delivery was cancelled or discarded.')
  if (original.endedAt === undefined || !locate(card)) return unverified('The cancelled delivery has no verifiable task card or end record.')
  if (deliveries.some(d => d.deliveryId !== id && (d.status === 'active' || d.startedAt >= original.endedAt!))) {
    return unverified('A different build owns this task.')
  }
  const delivery = original
  const previous = store.runs.filter(r => r.deliveryId === delivery.deliveryId && r.action === 'implement' && r.deliveryPhase !== 'land')
    .sort((a, b) => a.startedAt - b.startedAt).at(-1)
  const foreign = (held?: CloudExecution) => held &&
    (held.card !== undefined && held.card !== card || !!execution && held.machine !== execution.machine)
  if (!previous || previous.cardId !== card || !delivery.sessions.includes(previous.sessionId) ||
      foreign(delivery.cloudExecution) || foreign(previous.cloudExecution)) {
    return unverified('The saved implementation run does not have verified ownership of this task.')
  }
  const processError = verifyDeliveryRunsStopped(store.runs, delivery.deliveryId, card)
  if (processError) return unverified(processError)
  if (!previous.cwd || !verifiedWorkspace(REPO_ROOT, delivery, previous.cwd)) {
    return unverified('The saved delivery workspace is unavailable.')
  }
  const session = resumeSessionId(previous)
  const evidence = runRecoveryEvidence(previous, session, previous.failure, store.runs)
  if (!evidence.stopped) return unverified('The previous implementation has not stopped.')
  if (!session || !evidence.ownershipOk || evidence.unconfirmedCleanup) {
    return unverified('The saved implementation session or its cleanup could not be verified.')
  }
  const active = activateDelivery(store, delivery, Date.now(), execution)
  writeAudit(active, store.runs)
  return active
}

export async function reconcileCardDelivery(cardId: number, recover?: string): Promise<ReconcileResult> {
  const execution = executionOf()
  if (recover && (deliveryPhase() === 'land' || execution && (execution.card !== cardId ||
      execution.sessionKind !== 'implement' || !await executionHeld(execution)))) {
    return { kind: 'unverified', deliveryId: recover, diagnostic: 'Could not confirm authorization to recover this delivery.', retryable: false }
  }
  const reaped: RunRecord[] = []
  const restore: RunRecord[] = []
  let result: ReconcileResult
  try {
    result = withStore<ReconcileResult>((store) => {
      reap(store.runs, reaped, restore)
      const file = cardFile(cardId)
      const restoredRaw = file ? parseFrontmatter(fs.readFileSync(file, 'utf8')).meta?.restored : undefined
      const restoredAt = restoredRaw ? Date.parse(restoredRaw) : Number.NaN
      const merged = new Map<string, DeliveryRecord>()
      for (const audit of cardAudits(cardId)) merged.set(audit.deliveryId, audit)
      for (const row of store.deliveries) {
        if (row.cardId === cardId) merged.set(row.deliveryId, row)
      }
      const deliveries = [...merged.values()]
        .filter((d) => !(Number.isFinite(restoredAt) && restoredAt > d.startedAt))
        .sort((a, b) => a.startedAt - b.startedAt)
      const latest = deliveries.at(-1)
      const liveRun = store.runs.find(
        (r) =>
          r.status === 'running' &&
          r.action !== 'sub' &&
          !!r.deliveryId &&
          r.cardId === cardId,
      )
      if (liveRun) {
        return {
          kind: 'running',
          deliveryId: liveRun.deliveryId ?? latest?.deliveryId,
          sessionId: liveRun.sessionId,
          action: liveRun.action,
        }
      }
      const recovered = recover ? recoverSupersededDelivery(store, deliveries, recover, cardId, execution) : undefined
      if (recovered && 'kind' in recovered) return recovered
      const activeOrLatest = recovered ?? latest
      if (!activeOrLatest || activeOrLatest.status === 'cancelled') return { kind: 'none' }
      if (execution && activeOrLatest.cloudExecution && activeOrLatest.cloudExecution.machine !== execution.machine) {
        return { kind: 'unverified', diagnostic: 'The saved build does not match this task execution.', retryable: false }
      }
      const evidence = {
        implementationSessionId: completedImplementationSession(activeOrLatest),
        ...(recovered ? { recoveredFrom: recover } : {}),
      }
      const finished = activeOrLatest.status === 'finished' || activeOrLatest.completions?.some(c => c.finished)
      if (activeOrLatest.worktree === PROJECT_CHECKOUT && deliveryPhase() === 'land' && evidence.implementationSessionId && !inPlaceLanding(activeOrLatest)) {
        return { kind: 'unverified', deliveryId: activeOrLatest.deliveryId, retryable: false,
          diagnostic: 'The saved implementation commit could not be verified on the target branch.' }
      }
      if (finished) {
        const lastSession = activeOrLatest.sessions[activeOrLatest.sessions.length - 1]
        const code = activeOrLatest.completions?.slice().reverse().find((c) => c.commit)
        return {
          kind: 'completed',
          deliveryId: activeOrLatest.deliveryId,
          sessionId: lastSession,
          commit: activeOrLatest.landing?.commit ?? code?.commit,
          branch: activeOrLatest.targetBranch ?? code?.branch,
          ...evidence,
        }
      }
      const refused = resumeRefusal(activeOrLatest, store)
      if (refused) {
        return {
          kind: 'unverified',
          deliveryId: activeOrLatest.deliveryId,
          diagnostic: refused.error,
          retryable: false,
        }
      }
      const processError = verifyDeliveryRunsStopped(store.runs, activeOrLatest.deliveryId, cardId)
      if (processError) {
        return {
          kind: 'unverified',
          deliveryId: activeOrLatest.deliveryId,
          diagnostic: processError,
          retryable: false,
        }
      }
      const lastRun = store.runs
        .filter((r) => r.deliveryId === activeOrLatest.deliveryId && r.action !== 'sub')
        .sort((a, b) => a.startedAt - b.startedAt)
        .pop()
      const workspaceRun = lastRun?.deliveryPhase === 'land' && lastRun.cwd && path.resolve(lastRun.cwd) === REPO_ROOT
        ? undefined : lastRun?.cwd
      if (activeOrLatest.worktree && !verifiedWorkspace(REPO_ROOT, activeOrLatest, workspaceRun)) {
        return { kind: 'unverified', deliveryId: activeOrLatest.deliveryId, retryable: false,
          diagnostic: 'The saved delivery workspace is unavailable.' }
      }
      return {
        kind: 'resumable',
        deliveryId: activeOrLatest.deliveryId,
        status: activeOrLatest.status,
        sessionId: lastRun?.sessionId,
        hasSession: !!(lastRun && resumeSessionId(lastRun)),
        worktree: activeOrLatest.worktree,
        branch: activeOrLatest.branch,
        base: activeOrLatest.base,
        ...evidence,
      }
    })
  } catch (error) {
    return {
      kind: 'unverified',
      diagnostic: error instanceof Error ? error.message : String(error),
    }
  }
  for (const run of restore) await restoreCardStatus(run)
  for (const run of reaped) await settleDelivery(run)
  return result
}

export async function releaseCardDelivery(cardId: number): Promise<
  { ok: true; released: boolean; deliveryId?: string } | { ok: false; error: string; deliveryId?: string }
> {
  const execution = executionOf()
  if (execution?.card !== undefined && execution.card !== cardId) return { ok: false, error: WRONG_TASK }
  if (execution && !(await executionHeld(execution))) {
    return { ok: false, error: 'Could not confirm Cloud authorization to release the delivery lock.' }
  }
  const reaped: RunRecord[] = []
  const restore: RunRecord[] = []
  let releasedDelivery: DeliveryRecord | undefined
  let outcome: { ok: true; released: boolean; deliveryId?: string } | { ok: false; error: string; deliveryId?: string }
  try {
    outcome = withStore((store) => {
      reap(store.runs, reaped, restore)
      const active = activeIn(store, cardId)
      const bound = process.env[DELIVERY_ID_ENV]
      if (!active) {
        const released = bound && taskBuild(cardId, bound, store)
        if (!bound || released && released.steps.some(step => step.step === 'released')) {
          return { ok: true, released: false }
        }
      }
      if (!active || !taskBuild(cardId, bound ?? active.deliveryId, store) ||
          execution && active.cloudExecution && active.cloudExecution.machine !== execution.machine) {
        return { ok: false, error: 'The saved build does not match this task execution.' }
      }
      const liveRun = store.runs.find(
        (r) => r.status === 'running' && r.action !== 'sub' && (r.cardId === cardId || r.deliveryId === active.deliveryId),
      )
      if (liveRun) {
        return {
          ok: false,
          deliveryId: active.deliveryId,
          error: `The delivery lock is held by a running process (${liveRun.sessionId}).`,
        }
      }
      const processError = verifyDeliveryRunsStopped(store.runs, active.deliveryId, cardId)
      if (processError) {
        return { ok: false, deliveryId: active.deliveryId, error: processError }
      }
      const at = Date.now()
      active.status = 'failed'
      active.endedAt = at
      active.steps.push({ step: 'released', at })
      writeAudit(active, store.runs)
      releasedDelivery = { ...active }
      return { ok: true, released: true, deliveryId: active.deliveryId }
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  for (const run of restore) await restoreCardStatus(run)
  for (const run of reaped) await settleDelivery(run)
  if (releasedDelivery) await releaseCard(releasedDelivery)
  return outcome
}

export async function resumeDelivery(
  card: number,
): Promise<{ ok: boolean; deliveryId?: string; runId?: string; landed?: boolean } & Partial<RunRefusal>> {
  const execution = executionOf()
  const bound = process.env[DELIVERY_ID_ENV]
  const saved = taskBuild(card, bound)
  if (execution?.card !== undefined && execution.card !== card ||
      execution && saved?.cloudExecution && saved.cloudExecution.machine !== execution.machine || bound && !saved) {
    return { ok: false, ...refusal('deliveryTakenOver', 'The saved build does not match this task execution.') }
  }
  if (!saved) return { ok: false, ...refusal('deliveryNotFound', `No saved build for task #${card}.`) }
  if (execution && !await executionHeld(execution)) return { ok: false, ...refusal('runContinued', 'Could not confirm permission to resume this build. Try again later.') }
  const put = resumeRecord(saved.deliveryId, execution)
  if (!put.ok) return put
  const delivery = put.delivery
  if (delivery.status === 'finished') return { ok: true, deliveryId: delivery.deliveryId, landed: true }
  if (put.runId) return { ok: true, deliveryId: delivery.deliveryId, runId: put.runId }
  // The card is this delivery's again, and a delivery in flight rests at `implementing`.
  if (delivery.cardId !== null) await setCardStatus(delivery.cardId, 'implementing')
  syncAudit(delivery.deliveryId)
  return { ok: true, deliveryId: delivery.deliveryId }
}

// ---- the plan a watcher picks up -------------------------------------------

function writeSpec(spec: RunSpec): void {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true })
  fs.writeFileSync(specPathOf(spec.sessionId), JSON.stringify(spec, null, 2) + '\n')
}

export function readSpec(sessionId: string): RunSpec | null {
  try {
    const spec = JSON.parse(fs.readFileSync(specPathOf(sessionId), 'utf8')) as RunSpec
    return spec && Array.isArray(spec.plan?.argv) ? spec : null
  } catch {
    return null
  }
}

function dropSpec(sessionId: string): void {
  try {
    fs.unlinkSync(specPathOf(sessionId))
  } catch {
    // never written, or already gone
  }
}

// ---- the shared-file lock, across processes --------------------------------

/** True when this action rewrites the board's shared files, and so may only run one at a
 *  time across every process on this board. */
export const needsIndexLock = (action: AgentAction): boolean => action === 'reject'

// How long a queued run waits for its turn before giving up. The one ahead of it is
// a real agent run, so this is measured in the length of one of those, not in the
// milliseconds a board write takes.
const INDEX_WAIT_MS = 60 * 60_000
const INDEX_POLL_MS = 500

/** Wait for the shared-file lock and hand back the release. Polls instead of blocking, so
 *  the waiting process can still answer a stop while it queues. `giveUp` is asked on every
 *  turn — a run stopped while queued never spawns. */
export async function acquireIndexLock(giveUp: () => boolean): Promise<(() => void) | null> {
  const until = Date.now() + INDEX_WAIT_MS
  const holder = path.join(INDEX_LOCK, 'holder')
  for (;;) {
    if (giveUp()) return null
    try {
      fs.mkdirSync(INDEX_LOCK, { recursive: false })
      fs.writeFileSync(holder, String(process.pid))
      return () => fs.rmSync(INDEX_LOCK, { recursive: true, force: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        fs.mkdirSync(path.dirname(INDEX_LOCK), { recursive: true })
        continue
      }
      if (code !== 'EEXIST') throw err
      // Held. Whoever holds it writes their pid in; if that process is gone, so is their
      // claim — a run killed mid-flight must not lock the board out for good.
      if (!pidAlive(Number(readHolder(holder)))) {
        fs.rmSync(INDEX_LOCK, { recursive: true, force: true })
        continue
      }
      if (Date.now() > until) return null
      await sleep(INDEX_POLL_MS)
    }
  }
}

function readHolder(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    // The folder exists but the pid file hasn't landed yet — a race of milliseconds. Read
    // it as alive so the waiter waits rather than breaking a lock that was just taken.
    return String(process.pid)
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
