import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'

import { cloudEndpoints } from '../src/lib/cloud/config'
import { submitConflict } from '../src/lib/cloud/board-conflicts'
import { writeSession } from '../src/lib/cloud/session'
import { BoardError } from '../src/lib/io'
import { projectStateDir } from '../src/lib/machine/project'
import {
  atomicJson, captureConflict, conflictShow, resolveConflict, type ConflictFile, type ConflictRecord,
} from '../src/lib/shared/board-conflicts'
import { openSyncRepair, readSyncRepairFailure, SYNC_REPAIR_ENV } from '../src/lib/shared/sync-repair'

const project = 'prj_test'
const task = 'task_abc'
const remote = (file: string) => `projects/${project}/${file}`
const manifest = 'assets/task_abc.json'
const manifestText = '{"revision":4,"entries":{}}\n'
const fact = (file: string, conflicted: boolean): ConflictFile => ({
  path: file, remotePath: remote(file), conflicted, reason: null,
  base: { seq: 1, content: 'base' }, local: { content: 'local' }, remote: { seq: 2, content: 'remote' },
})
const content = fact('todo/notes.md', true)
const other = fact('todo/summary.md', false)
const asset = { ...fact(manifest, false), local: { content: manifestText } }
const resolution = { files: [{ path: content.path, content: 'merged' }] }

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-conflict-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const board = path.join(root, '.akb/kanban')
  for (const file of [content, other, asset]) {
    const local = path.join(board, file.path)
    fs.mkdirSync(path.dirname(local), { recursive: true })
    fs.writeFileSync(local, file.local.content!)
  }
  const baseFile = path.join(root, '.akb/base.json')
  atomicJson(baseFile, { project, files: { [asset.remotePath]: { seq: 4, content: manifestText } } })
  const base = () => JSON.parse(fs.readFileSync(baseFile, 'utf8')).files
  const assetLocal = () => fs.readFileSync(path.join(board, manifest), 'utf8')
  const fileOf = (record: ConflictRecord) => path.join(projectStateDir(board), 'conflicts', `${record.id}.json`)
  const legacy = () => {
    const record = captureConflict(board, project, [content, other])!
    record.files.splice(1, 0, asset)
    atomicJson(fileOf(record), record)
    return record
  }
  return { root, board, fileOf, base, assetLocal, legacy }
}

it('filters manifests before checking conflict scope and resolves legacy rejected batches by content path', async t => {
  const { board, base, assetLocal, legacy, fileOf } = fixture(t)
  assert.equal(captureConflict(board, project, [{ ...asset, conflicted: true }, other]), undefined)
  const saved = legacy()
  const unrelated = fact('memory/unrelated.md', true)
  const captured = captureConflict(board, project, [asset, unrelated], true)!
  assert.notEqual(captured.id, saved.id)
  assert.deepEqual(captured.files, [unrelated])

  const shown = conflictShow(board, saved.id)
  assert.deepEqual(shown.files.map(f => f.path), [content.path, other.path])
  fs.writeFileSync(path.join(board, manifest), '{"revision":5,"entries":{}}\n')
  assert.equal(conflictShow(board, saved.id).revision, shown.revision)
  const result = await resolveConflict(board, project, saved.id, shown.revision, resolution, {
    held: async () => true,
    read: async () => ({ ok: true, value: { head_seq: 2, files: saved.files.map(f => ({ path: f.remotePath, ...f.remote })) } }),
    commit: async (_, writes) => {
      assert.deepEqual(writes.map(f => f.path), [content.remotePath, other.remotePath])
      return { ok: true, value: { head_seq: 7, files: [
        { path: other.remotePath, seq: 6 }, { path: content.remotePath, seq: 7 },
      ] } }
    },
  })
  assert.equal(result.state, 'resolved')
  assert.deepEqual(base()[content.remotePath], { seq: 7, content: 'merged' })
  assert.deepEqual(base()[other.remotePath], { seq: 6, content: 'local' })
  assert.deepEqual(base()[asset.remotePath], { seq: 4, content: manifestText })
  assert.match(assetLocal(), /"revision":5/)

  captured.files.push({ ...asset, conflicted: true })
  atomicJson(fileOf(captured), captured)
  assert.throws(() => conflictShow(board, captured.id), /check task attachment sync/)
  assert.deepEqual(JSON.parse(fs.readFileSync(fileOf(captured), 'utf8')), captured)
})

it('confirms old drafts by content versions or receipt and preserves ambiguous drafts', async t => {
  for (const mode of ['ambiguous', 'observed', 'receipt', 'content-receipt'] as const) {
    const { board, base, assetLocal, legacy, fileOf } = fixture(t)
    const record = legacy()
    record.state = 'unconfirmed'
    record.draft = {
      revision: 'old-revision', files: resolution.files, working: ['local', manifestText, 'local'],
      writes: [
        { path: other.remotePath, content: 'other result', base_seq: 2 },
        { path: content.remotePath, content: 'merged', base_seq: 2 },
        { path: asset.remotePath, content: '{"base_revision":4,"entries":{}}', base_seq: 4 },
      ],
    }
    const files = [
      { path: asset.remotePath, seq: 8, content: '{"revision":8,"entries":{}}' },
      { path: content.remotePath, seq: mode === 'ambiguous' ? 2 : 7, content: 'merged' },
      { path: other.remotePath, seq: 7, content: 'other result' },
    ]
    if (mode.endsWith('receipt')) record.receipt = { head_seq: 8,
      files: files.filter(f => mode !== 'content-receipt' || f.path !== asset.remotePath).map(({ path, seq }) => ({ path, seq })) }
    atomicJson(fileOf(record), record)
    const result = resolveConflict(board, project, record.id, conflictShow(board, record.id).revision, resolution, {
      held: async () => true,
      read: async () => {
        assert.ok(!mode.endsWith('receipt'))
        return { ok: true, value: { head_seq: 8, files } }
      },
      commit: async () => assert.fail('An unconfirmed draft must never be resubmitted'),
    })
    if (mode === 'ambiguous') {
      await assert.rejects(result, { kind: 'unconfirmed' })
      assert.deepEqual(JSON.parse(fs.readFileSync(fileOf(record), 'utf8')), record)
    } else {
      assert.equal((await result).state, 'resolved')
      assert.equal(fs.readFileSync(path.join(board, other.path), 'utf8'), 'other result')
    }
    assert.deepEqual(base()[asset.remotePath], { seq: 4, content: manifestText })
    assert.equal(assetLocal(), manifestText)
  }
})

it('reports explicit Cloud protocol refusals to active Runner repair and preserves uncertain submissions', async t => {
  const cases = [
    { status: 410, code: 'asset_protocol_retired', error: 'Use the current asset manifest.', terminal: /Update the Runner and CLI/ },
    { status: 400, code: 'bad_request', error: 'Upgrade your client to write the current task asset manifest.', terminal: /Update the Runner and CLI/ },
    { status: 400, code: 'bad_request', error: 'This board path has been retired.', terminal: /move them to supported board paths/ },
    { status: 400, code: 'bad_request', error: 'A card field is invalid.' },
    { status: 409, code: 'version_conflict', error: 'The card changed again.' },
    { status: 503, code: 'service_unavailable', error: 'Service unavailable.' },
    { status: 0, error: 'Connection lost.' },
  ]
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board-conflict-home-'))
  const env = { ...process.env }
  t.after(() => {
    process.env = env
    fs.rmSync(home, { recursive: true, force: true })
  })
  process.env.AI4KANBAN_HOME = home
  process.env.AI4KANBAN_CLOUD_URL = 'http://127.0.0.1:1'
  writeSession({ version: 1, supabaseUrl: cloudEndpoints().supabaseUrl, subject: 'test', accessToken: 'test',
    refreshToken: 'test', expiresAt: Date.now() + 3_600_000 })
  process.env.AI4KANBAN_TASK = task
  process.env.AI4KANBAN_EXECUTION = JSON.stringify({ job: '00000000-0000-4000-8000-000000000001', machine: '00000000-0000-4000-8000-000000000002' })

  for (const { status, code, error, terminal } of cases) {
    const { board, root, fileOf } = fixture(t)
    const repair = path.join(root, 'repair')
    openSyncRepair(repair, board, task, 1)
    process.env[SYNC_REPAIR_ENV] = repair
    const record = captureConflict(board, project, [content])!
    const mocked = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/renew')) return Response.json({ renewed: true })
      if (init.method === 'GET') {
        return Response.json({ head_seq: 2, files: [{ path: content.remotePath, ...content.remote }] })
      }
      assert.ok(url.endsWith('/commits'))
      if (!status) throw new Error(error)
      return Response.json({ error: { code, message: error },
        ...(status === 409 ? { files: [{ path: content.remotePath, seq: 3, content: 'new version' }] } : {}) }, { status })
    })
    await assert.rejects(submitConflict(board, record.id, conflictShow(board, record.id).revision, resolution), (e: unknown) => {
      assert.ok(e instanceof BoardError)
      if (terminal) {
        assert.equal(e.kind, 'board-protocol-refused')
        assert.match(e.message, terminal)
        assert.equal(readSyncRepairFailure(repair), e.message)
      } else {
        assert.equal(e.message, error)
        assert.equal(readSyncRepairFailure(repair), undefined)
      }
      return true
    })
    mocked.mock.restore()
    const saved = JSON.parse(fs.readFileSync(fileOf(record), 'utf8'))
    assert.equal(saved.state, status >= 400 && status < 500 ? 'open' : 'unconfirmed')
    assert.deepEqual(saved.draft.files, resolution.files)
    if (status === 409) assert.equal(saved.files[0].remote.seq, 3)
  }
})
