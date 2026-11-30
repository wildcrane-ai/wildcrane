import { stampLeavingIn } from '../../cli/src/lib/leaving'
import { conflictList } from '../../cli/src/lib/shared/board-conflicts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { readCheckpoint, saveCheckpoint } from '../src/recovery'
import { runnerHome } from '../src/home'
import { openTaskFolder, pullChanges } from '../src/task-folder'
import { until } from './fake-cloud'
import { cloud, cached, fakeRuntime, planned, start, flowFixture, useCustomStudio } from './runner-harness'

describe('flow jobs (#2020)', () => {
  const { board, typed, calls, runtimeFor, cardCalls, flowJob } = flowFixture()

  it('lands an in-place implementation using the original run and rejects a mismatched checkout', async () => {
    const todo = 'todo/2-pricing.md'
    cloud.put({ 'config.md': '# Board\n', [todo]: '---\ntitle: Pricing\nstudio: coding\nquestions: []\n---\n' })
    const project = cached()
    fs.mkdirSync(project, { recursive: true })
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', project, ...args], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trimEnd()
    }
    git('init', '-qb', 'main')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'Task result')
    const commit = git('rev-parse', 'HEAD')
    const flow = { verb: 'implement', card: 2 }
    process.env.FAKE_AKB = JSON.stringify({ implement: { trackExecution: true, cwd: project, agentSession: 'impl-in-place-sess',
      result: 'Passed pricing checks.', delivery: { id: 'd1', status: 'active' } } })
    const built = await flowJob('implement-in-place', { ...flow, phase: 'implement' })
    assert.deepEqual(built.report?.landReady, { deliveryId: 'd1' })

    const land = { ...flow, phase: 'land' as const, land_from: built.id, delivery_id: 'd1' }
    const saved = { kind: 'resumable', deliveryId: 'd1', status: 'active', worktree: '.', branch: 'main' }
    process.env.FAKE_AKB = JSON.stringify({ reconcile: saved })
    git('switch', '-qc', 'another-branch')
    const wrong = await flowJob('land-wrong-branch', land, { resume: 'impl-in-place-sess' })
    assert.equal(wrong.outcome, 'failed')
    assert.match(wrong.reason ?? '', /could not be verified/)
    assert.equal(cardCalls().length, 1)
    git('switch', '-q', 'main')

    fs.rmSync(path.join(board(), '.fake/reconcile-attempts.json'))
    process.env.FAKE_AKB = JSON.stringify({ reconcile: [saved, { kind: 'completed', deliveryId: 'd1', commit, branch: 'main' }],
      implement: { trackExecution: true, agentSession: 'impl-in-place-sess', delivery: { id: 'd1', status: 'finished' } } })
    const landed = await flowJob('land-in-place', land, { resume: 'impl-in-place-sess' })
    assert.equal(landed.outcome, 'done', landed.reason)
    assert.deepEqual(landed.report?.landing, { commit, branch: 'main' })
    assert.equal(git('rev-parse', 'HEAD'), commit)
    assert.ok(cardCalls().some(call => call.includes('implement 2 --session impl-in-place-sess')))
  })

  it('hands off saved implementation even if a Preview approval is attached to its job', async () => {
    const todo = 'todo/2-pricing.md'
    cloud.put({ 'config.md': '# Board\n', [todo]: '---\ntitle: Pricing\nstudio: coding\nquestions: []\n---\n' })
    const worktree = '.akb/worktrees/d1/work'
    const work = path.join(cached(), worktree)
    fs.mkdirSync(cached(), { recursive: true })
    const gitIn = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trimEnd()
    }
    const git = (...args: string[]) => gitIn(work, ...args)
    const projectGit = (...args: string[]) => gitIn(cached(), ...args)
    const branch = 'akb/d1'
    projectGit('init', '-qb', 'main')
    fs.writeFileSync(path.join(cached(), 'tracked.txt'), 'Base')
    projectGit('add', 'tracked.txt')
    projectGit('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Base')
    projectGit('worktree', 'add', '-qb', branch, work)
    const base = git('rev-parse', 'HEAD')
    fs.writeFileSync(path.join(work, 'tracked.txt'), 'Modified')
    fs.writeFileSync(path.join(work, 'new.txt'), 'New')
    const dirty = git('status', '--porcelain')
    assert.equal(dirty, ' M tracked.txt\n?? new.txt')

    const flow = { verb: 'implement', review_revision: 1, review_stages: [] }
    const review = { revision: 1, plan: { previews: ['draft'], rule: 'Approve before publishing.' }, stages: [] }
    const gate = path.join(runnerHome(), 'review-1247-gate')
    const active = { kind: 'resumable', deliveryId: 'd1', status: 'active', worktree, branch, base }
    cloud.task.review = review
    process.env.FAKE_AKB = JSON.stringify({ implement: { gates: [gate], trackExecution: true,
      result: 'Preview submitted.', delivery: { id: 'd1', status: 'active' } }, reconcile: [{ kind: 'none' }, active] })
    const built = flowJob('implement-review-1247', { ...flow, phase: 'implement' }, { taskReview: review })
    await until(() => fs.existsSync(path.join(board(), '.fake/agent-board')))
    const stage = { id: 'approval-2', job: 'implement-review-1247', status: 'waiting_review' as const, preview: 'draft', revision: 2,
      snapshot: { evidence: { content: { draft: { body: 'Saved preview.', sources: [] } } } } }
    cloud.task.review = { ...review, revision: 2, stages: [stage] }
    fs.writeFileSync(gate, '')
    const ended = await built
    assert.equal(ended.outcome, 'done', ended.reason)
    assert.deepEqual(ended.report?.landReady, { deliveryId: 'd1' })
    assert.equal(ended.report?.deliveryCompleted, undefined)
    assert.equal(cardCalls().length, 1)
    assert.ok(cloud.file(todo))
    assert.equal(git('status', '--porcelain'), dirty)
  })

  it('finishes Land after its Cloud archive while the local card is still in todo', async () => {
    useCustomStudio()
    await flowJob('prepare-direct-land', { verb: 'create', studio: 'wf_custom' })
    const card = 'todo/2-pricing-page.md'
    const archive = '.archive/2-pricing-page.md'
    const review = { revision: 1, plan: [], stages: [] }
    cloud.task.review = review
    const flow = { verb: 'implement', studio: 'wf_custom', card: 2, review_revision: 1, review_stages: [] }
    process.env.FAKE_AKB = JSON.stringify({
      implement: { trackExecution: true, agentSession: 'direct-implementation', delivery: { id: 'direct', status: 'active' } },
    })
    const built = await flowJob('build-direct-land', { ...flow, phase: 'implement' }, { taskReview: review, sessionKind: 'implement' })
    assert.equal(built.outcome, 'done', built.reason)
    const worktree = '.akb/worktrees/direct/work'
    fs.mkdirSync(path.join(cached(), worktree), { recursive: true })
    fs.mkdirSync(path.join(cached(), worktree, '../base'))
    const gate = path.join(runnerHome(), 'direct-land-gate')
    process.env.FAKE_AKB = JSON.stringify({
      reconcile: [{ kind: 'resumable', deliveryId: 'direct', status: 'active', worktree }, { kind: 'completed', deliveryId: 'direct' }],
      implement: { gates: [gate], trackExecution: true, agentSession: 'direct-implementation',
        keep: {}, delivery: { id: 'direct', status: 'active' } },
    })
    const pending = flowJob('direct-land', { ...flow, phase: 'land', land_from: built.id, delivery_id: 'direct' },
      { taskReview: review, sessionKind: 'implement', resume: 'direct-implementation' })
    const landJob = cloud.jobs.get('direct-land')!
    await until(() => landJob.state === 'finished' ||
      landJob.events.some(event => event.kind === 'message' && event.data?.text === `Waiting for ${path.basename(gate)}.`), 15_000)
    assert.equal(cloud.jobs.get('direct-land')?.state, 'claimed', cloud.jobs.get('direct-land')?.reason)
    const text = fs.readFileSync(path.join(board(), card), 'utf8') + '\nDelivered in this session.\n'
    fs.writeFileSync(path.join(board(), card), text)
    const content = stampLeavingIn(text, '2026-11-27', null)
    cloud.put({ [card]: null, [archive]: content })
    cloud.taskStatus.task_1 = 'done'
    assert.equal(fs.existsSync(path.join(board(), archive)), false)
    fs.writeFileSync(gate, '')
    const land = await pending
    assert.equal(land.outcome, 'done', land.reason)
    assert.equal(land.report?.processesStopped, true)
    assert.equal(land.report?.archive?.path, archive)
    assert.equal(fs.readFileSync(path.join(board(), archive), 'utf8'), content)
    assert.equal(conflictList(board()).length, 0)
  })

  it('hands off a non-Git Studio, resumes Land for a missing archive, and refreshes a refused archive receipt', async () => {
    useCustomStudio()
    start('', { syncBackoff: () => 400 })
    await flowJob('prepare-land', { verb: 'create', studio: 'wf_custom' })
    const revision = 1
    const review = { revision, plan: [], stages: [] }
    cloud.task.review = review
    const flow = { verb: 'implement', studio: 'wf_custom', card: 2, review_revision: revision, review_stages: [] }
    process.env.FAKE_AKB = JSON.stringify({
      implement: { trackExecution: true, agentSession: 'implementation-session', cwd: cached(), result: 'Saved files.', delivery: { id: 'd1', status: 'active' } },
    })
    const built = await flowJob('implement-land', { ...flow, phase: 'implement' }, { taskReview: review, sessionKind: 'implement' })
    assert.equal(built.outcome, 'done', built.reason)
    assert.deepEqual(built.report?.landReady, { deliveryId: 'd1' })
    const runs = JSON.parse(fs.readFileSync(path.join(board(), '.fake/runs.json'), 'utf8')) as
      { sessionId: string; cloudExecution?: { job: string } }[]
    const implementationRun = runs.find(run => run.cloudExecution?.job === built.id)?.sessionId
    assert.ok(implementationRun)
    assert.ok(cloud.file('todo/2-pricing-page.md'))
    assert.equal(cloud.file('.archive/2-pricing-page.md'), null)

    const resumable = { kind: 'resumable', deliveryId: 'd1', status: 'active' }
    process.env.FAKE_AKB = JSON.stringify({
      reconcile: [resumable, { kind: 'completed', deliveryId: 'd1' }],
      implement: { trackExecution: true, agentSession: 'implementation-session', delivery: { id: 'd1', status: 'active' } },
      resume: { keep: {}, spent: { costUsd: 0.5 } },
    })
    cloud.boardWritesUnavailable = true
    const landing = flowJob('land', { ...flow, phase: 'land', land_from: built.id, delivery_id: 'd1' },
      { taskReview: review, sessionKind: 'implement', resume: 'implementation-session' })
    await until(() => !!readCheckpoint('land')?.syncRetries?.publish || cloud.jobs.get('land')?.state === 'finished', 15_000)
    assert.equal(cloud.jobs.get('land')?.state, 'claimed', cloud.jobs.get('land')?.reason)
    assert.ok(fs.existsSync(path.join(board(), '.archive/2-pricing-page.md')))
    assert.equal(cloud.file('.archive/2-pricing-page.md'), null)
    const archive = '.archive/2-pricing-page.md'
    const staleReceipt = 'The current card and attachment archive versions must be synchronized.'
    let finishAttempts = 0
    cloud.refuseJobFinish = (id, report) => {
      if (id !== 'land') return
      finishAttempts++
      if (finishAttempts === 1) {
        cloud.put({ [archive]: cloud.file(archive)! + '\nCloud edit.\n' })
        return staleReceipt
      }
      if (report?.archive?.seq !== cloud.head) return staleReceipt
    }
    const launches = cardCalls().length
    cloud.boardWritesUnavailable = false
    const landed = await landing
    assert.equal(landed.outcome, 'done', landed.reason)
    assert.equal(landed.report?.archive?.path, '.archive/2-pricing-page.md')
    assert.equal(landed.report?.processesStopped, true)
    assert.equal(finishAttempts, 2)
    assert.equal(cardCalls().length, launches)
    assert.ok(!landed.events.some(e => JSON.stringify(e).includes(staleReceipt) || e.kind === 'error'))
    assert.ok(!landed.report?.retries?.length)
    assert.match(fs.readFileSync(path.join(board(), archive), 'utf8'), /Cloud edit/)
    assert.equal(cloud.file('todo/2-pricing-page.md'), null)
    const resumed = JSON.parse(fs.readFileSync(path.join(board(), '.fake/land-resume.json'), 'utf8'))
    assert.equal(resumed.session, 'implementation-session')
    assert.ok(cardCalls().some(call => call.includes('implement 2 --session implementation-session')))
    assert.match(resumed.diagnostic, /before task #2 was archived/)

    const callsBefore = cardCalls().length
    process.env.FAKE_AKB = JSON.stringify({ reconcile: { kind: 'completed', deliveryId: 'd1' } })
    const recovered = await flowJob('land-writeback', { ...flow, phase: 'land', land_from: built.id, delivery_id: 'd1', session_from: landed.id }, { taskReview: review, sessionKind: 'implement', resume: 'implementation-session' })
    assert.equal(recovered.outcome, 'done', recovered.reason)
    assert.deepEqual(recovered.report?.archive, landed.report?.archive)
    assert.equal(recovered.report?.costUsd, undefined)
    assert.equal(cardCalls().length, callsBefore)

    const authorizationChanged = 'Land no longer has review authorization.'
    cloud.refuseJobFinish = (id, report) => id === 'land-review-refused' && report?.archive ? authorizationChanged : undefined
    const refused = await flowJob('land-review-refused', { ...flow, phase: 'land', land_from: built.id, delivery_id: 'd1' },
      { taskReview: review, language: 'en', sessionKind: 'implement', resume: 'implementation-session' })
    assert.equal(refused.outcome, 'failed')
    const action = 'Land review authorization changed. Confirm the current review and resume the task.'
    assert.equal(refused.reason, action)
    assert.ok(refused.events.some(e => e.kind === 'error' && JSON.stringify(e).includes(action)))
    assert.ok(!refused.events.some(e => JSON.stringify(e).includes(authorizationChanged)))
    assert.equal(cardCalls().length, callsBefore)
  })

  it('recovers Implement by delivery and continues Land on its original native session', async () => {
    useCustomStudio()
    await flowJob('prepare-strict-land', { verb: 'create', studio: 'wf_custom' })
    const review = { revision: 1, plan: [], stages: [] }
    cloud.task.review = review
    const flow = { verb: 'implement', studio: 'wf_custom', card: 2, review_revision: 1, review_stages: [] }
    const worktree = '.akb/worktrees/d-strict/work'
    fs.mkdirSync(path.join(cached(), worktree), { recursive: true })
    fs.mkdirSync(path.join(cached(), worktree, '../base'))
    process.env.FAKE_AKB = JSON.stringify({
      implement: {
        trackExecution: true,
        harness: 'claude-code',
        agentSession: 'strict-impl-session',
        spent: { usage: { input: 500, cacheCreation: 0, cacheRead: 100, output: 120 }, costUsd: 0.8 },
        delivery: { id: 'd-strict', status: 'active' },
      },
    })
    const built = await flowJob('impl-strict', { ...flow, phase: 'implement' },
      { taskReview: review, sessionKind: 'implement', runtime: 'claude-code' })
    assert.equal(built.outcome, 'done', built.reason)
    assert.equal(built.report?.usage?.input, 500)
    assert.equal(built.report?.costUsd, 0.8)

    const runsFile = path.join(board(), '.fake/runs.json')
    const buildRuns = JSON.parse(fs.readFileSync(runsFile, 'utf8'))
    const original = buildRuns.find((run: { cloudExecution?: { job: string } }) => run.cloudExecution?.job === built.id)
    assert.ok(original)
    const resumable = { kind: 'resumable', deliveryId: 'd-strict', status: 'active', worktree, sessionId: original.sessionId }
    const launchesBefore = cardCalls().length
    const implFlow = { ...flow, phase: 'implement' as const, resume: true, delivery_id: 'd-strict' }
    const pinned = { taskReview: review, sessionKind: 'implement' as const, runtime: 'claude-code' as const }
    process.env.FAKE_AKB = JSON.stringify({ reconcile: resumable })
    const recovered = await flowJob('impl-recover', { ...implFlow, session_from: built.id }, pinned)
    assert.equal(recovered.outcome, 'done', recovered.reason)
    assert.equal(recovered.report?.session, 'strict-impl-session')
    assert.deepEqual(recovered.report?.landReady, { deliveryId: 'd-strict' })
    process.env.FAKE_AKB = JSON.stringify({ reconcile: { kind: 'completed', deliveryId: 'd-strict', sessionId: original.sessionId } })
    const synced = await flowJob('impl-sync-recover', { ...implFlow, session_from: recovered.id }, pinned)
    assert.equal(synced.outcome, 'done', synced.reason)
    assert.equal(synced.report?.session, 'strict-impl-session')
    assert.deepEqual(synced.report?.landReady, { deliveryId: 'd-strict' })

    saveCheckpoint('impl-replay-writeback', { pending: [], started: false,
      completed: { outcome: 'done', report: { card: 2, landReady: { deliveryId: 'd-strict' } } } })
    const replayed = await flowJob('impl-replay-writeback', implFlow, pinned)
    assert.equal(replayed.outcome, 'done', replayed.reason)
    assert.equal(replayed.report?.session, 'strict-impl-session')
    assert.equal(cardCalls().length, launchesBefore)

    const landFlow = { ...flow, phase: 'land' as const, land_from: replayed.id, delivery_id: 'd-strict' }
    process.env.FAKE_AKB = JSON.stringify({ reconcile: resumable })
    const wrongRuntime = await flowJob('land-wrong-runtime', landFlow,
      { taskReview: review, sessionKind: 'implement', runtime: 'codex', resume: 'strict-impl-session' })
    assert.equal(wrongRuntime.outcome, 'failed')
    assert.match(wrongRuntime.reason ?? '', /original Implement runtime does not match/)
    assert.equal(cardCalls().length, launchesBefore)

    const wrongSession = await flowJob('land-wrong-session', landFlow,
      { ...pinned, resume: 'different-session' })
    assert.equal(wrongSession.outcome, 'failed')
    assert.match(wrongSession.reason ?? '', /does not match the original Implement session/)
    assert.equal(cardCalls().length, launchesBefore)

    process.env.FAKE_AKB = JSON.stringify({ reconcile: resumable, implement: { missingSession: true } })
    const missingNative = await flowJob('land-missing-native', landFlow, pinned)
    assert.equal(missingNative.outcome, 'failed')
    assert.match(missingNative.reason ?? '', /original Implement session is unavailable/)
    assert.equal(missingNative.report?.sessionReset, undefined)
    assert.ok(cardCalls().slice(launchesBefore).some(call => call.includes('implement 2 --session strict-impl-session')))
    assert.ok(!cardCalls().slice(launchesBefore).some(call => call.includes('--fresh') || call.includes('--new-session')))

    fs.rmSync(path.join(board(), '.fake/reconcile-attempts.json'), { force: true })
    process.env.FAKE_AKB = JSON.stringify({
      reconcile: [resumable, { kind: 'completed', deliveryId: 'd-strict' }],
      implement: {
        trackExecution: true,
        harness: 'claude-code',
        agentSession: 'strict-impl-session',
        spent: { usage: { input: 90, cacheCreation: 0, cacheRead: 400, output: 35 }, costUsd: 0.15 },
        delivery: { id: 'd-strict', status: 'finished' },
      },
    })
    const retried = await flowJob('land-retry-strict', { ...landFlow, land_from: undefined, session_from: missingNative.id },
      { ...pinned, resumeCostUsd: 0.8 })
    assert.equal(retried.outcome, 'done', retried.reason)
    assert.equal(retried.report?.usage?.input, 90)
    assert.equal(retried.report?.costUsd, 0.15)
    assert.equal(fs.readFileSync(path.join(board(), '.fake/session-cost'), 'utf8'), '0.8')

    fs.renameSync(path.join(board(), '.archive/2-pricing-page.md'), path.join(board(), 'todo/2-pricing-page.md'))
    cloud.put({ 'todo/2-pricing-page.md': fs.readFileSync(path.join(board(), 'todo/2-pricing-page.md'), 'utf8'), '.archive/2-pricing-page.md': null })
    process.env.FAKE_AKB = JSON.stringify({ reconcile: { ...resumable, sessionId: undefined } })
    const launchesBeforeForeign = cardCalls().length
    fs.writeFileSync(runsFile, JSON.stringify([...buildRuns, { ...original, sessionId: 'ambiguous', resumeId: 'other-session' }]))
    const ambiguous = await flowJob('land-ambiguous-session', landFlow, pinned)
    assert.equal(ambiguous.outcome, 'failed')
    assert.match(ambiguous.reason ?? '', /could not be verified/)
    assert.equal(cardCalls().length, launchesBeforeForeign)

    original.cloudExecution.machine = 'other-machine-id'
    fs.writeFileSync(runsFile, JSON.stringify(buildRuns))
    const foreign = await flowJob('land-foreign-machine', landFlow, { ...pinned, resume: 'strict-impl-session' })
    assert.equal(foreign.outcome, 'failed')
    assert.match(foreign.reason ?? '', /could not be verified/)
    assert.equal(cardCalls().length, launchesBeforeForeign)
  })

  it('runs Implement again on the same delivery after an answer and gives Land the updated result', async () => {
    const todo = 'todo/2-pricing.md'
    cloud.put({ 'config.md': '# Board\n', [todo]: '---\ntitle: Pricing\nstudio: coding\nquestions: []\n---\n' })
    const worktree = '.akb/worktrees/d1/work'
    const cwd = path.join(cached(), worktree)
    fs.mkdirSync(cwd, { recursive: true })
    fs.mkdirSync(path.join(cwd, '../base'))
    const session = 'pricing-implementation'
    const binding = { sessionKind: 'implement' as const, resume: session }
    const active = { kind: 'resumable', deliveryId: 'd1', status: 'active', worktree }
    const implement = { trackExecution: true, agentSession: session, cwd, delivery: { id: 'd1', status: 'active' } }
    const flow = { verb: 'implement', card: 2, phase: 'implement' as const }
    process.env.FAKE_AKB = JSON.stringify({ implement: { ...implement, question: 'Use yearly pricing?' } })
    const built = await flowJob('impl-before-answer', flow, { sessionKind: binding.sessionKind })
    assert.equal(built.outcome, 'done', built.reason)
    assert.equal(built.report?.landReady, undefined)
    const runs = () => JSON.parse(fs.readFileSync(path.join(board(), '.fake/runs.json'), 'utf8'))
    const original = runs().at(-1)
    process.env.FAKE_AKB = JSON.stringify({ reconcile: active, resolve: { ...implement, result: 'Use yearly pricing.' } })
    const answered = await flowJob('resolve-during-implement', {
      verb: 'resolve', card: 2, delivery_id: 'd1', text: 'Use yearly pricing.',
    }, binding)
    assert.equal(answered.outcome, 'done', answered.reason)
    assert.equal(answered.report?.landReady, undefined)

    const pending = { ...active, requirementsPending: true, sessionId: original.sessionId }
    const land = { ...flow, phase: 'land' as const, delivery_id: 'd1', land_from: built.id }
    process.env.FAKE_AKB = JSON.stringify({ reconcile: pending })
    const stale = await flowJob('land-before-new-implementation', land, binding)
    assert.equal(stale.outcome, 'failed')
    assert.match(stale.reason ?? '', /updated requirements/)
    assert.equal(cardCalls().length, 2)

    const rebuiltDelivery = { ...implement.delivery, requirementsRevision: 1 }
    process.env.FAKE_AKB = JSON.stringify({ reconcile: pending,
      implement: { ...implement, delivery: rebuiltDelivery, result: 'Saved yearly pricing.' } })
    const rebuilt = await flowJob('impl-after-answer', {
      ...flow, resume: true, delivery_id: 'd1', session_from: built.id,
    }, binding)
    assert.equal(rebuilt.outcome, 'done', rebuilt.reason)
    assert.deepEqual(rebuilt.report?.landReady, { deliveryId: 'd1' })
    assert.equal(rebuilt.report?.session, session)
    assert.equal(rebuilt.report?.reply, 'Saved yearly pricing.')
    assert.ok(cardCalls().at(-1)?.includes(`--session ${session}`))
    assert.ok(!calls().some(call => call[0] === 'run' && call[1] === 'log' && call[2] === original.sessionId))

    const updated = { ...active, requirementsRevision: 1, sessionId: runs().at(-1).sessionId }
    fs.rmSync(path.join(board(), '.fake/reconcile-attempts.json'), { force: true })
    process.env.FAKE_AKB = JSON.stringify({
      reconcile: [updated, { kind: 'completed', deliveryId: 'd1', requirementsRevision: 1 }],
      implement: { ...implement, delivery: { ...rebuiltDelivery, status: 'finished' } },
    })
    const landed = await flowJob('land-after-answer', { ...land, land_from: rebuilt.id }, binding)
    assert.equal(landed.outcome, 'done', landed.reason)
    assert.equal(landed.report?.archive?.path, '.archive/2-pricing.md')
  })

  for (const replacement of [false, true]) {
    it(`continues ${replacement ? 'a verified replacement' : 'the original delivery'} after a legacy cancellation`, async () => {
      cloud.put({ 'config.md': '# Board\n', 'todo/2-pricing.md': '---\ntitle: Pricing\nstudio: coding\nquestions: []\n---\n' })
      const deliveryId = replacement ? 'd-replacement' : 'd-legacy'
      const worktree = `.akb/worktrees/${deliveryId}/work`
      const cwd = path.join(cached(), worktree)
      fs.mkdirSync(cwd, { recursive: true })
      fs.mkdirSync(path.join(cwd, '../base'))
      const session = `native-${deliveryId}`
      const options = { sessionKind: 'implement' as const, language: 'en' as const }
      const flow = { verb: 'implement', card: 2, phase: 'implement' as const }
      const initial = { trackExecution: true, agentSession: session, cwd, delivery: { id: deliveryId, status: 'active' } }
      process.env.FAKE_AKB = JSON.stringify({ implement: initial })
      const built = await flowJob('impl-before-legacy-cancel', flow, options)
      assert.equal(built.outcome, 'done', built.reason)
      const runs = () => JSON.parse(fs.readFileSync(path.join(board(), '.fake/runs.json'), 'utf8'))
      const initialRun = runs().at(-1)
      const active = { kind: 'resumable', deliveryId, status: 'active', worktree, sessionId: initialRun.sessionId }
      const baseline = replacement ? {} : { requirementsRevision: 1 }
      const seen = replacement ? active : { kind: 'none' }
      const resume = { ...flow, resume: true, delivery_id: 'd-legacy' }
      process.env.FAKE_AKB = JSON.stringify({ reconcile: seen,
        recoverDelivery: { kind: 'unverified', diagnostic: 'The saved delivery workspace is unavailable.', retryable: false } })
      const missing = await flowJob('legacy-resume-unverified', resume, options)
      assert.equal(missing.outcome, 'failed')
      assert.equal(missing.report?.failure?.summary, 'The saved delivery workspace is unavailable.')
      assert.equal(cardCalls().length, 1)

      process.env.FAKE_AKB = JSON.stringify({
        reconcile: seen,
        recoverDelivery: { ...active, ...baseline, recoveredFrom: 'd-legacy' },
        implement: { ...initial, expectedDelivery: deliveryId, delivery: { ...initial.delivery, ...baseline } },
      })
      const resumed = await flowJob('legacy-resume', resume, { ...options, resume: session })
      assert.equal(resumed.outcome, 'done', resumed.reason)
      assert.deepEqual(resumed.report?.landReady, { deliveryId })
      assert.equal(resumed.report?.session, session)
      const launches = cardCalls().length
      assert.ok(cardCalls().at(-1)?.includes(`--session ${session}`))
      const latest = { ...active, ...baseline, sessionId: runs().at(-1).sessionId }
      process.env.FAKE_AKB = JSON.stringify({
        reconcile: latest, recoverDelivery: { ...latest, recoveredFrom: 'd-legacy' },
      })
      const repeated = await flowJob('legacy-resume-again', { ...resume, session_from: resumed.id }, { ...options, resume: session })
      assert.equal(repeated.outcome, 'done', repeated.reason)
      assert.deepEqual(repeated.report?.landReady, { deliveryId })
      assert.equal(cardCalls().length, launches)
    })
  }

  it('resolves writeback board conflicts in a fresh project-root session without resuming an isolated worktree session (#1396)', async () => {
    const todo = 'todo/2-pricing.md'
    const other = 'todo/1-archived.md'
    const otherBase = '---\ntitle: Archived\nstatus: implementing\nquestions: []\n---\n\nOriginal.\n'
    cloud.put({
      'config.md': '# Board\n',
      [todo]: '---\ntitle: Pricing\nstatus: planned\nstudio: coding\nquestions: []\n---\n',
      [other]: otherBase,
    })
    const worktree = '.akb/worktrees/d-conflict/work'
    const work = path.join(cached(), worktree)
    fs.mkdirSync(work, { recursive: true })
    const review = { revision: 1, plan: [], stages: [] }
    cloud.task.review = review

    const resolveScript = `
      const fs = require('fs'), cp = require('child_process'), path = require('path'), assert = require('assert/strict')
      const board = process.env.AI4KANBAN_BOARD
      const cli = ${JSON.stringify(path.join(process.env.RUNNER_DIST!, 'akb/bin/ai4kanban.mjs'))}
      const run = (...args) => cp.spawnSync(process.execPath, [cli, '--board', board, 'raw', 'conflict', ...args, '--json'], { encoding: 'utf8' })
      const id = JSON.parse(run('list').stdout).conflicts[0].id
      const shown = JSON.parse(run('show', id).stdout).conflict
      const draft = path.join(board, '.sync/resolve-1396.json')
      fs.writeFileSync(draft, JSON.stringify({ files: [{ path: ${JSON.stringify(other)}, content: null }] }))
      const sent = run('resolve', id, '--expect', shown.revision, '--file', draft)
      assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    `
    start('', {
      plan: (runtime, prompt, cwd, resume) => {
        const plan = fakeRuntime(resolveScript)(runtime, prompt, cwd, resume)
        return { ...plan, session: () => 'fresh-conflict-session', renderer: { ...plan.renderer!, costUsd: () => 0.1 } }
      },
    })

    const gate = path.join(runnerHome(), 'conflict-1396-gate')
    process.env.FAKE_AKB = JSON.stringify({
      implement: {
        gates: [gate],
        trackExecution: true,
        cwd: work,
        agentSession: 'impl-worktree-session',
        result: 'Saved worktree commit.',
        spent: { costUsd: 0.4, usage: { input: 100, cacheCreation: 0, cacheRead: 0, output: 20 } },
        delivery: { id: 'd-conflict', status: 'active' },
      },
    })
    const job = cloud.dispatch({
      id: crypto.randomUUID(),
      task: 'task_1',
      project: 'prj_1',
      number: 2,
      runtime: 'codex',
      sessionKind: 'implement',
      taskReview: review,
      flow: { verb: 'implement', phase: 'implement', studio: 'wf_builtin_coding', review_revision: 1, review_stages: [] },
    })
    await until(() => fs.existsSync(path.join(board(), '.fake/agent-board')))
    // Trigger an edit-delete board conflict on another archived card before Implement pushes its board changes.
    fs.writeFileSync(path.join(board(), other), otherBase.replace('status: implementing', 'status: planned'))
    cloud.put({ [other]: null, '.archive/1-archived.md': otherBase.replace('questions:', 'archived: 2026-11-29\nquestions:') })
    assert.equal((await pullChanges(openTaskFolder({ task: 'task_1', project: 'prj_1', number: 2 }, cached()))).ok, false)
    fs.writeFileSync(gate, '')

    await until(() => job.state === 'finished', 15_000)
    assert.equal(job.outcome, 'done', [job.reason, ...job.events.map(e => e.text)].join('\n'))
    assert.equal(planned.length, 1)
    assert.equal(planned[0]!.resume, null)
    assert.equal(planned[0]!.cwd, cached())
    assert.match(planned[0]!.prompt, /Board content conflicts require explicit resolution/)
    assert.equal(job.report?.session, 'impl-worktree-session')
    assert.deepEqual(job.report?.landReady, { deliveryId: 'd-conflict' })
    assert.equal(conflictList(board()).length, 0)
  })
})
