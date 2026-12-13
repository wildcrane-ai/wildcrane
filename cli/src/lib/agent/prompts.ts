import { deliveryPhase, taskReviewContext } from './env'
import { runnerProject } from '../cloud/tasks'
import { reviewPreviewIds } from '../shared/review-plan'
import fs from 'node:fs'
import path from 'node:path'
import { cardFile, locateArchived } from '../cards'
import { memoryDirectories } from '../memory'
import { ARCHIVE, boardText, GOAL_SUGGESTIONS_MD, KANBAN, rel, MEMORY, PROJECT_MD, REPO_ROOT } from '../paths'
import { roleSettingsBlock } from '../agents'
import { boardCommand, commandNote, promptCommand } from './command'
import { taskAction } from './context'
import { deliveryFor, endedDelivery, findDelivery, withStudio } from './deliveries'
import { field } from './facts'
import { recordedOutputs } from './outputs'
import { readArchive } from '../view/archive'
import { agentForRun, studioForRun } from './runner'
import { studioFiles, studioSections } from './studio-shared'
import { CARD_TEMPLATE_FILE } from '../shared/studio-files'
import { cardMeta, cardStudioId, studioFor } from './studios'
import { followUpAdmission } from './cloud-studios'
import { isCodingStudio } from '../shared/board-files'
import { studioLand, studioTaskRules, studioWork } from './studio-def'
import { studioConfigContext } from './studio-config'
import { roleNamed } from './roles'
import { ruleBlock, ruleOwner } from './rules'
import { readRuns } from './store'
import type { AgentAction, AgentRequest } from './types'
import { isRetired, notCompletedWhy } from './types'

// What a resumed run says. The coding agent's own session is already there — the card, the
// work done, the error it died on — so this is the "continue" you would type in the
// terminal, not the whole action prompt again.
export const RESUME_PROMPT = 'Continue work.'

// What a build resumed in its own session says, then why the delivery is still open.
const DELIVERY_RESUME = `Continue the saved implementation. %r`

const firstLine = (text?: string) => (text ?? '').split('\n').map((l) => l.trim()).find(Boolean)

/** Why the delivery is still open, as the task page says it: its stop, an ended build that
 *  never recorded completion, or the last build's error. */
function stopReason(deliveryId: string): string | undefined {
  const delivery = findDelivery(deliveryId)
  if (!delivery) return undefined
  const why = firstLine(delivery.review?.stopped?.why)
  if (why) return why
  const ids = new Set(delivery.sessions)
  const last = readRuns().filter((r) => ids.has(r.sessionId) && r.action === 'implement' && r.status !== 'running').at(-1)
  if (!last) return undefined
  if (last.status === 'done' && delivery.status === 'active' && !isCodingStudio(delivery.studio?.id) && !deliveryPhase()) {
    return notCompletedWhy(delivery.cardId, boardCommand())
  }
  if (last.status === 'error' || last.status === 'interrupted') return firstLine(last.error)
  return undefined
}

/** Resume the same action; a build gets only its stop reason, since its session has the rest. */
export function resumePrompt(deliveryId: string | undefined, action: AgentAction, cardId?: number, phase = deliveryPhase()): string {
  if (compactTaskPrompt({ action, id: cardId })) {
    if (deliveryId && action === 'implement') {
      return [`Continue task #${cardId}.`,
        phase !== 'land' && stopReason(deliveryId)].filter(Boolean).join('\n\n')
    }
    return `Continue task #${cardId}.`
  }
  if (!deliveryId || action !== 'implement') return RESUME_PROMPT
  return DELIVERY_RESUME.replace('%r', stopReason(deliveryId) ?? '').trim()
}

/** Where a delivery's approved requirements are, for a build that starts a new session. */
function deliveryRequirements(deliveryId: string): string {
  const delivery = findDelivery(deliveryId)
  const approved = delivery?.approved.trim()
  if (!approved) return ''
  // A plan's approved copy is a whole document (#481), set out in full.
  if (delivery?.plan) {
    return `Build exactly the approved plan below following \`$WILDCRANE_GUIDES_DIR/implement.md\`; create no card. It came from \`${delivery.plan}\`, and this is the copy to build:\n\n${approved}`
  }
  return `Follow \`$WILDCRANE_GUIDES_DIR/implement.md\`: create no card and build exactly this approved requirement and nothing more — "${approved}".`
}

/** Task runs rebuild their context in the watcher. Cardless builds recover their saved requirements here. */
export function restartPrompt(req: Pick<AgentRequest, 'id' | 'action'>, deliveryId?: string, cwd?: string): string | undefined {
  if (compactTaskPrompt(req)) return resumePrompt(deliveryId, req.action, req.id)
  if (!deliveryId || req.action !== 'implement') return undefined
  return [
    RESUME_PROMPT,
    `Continue the saved implementation. ${deliveryRequirements(deliveryId)}`.trim(),
    commandNote(promptCommand(KANBAN, cwd)),
  ].join('\n\n')
}

/** The ask and the board command to use, without the flow's rules.
 *  Printed flows append those rules separately (`flow.ts`). */
export function buildAsk(rawReq: AgentRequest, cwd?: string): string {
  const req = withStudio(rawReq)
  const command = promptCommand(KANBAN, cwd)
  // `docs/kanban` in these words is this board's real folder (#407) — the same swap the
  // flows get, so the ask and the flow it names never disagree about where the board is.
  const ask = realPaths(boardText(actionPrompt(req, command)), req)
  return [ask, commandNote(command)].filter(Boolean).join(' ')
}

// A sub-run's folder may hold no board (#1352), so it is given the real places. Filled in
// after `boardText`, whose `docs/kanban` swap would rewrite an absolute path.
const BOARD_FOLDER = '<board folder>'
const CARD_FILE = '<card file>'
const PROJECT_FOLDER = '<project folder>'

function realPaths(text: string, req: AgentRequest): string {
  if (req.action !== 'sub') return text
  return text
    .split(BOARD_FOLDER)
    .join(KANBAN)
    .split(CARD_FILE)
    .join(req.id === undefined ? '' : cardFile(req.id) ?? '')
    .split(PROJECT_FOLDER)
    .join(REPO_ROOT)
}

export function studioRulesBlock(req: AgentRequest, includeConfig = true): string {
  const frozen = deliveryFor(req)?.studio
  const flow = studioFor(studioForRun(req))
  if (!flow && !frozen) return ''
  const id = frozen?.id ?? flow!.id
  const rules = frozen?.rules ?? flow?.rules ?? ''
  const phase = req.action === 'implement' ? deliveryPhase() ?? (isCodingStudio(id) ? 'implement' : undefined) : undefined
  const config = includeConfig && studioConfigContext(id, runnerProject(KANBAN), phase === 'land' ? 'land' : req.action, file => {
    try { return fs.readFileSync(path.join(KANBAN, file), 'utf8') } catch { return undefined }
  })
  const shared = studioSections(id)
  if (phase === 'implement' || phase === 'land') {
    const section = phase === 'land' ? studioLand(rules) : studioWork(rules)
    return [
      section && `<studio>
${section}

Read linked Studio files under $WILDCRANE_STUDIO_DIR.
</studio>`,
      config,
      ...shared,
    ].filter(Boolean).join('\n\n')
  }

  const meta = req.id !== undefined ? cardMeta(req.id) : null
  const review = taskReviewContext()?.review
  const selected = review ? reviewPreviewIds(review.plan) : meta?.previews
  const legacyPreviews = (frozen?.previews ?? []).filter(
    (preview): preview is typeof preview & { instructions: string } => Boolean(preview.instructions?.trim()),
  )
  const template = studioFiles(id)?.[CARD_TEMPLATE_FILE]?.trim()
  return [
    '<studio>', studioTaskRules(rules),
    'Previews describe outputs only. Follow the task’s review plan for approvals. Apply the Studio’s guidance for selected Previews and follow `$WILDCRANE_GUIDES_DIR/writing.md` for task outputs.',
    ...(selected?.length ? [`Selected Preview IDs: ${JSON.stringify(selected)}`] : []),
    ...legacyPreviews.map(p => `### ${p.id}\n${p.instructions}`),
    '</studio>',
    ...(template ? [`<card-template>\n${template}\n</card-template>`] : []),
    config,
    ...shared,
    ...memoryDirectories().map(dir => `Memory directory: ${dir}`),
  ].filter(Boolean).join('\n\n')
}

/** The words one run is given, this board's own rule for the flow last (#306). It goes
 *  after everything else the board writes, so nothing of the board's follows the user's. */
function buildPrompt(rawReq: AgentRequest, cwd: string): string {
  const req = withStudio(rawReq)
  const paths = req.action === 'describe-project' ? describeProjectPaths().join('\n') : ''
  return [buildAsk(req, cwd), paths, settingsBlock(req), ruleBlock(req, frozenRules(req))]
    .filter(Boolean)
    .join('\n\n')
}

export const describeProjectPaths = () => [
  `Project description: \`${rel(PROJECT_MD)}\``,
  `Goal suggestions: \`${rel(GOAL_SUGGESTIONS_MD)}\``,
]

/** What the run's role is set to (#1469), before the user's rule. */
export function settingsBlock(req: AgentRequest): string {
  const owner = ruleOwner(req)
  const role = owner?.role ? roleNamed(owner.name) : undefined
  return role ? roleSettingsBlock(role) : ''
}

/** The rules the delivery in flight on this card froze when it started, or nothing when
 *  this run is not part of one. A delivery's runs work to the rules it started with, the
 *  way they build the card it started with. */
export function frozenRules(req: AgentRequest): Record<string, string> | undefined {
  return deliveryFor(req)?.rules
}

// Where a completed card is now (#534). Named outright: the ordinary card read no longer
// finds it.
function archivedCardFile(id: number): string {
  const found = locateArchived(id)
  if (!found) return `${rel(ARCHIVE)}/`
  return rel(found.kind === 'group' ? path.join(found.target, 'root.md') : found.target)
}

/** The cards one reflection covers (#1467). A run from before batching names one card. */
export const reflectedCards = (req: AgentRequest): number[] => req.cards ?? (req.id !== undefined ? [req.id] : [])

function shippedLines(cardId: number): string[] {
  const delivery = endedDelivery(`${cardId}`)
  const files = delivery ? recordedOutputs(delivery) : []
  if (files.length) return ['Delivered outputs:', ...files.map((file) => `  ${file}`)]
  return ['Check the archived task against the current project.']
}

// One `<card>` block per card a reflection reads.
function reflectBlocks(ids: number[]): string[] {
  return ids.flatMap((id) => [
    `<card id="${id}">`,
    ...field('file', archivedCardFile(id)),
    ...field('shipped', shippedLines(id)),
    'Follow-up admission rules:',
    followUpAdmission(cardStudioId(id)) || '(none)',
    '</card>',
  ])
}

export function compactTaskPrompt(req: Pick<AgentRequest, 'id' | 'action'>): boolean {
  return !!taskAction(req.action, req.id)
}

export function buildRun(req: AgentRequest, cwd: string): string {
  return compactTaskPrompt(req) ? '' : buildPrompt(req, cwd)
}

function actionPrompt(req: AgentRequest, command: string): string {
  // Retired (#438, #1203): nothing starts these any more, so there is no ask left to write.
  if (isRetired(req.action)) return ''
  switch (req.action) {
    // A cardless build takes its requirement from the sentence or approved plan.
    case 'implement':
      return [
        req.plan ? `Build the approved plan at \`${req.plan}\`.` : `Build this: "${req.description?.trim() ?? ''}".`,
        `Follow \`$WILDCRANE_GUIDES_DIR/implement.md\` — build exactly the approved requirement; create no card.`,
      ].join(' ')
    // Squeeze the memory back down to what helps planning (#514). It names nothing: the
    // memory set IS the whole job, so the run reads the folders off the board itself. It
    // raises nothing for a human either — a prune has no card to leave a question on, so
    // anything it cannot settle stays in the memory file it is rewriting.
    case 'prune-memory':
      return [
        `Prune this board's memory following \`$WILDCRANE_GUIDES_DIR/prune-memory.md\`.`,
        `Cover project records and all memory folders under \`${rel(MEMORY)}/\`.`,
        `Change nothing but those files: no card, no question for anyone.`,
      ].join(' ')
    // Reading back over the conversations (#748). It names nothing either: which ones have
    // said something new is the flow's answer, and the flow prints them with the memory
    // folder each one's notes belong in. Like a prune it raises nothing for a human — there
    // is no card to leave a question on.
    case 'review-memory':
      return [
        `Review what this board's conversations settled and write it into memory, following \`$WILDCRANE_GUIDES_DIR/review-memory.md\`.`,
        req.tasks?.length ? `The conversations are the ones \`${command} memory review --task ${req.tasks.join(' ')} --print\` prints.` : '',
      ].filter(Boolean).join(' ')
    // The flow supplies the task removals.
    case 'review-dismissals':
      return `Learn what the user does not want from the reasons they give when removing tasks, following \`$WILDCRANE_GUIDES_DIR/review-rejections.md\`.`
    case 'describe-project':
      return `Describe this project following \`$WILDCRANE_GUIDES_DIR/describe-project.md\`.`
    // Reflect reads archived cards and their delivery evidence.
    case 'reflect': {
      const ids = reflectedCards(req)
      const archived = new Map(readArchive().cards.map((card) => [card.id, card.title]))
      const titles = ids.map((id) => (archived.get(id) ? `#${id} ("${archived.get(id)}")` : `#${id}`))
      return [
        [
          `These tasks have just been completed: ${titles.join(', ')}. Follow \`$WILDCRANE_GUIDES_DIR/reflect.md\`.`,
          `They have left the board — read each in its own <card> block below, with the discussion it came from when the block lists one.`,
          `Don't ask me questions with human-in-the-loop.`,
        ].join(' '),
        ...reflectBlocks(ids),
      ].join('\n')
    }
    case 'sub':
      return `You are a sub-run: run \`${req.parentId ?? ""}\` started you and works beside you in this same folder. Do only this task and report its result:\n\n${req.description ?? ""}`
    default: return ''
  }
}

export function discardedCardsPrompt(cards: { id: number; path: string }[] = []): string {
  if (!cards.length) return ''
  return 'The user discarded the cards listed below. Their absence is intentional. Do not restore or recreate them, including under new IDs or filenames. Continue the remaining work from the current board, preserving the other cards.\n\n' + cards.map((c) => `- #${c.id}: ${c.path}`).join('\n')
}
