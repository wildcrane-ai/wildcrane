import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, it } from 'node:test'

import { KEEP_LOGS, pruneLogs } from '../src/lib/agent/log'
import { logPathOf, readStore, runIsLive, withStore } from '../src/lib/agent/store'
import type { DeliveryRecord, RunRecord } from '../src/lib/agent/types'
import { migrateProjectState, projectStateDir } from '../src/lib/machine/project'
import { BOARD_STATE, SESSIONS_DIR, setBoardRoot } from '../src/lib/paths'

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'akb-run-state-')))
  setBoardRoot(root)
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function save(file: string, value: unknown) {
  const dest = path.join(BOARD_STATE, file)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, JSON.stringify(value))
}

const load = (file: string) => JSON.parse(fs.readFileSync(path.join(BOARD_STATE, file), 'utf8'))
const exists = (file: string) => fs.existsSync(path.join(BOARD_STATE, file))
const stamp = (file: string) => {
  const full = path.join(BOARD_STATE, file)
  const { ino, mtimeNs } = fs.statSync(full, { bigint: true })
  return { ino, mtimeNs, data: fs.readFileSync(full, 'utf8') }
}
const run = (sessionId: string, startedAt: number, extra: Partial<RunRecord> = {}): RunRecord =>
  ({ sessionId, cardId: startedAt, startedAt, action: 'implement', status: 'done', harness: 'codex',
    code: 0, logPath: logPathOf(sessionId), ...extra })
const delivery = (deliveryId: string, startedAt: number, extra: Partial<DeliveryRecord> = {}): DeliveryRecord =>
  ({ deliveryId, cardId: startedAt, title: 'Build', startedAt, status: 'active', steps: [], sessions: [], ...extra })

it('resumes legacy migration from a partial split and preserves raw history and refine state', () => {
  const historical = { ...run('historical', 10), future: { receipt: true } }
  const active = run('active', 20, { status: 'running', deliveryId: 'build', pid: 0 })
  const build = { ...delivery('build', 20), implementation: { sessionId: 'historical', approved: 'legacy approval', receipt: 1 } }
  const legacy = { live: [active], finished: [historical], deliveries: [build], marks: { 1: 'card' }, refined: [1] }
  save('sessions.json', legacy)
  save('runs/active.json', { ...active, submitted: true })
  const newer = stamp('runs/active.json')

  const store = readStore()
  assert.deepEqual(store.runs.map(r => r.sessionId), ['historical', 'active'])
  assert.equal(store.runs[1].submitted, true)
  assert.equal(store.deliveries[0].implementation?.sessionId, 'historical')
  assert.deepEqual(load('runs/historical.json'), historical)
  assert.deepEqual(load('deliveries/build.json'), build)
  assert.deepEqual(load('refine-state.json'), { marks: { 1: 'card' }, refined: [1] })
  assert.deepEqual(load('sessions.json.migrated'), legacy)
  assert.equal(exists('sessions.json'), false)
  assert.deepEqual(stamp('runs/active.json'), newer)
  save('sessions.json', { runs: [run('historical', 10, { submitted: false })] })
  assert.deepEqual(load('runs/historical.json'), historical)
  assert.equal(readStore().runs[0].submitted, undefined)
})

it('lets a pre-upgrade watcher and Runner finish while new records are written independently', () => {
  const old = run('old', 1, { status: 'running', pid: process.pid })
  save('sessions.json', { runs: [old, run('superseded', 2)] })
  const home = path.join(root, 'runner-home')
  const priorHome = process.env.WILDCRANE_HOME
  process.env.WILDCRANE_HOME = home
  const hold = path.join(home, 'holds', createHash('sha256').update(root).digest('hex') + '.' + process.pid)
  fs.mkdirSync(path.dirname(hold), { recursive: true })
  fs.writeFileSync(hold, '')
  try {
    assert.equal(runIsLive(readStore().runs[0]), true)
    const initial = stamp('sessions.json')
    withStore(store => {
      const superseded = store.runs.findIndex(r => r.sessionId === 'superseded')
      store.runs.splice(superseded, 1)
      store.runs.push({ ...store.runs[0], sessionId: 'new', startedAt: 3, cardId: 3 })
    })
    assert.deepEqual(stamp('sessions.json'), initial)
    assert.equal(load('runs/new.json').cardId, 3)
    save('sessions.json', { runs: [{ ...old, status: 'done', pid: undefined, result: 'Finished by old watcher' }, run('superseded', 2)] })
    const written = Date.now() / 1000 + 60
    fs.utimesSync(path.join(BOARD_STATE, 'sessions.json'), written, written)
    withStore(store => assert.equal(store.runs[0].result, 'Finished by old watcher'))
    assert.equal(exists('sessions.json'), true)
    fs.unlinkSync(hold)
    withStore(store => assert.deepEqual(store.runs.map(r => r.sessionId), ['old', 'new']))
    assert.equal(load('runs/old.json').result, 'Finished by old watcher')
    assert.equal(exists('runs/superseded.json'), false)
    assert.equal(exists('sessions.json'), false)
  } finally {
    if (priorHome === undefined) delete process.env.WILDCRANE_HOME
    else process.env.WILDCRANE_HOME = priorHome
  }
})

it('writes only changed files and preserves unknown and unrecognized values in a changed record', () => {
  save('runs/changing.json', { ...run('changing', 1, { status: 'running' }), costSource: 'future_rate', future: 42 })
  save('runs/other.json', { ...run('other', 2, { status: 'running' }), future: 43 })
  save('deliveries/changing.json', { ...delivery('changing', 1),
    approved: 'legacy approved text', plan: 'plans/1-demo.md',
    implementation: { sessionId: 'before', future: 'receipt' }, steps: [{ step: 'start', at: 1, future: 'detail' }],
  })
  save('deliveries/other.json', { ...delivery('other', 2), implementation: { newFormat: 123 } })
  save('deliveries/cardless.json', { ...delivery('cardless', 3), cardId: null, approved: 'legacy typed build' })
  save('refine-state.json', { marks: {}, future: 'board' })
  const untouched = ['runs/other.json', 'deliveries/other.json', 'deliveries/cardless.json', 'refine-state.json'].map(file => [file, stamp(file)] as const)
  withStore(store => {
    assert.deepEqual(store.deliveries.map(d => d.deliveryId), ['changing', 'other'])
    assert.equal('approved' in store.deliveries[0], false)
    assert.equal('plan' in store.deliveries[0], false)
    store.runs[0].submitted = true
    store.deliveries[0].implementation!.sessionId = 'after'
    store.deliveries[0].steps.push({ step: 'resume', at: 2 })
  })
  const savedRun = load('runs/changing.json')
  assert.equal(savedRun.submitted, true)
  assert.equal(savedRun.future, 42)
  assert.equal(savedRun.costSource, 'future_rate')
  const savedDelivery = load('deliveries/changing.json')
  assert.equal(savedDelivery.approved, 'legacy approved text')
  assert.equal(savedDelivery.plan, 'plans/1-demo.md')
  assert.deepEqual(savedDelivery.implementation, { sessionId: 'after', future: 'receipt' })
  assert.deepEqual(savedDelivery.steps, [{ step: 'start', at: 1, future: 'detail' }, { step: 'resume', at: 2 }])
  for (const [file, before] of untouched) assert.deepEqual(stamp(file), before)
})

it('guards board directory migration while a split run still has a live PID', () => {
  const board = path.join(root, '.akb/kanban')
  const state = projectStateDir(board, root)
  const legacy = path.join(root, '.akb/hidden-boards/kanban')
  fs.mkdirSync(legacy, { recursive: true })
  const runs = path.join(state, 'runs')
  fs.mkdirSync(runs, { recursive: true })
  fs.writeFileSync(path.join(runs, 'live.json'), JSON.stringify(run('live', 1, { status: 'running', agentPid: process.pid })))
  assert.throws(() => migrateProjectState(board, root), /waiting for the running tasks/)
})

it('prunes ended deliveries and runs at their limits, keeping real worktrees and active deliveries', () => {
  fs.mkdirSync(path.join(root, 'still-on-disk'))
  fs.mkdirSync(SESSIONS_DIR, { recursive: true })
  for (let i = 0; i <= KEEP_LOGS; i++) fs.writeFileSync(logPathOf(`history-${i}`), '')
  withStore(store => {
    store.deliveries.push(
      ...Array.from({ length: 31 }, (_, i) => delivery(`ended-${i}`, i, { status: 'finished', worktree: 'removed' })),
      delivery('retained', -1, { status: 'cancelled', worktree: 'still-on-disk' }),
      delivery('in-place', -2, { status: 'finished', worktree: '.' }),
      delivery('active', -3),
    )
    store.runs.push(run('old', 0, { deliveryId: 'ended-0' }), run('held', 0, { deliveryId: 'retained' }),
      ...Array.from({ length: KEEP_LOGS + 1 }, (_, i) => run(`history-${i}`, i)))
  })
  assert.equal(exists('deliveries/ended-0.json'), false)
  assert.equal(exists('deliveries/in-place.json'), false)
  assert.equal(exists('deliveries/ended-1.json'), true)
  assert.equal(exists('deliveries/retained.json'), true)
  assert.equal(exists('deliveries/active.json'), true)
  assert.equal(exists('runs/old.json'), false)
  assert.equal(exists('runs/history-0.json'), false)
  assert.equal(exists('runs/history-1.json'), true)
  assert.equal(exists('runs/held.json'), true)
})

it('prunes old log families and expired orphans while keeping live and new sidecars', () => {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true })
  const past = new Date('2021-01-01T00:00:00Z')
  for (let i = 0; i <= KEEP_LOGS; i++) {
    const file = path.join(SESSIONS_DIR, `${i}.log`)
    fs.writeFileSync(file, '')
    const time = new Date(past.getTime() + i * 1000)
    fs.utimesSync(file, time, time)
  }
  for (const file of ['0.watch.log', '0.events.jsonl', 'orphan.watch.log', 'orphan.events.jsonl', 'preparing.watch.log', 'active.watch.log', 'keep.txt']) {
    const full = path.join(SESSIONS_DIR, file)
    fs.writeFileSync(full, '')
    if (file !== 'preparing.watch.log') fs.utimesSync(full, past, past)
  }
  pruneLogs(new Set(['active']))
  for (const file of ['0.log', '0.watch.log', '0.events.jsonl', 'orphan.watch.log', 'orphan.events.jsonl']) {
    assert.equal(fs.existsSync(path.join(SESSIONS_DIR, file)), false, file)
  }
  for (const file of ['1.log', 'preparing.watch.log', 'active.watch.log', 'keep.txt']) {
    assert.equal(fs.existsSync(path.join(SESSIONS_DIR, file)), true, file)
  }
})
