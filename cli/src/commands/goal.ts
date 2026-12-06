import { isStudioVersion, loadWorkspaceStudio, materializeStudio, readVersion } from '../lib/agent/cloud-studios'
import fs from 'node:fs'
import path from 'node:path'
import { effectivePreviewCatalog, previewDefinitionsSchema, type PreviewDefinition } from '../lib/shared/preview-definitions'
import { reviewPreviewIds, reviewPlanFromOptions, validateReviewPreviews, type ReviewPlan } from '../lib/shared/review-plan'

import { studioName } from '../lib/shared/board-files'
import { type Goal } from '../lib/shared/goal'
import { goalDraftPath, readGoalDraft, writeGoalDraft } from '../lib/goal-draft'
import { confirmRunnerBinding } from '../lib/cloud/runner-binding'
import { say } from '../lib/io'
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
  version?: number
  description?: string
  when?: string
}

export interface GoalsFile {
  workspace?: string
  studios: GoalStudio[]
  goals: Goal[]
}

const MAX_GOALS = 10

export { goalDraftPath as goalsFile }
export type { Goal }

function loadGoals() {
  const file = goalDraftPath()
  if (!file) die('Goals exist only inside a WildCrane goal discussion.')
  const value = readGoalDraft<GoalsFile>(file)
  const held = { ...value, studios: value.studios ?? [] }
  return { held, write: () => writeGoalDraft(file, held) }
}

export function studioOf(held: GoalsFile, asked: string): string {
  const wanted = asked.trim()
  const found = held.studios.find((w) => w.id === wanted || studioName(w.id) === wanted)
  if (!found) die(`No studio \`${wanted}\` here. It has: ${held.studios.map((w) => studioName(w.id)).join(', ')}.`)
  return found.id
}

function fallbackStudio(held: GoalsFile): string {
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

const open = (goal: Goal) => !goal.dropped && !goal.task

function named(held: GoalsFile, id: string | undefined): Goal {
  const goal = held.goals.find((i) => i.id === id?.trim() && !i.dropped)
  if (!goal) die(`--id must name a goal of this conversation: ${held.goals.filter((i) => !i.dropped).map((i) => i.id).join(', ') || 'none yet'}.`)
  return goal
}

export async function cmdGoal(move: GoalMove, opts: GoalOptions, cwd = process.cwd()): Promise<MoveResult> {
  if (!goalDraftPath()) die('Goals exist only inside a WildCrane goal discussion.')
  const board = process.env.AI4KANBAN_BOARD?.trim()
  const check = board ? await confirmRunnerBinding(path.resolve(cwd, board)) : undefined
  const { held, write } = loadGoals()
  const result = editGoal(move, opts, held)
  check?.()
  write()
  if ('dropped' in result) say(`Dropped goal ${result.id}.`)
  else if ('start' in result) say(`Goal ${result.id} starts as a task when this turn ends.`)
  else say(`Goal ${result.id} will be saved when this turn ends: ${result.title} (${studioName(result.studio)}).`)
  return result
}

export function editGoal(move: GoalMove, opts: GoalOptions, held: GoalsFile) {
  if (move === 'new') {
    const title = opts.title?.trim()
    if (!title) die('--title must not be empty')
    if (held.goals.filter(open).length >= MAX_GOALS) die(`A conversation holds at most ${MAX_GOALS} goals; drop one first.`)
    const body = readBody(opts)
    const studio = opts.studio ? studioOf(held, opts.studio) : fallbackStudio(held)
    const id = `new_${held.goals.filter((i) => i.id.startsWith('new_')).length + 1}`
    const preview_definitions = goalDefinitions(opts)
    const review_plan = goalReview(held, studio, opts, null, preview_definitions)
    held.goals.push({ id, title, ...body, studio, review_plan, ...(opts.previewDefinitionsFile !== undefined ? { preview_definitions } : {}), task: null })
    return { id, title, studio, review_plan, preview_definitions }
  }

  const goal = named(held, opts.id)
  if (goal.task) die(`${goal.id} is already a task; it no longer changes here.`)
  if (move === 'save') {
    const body = opts.body !== undefined || opts.bodyFile !== undefined ? readBody(opts) : undefined
    const studio = opts.studio !== undefined ? studioOf(held, opts.studio) : goal.studio
    const preview_definitions = goalDefinitions(opts, goal.preview_definitions)
    const review_plan = goalReview(held, studio, opts, goal.review_plan ?? null, preview_definitions)
    if (opts.title !== undefined) {
      if (!opts.title.trim()) die('--title must not be empty')
      goal.title = opts.title.trim()
    }
    Object.assign(goal, body, { studio, review_plan })
    if (opts.previewDefinitionsFile !== undefined) goal.preview_definitions = preview_definitions
    return { id: goal.id, title: goal.title, studio: goal.studio, review_plan, preview_definitions }
  }
  if (move === 'drop') {
    goal.dropped = true
    return { id: goal.id, dropped: true }
  }
  goal.start = true
  return { id: goal.id, start: true }
}

/** `akb studio list` inside a goal discussion: the workspace's installed studios. */
export async function cmdGoalStudios(held = loadGoals().held): Promise<MoveResult> {
  const studios = await Promise.all(held.studios.map(async row => {
    const version = row.version
    let cached = isStudioVersion(version) ? readVersion(row.id, version) : null
    if (!cached) {
      const fetched = await loadWorkspaceStudio(row.id)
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

function goalCatalog(held: GoalsFile, studio: string, definitions: PreviewDefinition[]) {
  const builtIn = held.studios.find(w => w.id === studio)?.previews
  if (!builtIn && definitions.length) die('Preview outputs are unavailable; update Runner and try again.')
  return builtIn && effectivePreviewCatalog(builtIn, definitions)
}

function goalReview(held: GoalsFile, studio: string, opts: GoalOptions, previous: ReviewPlan, definitions: PreviewDefinition[]): ReviewPlan {
  const catalog = goalCatalog(held, studio, definitions)
  const plan = reviewPlanFromOptions(opts.previews) ?? (previous === null ? null : { rule: '', previews: reviewPreviewIds(previous) })
  const saved = opts.previews === undefined && opts.previewDefinitionsFile === undefined && opts.studio === undefined
  return validateReviewPreviews(plan, catalog, { saved })
}

export function cmdGoalPreviews(studio: string, held = loadGoals().held): MoveResult {
  const id = studioOf(held, studio)
  const catalog = held.studios.find((w) => w.id === id)?.previews
  if (!catalog) die('Preview outputs are unavailable; update Runner and try again.')
  return { previews: showPreviews(catalog), problems: [] }
}
