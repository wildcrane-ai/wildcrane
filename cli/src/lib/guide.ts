import { createHash } from 'node:crypto'
import path from 'node:path'

import addTask from '../guide/add-task.md'
import archive from '../guide/archive.md'
import board from '../guide/board.md'
import cardChat from '../guide/card-chat.md'
import taskUiEn from '../guide/task-ui-en.md'
import taskUiZh from '../guide/task-ui-zh.md'
import updateStudio from '../guide/update-studio.md'
import describeProject from '../guide/describe-project.md'
import discussGoal from '../guide/discuss-goal.md'
import followUp from '../guide/follow-up.md'
import implement from '../guide/implement.md'
import settleBackground from '../guide/settle-background.md'
import moduleMap from '../guide/module-map.md'
import pruneMemory from '../guide/prune-memory.md'
import reviewMemory from '../guide/review-memory.md'
import reviewRejections from '../guide/review-rejections.md'
import refine from '../guide/refine.md'
import reflect from '../guide/reflect.md'
import followUpDecision from '../guide/follow-up-decision.md'
import resolve from '../guide/resolve.md'
import resolveConflict from '../guide/resolve-conflict.md'
import revise from '../guide/revise.md'
import updateQuestions from '../guide/update-questions.md'
import troubleshoot from '../guide/troubleshoot.md'
import writeAgent from '../guide/write-agent.md'
import writePrompt from '../guide/write-prompt.md'
import writing from '../guide/writing.md'

import { boardText } from './paths'
import { GUIDE_TOPICS } from './shared/guide-topics'
import { bundledCacheDirectory, materializeReadOnlyCache } from './machine/read-only-cache'
import { SKILL_VERSION } from '../version'

/** One flow: the name it is asked for by, the one line the list shows, and the text. */
export interface Guide {
  name: string
  /** What it is for, in one line — this is what the list is read for. */
  when: string
  text: string
}

const sources = {
  'board': { when: 'how this board works — layout, memory, the rules every flow stands on', text: board },
  'writing': { when: "write a card body — its format, and the rules every card is held to", text: writing },
  'add-task': { when: 'turn one idea into a card', text: addTask },
  'follow-up': { when: 'place additional work and prepare context for a follow-up card', text: followUp },
  'discuss-goal': { when: 'help decide what is worth building, and shape it into goals to start as tasks', text: discussGoal },
  'troubleshoot': { when: 'Find the cause of a software failure and how to fix it.', text: troubleshoot },
  'card-chat': { when: "answer a card's conversation, and act on what each turn settles", text: cardChat },
  'task-ui-en': { when: 'look up task-page buttons in English', text: taskUiEn },
  'task-ui-zh': { when: 'look up task-page buttons in Chinese', text: taskUiZh },
  'update-studio': { when: "change one of this workspace's studios so new tasks run the new version", text: updateStudio },
  'implement': { when: 'build a settled card and stop cleanly on an execution blocker', text: implement },
  'settle-background': { when: 'finish this task’s remaining background work', text: settleBackground },
  'archive': { when: 'finish a task — write its shipped line, then take it off the board', text: archive },
  'update-questions': { when: 'decide what to ask the user, and write the question', text: updateQuestions },
  'refine': { when: 'plan one card until it can be built', text: refine },
  'revise': { when: 'make the one change to a card the user asked for', text: revise },
  'resolve-conflict': { when: 'read and explicitly resolve saved board content conflicts', text: resolveConflict },
  'resolve': { when: "apply the user's answers to a card's open questions", text: resolve },
  'prune-memory': { when: 'compress the memory set back to what helps planning', text: pruneMemory },
  'review-memory': { when: 'read what the conversations settled, and write it into memory', text: reviewMemory },
  'describe-project': { when: 'rewrite the project description and goal suggestions', text: describeProject },
  'review-rejections': { when: 'learn what the user does not want from their reasons for removing tasks', text: reviewRejections },
  'follow-up-decision': { when: 'decide whether a suggestion should proceed', text: followUpDecision },
  'reflect': { when: 'propose the work just-completed cards leave behind', text: reflect },
  'write-agent': { when: 'create or change an agent, including one built from a skill — its AGENT.md, files, memory, and how to check it', text: writeAgent },
  'write-prompt': { when: "write or change any prompt's text — an agent, a skill, a guide, or a prompt in code", text: writePrompt },
  'module-map': { when: 'write or rebuild docs/kanban/modules.md', text: moduleMap },
} satisfies Record<typeof GUIDE_TOPICS[number], Omit<Guide, 'name'>>

export const GUIDES: Guide[] = GUIDE_TOPICS.map(name => ({ name, ...sources[name] }))

/** The names this board answers to. */
export const guideNames = (): string[] => GUIDES.map((g) => g.name)

const guideSources = GUIDES.map(({ name, text }) => [`${name}.md`, text] as const)
const guideHash = createHash('sha256').update(JSON.stringify(guideSources)).digest('hex').slice(0, 12)
const guidesDirectory = () => bundledCacheDirectory(`guides@${SKILL_VERSION}-${guideHash}`)
export const guidePath = (name: typeof GUIDE_TOPICS[number]) => path.join(guidesDirectory(), `${name}.md`)

export function materializeGuides(): string {
  const files = new Map(guideSources.map(([file, text]) => [file, Buffer.from(text)]))
  return materializeReadOnlyCache(guidesDirectory(), files)
}

/** One flow as this board reads it, spelling this board's own path. */
export function findGuide(name: string): Guide | null {
  const guide = GUIDES.find((g) => g.name === name)
  return guide ? { ...guide, text: boardText(guide.text) } : null
}

/** The list of flows, one line each — what `akb guide` with no topic prints. */
export function guideList(program: string): string {
  const guides = GUIDES
  // Wide enough for the longest name plus a gap, worked out rather than typed so adding a
  // longer one can't quietly run the two columns together.
  const col = Math.max(...guides.map((g) => g.name.length)) + 4
  const line = (g: Guide) => `  ${g.name.padEnd(col - 2)}${g.when}`
  const out = [
    `${program} guide <topic> — the board's flows, shipped with this command.`,
    '',
    'A flow is what to do for one kind of board work, in full. You rarely need to ask for',
    `one by name: \`${program} <action> --print\` prints the flow for that action already,`,
    'filled in for the board it was asked about.',
    '',
    'Flows',
    ...guides.map(line),
  ]
  return boardText(out.join('\n'))
}
