import { obj, str, type Json } from '../shared/json'

export function dshMeta(change: Json): Json {
  return obj(obj(change._meta).dsh)
}

export function dshProgress() {
  const calls = new Set<string>()
  const unmatched: string[] = []
  const lifecycles = new Map<string, string>()
  const active = new Set<string>()
  return (change: Json): Json | undefined => {
    const meta = dshMeta(change)
    const subagent = obj(meta.subagent)
    const id = str(change.toolCallId)
    const lifecycle = meta.event === 'subagent/lifecycle' || id.startsWith('subagent:') && !!subagent.runId
    if (lifecycle) {
      const runId = str(subagent.runId)
      if (!runId) return
      if (subagent.state === 'started') {
        if (lifecycles.has(runId)) return
        // A direct tool call and its child lifecycle share one progress row.
        const call = unmatched.shift()
        lifecycles.set(runId, call ?? 'subagent:' + runId)
        if (call) {
          if (calls.has(call)) active.add(call)
          return
        }
        return { ...change, sessionUpdate: 'tool_call', toolCallId: 'subagent:' + runId,
          title: str(change.title) || 'Subagent ' + str(subagent.childSessionId), status: 'in_progress', subagent: true }
      }
      if (subagent.state === 'finished') {
        const call = lifecycles.get(runId)
        lifecycles.delete(runId)
        if (!call || !call.startsWith('subagent:') && !active.delete(call)) return
        calls.delete(call)
        return { ...change, sessionUpdate: 'tool_call_update', toolCallId: call,
          status: change.status ?? (subagent.stopReason === 'completed' ? 'completed' : 'failed') }
      }
      return
    }
    if (subagent.childSessionId) return
    const delegation = /^(?:subagent|subagent_fork)$/.test(str(change.name)) || /^Subagent(?::|$)/.test(str(change.title))
    if (change.sessionUpdate === 'tool_call' && delegation) {
      if (!calls.has(id)) {
        calls.add(id)
        unmatched.push(id)
      }
      return { ...change, subagent: true }
    }
    if (change.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(str(change.status))) {
      if (active.has(id)) return
      calls.delete(id)
      if (change.status === 'failed') {
        const index = unmatched.indexOf(id)
        if (index !== -1) unmatched.splice(index, 1)
      }
    }
    return change
  }
}
