import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, it } from 'node:test'
import { taskArchive } from '../src/commands/task'
import { cmdStudioFile } from '../src/commands/studio-file'
import { prepareDelivery } from '../src/lib/agent/commit-mode'
import { landingOf } from '../src/lib/agent/delivery-archive'
import { findDelivery } from '../src/lib/agent/deliveries'
import { lockDeliveryProject } from '../src/lib/agent/delivery-workspace'
import { DELIVERY_PHASE_ENV, RUN_ENV } from '../src/lib/agent/env'
import { printFlow } from '../src/lib/agent/flow'
import { startCollecting, stopCollecting } from '../src/lib/io'
import { carriedSession, openRun, patch } from '../src/lib/agent/sessions'
import { withStore } from '../src/lib/agent/store'
import { watchRun } from '../src/lib/agent/watch'
import { setBoardRoot } from '../src/lib/paths'
import { cleanupCodingWorkspace } from '../src/lib/studios/coding-delivery'
import { move, uiConfigOf } from './helpers/board'
import { PROMPT_OF } from './helpers/fake-agent'

let root: string
let cwd: string

beforeEach(async () => {
  cwd = process.cwd()
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coding-delivery-')))
  fs.mkdirSync(path.join(root, 'docs', 'kanban', 'todo'), { recursive: true })
  setBoardRoot(root)
  await move(root, ['create', '--id', '1', '--title', 'Saved task'])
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

function prepare(studio: string) {
  const prepared = prepareDelivery(1, studio)
  if ('error' in prepared) assert.fail(prepared.error)
  return prepared.start
}

async function cleanup(id: string) {
  const release = await lockDeliveryProject(root, () => false)
  assert.ok(release)
  try { return cleanupCodingWorkspace(id, 1) }
  finally { release() }
}

it('prepares a workspace only for Coding and keeps other studios in the project', () => {
  process.env[DELIVERY_PHASE_ENV] = 'implement'
  assert.equal(prepare('blog-post').worktree, undefined)
  assert.ok(!fs.existsSync(path.join(root, '.akb', 'worktrees')))
  assert.ok(prepare('wf_builtin_coding').worktree)
  git(['init', '-qb', 'main'])
  assert.equal(prepare('blog-post').worktree, undefined)
  assert.equal(prepare('coding').worktree, '.')
})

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

it('switches a local non-Git run to Land in the same conversation and cleans only after archive succeeds', async () => {
  const script = path.join(root, 'agent.cjs')
  fs.writeFileSync(path.join(root, 'result.txt'), 'Original')
  fs.writeFileSync(script, `${PROMPT_OF}
    const fs = require('node:fs');
    (async () => {
      const phase = process.env.AI4KANBAN_DELIVERY_PHASE;
      fs.writeFileSync(${JSON.stringify(root)} + '/' + phase + '.json', JSON.stringify({
        cwd: process.cwd(), prompt: await promptOf(), args: process.argv
      }));
      if (phase === 'implement') fs.writeFileSync('result.txt', 'Implemented');
      console.log(JSON.stringify({ type: 'result', result: 'Saved' }));
    })();
  `)
  fs.writeFileSync(uiConfigOf(root, 'docs', 'kanban'), JSON.stringify({
    runtimes: [{ id: 'global', name: 'Global', harness: 'claude-code',
      settings: { command: `"${process.execPath}" "${script}"` } }],
  }))
  const opened = openRun({ action: 'implement', id: 1 }, 'Implement the saved task.')
  if ('error' in opened) assert.fail(opened.error)
  // A retry watcher inherits the implementation phase.
  process.env[DELIVERY_PHASE_ENV] = 'implement'
  assert.equal(await watchRun(opened.run.sessionId), 0)
  const id = opened.run.deliveryId!
  const work = opened.run.cwd!
  const land = withStore(store => store.runs.find(run => run.deliveryId === id && run.deliveryPhase === 'land'))
  assert.ok(land)
  assert.equal(land.continues?.resumeId, opened.run.sessionId)
  assert.equal(fs.readFileSync(path.join(work, 'result.txt'), 'utf8'), 'Implemented')
  assert.equal(fs.readFileSync(path.join(root, 'result.txt'), 'utf8'), 'Original')
  const implement = JSON.parse(fs.readFileSync(path.join(root, 'implement.json'), 'utf8'))
  assert.equal(fs.realpathSync(implement.cwd), work)
  assert.match(implement.prompt, /references\/implement.md/)
  assert.doesNotMatch(implement.prompt, /references\/land.md|guide archive|task archive|## Land|Land applies/)
  assert.ok(!fs.existsSync(path.join(root, 'land.json')))

  process.env[RUN_ENV] = land.sessionId
  process.env[DELIVERY_PHASE_ENV] = 'implement'
  await assert.rejects(taskArchive('1', { dir: root, cwd: root }), /Archive is unavailable during implementation/)
  assert.ok(fs.existsSync(work))
  process.env[DELIVERY_PHASE_ENV] = 'land'
  fs.copyFileSync(path.join(work, 'result.txt'), path.join(root, 'result.txt'))
  assert.equal((await taskArchive('1', { dir: root, cwd: root })).archive_status, 'archived')
  delete process.env[RUN_ENV]
  assert.equal(await watchRun(land.sessionId), 0)
  const applied = JSON.parse(fs.readFileSync(path.join(root, 'land.json'), 'utf8'))
  assert.equal(fs.realpathSync(applied.cwd), root)
  assert.ok(applied.args.includes(opened.run.sessionId))
  assert.ok(applied.prompt.includes(work))
  assert.match(applied.prompt, /references\/land.md|guide archive/)
  assert.doesNotMatch(applied.prompt, /references\/implement.md/)
  assert.equal(findDelivery(id)?.status, 'finished')
  assert.ok(!fs.existsSync(work))
  assert.equal(fs.readFileSync(path.join(root, 'result.txt'), 'utf8'), 'Implemented')
})

it('keeps active, paused and cancelled copies and retries when only one archived copy remains', async () => {
  const opened = openRun({ action: 'implement', id: 1 }, 'Implement.')
  if ('error' in opened) assert.fail(opened.error)
  const id = opened.run.deliveryId!
  const work = opened.run.cwd!
  const update = (status: 'active' | 'cancelled' | 'finished', runStatus: 'running' | 'stopped' | 'done') =>
    withStore(store => {
      Object.assign(store.deliveries.find(row => row.deliveryId === id)!, { status, endedAt: Date.now() })
      store.runs.find(run => run.sessionId === opened.run.sessionId)!.status = runStatus
    })
  for (const [status, runStatus] of [['active', 'running'], ['active', 'stopped'], ['cancelled', 'stopped']] as const) {
    update(status, runStatus)
    await cleanup(id)
    assert.ok(fs.existsSync(work))
  }
  update('finished', 'running')
  assert.match((await cleanup(id))!, /process/)
  assert.ok(fs.existsSync(work))
  update('finished', 'done')
  fs.rmSync(path.join(path.dirname(work), 'base'), { recursive: true })
  assert.equal(await cleanup(id), undefined)
  assert.ok(!fs.existsSync(work))
})

it('keeps the printed Implement flow and its Studio reference chain free of landing instructions', () => {
  process.env[DELIVERY_PHASE_ENV] = 'implement'
  startCollecting()
  const flow = printFlow({ action: 'implement', id: 1 })
  const studio = cmdStudioFile('coding', 'STUDIO.md')
  const work = cmdStudioFile('coding', 'references/implement.md')
  const all = JSON.stringify([flow, studio, work, stopCollecting()])
  assert.match(all, /guide implement/)
  assert.match(all, /references\/implement.md/)
  assert.doesNotMatch(all, /guide archive|task archive|references\/land.md|## Land/)
})
