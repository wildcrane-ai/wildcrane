import { createHash } from 'node:crypto'

import { isFlatReviewPlan, isWaitingReview, reviewAuthorization, type AgentReview, type TaskReview } from '../shared/review-plan'

export type SentContext = Record<string, string>
export type ContextBlock = [key: string, text: string, cleared?: string, identity?: string]

export interface PromptBlock {
  key: string
  text: string
  updated?: string
  cleared?: string
  identity?: string
}

export const contextFingerprint = (text: string) => createHash('sha256').update(text).digest('hex')

export function applyPromptBlocks(
  blocks: readonly PromptBlock[], previous: SentContext | undefined, mode: 'initialize' | 'updates-only' | 'all-changes',
) {
  const sent = { ...previous }
  const parts: string[] = []
  const updatesOnly = mode === 'updates-only'
  const allChanges = mode === 'all-changes'
  for (const { key, text, updated, cleared, identity } of blocks) {
    if (updatesOnly && updated === undefined && cleared === undefined) continue
    const prior = allChanges ? sent[key] : previous?.[key] ?? (key === 'card-path' ? previous?.card : undefined)
    const current = allChanges && previous?.[key] && updated ? updated : text
    const fingerprint = current ? contextFingerprint(identity ?? text) : ''
    if (mode === 'initialize' || prior !== fingerprint) {
      const content = current ? (updatesOnly ? updated : current) : prior && cleared
      if (content) parts.push(content)
    }
    sent[key] = fingerprint
  }
  return { parts, sent }
}

export function contextUpdate(previous: SentContext | undefined, blocks: readonly ContextBlock[]) {
  return applyPromptBlocks(blocks.map(([key, text, cleared, identity]) => ({ key, text, cleared, identity })), previous, 'all-changes')
}

export function studioEntry(id: string, name: string, version: number, action: string): ContextBlock {
  const read = action === 'chat' ? ' before revising a draft'
    : action === 'refine' ? ' before planning' : ' for this task’s Studio instructions'
  return ['studio', 'Studio: ' + name + '. Read `$WILDCRANE_STUDIO_DIR/STUDIO.md`' + read + '.', undefined, JSON.stringify([id, name, version, action])]
}

export function compactReview(review: AgentReview, assigned?: readonly string[]): string {
  if (isFlatReviewPlan(review.plan)) {
    const pending = (review.approvals ?? []).filter(approval => 'preview' in approval)
    return [
      'Review · flat plan',
      ...(review.execution_authorized === undefined ? [] : [review.execution_authorized ? 'Delivery authorized.' : 'Planning only.']),
      'Selected Previews: ' + (review.plan.previews.join(', ') || 'none'),
      ...(review.plan.rule ? ['Review rule: ' + review.plan.rule] : []),
      ...(pending.length ? ['Pending approvals:', ...pending.map(({ preview, stage, question }) =>
        `- ${preview} · ${stage} · ${question}`)] : []),
    ].map(line => line.replace(/[\r\n]+/g, ' ')).join('\n')
  }
  const authorization = reviewAuthorization(review, assigned)
  if (authorization.kind === 'changed') return 'Review · authorization changed. Read the task again.'
  if (!review.stages.length) return 'Review · ' + (authorization.kind === 'plan' ? 'planning only' : 'no extra review')
  const nodePreviews = new Map((review.plan ?? []).map(node => [node.id, node.previews]))
  const starts = new Map(review.approvals?.map(action => [action.stage, 'starts' in action ? action.starts : []]))
  const unlocked = new Set(authorization.kind === 'stages' ? authorization.nodes.map(node => node.id) : [])
  const stages = review.stages.map(stage => {
    const next = starts.get(stage.id)
    const previews = nodePreviews.get(stage.id)
    const previewNote = previews?.length ? ` (previews: ${previews.join(', ')})` : ''
    const status = isWaitingReview(stage.status)
      ? next?.length ? 'waiting for approval to start ' + next.join(', ') : 'waiting for approval'
      : stage.status === 'available' ? unlocked.has(stage.id) ? 'available to start' : 'not dispatched'
      : stage.status === 'running' && assigned && !unlocked.has(stage.id) ? 'running outside this dispatch' : stage.status
    return stage.id + previewNote + ' ' + status
  })
  return ['Review', ...stages].join(' · ')
}

export const configurationBlock = (text: string): ContextBlock => ['config', text, 'Studio configuration cleared.']

export function reviewFingerprint(review: TaskReview): string {
  return contextFingerprint(JSON.stringify([review.revision, review.stages.map(stage => stage.revision), review.execution_authorized]))
}

export function reviewBlock(text: string, fingerprint?: string, previous?: SentContext): ContextBlock {
  return ['review', previous?.review && /^Review ·/.test(text) ? text.replace(/^Review/, 'Review updated') : text,
    'Review context cleared. Read the current task.', text && JSON.stringify([text, fingerprint])]
}
