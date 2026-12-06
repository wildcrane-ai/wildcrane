// Turns `kimi -p --output-format stream-json`'s JSONL into the same readable log the other
// renderers write (#377). Kimi's default print mode streams a transcript styled for a
// terminal, so the harness asks for the JSON rows (see index.ts) and this renders
// them.
//
// Every row is one OpenAI-shaped chat message, and there are three kinds:
//   • `{role:'assistant', content?, tool_calls?}` — one finished block. `content` is
//     something the agent said; `tool_calls` are the calls it made, each with its arguments
//     as a JSON STRING rather than an object.
//   • `{role:'tool', tool_call_id, content}` — what a call returned, in full. Not logged:
//     one Read is a whole file, and the call line above already says what happened.
//   • `{role:'meta', type, …}` — the run about itself. `session.resume_hint` carries the
//     session id, `turn.step.retrying` a provider retry, `system.version` the build.
//
// Thinking, tool progress and Kimi's own "resuming session" notice all go to stderr, which
// the log keeps as it arrives.
//
// The model and the token counts are on none of these rows. They are read off disk instead,
// out of the session Kimi wrote — the one `session.resume_hint` names, or, for a run that
// died before printing it, the newest one opened in this folder since (session.ts).

import { ownUsage, ZERO_USAGE } from '../shared/usage'
import { createEventCollector, type ToolKind } from '../shared/events'
import { argHint, num, obj, str } from '../shared/json'
import { createLineReader, frame, type StreamRenderer } from '../shared/stream'
import { findKimiSession, readKimiRunFacts, type KimiRunFacts } from './session'

// What a call was called on, across the tools Kimi ships: `path` for the file tools,
// `command` for Bash, `pattern` for Grep and Glob, `query`/`url` for the web ones, and
// `prompt`/`prompt_template` for a subagent, which is called on a task rather than a file.
const ARG_KEYS = ['command', 'path', 'pattern', 'query', 'url', 'prompt', 'prompt_template', 'description'] as const

// A call's arguments arrive as a JSON string, so they are parsed before the hint is taken.
function callArgs(raw: unknown): unknown {
  const text = str(raw)
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

const TOOL_KINDS: [RegExp, ToolKind][] = [
  [/read/i, 'read'], [/grep|glob|search/i, 'search'], [/fetch|web/i, 'fetch'], [/bash|shell/i, 'execute'], [/write|edit|replace/i, 'edit'],
]
const kindOf = (name: string): ToolKind => TOOL_KINDS.find(([re]) => re.test(name))?.[1] ?? 'other'

// One `⏺ name(hint)` line per call the agent made.
function toolCalls(row: Record<string, unknown>): string {
  const calls = Array.isArray(row.tool_calls) ? row.tool_calls : []
  return calls
    .map((raw) => {
      const call = obj(raw)
      const fn = obj(call.function)
      const name = str(fn.name) || 'tool'
      return `⏺ ${name}${argHint(callArgs(fn.arguments), ARG_KEYS)}\n`
    })
    .join('')
}

// A provider retry, in the numbers Kimi reports it with. Worth a line: a run that took ten
// minutes because it was retried four times reads exactly like a slow one otherwise, and
// the reason is the answer to why it eventually failed.
function retry(row: Record<string, unknown>): string {
  const why = str(row.error_message) || str(row.error_name) || 'the provider failed'
  const attempt = `${num(row.next_attempt)}/${num(row.max_attempts)}`
  return `[retry ${attempt}] ${why}\n`
}

// How often the session is looked for on disk while a run is going. The runner asks the
// renderer for the model and the resume id on every chunk of output, and a run arrives in
// hundreds of them. A few seconds is late enough to be cheap and early enough that the
// panel names the model while the run is still working.
const LOOK_EVERY_MS = 3_000

export function createKimiStreamRenderer(cwd: string, resumeId?: string): StreamRenderer {
  const before = resumeId ? readKimiRunFacts(resumeId)?.usage : ZERO_USAGE
  // A crashed run's session is looked for among the ones opened SINCE this renderer was
  // built, so it can never settle on the previous run's (session.ts).
  const startedAt = Date.now()
  let final: string | undefined
  let sessionId: string | undefined = resumeId
  let facts: KimiRunFacts | undefined
  let lookedAt = 0
  const events = createEventCollector()
  // `Agent` calls still running; Kimi reports how each ended on its result's `status:` line.
  const subagents = new Set<string>()

  // Look beside the stream for what the stream doesn't say. Kept up the whole run rather
  // than stopped once the model is known: the context reading moves with every model call
  // (#675), so the ring would freeze at the first one. The wait below is what keeps that
  // cheap, and `now` skips it for the last look after a run has ended.
  const look = (now: boolean): void => {
    const at = Date.now()
    if (!now && at - lookedAt < LOOK_EVERY_MS) return
    lookedAt = at
    sessionId ??= findKimiSession(cwd, startedAt)
    if (sessionId) facts = readKimiRunFacts(sessionId) ?? facts
  }

  const renderLine = (line: string): string => {
    if (!line.trim()) return ''
    const row = frame(line)
    // A stray CLI warning, or the usage text Kimi prints when it doesn't know a flag —
    // either way the user needs to read it.
    if (!row) return `${line}\n`
    switch (row.role) {
      case 'assistant': {
        const thought = str(row.reasoning_content)
        if (thought) events.progressSnapshot('reasoning', thought)
        const said = str(row.content).trim()
        // The last thing the agent said is the run's result. The UI leads with it and folds
        // the events away.
        if (said) final = said
        if (said) events.message(said)
        for (const raw of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
          const call = obj(raw)
          const name = str(obj(call.function).name) || 'tool'
          const args = obj(callArgs(obj(call.function).arguments))
          if (name === 'Agent') {
            subagents.add(str(call.id))
            events.subagent(str(call.id), str(args.description) || name)
          } else {
            events.toolCall(str(call.id), name, kindOf(name), ARG_KEYS.map((k) => str(args[k])).find((v) => v.trim()))
          }
        }
        return `${said ? `${said}\n\n` : ''}${toolCalls(row)}`
      }
      case 'meta':
        // `kimi -p` closes by printing the id its own `--session` takes, so a run that got
        // this far is resumable and no folder has to be searched for it.
        if (row.type === 'session.resume_hint') sessionId ??= str(row.session_id).trim() || undefined
        return row.type === 'turn.step.retrying' ? retry(row) : ''
      case 'tool': {
        const id = str(row.tool_call_id)
        const text = str(row.content)
        if (subagents.delete(id)) events.toolResult(id, /^status: completed$/m.test(text) ? 'completed' : 'failed', '')
        else events.toolResult(id, 'completed', text)
        return ''
      }
      default:
        // Anything a newer Kimi adds: noise in a tail.
        return ''
    }
  }

  const lines = createLineReader(renderLine)
  return {
    push: lines.push,
    flush(): string {
      const out = lines.flush()
      // The run is over: the session is complete, and this is the last chance to read it
      // before the record closes.
      look(true)
      return out
    },
    result: () => final,
    events: events.events,
    activity: events.activity,
    usage: () => ownUsage(facts?.usage, before),
    context: () => {
      look(false)
      return facts?.context
    },
    model: () => {
      look(false)
      return facts?.model
    },
    // No cost. Kimi's own output prices nothing, and the board's rate table names no Kimi
    // model — a run on a subscription or a gateway has no published rate to price it at, so
    // it shows a blank rather than a number nobody could stand behind.
    resumeId: () => {
      look(false)
      return sessionId
    },
  }
}
