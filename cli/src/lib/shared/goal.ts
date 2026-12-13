import type { PreviewDefinition } from './preview-definitions.ts'
import type { ReviewPlan } from './review-plan'

export interface GoalTask {
  id: string
  key?: string
}

export interface Goal {
  id: string
  title: string
  outcome: string
  acceptance: string[]
  studio: string
  review_plan?: ReviewPlan
  preview_definitions?: PreviewDefinition[]
  task: GoalTask | null
  dropped?: boolean
}

export interface GoalDraft {
  id?: string
  title: string
  outcome?: string
  acceptance?: string[]
  studio?: string
  review_plan?: ReviewPlan
  preview_definitions?: PreviewDefinition[]
}

export function goalRoute(discussion: string, goal: string): string {
  return `/v1/discussions/${encodeURIComponent(discussion)}/goals/${encodeURIComponent(goal)}`
}

export const goalStatus = (goal: Goal) => goal.task ? 'started as ' + (goal.task.key ?? goal.task.id) : 'not started'

export function goalIndex(goals: readonly Goal[]): string {
  return goals.length ? goals.map(goal =>
    `- ${goal.id} · ${goal.title.trim().replace(/\s+/g, ' ')} · ${goal.studio} · ${goalStatus(goal)}`,
  ).join('\n') : 'No goals yet.'
}
