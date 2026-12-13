import fs from 'node:fs'
import path from 'node:path'

import backgroundQuestions from '../../prompts/background-questions.md'
import revisionBoundary from '../../prompts/revision-boundary.md'
import { cardFile, locateArchived } from '../cards'
import { runnerProject, workspaceTask } from '../cloud/tasks'
import { normalizeCardFrontmatter, parseFrontmatter } from '../frontmatter'
import { GUIDES } from '../guide'
import { BoardError } from '../io'
import { ASSETS, REPO_ROOT, TODO } from '../paths'
import { implementationDiscussionFile, studioName } from '../shared/board-files'
import { goalIndex, type Goal } from '../shared/goal'
import type { GoalStudio } from '../../commands/goal'
import { extractPreviewBlocks, withoutCode } from '../shared/preview-blocks'
import { formatPreviewDefinitions, mergePreviewDefinitions, type PreviewDefinition } from '../shared/preview-definitions'
import { reviewAuthorization, reviewPreviewDefinitions, reviewPreviewIds, taskReviewBoundary, type AgentReview, type TaskReview } from '../shared/review-plan'
import { RULES_FILE, STUDIO_FILE, skillFile, studioSkills, studioSource } from '../shared/studio-files'
import { activeStudioPin, missingStudioVersion, readPin, readVersion, type HeldVersion, type StudioPin } from './cloud-studios'
import { cachePaths, cachePathsText, type CachePaths } from './cache-context'
import { commandNote, promptCommand } from './command'
import { verifiedDeliveryWorkspace } from './delivery-workspace'
import { executionOf, WRONG_TASK } from '../cloud/execution'
import { finishedTaskBuild, taskBuild } from './deliveries'
import { CONTEXT_HISTORY_FILE_ENV, DELIVERY_ID_ENV, deliveryPhase, SAVED_PREVIEW_FILE_ENV, taskReviewContext } from './env'
import { projectStateDir, realPathOf } from '../machine/project'
import { compactReview, contextFingerprint, reviewFingerprint, type PromptBlock } from './runtime-context'
import { readStore } from './store'
import { listedStudioVersion } from './studio-shared'
import { studioConfigContext } from './studio-config'
import { parseStudioFile, studioPlanning, studioTaskRules } from './studio-def'
import { taskChatFile } from './task-chats'
import type { AgentAction, DeliveryRecord, FrozenStudio } from './types'

export const CONTEXT_ACTIONS = ['card-chat', 'refine', 'revise', 'resolve', 'implement', 'land'] as const
export type ContextAction = typeof CONTEXT_ACTIONS[number]
type TaskAction = Exclude<ContextAction, 'card-chat'>
export type ApprovedContextAction = 'implement' | 'land'
export const approvedContextAction = (action: ContextAction): action is ApprovedContextAction =>
  action === 'implement' || action === 'land'

const taskActions: Partial<Record<AgentAction, TaskAction>> = {
  clarify: 'refine', edit: 'revise', resolve: 'resolve', implement: 'implement',
}

export const taskAction = (action: AgentAction, id: number | null | undefined): TaskAction | undefined =>
  id == null ? undefined : taskActions[action]

export const taskGuide = (action: ContextAction) => action === 'land' ? 'archive' : action
const revisionConstraints = [revisionBoundary.trim(), backgroundQuestions.trim()].join('\n\n')
export const contextMarkdown = (blocks: readonly PromptBlock[]) => blocks.map(block => block.text).filter(Boolean).join('\n\n')

export interface ContextReceipt {
  ok: true
  blocks: PromptBlock[]
  env?: CachePaths
}

const block = (tag: string, text: string) => text ? `<${tag}>\n${text}\n</${tag}>` : ''
const attribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
const oneLine = (value: string) => value.trim().replace(/\s+/g, ' ')

export function cachePathBlock(env: CachePaths, board?: string | null): PromptBlock {
  const text = cachePathsText(env, board, board ? projectStateDir(board) : undefined)
  return { key: 'cache-paths', text, updated: text }
}

function commandBlock(command: string): PromptBlock {
  const text = commandNote(command)
  return { key: 'cli-command', text, updated: text }
}

function guideBlock(action: ContextAction | 'discuss-goal'): PromptBlock {
  const name = action === 'discuss-goal' ? action : taskGuide(action)
  const { text } = GUIDES.find(guide => guide.name === name)!
  return { key: name, text: `<guide name="${name}">\n${text.trimEnd()}\n</guide>` }
}

interface TaskContext {
  ref: string
  action: ContextAction
  board: string | null
  project: string | null
  assetFolder?: string | null
  card: string | null
  body: string
  studio?: HeldVersion
  frozenStudio?: FrozenStudio
  review?: AgentReview | null
  previewDefinitions?: readonly PreviewDefinition[]
  assigned?: readonly string[]
  reviewPhase?: string
  reviewFingerprint?: string
  history?: string | null
  transcript?: string | null
  approvedInputs?: string | null
  delivery?: DeliveryRecord
  buildProblem?: string
  workspace?: string
  projectFolder?: string
  notes?: string
  number?: number
}

export function readableFile(file?: string): string | null {
  if (!file) return null
  try {
    fs.accessSync(file, fs.constants.R_OK)
    return fs.statSync(file).isFile() ? file : null
  } catch { return null }
}

export function taskDiscussionFile(board: string, task: string) {
  return readableFile(path.join(board, implementationDiscussionFile(task)))
    ?? readableFile(path.join(board, '.sync', `${task}.discussion`, 'discussion.md'))
}

// The Runner's sync record maps a task ID to its card number.
export function localTaskRecord(board: string, task: string) {
  if (!/^task_[\w-]+$/.test(task)) return null
  try {
    const record = JSON.parse(fs.readFileSync(path.join(board, '.sync', task + '.json'), 'utf8'))
    if (record.task === task && Number.isSafeInteger(record.number) && record.number > 0 && !record.deleted) {
      return { board, task, number: record.number as number }
    }
  } catch { /* No local sync record. */ }
  return null
}

function localTaskId(board: string, number: number) {
  const folder = path.join(board, '.sync')
  if (!fs.existsSync(folder)) return undefined
  for (const file of fs.readdirSync(folder)) {
    const task = /^(task_[\w-]+)\.json$/.exec(file)?.[1]
    if (task && localTaskRecord(board, task)?.number === number) return task
  }
}

export function readTaskSnapshot(input: {
  action: ContextAction
  board: string | null
  task?: string | null
  number?: number
  ref?: string
  project?: string | null
  current?: boolean
  studioId?: string
  studioPin?: StudioPin
  deliveryId?: string
  transcript?: string
  notes?: string
  review?: TaskReview | null
  previewDefinitions?: readonly PreviewDefinition[]
}): TaskContext {
  const { board, current } = input
  const number = board ? input.number ?? (input.task ? localTaskRecord(board, input.task)?.number : undefined) : undefined
  const ref = number === undefined ? input.ref ?? input.task ?? 'the task' : String(number)
  const project = input.project ?? (board ? runnerProject(board) : null)
  const task = input.task ?? (board && project && number !== undefined ? localTaskId(board, number) : undefined)
  const phase = current ? deliveryPhase() : undefined
  const action = input.action === 'implement' && phase === 'land' ? 'land' : input.action
  let card = number === undefined || !fs.existsSync(TODO) ? null : cardFile(number)
  if (!card && number !== undefined) {
    const archived = locateArchived(number)
    if (archived) card = archived.kind === 'group' ? path.join(archived.target, 'root.md') : archived.target
  }
  card = readableFile(card ?? undefined)
  const body = card ? fs.readFileSync(card, 'utf8') : ''
  const bound = input.deliveryId ?? (current ? process.env[DELIVERY_ID_ENV] : undefined)
  const { delivery, problem: buildProblem } = board && number !== undefined && (approvedContextAction(action) || action === 'resolve')
    ? contextBuild(board, number, action, bound, current) : {}
  const workspace = delivery && verifiedDeliveryWorkspace(REPO_ROOT, delivery)
  const studioId = input.studioId ?? parseFrontmatter(body).meta?.studio
  const deliveryPin = delivery && readStore().runs.slice().reverse().find(run =>
    run.deliveryId === delivery.deliveryId && run.action === 'implement' && run.studioPin)?.studioPin
  const pin = input.studioPin ?? (current && input.task ? activeStudioPin(input.task) : undefined)
    ?? deliveryPin ?? (task ? readPin(task) : null)
  const held = pin && (current || pin === deliveryPin || !studioId || studioName(pin.studio) === studioName(studioId))
    ? readVersion(pin.studio, pin.version) : undefined
  if ((input.studioPin || current && input.task || deliveryPin && pin === deliveryPin) && !held) {
    throw new BoardError(pin ? missingStudioVersion(pin) : 'The task Studio version is not downloaded.', { code: 'studio_version_missing' })
  }
  const frozenStudio = delivery?.studio
  const studio = held ?? (!input.task && !frozenStudio ? listedStudioVersion(studioId) : undefined)
  const turn = current ? taskReviewContext() : undefined
  const review = turn?.review ?? input.review
  const stagedHistory = current && process.env[CONTEXT_HISTORY_FILE_ENV]
  const history = stagedHistory
    ? readableFile(path.resolve(stagedHistory))
    : task && /^task_[\w-]+$/.test(task) ? readableFile(taskChatFile(task)) : null
  if (stagedHistory && !history) {
    throw new BoardError(`Cannot read chat history: ${path.resolve(stagedHistory)}`, { code: 'unreadable_context_file' })
  }
  return {
    ref, number, action, board, project, card, body,
    assetFolder: number === undefined ? null : path.join(ASSETS, String(number)),
    studio, frozenStudio, review, previewDefinitions: input.previewDefinitions,
    assigned: turn?.assigned,
    reviewPhase: action === 'resolve' && (delivery || phase === 'resolve') ? 'implement' : undefined,
    reviewFingerprint: turn?.fingerprint ?? (input.review && typeof input.review.revision === 'number'
      ? reviewFingerprint(input.review) : undefined),
    history, transcript: readableFile(input.transcript) ?? (board && task && /^task_[\w-]+$/.test(task) ? taskDiscussionFile(board, task) : null),
    approvedInputs: current && (action === 'card-chat' || action === 'implement' || action === 'land' || action === 'resolve' && delivery)
      ? readableFile(process.env[SAVED_PREVIEW_FILE_ENV]) : null,
    delivery, buildProblem, workspace, projectFolder: board && action === 'land' ? REPO_ROOT : undefined,
    notes: input.notes,
  }
}

function studioContext(studio: HeldVersion, studioDir: string) {
  const parsed = parseStudioFile(studioName(studio.id), studioSource(studio.files), 'STUDIO.md')
  if ('problem' in parsed) throw new BoardError(parsed.problem, { kind: 'invalid-studio-context' })
  const { def } = parsed
  const previews = def.previews.map(({ id, title, description }) => {
    const titles = [title?.en ?? Object.values(title ?? {})[0], title?.zh].filter((value): value is string => !!value)
    const detail = description?.en ?? description?.zh ?? Object.values(description ?? {})[0]
    const titleText = [...new Set(titles)].map(oneLine).join(' / ')
    return `- ${id}${titleText ? ` (${titleText})` : ''}${detail ? `: ${oneLine(detail)}` : ''}`
  })
  const skills = studioSkills(studio.files).map(({ name, description }) =>
    `- ${name}: ${description} (file: ${path.join(studioDir, skillFile(name))})`)
  const studioText = [
    `Base directory: ${studioDir}`,
    'Read referenced Studio files as needed, resolving relative paths from this directory.',
    studioTaskRules(def.rules),
    studio.files[RULES_FILE]?.trim(),
    previews.length ? ['Available Previews (add with `akb task review <id> --add-previews <ids>`):', ...previews].join('\n') : 'Available Previews: none.',
    skills.length ? ['Available Skills (read SKILL.md when applicable and resolve relative paths from its directory):', ...skills].join('\n') : 'Available Skills: none.',
  ].filter(Boolean).join('\n\n')

  return { text: `<studio name="${attribute(def.name)}">\n${studioText}\n</studio>`, previews: def.previews }
}

const BUILD_MISMATCH = 'The saved build does not match this task and board.'
const NO_BUILD = 'No saved build for this task and action.'
const NO_APPROVED = 'No approved requirements were saved for this task.'

function contextBuild(
  board: string, number: number, action: ApprovedContextAction | 'resolve', bound?: string, current?: boolean,
): { delivery?: DeliveryRecord; problem?: string } {
  const check = current && approvedContextAction(action)
  const task = check ? workspaceTask() : null
  const execution = check ? executionOf() : undefined
  const runnerBoard = (task || execution) && process.env.AI4KANBAN_BOARD?.trim()
  if (runnerBoard && realPathOf(board) !== realPathOf(runnerBoard)) return { problem: BUILD_MISMATCH }
  if (execution?.card !== undefined && execution.card !== number || task && localTaskRecord(board, task)?.number !== number) {
    return { problem: WRONG_TASK }
  }

  const saved = action === 'land' && bound === undefined ? finishedTaskBuild(number) : taskBuild(number)
  if (bound !== undefined && saved?.deliveryId !== bound ||
      execution && saved?.cloudExecution && execution.machine !== saved.cloudExecution.machine) {
    return { problem: BUILD_MISMATCH }
  }
  if (!saved || saved.status !== 'active' && !(action === 'land' && saved.status === 'finished')) {
    return { problem: bound === undefined ? undefined : NO_BUILD }
  }
  return { delivery: saved }
}

export function savedTaskRequirements(board: string, number: number, action: ApprovedContextAction): string {
  if (action === 'implement' && deliveryPhase() === 'land') action = 'land'
  const { delivery, problem } = contextBuild(board, number, action, process.env[DELIVERY_ID_ENV], true)
  if (!delivery) throw new BoardError(problem ?? NO_BUILD)
  if (!delivery.approved.trim()) throw new BoardError(NO_APPROVED)
  return delivery.approved
}

export const approvedReadCommand = (number: number, command: string, action: ApprovedContextAction) =>
  `${command} task context ${number} --action ${action} --approved-only`

function approvedBlock(ctx: TaskContext, action: ApprovedContextAction, full: boolean, command: string): PromptBlock {
  const { delivery, number, board } = ctx
  let text = ctx.buildProblem ?? ''
  let identity: string | undefined
  if (delivery) {
    const { approved } = delivery
    if (!approved.trim()) {
      text = NO_APPROVED
    } else {
      identity = contextFingerprint(JSON.stringify([delivery.deliveryId, approved]))
      if (full) text = `## Approved requirements\n\n${approved}`
      else if (Buffer.byteLength(approved) <= 4096) text = block('approved-requirements', approved)
      else if (number !== undefined && board) {
        text = `Approved requirements are saved for this task.\nRead them with \`${approvedReadCommand(number, command, action)}\`.`
        identity = contextFingerprint(JSON.stringify([identity, text]))
      }
    }
  }
  return {
    key: 'approved-requirements', text, updated: text, identity,
    cleared: 'The previously supplied approved requirements are no longer available for this task.',
  }
}

export function buildTaskContext(ctx: TaskContext, fullApproved = false, command = promptCommand(ctx.board)) {
  const { ref, card, body, studio, frozenStudio, review, assigned, action } = ctx
  const chat = action === 'card-chat'
  const { meta, body: cardBody } = parseFrontmatter(body)
  const env = cachePaths({ board: ctx.board, project: ctx.project, studio })
  const held = studio && studioContext(studio, env.WILDCRANE_STUDIO_DIR!)
  const frozenRules = frozenStudio?.rules && studioTaskRules(frozenStudio.rules)
  const studioText = held?.text ?? (frozenRules
    ? `<studio name="${attribute(frozenStudio.name)}">\n${frozenRules}\n</studio>` : '')
  const config = studioConfigContext(studio?.id ?? frozenStudio?.id ?? '', ctx.project, chat ? 'chat' : action, file => {
    if (!ctx.board) return undefined
    try { return fs.readFileSync(path.join(ctx.board, file), 'utf8') } catch { return undefined }
  })
  const summary = review ? compactReview(review, assigned) : ''
  const selectedPreviews = reviewPreviewIds(review?.plan)
  const reviewText = [
    summary,
    Array.isArray(review?.plan) ? `Selected Previews: ${selectedPreviews.join(', ') || 'none'}` : '',
    review && !chat ? taskReviewBoundary(review, assigned, { phase: ctx.reviewPhase ?? action }) : '',
  ].filter(Boolean).join('\n')
  const definitions = mergePreviewDefinitions(review?.preview_definitions ?? [], ctx.previewDefinitions ?? [])
  const customPreviews = formatPreviewDefinitions(reviewPreviewDefinitions(definitions,
    held?.previews ?? frozenStudio?.previews ?? [], assigned, review && !chat ? reviewAuthorization(review, assigned) : undefined))
  const previewGuidance = studio || frozenStudio || meta?.studio || selectedPreviews.length || meta?.previews?.length
    || customPreviews || extractPreviewBlocks(cardBody).length
    ? 'Before using a Preview Component or a built-in frame, read `$WILDCRANE_DOCS_DIR/components/index.md` and the corresponding `$WILDCRANE_DOCS_DIR/components/<Component>.md`.'
    : ''
  const project = ctx.project ? `Project: ${ctx.project}` : ''
  const assetFolder = ctx.assetFolder ? `Asset folder: ${ctx.assetFolder}` : ''
  const cardPath = card ? `Task card: ${card}` : `Local card unavailable. Use \`akb task show ${ref}\`.`
  const files = [
    ctx.history ? `Chat history: ${ctx.history}` : chat && `Local chat history unavailable. Use \`akb task chat ${ref}\`.`,
    ctx.transcript && `Source discussion: ${ctx.transcript}` + (chat ? '' :
      ' (read-only background. The card defines scope. Search by keyword or section for missing details.)'),
    ctx.approvedInputs && `Use the approved inputs and pinned files listed in \`${ctx.approvedInputs}\`.`,
  ].filter(Boolean).join('\n')
  const delivery = [
    ctx.projectFolder && `Project folder: ${ctx.projectFolder}`,
    ctx.workspace && `Saved workspace: ${ctx.workspace}`,
  ].filter(Boolean).join('\n')
  const blocks: PromptBlock[] = [
    guideBlock(action),
    cachePathBlock(env, ctx.board),
    commandBlock(command),
    { key: 'card-path', text: card ? `<task path="${attribute(card)}">\nRe-read the card file on disk before editing.` : `<task>\n${cardPath}`,
      updated: card ? `Task card path updated: ${card}\nRe-read the card file on disk before editing.` : cardPath, identity: cardPath },
    { key: 'card-body', text: `${normalizeCardFrontmatter(body).trim()}\n</task>${chat ? `\n${files}` : ''}`, identity: 'card-body' },
    { key: 'project', text: project, updated: project, cleared: 'Project context cleared.' },
    { key: 'asset-folder', text: assetFolder, updated: assetFolder, cleared: 'Asset folder context cleared.' },
    ...(!chat ? [{ key: 'task-files', text: files }, { key: 'delivery', text: delivery }] : []),
    ...(approvedContextAction(action) ? [approvedBlock(ctx, action, fullApproved, command)] : []),
    { key: 'review', text: block('review', reviewText), updated: block('review', reviewText.replace(chat ? /^Review(?= ·)/ : /^Review\b/, 'Review updated')),
      cleared: 'Review context cleared. Read the current task.', identity: JSON.stringify([reviewText, ctx.reviewFingerprint]) },
    { key: 'custom-previews', text: customPreviews, updated: customPreviews, cleared: 'Custom Preview definitions cleared.' },
    { key: 'studio', text: studioText },
    { key: 'preview-guidance', text: previewGuidance, updated: previewGuidance },
    { key: 'config', text: block('config', config), updated: block('config', config), cleared: 'Studio configuration cleared.', identity: config },
    ...(!chat && ctx.notes?.trim() ? [{ key: 'task-notes', text: `${action === 'revise' ? 'Requested change' : 'Extra notes'}: ${ctx.notes}` }] : []),
    ...(action === 'revise' ? [{ key: 'revision-constraints', text: revisionConstraints }] : []),
  ]
  return { blocks, env }
}

const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })

export function goalStudioCatalog(studios: readonly GoalStudio[]): PromptBlock {
  const lines = studios.map(studio => {
    const name = [studio.names?.en, studio.names?.zh].filter(Boolean).join(' / ') || studio.name
    const description = oneLine(studio.description?.trim() || studio.when || '')
    const sentence = sentences.segment(description).containing(0)?.segment.trim() ?? ''
    const purpose = sentence.length > 160 ? sentence.slice(0, 157).trimEnd() + '…' : sentence
    return `- ${studio.id} · ${oneLine(name)}${purpose ? ' · ' + purpose : ''}`
  })
  return { key: 'installed-studios', text: block('installed-studios', lines.join('\n') || 'No Studios installed.') }
}

export function goalDiscussionUpdate(context: PromptBlock): PromptBlock {
  if (context.updated !== undefined) return context
  if (context.key === 'discuss-goal') return { ...context, updated: context.text }
  if (context.key !== 'goals') return context
  const updated = context.text.replace(/^<goals>\n(?:Current Goals:\n)?/,
    '<goals>\nCurrent Goals updated (use this list in place of earlier ones):\n')
  return { ...context, updated }
}

export function buildGoalContext(goals: Goal[] | undefined, history: string | undefined, workspace?: string, board?: string,
  studios?: readonly GoalStudio[], command = promptCommand(board ?? null),
) {
  const env = cachePaths({ workspace })
  const current = goals?.filter(goal => !goal.dropped).slice(0, 10)
  const goalList = current?.length ? `Current Goals:\n${goalIndex(current)}` : current
    ? 'No goals yet.' : 'No saved Goal list is available for this session.'
  const blocks: PromptBlock[] = [
    goalDiscussionUpdate(guideBlock('discuss-goal')),
    cachePathBlock(env, board),
    commandBlock(command),
    { key: 'history', text: history ? `Discussion history: ${history}` : '' },
    goalDiscussionUpdate({ key: 'goals', text: block('goals', goalList) }),
    ...(studios ? [goalStudioCatalog(studios)] : []),
  ]
  return { blocks, env }
}

function planningReferences(studio: HeldVersion, dir: string, planning: string, shared: string) {
  const referenced = new Set<string>()
  const collectReference = (file: string) => {
    if (file !== STUDIO_FILE && file !== RULES_FILE && file.endsWith('.md') && !file.startsWith('skills/')
      && Object.hasOwn(studio.files, file)) referenced.add(file)
  }
  const resolve = (source: string, from: string, collect = false) => {
    const visible = withoutCode(source)
    if (collect) {
      for (const match of source.matchAll(/\$(?:WILDCRANE_STUDIO_DIR|\{WILDCRANE_STUDIO_DIR\})\/([^\s#?\x60'"<>()\[\]]+)/g)) {
        try { collectReference(decodeURIComponent(match[1]!)) } catch { /* Leave malformed references in place. */ }
      }
    }
    return source.replace(/(\]\()(<[^>\r\n]+>|[^\s)]+)(?=[\s)])/g, (link, prefix: string, raw: string, offset: number) => {
      if (!visible.startsWith(link, offset)) return link
      const href = raw.replace(/^<|>$/g, '')
      if (/^(?:[a-z][\w+.-]*:|[/#$])/i.test(href)) return link
      const [, resource, suffix] = /^([^?#]+)(.*)$/.exec(href) ?? []
      if (!resource) return link
      let file: string
      try { file = path.posix.join(path.posix.dirname(from), decodeURIComponent(resource)) } catch { return link }
      if (!Object.hasOwn(studio.files, file)) return link
      if (collect) collectReference(file)
      return `${prefix}<${path.join(dir, file)}${suffix}>`
    })
  }
  const rules = [resolve(planning, STUDIO_FILE, true), resolve(shared, RULES_FILE, true)]
  const references = [...referenced].map(file =>
    `### [${file}](<${path.join(dir, file)}>)\n\n${resolve(studio.files[file]!.trim(), file)}`)
  return { rules, references }
}

export function buildGoalStudioContext(
  studio: HeldVersion, workspace: string, board: string | undefined, config: string, previews?: GoalStudio['previews'],
) {
  const env = cachePaths({ workspace, studio })
  const dir = env.WILDCRANE_STUDIO_DIR!
  const parsed = parseStudioFile(studioName(studio.id), studioSource(studio.files), STUDIO_FILE)
  if ('problem' in parsed) throw new BoardError(parsed.problem, { kind: 'invalid-studio-context' })
  const { def } = parsed
  const { rules, references } = planningReferences(studio, dir, studioPlanning(def.rules), studio.files[RULES_FILE]?.trim() ?? '')
  const available = (previews ?? def.previews).map(({ id, title, description }) => {
    const name = title?.en ?? title?.zh ?? Object.values(title ?? {})[0]
    const purpose = description?.en ?? description?.zh ?? Object.values(description ?? {})[0]
    return `- ${id}${name ? ' · ' + oneLine(name) : ''}${purpose ? ' · ' + oneLine(purpose) : ''}`
  })
  const studioText = [
    `[${def.name}](<${path.join(dir, STUDIO_FILE)}>) · ${studio.id} · v${studio.version}`,
    ...rules,
    ['Available Previews:', ...(available.length ? available : ['None.'])].join('\n'),
    references.length ? ['## Linked Studio references', ...references].join('\n\n') : '',
  ].filter(Boolean).join('\n\n')
  const boardGuide = GUIDES.find(guide => guide.name === 'board')!.text
  const previewRules = boardGuide.split(/^## Preview selection[ \t]*\r?$/m)[1]?.split(/^## /m)[0]?.trim()
  const blocks: PromptBlock[] = [
    cachePathBlock(env, board),
    { key: 'studio', text: block('studio', studioText) },
    { key: 'config', text: block('config', config) },
    { key: 'preview-selection', text: previewRules ? `## Preview selection\n\n${previewRules}` : '' },
  ]
  return { blocks, env }
}
