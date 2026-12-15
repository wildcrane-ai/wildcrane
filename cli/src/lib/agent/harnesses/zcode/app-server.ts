import { ExecutionError, executionFailure, providerFailure, sessionMissingMessage } from '../shared/failures'
import { isSessionMissingFailure, makeFailure, type ExecutionFailure } from '../../retry'
import { ownUsage, ZERO_USAGE } from '../shared/usage'
// The board's side of the ZCode Protocol (#258).
//
// ZCode holds a conversation over `zcode app-server`'s own stdin and stdout, in JSON lines
// of its own shape: a request is `{id, method, params}`, an answer `{id, result}` or
// `{id, error}`, and anything with a method and no id is a notification. There is no
// `jsonrpc` field — the server rejects a message that carries one, which is the one thing
// wire/rpc.ts is told about a dialect. The methods, the session lifecycle and the events
// below are ZCode's alone.
//
// We open a session, subscribe to its events, and send the prompt. `session/send` answers
// the moment the prompt is accepted, not when the work is done: the turn ends on a
// `turn.completed` or `turn.failed` event, and everything in between — the agent's text,
// its thinking, each tool call — arrives as `session/event` notifications. The command
// itself keeps running until the runner ends it.
//
// This is ZCode's client and only ZCode's. What it deliberately does NOT know is runs,
// cards, or logs — it is handed pipes and hands back text (wire/client.ts).
//
// Proved by hand against `zcode` 0.16.3 (zcode-app-cli 3.7.7-14) on 2026-08-21 and again
// against 0.16.5 (3.10.1-17) on 2026-08-31, that time through a real turn on a Coding Plan
// key: the session lifecycle, the event stream, the two questions the server asks back, and
// the shape of a failed turn. The two releases stream a turn differently — see below.

import fs from 'node:fs'
import path from 'node:path'
import { imageMime } from '../../../shared/reply-parts'
import { attachmentPaths } from '../../pictures'
import { createEventCollector } from '../shared/events'

import { hint, num, obj, str, type Json } from '../shared/json'
import { connect, RpcError, type Rpc } from '../shared/rpc'
import { createTail, type Tail } from '../shared/tail'
import type { ClientTurn, RunClient, TurnEnd } from '../shared/client'
import type { ContextWindow, TokenUsage } from '../../types'
import type { ModelChoice, ReasoningChoice } from '../models'

// What a tool call was called on, out of whichever field its input names it in. ZCode's
// tools take a path, a command, a pattern or a URL, and its own permission checks read the
// same list in the same order.
function whereHint(input: unknown, title: string): string {
  const named = obj(input)
  for (const key of ['command', 'file_path', 'path', 'url', 'pattern']) {
    const value = str(named[key]).trim()
    if (value && !title.includes(value)) return hint(value)
  }
  return ''
}

// The agent's own token counts, out of either place it reports them: the turn's own
// `turn.completed`, and `session/usage` — which counts the whole session, so a run that
// carried an earlier conversation on reports what that conversation has used. The two spell
// the cache-write count differently. Never numbers the board added up itself.
function usageOf(value: Json): TokenUsage | undefined {
  const counts: TokenUsage = {
    input: num(value.inputTokens),
    cacheCreation: num(value.cacheCreationTokens) || num(value.cacheWriteTokens),
    cacheRead: num(value.cacheReadTokens),
    output: num(value.outputTokens),
  }
  const sum = counts.input + counts.cacheCreation + counts.cacheRead + counts.output
  return sum > 0 ? counts : undefined
}

// Why a turn that didn't simply finish stopped, in plain words. `success` is the one that
// means it worked; the rest are the agent saying it gave up, and the run failed.
const STOPPED: Record<string, string> = {
  cancelled: 'the turn was cancelled',
  error_max_turns: 'the agent hit its own limit on steps in one turn',
  error_max_budget: 'the agent ran out of the budget set for this turn',
  error_max_tool_calls: 'the agent hit its own limit on tool calls in one turn',
  error_during_execution: 'the agent stopped part-way through',
}

// The model a session is on, as `provider/model` — the form ZCode itself prints and the
// form its own `--resume` output uses.
function modelOf(ref: unknown): string {
  const model = obj(ref)
  const id = str(model.modelId)
  if (!id) return ''
  const provider = str(model.providerId)
  return provider ? `${provider}/${id}` : id
}

// ---- what a turn is made of ------------------------------------------------

// ZCode has said a turn two ways across releases, and a build sends one or the other:
//
//   • PARTS (through 0.16.3) — a part is started or upserted with its whole text so far,
//     and a delta appends to one. Both carry the same text, so a log written from one
//     alone is either doubled or empty.
//   • STREAMING (0.16.5) — `model.streaming` deltas for the agent's words and its
//     thinking, `tool_call` for a call once its arguments are whole, and the call's
//     outcome on separate `tool.updated` events. No parts at all, under either delivery
//     kind.
//
// Both are handled, because neither is a version the board can insist on. For parts the
// log keeps what it has already written for each one and only ever appends what is new: a
// delta appends; an upsert whose text continues what we have appends the rest of it; an
// upsert that rewrites a part from the start is the agent replacing its own words, and only
// the new tail is worth a log line.
function createParts(tail: Tail, activity: () => void) {
  const written = new Map<string, string>()
  const tools = new Set<string>()
  // What each call was named, kept because the event carrying its result names only the id.
  const named = new Map<string, string>()
  let textPart = ''
  const textTo = (partId: string, text: string) => {
    if (partId && textPart && textPart !== partId) tail.end()
    textPart = partId
    tail.text(text)
  }

  const say = (partId: string, kind: string, text: string) => {
    const before = written.get(partId) ?? ''
    const fresh = text.startsWith(before) ? text.slice(before.length) : text
    if (!fresh) return
    written.set(partId, text)
    activity()
    if (kind === 'reasoning' || kind === 'thought') tail.thought(fresh)
    else textTo(partId, fresh)
  }

  return {
    /** A whole part, as `part.started` or `part.upserted` sends it. */
    upsert(raw: unknown) {
      const part = obj(raw)
      const type = str(part.type)
      const partId = str(part.partId)
      if (type === 'text' || type === 'reasoning' || type === 'thought') {
        if (partId) say(partId, type, str(part.text))
        else if (str(part.text)) { activity(); textTo('', str(part.text)) }
        return
      }
      if (type !== 'tool') return
      // One line per call, when it starts. A call that ends badly gets a second line and
      // nothing else does — the rest is progress on one already in the log.
      const state = obj(part.state)
      const callId = str(part.callId) || partId
      const title = str(state.title) || str(part.tool) || 'tool'
      if (callId && !tools.has(callId)) {
        tools.add(callId)
        tail.line(`⏺ ${title}${whereHint(state.input, title)}`)
      }
      if (str(state.status) === 'error') {
        const why = str(state.error).trim()
        tail.line(`[error] ${title} failed${why ? `: ${why}` : ''}`)
      }
    },
    /** A piece of one part, as `part.delta` sends it. */
    delta(event: Json) {
      const field = str(event.field) || 'text'
      // `input` and `output` are a tool call's arguments and result being streamed. The
      // call already has its line; its arguments are not the agent talking.
      if (field !== 'text' && field !== 'reasoning') return
      const partId = str(event.partId)
      const delta = str(event.delta)
      if (!delta) return
      written.set(partId, (written.get(partId) ?? '') + delta)
      activity()
      if (field === 'reasoning') tail.thought(delta)
      else textTo(partId, delta)
    },
    /** A piece of the turn, as `model.streaming` sends it. */
    streaming(payload: Json) {
      const kind = str(payload.kind)
      const delta = str(payload.delta)
      if (delta && (kind === 'text_delta' || kind === 'reasoning_delta')) {
        activity()
        return kind === 'text_delta' ? tail.text(delta) : tail.thought(delta)
      }
      // `tool_input_start`, `tool_input_delta` and `tool_input_end` are one call's
      // arguments being spelled out; `tool_call` is the same call with them all in.
      if (kind !== 'tool_call') return
      const callId = str(payload.toolCallId)
      const name = str(payload.toolName) || 'tool'
      named.set(callId, name)
      if (callId && tools.has(callId)) return
      tools.add(callId)
      tail.line(`⏺ ${name}${whereHint(payload.input, name)}`)
    },
    /** How a call went, as `tool.updated` sends it. `scheduled`, `started`, `result` and
     *  `batch` are progress on a call that already has its line; only `error` is worth a
     *  second one. */
    toolUpdate(payload: Json) {
      if (str(payload.kind) !== 'error') return
      const name = named.get(str(payload.toolCallId)) ?? 'tool'
      const why = str(obj(payload.error).message).split('\n')[0]!.trim()
      tail.line(`[error] ${name} failed${why ? `: ${why.slice(0, 200)}` : ''}`)
    },
  }
}

// ---- one turn --------------------------------------------------------------

export interface ZcodeOptions {
  /** The model to work with, chosen on the session once it is open. Empty leaves ZCode on
   *  the model its own settings name. */
  model?: string
  reasoning?: string
  forkSource?: string
}

/** A client for `zcode app-server`. */
export function createZcodeClient(options: ZcodeOptions = {}): RunClient {
  return { structured: true, turn: (io) => oneTurn(io, options) }
}

// What a board run may do, said once as the session opens.
//
// `yolo` is ZCode's own answer for a run with nobody at the keyboard — it is what its CLI
// uses for `--prompt`, and the board makes the same choice it made for Cursor's `--force`:
// a headless run that stops to ask is a run that ends having changed nothing, because
// ZCode's answer to an unanswered question is to refuse. ZCode ships no sandbox, so unlike
// Codex and dsh there is no preset that means "inside this project and no further" — this
// is the connector's own line in the guide, not a fence the board can draw.
//
// The questions are still answered, in `decide` below: a rule in the user's own config, or
// a mode a hand-written command picked, can still make something ask, and a question left
// unanswered stops the run dead.
const MODE = 'yolo'

// What the server asks the client about the machine it is running on, answered the way an
// unattended run wants it.
//
// `memoryEnabled` is off: a board run works in the project and writes what it decided onto
// the card, and a memory store outside the repo is somewhere the user can't see it.
// `askUserQuestionAutoResolutionEnabled` is on so the agent answers its own questions
// rather than putting them to a client that has no one to ask.
const RUNTIME_PREFERENCES = {
  nativeSearchEnhancementsEnabled: true,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: true,
  modelContextBudgetStrategy: 'preflight-v1',
}

function createSession(rpc: Rpc, cwd: string, persistence: 'immediate' | 'deferred'): Promise<Json> {
  const workspacePath = path.resolve(cwd)
  return rpc.call('session/create', {
    workspace: { workspacePath, workspaceKey: workspacePath },
    mode: MODE, persistence, titleGenerationEnabled: false,
  })
}

const FORK_UNAVAILABLE = 'zcode_fork_unavailable'

function forkTarget(events: unknown, messages: unknown): string | undefined {
  if (!Array.isArray(events) || !Array.isArray(messages)) return
  const history = messages.map(message => obj(obj(message).info))
  const positions = new Map(history.map((message, index) => [str(message.id), index]))
  if (positions.has('') || positions.size !== history.length) return
  const checkpoints = events.map(obj).filter(event => {
    const { scope } = obj(event.payload)
    return event.type === 'checkpoint.created' && (scope === 'workspace' || scope === 'both')
  })
  const latest = checkpoints.sort((a, b) => num(b.seq) - num(a.seq)).find(event => {
    const index = positions.get(str(obj(event.payload).toolMessageId))
    const tool = index === undefined ? undefined : history[index]
    return tool?.role === 'assistant' && !!str(tool.parentID)
  })
  if (!latest) return
  const target = str(obj(latest.payload).toolMessageId)
  const index = positions.get(target)!
  const parent = history[index]!.parentID
  let cut = index + 1
  while (history[cut]?.role === 'assistant' && history[cut]?.parentID === parent) cut++

  // ZCode restores files for checkpoints linked only to messages beyond the cut.
  const wouldRestore = checkpoints.some(event => {
    const { messageId, targetMessageId, toolMessageId } = obj(event.payload)
    const related = [messageId, targetMessageId, toolMessageId].map(id => positions.get(str(id)))
    return related.some(i => i !== undefined && i >= cut) && !related.some(i => i !== undefined && i < cut)
  })
  return wouldRestore ? undefined : target
}

async function resumeSession(rpc: Rpc, sessionId: string, workspace: Json): Promise<Json> {
  try {
    return await rpc.call('session/resume', { sessionId, workspace })
  } catch (error) {
    if (!(error instanceof RpcError)) throw error
    const failure = providerFailure(error.data, error.message)
    throw new ExecutionError(failure.code === 'provider_failed' && sessionMissingMessage(error.message)
      ? { ...failure, code: 'session_not_found' }
      : failure)
  }
}

async function forkSession(rpc: Rpc, source: string, workspace: Json, io: ClientTurn): Promise<{ sessionId: string; opened: Json }> {
  const unavailable = (summary: string) => new ExecutionError(makeFailure('runtime', summary, { code: FORK_UNAVAILABLE }))
  try {
    const origin = await resumeSession(rpc, source, workspace).catch(error => {
      if (error instanceof ExecutionError && isSessionMissingFailure(error.failure)) throw unavailable(error.message)
      throw error
    })
    const events = await rpc.call('session/events', { sessionId: source })
    const messages = await rpc.call('session/messages', { sessionId: source })
    const messageId = forkTarget(events.events, messages.messages)
    if (!messageId) throw unavailable('ZCode has no safe workspace checkpoint to fork.')
    io.signal?.throwIfAborted()
    io.idleSignal?.throwIfAborted()
    const revision = obj(origin.runtime).stateRevision
    const forked = await rpc.call('session/fork', {
      sessionId: source, target: { kind: 'message', messageId },
      ...(typeof revision === 'number' ? { expectedRevision: revision } : {}),
    })
    const sessionId = str(forked.forkedSessionId).trim()
    if (!sessionId || sessionId === source.trim()) {
      throw new ExecutionError(makeFailure('runtime', 'ZCode session/fork did not return a distinct session ID.', { code: 'zcode_fork_invalid' }))
    }
    return { sessionId, opened: obj(forked.snapshot) }
  } catch (error) {
    if (error instanceof RpcError && error.code === -32601) throw unavailable(error.message)
    throw error
  }
}

function available(settings: Json, key: string): unknown[] {
  const list = obj(settings[key]).available
  return Array.isArray(list) ? list : []
}

function reasoningChoices(list: unknown): ReasoningChoice[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  return list.map(obj).flatMap(({ value, label }) => {
    if (typeof value !== 'string' || !value || seen.has(value)) return []
    seen.add(value)
    return [{ value, label: str(label) || value }]
  })
}

/** Read the effective model catalog without submitting a turn or saving a session. */
export async function readZcodeModels(stdout: ClientTurn['stdout'], stdin: ClientTurn['stdin'], cwd: string): Promise<ModelChoice[]> {
  const rpc = connect(stdout, stdin, (msg) => {
    if (msg.id === undefined) return
    if (msg.method === 'session/requestRuntimePreferences') {
      rpc.reply(msg.id, { ...RUNTIME_PREFERENCES, nativeSearchEnhancementsEnabled: false, askUserQuestionAutoResolutionEnabled: false })
    } else rpc.refuse(msg.id, 'Unavailable during model discovery.')
  }, { stringIds: true })
  const opened = await createSession(rpc, cwd, 'deferred')
  const sessionId = str(obj(opened.session).sessionId)
  if (!sessionId) return []
  try {
    return available(obj(opened.settings), 'model').map(obj).flatMap((entry) => {
      const ref = obj(entry.ref)
      const id = modelOf(ref)
      if (!str(ref.providerId) || !id) return []
      const name = `${str(entry.label) || str(ref.modelId)} · ${str(entry.providerLabel) || str(ref.providerId)}`
      const reasoning = reasoningChoices(obj(entry.reasoning).levels)
      return [{ id, name, ...(reasoning.length ? { reasoning } : {}) }]
    })
  } finally {
    await rpc.call('session/close', { sessionId }).catch(() => {})
  }
}

async function configureModel(rpc: Rpc, sessionId: string, opened: Json, options: ZcodeOptions, io: ClientTurn): Promise<string> {
  const current = obj(obj(opened.session).model)
  let model = modelOf(current)
  let settings = obj(opened.settings)
  if (options.model) {
    const slash = options.model.indexOf('/')
    const wanted = slash < 0
      ? { providerId: str(current.providerId) || 'zai', modelId: options.model }
      : { providerId: options.model.slice(0, slash), modelId: options.model.slice(slash + 1) }
    if (model !== modelOf(wanted)) {
      const candidate = available(settings, 'model').map(obj).find(entry => modelOf(entry.ref) === modelOf(wanted))
      const defaultLevel = str(obj(candidate?.reasoning).defaultLevel)
      const changed = await rpc.call('session/setModel', {
        sessionId,
        model: { ...wanted, ...(defaultLevel ? { options: { reasoningLevel: defaultLevel } } : {}) },
      })
      model = modelOf(obj(changed.session).model) || modelOf(wanted)
      settings = obj(changed.settings)
    }
  }
  const thoughtLevel = options.reasoning
  if (!thoughtLevel || io.signal?.aborted) return model

  const warn = () => note(io, `[board] ZCode reasoning level ${JSON.stringify(thoughtLevel)} did not take effect on ${model || 'this session'}; using the session's native setting.\n`)
  if (!reasoningChoices(available(settings, 'thoughtLevel')).some(choice => choice.value === thoughtLevel)) {
    warn()
    return model
  }
  try {
    const changed = await rpc.call('session/setThoughtLevel', { sessionId, thoughtLevel })
    if (obj(obj(changed.settings).thoughtLevel).current !== thoughtLevel) warn()
  } catch (error) {
    if (!(error instanceof RpcError) || (error.code !== -32601 && !/^Unsupported reasoning effort:/i.test(error.message))) throw error
    warn()
  }
  return model
}

// A run with no key stops on ZCode's own message, and that message names the provider
// ZCode's config points at rather than anything the user picked — so it reads as a board
// fault. The board answers with where the key goes, under the error and nowhere else: on
// any other failure the same line would point a wrong model id at the key box.
const MISSING_KEY = /missing an API key/i

function note(io: ClientTurn, text: string): void {
  io.log(text)
  io.event?.({ kind: 'log', data: { text } })
}

function stopped(io: ClientTurn, why: string): void {
  io.log(`[error] ${why}\n`)
  io.event?.({ kind: 'error', data: { text: why } })
  if (MISSING_KEY.test(why)) {
    note(io, "[board] paste a Z.AI or BigModel Coding Plan key into ZCode's key box in Configuration.\n")
  }
}

/** How the session said the turn ended, and what it said on the way out. */
interface TurnStop {
  ok: boolean
  error?: string
  failure?: ExecutionFailure
  /** The agent's closing message, as the ending event repeats it. */
  response?: string
  /** What this turn used, when the ending event counted it. */
  usage?: TokenUsage
}

function rejectsAttachments(error: unknown): boolean {
  return error instanceof RpcError && error.code === -32602
    && /^(?:Invalid params(?: — \(root\))?: )?(?:Unrecognized|Unknown|Unexpected|Unsupported) (?:key(?:\(s\))?(?: in object)?|field|property|parameter):? ["']?attachments["']?\.?(?:$|: \[)/i.test(error.message)
}

async function oneTurn(io: ClientTurn, options: ZcodeOptions): Promise<TurnEnd> {
  let toolAfterMessage = false
  const tail = createTail(io.log, text => {
    toolAfterMessage = false
    io.event?.({ kind: 'message', data: { text } })
  })
  const parts = createParts(tail, () => io.activity?.())
  const activityEvents = createEventCollector()
  const activeCalls = new Set<string>()
  // Nothing reaches the log until the prompt goes out. Opening a session is bookkeeping,
  // and re-opening one replays the conversation it already holds — neither is this run's
  // work, and both would bury it.
  let live = false
  let sessionId = ''
  let resolve!: (end: TurnStop) => void
  const finished = new Promise<TurnStop>((done) => {
    resolve = done
  })
  const ended = (end: TurnStop) => {
    live = false
    resolve(end)
  }
  const cancelled = () => {
    const response = tail.end()
    ended({ ok: false, error: 'Execution stopped.', response })
  }
  io.signal?.addEventListener('abort', cancelled, { once: true })

  const rpc = connect(
    io.stdout,
    io.stdin,
    (msg) => {
      if (msg.method === 'session/event') {
        const envelope = obj(msg.params)
        if (str(envelope.sessionId) === sessionId) {
          if (live) {
            const payload = obj(envelope.payload)
            const part = obj(payload.part)
            const state = obj(part.state)
            const type = str(envelope.type)
            // Close the preceding message before reporting the call that followed it.
            event(envelope, parts, ended)
            const id = str(payload.toolCallId) || str(part.callId) || str(part.partId)
            const name = str(payload.toolName) || str(part.tool) || str(state.title)
            if (id && name && !activeCalls.has(id)) {
              activeCalls.add(id)
              toolAfterMessage = true
              if (/^(?:Task|Agent|delegate_task|spawn_agent)$/i.test(name)) activityEvents.subagent(id, name)
              else activityEvents.toolCall(id, name, /^(?:bash|shell|execute|run_command|terminal)$/i.test(name) ? 'execute' : 'other')
            }
            const status = str(state.status) || str(payload.kind)
            const output = str(state.output) || str(payload.output)
            if (type === 'part.delta' && payload.field === 'output') {
              const before = activityEvents.activity()
              activityEvents.progressSnapshot(id || str(payload.partId), str(payload.delta))
              if (activityEvents.activity() > before) io.activity?.()
            }
            if (id && ['completed', 'error', 'result'].includes(status)) {
              activityEvents.toolResult(id, status === 'error' ? 'failed' : 'completed', output)
            } else if (id && output) {
              activityEvents.update({ sessionUpdate: 'tool_call_update', toolCallId: id,
                content: [{ type: 'content', content: { text: output } }] })
            }
            for (const e of activityEvents.events()) io.event?.(e)
          }
        }
        return
      }
      if (msg.id === undefined) return // a notification we have nothing to do about
      if (msg.method === 'session/requestRuntimePreferences') {
        rpc.reply(msg.id, RUNTIME_PREFERENCES)
        return
      }
      if (msg.method === 'interaction/requestPermission') {
        rpc.reply(msg.id, decide(obj(msg.params), tail))
        return
      }
      if (msg.method === 'interaction/requestUserInput') {
        // A run has nobody to ask. Declining lets the agent carry on with what it knows;
        // leaving it unanswered would hold the turn open until the runner killed it.
        tail.line('[refused] the agent asked the user a question — a run has nobody to ask')
        rpc.reply(msg.id, { action: 'decline', reason: 'this board run has no one at the keyboard' })
        return
      }
      if (msg.method === 'interaction/requestProviderRuntimeHeaders') {
        // Z.AI's Start plans want headers only the desktop app can mint. Saying so ends the
        // run with a reason; claiming we applied them would fail at the provider instead.
        rpc.reply(msg.id, {
          headersApplied: false,
          errorMessage: 'This plan needs headers only ZCode Desktop can supply. Sign in to a Coding Plan instead.',
        })
        return
      }
      // Everything else is something we never said we could do. Answering keeps the server
      // moving; leaving it unanswered would hang the run.
      rpc.refuse(msg.id, `the board's ZCode client doesn't do ${msg.method}`)
    },
    { stringIds: true },
  )

  try {
    const workspacePath = path.resolve(io.cwd)
    const workspace = { workspacePath, workspaceKey: workspacePath }

    let opened: Json
    if (io.resumeId) {
      sessionId = io.resumeId
      opened = await resumeSession(rpc, sessionId, workspace)
    } else if (options.forkSource) {
      ({ sessionId, opened } = await forkSession(rpc, options.forkSource, workspace, io))
    } else {
      opened = await createSession(rpc, workspacePath, 'immediate')
      sessionId = str(obj(opened.session).sessionId)
      if (!sessionId) throw new Error('the agent opened a session without giving it an id')
    }

    const model = await configureModel(rpc, sessionId, opened, options, io)
    if (model) io.gotModel(model)

    // From here the session's events arrive as notifications. `afterSeq` is left out on
    // purpose: this run's work is what belongs in its log, not what an earlier one did.
    await rpc.call('session/subscribe', {
      sessionId,
      deliveryKind: 'desktop-continuous',
      includeSnapshot: false,
    })

    const before = io.resumeId || options.forkSource ? await tokensOf(rpc, sessionId) : ZERO_USAGE
    const files = io.imageFiles ?? []
    const attachments: Json[] = []
    const pathFiles: string[] = []
    for (const file of files) {
      const bytes = fs.readFileSync(file)
      const mimeType = imageMime(bytes)
      if (mimeType) attachments.push({ kind: 'image', filename: path.basename(file), mimeType, dataBase64: bytes.toString('base64') })
      else pathFiles.push(file)
    }

    if (io.signal?.aborted) return { ok: false, error: 'Execution stopped.' }
    // A fresh ZCode session has no saved history until its first send.
    if (!io.resumeId) io.gotResumeId(sessionId)
    live = true
    io.event?.({ kind: 'phase', data: { phase: 'submitted', at: new Date().toISOString() } })
    const accepted = await rpc.call('session/send', {
      sessionId,
      content: io.prompt + attachmentPaths(pathFiles),
      ...(attachments.length ? { attachments } : {}),
    }).catch(error => {
      if (io.signal?.aborted || !attachments.length || !rejectsAttachments(error)) throw error
      return rpc.call('session/send', { sessionId, content: io.prompt + attachmentPaths(files) })
    })
    if (accepted.accepted === false) throw new Error('the agent would not take the prompt')

    // `session/send` answers as soon as the prompt is accepted. The turn is over when the
    // session says so, or when the connection goes away under it.
    const done = await finished
    const lastMessage = tail.end()
    const result = done.response?.trim() || (toolAfterMessage ? undefined : lastMessage)
    const usage = done.usage ?? ownUsage(await tokensOf(rpc, sessionId), before)
    const context = await contextOf(rpc, sessionId)
    if (!done.ok) {
      const why = done.error ?? 'the agent stopped without saying why'
      stopped(io, why)
      return { ok: false, result, error: why, failure: done.failure, usage, context }
    }
    return { ok: true, result, usage, context }
  } catch (e) {
    // Whatever went wrong is the agent's own message — a key it wouldn't take, a model it
    // doesn't have, a connection that went away mid-turn. It goes into the log where the
    // user reads it, and nothing is added on top of it but the missing-key line.
    const error = e instanceof Error ? e.message : String(e)
    const result = tail.end()
    const failure = e instanceof RpcError ? providerFailure(e.data, e.message) : executionFailure(e)
    if (failure.code === FORK_UNAVAILABLE && !live && !io.signal?.aborted && !io.idleSignal?.aborted) {
      return { ok: false, error, failure, canFallback: true }
    }
    stopped(io, error)
    return { ok: false, result, error, failure }
  } finally {
    io.signal?.removeEventListener('abort', cancelled)
  }
}

// What the turn used, asked for once it is over. ZCode carries no price — a Coding Plan is
// a quota rather than a per-token bill — so this is tokens and nothing else, and a run
// whose counts never arrive shows blanks rather than a number the board made up.
async function tokensOf(rpc: Rpc, sessionId: string): Promise<TokenUsage | undefined> {
  try {
    const usage = await rpc.call('session/usage', { sessionId })
    return usageOf(usage) ?? (usage.totalTokens === 0 ? ZERO_USAGE : undefined)
  } catch {
    return undefined
  }
}

// How full the window is, asked for once the turn is over (#675). ZCode keeps the count on
// the session itself — replaced by every model call and taken back down by a compaction —
// alongside the window it is counted against, so both halves of the ring are its own and
// the catalogue is never asked.
//
// Neither `turn.completed` nor `session/usage` answers this: both add up what was SPENT
// across every call, and a sum is not a prompt. `messageLimit` is what keeps the answer
// small — this call hands back the whole transcript otherwise, and only two numbers off the
// session's own state are wanted.
async function contextOf(rpc: Rpc, sessionId: string): Promise<ContextWindow | undefined> {
  try {
    const read = await rpc.call('session/read', { sessionId, messageLimit: 1 })
    const state = obj(read.projection)
    const used = num(state.contextUsed)
    const limit = num(state.contextWindow)
    return used > 0 ? { used, limit: limit > 0 ? limit : undefined } : undefined
  } catch {
    return undefined
  }
}

// One `session/event` notification, rendered into the log.
function event(
  envelope: Json,
  parts: ReturnType<typeof createParts>,
  ended: (end: TurnStop) => void,
): void {
  const payload = obj(envelope.payload)
  switch (str(envelope.type)) {
    case 'part.started':
    case 'part.upserted':
      parts.upsert(payload.part)
      return
    case 'part.delta':
      parts.delta(payload)
      return
    case 'model.streaming':
      parts.streaming(payload)
      return
    case 'tool.updated':
      parts.toolUpdate(payload)
      return
    case 'turn.completed': {
      // The turn's own counts and its closing message, which is the one place a streaming
      // build states either — `session/usage` counts the session and leaves the cache out.
      const usage = usageOf(obj(payload.usage))
      const response = str(payload.response)
      const how = str(payload.resultType) || 'success'
      if (how === 'success') return ended({ ok: true, response, usage })
      return ended({ ok: false, error: STOPPED[how] ?? `the agent stopped: ${how}`, response, usage })
    }
    case 'turn.failed': {
      const error = obj(payload.error)
      const failure = providerFailure(error, str(error.message) || 'the turn failed')
      return ended({ ok: false, error: failure.summary, failure })
    }
    case 'session.closed':
      return ended({ ok: false, error: str(payload.reason) || 'the agent closed the session' })
    default:
      // Todos, checkpoints, the session's title, the raw provider stream, and whatever a
      // newer ZCode adds: noise in a tail.
      return
  }
}

// What to answer when ZCode asks to do something its own rules stopped.
//
// No. The session opens in the mode that asks about nothing, so a question here means a
// rule in the user's own ZCode config, or a mode their hand-written command chose, held
// this back — their setting, not ours to overrule. The log says what was turned down, so a
// run that couldn't finish reads as a refusal rather than as a mystery.
function decide(params: Json, tail: Tail): Json {
  const tool = str(params.toolName) || 'that'
  tail.line(`[refused] ${tool} — your own ZCode rules ask before this one, and a run has nobody to ask`)
  return { decision: 'deny', reason: "this board run can't answer a permission question" }
}
