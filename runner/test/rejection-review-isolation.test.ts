import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'

import { cloudEndpoints } from '../../cli/src/lib/cloud/config'
import { writeSession } from '../../cli/src/lib/cloud/session'
import { type AgentJob, type Flow, type Job } from '../src/api'
import { runAgent, runFlow, type FlowDeps, type FlowIo } from '../src/flow'
import { openAgentFolder, openTaskFolder } from '../src/task-folder'

const project = 'prj_test'
const workspace = 'ws_test'
const task = 'task_create_1'
const machineId = '00000000-0000-4000-8000-000000000010'
const createJobId = '00000000-0000-4000-8000-000000000011'
const reviewJobId = '00000000-0000-4000-8000-000000000012'

const FAKE_AKB = `
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const logFile = process.env.FAKE_AKB_LOG
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({
    args,
    rejectionInput: process.env.AI4KANBAN_REJECTION_INPUT ?? null,
    execution: process.env.AI4KANBAN_EXECUTION ? JSON.parse(process.env.AI4KANBAN_EXECUTION) : null,
  }) + '\\n')
}
const boardAt = args.indexOf('--board')
const board = boardAt >= 0 ? args[boardAt + 1] : process.env.AI4KANBAN_BOARD
const mode = process.env.FAKE_AKB_MODE || ''

if (args[0] === 'raw' && args[1] === 'create') {
  const id = args[args.indexOf('--id') + 1]
  const title = args[args.indexOf('--title') + 1]
  const file = path.join(board, 'todo', id + '-created-task.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '---\\ntitle: ' + title + '\\nstatus: todo\\nblocked_by: []\\nrelated: []\\nquestions: []\\n---\\n\\nBody\\n')
  console.log(JSON.stringify({ ok: true, id: Number(id) }))
  process.exit(0)
}

if (args[0] === 'raw' && args[1] === 'review-dismissals') {
  const inputDir = process.env.AI4KANBAN_REJECTION_INPUT
  const dir = inputDir && path.join(inputDir, '.archive', '.sync')
  const laidFiles = dir && fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify({ event: 'review-dismissals-files', laidFiles }) + '\\n')
  }
  console.log(JSON.stringify({ ok: true, agentSession: 'sess_review_1' }))
  process.exit(0)
}

if (args[0] === 'task' && args[1] === 'refine') {
  if (mode === 'refine-fail') {
    console.log(JSON.stringify({ ok: false, sessionId: 'run_card_fail', error: { message: 'Unknown model ID' } }))
    process.exit(1)
  }
  console.log(JSON.stringify({ ok: true, sessionId: 'run_card_ok', agentSession: 'sess_card_1', result: 'Planned' }))
  process.exit(0)
}

if (args[0] === 'run' && args[1] === 'list') {
  const now = Date.now()
  if (mode === 'review-agent') {
    console.log(JSON.stringify({
      ok: true,
      runs: [{
        sessionId: 'run_review_1',
        cardId: null,
        action: 'review-dismissals',
        status: 'done',
        startedAt: now,
        endedAt: now,
        costUsd: 0.32,
        usage: { input: 54276, cacheCreation: 0, cacheRead: 349513, output: 6738 },
        cloudExecution: { job: process.env.FAKE_JOB_ID, machine: process.env.FAKE_MACHINE_ID },
      }],
    }))
    process.exit(0)
  }
  const cardRun = mode === 'refine-fail'
    ? {
      sessionId: 'run_card_fail',
      cardId: 2082,
      action: 'refine',
      status: 'error',
      startedAt: now,
      endedAt: now,
      failure: { summary: 'Unknown model ID', source: 'runtime' },
      cloudExecution: { job: process.env.FAKE_JOB_ID, machine: process.env.FAKE_MACHINE_ID, card: 2082 },
    }
    : {
      sessionId: 'run_card_ok',
      cardId: 2082,
      action: 'refine',
      status: 'done',
      startedAt: now,
      endedAt: now,
      costUsd: 0.05,
      usage: { input: 1000, cacheCreation: 0, cacheRead: 200, output: 300 },
      result: 'Planned',
      resumeId: 'sess_card_1',
      cloudExecution: { job: process.env.FAKE_JOB_ID, machine: process.env.FAKE_MACHINE_ID, card: 2082 },
    }
  console.log(JSON.stringify({
    ok: true,
    runs: [
      {
        sessionId: 'run_unrelated_review',
        cardId: null,
        action: 'review-dismissals',
        status: 'done',
        startedAt: now,
        endedAt: now,
        costUsd: 0.32,
        usage: { input: 54276, cacheCreation: 0, cacheRead: 349513, output: 6738 },
        cloudExecution: { job: process.env.FAKE_JOB_ID, machine: process.env.FAKE_MACHINE_ID },
      },
      cardRun,
    ],
  }))
  process.exit(0)
}

console.log(JSON.stringify({ ok: true }))
`

function fixture(t: TestContext, mode: string, jobId: string) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-rejection-isolation-')))
  const env = { ...process.env }
  t.after(() => {
    process.env = env
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  process.env.AI4KANBAN_HOME = process.env.WILDCRANE_HOME = path.join(cwd, 'home')
  process.env.AI4KANBAN_CLOUD_URL = 'http://127.0.0.1:1'
  const logFile = path.join(cwd, 'akb-calls.jsonl')
  const script = path.join(cwd, 'fake-akb.mjs')
  fs.writeFileSync(script, FAKE_AKB)
  process.env.FAKE_AKB_LOG = logFile
  process.env.FAKE_AKB_MODE = mode
  process.env.FAKE_JOB_ID = jobId
  process.env.FAKE_MACHINE_ID = machineId

  writeSession({
    version: 1,
    supabaseUrl: cloudEndpoints().supabaseUrl,
    subject: 'test',
    accessToken: 'test',
    refreshToken: 'test',
    expiresAt: Date.now() + 3_600_000,
  })

  const board = path.join(cwd, '.akb', 'kanban')
  fs.mkdirSync(board, { recursive: true })
  fs.writeFileSync(path.join(board, 'config.md'), '---\n---\n')
  fs.writeFileSync(path.join(cwd, '.akb', 'base.json'), JSON.stringify({
    layout: 'workspace',
    project,
    workspace,
    head_seq: 1,
    files: {},
  }))

  let seq = 1
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.includes(`/v1/tasks/${task}/studio`)) {
      return Response.json({ deleted: true })
    }
    if (url.includes(`/v1/projects/${project}/board`) && (!init?.method || init.method === 'GET')) {
      return Response.json({ head_seq: seq, files: [] })
    }
    if (url.endsWith(`/v1/projects/${project}/board/commits`)) {
      const body = JSON.parse(String(init?.body)) as { files: { path: string }[] }
      seq += 1
      return Response.json({ head_seq: seq, files: body.files.map(file => ({ path: file.path, seq })) })
    }
    throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`)
  })

  const akb = { command: process.execPath, args: [script], version: 'test', shim: path.join(cwd, 'shim') }
  const readCalls = () => fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []
  const io: FlowIo = {
    show: () => {},
    event: () => {},
    track: () => {},
    onStop: () => {},
    lost: () => false,
  }
  return { cwd, akb, io, readCalls }
}

function makeDeps(akb: FlowDeps['akb'], readRejections: FlowDeps['api']['readRejections']): FlowDeps {
  return {
    machineId,
    akb,
    runtimes: async () => [{ name: 'codex', installed: true, loggedIn: true }],
    api: {
      readTask: async () => ({ ok: false, error: 'unexpected readTask' }),
      readRejections,
      markReviewed: async () => ({ ok: true, value: { tasks: 0 } }),
    },
    stopMs: 1_000,
  }
}

it('task creation does not trigger rejection review or charge unrelated review spend to the card', async t => {
  const { cwd, akb, io, readCalls } = fixture(t, 'refine-fail', createJobId)
  let rejectionReads = 0
  const deps = makeDeps(akb, async () => {
    rejectionReads += 1
    return { ok: true, value: { tasks: [] } }
  })
  const job: Job & { flow: Flow } = {
    id: createJobId,
    project,
    projectDir: cwd,
    task,
    number: 2082,
    runtime: 'codex',
    state: 'claimed',
    prompt: '',
    attachments: [],
    language: 'zh',
    flow: { verb: 'create', studio: 'wf_builtin_coding', title: 'New task', text: 'Plan this task', skip_plan: false },
  }
  const ws = openTaskFolder(job, cwd)
  const ended = await runFlow(job, ws, deps, io)

  assert.equal(ended.ok, false)
  assert.match(ended.reason, /Unknown model ID/)
  assert.equal(rejectionReads, 0)
  const calls = readCalls()
  assert.equal(calls.some(c => Array.isArray(c.args) && c.args[0] === 'raw' && c.args[1] === 'create'), true)
  assert.equal(calls.some(c => Array.isArray(c.args) && c.args[0] === 'task' && c.args[1] === 'refine'), true)
  assert.equal(calls.some(c => Array.isArray(c.args) && c.args.includes('review-dismissals')), false)
  assert.equal(ended.report?.costUsd, undefined)
  assert.equal(ended.report?.usage, undefined)
  assert.equal(ended.report?.runtimeCosts, undefined)
})

it('task creation reports only the card run spend when planning succeeds', async t => {
  const { cwd, akb, io, readCalls } = fixture(t, 'refine-ok', createJobId)
  let rejectionReads = 0
  const deps = makeDeps(akb, async () => {
    rejectionReads += 1
    return { ok: true, value: { tasks: [] } }
  })
  const job: Job & { flow: Flow } = {
    id: createJobId,
    project,
    projectDir: cwd,
    task,
    number: 2082,
    runtime: 'codex',
    state: 'claimed',
    prompt: '',
    attachments: [],
    language: 'zh',
    flow: { verb: 'create', studio: 'wf_builtin_coding', title: 'New task', text: 'Plan this task', skip_plan: false },
  }
  const ws = openTaskFolder(job, cwd)
  const ended = await runFlow(job, ws, deps, io)

  assert.equal(ended.ok, true)
  assert.equal(rejectionReads, 0)
  const calls = readCalls()
  assert.equal(calls.some(c => Array.isArray(c.args) && c.args[0] === 'raw' && c.args[1] === 'create'), true)
  assert.equal(calls.some(c => Array.isArray(c.args) && c.args[0] === 'task' && c.args[1] === 'refine'), true)
  assert.equal(calls.some(c => Array.isArray(c.args) && c.args.includes('review-dismissals')), false)
  assert.equal(ended.report.costUsd, 0.05)
  assert.deepEqual(ended.report.usage, { input: 1000, cacheCreation: 0, cacheRead: 200, output: 300 })
})

it('scheduled review-dismissals agent reads rejections, runs review, bills itself, and returns reviewed tasks', async t => {
  const { cwd, akb, io, readCalls } = fixture(t, 'review-agent', reviewJobId)
  const seenWorkspaces: string[] = []
  const deps = makeDeps(akb, async (wsId) => {
    seenWorkspaces.push(wsId)
    return {
      ok: true,
      value: {
        tasks: [
          {
            id: 'task_rej_1',
            number: 2041,
            title: 'Cancelled one',
            request: 'Old request',
            reason: 'Not needed',
            cancelled_at: '2026-12-20T00:00:00.000Z',
          },
          {
            id: 'task_rej_2',
            number: 2042,
            title: 'Cancelled two',
            request: 'Another request',
            reason: 'Out of scope',
            cancelled_at: '2026-12-20T01:00:00.000Z',
          },
        ],
      },
    }
  })
  const job: Job & { agent: AgentJob } = {
    id: reviewJobId,
    project,
    projectDir: cwd,
    runtime: 'codex',
    state: 'claimed',
    prompt: '',
    attachments: [],
    language: 'zh',
    agent: { name: 'review-dismissals' },
  }
  const ws = openAgentFolder(job, cwd)
  const ended = await runAgent(job, ws, deps, io)

  assert.equal(ended.ok, true)
  assert.deepEqual(seenWorkspaces, [workspace])
  assert.deepEqual(ended.reviewed, { tasks: ['task_rej_1', 'task_rej_2'] })
  assert.equal(ended.report.session, 'sess_review_1')
  assert.equal(ended.report.costUsd, 0.32)
  assert.deepEqual(ended.report.usage, { input: 54276, cacheCreation: 0, cacheRead: 349513, output: 6738 })
  assert.deepEqual(ended.report.runtimeCosts, [{ runtimeId: null, runtime: 'codex', costUsd: 0.32 }])

  const calls = readCalls()
  const reviewCall = calls.find(c => Array.isArray(c.args) && c.args[0] === 'raw' && c.args[1] === 'review-dismissals')
  assert.ok(reviewCall?.rejectionInput)
  const laidRecord = calls.find(c => c.event === 'review-dismissals-files')
  assert.equal(laidRecord?.laidFiles?.length, 2)
})
