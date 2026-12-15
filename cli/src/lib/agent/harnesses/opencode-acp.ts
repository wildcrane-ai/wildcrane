import { setTimeout as delay } from 'node:timers/promises'
import { makeFailure } from '../retry'
import type { ClientTurn } from './shared/client'
import { createEventCollector } from './shared/events'
import { ExecutionError } from './shared/failures'
import { obj, str, type Json } from './shared/json'
import { RpcError } from './shared/rpc'

const QUOTA_ERRORS = new Set([
  'provider.quota', 'provider.free-limit', 'provider.go-limit', 'provider.budget-limit',
  'provider.model-budget-limit', 'provider.chatgpt-limit', 'provider.chatgpt-workspace-limit',
])

function limitCode(name: string, status: unknown): string | undefined {
  if (QUOTA_ERRORS.has(name) || status === 402) return 'quota_exhausted'
  if (name === 'provider.rate-limit' || status === 429) return 'rate_limited'
}

const RETRY = 'opencode/retry'
const CHILD_UPDATE = 'opencode/session/child_update'
// ACP reports child completion but has no completion frame for the parent's automatic follow-up.
const FOLLOW_UP_QUIET_MS = 5_000

export function openCodeUpdates(io: ClientTurn) {
  const children = new Map<string, string>()
  const events = createEventCollector()
  let childEndedAt = 0
  let activityAt = 0
  let retrying = false
  const activity = () => { activityAt = Date.now(); io.activity?.() }
  const clearRetry = () => {
    if (!retrying) return
    retrying = false
    io.event?.({ kind: 'status', data: { state: 'running', source: 'acp' } })
  }
  return {
    diagnose(error: unknown) {
      clearRetry()
      if (!(error instanceof RpcError) || error.code !== -32603) return
      const data = obj(error.data)
      const code = limitCode(str(data.errorName), data.status)
      if (!code) return
      const retryAfterMs = typeof data.retryAfterMs === 'number' && Number.isFinite(data.retryAfterMs) && data.retryAfterMs >= 0
        ? data.retryAfterMs : undefined
      return { error: error.message, failure: makeFailure('runtime', error.message, { code, retryAfterMs }) }
    },
    update(change: Json) {
      const meta = obj(change._meta)
      if (change.sessionUpdate === 'session_info_update' && Object.hasOwn(meta, RETRY)) {
        activity()
        if (meta[RETRY] === null) return clearRetry()
        const error = obj(obj(meta[RETRY]).error)
        retrying = true
        io.event?.({ kind: 'status', data: { state: 'retrying', source: 'acp', code: limitCode(str(error.type), error.status) } })
      } else if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(str(change.sessionUpdate))) {
        activityAt = Date.now()
      }
    },
    notification(method: string, params: Json, sessionId: string) {
      if (method !== CHILD_UPDATE || params.rootSessionId !== sessionId) return
      const id = str(params.childSessionId)
      if (!id) return
      const callId = `opencode-child:${id}`
      const status = str(params.status)
      if (params.type === 'status' && (status === 'created' || status === 'running')) {
        const previous = children.get(id)
        if (previous === status) return
        children.set(id, status)
        if (!previous) events.subagent(callId, str(params.title) || 'Subagent')
        activity()
      } else if (params.type === 'status' && ['completed', 'failed', 'interrupted'].includes(status)) {
        if (children.delete(id)) {
          childEndedAt = Date.now()
          events.toolResult(callId, status === 'completed' ? 'completed' : 'failed', str(obj(params.error).message))
          activity()
        }
      } else if (params.type === 'update' && children.has(id)) {
        const change = obj(params.update)
        if (change.sessionUpdate === 'tool_call' || change.sessionUpdate === 'tool_call_update') events.update(change)
        if (str(obj(change.content).text) || Object.hasOwn(obj(change._meta), RETRY)) activity()
      }
      for (const event of events.events()) io.event?.(event)
    },
    async afterPrompt(done: Json) {
      clearRetry()
      if (done.stopReason !== 'end_turn' || (!children.size && Date.now() - childEndedAt >= FOLLOW_UP_QUIET_MS)) return
      const closed = new AbortController()
      const disconnect = () => closed.abort(new ExecutionError(makeFailure('runtime', 'OpenCode closed the connection during background work.', {
        code: children.size ? 'background_unfinished' : 'connection_lost',
      })))
      io.stdout.once('close', disconnect)
      const signal = AbortSignal.any([closed.signal, ...(io.signal ? [io.signal] : []), ...(io.idleSignal ? [io.idleSignal] : [])])
      try {
        if (io.stdout.destroyed) disconnect()
        activityAt = Date.now()
        while (!io.completed?.() && (children.size || retrying || Date.now() - activityAt < FOLLOW_UP_QUIET_MS)) {
          await delay(250, undefined, { signal }).catch(error => { throw signal.reason ?? error })
        }
      } finally {
        io.stdout.off('close', disconnect)
      }
    },
  }
}
