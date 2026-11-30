// Learning what the user does not want from removal reasons.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { rejectionsToReview } from '../src/lib/agent/dismissal-review.ts'
import { printFlow } from '../src/lib/agent/flow.ts'
import { openRun } from '../src/lib/agent/sessions.ts'
import { startCollecting, stopCollecting } from '../src/lib/io.ts'
import { scaffoldProjectMemory } from '../src/lib/memory.ts'
import { REJECTIONS_TO_REVIEW, setBoardRoot } from '../src/lib/paths.ts'
import { forgetMachineState } from './helpers/board.ts'

let root = ''

const kanban = (): string => path.join(root, 'docs', 'kanban')
const memoryFile = (): string => path.join(kanban(), 'memory', 'agents', 'planner', 'rejected.md')

/** One rejected card, as a Runner lays it out, or only in the board's own archive. */
function rejected(id: number, how: { by?: 'user' | 'agent' | ''; reason?: string; archived?: boolean } = {}): void {
  const dir = path.join(kanban(), '.archive', ...(how.archived ? [] : [REJECTIONS_TO_REVIEW]))
  fs.mkdirSync(dir, { recursive: true })
  const lines = ['---', `title: card ${id}`, 'priority: low', 'status: todo', 'blocked_by: []', 'related: []', 'modules: []', 'archived: 2026-09-01', 'rejected: true']
  if (how.reason) lines.push(`rejected_reason: ${how.reason}`)
  if (how.by !== '') lines.push(`rejected_at: '${new Date().toISOString()}'`, `rejected_by: ${how.by ?? 'user'}`)
  lines.push('questions: []', '---', '', `what card ${id} says`, '')
  fs.writeFileSync(path.join(dir, `${id}-card.md`), lines.join('\n'))
}

function quiet(job: () => void): string {
  const sink = startCollecting()
  try {
    job()
    return sink.out.join('\n')
  } finally {
    stopCollecting()
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-dismissal-review-'))
  fs.mkdirSync(path.join(kanban(), 'todo'), { recursive: true })
  fs.writeFileSync(path.join(kanban(), 'next-id'), '1\n')
  forgetMachineState(root)
  setBoardRoot(root)
})

afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('what a review reads', () => {
  it("takes only the user's rejections that carry a reason", () => {
    rejected(1, { reason: 'we never build a mobile app' })
    rejected(2)
    rejected(3, { by: 'agent', reason: 'superseded by #9' })
    rejected(4, { by: '', reason: 'a discard keeps its reason too' })
    assert.deepEqual(rejectionsToReview().map((r) => r.id), [1])
    assert.equal(rejectionsToReview()[0]!.reason, 'we never build a mobile app')
  })

  it('leaves the archive to Cloud: a task in both lists once, one only archived not at all (#199)', () => {
    rejected(1, { reason: 'new', archived: true })
    rejected(1, { reason: 'new' })
    rejected(2, { reason: 'already learned', archived: true })
    assert.deepEqual(rejectionsToReview().map((r) => r.id), [1])
  })

  it('is scaffolded with the planner memory', () => {
    scaffoldProjectMemory()
    assert.match(fs.readFileSync(memoryFile(), 'utf8'), /^# Rejected/)
    assert.equal(fs.existsSync(path.join(path.dirname(memoryFile()), 'dismissed.md')), false)
  })
})

describe('Review now', () => {
  it('never starts a second one', () => {
    const first = openRun({ action: 'review-dismissals' }, 'a prompt')
    assert.ok(!('error' in first))
    const second = openRun({ action: 'review-dismissals' }, 'a prompt')
    assert.ok('error' in second)
    assert.match(second.error, /already being reviewed/)
  })
})

describe('what the review is handed', () => {
  it('lists only task removals with their reasons and the file it writes', () => {
    rejected(7, { reason: 'we never build a mobile app' })
    const said = quiet(() => printFlow({ action: 'review-dismissals' }))
    assert.match(said, /#7 — card 7/)
    assert.match(said, /reason: we never build a mobile app/)
    assert.match(said, /memory\/agents\/planner\/rejected\.md/)
    assert.doesNotMatch(said, /window/)
  })
})
