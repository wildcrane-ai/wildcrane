import { executionOf, WRONG_TASK } from '../cloud/execution'
import { withStore } from './store'
import type { AnswerOutcome, AnswerVerdict, DeliveryRecord } from './types'

/** The conclusions nothing has acted on yet, oldest first. */
export const pendingAnswers = (delivery: DeliveryRecord): AnswerVerdict[] =>
  (delivery.answers ?? []).filter((a) => !a.actedAt)

export const requirementsPending = (delivery: DeliveryRecord): boolean =>
  pendingAnswers(delivery).some((a) => a.outcome === 'changed')

/** Write down what one round of answers concluded. Refused on a delivery that is not in
 *  flight: a conclusion about a build nobody is running would sit unread for good. */
export function recordAnswer(
  deliveryId: string,
  outcome: AnswerOutcome,
  why: string,
): { ok: true } | { ok: false; error: string } {
  const line = why.trim()
  if (!line) return { ok: false, error: 'say in one sentence what the answers did — an unexplained conclusion is not one.' }
  return withStore<{ ok: true } | { ok: false; error: string }>((store) => {
    const delivery = store.deliveries.find((d) => d.deliveryId === deliveryId)
    if (!delivery) return { ok: false, error: `no delivery here answers to "${deliveryId}".` }
    const card = executionOf()?.card
    if (card !== undefined && card !== delivery.cardId) return { ok: false, error: WRONG_TASK }
    if (delivery.status !== 'active') return { ok: false, error: `delivery ${deliveryId} has already ended.` }
    delivery.answers = [...(delivery.answers ?? []), { outcome, why: line, at: Date.now() }]
    return { ok: true }
  })
}
