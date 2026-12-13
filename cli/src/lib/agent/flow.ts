import { isCodingStudio, studioName } from '../shared/board-files'
import { runnerProject, workspaceTask } from '../cloud/tasks'
import { executionOf } from '../cloud/execution'
import { activeStudioPin, readVersion } from './cloud-studios'
import { listedStudioVersion } from './studio-shared'
import { studioForRun } from './runner'
import { cachePaths, cachePathsText } from './cache-context'

import fs from 'node:fs'
import path from 'node:path'

import { locateArchived } from '../cards'
import { parseFrontmatter } from '../frontmatter'
import { say } from '../io'
import { findGuide } from '../guide'
import { PLANNING_PATH } from '../planning-memory'
import { die, rel, ARCHIVE, BOARD_STATE, KANBAN, MEMORY, REPO_ROOT } from '../paths'
import type { MoveResult } from '../types'
import { deliveryCwd } from './commit-mode'
import { deliveryPhase } from './env'
import { boardCommand, promptCommand } from './command'
import { buildTaskContext, contextMarkdown, localTaskRecord, readTaskSnapshot, taskAction, taskGuide } from './context'
import { deliveryFor, withStudio } from './deliveries'
import { field, numbered } from './facts'
import { taskChatsToReview, type ChatToReview } from './memory-review'
import { rejectionsToReview } from './dismissal-review'
import { buildAsk, describeProjectPaths, frozenRules, reflectedCards, settingsBlock, studioRulesBlock } from './prompts'
import { ruleFor, ruleOwner, ruleOwnerSays } from './rules'
import type { AgentAction, AgentRequest, DeliveryRecord } from './types'

// The run id an agent works under. It lives in agent/env.ts, which imports nothing, so
// the delivery lock can ask the same question without pulling this module in behind it.
export { insideRun, runEnv } from './env'

function readArchivedCard(id: number): void {
  const found = locateArchived(id)
  if (!found) die(`no card #${id} in ${rel(ARCHIVE)}. A reflection reads the card the archive holds.`, { kind: 'card-not-found', id })
  const file = found.kind === 'group' ? path.join(found.target, 'root.md') : found.target
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    die(`#${id} is on the board but ${rel(file)} can't be read.`, { kind: 'card-unreadable', id })
  }
  if (!parseFrontmatter(text).meta) {
    die(`${rel(file)} has no frontmatter — restore this card from its last valid version before retrying.`, { kind: 'card-unreadable', id })
  }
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

function approvedField(delivery: DeliveryRecord | undefined): string[] {
  if (!delivery) return []
  const approved = delivery.approved.trim()
  return [
    ...field('approved', approved
      ? ['build exactly this — it is the whole of what was asked for, and there is no card:', '', ...approved.split('\n')]
      : 'no approved requirements were saved for this build'),
  ]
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
}

/** Guides supplied upfront, general rules before the action's own flow. */
const GUIDES_FOR: Partial<Record<AgentAction, string[]>> = {
  implement: ['implement'],
  sub: [],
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
    ...(chat.summary ? ['summary:', chat.summary] : []),
    ...(chat.settled ? ['settled on the card:', chat.settled] : []),
    ...(chat.transcript ? ['transcript:', chat.transcript] : []),
    '</conversation>',
  ]
}

/** Build the flow for one action. A `board` command spelled out here is spelled with the
 *  program the caller was typed as, so what is printed can be pasted back. */
function buildFlow(req: AgentRequest, program: string): Flow {
  // Keep the board command usable from the saved delivery workspace.
  const delivery = deliveryFor(req)
  const self = boardCommand()
  const facts: string[] = []
  const close: string[] = []
  const phase = deliveryPhase()
  switch (req.action) {
    case 'implement': {
      facts.push(...approvedField(delivery), ...field('workspace', [
        `authorized project: ${REPO_ROOT}; board: ${self}.`,
        ...(delivery ? [
          `Saved workspace: ${deliveryCwd(delivery)}.`,
          'Inspect existing files before continuing and preserve completed work.',
        ] : []),
      ]))
      close.push(
        ...deliveryClose(delivery),
        'build exactly the sentence above and nothing more — no card was written, so nothing else records what this was for',
        'Write no card or checklist.',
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
          `${rel(path.join(KANBAN, PLANNING_PATH))} — write planning decisions and redesign lessons here`,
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
      for (const id of reflectedCards(req)) readArchivedCard(id)
      close.push(
        `${self} task create --source "#<id>" --slug <short-english-slug> "<title and request>" — one call per proposal, each naming the archived file of the card it traces to`,
        'Create tasks for new proposals and revise existing cards only as described in the guide.',
      )
      break
    }
  }

  return { lead: leadLine(req, program), facts,
    guides: req.action === 'implement' && phase === 'land' ? ['archive'] : GUIDES_FOR[req.action] ?? [], close }
}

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

function printTaskFlow(req: AgentRequest, action: NonNullable<ReturnType<typeof taskAction>>): MoveResult {
  const id = req.id!
  const task = workspaceTask()
  const current = !task || (executionOf()?.card ?? localTaskRecord(KANBAN, task)?.number) === id
  const snapshot = readTaskSnapshot({
    action, board: KANBAN, number: id, task: current ? task : undefined, current,
    deliveryId: req.deliveryId, notes: req.notes, transcript: req.carry?.transcript,
  })
  const card = parseFrontmatter(snapshot.body)
  if (!snapshot.card || !card.meta) {
    die(`Cannot read card #${id}. Restore the card before retrying.`, { kind: 'card-unreadable', id })
  }
  const { delivery } = snapshot
  const self = promptCommand()
  const guide = taskGuide(snapshot.action)
  const close: string[] = []
  const next: string[] = []
  if (snapshot.action === 'land') {
    close.push(`Record the outcome and verification, then run ${self} task archive ${id}.`)
  } else if (action === 'implement') {
    close.push(...deliveryClose(delivery))
    if (deliveryPhase() === 'implement' || isCodingStudio(snapshot.studio?.id ?? snapshot.frozenStudio?.id ?? card.meta.studio)) {
      close.push('Save and verify the implementation in the task workspace.')
    } else {
      close.push(`Record the outcome and verification, then run ${self} task archive ${id}.`)
    }
    if (card.meta.questions.length) next.push(`${self} task resolve ${id} --print — apply the answers before building`)
  } else {
    close.push(`${self} task validate ${id} — fix every error`)
    if (action === 'revise') close.push(`${self} task update --help — see the available card fields and edit the body separately`)
  }

  const { blocks } = buildTaskContext(snapshot, snapshot.action === 'implement' || snapshot.action === 'land', self)
  const prompt = contextMarkdown(blocks)
  say(prompt)
  printClosing(close, next)
  return { mode: 'print', action: req.action, cardId: id,
    prompt, guides: [guide], close, next }
}

function printClosing(close: string[], next: string[] = []) {
  if (close.length) {
    say('')
    say('closing it — no run is watching this one finish, so the bookkeeping is yours:')
    say('')
    for (const line of numbered(close)) say(indent(line))
  }
  if (next.length) {
    say('')
    say('handing over — the action to reach for, and when:')
    say('')
    for (const line of next) say(indent(line))
  }
}

/** Print the flow for one action without starting a run. */
export function printFlow(rawReq: AgentRequest, program = 'akb'): MoveResult {
  const action = taskAction(rawReq.action, rawReq.id)
  if (action) return printTaskFlow(rawReq, action)

  const req = withStudio(rawReq)
  const flow = buildFlow(req, program)
  const prompt = buildAsk(req)
  const rule = ruleFor(req, frozenRules(req))
  const sections: Section[] = [{ head: 'the ask — the same words a run would have been given:', lines: [prompt] }]
  if (flow.facts.length) sections.push({ head: 'this board:', lines: flow.facts })

  const project = runnerProject(KANBAN)
  const task = project && workspaceTask()
  const studioId = studioForRun(req)
  const pin = task ? activeStudioPin(task) : null
  const studio = pin && (!studioId || studioName(pin.studio) === studioName(studioId))
    ? readVersion(pin.studio, pin.version) ?? undefined
    : deliveryFor(req)?.studio ? undefined
      : listedStudioVersion(studioId ?? (req.action === 'implement' ? 'coding' : undefined))
  say(flow.lead)
  say('')
  say(cachePathsText(cachePaths({ board: KANBAN, project, studio }), KANBAN, BOARD_STATE))
  for (const section of sections) {
    say('')
    say(section.head)
    say('')
    for (const line of section.lines) say(indent(line))
  }
  printClosing(flow.close)
  const guides = flow.guides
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
  for (const block of [studioRulesBlock(req), settingsBlock(req)].filter(Boolean)) {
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
    next: [],
    ...(rule ? { rule } : {}),
  }
}
