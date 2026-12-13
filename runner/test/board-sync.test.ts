import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'

import { cloudEndpoints } from '../../cli/src/lib/cloud/config'
import { writeSession } from '../../cli/src/lib/cloud/session'
import { projectStateDir } from '../../cli/src/lib/machine/project'
import { conflictShow, pendingConflicts, resolveConflict } from '../../cli/src/lib/shared/board-conflicts'
import { type BoardWrite, type Job } from '../src/api'
import { allow } from '../src/folders'
import { defaultDeps, runJob } from '../src/jobs'
import { followProxy } from '../src/proxy'
import { readCheckpoint, saveCheckpoint } from '../src/recovery'
import { openTaskFolder, push } from '../src/task-folder'

const project = 'prj_test'
const task = 'task_abc'
const job = '00000000-0000-4000-8000-000000000001'
const machineId = '00000000-0000-4000-8000-000000000002'
const card = 'todo/1-card.md'
const asset = 'assets/task_abc.json'
const remote = (file: string) => `projects/${project}/${file}`
const cardText = (body: string) =>
  `---\ntitle: Card\nstatus: implementing\nblocked_by: []\nrelated: []\nquestions: []\n---\n\n${body}\n\n[Result](asset:result.txt)\n`
const initialManifest = { revision: 4, entries: {} }
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

function fixture(t: TestContext) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-board-sync-')))
  const env = { ...process.env }
  t.after(() => {
    process.env = env
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  process.env.AI4KANBAN_HOME = process.env.WILDCRANE_HOME = path.join(cwd, 'test-home')
  const ws = openTaskFolder({ project, task, number: 1 }, cwd)
  const assetFile = path.join(projectStateDir(ws.board), 'assets/1/result.txt')
  for (const [file, text] of [[path.join(ws.board, card), cardText('Local edit')],
    [path.join(ws.board, asset), serialize(initialManifest)], [assetFile, 'attachment bytes']] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  const state = path.join(cwd, '.akb/base.json')
  fs.writeFileSync(state, JSON.stringify({ layout: 'workspace', project, workspace: 'workspace', head_seq: 4, files: {
    [remote(card)]: { seq: 3, content: cardText('Before edit') },
    [remote(asset)]: { seq: 4, content: serialize(initialManifest) },
  } }))
  writeSession({ version: 1, supabaseUrl: cloudEndpoints().supabaseUrl, subject: 'test', accessToken: 'test',
    refreshToken: 'test', expiresAt: Date.now() + 3_600_000 })
  const base = () => JSON.parse(fs.readFileSync(state, 'utf8')).files
  return { ws, base, assetFile }
}

function mockCloud(t: TestContext, commit: (writes: { asset_sync: number; files: BoardWrite[] }) => Response,
  manifest = () => initialManifest) {
  process.env.AI4KANBAN_CLOUD_URL = 'http://127.0.0.1:1'
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/manifest')) return Response.json(manifest())
    if (url.endsWith(`/v1/runner/jobs/${job}`)) return Response.json({ job: { state: 'claimed' } })
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/uploads')) {
      return Response.json({ blobs: body.blobs.map(({ sha256 }: { sha256: string }) => ({ sha256, state: 'ready', receipt: 'ready' })) })
    }
    assert.ok(url.endsWith('/commits'), url)
    return commit(body)
  })
}

it('resolves a mixed push conflict before regenerating and writing back the task asset manifest', async t => {
  const { ws, base, assetFile } = fixture(t)
  const remoteCard = { path: remote(card), seq: 5, content: cardText('Cloud edit') }
  const newerManifest = { revision: 5, entries: {} }
  const canonical = { revision: 6, entries: { 'files/result.txt': { error: 'Fixture entry' } } }
  let currentManifest = initialManifest
  let pushes = 0
  mockCloud(t, ({ asset_sync, files }) => {
    assert.equal(asset_sync, 2)
    assert.deepEqual(files.map(f => f.path).sort(), ++pushes === 1 ? [remote(asset), remote(card)] : [remote(asset)])
    const assetWrite = files.find(f => f.path === remote(asset))!
    const write = JSON.parse(assetWrite.content!)
    assert.equal(assetWrite.base_seq, pushes < 3 ? 4 : 7)
    assert.equal(write.base_revision, currentManifest.revision)
    assert.ok(write.entries['files/result.txt'].source.sha256)
    if (pushes === 1) return Response.json({ error: { code: 'version_conflict', message: 'Changed.' }, files: [remoteCard] }, { status: 409 })
    if (pushes === 2) {
      currentManifest = newerManifest
      return Response.json({ error: { code: 'version_conflict', message: 'Changed.' },
        files: [{ path: remote(asset), seq: 7, content: serialize(newerManifest) }] }, { status: 409 })
    }
    return Response.json({ head_seq: 8, files: [{ path: remote(asset), seq: 8, content: serialize(canonical) }] })
  }, () => currentManifest)
  const first = await push(ws, { id: job, machineId })
  assert.ok(!first.ok && first.code === 'board_content_conflict', JSON.stringify(first))
  const [record] = pendingConflicts(ws.board)
  assert.deepEqual(record!.files.map(f => f.path), [card])
  const merged = cardText('Merged edit')
  await resolveConflict(ws.board, project, record!.id, conflictShow(ws.board, record!.id).revision, {
    files: [{ path: card, content: merged }],
  }, {
    held: async () => true,
    read: async () => ({ ok: true, value: { head_seq: 5, files: [remoteCard] } }),
    commit: async (_, writes) => {
      assert.deepEqual(writes, [{ path: remote(card), base_seq: 5, content: merged }])
      return { ok: true, value: { head_seq: 6, files: [{ path: remote(card), seq: 6 }] } }
    },
  })
  assert.deepEqual(base()[remote(asset)], { seq: 4, content: serialize(initialManifest) })
  assert.equal(fs.readFileSync(path.join(ws.board, asset), 'utf8'), serialize(initialManifest))
  assert.deepEqual(await push(ws, { id: job, machineId }), { ok: true, changed: true })
  assert.equal(pushes, 3)
  assert.equal(pendingConflicts(ws.board).length, 0)
  assert.deepEqual(base()[remote(asset)], { seq: 8, content: serialize(canonical) })
  assert.equal(fs.readFileSync(path.join(ws.board, asset), 'utf8'), serialize(canonical))
  assert.equal(fs.readFileSync(assetFile, 'utf8'), 'attachment bytes')
})

it('settles protocol refusals without a repair turn and preserves the saved job result', async t => {
  const { ws } = fixture(t)
  allow(ws.cwd)
  followProxy()
  let attempts = 0
  const resumed = '00000000-0000-4000-8000-000000000003'
  let upgraded = false
  mockCloud(t, ({ files }) => {
    attempts++
    if (upgraded) return Response.json({ head_seq: 7, files: files.map(f => ({
      path: f.path, seq: 7, ...(f.path === remote(asset) && { content: serialize({ revision: 5, entries: {} }) }),
    })) })
    return Response.json({ error: { code: 'asset_protocol_retired', message: 'The previous asset protocol has retired.' } }, { status: 410 })
  })
  const saved = { card: 1, reply: 'Saved result' }
  saveCheckpoint(job, { pending: [], completed: { outcome: 'done', report: saved } })
  const claimed: Job = { id: job, project, projectDir: ws.cwd, number: 1, task, runtime: 'codex', state: 'claimed',
    prompt: '', attachments: [], language: 'en' }
  const deps = defaultDeps(machineId)
  let finishes = 0
  let repairs = 0
  deps.endMs = 1
  deps.syncBackoff = () => 1
  deps.plan = () => { repairs++; throw new Error('A protocol refusal must not start a repair turn') }
  deps.akb = () => ({ command: 'akb', args: [], version: 'test', shim: path.join(ws.cwd, 'shim') })
  deps.api = {
    ...deps.api,
    claimJob: async (_, id) => ({ ok: true, value: { claimed: true,
      job: id === resumed ? { ...claimed, id, manualRecovery: true, recoveryOf: job } : claimed } }),
    renewJob: async () => ({ ok: true, value: { renewed: true } }),
    openLog: async () => null,
    finishJob: async (_, id, outcome, reason, report) => {
      assert.equal(report?.reply, saved.reply)
      if (id === resumed) {
        assert.equal(outcome, 'done')
        return { ok: true, value: { finished: true } }
      }
      assert.equal(id, job)
      assert.equal(outcome, 'failed')
      assert.match(reason ?? '', /Update the Runner and CLI/)
      assert.equal(readCheckpoint(job)?.boardSync?.terminal, reason)
      return { ok: true, value: { finished: ++finishes === 2 } }
    },
  }
  assert.equal(await runJob(job, deps), 'changed')
  assert.equal(await runJob(job, deps), 'changed')
  assert.equal(finishes, 2)
  assert.equal(attempts, 1)
  assert.equal(repairs, 0)
  upgraded = true
  assert.equal(await runJob(resumed, deps), 'changed')
  assert.equal(attempts, 2)
  assert.equal(readCheckpoint(resumed), null)
  assert.equal(repairs, 0)
})
