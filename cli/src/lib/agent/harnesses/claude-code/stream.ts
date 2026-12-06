import { clipDetail, clipSummary, makeFailure, type ExecutionFailure } from '../../retry'
import { providerFailure } from '../shared/failures'
// Turns `claude -p --output-format stream-json`'s NDJSON into a readable log (task #14).
// Claude Code in its default text mode prints nothing until the session ends, so there is
// no live tail to show; the spawn asks for the event stream (see index.ts)
// and this renders each event — the agent's turn text and its tool calls — into log lines
// as they happen. The final `result` event is captured separately: the UI leads with it
// once the session completes and folds the event lines away.

import { createEventCollector, type ToolKind } from '../shared/events'
import { argHint, num, obj, str } from '../shared/json'
import { createLineReader, frame, type StreamRenderer, type StreamTurn } from '../shared/stream'
import type { ContextWindow, TokenUsage } from '../../types'

// The argument a human would recognise a call by, across the tools Claude Code ships.
const ARG_KEYS = ['command', 'file_path', 'path', 'pattern', 'description', 'prompt', 'query', 'url'] as const

const TOOL_KINDS: Record<string, ToolKind> = {
  Read: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit', Bash: 'execute',
  Grep: 'search', Glob: 'search', WebFetch: 'fetch', WebSearch: 'fetch',
}

/** The tools that start a subagent: `Agent`, named `Task` before Claude Code 2.1. */
const SUBAGENT_TOOLS = new Set(['Agent', 'Task'])

function targetOf(input: unknown): string {
  const args = obj(input)
  for (const key of ARG_KEYS) if (str(args[key]).trim()) return str(args[key])
  return ''
}

// A `tool_result`'s content: a string, or text blocks.
function resultText(raw: unknown): string {
  if (typeof raw === 'string') return raw
  return (Array.isArray(raw) ? raw : []).map((b) => str(obj(b).text)).filter(Boolean).join('\n')
}

// The model id an event names, if it names one. Claude Code says it twice over:
// the `system`/`init` banner it opens with carries `model`, and every assistant
// turn repeats it under `message.model`. The banner comes first — which is what
// makes the model showable from the run's first second — and the turn is the
// fallback for output that opens with no banner.
function eventModel(ev: Record<string, unknown>): string | undefined {
  if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string') {
    return ev.model.trim() || undefined
  }
  if (ev.type === 'assistant') {
    const msg = ev.message as { model?: unknown } | undefined
    if (typeof msg?.model === 'string') return msg.model.trim() || undefined
  }
  return undefined
}

// Why a `result` event that says it failed, failed — in Claude Code's own words, tried in
// the order that carries the most meaning. `errors` is the sentence a person can act on
// ("Reached maximum budget ($0.0001)"); `subtype` and `terminal_reason` are its machine
// names, and one of them is always there. Never empty: an error line saying nothing is
// worse than a made-up one.
function whyItFailed(ev: Record<string, unknown>): string {
  const why = failedWith(ev)
  const fix = USER_FIXES.find(([pattern]) => pattern.test(why))?.[1]
  return fix ? `${why}\n${fix}` : why
}

// Failures only the user can clear, and what they do about it.
const USER_FIXES: [RegExp, string][] = [
  [/failed to authenticate|invalid api key|oauth token|please run \/login|not logged in/i, 'Sign in to Claude Code again: run `claude` and enter /login.'],
  [/usage limit|credit balance is too low|quota/i, 'Wait for the usage limit to reset, or add credit, then press Resume.'],
]

function failedWith(ev: Record<string, unknown>): string {
  const errors = Array.isArray(ev.errors) ? ev.errors.map(str).filter(Boolean) : []
  if (errors.length) return errors.join('; ')
  const named = str(ev.subtype) || str(ev.terminal_reason)
  if (named && named !== 'error' && named !== 'success') return named
  return str(ev.result).trim() || 'the agent reported the session failed'
}

// The tool calls the run asked for and didn't get. A run whose every edit was refused reads
// in the log exactly like a run that decided to change nothing, so the denials are named.
function denials(ev: Record<string, unknown>): string {
  const list = Array.isArray(ev.permission_denials) ? ev.permission_denials : []
  const names = [...new Set(list.map((raw) => str(obj(raw).tool_name)).filter(Boolean))]
  if (!names.length) return ''
  return `[refused] ${list.length} tool call${list.length === 1 ? '' : 's'} were not allowed: ${names.join(', ')}\n`
}

// What the model was holding when it answered, off one `assistant` event. Claude Code
// reports that turn's own input in three parts — fresh, written to the cache, read back —
// and together they ARE the prompt it just sent, so the ring reads the sum. The output is
// left out: it is not in the prompt yet, and it will be counted as input on the next call.
function promptSize(raw: unknown): number | undefined {
  const u = obj(raw)
  const size = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens)
  return size > 0 ? size : undefined
}

// The window Claude Code gave the run's model, off a `result` event: `modelUsage` has one
// entry per model, a subagent's too. A CLI that names none leaves it to the catalogue.
function windowOf(raw: unknown, model: string | undefined): number | undefined {
  const entries = obj(raw)
  const names = Object.keys(entries)
  const name = model && names.includes(model) ? model : names.length === 1 ? names[0] : undefined
  return name ? num(obj(entries[name]).contextWindow) || undefined : undefined
}

export function createStreamRenderer(): StreamRenderer {
  let final: string | undefined
  let cost: number | undefined
  let model: string | undefined
  let usage: TokenUsage | undefined
  let context: ContextWindow | undefined
  let limit: number | undefined
  let failure: string | undefined
  let apiFailure: ExecutionFailure | undefined
  let classified: ExecutionFailure | undefined
  let background: number | undefined
  const turns: StreamTurn[] = []
  const backgrounded = new Set<string>()
  const events = createEventCollector()
  const plans = new Set<string>()
  // Subagents by call id, true once ended. A background one ends on its `task_notification`.
  const subagents = new Map<string, boolean>()
  const detached = new Set<string>()
  const taskUsage = new Map<string, { tokens: number; tools: number }>()
  const endSubagent = (id: string, status: 'completed' | 'failed') => {
    if (subagents.get(id) !== false) return
    subagents.set(id, true)
    events.toolResult(id, status, '')
  }

  const renderLine = (line: string): string => {
    if (!line.trim()) return ''
    const ev = frame(line)
    if (!ev) return `${line}\n`
    // Which model is doing the work, taken from the run's own output as it goes.
    // First one wins, so this settles on the opening banner's id and never drifts
    // to whatever a later turn happens to say.
    if (model === undefined) model = eventModel(ev)
    const parent = str(ev.parent_tool_use_id)
    const content = obj(ev.message).content
    const streamEvent = obj(ev.event)
    const delta = obj(streamEvent.delta)
    if (ev.type === 'stream_event' && streamEvent.type === 'content_block_delta'
      && (str(delta.text) || str(delta.thinking) || str(delta.partial_json))) events.progress()
    if (parent) {
      if (['assistant', 'user'].includes(str(ev.type)) && Array.isArray(content)) {
        const useful = content.map(obj).filter(block =>
          !!str(block.text).trim() || !!str(block.thinking).trim() || block.type === 'tool_use'
          || block.type === 'tool_result' && !!resultText(block.content).trim())
        if (useful.length) events.progressSnapshot(parent, JSON.stringify(useful))
      }
      return ''
    }
    switch (ev.type) {
      case 'assistant': {
        apiFailure = typeof ev.error === 'string' ? providerFailure({ type: ev.error }, 'Claude could not complete the request.') : undefined
        const msg = ev.message as { content?: unknown; usage?: unknown } | undefined
        // Every assistant turn carries the prompt it answered. The last one wins: that is
        // what the model is holding now, and a compaction takes it back down.
        const holding = promptSize(msg?.usage)
        if (holding) context = { used: holding }
        const blocks: unknown[] = Array.isArray(msg?.content) ? msg.content : []
        const out: string[] = []
        for (const raw of blocks) {
          const b = raw as Record<string, unknown>
          if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            out.push(`${b.text.trim()}\n\n`)
            events.message(b.text)
          } else if (b?.type === 'thinking' && str(b.thinking).trim()) {
            events.progressSnapshot('thinking', str(b.thinking))
          } else if (b?.type === 'tool_use' && typeof b.name === 'string') {
            out.push(`⏺ ${b.name}${argHint(b.input, ARG_KEYS)}\n`)
            if (SUBAGENT_TOOLS.has(b.name)) {
              const input = obj(b.input)
              subagents.set(str(b.id), false)
              if (input.run_in_background === true) detached.add(str(b.id))
              events.subagent(str(b.id), str(input.description) || str(input.subagent_type) || b.name)
            } else if (b.name === 'TodoWrite') {
              plans.add(str(b.id))
              events.plan(obj(b.input).todos)
            } else {
              events.toolCall(str(b.id), b.name, TOOL_KINDS[b.name] ?? 'other', targetOf(b.input))
            }
          }
        }
        return out.join('')
      }
      case 'user': {
        const content = obj(ev.message).content
        for (const raw of Array.isArray(content) ? content : []) {
          const b = obj(raw)
          if (b.type !== 'tool_result' || plans.has(str(b.tool_use_id))) continue
          if (subagents.has(str(b.tool_use_id))) {
            if (!detached.has(str(b.tool_use_id))) endSubagent(str(b.tool_use_id), b.is_error === true ? 'failed' : 'completed')
            continue
          }
          events.toolResult(str(b.tool_use_id), b.is_error === true ? 'failed' : 'completed', resultText(b.content))
        }
        return ''
      }
      case 'result': {
        // One per turn, and a process reading its turns off stdin takes several (#1540).
        if (typeof ev.result === 'string') final = ev.result
        limit = windowOf(ev.modelUsage, model) ?? limit
        // `total_cost_usd` is claude's own arithmetic — the session's tokens at list
        // prices, worked out locally and running on across turns. A run on a subscription
        // plan still reports one even though nothing was charged for it, which is exactly
        // why the UI calls it an estimate. Only a positive, finite number counts; anything
        // else means the run has no cost to show (task #90).
        if (typeof ev.total_cost_usd === 'number' && Number.isFinite(ev.total_cost_usd) && ev.total_cost_usd >= 0) {
          cost = ev.total_cost_usd
        }
        // The same event carries this turn's token counts. All-zero counts read as
        // "reported nothing" — no numbers over four zeros. The run's are the turns' sum.
        const turnUsage = usageOf(ev.usage)
        if (turnUsage) usage = usage ? addUsage(usage, turnUsage) : turnUsage
        // The one thing on this stream the exit code doesn't already say. `claude -p` exits
        // 0 on a result that failed — a budget it ran out of, a limit it hit — so without
        // this the run closes as done, the card advances, and the refinements behind it
        // fire on work that never happened. Every other agent the board runs exits non-zero
        // for the same thing, which is why only this renderer reports one. The last turn's
        // verdict is the run's.
        failure = ev.is_error === true ? whyItFailed(ev) : undefined
        classified = failure
          ? ev.subtype === 'error_max_structured_output_retries'
            ? makeFailure('validation', failure, { code: 'validation_failed', detail: failure })
            : (() => {
                const base = apiFailure ?? providerFailure(ev.error, failure, failure)
                const summary = clipSummary(failure)
                const detail = clipDetail(failure)
                return { ...base, summary, ...(detail && detail !== summary ? { detail } : {}) }
              })()
          : undefined
        apiFailure = undefined
        if (failure) events.error(failure)
        turns.push({
          ...(typeof ev.result === 'string' ? { result: ev.result } : {}),
          ...(failure ? { failure } : {}),
          ...(cost !== undefined ? { costUsd: cost } : {}),
          ...(turnUsage ? { usage: turnUsage } : {}),
          background: background ?? 0,
        })
        return failure ? `${denials(ev)}[error] ${failure}\n` : denials(ev)
      }
      case 'system':
        // The whole list every time, so its length is the count (#1540).
        if (ev.subtype === 'background_tasks_changed' && Array.isArray(ev.tasks)) background = ev.tasks.length
        if (ev.subtype === 'task_started' && ev.is_backgrounded === true) backgrounded.add(str(ev.task_id))
        if (ev.subtype === 'task_notification' && subagents.has(str(ev.tool_use_id))) {
          endSubagent(str(ev.tool_use_id), str(ev.status) === 'completed' ? 'completed' : 'failed')
        }
        const task = str(ev.task_id)
        if (ev.subtype === 'task_progress' && task) {
          const usage = obj(ev.usage)
          const previous = taskUsage.get(task) ?? { tokens: 0, tools: 0 }
          const tokens = Math.max(previous.tokens, Number(usage.total_tokens) || 0)
          const tools = Math.max(previous.tools, Number(usage.tool_uses) || 0)
          if (tokens > previous.tokens || tools > previous.tools) {
            taskUsage.set(task, { tokens, tools })
            events.progress()
          }
        }
        if (ev.subtype === 'task_notification' && backgrounded.delete(task)) {
          events.progress()
          if (str(ev.summary)) return `⏺ ${str(ev.summary)}\n`
        }
        return ''
      default:
        // system/init banners and tool results are noise in a tail.
        return ''
    }
  }

  return {
    ...createLineReader(renderLine),
    result: () => final,
    costUsd: () => cost,
    usage: () => usage,
    context: () => (context && limit ? { ...context, limit } : context),
    model: () => model,
    failure: () => failure,
    executionFailure: () => classified,
    background: () => background,
    turns: () => turns,
    events: events.events,
    activity: events.activity,
  }
}

function usageOf(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const parsed: TokenUsage = {
    input: num(u.input_tokens),
    cacheCreation: num(u.cache_creation_input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    output: num(u.output_tokens),
  }
  return parsed.input + parsed.cacheCreation + parsed.cacheRead + parsed.output > 0 ? parsed : undefined
}

const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input,
  cacheCreation: a.cacheCreation + b.cacheCreation,
  cacheRead: a.cacheRead + b.cacheRead,
  output: a.output + b.output,
})
