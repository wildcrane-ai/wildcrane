import { isStudioVersion, loadWorkspaceStudio, materializeStudio, readVersion } from '../lib/agent/cloud-studios'
import fs from 'node:fs'
import { effectivePreviewCatalog, formatPreviewDefinitions, previewDefinitionsSchema, type PreviewDefinition } from '../lib/shared/preview-definitions'
import { reviewPreviewIds, reviewPlanFromOptions, validateReviewPreviews, type ReviewPlan } from '../lib/shared/review-plan'

import { studioName } from '../lib/shared/board-files'
import { goalStatus, type Goal, type GoalDraft } from '../lib/shared/goal'
import { die } from '../lib/paths'
import { noStudioMessage } from '../lib/agent/studios'
import { showStudioCatalog } from './studio'
import { showPreviews } from './previews'
import type { MoveResult } from '../lib/types'

export type GoalMove = 'new' | 'save' | 'drop' | 'start'

export interface GoalOptions {
  id?: string
  title?: string
  body?: string
  bodyFile?: string
  studio?: string
  previews?: string
  previewDefinitionsFile?: string
}

export interface GoalStudio {
  previews?: import("../lib/agent/studio-def").StudioPreview[]
  id: string
  name: string
  names?: { en?: string; zh?: string }
  version?: number
  description?: string | null
  when?: string
}

interface GoalCatalog {
  workspace?: string
  studios: GoalStudio[]
}

export function studioOf(held: GoalCatalog, asked: string): string {
  const wanted = asked.trim()
  const found = held.studios.find((w) => w.id === wanted || studioName(w.id) === wanted)
  if (!found) die(`No studio \`${wanted}\` here. It has: ${held.studios.map((w) => studioName(w.id)).join(', ')}.`)
  return found.id
}

function fallbackStudio(held: GoalCatalog): string {
  const first = held.studios[0]?.id
  if (!first) die(noStudioMessage(''))
  return first!
}

/** The body split as Cloud keeps it: `## Done when` items are the acceptance, the rest the outcome. */
export function splitBody(text: string): { outcome: string; acceptance: string[] } {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^##\s+done when\s*$/i.test(l.trim()))
  if (at < 0) return { outcome: text.trim(), acceptance: [] }
  const rest = lines.slice(at + 1)
  const end = rest.findIndex((l) => /^#{1,2}\s/.test(l))
  const section = end < 0 ? rest : rest.slice(0, end)
  const acceptance = section.map((l) => l.trim().replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '').trim()).filter(Boolean)
  const outcome = [...lines.slice(0, at), ...(end < 0 ? [] : rest.slice(end))].join('\n').trim()
  return { outcome, acceptance }
}

function readBody({ body, bodyFile }: GoalOptions): ReturnType<typeof splitBody> {
  let text = body
  if (bodyFile !== undefined) {
    if (text !== undefined) die('Use only one of --body and --body-file.')
    if (!bodyFile) die('--body-file must not be empty.')
    text = fs.readFileSync(bodyFile, 'utf8')
  }
  if (text === undefined) die('Provide the goal body with --body or --body-file.')
  if (!text.trim()) die('The goal must not be empty.')
  return splitBody(text)
}

export function findGoal(goals: readonly Goal[], id: string | undefined): Goal {
  const goal = goals.find((i) => i.id === id?.trim() && !i.dropped)
  if (!goal) die('No goal has this ID in the current discussion. Run `akb goal list` to see its goals.')
  return goal
}

export function goalDraft(opts: GoalOptions, catalog: GoalCatalog, goal?: Goal): GoalDraft {
  const title = opts.title === undefined ? goal?.title : opts.title.trim()
  if (!title) die('--title must not be empty')
  const body = !goal || opts.body !== undefined || opts.bodyFile !== undefined
    ? readBody(opts) : { outcome: goal.outcome, acceptance: goal.acceptance }
  const studio = opts.studio !== undefined ? studioOf(catalog, opts.studio) : goal?.studio ?? fallbackStudio(catalog)
  const preview_definitions = goalDefinitions(opts, goal?.preview_definitions)
  const review_plan = goalReview(catalog, studio, opts, goal?.review_plan ?? null, preview_definitions)
  return { ...(goal ? { id: goal.id } : {}), title, ...body, studio, review_plan, preview_definitions }
}

/** `akb studio list` inside a goal discussion: the workspace's installed studios. */
export async function cmdGoalStudios(held: GoalCatalog): Promise<MoveResult> {
  const studios = await Promise.all(held.studios.map(async row => {
    const version = row.version
    let cached = isStudioVersion(version) ? readVersion(row.id, version) : null
    if (!cached) {
      const fetched = await loadWorkspaceStudio(row.id, held.workspace)
      if (fetched.ok && (!isStudioVersion(version) || fetched.value.version === version)) cached = fetched.value
    }
    return { ...row, id: studioName(row.id), ...(cached ? { folder: materializeStudio(cached) } : {}) }
  }))
  showStudioCatalog(studios)
  return { studios }
}


function goalDefinitions(opts: GoalOptions, previous: PreviewDefinition[] = []) {
  return opts.previewDefinitionsFile === undefined ? previous
    : previewDefinitionsSchema.parse(JSON.parse(fs.readFileSync(opts.previewDefinitionsFile, 'utf8')))
}

function goalCatalog(held: GoalCatalog, studio: string, definitions: PreviewDefinition[]) {
  const builtIn = held.studios.find(w => w.id === studio)?.previews
  if (!builtIn && definitions.length) die('Preview outputs for this Studio are unavailable.')
  return builtIn && effectivePreviewCatalog(builtIn, definitions)
}

function goalReview(held: GoalCatalog, studio: string, opts: GoalOptions, previous: ReviewPlan, definitions: PreviewDefinition[]): ReviewPlan {
  const catalog = goalCatalog(held, studio, definitions)
  const plan = reviewPlanFromOptions(opts.previews) ?? (previous === null ? null : { rule: '', previews: reviewPreviewIds(previous) })
  const saved = opts.previews === undefined && opts.previewDefinitionsFile === undefined && opts.studio === undefined
  return validateReviewPreviews(plan, catalog, { saved })
}

export function cmdGoalPreviews(studio: string, held: GoalCatalog): MoveResult {
  const id = studioOf(held, studio)
  const catalog = held.studios.find((w) => w.id === id)?.previews
  if (!catalog) die('Preview outputs for this Studio are unavailable.')
  return { previews: showPreviews(catalog), problems: [] }
}

export function goalMarkdown(goal: Goal): string {
  const previews = reviewPreviewIds(goal.review_plan)
  return [
    `# ${goal.title}`,
    [
      `- ID: ${goal.id}`,
      `- Studio: ${goal.studio}`,
      `- Status: ${goalStatus(goal)}`,
      `- Previews: ${goal.review_plan == null ? 'Undecided' : previews.join(', ') || 'None'}`,
    ].join('\n'),
    goal.outcome,
    ['## Done when', ...goal.acceptance.map(item => `- [ ] ${item}`)].join('\n'),
    formatPreviewDefinitions(goal.preview_definitions ?? []),
  ].filter(Boolean).join('\n\n')
}
