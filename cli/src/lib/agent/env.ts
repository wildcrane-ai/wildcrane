import fs from 'node:fs'
import path from 'node:path'

import { realPathOf } from '../machine/project'
import type { AgentReview, TaskReview } from '../shared/review-plan'
import { reviewFingerprint } from './runtime-context'

// The one variable a run the board started puts on the agent it spawns.
//
// It is here, on its own, because two very different parts of the board ask the same
// question of it: the commands, which print a flow instead of starting a second run
// (agent/flow.ts), and the delivery lock, which lets a delivery's own run through the
// hold it puts on the card (agent/deliveries.ts).

/** The variable a run the board started puts on the agent it spawns, holding that run's id.
 *
 *  It is the one case where the mode is not the caller's to pick: an agent working inside a
 *  run that asks for a board action gets the flow printed, so a run can never spawn a copy
 *  of itself. Anywhere else, guessing from the environment would take away the background
 *  run a user deliberately asked for. */
export const RUN_ENV = 'KANBAN_RUN'

/** Set by the Runner beside `--session` (#627): that session's last recorded cost total. */
export const SESSION_COST_ENV = 'AI4KANBAN_SESSION_COST'

export const RUNNER_RECEIPT_ENV = 'AI4KANBAN_RUNNER_RECEIPT'

/** The run this process is working inside, when the board started it — otherwise null. */
export function insideRun(): string | null {
  const id = process.env[RUN_ENV]
  return id && id.trim() ? id.trim() : null
}

/** Put the run's id into the environment its agent receives. */
export function runEnv(env: NodeJS.ProcessEnv, value: string): NodeJS.ProcessEnv {
  return { ...env, [RUN_ENV]: value }
}

export const DELIVERY_PHASE_ENV = 'AI4KANBAN_DELIVERY_PHASE'
export const DELIVERY_ID_ENV = 'AI4KANBAN_DELIVERY_ID'
export const ORCA_CONTEXT_FILE_ENV = 'AI4KANBAN_ORCA_CONTEXT_FILE'

export interface OrcaTurnContext {
  version: 1
  taskId: string
  jobId: string
  machineId?: string
  board: string
  action?: string
  deliveryPhase?: 'implement' | 'land' | 'resolve'
  deliveryId?: string
  allowUnmanagedLandArchive?: boolean
  review?: TaskReview | AgentReview
  reviewStages?: string[]
  reviewFingerprint?: string
  savedPreviewFile?: string
}

export function orcaTurnContextFile(board: string, taskId: string): string {
  return path.join(board, '.sync', `${taskId}.orca-turn.json`)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function readOrcaTurnContext(): OrcaTurnContext | undefined {
  const file = process.env[ORCA_CONTEXT_FILE_ENV]?.trim()
  if (!file) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (record.version !== 1) return undefined
  if (!isNonEmptyString(record.taskId) || !/^[\w-]{1,100}$/.test(record.taskId)) return undefined
  if (!isNonEmptyString(record.jobId) || !isNonEmptyString(record.board)) return undefined
  const envTask = process.env.AI4KANBAN_TASK?.trim()
  if (envTask && record.taskId !== envTask) return undefined
  const envBoard = process.env.AI4KANBAN_BOARD?.trim()
  if (envBoard && realPathOf(record.board) !== realPathOf(envBoard)) return undefined
  if (realPathOf(file) !== realPathOf(orcaTurnContextFile(record.board, record.taskId))) return undefined
  const phase = record.deliveryPhase
  if (phase !== undefined && phase !== 'implement' && phase !== 'land' && phase !== 'resolve') return undefined
  if (record.deliveryId !== undefined && !isNonEmptyString(record.deliveryId)) return undefined
  if (record.machineId !== undefined && !isNonEmptyString(record.machineId)) return undefined
  if (record.allowUnmanagedLandArchive !== undefined && typeof record.allowUnmanagedLandArchive !== 'boolean') return undefined
  if (record.savedPreviewFile !== undefined && !isNonEmptyString(record.savedPreviewFile)) return undefined
  if (record.reviewFingerprint !== undefined && typeof record.reviewFingerprint !== 'string') return undefined
  if (record.reviewStages !== undefined && (!Array.isArray(record.reviewStages) || record.reviewStages.some(s => typeof s !== 'string'))) return undefined
  if (record.review !== undefined && (!record.review || typeof record.review !== 'object' || Array.isArray(record.review))) return undefined
  return record as unknown as OrcaTurnContext
}

export function deliveryPhase(): string | undefined {
  const orca = readOrcaTurnContext()
  if (orca) return orca.deliveryPhase
  return process.env[DELIVERY_PHASE_ENV]
}

export function deliveryIdEnv(): string | undefined {
  const orca = readOrcaTurnContext()
  if (orca) return orca.deliveryId
  return process.env[DELIVERY_ID_ENV]
}

export const TASK_IMAGES_ENV = 'AI4KANBAN_TASK_IMAGES'
export const TASK_REQUEST_ENV = 'AI4KANBAN_TASK_REQUEST'
export const CONTEXT_HISTORY_FILE_ENV = 'AI4KANBAN_CONTEXT_HISTORY_FILE'
export const DISCUSSION_ENV = 'WILDCRANE_DISCUSSION'
export const SAVED_PREVIEW_FILE_ENV = 'AI4KANBAN_SAVED_PREVIEW_FILE'
export const REVIEW_FINGERPRINT_ENV = 'AI4KANBAN_REVIEW_FINGERPRINT'

export function savedPreviewFile(): string | undefined {
  const orca = readOrcaTurnContext()
  if (orca) return orca.savedPreviewFile
  return process.env[SAVED_PREVIEW_FILE_ENV]
}

export function taskReviewContext() {
  const orca = readOrcaTurnContext()
  if (orca) {
    if (!orca.review) return undefined
    const state = orca.review
    return {
      review: state,
      assigned: orca.reviewStages,
      fingerprint: orca.reviewFingerprint ?? ('revision' in state ? reviewFingerprint(state) : undefined),
    }
  }
  const { AI4KANBAN_TASK_REVIEW: review, AI4KANBAN_REVIEW_STAGES: assigned } = process.env
  if (!review) return undefined
  const state: TaskReview | AgentReview = JSON.parse(review)
  return {
    review: state,
    assigned: assigned ? JSON.parse(assigned) as string[] : undefined,
    fingerprint: process.env[REVIEW_FINGERPRINT_ENV] ?? ('revision' in state ? reviewFingerprint(state) : undefined),
  }
}

/** The variable a chat turn or an agent test puts on its agent, holding a one-off id: they
 *  have no run id, and it is how a stop finds the commands that agent started (#1302). */
export const STOP_ENV = 'KANBAN_STOP_ID'

/** The variable each CLI puts its own session id in for the commands it runs (#1222). The
 *  board drops them from every agent it spawns, so one never reads a session it inherited. */
export const SESSION_VARS: Record<string, string> = {
  'claude-code': 'CLAUDE_CODE_SESSION_ID',
  codex: 'CODEX_THREAD_ID',
}
