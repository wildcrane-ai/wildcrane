import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'

import { saveStudioSession } from '../../cli/src/lib/agent/cloud-studios'
import { makeFailure } from '../../cli/src/lib/agent/retry'
import { readDeliveryState } from '../../cli/src/lib/machine/run-state'
import type { Job } from '../src/api'
import { kept } from '../src/cache'
import { flowRunEvidence, taskSessionMatches, type FlowDeps } from '../src/flow'
import { checkpointRecovery, replyRecovery, type Checkpoint } from '../src/recovery'

it('keeps paused projects and rejects foreign conversations in both execution state layouts', async t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-run-state-')))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const board = path.join(cwd, '.akb', 'kanban')
  const state = path.join(cwd, '.akb', 'state')
  fs.mkdirSync(path.join(board, 'todo'), { recursive: true })
  fs.writeFileSync(path.join(board, 'config.md'), '')
  fs.mkdirSync(state)
  const run = { sessionId: 'saved', resumeId: 'conversation', cardId: 2, action: 'implement', harness: 'codex', startedAt: 1 }
  const delivery = { deliveryId: 'build', cardId: 2, status: 'active', worktree: '.akb/worktrees/build/work' }
  const legacy = path.join(state, 'sessions.json')
  fs.writeFileSync(legacy, JSON.stringify({ runs: [run], deliveries: [delivery] }))
  const ws = { cwd, board, number: 1, task: 'task', cloudTask: 'task', project: 'project' }
  const matches = () => taskSessionMatches(ws, {} as FlowDeps, run.resumeId, true)
  saveStudioSession('other-task', 'studio-foreign', { studio: 'wf_builtin_coding', version: 1 })
  assert.equal(await taskSessionMatches(ws, {} as FlowDeps, 'studio-foreign', true), false)
  for (const split of [false, true]) {
    if (split) {
      fs.mkdirSync(path.join(state, 'runs'))
      fs.mkdirSync(path.join(state, 'deliveries'))
      fs.writeFileSync(path.join(state, 'runs/saved.json'), JSON.stringify(run))
      fs.writeFileSync(path.join(state, 'deliveries/build.json'), JSON.stringify(delivery))
      fs.renameSync(legacy, legacy + '.migrated')
      fs.writeFileSync(legacy, JSON.stringify({ runs: [{ ...run, cardId: 1 }], deliveries: [] }))
    }
    assert.equal(kept(cwd), true)
    assert.equal(await matches(), false)
    assert.equal(readDeliveryState(state, 'build')?.worktree, delivery.worktree)
  }
  fs.writeFileSync(path.join(state, 'deliveries/build.json'), JSON.stringify({ ...delivery, status: 'finished' }))
  assert.equal(kept(cwd), false)
})

it('allows safe replay for pre-submit Antigravity setup failures while guarding post-submit sessions', async t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-recovery-invariants-')))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const baseJob = (extra: Partial<Job> = {}): Job => ({
    id: 'job-2',
    runtime: 'antigravity',
    prompt: 'hello',
    attachments: [],
    ...extra,
  } as Job)

  // 1. Pre-submit setup failure on a protocol Antigravity fork or fresh turn is safely replayable.
  const preSubmitFork: Checkpoint = {
    started: true,
    tracksSubmission: true,
    effects: false,
    pending: [],
    forkSource: 'discussion-1',
    failure: makeFailure('runtime', 'Unknown model ID: gemini-4-neon', { code: 'antigravity_temporary' }),
  }
  const forkJob = baseJob({ fork: true, resume: 'discussion-1', chat: { message: 'm1', body: 'hi' } })
  assert.equal(checkpointRecovery(forkJob, preSubmitFork, true, preSubmitFork.failure, false), 'replay')
  assert.deepEqual(replyRecovery(forkJob, preSubmitFork, true), { safe: true, stopped: true, resumable: false })

  // Even if session/new had written a temporary empty session before model switch failed, pre-submit replay stays safe.
  const preSubmitFresh: Checkpoint = {
    started: true,
    tracksSubmission: true,
    effects: false,
    pending: [],
    session: 'empty-new-session',
    failure: makeFailure('runtime', 'Unknown model ID: gemini-999-typo', { code: 'invalid_model' }),
  }
  assert.equal(checkpointRecovery(baseJob(), preSubmitFresh, true, preSubmitFresh.failure, true), 'replay')

  // 2. Once submitted or side effects occurred, missing original session stays strictly unsafe.
  const postSubmitMissing: Checkpoint = {
    started: true,
    tracksSubmission: true,
    submitted: true,
    effects: false,
    pending: [],
    failure: makeFailure('runtime', 'Turn failed', { code: 'antigravity_error' }),
  }
  assert.equal(checkpointRecovery(forkJob, postSubmitMissing, true, postSubmitMissing.failure, false), 'unsafe')
  assert.equal(checkpointRecovery(forkJob, postSubmitMissing, true, postSubmitMissing.failure, true), 'unsafe')
  assert.deepEqual(replyRecovery(forkJob, postSubmitMissing, true), { safe: false, stopped: true, resumable: false })

  // Continuing an existing conversation whose session went missing must never silently replay into a fresh session.
  const carriedJob = baseJob({ resume: 'existing-conv', fork: false })
  const missingExisting: Checkpoint = {
    started: true,
    tracksSubmission: true,
    effects: false,
    pending: [],
    session: 'existing-conv',
    failure: makeFailure('runtime', 'Session missing', { code: 'session_not_found' }),
  }
  assert.equal(checkpointRecovery(carriedJob, missingExisting, true, missingExisting.failure, false), 'unsafe')
  assert.equal(checkpointRecovery(carriedJob, missingExisting, true, missingExisting.failure, true), 'unsafe')

  // 3. Flow evidence: pre-submit Antigravity fork failure unblocks manual "Continue execution",
  // while post-submit failure without a session remains blocked with a diagnostic.
  const board = path.join(cwd, '.akb', 'kanban')
  const state = path.join(cwd, '.akb', 'state')
  fs.mkdirSync(path.join(board, 'todo'), { recursive: true })
  fs.mkdirSync(path.join(state, 'runs'), { recursive: true })
  fs.writeFileSync(path.join(board, 'config.md'), '')
  const ws = { cwd, board, number: 2082, task: 'task_2082', cloudTask: 'task_2082', project: 'proj' }
  const makeFlowJob = (sessionFrom: string, extra: Partial<Job> = {}): Job => baseJob({
    id: 'job-manual-continue',
    task: 'task_2082',
    number: 2082,
    sessionKind: 'refine',
    fork: true,
    resume: 'discussion-1',
    manualRecovery: true,
    flow: { verb: 'refine', resume: true, session_from: sessionFrom } as Job['flow'],
    ...extra,
  })
  const makeDeps = (runs: unknown[]): FlowDeps => {
    const script = path.join(cwd, `fake-akb-${Math.random().toString(36).slice(2)}.mjs`)
    fs.writeFileSync(script, `console.log(JSON.stringify({ ok: true, runs: ${JSON.stringify(runs)} }))\n`)
    return {
      machineId: 'machine-1',
      stopMs: 1_000,
      runtimes: async () => [],
      api: {} as FlowDeps['api'],
      akb: {
        command: process.execPath,
        args: [script],
        shim: path.join(cwd, 'shim'),
        version: '0.11.154',
      },
    }
  }

  const preSubmitRun = {
    sessionId: 'run-pre-submit',
    cardId: 2082,
    action: 'clarify',
    status: 'error',
    harness: 'antigravity',
    startedAt: 1,
    endedAt: 2,
    unsubmitted: true,
    continues: { resumeId: 'discussion-1', fork: true },
    cloudExecution: { job: 'job-1', machine: 'machine-1', sessionKind: 'refine', card: 2082 },
    failure: makeFailure('runtime', 'Unknown model ID: gemini-4-neon', { code: 'antigravity_temporary' }),
  }
  const preEvidence = await flowRunEvidence(ws, makeFlowJob('job-1'), makeDeps([preSubmitRun]), 'job-1')
  assert.equal(preEvidence.stopped, true)
  assert.equal(preEvidence.diagnostic, undefined)
  assert.equal(preEvidence.run, undefined)

  const postSubmitRun = {
    ...preSubmitRun,
    sessionId: 'run-post-submit',
    submitted: true,
    unsubmitted: undefined,
    failure: makeFailure('runtime', 'Interrupted after submit', { code: 'antigravity_error' }),
  }
  const postEvidence = await flowRunEvidence(ws, makeFlowJob('job-1'), makeDeps([postSubmitRun]), 'job-1')
  assert.equal(postEvidence.stopped, true)
  assert.ok(postEvidence.diagnostic)
})
