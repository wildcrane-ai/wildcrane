import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'

import { saveStudioSession } from '../../cli/src/lib/agent/cloud-studios'
import { readDeliveryState } from '../../cli/src/lib/machine/run-state'
import { kept } from '../src/cache'
import { taskSessionMatches, type FlowDeps } from '../src/flow'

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
