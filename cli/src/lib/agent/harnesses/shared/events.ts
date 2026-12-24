// A run's structured events (#2059), named after ACP's session updates so every runtime
// reports in one shape: ACP agents hand theirs over as-is, Claude Code and Codex map onto it.
// Messages arrive whole — chunks are held until a tool call, a plan or the turn's end.

import { createHash } from 'node:crypto'
import { obj, str, type Json } from './json'
import type { RetryEventData } from '../../retry'

export const EVENT_KINDS = ['message', 'tool_call', 'tool_call_update', 'plan', 'error', 'log', 'context', 'phase', 'status', 'retry'] as const
export type EventKind = (typeof EVENT_KINDS)[number]

export const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other'] as const
export type ToolKind = (typeof TOOL_KINDS)[number]

export interface PlanEntry {
  content: string
  status: string
  priority?: string
}

export type RunEvent =
  | { kind: 'phase'; data: { phase: import('../../../shared/conversation').ConversationPhase; at: string; contentAt?: string } }
  | { kind: 'status'; data: { state: 'thinking' | 'retrying' | 'running'; source: 'codex' | 'acp' | 'sync'; code?: string } }
  | { kind: 'retry'; data: RetryEventData }
  | { kind: 'message'; data: { text: string } }
  | { kind: 'tool_call'; data: { toolCallId: string; title: string; kind: ToolKind; status: string; target?: string; subagent?: true } }
  | { kind: 'tool_call_update'; data: { toolCallId: string; status: string; result?: string } }
  | { kind: 'plan'; data: { entries: PlanEntry[] } }
  | { kind: 'error'; data: { text: string } }
  | { kind: 'log'; data: { text: string } }
  | { kind: 'context'; data: { used: number; limit: number } }

export function turnSubmitted(event: RunEvent): boolean {
  return event.kind === 'phase' && event.data.phase === 'submitted'
    || event.kind === 'message' && !!event.data.text.trim() || event.kind === 'tool_call' || event.kind === 'plan'
}

export type EventCollector = ReturnType<typeof createEventCollector>

const WRITE_TOOL_KINDS = new Set<ToolKind>(['edit', 'delete', 'move', 'execute'])

export const isPollingTool = (title: string): boolean =>
  /^(?:.*[.:])?(?:command_status|wait(?:_5_seconds|_agent)?|TaskOutput)$/i.test(title.trim())

export const isWaitTool = (title: string): boolean =>
  /^(?:.*[.:])?(?:schedule(?:_?wakeup)?|sleep)$/i.test(title.trim())

export const isNonWritingWaitTool = (title: string, kind?: ToolKind): boolean =>
  isPollingTool(title) || (!kind || !WRITE_TOOL_KINDS.has(kind)) && isWaitTool(title)

export const toolOutput = (text: string): string => text.split(/\r?\n/).map(line => line.trim()).filter(line =>
  line && !/^(?:\[?heartbeat\]?(?:\b|\s|$)|(?:status:\s*)?(?:(?:command|task) (?:is )?(?:still )?running|running|in[_ ]progress|pending)[.!]?$)/i.test(line),
).join('\n')

export function progressSnapshots() {
  const seen = new Set<string>()
  return (key: string, text: string) => {
    if (!text) return false
    const digest = createHash('sha256').update(key).update('\0').update(text).digest('base64')
    if (seen.has(digest)) return false
    seen.add(digest)
    return true
  }
}


const toolKind = (v: unknown): ToolKind => (TOOL_KINDS as readonly string[]).includes(str(v)) ? (v as ToolKind) : 'other'

/** One line, bounded — what a tool call was called on. */
export function targetOf(raw: string): string | undefined {
  const line = raw.split('\n')[0]!.trim()
  if (!line) return undefined
  return line.length > 160 ? `${line.slice(0, 159)}…` : line
}

/** The text of a tool call's ACP `content`: text blocks and diffs, in order. */
function contentText(raw: unknown): string {
  const parts = Array.isArray(raw) ? raw : []
  return parts
    .map((p) => {
      const part = obj(p)
      if (part.type === 'diff') return str(part.path)
      return str(obj(part.content).text) || str(part.text)
    })
    .filter((t) => t.trim())
    .join('\n')
}

// Normalize todo states to ACP plan states.
function statusOf(raw: unknown): string {
  const s = str(raw).toLowerCase()
  if (s.includes('progress')) return 'in_progress'
  if (/complete|done|cancel/.test(s)) return 'completed'
  return 'pending'
}

function entriesOf(raw: unknown): PlanEntry[] {
  return (Array.isArray(raw) ? raw : []).map(obj).flatMap((e) => {
    const content = str(e.content).trim()
    if (!content) return []
    return [{ content, status: statusOf(e.status), ...(str(e.priority) ? { priority: str(e.priority) } : {}) }]
  })
}

// OpenCode's todo tool reports as a plan.
const isTodoCall = (u: Json) => str(u.title) === 'todowrite'

const inputTarget = (input: Json) => str(input.command) || str(input.path) || str(input.filePath)

const targetIn = (u: Json): string | undefined => {
  const locations = Array.isArray(u.locations) ? u.locations : []
  return targetOf(inputTarget(obj(u.rawInput)) || str(obj(locations[0]).path) || '')
}

function toolReady(u: Json, target: string | undefined): boolean {
  if (target || u.status === 'in_progress' || u.status === 'completed' || u.status === 'failed') return true
  const input = obj(u.rawInput)
  const keys = Object.keys(input)
  return keys.length > 0 && !(keys.length === 1 && typeof input.arguments === 'string')
}

export function createEventCollector() {
  let queue: RunEvent[] = []
  let said = ''
  let lastMessage: string | undefined
  let activity = 0
  const fresh = progressSnapshots()
  const polls = new Map<string, string>()
  const todoCalls = new Set<string>()
  // Hold calls until their first update identifies the target.
  const held = new Map<string, Extract<RunEvent, { kind: 'tool_call' }>['data']>()

  const message = (text: string) => {
    text = text.trim()
    if (!text) return
    lastMessage = text
    queue.push({ kind: 'message', data: { text } })
  }
  const close = () => {
    message(said)
    said = ''
  }
  const release = (id: string, update?: Json, target?: string) => {
    const call = held.get(id)
    if (!call) return
    held.delete(id)
    queue.push({ kind: 'tool_call', data: {
      ...call, title: str(update?.title) || call.title, kind: update?.kind ? toolKind(update.kind) : call.kind,
      status: str(update?.status) || call.status, ...(target ? { target } : {}),
    } })
  }

  return {
    activity: () => activity,
    progress: () => { activity++ },
    progressSnapshot(key: string, text: string): void {
      if (fresh(key, toolOutput(text))) activity++
    },
    submitted(): void {
      queue.push({ kind: 'phase', data: { phase: 'submitted', at: new Date().toISOString() } })
    },
    /** One ACP `session/update`'s `update`. Thoughts and housekeeping updates yield nothing. */
    update(raw: unknown): void {
      const u = obj(raw)
      if (u.sessionUpdate === 'agent_message_chunk') {
        const chunk = str(obj(u.content).text)
        if (chunk) activity++
        said += chunk
        return
      }
      // A thought or a housekeeping update between two chunks doesn't end the message.
      if (!['tool_call', 'tool_call_update', 'plan'].includes(str(u.sessionUpdate))) return
      close()
      switch (u.sessionUpdate) {
        case 'tool_call': {
          lastMessage = undefined
          const id = str(u.toolCallId)
          if (isTodoCall(u)) {
            todoCalls.add(id)
            return
          }
          const title = str(u.title)
          if (isPollingTool(title)) polls.set(id, `${title}:${str(obj(u.rawInput).task_id) || str(obj(u.rawInput).CommandId)}`)
          const target = targetIn(u)
          const subagent = u.subagent === true || /^(?:Task|Agent|delegate_task|spawn_agent)$/i.test(str(u.title)) || !!obj(u.rawInput).subagent_type
          const data = { toolCallId: id, title: str(u.title) || 'tool', kind: toolKind(u.kind), status: str(u.status) || 'pending', ...(subagent ? { subagent: true as const } : {}), ...(target ? { target } : {}) }
          if (data.kind !== 'execute' && !subagent && u.rawInput !== undefined && !toolReady(u, target)) held.set(id, data)
          else queue.push({ kind: 'tool_call', data })
          return
        }
        case 'tool_call_update': {
          const id = str(u.toolCallId)
          if (todoCalls.has(id)) {
            const list = obj(u.rawInput).todos
            if (Array.isArray(list)) queue.push({ kind: 'plan', data: { entries: entriesOf(list) } })
            return
          }
          const result = contentText(u.content) || str(obj(u.rawOutput).output) || str(u.rawOutput)
          if (held.has(id)) {
            const target = targetIn(u)
            if (!result && !toolReady(u, target)) return
            release(id, u, target)
          }
          const poll = polls.get(id)
          if (poll && fresh(poll, toolOutput(result))) activity++
          // Progress with nothing new to say is not an event.
          if (!u.status && !result) return
          queue.push({
            kind: 'tool_call_update',
            data: { toolCallId: str(u.toolCallId), status: str(u.status) || 'in_progress', ...(result ? { result } : {}) },
          })
          return
        }
        case 'plan':
          queue.push({ kind: 'plan', data: { entries: entriesOf(u.entries) } })
          return
      }
    },
    /** A whole message, for a source that never sends one in pieces. */
    message(text: string): void {
      close()
      message(text)
    },
    toolCall(toolCallId: string, title: string, kind: ToolKind, target?: string): void {
      close()
      const t = target ? targetOf(target) : undefined
      queue.push({ kind: 'tool_call', data: { toolCallId, title, kind, status: 'in_progress', ...(t ? { target: t } : {}) } })
    },
    /** A subagent the agent started, titled by its task; it ends with its call's `toolResult`. */
    subagent(toolCallId: string, title: string): void {
      close()
      queue.push({ kind: 'tool_call', data: { toolCallId, title: targetOf(title) ?? 'subagent', kind: 'other', status: 'in_progress', subagent: true } })
    },
    toolResult(toolCallId: string, status: 'completed' | 'failed', result: string): void {
      close()
      queue.push({ kind: 'tool_call_update', data: { toolCallId, status, ...(result.trim() ? { result: result.trim() } : {}) } })
    },
    plan(entries: unknown): void {
      close()
      queue.push({ kind: 'plan', data: { entries: entriesOf(entries) } })
    },
    log(text: string): void {
      close()
      if (text.trim()) queue.push({ kind: 'log', data: { text } })
    },
    error(text: string): void {
      close()
      if (text.trim()) queue.push({ kind: 'error', data: { text: text.trim() } })
    },
    /** The turn is over: a half-held message is finished off. */
    end(): string | undefined {
      close()
      for (const id of [...held.keys()]) release(id)
      return lastMessage
    },
    /** What arrived since the last call. */
    events(): RunEvent[] {
      const out = queue
      queue = []
      return out
    },
  }
}

/** An event read back from a file or a wire, or undefined when it is not one. */
export function asEvent(value: unknown): RunEvent | undefined {
  const e = obj(value)
  if (!(EVENT_KINDS as readonly string[]).includes(str(e.kind))) return undefined
  if (!e.data || typeof e.data !== 'object' || Array.isArray(e.data)) return undefined
  return e as unknown as RunEvent
}
