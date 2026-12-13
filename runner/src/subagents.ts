import type { RunEvent } from '../../cli/src/lib/agent/harnesses/shared/events'
import type { Subagents } from './api'

export function trackSubagents(now = Date.now) {
  const items = new Map<string, { title: string; state: 'running' | 'done' | 'failed'; started: number; ms?: number }>()
  return {
    event(e: RunEvent): void {
      if (e.kind === 'tool_call' && e.data.subagent && !items.has(e.data.toolCallId)) {
        items.set(e.data.toolCallId, { title: e.data.title, state: 'running', started: now() })
      }
      if (e.kind !== 'tool_call_update') return
      const item = items.get(e.data.toolCallId)
      if (item?.state === 'running' && (e.data.status === 'completed' || e.data.status === 'failed')) {
        item.state = e.data.status === 'completed' ? 'done' : 'failed'
        item.ms = now() - item.started
      }
    },
    /** Null without a subagent; one still running when the reply ends is stopped. */
    summary(): Subagents | undefined {
      if (!items.size) return undefined
      return {
        before: '',
        items: [...items.values()].map((i) => ({
          title: i.title,
          state: i.state === 'running' ? 'stopped' : i.state,
          duration_ms: i.ms ?? now() - i.started,
        })),
      }
    },
  }
}
