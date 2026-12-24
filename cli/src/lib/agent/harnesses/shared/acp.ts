import fs from 'node:fs'
import { isSessionMissingFailure, makeFailure, type ExecutionFailure } from '../../retry'
import { bounded, CONVERSATION_MS, type ConversationPhase } from '../../../shared/conversation'
import { imageMime } from '../../../shared/reply-parts'
import { attachmentPaths } from '../../pictures'
import { SKILL_VERSION } from '../../../../version'
import { acpCostFile, readAcpCost, saveAcpCost } from './acp-cost'
import type { ClientTurn, RunClient, TurnEnd } from './client'
import { createEventCollector, type EventCollector } from './events'
import { ExecutionError, executionFailure, providerFailure, sessionMissingMessage } from './failures'
import { hint, num, obj, str, type Json } from './json'
import { connect, RpcError, type Rpc } from './rpc'
import { createTail, type Tail } from './tail'
import type { TokenUsage } from '../../types'

const PROTOCOL_VERSION = 1
const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
}

// What a tool call was called on: the file it names, when its title doesn't already say.
function whereHint(update: Json, title: string): string {
  const locations = Array.isArray(update.locations) ? update.locations : []
  const path = str(obj(locations[0]).path)
  return path && !title.includes(path) ? hint(path) : ''
}

// The readable part of what a tool call reported back — its text content, if it has any.
export function acpToolOutput(update: Json): string {
  const content = Array.isArray(update.content) ? update.content : []
  for (const raw of content) {
    const part = obj(raw)
    const text = str(obj(part.content).text) || str(part.text)
    if (text.trim()) return text.trim()
  }
  return ''
}

function modelOf(answer: Json): string | undefined {
  const current = str(obj(answer.models).currentModelId).trim()
  if (current) return modelsIn(answer).find((m) => m.modelId === current)?.name ?? current
  const list = Array.isArray(answer.configOptions) ? answer.configOptions : []
  for (const raw of list) {
    const option = obj(raw)
    if (option.id === 'model') return str(option.currentValue).trim() || undefined
  }
  return undefined
}

/** A session's select option, including values in ACP option groups. */
export function acpSelect(answer: Json, id: string) {
  const list = Array.isArray(answer.configOptions) ? answer.configOptions : []
  const option = list.map(obj).find((item) => item.id === id && item.type === 'select')
  const options = Array.isArray(option?.options) ? option.options.map(obj) : []
  const choices = options.flatMap((item) => Array.isArray(item.options) ? item.options.map(obj) : [item])
    .flatMap((item) => {
      const value = str(item.value)
      return value ? [{ value, label: str(item.name) || value }] : []
    })
  return { current: str(option?.currentValue), choices }
}

interface AcpModel {
  modelId: string
  name: string
}

function modelsIn(answer: Json): AcpModel[] {
  const list = obj(answer.models).availableModels
  return (Array.isArray(list) ? list : []).map(obj).flatMap((m) => {
    const modelId = str(m.modelId)
    return modelId ? [{ modelId, name: str(m.name) || modelId }] : []
  })
}

// Accept a model name without its bracketed parameters.
function pickedModel(answer: Json, wanted: string): AcpModel | undefined {
  const list = modelsIn(answer)
  return list.find((m) => m.modelId === wanted)
    ?? list.find((m) => m.name === wanted || m.modelId.split('[')[0] === wanted)
}

export function acpUsage(value: unknown): TokenUsage | undefined {
  const usage = obj(value)
  if (!Object.keys(usage).length) return undefined
  const cacheCreation = num(usage.cachedWriteTokens) + num(usage.cacheCreationTokens)
  const cacheRead = num(usage.cachedReadTokens)
  const counts: TokenUsage = {
    input: num(usage.inputTokens),
    cacheCreation,
    cacheRead,
    output: num(usage.outputTokens),
  }
  const sum = counts.input + counts.cacheCreation + counts.cacheRead + counts.output
  return sum > 0 ? counts : undefined
}

// What the log says when a resume turned into a restart, so the run reads as work started
// again rather than work carried on.
const RESTARTED = '[board] that conversation is gone — the task was restarted in a new session\n'

// A fresh session and the id the agent gave it — what a first run opens, and what a restart
// opens in place of the one that died.
async function newSession(rpc: Rpc, cwd: string, meta?: Json): Promise<{ opened: Json; sessionId: string }> {
  const opened = await rpc.call('session/new', { cwd, mcpServers: [], _meta: meta })
  const sessionId = str(opened.sessionId)
  if (!sessionId) throw new Error('the agent opened a session without giving it an id')
  return { opened, sessionId }
}

export const FORK_UNAVAILABLE = 'acp_fork_unavailable'

export function hasSessionCapability(capabilities: Json, name: string): boolean {
  const capability = obj(capabilities.sessionCapabilities)[name]
  return !!capability && typeof capability === 'object' && !Array.isArray(capability)
}

export interface AcpSession {
  rpc: Rpc
  capabilities: Json
  cwd: string
  until: number
}

interface AcpFork {
  sessionId: string
  opened: Json
  load?: boolean
}

function acpFailure(error: RpcError): ExecutionFailure {
  const failure = providerFailure(error.data, error.message)
  return failure.code === 'provider_failed' && error.code === -32000
    ? { ...failure, code: 'unauthenticated' }
    : failure
}

function acpSessionMissing(error: RpcError, failure = acpFailure(error)): boolean {
  return failure.code === 'session_not_found' || failure.code === 'provider_failed'
    && (error.code === -32002 || error.code === -32602 || error.code === -32603) && sessionMissingMessage(error.message)
}

export function advertisedFork(label: string, hooks?: {
  checkSource?(session: AcpSession, source: string): Promise<void>
  isMissingSource?(error: RpcError): boolean
}) {
  return async (session: AcpSession, source: string, meta?: Json): Promise<AcpFork> => {
    const { rpc, capabilities, cwd, until } = session
    if (!hasSessionCapability(capabilities, 'fork')) {
      throw new ExecutionError(makeFailure('runtime', `${label} did not advertise ACP session forking.`, { code: FORK_UNAVAILABLE }))
    }
    await hooks?.checkSource?.(session, source)
    let opened: Json
    try {
      opened = await bounded(rpc.call('session/fork', { sessionId: source, cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) }),
        until - Date.now(), 'ACP session/fork timed out.')
    } catch (error) {
      if (!(error instanceof RpcError)) throw error
      const failure = acpFailure(error)
      if (error.code !== -32601 && !isSessionMissingFailure(failure)
        && !acpSessionMissing(error, failure) && !hooks?.isMissingSource?.(error)) throw error
      throw new ExecutionError({ ...failure, code: FORK_UNAVAILABLE,
        detail: `session/fork: ${error.message} (ACP ${error.code ?? 'error'})` })
    }
    return { sessionId: distinctForkId(opened.sessionId, source, 'ACP session/fork'), opened }
  }
}

export function distinctForkId(value: unknown, source: string, method: string): string {
  const id = str(value).trim()
  if (id && id !== source.trim()) return id
  throw new ExecutionError(makeFailure('runtime', `${method} did not return a distinct session ID.`, { code: 'acp_fork_invalid' }))
}

export const missingSessionService = (error: RpcError): boolean =>
  error.code === -32603 && obj(error.data).service === 'session'

type AcpSpend = Pick<TurnEnd, 'usage' | 'context' | 'costUsd' | 'costSource' | 'costIncomplete'>

interface AcpExtensions {
  validate?(initialized: Json, capabilities: Json): void
  authenticate?(session: AcpSession, initialized: Json): Promise<void>
  sessionMeta?(capabilities: Json, log: (line: string) => void): Json | undefined
  sessionOpened?(opened: Json): void
  modelSelectionError?(modelId: string, opened: Json, error: unknown): ExecutionFailure | undefined
  resume?(session: AcpSession, id: string, meta?: Json): Promise<Json>
  isMissingSession?(error: RpcError): boolean
  configure?(session: AcpSession, id: string, activeConfig: Json, initialized: Json, log: (line: string) => void): Promise<void>
  preparingPrompt?(id: string, files: readonly string[]): void
  validatePromptText?(text: string): void
  supportsImages?(initialized: Json): boolean
  acceptsImages?(initialized: Json, activeConfig: Json): boolean
  projectUpdate?(change: Json): Json | undefined
  update?(change: Json, events: EventCollector): void
  /** Return a retry status when the provider is still working. */
  notification?(method: string, params: Json, sessionId: string): { code?: string } | void
  afterPrompt?(done: Json): Promise<void>
  promptEnded?(): void
  retryImagesAsPaths?(error: RpcError): boolean
  permissionRequested?(params: Json): void
  spend?(done: Json, model: string | undefined, costUsd: number | undefined, hasTotal: boolean, log: (line: string) => void): AcpSpend
  stopFailure?(stopReason: string): ExecutionFailure | undefined
  readContext?(rpc: Rpc, id: string): Promise<TurnEnd['context']>
  diagnose?(error: unknown, failure: ExecutionFailure): { error: string; failure: ExecutionFailure } | undefined
  partialSpend?(submitted: boolean, costUsd: number | undefined): AcpSpend
  close?(session: AcpSession, id: string): Promise<void> | undefined
}

interface AcpOptions {
  costKey?: string
  /** A reported zero is attributable even when the previous total is absent. */
  allowZeroWithoutBaseline?: boolean
  fork?: { source: string; open(session: AcpSession, source: string, meta?: Json): Promise<AcpFork> }
  model?: string
  config?: Record<string, string | undefined>
  modelConfigOnly?: boolean
  preferModelConfig?: boolean
  requireNativeImages?: boolean
  fallbackOnSetupFailure?: boolean
  sessionScopedPermissions?: boolean | 'fork'
  cancelOnAbort?: boolean
  clientMeta?: Json
  initializeMeta?: Json
  /** Thought starts the turn and tool updates count as work. */
  progressFromToolsAndThought?: boolean
  usageUpdatesReportContext?: boolean
  imageReadError?(file: string, error: unknown): ExecutionError
  extend?(io: ClientTurn): AcpExtensions
}

export function createAcpClient(options: AcpOptions = {}): RunClient {
  return { turn: io => oneTurn(io, options), structured: true, cancelOnAbort: options.cancelOnAbort }
}

// Why a turn that didn't simply end stopped, in plain words. `end_turn` is the one that
// means it finished; the rest are the agent saying it gave up, and the run failed.
export const ACP_STOP_REASONS: Record<string, string> = {
  max_tokens: 'the agent ran out of tokens for this turn',
  max_turn_requests: 'the agent hit its own limit on steps in one turn',
  refusal: 'the agent refused to continue',
  cancelled: 'the turn was cancelled',
}

async function oneTurn(io: ClientTurn, options: AcpOptions): Promise<TurnEnd> {
  const tail = createTail(io.log)
  const extensions = options.extend?.(io)
  const until = Math.min(io.prepareUntil ?? Infinity, Date.now() + CONVERSATION_MS.prepare)
  const phase = (phase: ConversationPhase) => io.event?.({ kind: 'phase', data: { phase, at: new Date().toISOString() } })
  const events = createEventCollector()
  const emit = () => {
    for (const e of events.events()) io.event?.(e)
  }
  const log = (line: string) => {
    io.log(line)
    events.log(line)
  }
  let started = false
  let contentAt = 0
  let thinkingAt = 0
  let status: 'thinking' | 'retrying' | undefined
  let currentSession = ''
  let live = false
  let promptPending = false
  let promptCompleted = false
  let costUsd: number | undefined
  const costKey = options.costKey
  const costFile = (id: string) => acpCostFile(costKey!, io.cwd, id)
  const saveCost = (id: string, amount: number | undefined) => { if (costKey) saveAcpCost(costFile(id), amount) }
  let costBefore: number | undefined = io.resumeId && costKey ? readAcpCost(costFile(io.resumeId)) : 0
  const fork = io.resumeId ? undefined : options.fork
  let forkCosts = fork && costKey ? new Map<string, number>() : undefined
  const costForTurn = () => {
    if (costUsd === undefined) return
    if (costBefore === undefined) return (fork || options.allowZeroWithoutBaseline) && costUsd === 0 ? 0 : undefined
    return costUsd >= costBefore ? costUsd - costBefore : fork ? undefined : costUsd
  }
  let context: TurnEnd['context']

  const rpc = connect(io.stdout, io.stdin, msg => {
    if (msg.method === 'session/update') {
      const params = obj(msg.params)
      const id = str(params.sessionId)
      let change = obj(params.update)
      if (!live) {
        // Session setup can replay history. Only the selected session's cumulative cost is relevant.
        if (costKey && change.sessionUpdate === 'usage_update') {
          const usd = cumulativeCost(change)
          if (usd !== undefined) {
            if (fork && id && id !== fork.source) {
              if (forkCosts) forkCosts.set(id, usd)
              else if (id === currentSession) costBefore = usd
            } else if (!fork && (!id || id === io.resumeId)) costBefore = usd
          }
        }
        return
      }
      if (id !== currentSession && (id || fork)) return
      if (extensions?.projectUpdate) {
        const projected = extensions.projectUpdate(change)
        if (!projected) return
        change = projected
      }
      const kind = str(change.sessionUpdate)
      const text = str(obj(change.content).text)
      const thought = kind === 'agent_thought_chunk' && !!text
      const message = kind === 'agent_message_chunk' && !!text
      const tool = kind === 'tool_call' || kind === 'tool_call_update'
      const work = message || kind === 'tool_call' || kind === 'plan' || options.progressFromToolsAndThought && tool
      if (thought || message) io.activity?.()
      if (thought && (status !== 'thinking' || Date.now() - thinkingAt >= 1000)) {
        io.event?.({ kind: 'status', data: { state: 'thinking', source: 'acp' } })
        thinkingAt = Date.now()
        status = 'thinking'
      } else if (status && work) {
        status = undefined
        io.event?.({ kind: 'status', data: { state: 'running', source: 'acp' } })
      }
      if (!started && (work || options.progressFromToolsAndThought && thought)) { started = true; phase('started') }
      if (message && Date.now() - contentAt >= 1000) {
        contentAt = Date.now()
        io.event?.({ kind: 'phase', data: { phase: 'started', at: new Date().toISOString(), contentAt: new Date(contentAt).toISOString() } })
      }
      extensions?.update?.(change, events)
      if (kind === 'agent_message_chunk' && !text) return
      renderUpdate(change, tail)
      if (kind === 'usage_update') {
        const usd = costKey ? cumulativeCost(change) : undefined
        if (usd !== undefined) costUsd = usd
        if (options.usageUpdatesReportContext !== false) {
          const used = change.used, limit = num(change.size) || undefined
          if (typeof used === 'number' && Number.isFinite(used) && used >= 0 && (context?.used !== used || context.limit !== limit)) {
            context = { used, ...(limit ? { limit } : {}) }
            io.gotContext?.(context)
            if (limit) io.event?.({ kind: 'context', data: { used, limit } })
          }
        }
      }
      const previousActivity = events.activity()
      events.update(change)
      if (options.progressFromToolsAndThought && tool && events.activity() !== previousActivity) io.activity?.()
      emit()
      return
    }
    if (msg.id === undefined) {
      if (!live || !msg.method) return
      const retry = extensions?.notification?.(msg.method, obj(msg.params), currentSession)
      if (promptPending && retry) {
        io.activity?.()
        status = 'retrying'
        io.event?.({ kind: 'status', data: { state: 'retrying', source: 'acp', ...retry } })
      }
      return
    }
    if (msg.method === 'session/request_permission') {
      const params = obj(msg.params)
      const scoped = options.sessionScopedPermissions === true || options.sessionScopedPermissions === 'fork' && fork
      if (scoped && (!live || params.sessionId !== currentSession)) {
        rpc.reply(msg.id, { outcome: { outcome: 'cancelled' } })
        return
      }
      extensions?.permissionRequested?.(params)
      rpc.reply(msg.id, decide(params, tail, events))
      emit()
      return
    }
    rpc.refuse(msg.id, `the board's ACP client doesn't do ${msg.method}`)
  }, { jsonrpc: true })

  const cancelled = () => {
    if (options.cancelOnAbort && promptPending) rpc.notify('session/cancel', { sessionId: currentSession })
    events.end()
    emit()
  }
  io.signal?.addEventListener('abort', cancelled, { once: true })
  let session: AcpSession | undefined
  try {
    phase('preparing')
    const initialized = await bounded(rpc.call('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: options.clientMeta ? { ...CLIENT_CAPABILITIES, _meta: options.clientMeta } : CLIENT_CAPABILITIES,
      clientInfo: { name: 'ai4kanban', version: SKILL_VERSION },
      _meta: options.initializeMeta,
    }), until - Date.now(), 'ACP initialize timed out.')
    phase('initialized')
    const capabilities = obj(initialized.agentCapabilities)
    session = { rpc, capabilities, cwd: io.cwd, until }
    extensions?.validate?.(initialized, capabilities)
    const supportsImages = extensions?.supportsImages?.(initialized) ?? (obj(capabilities.promptCapabilities).image === true)
    const imageFiles = io.imageFiles ?? []
    if (options.requireNativeImages && imageFiles.length && !supportsImages) {
      throw new ExecutionError(makeFailure('runtime', 'This agent does not advertise ACP image input support.', { code: 'execution_blocked' }))
    }
    if (extensions?.authenticate) {
      io.signal?.throwIfAborted()
      await extensions.authenticate(session, initialized)
      io.signal?.throwIfAborted()
    }

    let sessionId = io.resumeId ?? ''
    let prompt = io.prompt
    let opened: Json
    let publishForkAtSubmit = !!fork
    const meta = extensions?.sessionMeta?.(capabilities, log)
    if (fork) {
      const forked = await fork.open(session, fork.source, meta)
      sessionId = forked.sessionId
      costBefore = forkCosts?.get(sessionId)
      forkCosts = undefined
      currentSession = sessionId
      opened = forked.opened
      if (forked.load) {
        publishForkAtSubmit = false
        io.gotResumeId(sessionId)
        saveCost(sessionId, costBefore)
        if (io.signal?.aborted) throw Error('ACP preparation was cancelled.')
        opened = await loadSession(session, sessionId)
      }
    } else if (sessionId) {
      try {
        opened = await (extensions?.resume ? extensions.resume(session, sessionId, meta) : loadSession(session, sessionId))
      } catch (error) {
        if (!(error instanceof RpcError) || !acpSessionMissing(error) && !extensions?.isMissingSession?.(error)) throw error
        if (!io.restartPrompt) throw new ExecutionError(makeFailure('runtime', error.message, { code: 'session_not_found' }))
        const fresh = await bounded(newSession(rpc, io.cwd, meta), until - Date.now(), 'ACP session/new timed out.')
        opened = fresh.opened
        sessionId = fresh.sessionId
        costBefore = 0
        prompt = io.restartPrompt
        io.gotResumeId(sessionId, true)
        log(RESTARTED)
        emit()
      }
    } else {
      const fresh = await bounded(newSession(rpc, io.cwd, meta), until - Date.now(), 'ACP session/new timed out.')
      opened = fresh.opened
      sessionId = fresh.sessionId
      io.gotResumeId(sessionId)
    }
    currentSession = sessionId
    if (options.cancelOnAbort && io.signal?.aborted) throw Error('ACP preparation was cancelled.')
    extensions?.sessionOpened?.(opened)

    let model = (options.modelConfigOnly ? acpSelect(opened, 'model').current : '') || modelOf(opened)
    let activeConfig = opened
    const modelId = options.model
    if (modelId) {
      const useConfig = options.modelConfigOnly || options.preferModelConfig && !!acpSelect(opened, 'model').current
      const listed = !options.modelConfigOnly && obj(opened.models).currentModelId !== undefined
      const picked = listed ? pickedModel(opened, modelId) : undefined
      const id = picked?.modelId ?? modelId
      const setModel = () => bounded(rpc.call('session/set_model', { sessionId, modelId: id }), until - Date.now(), 'ACP session/set_model timed out.')
      let set: Json
      try {
        set = listed && !useConfig ? await setModel() : await setAcpOption(session, sessionId, 'model', id).catch(error => {
          if (listed && error instanceof RpcError && error.code === -32601) return setModel()
          throw error
        })
      } catch (error) {
        const diagnosed = !io.signal?.aborted ? extensions?.modelSelectionError?.(id, opened, error) : undefined
        if (diagnosed) throw new ExecutionError(diagnosed)
        throw error
      }
      model = picked?.name ?? modelOf(set) ?? modelId
      activeConfig = set
    }
    for (const [id, value] of Object.entries(options.config ?? {})) {
      if (value) await setAcpOption(session, sessionId, id, value)
    }
    if (extensions?.configure) {
      await extensions.configure(session, sessionId, activeConfig, initialized, log)
      emit()
    }
    if (model) io.gotModel(model)

    const images: Json[] = []
    const files: string[] = []
    const inline = supportsImages && extensions?.acceptsImages?.(initialized, activeConfig) !== false
    for (const file of imageFiles) {
      let bytes: Buffer | undefined
      if (inline) {
        try { bytes = fs.readFileSync(file) }
        catch (error) { throw options.imageReadError?.(file, error) ?? error }
      }
      const mimeType = bytes && imageMime(bytes)
      if (bytes && mimeType) images.push({ type: 'image', mimeType, data: bytes.toString('base64') })
      else if (options.requireNativeImages) {
        throw new ExecutionError(makeFailure('runtime', 'Unsupported ACP image attachment format.', { code: 'execution_blocked' }))
      } else files.push(file)
    }

    const promptText = (paths: readonly string[]) => {
      const text = prompt + attachmentPaths(paths)
      extensions?.validatePromptText?.(text)
      return text
    }
    const text = promptText(files)
    if (Date.now() >= until) throw Error('ACP preparation timed out.')
    phase('ready')
    if (io.signal?.aborted) throw Error('ACP preparation was cancelled.')
    extensions?.preparingPrompt?.(sessionId, files)
    currentSession = sessionId
    if (fork) {
      saveCost(sessionId, costBefore)
      if (publishForkAtSubmit) io.gotResumeId(sessionId)
    }
    live = true
    phase('submitted')
    promptPending = true
    const submit = (text: string, blocks: Json[]) => rpc.call('session/prompt', {
      sessionId, prompt: [{ type: 'text', text }, ...blocks],
    })
    let done: Json
    try {
      try {
        done = await submit(text, images)
      } catch (error) {
        if (!images.length || started || io.signal?.aborted || io.idleSignal?.aborted
          || !(error instanceof RpcError) || !extensions?.retryImagesAsPaths?.(error)) throw error
        done = await submit(promptText(imageFiles), [])
      }
      if (extensions?.afterPrompt && !io.signal?.aborted && !io.idleSignal?.aborted) {
        tail.end()
        events.end()
        emit()
        await extensions.afterPrompt(done)
      }
    } finally {
      promptPending = false
      extensions?.promptEnded?.()
    }
    promptCompleted = true
    tail.end()
    const result = events.end()
    const stopReason = str(done.stopReason)
    saveCost(sessionId, costUsd)
    const cost = extensions?.spend
      ? extensions.spend(done, model, costForTurn(), costUsd !== undefined, log)
      : { usage: acpUsage(done.usage), costUsd: costForTurn() }
    const failure = extensions?.stopFailure ? extensions.stopFailure(stopReason)
      : stopReason && stopReason !== 'end_turn'
        ? makeFailure('runtime', ACP_STOP_REASONS[stopReason] ?? `the agent stopped: ${stopReason}`, { code: stopReason })
        : undefined
    if (failure) {
      io.log(`[error] ${failure.summary}\n`)
      events.error(failure.summary)
    } else if (extensions?.readContext && !io.signal?.aborted && !io.idleSignal?.aborted) {
      live = false
      context = await extensions.readContext(rpc, sessionId)
      if (context) io.gotContext?.(context)
    }
    emit()
    return { context, ...cost, ok: !failure, result, error: failure?.summary, failure }
  } catch (caught) {
    let error = caught instanceof Error ? caught.message : String(caught)
    let failure = caught instanceof RpcError ? acpFailure(caught) : executionFailure(caught)
    const diagnosis = extensions?.diagnose?.(caught, failure)
    if (diagnosis) ({ error, failure } = diagnosis)
    tail.end()
    const result = events.end()
    if (!live && (options.fallbackOnSetupFailure || failure.code === FORK_UNAVAILABLE)) {
      return { ok: false, result, error, canFallback: true, failure }
    }
    io.log(`[error] ${error}\n`)
    events.error(error)
    emit()
    if (currentSession) saveCost(currentSession, costUsd)
    const usd = costForTurn()
    const cost = extensions?.partialSpend ? extensions.partialSpend(live, usd) : { costUsd: usd }
    return { context, ...cost, ok: false, result, error, failure }
  } finally {
    extensions?.promptEnded?.()
    io.signal?.removeEventListener('abort', cancelled)
    if (currentSession && session && extensions?.close && !io.idleSignal?.aborted
      && (!io.signal?.aborted || options.cancelOnAbort && promptCompleted)) {
      live = false
      await extensions.close(session, currentSession)
    }
  }
}

export function loadSession({ rpc, cwd, until }: AcpSession, sessionId: string): Promise<Json> {
  return bounded(rpc.call('session/load', { sessionId, cwd, mcpServers: [] }), until - Date.now(), 'ACP session/load timed out.')
}

export async function closeAcpSession({ rpc, capabilities }: AcpSession, sessionId: string): Promise<void> {
  if (hasSessionCapability(capabilities, 'close')) {
    await bounded(rpc.call('session/close', { sessionId }), CONVERSATION_MS.stop, 'ACP session/close timed out.').catch(() => {})
  }
}

export function setAcpOption({ rpc, until }: AcpSession, sessionId: string, configId: string, value: string): Promise<Json> {
  return bounded(rpc.call('session/set_config_option', { sessionId, configId, value }),
    until - Date.now(), 'ACP session/set_config_option timed out.')
}

function cumulativeCost(change: Json): number | undefined {
  const { amount, currency } = obj(change.cost)
  if (str(currency).toUpperCase() === 'USD' && typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) return amount
}

// One `session/update` notification, rendered into the log.
function renderUpdate(change: Json, tail: Tail): void {
  switch (change.sessionUpdate) {
    case 'agent_message_chunk':
      tail.text(str(obj(change.content).text))
      return
    case 'agent_thought_chunk':
      tail.thought(str(obj(change.content).text))
      return
    case 'tool_call': {
      const title = str(change.title) || str(change.name) || 'tool'
      tail.line(`⏺ ${title}${whereHint(change, title)}`)
      return
    }
    case 'tool_call_update': {
      // Only a call that failed is worth a second line; the rest are progress on one we
      // already logged.
      if (change.status !== 'failed') return
      const why = acpToolOutput(change)
      tail.line(`[error] ${str(change.title) || 'that tool call'} failed${why ? `: ${why}` : ''}`)
      return
    }
  }
}

function decide(params: Json, tail: Tail, events: EventCollector): Json {
  const options = Array.isArray(params.options) ? params.options : []
  const no = options.map(obj).find((option) => str(option.kind).startsWith('reject'))
  const title = str(obj(params.toolCall).title) || 'that'
  const said = `[refused] ${title} — a run reaches no further than this project`
  tail.line(said)
  events.log(`${said}\n`)
  if (!no) return { outcome: { outcome: 'cancelled' } }
  return { outcome: { outcome: 'selected', optionId: no.optionId } }
}
