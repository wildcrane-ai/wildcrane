// Reflection queues, prompt context, and submission guidance.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { AgentRequest } from '../src/lib/agent/types.ts'
import { printFlow } from '../src/lib/agent/flow.ts'
import { buildAsk, buildRun } from '../src/lib/agent/prompts.ts'
import { writeConfig } from '../src/lib/agent/settings.ts'
import { queueCompleted } from '../src/lib/agent/propose.ts'
import { closeRun, openRun } from '../src/lib/agent/sessions.ts'
import { reflectQueue } from '../src/lib/agent/settings.ts'
import { logPathOf, withStore } from '../src/lib/agent/store.ts'
import { setBoardRoot } from '../src/lib/paths.ts'
import { editStudio, resetOfficial } from './helpers/official.ts'

let root = ''

const kanban = (): string => path.join(root, 'docs', 'kanban')
const TODO = (): string => path.join(kanban(), 'todo')
const ARCHIVE = (): string => path.join(kanban(), '.archive')

const cardText = (title: string, studio: string): string =>
  [
    '---',
    `title: ${title}`,
    'priority: med',
    'status: todo',
    'blocked_by: []',
    'related: []',
    'modules: []',
    'questions: []',
    `studio: ${studio}`,
    '---',
    '',
    'What this card was for.',
    '',
    '<!-- agent -->',
    '',
    '## Scope',
    '- **A requirement**: something observable.',
    '',
    '## Todo',
    '- [x] Build it.',
    '',
  ].join('\n')

const open = (id: number, studio = 'coding'): void => {
  fs.writeFileSync(path.join(TODO(), `${id}-card.md`), cardText(`card ${id}`, studio))
}

/** Move an open card into the archive, the way `task archive` renames it. */
const complete = (id: number): void => {
  fs.mkdirSync(ARCHIVE(), { recursive: true })
  fs.renameSync(path.join(TODO(), `${id}-card.md`), path.join(ARCHIVE(), `${id}-card.md`))
}

/** The board as a run's watcher marked it at the spawn: the ids still open then. */
const openNow = (): number[] =>
  fs
    .readdirSync(TODO())
    .filter((name) => /^\d+-/.test(name))
    .map((name) => Number(name.split('-')[0]))

/** Everything printed while `work` ran — a command that says rather than returns. */
async function said(work: () => unknown): Promise<string> {
  const lines: string[] = []
  const wasLog = console.log
  console.log = (line: unknown) => {
    lines.push(String(line))
  }
  try {
    await work()
  } finally {
    console.log = wasLog
  }
  return lines.join('\n')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-proposer-'))
  fs.mkdirSync(TODO(), { recursive: true })
  fs.writeFileSync(path.join(TODO(), 'README.md'), '# Open tasks\n')
  fs.writeFileSync(path.join(kanban(), 'next-id'), '99\n')
  setBoardRoot(root)
})

afterEach(() => {
  resetOfficial()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('what archiving hands over', () => {
  /** Write the reflection down as started, then close it the way its watcher does. */
  const reflectOn = async (cards: number[], status: 'done' | 'error'): Promise<void> => {
    const opened = openRun({ action: 'reflect', cards }, 'prompt', [])
    assert.ok(!('error' in opened))
    // A finished run whose log is gone is pruned from the record.
    fs.mkdirSync(path.dirname(logPathOf(opened.run.sessionId)), { recursive: true })
    fs.writeFileSync(logPathOf(opened.run.sessionId), '')
    await closeRun(opened.run.sessionId, { status, ok: status === 'done', code: status === 'done' ? 0 : 1 })
  }

  /** Queue what completed since `before`, and read the queue back. */
  const queuedAfter = (before: number[]): number[] => {
    queueCompleted(before)
    return reflectQueue()
  }

  it('queues the card that reached the archive', () => {
    open(1)
    const before = openNow()
    complete(1)
    assert.deepEqual(queuedAfter(before), [1])
  })

  it('leaves completed cards from a Studio without rules out of the queue', () => {
    open(1, 'studio-builder')
    const before = openNow()
    complete(1)
    assert.deepEqual(queuedAfter(before), [])
  })

  it('queues every card completed at once, oldest first', () => {
    open(1)
    open(2)
    const before = openNow()
    complete(1)
    complete(2)
    assert.deepEqual(queuedAfter(before), [1, 2])
  })

  it('keeps queueing while a round is running', () => {
    open(1)
    open(2)
    let before = openNow()
    complete(1)
    queueCompleted(before)
    assert.ok(!('error' in openRun({ action: 'reflect', cards: [1] }, 'prompt', [])))
    before = openNow()
    complete(2)
    assert.deepEqual(queuedAfter(before), [1, 2])
  })

  it('keeps the cards of a round that failed', async () => {
    open(1)
    open(2)
    let before = openNow()
    complete(1)
    queueCompleted(before)
    await reflectOn([1], 'error')
    assert.deepEqual(reflectQueue(), [1])
    before = openNow()
    complete(2)
    assert.deepEqual(queuedAfter(before), [1, 2])
  })

  it('takes the cards of a round that passed off the queue, for good', async () => {
    open(1)
    const before = openNow()
    complete(1)
    queueCompleted(before)
    await reflectOn([1], 'done')
    assert.deepEqual(reflectQueue(), [])
    // A second run whose window also saw #1 complete queues it no more.
    assert.deepEqual(queuedAfter(before), [])
  })

  it('reflects on nothing while the card is still on the board', () => {
    open(1)
    assert.deepEqual(queuedAfter(openNow()), [])
  })

  it('leaves a card that was already in the archive before the run', () => {
    open(1)
    complete(1)
    assert.deepEqual(queuedAfter(openNow()), [])
  })

  it('never queues a card reflected on alone before batching', () => {
    open(1)
    const before = openNow()
    complete(1)
    assert.ok(!('error' in openRun({ action: 'reflect', cards: [1] }, 'prompt', [])))
    assert.equal(queueCompleted(before), false)
    assert.deepEqual(reflectQueue(), [])
  })
})

describe('the flow', () => {
  it('sends the run to the card the archive holds, which the board no longer has', () => {
    open(1)
    complete(1)
    const ask = buildAsk({ action: 'reflect', cards: [1] })
    assert.match(ask, /docs\/kanban\/\.archive\/1-card\.md/)
  })

  it('hands one run every card in its batch, each in its own block, sourced to itself', async () => {
    open(1)
    open(2)
    complete(1)
    complete(2)
    const ask = buildAsk({ action: 'reflect', cards: [1, 2] })
    assert.match(ask, /#1 \("card 1"\), #2 \("card 2"\)/)
    assert.match(ask, /<card id="1">\nfile +docs\/kanban\/\.archive\/1-card\.md\n(.*\n)*<\/card>\n<card id="2">\nfile +docs\/kanban\/\.archive\/2-card\.md/)
    const printed = await said(() => printFlow({ action: 'reflect', cards: [1, 2] }))
    assert.match(printed, /--source "#<id>" .*the archived file of the card it traces to/)
  })

  it('reads the card the archive holds, which the board no longer has', async () => {
    open(1)
    complete(1)
    const printed = await said(() => printFlow({ action: 'reflect', cards: [1] }))
    assert.match(printed, /docs\/kanban\/\.archive\/1-card\.md/)
    assert.match(printed, /task create --source/)
    assert.match(printed, /akb guide reflect/)
    assert.doesNotMatch(printed, /evaluate-task|# Evaluate a task|# Add tasks/)
    // And it is told outright that proposing nothing is a finished job.
    assert.match(printed, /propose nothing at all/)
  })

  it('carries the small-fixes pick into the printed flow (#1469)', async () => {
    open(1)
    complete(1)
    const printed = () => said(() => printFlow({ action: 'reflect', cards: [1] }))
    assert.doesNotMatch(await printed(), /Your settings on this board|settings below/)
    writeConfig((cfg) => void (cfg.specAgents = { proposer: { 'small-fixes': 'auto' } }))
    const auto = await printed()
    assert.match(auto, /Your settings on this board:\n- A small fix .*propose a task/)
    writeConfig((cfg) => void (cfg.specAgents = { proposer: { 'small-fixes': 'skip' } }))
    assert.match(await printed(), /Do not propose small fixes; list them in your report\./)
  })

  const ended = (extra: Record<string, unknown>): void => {
    withStore((store) => {
      store.deliveries.push({
        deliveryId: 'd1', cardId: 1, title: 'card 1', status: 'finished',
        startedAt: 1, endedAt: 2, sessions: [], approved: '', steps: [], ...extra,
      } as never)
    })
  }
  const reflect = (): Promise<string> => said(() => printFlow({ action: 'reflect', cards: [1] }))

  it('points at the commit a delivery landed', async () => {
    open(1)
    complete(1)
    ended({ landing: { status: 'landed', attempts: 1, commit: 'c1e0306d9a8b7c6d5e4f', at: 2 } })
    const printed = await reflect()
    assert.match(printed, /shipped +`git show c1e0306d9a8b`/)
  })

  it('lists the files a files delivery recorded', async () => {
    open(1)
    const file = path.join(TODO(), '1-card.md')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('- [x] Build it.', '- [x] Output: `notes/plan.md`\n- [x] Output: `art/cover.png`'))
    complete(1)
    ended({ commitMode: 'files', planned: [] })
    const printed = await reflect()
    assert.match(printed, /the files it delivered:\n.*notes\/plan\.md\n.*art\/cover\.png/)
  })

  it('falls back to the commits that name a card nothing delivered', async () => {
    open(1)
    complete(1)
    assert.match(await reflect(), /git log --grep "\(#1\)"/)
  })


  it('names no misses file to the memory review or a reflection', async () => {
    open(1)
    complete(1)
    for (const flow of [{ action: 'review-memory' }, { action: 'reflect', cards: [1] }] as AgentRequest[]) {
      assert.doesNotMatch(await said(() => printFlow(flow)), /missed\.md/)
    }
  })

  it('refuses a card that never reached the archive', () => {
    open(1)
    assert.throws(() => printFlow({ action: 'reflect', cards: [1] }), /\.archive/)
  })
})
