// Starting a run, in the two steps every run takes.
//
// Write it down, then hand it to a process of its own. It is one function because there is
// more than one caller: the command a person types, and the watcher of a run that has just
// ended and is starting the refine that follows it. Both take the same two steps in the
// same order, and a run started either way is the same run.
//
// On a Cloud board there is a step in front of them: the card's workspace lock. It is taken
// BEFORE the record is written, so a card another machine is holding — or a workspace this
// machine cannot reach — refuses the run and leaves nothing behind (#398).

import { deliveryPhase, TASK_IMAGES_ENV } from './env'
import { randomUUID } from 'node:crypto'

import { spawnWatcher } from './launch'
import { claimRunPictures, copyRunPictures, returnRunPictures } from './pictures'
import { deliveryFor, pendingDeliveryRun } from './deliveries'
import { readRuns } from './store'
import { buildRun } from './prompts'
import { NEEDS_CLOUD, NOT_DOWNLOADED, pinMissing, studiosReachable } from './cloud-studios'
import { cardStudioId, noStudioMessage, studioFor } from './studios'
import { carriedSession, closeRun, markSpawned, openResume, openRun, peekRun, preparePlanningCarry, type ResumeOptions } from './sessions'
import type { CodexStopVerification } from './harnesses/codex/verify'
import { runRuntimeById } from './runtimes'
import { ExecutionError } from './harnesses/shared/failures'
import { executionOf } from '../cloud/execution'
import { isSessionMissingFailure } from './retry'
import { refusal, retiredStudioRun, type AgentRequest, type RunRecord, type RunRefusal } from './types'

/** Open a run and spawn its watcher. `spawned` false means nothing is watching it — the
 *  record is there but no process will ever report on it, which is the caller's to raise. */
export async function startRun(req: AgentRequest): Promise<{ run: RunRecord; spawned: boolean } | RunRefusal> {
  const short = retiredStudioRun(req.action) ?? studioRefusal(req)
  if (short) return short
  const delivery = req.action === 'implement' ? deliveryFor(req) : undefined
  const bound = req.carry?.resumeId && executionOf()?.sessionKind === 'implement'
  if (delivery && req.session !== 'new' && !bound && deliveryPhase() !== 'land') {
    const previous = pendingDeliveryRun(delivery, readRuns())
    if (previous) return startResume(previous.sessionId, { deliveryId: delivery.deliveryId, notes: req.notes, exact: true })
  }
  const verifiedPlanning = await preparePlanningCarry(req)
  // Approve moves the card on only once its run is cleared to start (#1790).
  return open(req, randomUUID(), verifiedPlanning)
}

export function studioRefusal(req: AgentRequest): RunRefusal | null {
  if (!Number.isInteger(req.id)) return null
  if (!studiosReachable().ok) return refusal('needsCloud', NEEDS_CLOUD)
  if (pinMissing()) return refusal('studioOffline', NOT_DOWNLOADED)
  if (deliveryFor(req)) return null
  const id = cardStudioId(req.id as number)
  const flow = studioFor(id)
  if (!flow) return refusal('studioUnknown', noStudioMessage(id), { card: String(req.id), studio: id })
  return null
}

/** Start a sub-run of the live run `parentId` (#1421): the same agent, in the same folder, on
 *  the parent's runtime unless one is named. It takes no card lock and passes no gate the
 *  parent already passed. */
export function startSubRun(parentId: string, prompt: string, runtime?: string): { run: RunRecord; spawned: boolean } | RunRefusal {
  const parent = peekRun(parentId)
  if (!parent || parent.status !== 'running') return refusal('runNotFound', `run ${parentId.slice(0, 8)} is not running here`, { id: parentId })
  if (parent.action === 'sub') return refusal('subRunNested', 'a sub-run cannot start sub-runs of its own')
  const inherited = parent.runtime && runRuntimeById(parent.runtime) ? parent.runtime : undefined
  return open(
    {
      action: 'sub',
      id: parent.cardId ?? undefined,
      parentId,
      description: prompt,
      specAgent: parent.agent,
      runtime: runtime ?? inherited,
    },
    randomUUID(),
  )
}

/** What this run is written down from (#517): the pictures pasted into the create sheet
 *  become the run's own — the box is renamed after it, so the log prune takes them with the
 *  log — and `pictures` is always what was claimed out of that box. A request that names a
 *  file itself names a path on this machine, and these come from a browser, so it is dropped
 *  rather than followed. */
export function runAsk(req: AgentRequest, sessionId: string): AgentRequest {
  const staged = process.env[TASK_IMAGES_ENV]
  delete process.env[TASK_IMAGES_ENV]
  const execution = executionOf()
  const files: unknown = staged && execution?.card !== undefined && execution.card === req.id ? JSON.parse(staged) : undefined
  const pictures = claimRunPictures(req.box, sessionId, req.shots)
  if (Array.isArray(files) && files.every(file => typeof file === 'string')) pictures.push(...copyRunPictures(sessionId, files))
  return {
    ...req,
    box: undefined,
    shots: undefined,
    pictures: pictures.length ? pictures : undefined,
  }
}

function open(
  req: AgentRequest,
  sessionId: string,
  verifiedPlanning?: ReadonlyMap<string, CodexStopVerification>,
): { run: RunRecord; spawned: boolean } | RunRefusal {
  // A run refused below gives its pictures back — the sheet is still up with its words.
  const ask = runAsk(req, sessionId)
  // A card's planning carries its own session on (#1304), where there is one to carry, and
  // its log opens by saying which it was (#1309).
  let planning: ReturnType<typeof carriedSession>
  try {
    planning = carriedSession(ask, verifiedPlanning)
  } catch (error) {
    returnRunPictures(sessionId, req.box)
    if (error instanceof ExecutionError && isSessionMissingFailure(error.failure)) {
      return refusal('runSessionMissing', error.failure.summary)
    }
    throw error
  }
  const carried = planning?.carried
  const { prompt, notes } = buildRun(carried ? { ...ask, session: carried.fork ? 'fork' : 'resume' } : ask, false)
  if (planning) notes.unshift(planning.note)
  const opened = openRun(ask, prompt, notes, sessionId, carried, true)
  if ('error' in opened) {
    returnRunPictures(sessionId, req.box)
    return opened
  }
  const { run } = opened
  const pid = spawnWatcher(run.sessionId)
  markSpawned(run.sessionId, pid)
  return { run, spawned: pid !== undefined }
}

/** Continue the saved harness conversation through the same path as the Resume command. */
export async function startResume(id: string, options?: boolean | ResumeOptions): Promise<{ run: RunRecord; spawned: boolean } | RunRefusal> {
  const opened = await openResume(id, options)
  if ('error' in opened) return opened
  const pid = spawnWatcher(opened.run.sessionId)
  markSpawned(opened.run.sessionId, pid)
  if (pid === undefined) await closeRun(opened.run.sessionId, { status: 'error', code: null, error: 'Could not start the resumed run watcher.', errorWhy: [{ kind: 'resumeUnstarted' }] })
  return { run: opened.run, spawned: pid !== undefined }
}
