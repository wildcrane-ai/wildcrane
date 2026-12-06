import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, it } from 'node:test'
import { taskArchive } from '../src/commands/task'
import { landingOf } from '../src/lib/agent/delivery-archive'
import { findDelivery } from '../src/lib/agent/deliveries'
import { lockDeliveryProject } from '../src/lib/agent/delivery-workspace'
import { DELIVERY_PHASE_ENV, RUN_ENV } from '../src/lib/agent/env'
import { carriedSession, openRun, patch } from '../src/lib/agent/sessions'
import { withStore } from '../src/lib/agent/store'
import { setBoardRoot } from '../src/lib/paths'
import { cleanupCodingWorkspace } from '../src/lib/studios/coding-delivery'

let root: string
let cwd: string

beforeEach(() => {
  cwd = process.cwd()
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coding-delivery-')))
  fs.mkdirSync(path.join(root, 'docs', 'kanban', 'todo'), { recursive: true })
  setBoardRoot(root)
  fs.writeFileSync(path.join(root, 'docs/kanban/todo/1-saved-task.md'),
    '---\ntitle: Saved task\nstatus: implementing\nstudio: coding\n---\n\nSaved work.\n')
  process.chdir(root)
})

afterEach(() => {
  process.chdir(cwd)
  delete process.env[DELIVERY_PHASE_ENV]
  delete process.env[RUN_ENV]
  fs.rmSync(root, { recursive: true, force: true })
})

function git(args: string[], dir = root) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function cleanup(id: string) {
  const release = await lockDeliveryProject(root, () => false)
  assert.ok(release)
  try { return cleanupCodingWorkspace(id, 1) }
  finally { release() }
}

it('holds unlanded or dirty Git work and resumes a partial cleanup without touching another checkout', async () => {
  git(['init', '-qb', 'main'])
  git(['config', 'user.name', 'Test'])
  git(['config', 'user.email', 'test@example.test'])
  git(['commit', '-qm', 'Base', '--allow-empty'])
  process.env[DELIVERY_PHASE_ENV] = 'implement'
  const opened = openRun({ action: 'implement', id: 1 }, 'Implement.')
  if ('error' in opened) assert.fail(opened.error)
  const { deliveryId, cwd: work, sessionId } = opened.run
  const id = deliveryId!
  const branch = 'akb/' + id
  fs.writeFileSync(path.join(work!, 'result.txt'), 'Saved work')
  git(['add', 'result.txt'], work)
  git(['commit', '-qm', 'Implement'], work)
  const commit = git(['rev-parse', 'HEAD'], work)
  withStore(store => {
    const saved = store.deliveries.find(row => row.deliveryId === id)!
    saved.status = 'finished'
    saved.endedAt = Date.now()
    saved.landing = { status: 'landed', commit, at: saved.endedAt, attempts: 0 }
    store.runs.find(run => run.sessionId === sessionId)!.status = 'done'
  })
  assert.match((await cleanup(id))!, /target branch/)
  git(['merge', '-q', '--ff-only', branch])
  fs.appendFileSync(path.join(work!, 'result.txt'), 'later commit')
  git(['commit', '-qam', 'Later tip'], work)
  assert.match((await cleanup(id))!, /task branch tip/)
  git(['merge', '-q', '--ff-only', branch])
  fs.writeFileSync(path.join(work!, 'dirty.txt'), 'Keep this')
  assert.match((await cleanup(id))!, /local changes/)
  fs.unlinkSync(path.join(work!, 'dirty.txt'))
  git(['worktree', 'remove', work!])
  const other = path.join(root, 'other checkout')
  git(['worktree', 'add', '-q', other, branch])
  assert.match((await cleanup(id))!, /still holds/)
  git(['worktree', 'remove', other])
  assert.equal(await cleanup(id), undefined)
  assert.equal(git(['branch', '--list', branch]), '')
  assert.ok(!fs.existsSync(path.dirname(path.dirname(work!))))
  assert.equal(await cleanup(id), undefined)
})

it('removes a clean Git worktree and its branch after a successful archive', async () => {
  git(['init', '-qb', 'main'])
  git(['config', 'user.name', 'Test'])
  git(['config', 'user.email', 'test@example.test'])
  git(['commit', '-qm', 'Base', '--allow-empty'])
  process.env[DELIVERY_PHASE_ENV] = 'implement'
  const opened = openRun({ action: 'implement', id: 1 }, 'Implement.')
  if ('error' in opened) assert.fail(opened.error)
  const { deliveryId: id, cwd: work, sessionId } = opened.run
  const branch = 'akb/' + id
  git(['commit', '-qm', 'Implement', '--allow-empty'], work)
  patch(sessionId, run => { run.status = 'done'; run.endedAt = Date.now() })
  process.env[DELIVERY_PHASE_ENV] = 'land'
  const req = { action: 'implement' as const, id: 1, carry: { resumeId: sessionId, landFrom: sessionId } }
  const land = openRun(req, 'Land.', [], undefined, carriedSession(req)?.carried)
  if ('error' in land) assert.fail(land.error)
  process.env[RUN_ENV] = land.run.sessionId
  await assert.rejects(taskArchive('1', { dir: root, cwd: root }), /commit could not be verified/)
  assert.equal(findDelivery(id!)?.status, 'active')
  assert.ok(fs.existsSync(work!))
  git(['merge', '-q', '--ff-only', branch])
  assert.equal((await taskArchive('1', { dir: root, cwd: root })).archive_status, 'archived')
  patch(land.run.sessionId, run => { run.status = 'done'; run.endedAt = Date.now() })
  assert.equal(await cleanup(id!), undefined)
  assert.ok(!fs.existsSync(work!))
  assert.equal(git(['branch', '--list', branch]), '')
  assert.deepEqual(landingOf(findDelivery(id!)!), { branch: 'main', commit: git(['rev-parse', 'HEAD']) })
})
