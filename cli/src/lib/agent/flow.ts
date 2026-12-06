import { isCodingStudio, studioName } from '../shared/board-files'
import { runnerProject, workspaceTask } from '../cloud/tasks'
import { executionOf } from '../cloud/execution'
import { activeStudioPin, readVersion } from './cloud-studios'
import { listedStudioVersion } from './studio-shared'
import { studioForRun } from './runner'
import { cachePaths, cachePathsText } from './cache-context'

import fs from 'node:fs'
import path from 'node:path'

import { locate, locateArchived } from '../cards'
import { parseFrontmatter } from '../frontmatter'
import { say } from '../io'
import { findGuide } from '../guide'
import { PLANNER, agentMemoryDir } from '../memory'
import { die, rel, ARCHIVE, BOARD_STATE, KANBAN, MEMORY, REPO_ROOT } from '../paths'
import type { Meta, MoveResult } from '../types'
import { deliveryCwd } from './commit-mode'
import { deliveryPhase, SAVED_PREVIEW_FILE_ENV, taskReviewContext } from './env'
import { boardCommand } from './command'
import { taskAction, taskGuide } from './context'
import { activeDelivery, deliveryFor, withStudio } from './deliveries'
import { field, metaLine, numbered } from './facts'
import { taskChatsToReview, type ChatToReview } from './memory-review'
import { rejectionsToReview } from './dismissal-review'
import { buildAsk, describeProjectPaths, frozenRules, reflectedCards, settingsBlock, studioRulesBlock, taskActionAsk } from './prompts'
import { ruleFor, ruleOwner, ruleOwnerSays } from './rules'
import { taskReviewBoundary } from '../shared/review-plan'
import { isRetired, type AgentRequest, type DeliveryRecord, type StartableAction } from './types'

// The run id an agent works under. It lives in agent/env.ts, which imports nothing, so
// the delivery lock can ask the same question without pulling this module in behind it.
export { insideRun, runEnv } from './env'

// How many of a card's remaining steps are printed before the rest are counted instead. A
// long card's whole plan is in the file the flow names; the point here is to show what is
// left, not to copy the card.
const MAX_STEPS = 12

// ---- what the board says right now -----------------------------------------

/** One card, as a printed flow reads it. */
interface CardFacts {
  id: number
  /** The card file, repo-relative — the path as it really is, ready to open. */
  file: string
  /** The card text, for recorded delivery decisions. */
  text: string
  meta: Meta
  /** The unticked `## Todo` boxes, in order. */
  steps: string[]
  /** How many boxes are already ticked. Ticked boxes are history, so this is what the job
   *  must not touch. */
  ticked: number
}

// Where one flow reads its card. Everything works a card still on the board; a reflection
// works one that has just left it (#534), which `locate` no longer finds.
type CardHome = 'board' | 'archive'

function readCard(id: number, home: CardHome = 'board'): CardFacts {
  const pending = activeDelivery(id)?.completions?.some((c) => !c.finished)
  const found = home === 'archive' ? locateArchived(id) : locate(id) ?? (pending ? locateArchived(id) : null)
  if (!found) {
    die(
      home === 'archive'
        ? `no card #${id} in ${rel(ARCHIVE)}. A reflection reads the card the archive holds.`
        : `no card #${id} on this board. \`akb board list\` says what is open.`,
      { kind: 'card-not-found', id },
    )
  }
  const file = found.kind === 'group' ? path.join(found.target, 'root.md') : found.target
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    die(`#${id} is on the board but ${rel(file)} can't be read.`, { kind: 'card-unreadable', id })
  }
  const { meta, body } = parseFrontmatter(text)
  if (!meta) {
    die(`${rel(file)} has no frontmatter — restore this card from its last valid version before retrying.`, {
      kind: 'card-unreadable',
      id,
    })
  }
  const { steps, ticked } = readTodo(body)
  return {
    id,
    file: rel(file),
    text,
    meta,
    steps,
    ticked,
  }
}

// The `## Todo` boxes: what is left, and how many are ticked. A card body hard-wraps, so a
// step runs over several lines — the continuation lines are folded back onto the box they
// belong to, because half a sentence is not a step.
function readTodo(body: string): { steps: string[]; ticked: number } {
  const steps: string[] = []
  let ticked = 0
  let inTodo = false
  let open = false // the last box read was an unticked one, so a wrapped line belongs to it
  for (const line of body.split('\n')) {
    if (/^##\s/.test(line)) {
      inTodo = /^##\s+Todo\s*$/i.test(line)
      open = false
      continue
    }
    if (!inTodo) continue
    const box = line.match(/^\s*[-*]\s+\[([ xX])\]\s*(.*)$/)
    if (box) {
      if (box[1] === ' ') {
        steps.push(box[2]!.trim())
        open = true
      } else {
        ticked++
        open = false
      }
      continue
    }
    if (open && /^\s+\S/.test(line)) steps[steps.length - 1] += ` ${line.trim()}`
    else if (!line.trim()) open = false
  }
  return { steps, ticked }
}

// ---- laying one out --------------------------------------------------------

// A flow is built as sections, then printed.
interface Section {
  head: string
  lines: string[]
}

const indent = (line: string): string =>
  line
    .split('\n')
    .map((l) => (l.trim() ? `  ${l}` : ''))
    .join('\n')

// What is left of the plan. The remaining boxes are the job; the ticked ones are history and
// are counted rather than listed, so nobody re-does them.
function stepsField(card: CardFacts): string[] {
  if (!card.steps.length) {
    return field('steps', card.ticked ? `none left — all ${card.ticked} ticked` : 'the card has no ## Todo yet')
  }
  const shown = card.steps.slice(0, MAX_STEPS)
  const head = `${card.steps.length} left${card.ticked ? `, ${card.ticked} ticked already` : ''}:`
  const rest = card.steps.length > shown.length ? [`… and ${card.steps.length - shown.length} more in the card`] : []
  return field('steps', [head, ...numbered(shown).map((s) => `  ${s}`), ...rest])
}

// The same plan, counted rather than listed — for a job that isn't working through the
// steps and only needs to know whether any are left.
function stepsCount(card: CardFacts): string[] {
  if (!card.steps.length) return field('steps', `all ${card.ticked} ticked`)
  return field(
    'steps',
    `${card.steps.length} of ${card.steps.length + card.ticked} still unticked — read them in the card before you go on`,
  )
}

function approvedField(delivery: DeliveryRecord | undefined): string[] {
  if (!delivery) return []
  const approved = delivery.approved.trim()
  // A build with no card was given a sentence, not a file (#428): there is nothing it could
  // have moved on from, so the warning that belongs to a card is left off.
  const lead =
    delivery.cardId === null
      ? ['build exactly this — it is the whole of what was asked for, and there is no card:']
      : ['build against the current approved requirements saved for this delivery:']
  return [
    ...field('delivery', `${delivery.deliveryId} — you are working inside it`),
    ...field(
      'approved',
      approved
        ? [...lead, '', ...approved.split('\n')]
        : delivery.cardId === null
          ? 'nothing was captured when this delivery started — there is nothing to build'
          : 'nothing was captured when this delivery started — build the card as it reads',
    ),
  ]
}

function workspaceField(delivery: DeliveryRecord | undefined): string[] {
  return field('workspace', [
    `authorized project: ${REPO_ROOT}; board: ${boardCommand()}.`,
    ...(delivery ? [
      `Saved workspace: ${deliveryCwd(delivery)}.`,
      'Inspect existing files before continuing and preserve completed work.',
    ] : []),
  ])
}

function answeringField(delivery: DeliveryRecord, self: string): string[] {
  const approved = delivery.approved.trim()
  const say = (flag: string) => `  ${self} delivery answered ${delivery.deliveryId} ${flag}`
  return [
    ...field('delivery', [
      `${delivery.deliveryId} is building the approved requirements below.`,
      'Save the applied answers on the card and follow `$WILDCRANE_GUIDES_DIR/resolve.md` to record one conclusion:',
      `${say('--unchanged "<why>"')}`,
      `${say('--changed "<why>"')}`,
    ]),
    ...field(
      'approved',
      approved
        ? [`what ${delivery.deliveryId} is building:`, '', ...approved.split('\n')]
        : 'nothing was captured when this delivery started',
    ),
  ]
}

// The card's post-implementation notes as they read right now — NOT part of the approved
// copy, and the one place the user records an exception they have approved for this exact
// candidate. A build that never reads them reopens what has already been settled.
function notesLines(card: CardFacts): string[] {
  const lines: string[] = []
  let inside = false
  for (const line of card.text.split('\n')) {
    if (/^##(?!#)\s/.test(line)) {
      inside = /^##\s+Worth noting after implementation\s*$/i.test(line)
      continue
    }
    if (inside && line.trim()) lines.push(line)
  }
  return lines
}

function notesField(card: CardFacts): string[] {
  const lines = notesLines(card)
  return field(
    'notes',
    lines.length
      ? ['## Worth noting after implementation, as the card reads now:', ...lines.map((l) => `  ${l}`)]
      : 'the card has no ## Worth noting after implementation yet',
  )
}

// The open questions, numbered as the board numbers them — the numbers are what
// `update-questions` and `tag` take, so a flow that lists them differently is a flow that
// gets the wrong question answered.
function questionsField(meta: Meta): string[] {
  if (!meta.questions.length) return field('questions', 'none open')
  const lines = meta.questions.map(
    (q, i) =>
      `${i + 1}. ${q.text}` +
      `${q.options?.length ? ` (${q.options.length} options)` : ''}`,
  )
  return field('questions', [`${meta.questions.length} open:`, ...lines.map((s) => `  ${s}`)])
}

function deliveryClose(delivery: DeliveryRecord | undefined): string[] {
  if (!delivery) return []
  return [
    'Keep board files at the board path.',
    ...(delivery.studio?.needsArtifact ? ['Record each delivered file or folder in a new ticked `Output:` todo.'] : []),
  ]
}

// ---- the flows -------------------------------------------------------------

// One printed flow, before it is printed.
interface Flow {
  /** The line that says what this is and that nothing started. */
  lead: string
  /** What the board says about the job, filled in from this board. */
  facts: string[]
  /** The guides this action is done by, by name — printed in full, in this order. */
  guides: string[]
  /** The steps that close the job, in order — the bookkeeping no watcher will do. */
  close: string[]
  /** The action this job hands over to, and when. */
  next: string[]
}

/** Guides supplied upfront, general rules before the action's own flow. */
const GUIDES_FOR: Record<StartableAction, string[]> = {
  implement: ['implement'],
  sub: [],
  // One planning session (#1203): the page that plans, and the two it writes the card by.
  clarify: ['refine', 'writing', 'update-questions'],
  resolve: ['writing', 'resolve', 'update-questions'],
  approve: ['board', 'writing', 'update-questions'],
  edit: ['writing', 'revise', 'update-questions'],
  archive: ['archive'],
  // A prune gets the memory set's own definition and the rules for squeezing it, and NOT
  // the rest of `board`: it rewrites memory files and writes no card at all.
  'prune-memory': ['board', 'prune-memory'],
  // A review gets the memory set's own definition and "What earns a note" — the bar it
  // judges by — plus its own flow, and NOT the rest of `board`: it writes memory files and
  // no card at all.
  'review-memory': ['board', 'review-memory'],
  'review-dismissals': ['review-rejections'],
  'describe-project': ['describe-project'],
  reflect: ['reflect'],
}

// Each conversation carries its own Studio/Preview facts and transcript.
function conversationBlock(chat: ChatToReview): string[] {
  const card = `#${chat.card.id} ${chat.card.title}`.trim().replace(/"/g, "'")
  return [
    `<conversation card="${card}" kind="card">`,
    `studio: ${chat.studio || '(none)'}`,
    `previews: ${chat.previews.length ? chat.previews.join(', ') : '(none)'}`,
    `modules: ${chat.modules.length ? chat.modules.join(', ') : '(none)'}`,
    ...(chat.summary ? ['summary:', chat.summary] : []),
    ...(chat.settled ? ['settled on the card:', chat.settled] : []),
    ...(chat.transcript ? ['transcript:', chat.transcript] : []),
    '</conversation>',
  ]
}

// A retired action is only ever read back off an old record (#438, #1203) — nothing starts
// one, and there is no flow left to print for it.
const guidesFor = (req: AgentRequest): string[] =>
  isRetired(req.action) ? [] : GUIDES_FOR[req.action as StartableAction]

/** Build the flow for one action. A `board` command spelled out here is spelled with the
 *  program the caller was typed as, so what is printed can be pasted back. */
function buildFlow(req: AgentRequest, program: string): Flow {
  // Keep the board command usable from the saved delivery workspace.
  const delivery = deliveryFor(req)
  const self = boardCommand()
  const facts: string[] = []
  const close: string[] = []
  const next: string[] = []
  const phase = deliveryPhase()
  const implementOnly = phase === 'implement' || !phase && isCodingStudio(req.studio)
  const card = req.id !== undefined ? readCard(req.id, req.action === 'reflect' ? 'archive' : 'board') : null

  // The card path is also needed by callers printing from outside the delivery workspace.
  if (card) {
    facts.push(...field('card', card.file))
    if (!taskAction(req.action, req.id)) facts.push(...field('meta', metaLine(card.meta)))
  }

  switch (req.action) {
    case 'implement': {
      facts.push(...approvedField(delivery))
      facts.push(...workspaceField(delivery))
      const inputs = card && process.env[SAVED_PREVIEW_FILE_ENV]
      if (inputs) facts.push(...field('inputs', `Use the approved inputs and pinned files listed in \`${inputs}\`.`))
      // A build with no card (#428): the typed sentence is the whole requirement, so there
      // is no plan to work through, nothing on the board to tick and no memory line to
      // write — the flow says so rather than leaving the reader to look for a card.
      if (!card) {
        close.push(
          ...deliveryClose(delivery),
          'build exactly the sentence above and nothing more — no card was written, so nothing else records what this was for',
          'Write no card or checklist.',
        )
        break
      }
      // The decisions an earlier delivery on this card already settled (#637). They sit
      // outside the approved copy, so a delivery reopened over the top of one would drop them
      // on the floor without this. Most cards carry none, and say nothing here.
      const settled = notesLines(card).length > 0
      if (settled) facts.push(...notesField(card))
      facts.push(...stepsField(card))
      if (card.meta.questions.length) facts.push(...questionsField(card.meta))
      if (phase === 'land') {
        close.push(
          'Follow the current Studio Land instructions. Verify existing results before applying pending changes.',
          `Record the outcome and verification, then run ${self} task archive ${req.id}.`,
        )
        break
      }
      close.push(
        ...deliveryClose(delivery),
        ...(settled
          ? ['honour the notes above as requirements — they are decisions already settled on this card, and nothing here reopens them']
          : []),
        'tick each box in ## Todo as you finish it — they are the record of what was built',
        implementOnly
          ? 'Save and verify the implementation in the delivery workspace.'
          : `Record the outcome and verification, then run ${self} task archive ${req.id}.`,
      )
      if (card.meta.questions.length) {
        next.push(
          `${self} task resolve ${req.id} --print — first: the card has open questions, and building on a guess is what they are there to stop`,
        )
      }
      break
    }
    case 'clarify': {
      facts.push(...stepsField(card!), ...questionsField(card!.meta))
      close.push(
        `${self} task validate ${req.id} — fix every error before finishing refinement`,
      )
      break
    }
    case 'resolve': {
      facts.push(...questionsField(card!.meta))
      // The build these answers land on top of, where there is one (#637).
      const building = activeDelivery(req.id!)
      if (building) {
        facts.push(...answeringField(building, self))
        facts.push(...workspaceField(building))
        facts.push(...notesField(card!))
        close.push(
          'record the effect with one of the delivery answer commands above before closing the questions',
          'Once all questions are closed, continue with implementation in the same delivery.',
        )
      } else {
        close.push('once no question is left, refine the card following `$WILDCRANE_GUIDES_DIR/refine.md`; if any question remains open, leave it waiting')
      }
      close.push(`${self} task validate ${req.id} — fix every error before finishing resolution`)
      close.push(`if the user chose to discard the task, follow \`$WILDCRANE_GUIDES_DIR/resolve.md\` and use ${self} task remove ${req.id} "<why>" --discard`)
      break
    }
    case 'approve': {
      const review = taskReviewContext()
      facts.push(...field('review', review ? taskReviewBoundary(review.review, review.assigned).split('\n')
        : `Selected Previews: ${card?.meta.previews?.join(', ') || 'none'}`))
      close.push(`${self} task validate ${req.id} — fix every error before returning the card for review`)
      break
    }
    case 'edit': {
      close.push(`${self} task validate ${req.id} — fix every error before finishing revision`)
      close.push(
        `${self} task update --help — see the available card fields and edit the body separately`,
      )
      break
    }
    case 'archive': {
      facts.push(...stepsCount(card!))
      close.push(
        `${self} task archive ${req.id} — follow the archive result`,
      )
      break
    }
    // Squeezing the memory back down (#514). The facts are the files, because the files
    // ARE the job: there is no card to read and nothing on the board to tick afterwards.
    case 'prune-memory': {
      // The whole internal memory tree, without a file index.
      facts.push(...field('memory', [`${rel(MEMORY)}/ — all internal project and workspace memory`]))
      break
    }
    // Reading back over a Runner's archived tasks (#748, #2065, #165). The facts are the cards'
    // settled sections and chats, each in a block of its own, so the run opens no file for them.
    case 'review-memory': {
      const chats = taskChatsToReview(req.tasks ?? [])
      facts.push(
        ...field(
          'cards',
          chats.length === 0
            ? '(none) — no archived card has anything waiting, so there is nothing to review'
            : `${chats.length} to review, each in its own <conversation> block below`,
        ),
      )
      facts.push(
        ...field('memory', [
          `${rel(agentMemoryDir(PLANNER))}/<module>/ — decisions.md, rejected.md, redesign.md: where a planning note goes, the planner's own files for one spanning modules`,
          `${rel(MEMORY)}/ — Studio memory policies determine Preview targets and scopes`,
        ]),
      )
      for (const chat of chats) facts.push('', ...conversationBlock(chat))
      break
    }
    // The rejection review (#929, #1497): the lists are the job, decided before any run starts.
    case 'review-dismissals': {
      const rejections = rejectionsToReview()
      facts.push(
        ...field(
          'rejections',
          rejections.length === 0
            ? '(none)'
            : rejections.flatMap((r) => [`  #${r.id} — ${r.title || '(untitled)'}`, `    file: ${r.file}`, `    reason: ${r.reason}`]),
        ),
      )
      break
    }
    case 'describe-project': {
      facts.push(...describeProjectPaths())
      break
    }
    // Reflecting on a card that has just completed (#534). The cards, and the scheduled agents
    // it leaves work to, are in the ask; the guide names the memory it reads (#1498).
    case 'reflect': {
      for (const id of reflectedCards(req)) readCard(id, 'archive')
      close.push(
        `${self} task create --source "#<id>" --slug <short-english-slug> "<title and request>" — one call per proposal, each naming the archived file of the card it traces to`,
        'Create tasks for new proposals and revise existing cards only as described in the guide.',
      )
      break
    }
  }

  const action = taskAction(req.action, req.id)
  return { lead: leadLine(req, program), facts, guides: action ? [taskGuide(action, phase)]
    : req.action === 'implement' && phase === 'land' ? ['archive'] : guidesFor(req), close, next }
}

// One word a POSIX shell hands back unchanged, on one line: `'…'`, or `$'…'` when it holds a
// line break or another control character.

// What the flow opens with: the action, what it is on, and — plainly — that nothing started.
function leadLine(req: AgentRequest, program: string): string {
  const what =
    req.id !== undefined
      ? `#${req.id}`
      : req.deliveryId
        ? `delivery ${req.deliveryId}`
          : ''
  return `${req.action}${what ? ` ${what}` : ''} — printed, not started. Do it here, in this session (${program}).`
}

// ---- printing it -----------------------------------------------------------

/** Print the flow for one action without starting a run. */
export function printFlow(rawReq: AgentRequest, program = 'akb'): MoveResult {
  const req = withStudio(rawReq)
  const flow = buildFlow(req, program)
  const action = taskAction(req.action, req.id)
  // The ask WITHOUT this board's own rule for the action (#306). A printed flow gets the
  // same rule a started run does, but at the very end — see below.
  const prompt = action ? [
    taskActionAsk(req, action),
    `If this session has no task context, load it with \`${boardCommand()} task context ${req.id} --action ${action}\`.`,
  ].join('\n') : buildAsk(req)
  const rule = action ? '' : ruleFor(req, frozenRules(req))
  const sections: Section[] = action ? [] : [{ head: 'the ask — the same words a run would have been given:', lines: [prompt] }]
  if (flow.facts.length) sections.push({ head: 'this board:', lines: flow.facts })
  if (flow.close.length) sections.push({
    head: 'closing it — no run is watching this one finish, so the bookkeeping is yours:',
    lines: numbered(flow.close),
  })
  // Named, not left to a guess: a job that hands over part-way is where an agent working
  // without a run to follow it most often stops.
  if (flow.next.length) sections.push({ head: 'handing over — the action to reach for, and when:', lines: flow.next })

  const project = runnerProject(KANBAN)
  const task = project && workspaceTask()
  const studioId = studioForRun(req)
  const currentTask = task && (req.id === undefined || req.id === executionOf()?.card)
  const pin = currentTask ? activeStudioPin(task) : null
  const studio = pin && (!studioId || studioName(pin.studio) === studioName(studioId))
    ? readVersion(pin.studio, pin.version) ?? undefined
    : (task && req.id !== undefined) || deliveryFor(req)?.studio ? undefined
      : listedStudioVersion(studioId ?? (req.action === 'implement' ? 'coding' : undefined))
  say(action ? prompt : flow.lead)
  say('')
  say(cachePathsText(cachePaths({ board: KANBAN, project, studio }), KANBAN, BOARD_STATE))
  for (const section of sections) {
    say('')
    say(section.head)
    say('')
    for (const line of section.lines) say(indent(line))
  }
  const guides = (action ? [] : flow.guides)
    .map((name) => findGuide(name))
    .filter((g): g is NonNullable<typeof g> => g !== null)
  if (guides.length) {
    say('')
    say(`the flows this is done by — cached under \`$WILDCRANE_GUIDES_DIR\`:`)
    for (const guide of guides) {
      say('')
      say(`——— ${guide.name}.md ———`)
      say('')
      say(guide.text.trimEnd())
    }
  }
  for (const block of (action ? [] : [studioRulesBlock(req), settingsBlock(req)].filter(Boolean))) {
    say('')
    say(block)
  }
  const owner = ruleOwner(req)
  if (rule && owner) {
    say('')
    say(`this board's ${ruleOwnerSays(owner)} — the user's words, and yours to follow here too:`)
    say('')
    say(rule)
  }
  return {
    mode: 'print',
    action: req.action,
    cardId: req.id ?? null,
    ...(req.deliveryId ? { deliveryId: req.deliveryId } : {}),
    prompt,
    guides: flow.guides,
    close: flow.close,
    next: flow.next,
    ...(rule ? { rule } : {}),
  }
}
