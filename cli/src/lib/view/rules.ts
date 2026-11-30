// The board's judgments about a card, as plain functions over what a reader already has.
//
// Nothing here touches a file or a process, and it imports only its sibling types — which
// is what lets it be copied into the board UI (`scripts/sync-format.mjs` →
// `kanban-ui/lib/format/view/rules.ts`) and run in a browser. A card page decides whether
// to offer Refine, and the refine that follows a run decides which cards it is worth
// starting on, from this one set of rules rather than two that agree until they don't.

import type { Card, CardCreation, OptionsQuestion, Question } from './types'

// ---- a card that is not finished being created -----------------------------

/** Unfinished cards permit explicit discard; live creation permits no removal. */
export function creationRefusal(id: number, creation: CardCreation | undefined | null, what: string, discard = false): string | null {
  if (!creation || (creation.state === 'unfinished' && discard)) return null
  const run = creation.runId.slice(0, 8)
  return creation.state === 'creating'
    ? `#${id} is still being created by run ${run} — \`${what}\` is refused until that run finishes.`
    : `#${id} was never finished being created: run ${run} stopped short. \`${what}\` is refused until ` +
      'that run is picked back up from the board and finishes. Use akb task remove <id> --discard to discard it.'
}

// ---- questions -------------------------------------------------------------

/** True when this question carries choices to tick rather than a box to type in. */
export function hasOptions(q: Question): q is OptionsQuestion {
  return Array.isArray(q.options) && q.options.length > 0
}

// ---- pick order ------------------------------------------------------------
//
export function byDispatchOrder(a: Card, b: Card): number {
  return a.id - b.id
}

// ---- would a refine move this card? ----------------------------------------

// Blocked cards may be refined explicitly but are not followed automatically.
export function canRefine(card: Card): boolean {
  if (card.status !== 'todo') return false
  const { total, done } = card.todos
  if (total > 0 && done === total) return false
  if (card.questions.length > 0 && card.questions.every(q => q.mode === 'confirm' || hasOptions(q))) return false
  return true
}
