// Refinement is one planning session (#1203). Applying user answers and a revise settle the
// card in their own session, and nothing follows any of them on a coding card.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'

import { findCard } from '../src/lib/view/read.ts'
import { canRefine } from '../src/lib/view/rules.ts'
import { refineRunsAfter } from '../src/lib/agent/follow.ts'
import {
  claimChanges,
  markBoard,
  refinementRequest,
  refinementRunsAfter,
  type BoardMarks,
} from '../src/lib/agent/refine.ts'
import {
  askForRefine,
  clearAsks,
  closeRun,
  openRun,
  readRefineAsks,
} from '../src/lib/agent/sessions.ts'
import type { AgentAction, RunRecord } from '../src/lib/agent/types.ts'
import { withStore } from '../src/lib/agent/store.ts'
import { setBoardDir, setBoardRoot } from '../src/lib/paths.ts'
import { forgetMachineState } from './helpers/board.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-refine-'))
const track = path.join(root, 'docs', 'kanban', 'todo', 'skill')
const cardFile = path.join(track, '7-a-card-to-refine.md')

beforeEach(() => {
  fs.rmSync(path.join(root, 'docs'), { recursive: true, force: true })
  forgetMachineState(root)
  fs.mkdirSync(track, { recursive: true })
  fs.writeFileSync(path.join(root, 'docs', 'kanban', 'todo', 'README.md'), '# Open tasks\n')
  fs.writeFileSync(path.join(root, 'docs', 'kanban', 'next-id'), '8\n')
  setBoardRoot(root)
})

after(() => fs.rmSync(root, { recursive: true, force: true }))

const asked = (text: string): string => `question: ${text}\n    options:\n      - A\n      - B\n    recommend: []`

function writeCard(opts: { status?: string; body?: string; questions?: string[] } = {}): void {
  const questions = opts.questions?.length
    ? ['questions:', ...opts.questions.map((q) => `  - ${q}`)]
    : ['questions: []']
  fs.writeFileSync(
    cardFile,
    [
      '---',
      'title: A card to refine',
      'priority: med',
      `status: ${opts.status ?? 'todo'}`,
      'blocked_by: []',
      'related: []',
      'modules: []',
      ...questions,
      '---',
      '',
      opts.body ?? 'The plan as it stands.',
      '',
      '## Todo',
      '',
      '- [ ] build it',
      '',
    ].join('\n'),
  )
}

const run = (action: AgentAction, round: number, extra: Partial<RunRecord> = {}): RunRecord => ({
  sessionId: 's',
  cardId: 7,
  action,
  status: 'done',
  startedAt: 0,
  harness: 'test',
  logPath: '/dev/null',
  refineRound: round,
  ...extra,
})

// A close, as the watcher does it: take what this run is answerable for, then work out the
// sessions that follow from it.
const closing = (
  record: RunRecord,
  before: BoardMarks,
): ReturnType<typeof refinementRunsAfter> =>
  refinementRunsAfter(record, claimChanges(before, record.sessionId), before)

function afterSession(
  action: AgentAction,
  round: number,
  wrote: () => void,
): ReturnType<typeof refinementRunsAfter> {
  const before: BoardMarks = markBoard()
  wrote()
  return closing(run(action, round), before)
}

// A second card in the same track — the piece a run splits off, or one it only edits.
function writePiece(id: number, opts: { body?: string; blockedBy?: number[] } = {}): void {
  fs.writeFileSync(
    path.join(track, `${id}-a-piece.md`),
    [
      '---',
      `title: Piece ${id}`,
      'priority: med',
      'status: todo',
      `blocked_by: [${(opts.blockedBy ?? []).join(', ')}]`,
      'related: []',
      'modules: []',
      'questions: []',
      '---',
      '',
      opts.body ?? 'Enough to name the piece.',
      '',
      '## Todo',
      '',
      '- [ ] build it',
      '',
    ].join('\n'),
  )
}

describe('entering refinement', () => {
  it('runs an assigned unlocked Cloud stage after the card became ready (#880)', () => {
    writeCard({ status: 'ready' })
    const previous = [process.env.AI4KANBAN_TASK_REVIEW, process.env.AI4KANBAN_REVIEW_STAGES]
    const review = {
      revision: 5,
      plan: [{ id: 'design', title: 'Design', after: [], previews: [] }, { id: 'delivery', title: 'Delivery', after: ['design'], previews: [] }],
      stages: [{ id: 'design', status: 'approved', revision: 4, snapshot: {} }, { id: 'delivery', status: 'available', revision: 5, snapshot: null }],
    }
    try {
      process.env.AI4KANBAN_TASK_REVIEW = JSON.stringify(review)
      process.env.AI4KANBAN_REVIEW_STAGES = JSON.stringify(['delivery'])
      assert.equal('error' in refinementRequest({ action: 'refine', id: 7 }), false)
      for (const status of ['blocked', 'ready', 'waiting_review', 'approved']) {
        review.stages[1]!.status = status
        process.env.AI4KANBAN_TASK_REVIEW = JSON.stringify(review)
        assert.equal('error' in refinementRequest({ action: 'refine', id: 7 }), true)
      }
      review.stages[1]!.status = 'running'
      process.env.AI4KANBAN_TASK_REVIEW = JSON.stringify(review)
      assert.equal('error' in refinementRequest({ action: 'refine', id: 7 }), false)
      process.env.AI4KANBAN_TASK_REVIEW = JSON.stringify(review)
      process.env.AI4KANBAN_REVIEW_STAGES = JSON.stringify(['design'])
      assert.equal('error' in refinementRequest({ action: 'refine', id: 7 }), true)
      process.env.AI4KANBAN_REVIEW_STAGES = JSON.stringify(['delivery'])
      writeCard({ status: 'ready', questions: [asked('Which layout?')] })
      assert.equal('error' in refinementRequest({ action: 'refine', id: 7 }), true)
    } finally {
      for (const [i, key] of ['AI4KANBAN_TASK_REVIEW', 'AI4KANBAN_REVIEW_STAGES'].entries()) {
        if (previous[i] === undefined) delete process.env[key]
        else process.env[key] = previous[i]
      }
    }
  })

  it('starts with a question audit when the card has no questions', () => {
    writeCard()
    assert.deepEqual(refinementRequest({ action: 'refine', id: 7 }), {
      action: 'clarify',
      id: 7,
      title: 'A card to refine',
      notes: undefined,
      refineRound: 1,
    })
  })

  it('waits for a Preview confirmation before refining a flat Cloud plan', (t) => {
    const previous = process.env.AI4KANBAN_TASK_REVIEW
    t.after(() => {
      if (previous === undefined) delete process.env.AI4KANBAN_TASK_REVIEW
      else process.env.AI4KANBAN_TASK_REVIEW = previous
    })
    process.env.AI4KANBAN_TASK_REVIEW = JSON.stringify({
      plan: { previews: ['api-docs', 'schema'], rule: '' }, stages: [],
    })

    writeCard({ questions: ['question: Confirm the API design and continue to the schema?\n    mode: confirm'] })
    const request = refinementRequest({ action: 'refine', id: 7 })
    assert.match('error' in request ? request.error : '', /waiting for the user to answer its open questions/)

    writeCard()
    assert.ok(!('error' in refinementRequest({ action: 'refine', id: 7 })))
  })

  it('starts the same QA session on an old question with no choices', () => {
    writeCard({ questions: ['Which boundary applies?'] })
    const request = refinementRequest({ action: 'refine', id: 7 })
    assert.ok(!('error' in request))
    assert.equal(request.action, 'clarify')
  })

  it('starts the same QA session when only some open questions have choices', () => {
    writeCard({ questions: [asked('Which layout?'), 'Which boundary applies?'] })
    const request = refinementRequest({ action: 'refine', id: 7 })
    assert.ok(!('error' in request))
    assert.equal(request.action, 'clarify')
  })
})

describe('a refine the board refuses', () => {
  it('says a card whose every open question has choices is waiting for the answer (#1366)', () => {
    writeCard({ questions: [asked('Which layout?')] })
    const request = refinementRequest({ action: 'refine', id: 7 })
    assert.match('error' in request ? request.error : '', /#7 is waiting for the user to answer .* refines it on its own/)
  })

  it('keeps its plain words for a card no answer would make refinable', () => {
    writeCard({ status: 'ready' })
    const request = refinementRequest({ action: 'refine', id: 7 })
    assert.deepEqual(request, { error: 'a refine would not move #7' })
  })
})

describe('the planning session', () => {
  it('ends the loop when it marks the card ready', () => {
    writeCard({ questions: ['Which boundary applies?'] })
    const { runs, stalled } = afterSession('clarify', 1, () => {
      writeCard({ status: 'ready', body: 'The boundary is settled.' })
    })
    assert.deepEqual(runs, [])
    assert.equal(stalled, undefined)
  })

  it('starts no second pass on a card it left at todo, and says so', () => {
    writeCard()
    const { runs, stalled, stalledWhy } = afterSession('clarify', 1, () => {})
    assert.deepEqual(runs, [])
    assert.match(stalled ?? '', /#7 still needs planning/)
    assert.deepEqual(stalledWhy, [{ kind: 'refineStalled', args: { card: '7' } }])
  })

  it('waits when QA leaves only revalidated user questions', () => {
    writeCard({ questions: ['Which boundary applies?'] })
    const { runs, stalled } = afterSession('clarify', 1, () => {
      writeCard({ questions: [asked('Which boundary applies?')] })
    })
    assert.deepEqual(runs, [])
    assert.equal(stalled, undefined)
  })

})

describe('applying user answers', () => {
  const resolveRun = (flowId = 'answer-flow'): RunRecord => ({
    ...run('resolve', 1, { flowId }),
    refineRound: undefined,
  })

  it('records a standalone resolve outside the refinement pass chain', () => {
    writeCard({ questions: [asked('Which boundary applies?')] })
    const opened = openRun({ action: 'resolve', id: 7, title: 'A card to refine' }, 'prompt', [])
    if ('error' in opened) throw new Error(opened.error)
    assert.equal(opened.run.refineRound, undefined)
  })

  it('ends with the resolve: nothing follows a card it settled', () => {
    writeCard({ questions: [asked('Which boundary applies?')] })
    const before = markBoard()
    writeCard({ body: 'The selected boundary is applied.' })
    const { runs, stalled } = closing(resolveRun(), before)
    assert.deepEqual(runs, [])
    assert.equal(stalled, undefined)
  })

  it('waits when user decisions remain', () => {
    writeCard({ questions: [asked('Which boundary?'), asked('Which layout?')] })
    const before = markBoard()
    writeCard({ body: 'The boundary is applied.', questions: [asked('Which layout?')] })
    const { runs, stalled } = closing(resolveRun(), before)
    assert.deepEqual(runs, [])
    assert.equal(stalled, undefined)
  })

  it('never triggers refine for resolve during an active delivery', () => {
    writeCard({ questions: [asked('Which boundary?')] })
    withStore((store) => {
      store.deliveries.push({
        deliveryId: 'd-resolve',
        cardId: 1,
        title: 'A card to refine',
        approved: '',
        status: 'active',
        startedAt: Date.now(),
        sessions: ['impl-1'],
        steps: [{ step: 'started', at: Date.now() }],
      })
    })
    const before = markBoard()
    writeCard({ body: 'Updated requirements applied.' })
    const { runs, stalled } = closing({ ...resolveRun(), deliveryId: 'd-resolve' }, before)
    assert.deepEqual(runs, [])
    assert.equal(stalled, undefined)
  })
})

// A job is several sessions long, and the record has to say so: the runs panel groups by
// this id, so a broken chain reads as unrelated runs on the same card.
describe('one job, several sessions', () => {
  const openPass = (round: number, flowId?: string) => {
    const opened = openRun(
      { action: 'clarify', id: 7, title: 'A card to refine', refineRound: round, flowId },
      'prompt',
      [],
    )
    if ('error' in opened) throw new Error(opened.error)
    return opened.run
  }

  it('gives an ordinary run a flow of its own, so the panel can hang its sessions off it', () => {
    writeCard()
    const opened = openRun({ action: 'edit', id: 7, title: 'A card to refine' }, 'prompt', [])
    if ('error' in opened) throw new Error(opened.error)
    assert.ok(opened.run.flowId)
  })

  it('gives a second refinement on the same card an id of its own', async () => {
    writeCard()
    const first = openPass(1)
    fs.writeFileSync(first.logPath, 'log\n')
    await closeRun(first.sessionId, { status: 'done', ok: true, code: 0 })
    const second = openPass(1)
    assert.ok(second.flowId)
    assert.notEqual(second.flowId, first.flowId)
  })
})

// A revise applies the requested change in its own session, and nothing follows it.
describe('a revise', () => {
  const reviseRun = (flowId = 'revise-flow'): RunRecord => ({
    ...run('edit', 1, { flowId }),
    refineRound: undefined,
  })

  it('ends with the revise', () => {
    writeCard()
    const before = markBoard()
    writeCard({ body: 'The plan, revised.' })
    const { runs, stalled } = closing(reviseRun(), before)
    assert.deepEqual(runs, [])
    assert.equal(stalled, undefined)
  })

  it('waits when user decisions remain', () => {
    writeCard({ questions: [asked('Which boundary applies?')] })
    const before = markBoard()
    writeCard({ body: 'The plan, revised.', questions: [asked('Which boundary applies?')] })
    const { runs, stalled } = closing(reviseRun(), before)
    assert.deepEqual(runs, [])
    assert.equal(stalled, undefined)
  })

})

describe('an explicit refine handoff', () => {
  it('dispatches maintenance follow-ups only on a local board or within the leased card', () => {
    const maintenance = run('prune-memory', 1, { cardId: null, refineRound: undefined })
    const before = markBoard()
    writeCard()
    assert.deepEqual(closing(maintenance, before).runs.map(req => req.id), [7])
    const cloudBoard = path.join(root, '.akb', 'kanban')
    fs.mkdirSync(cloudBoard, { recursive: true })
    fs.cpSync(path.join(root, 'docs', 'kanban', 'todo'), path.join(cloudBoard, 'todo'), { recursive: true })
    fs.writeFileSync(path.join(cloudBoard, '..', 'base.json'), JSON.stringify({ project: 'project' }))
    setBoardDir(cloudBoard)
    assert.deepEqual(refinementRunsAfter(maintenance, [7], before).runs, [])
    assert.deepEqual(refinementRunsAfter({
      ...maintenance, cloudExecution: { job: 'maintenance', machine: 'runner' },
    }, [7], before).runs, [])
  })

  it('writes one ask down however many times the run asks', () => {
    writeCard()
    const opened = openRun({ action: 'edit', id: 7, title: 'A card to refine' }, 'prompt', [])
    if ('error' in opened) throw new Error(opened.error)
    const { sessionId } = opened.run
    assert.equal(askForRefine(sessionId, { cardId: 7 }), 'queued')
    assert.equal(askForRefine(sessionId, { cardId: 7 }), 'already')
    assert.deepEqual(readRefineAsks(sessionId), [{ cardId: 7, notes: undefined }])
    clearAsks(sessionId)
    assert.deepEqual(readRefineAsks(sessionId), [])
  })

  it('queues a fresh clarify session for the asked card', () => {
    writeCard()
    const opened = openRun({ action: 'prune-memory' }, 'prompt', [])
    if ('error' in opened) throw new Error(opened.error)
    assert.equal(askForRefine(opened.run.sessionId, { cardId: 7 }), 'queued')
    assert.equal(refineRunsAfter(readRefineAsks(opened.run.sessionId))[0]!.action, 'clarify')
  })
})

// Several runs are up at once and their windows overlap, so "the board changed while I was
// running" is not the same question as "I changed the board". A run that answered the first
// one adopted its neighbours' cards and started their loops over.
describe('two runs at once', () => {
  // A long run elsewhere on the board — a recurring run on another card, say. It is up
  // before the pass on #7 starts and still up when that pass has finished.
  const other = (): RunRecord => ({
    ...run('run', 1, { sessionId: 'run-9', cardId: 9 }),
    refineRound: undefined,
  })

  it('leaves a card the run that changed it has already accounted for', () => {
    writeCard()
    const wide = markBoard()
    const narrow = markBoard()
    writeCard({ body: 'The plan, rewritten by the pass on #7.' })
    // The pass on #7 closes first and takes its own change with it.
    assert.deepEqual(closing(run('clarify', 1), narrow).runs, [])
    // The long run closes later. #7 changed inside its window too, and it is none of its
    // business.
    assert.deepEqual(closing(other(), wide).runs, [])
  })

  it('still refines a card it changed itself', () => {
    writeCard()
    const wide = markBoard()
    writeCard({ body: 'A follow-up the long run wrote itself.' })
    assert.deepEqual(
      closing(other(), wide).runs.map((r) => [r.action, r.id]),
      [['clarify', 7]],
    )
  })

  it('leaves a card another run is still working on to that run', () => {
    writeCard()
    const opened = openRun({ action: 'clarify', id: 7, title: 'A card to refine' }, 'prompt', [])
    if ('error' in opened) throw new Error(opened.error)
    const wide = markBoard()
    writeCard({ body: 'What the live pass on #7 is writing.' })
    assert.deepEqual(closing(other(), wide).runs, [])
  })

  it('leaves a new card with the cardless run that created it', () => {
    const wide = markBoard()
    const creator: RunRecord = {
      ...run('implement', 1, { sessionId: 'create', cardId: null }),
      status: 'running',
      refineRound: undefined,
      createdCardIds: [7],
    }
    withStore((store) => store.runs.push(creator))
    writeCard()

    assert.deepEqual(closing(other(), wide).runs, [])
  })
})

// A split's subtasks are Cloud tasks, planned there; one written on this board in the run is
// an ordinary created card, and gets the usual inferred follow-up.
describe('the refine a created card gets', () => {
  it('follows up a subtask the split wrote here', () => {
    writeCard()
    const before = markBoard()
    const group = path.join(root, 'docs', 'kanban', 'todo', '7-a-card-to-refine')
    const nestedTrack = path.join(group, 'skill')
    fs.mkdirSync(nestedTrack, { recursive: true })
    fs.renameSync(cardFile, path.join(group, 'root.md'))
    fs.appendFileSync(path.join(group, 'root.md'), '\n## Subtasks\n\n- [ ] Refine the piece #8\n')
    writePiece(8)
    fs.renameSync(path.join(track, '8-a-piece.md'), path.join(nestedTrack, '8-a-piece.md'))

    const { runs, stalled } = closing(run('clarify', 1), before)
    assert.deepEqual(runs.map((r) => [r.action, r.id]), [['clarify', 8]])
    assert.equal(stalled, undefined)
  })

  it('leaves a blocked subtask to Cloud, which starts it once nothing blocks it', () => {
    writeCard()
    const before = markBoard()
    writePiece(10)
    writePiece(11, { blockedBy: [10] })
    const { runs } = closing(run('clarify', 1), before)
    assert.deepEqual(
      runs.map((r) => [r.action, r.id]),
      [['clarify', 10]],
    )
  })

  it('still follows every card an action outside that list changed', () => {
    writeCard()
    writePiece(10)
    const before = markBoard()
    writePiece(10, { body: 'Edited by the recurring run.' })
    writePiece(11)
    const recurring: RunRecord = {
      ...run('run', 1, { sessionId: 'run-9', cardId: 9 }),
      refineRound: undefined,
    }
    const { runs } = closing(recurring, before)
    assert.deepEqual(
      runs.map((r) => [r.action, r.id]),
      [
        ['clarify', 10],
        ['clarify', 11],
      ],
    )
  })
})

describe('refining an existing group (#688)', () => {
  function split() {
    const group = path.join(root, 'docs', 'kanban', 'todo', '7-a-card-to-refine')
    fs.mkdirSync(group, { recursive: true })
    const parent = path.join(group, 'root.md')
    fs.renameSync(cardFile, parent)
    fs.appendFileSync(parent, '\n- [x] Shipped #8\n- [ ] Remaining #9\n')
    writePiece(9)
    const child = path.join(group, '9-a-piece.md')
    fs.renameSync(path.join(track, '9-a-piece.md'), child)
    fs.appendFileSync(child, '\nApproved preview and completed work.\n- [x] First step\n')
    return { parent, child }
  }

  it('checks a complete split once without changing progress or scheduling the parent again', () => {
    writeCard()
    const { parent, child } = split()
    const original = [parent, child].map((file) => fs.readFileSync(file, 'utf8'))
    assert.ok(!('error' in refinementRequest({ action: 'refine', id: 7 })))
    const before = markBoard()
    const result = closing(run('clarify', 1), before)
    assert.deepEqual(result.runs, [])
    assert.equal(result.stalled, undefined)
    assert.deepEqual([parent, child].map((file) => fs.readFileSync(file, 'utf8')), original)
  })

  it('accepts a queued request after a split and follows only a newly added gap', () => {
    writeCard()
    const queued = refinementRequest({ action: 'refine', id: 7 })
    const { parent, child } = split()
    const original = fs.readFileSync(child, 'utf8')
    assert.deepEqual(refinementRequest({ action: 'refine', id: 7 }), queued)
    const before = markBoard()
    writePiece(10)
    fs.appendFileSync(parent, '- [ ] Missing coverage #10\n')
    const result = closing(run('clarify', 1), before)
    assert.deepEqual(result.runs.map((req) => req.id), [10])
    assert.equal(result.stalled, undefined)
    assert.equal(fs.readFileSync(child, 'utf8'), original)
  })

  it('keeps completion, implementation and question boundaries', () => {
    writeCard()
    split()
    const card = findCard(7)!
    assert.equal(canRefine(card), true)
    assert.equal(canRefine({ ...card, todos: { total: 2, done: 2 } }), false)
    assert.equal(canRefine({ ...card, status: 'implementing' }), false)
    assert.equal(canRefine({ ...card, questions: [{ text: 'Choose?', options: ['A', 'B'] }] }), false)
  })

  it('still schedules refine for a newly created card marked ready without a Preview', () => {
    const before = markBoard()
    writeCard({ status: 'ready' })
    const result = closing(run('implement', 1, { cardId: 99 }), before)
    assert.deepEqual(result.runs.map((req) => ({ action: req.action, id: req.id })), [{ action: 'clarify', id: 7 }])
  })
})
