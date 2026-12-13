import { completedImplementationSession, openQuestions } from './deliveries'
import { PROJECT_CHECKOUT } from './delivery-workspace'
import { readStore } from './store'
import type { AgentRequest } from './types'

/** Advance recorded Studio steps after Implement completes. */
export function nextDeliveryRun(deliveryId?: string): AgentRequest | undefined {
  const store = readStore()
  for (const delivery of store.deliveries) {
    if (deliveryId && delivery.deliveryId !== deliveryId) continue
    if (delivery.status !== 'active' || delivery.cardId === null) continue
    if (openQuestions(delivery.cardId) > 0) continue
    if (store.runs.some((r) => r.deliveryId === delivery.deliveryId && r.status === 'running')) continue
    const last = store.runs.filter((r) => r.deliveryId === delivery.deliveryId && r.action === 'implement').pop()
    const registered = delivery.worktree !== PROJECT_CHECKOUT && delivery.completions?.some(c => c.sessionId === last?.sessionId)
    if (registered && completedImplementationSession(delivery)) {
      return { action: 'implement', id: delivery.cardId, deliveryId: delivery.deliveryId, title: delivery.title,
        session: 'new' }
    }
  }
}
