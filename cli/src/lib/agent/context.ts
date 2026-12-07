import fs from 'node:fs'
import path from 'node:path'

import { normalizeCardFrontmatter } from '../frontmatter'
import { GUIDES } from '../guide'
import { BoardError } from '../io'
import { studioName } from '../shared/board-files'
import type { Goal } from '../shared/goal'
import { formatPreviewDefinitions, mergePreviewDefinitions, type PreviewDefinition } from '../shared/preview-definitions'
import { reviewAuthorization, reviewPreviewDefinitions, reviewPreviewIds, taskReviewBoundary, type AgentReview } from '../shared/review-plan'
import { RULES_FILE, skillFile, studioSkills, studioSource } from '../shared/studio-files'
import type { HeldVersion } from './cloud-studios'
import { cachePaths, cachePathsText, type CachePaths } from './cache-context'
import { projectStateDir } from '../machine/project'
import { compactReview, type PromptBlock } from './runtime-context'
import { studioConfigContext } from './studio-config'
import { parseStudioFile, studioLand, studioWork } from './studio-def'
import type { AgentAction, FrozenStudio } from './types'

export const CONTEXT_ACTIONS = ['card-chat', 'refine', 'revise', 'resolve', 'approve', 'implement', 'archive'] as const
export type ContextAction = typeof CONTEXT_ACTIONS[number]
type TaskAction = Exclude<ContextAction, 'card-chat'>

const taskActions: Partial<Record<AgentAction, TaskAction>> = {
  clarify: 'refine', edit: 'revise', resolve: 'resolve', approve: 'approve', implement: 'implement', archive: 'archive',
}

export const taskAction = (action: AgentAction, id: number | null | undefined): TaskAction | undefined =>
  id == null ? undefined : taskActions[action]

export const taskActionTitle = (action: TaskAction, id: number, title?: string): string =>
  `${action[0]!.toUpperCase()}${action.slice(1)} task #${id}${title ? ` — ${title}` : ''}`

export const taskGuide = (action: ContextAction, phase?: string): string =>
  action === 'approve' ? 'writing' : action === 'implement' && phase === 'land' ? 'archive' : action

export function taskDeliveryContext(id: number, delivery: { deliveryId: string }, workspace: string, command: string): string {
  return [
    `Delivery: ${delivery.deliveryId}`,
    `Saved workspace: ${workspace}`,
    `Read the approved requirements with \`${command} task implement ${id} --print\`.`,
  ].join('\n')
}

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

function guideBlock(action: ContextAction | 'discuss-goal', phase?: string): PromptBlock {
  const name = action === 'discuss-goal' ? action : taskGuide(action, phase)
  const { text } = GUIDES.find(guide => guide.name === name)!
  const key = action === 'implement' && phase === 'land' ? name : action
  return { key, text: `<guide name="${key}">\n${text.trimEnd()}\n</guide>` }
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
  phase?: string
  reviewPhase?: string
  reviewFingerprint?: string
  history?: string | null
  transcript?: string | null
  approvedInputs?: string | null
  delivery?: string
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
    def.rules,
    studio.files[RULES_FILE]?.trim(),
    previews.length ? ['Available Previews (add with `akb task review <id> --add-previews <ids>`):', ...previews].join('\n') : 'Available Previews: none.',
    skills.length ? ['Available Skills (read SKILL.md when applicable and resolve relative paths from its directory):', ...skills].join('\n') : 'Available Skills: none.',
  ].filter(Boolean).join('\n\n')

  return { text: `<studio name="${attribute(def.name)}">\n${studioText}\n</studio>`, previews: def.previews }
}

export function buildTaskContext(ctx: TaskContext) {
  const { ref, card, body, studio, frozenStudio, review, assigned, action, phase } = ctx
  const chat = action === 'card-chat'
  const land = action === 'implement' && phase === 'land'
  const env = cachePaths({ board: ctx.board, project: ctx.project, studio })
  const held = studio && studioContext(studio, env.WILDCRANE_STUDIO_DIR!)
  const rules = frozenStudio?.rules ?? ''
  const frozenRules = land ? studioLand(rules)
    : action === 'implement' || ctx.reviewPhase === 'implement' ? studioWork(rules) : rules
  const studioText = held?.text ?? (frozenStudio && frozenRules
    ? `<studio name="${attribute(frozenStudio.name)}">\n${frozenRules}\n</studio>` : '')
  const config = studioConfigContext(studio?.id ?? frozenStudio?.id ?? '', ctx.project, chat ? 'chat' : land ? 'land' : action, file => {
    if (!ctx.board) return undefined
    try { return fs.readFileSync(path.join(ctx.board, file), 'utf8') } catch { return undefined }
  })
  const summary = review ? compactReview(review, assigned) : ''
  const reviewText = [
    summary,
    Array.isArray(review?.plan) ? `Selected Previews: ${reviewPreviewIds(review.plan).join(', ') || 'none'}` : '',
    review && !chat ? taskReviewBoundary(review, assigned, { phase: ctx.reviewPhase ?? (land ? 'land' : action) }) : '',
  ].filter(Boolean).join('\n')
  const definitions = mergePreviewDefinitions(review?.preview_definitions ?? [], ctx.previewDefinitions ?? [])
  const customPreviews = formatPreviewDefinitions(reviewPreviewDefinitions(definitions,
    held?.previews ?? frozenStudio?.previews ?? [], assigned, review && !chat ? reviewAuthorization(review, assigned) : undefined))
  const project = ctx.project ? `Project: ${ctx.project}` : ''
  const assetFolder = ctx.assetFolder ? `Asset folder: ${ctx.assetFolder}` : ''
  const cardPath = card ? `Task card: ${card}` : `Local card unavailable. Use \`akb task show ${ref}\`.`
  const files = [
    ctx.history ? `Chat history: ${ctx.history}` : chat && `Local chat history unavailable. Use \`akb task chat ${ref}\`.`,
    ctx.transcript && `Source discussion: ${ctx.transcript}`,
    ctx.approvedInputs && `Use the approved inputs and pinned files listed in \`${ctx.approvedInputs}\`.`,
  ].filter(Boolean).join('\n')
  const blocks: PromptBlock[] = [
    guideBlock(action, phase),
    cachePathBlock(env, ctx.board),
    { key: 'card-path', text: card ? `<task path="${attribute(card)}">\nRe-read the card file on disk before editing.` : `<task>\n${cardPath}`,
      updated: card ? `Task card path updated: ${card}\nRe-read the card file on disk before editing.` : cardPath, identity: cardPath },
    { key: 'card-body', text: `${normalizeCardFrontmatter(body).trim()}\n</task>${chat ? `\n${files}` : ''}`, identity: 'card-body' },
    { key: 'project', text: project, updated: project, cleared: 'Project context cleared.' },
    { key: 'asset-folder', text: assetFolder, updated: assetFolder, cleared: 'Asset folder context cleared.' },
    ...(!chat ? [{ key: 'task-files', text: files }, { key: 'delivery', text: ctx.delivery ?? '' }] : []),
    { key: 'review', text: block('review', reviewText), updated: block('review', reviewText.replace(chat ? /^Review(?= ·)/ : /^Review\b/, 'Review updated')),
      cleared: 'Review context cleared. Read the current task.', identity: JSON.stringify([reviewText, ctx.reviewFingerprint]) },
    { key: 'custom-previews', text: customPreviews, updated: customPreviews, cleared: 'Custom Preview definitions cleared.' },
    { key: 'studio', text: studioText },
    { key: 'config', text: block('config', config), updated: block('config', config), cleared: 'Studio configuration cleared.', identity: config },
  ]
  return { blocks, env }
}

export function buildGoalContext(goals: Goal[] | undefined, history: string | undefined, workspace?: string, board?: string) {
  const env = cachePaths({ workspace })
  const current = goals?.filter(goal => !goal.dropped).slice(0, 10)
  const goalList = current?.length ? ['Current Goals:', ...current.map(goal =>
    `- ${goal.id} · ${oneLine(goal.title)} · ${goal.studio} · ${goal.task ? 'started as ' + (goal.task.key ?? goal.task.id) : 'not started'}`,
  )].join('\n') : current ? 'No goals yet.' : 'No saved Goal list is available for this session.'
  const blocks: PromptBlock[] = [
    guideBlock('discuss-goal'),
    cachePathBlock(env, board),
    { key: 'history', text: history ? `Discussion history: ${history}` : '' },
    { key: 'goals', text: block('goals', goalList) },
  ]
  return { blocks, env }
}
