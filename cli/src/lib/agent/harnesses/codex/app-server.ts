import type { Cleanup } from '../shared/cleanup'
import { DEFAULT_IDLE_TIMEOUT_MS, idleFailure } from '../../idle'
import { progressSnapshots, toolOutput } from '../shared/events'
import { isSessionMissingFailure, isSessionMissingText, makeFailure, type ExecutionFailure } from '../../retry'
import { executionFailure } from '../shared/failures'
import { codexFailure } from './failures'
import { bounded, CONVERSATION_MS } from '../../../shared/conversation'
import type { LocalReplyPart } from '../../../shared/reply-parts'
import type { RunClient, ClientTurn, TurnEnd } from '../shared/client'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { batch, CODEX_SETTLE_MS, settlementPrompt, summary, type ManagedWork } from './background'
import { itemTerminal, STOPPED_CLEANUP_DETAIL } from '../shared/cleanup'
import { activeTerminalHandles, codexWork, terminalKey } from './work'
import { createCodexStreamRenderer } from './stream'
import { childSpend, readCodexRunFacts } from './session'
import { addUsage, ownUsage, ZERO_USAGE } from '../shared/usage'
import { obj, str, type Json } from '../shared/json'
import { connect, RpcError } from '../shared/rpc'
import { priceUsd } from '../shared/prices'
import type { TokenUsage, ContextWindow } from '../../types'

const list = (value: unknown): Json[] => Array.isArray(value) ? value.map(obj) : []

/** Keep saved exec plans and user flags, but use a persistent server for supported shapes. */
export function createCodexConnection(argv: string[]): { argv: string[]; client: RunClient } | undefined {
  const execAt = argv.indexOf('exec')
  if (execAt < 1) return undefined
  const server = [argv[0]!, 'app-server']
  const options: Options = { images: [] }
  const roots: string[] = []
  for (let i = 1; i < argv.length; i++) {
    if (i === execAt) continue
    const arg = argv[i]!
    const [flag, inline] = arg.split(/=(.*)/s)
    const value = () => inline ?? argv[++i]
    if (['--json', '--experimental-json', '--skip-git-repo-check'].includes(arg)) continue
    if (['-c', '--config', '--enable', '--disable'].includes(flag!)) {
      const v = value()
      if (!v) return undefined
      server.push(flag!, v)
    } else if (['-m', '--model', '-s', '--sandbox'].includes(flag!)) {
      const v = value()
      if (!v) return undefined
      server.push('-c', `${flag === '-m' || flag === '--model' ? 'model' : 'sandbox_mode'}=${JSON.stringify(v)}`)
    } else if (arg === '--dangerously-bypass-approvals-and-sandbox') {
      server.push('-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"')
    } else if (arg === '--full-auto') {
      server.push('-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="workspace-write"')
    } else if (flag === '--add-dir') {
      const v = value()
      if (!v) return undefined
      roots.push(v)
    } else if (flag === '-C' || flag === '--cd') {
      options.cwd = value()
      if (!options.cwd) return undefined
    } else if (flag === '-i' || flag === '--image') {
      const v = value()
      if (!v) return undefined
      options.images.push(v)
    } else if (arg === 'resume' || arg === 'fork') {
      options.mode = arg
      options.threadId = argv[++i]
      if (!options.threadId || options.threadId.startsWith('-')) return undefined
    } else {
      // A custom exec mode or flag keeps its exact command and existing parser.
      return undefined
    }
  }
  if (roots.length) server.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`)
  const proxy = process.env.WILDCRANE_CODEX_PROXY
  return { argv: proxy && process.env.WILDCRANE_CODEX_SERVER ? [process.execPath, proxy, ...server] : server, client: createCodexClient(options) }
}

interface Options {
  mode?: 'resume' | 'fork'
  threadId?: string
  cwd?: string
  images: string[]
}

/** Codex app-server v2, checked against the CLI's generated protocol. */
export function createCodexClient(options: Options = { images: [] }): RunClient {
  let background = 0
  let commandCheck = () => false
  return {
    structured: true,
    managedProcess: true,
    idleRecovery: true,
    background: () => background,
    activeCommand: () => commandCheck(),
    turn: (io) => run(io, options, count => { background = count }, check => { commandCheck = check }),
  }
}

async function run(io: ClientTurn, options: Options, count: (value: number) => void, commandCheck: (check: () => boolean) => void): Promise<TurnEnd> {
  const since = Date.now()
  const renderer = createCodexStreamRenderer()
  let idling = false
  let preparingUntil = Math.min(io.prepareUntil ?? Infinity, Date.now() + CONVERSATION_MS.prepare)
  const phase = (phase: import('../../../shared/conversation').ConversationPhase) => io.event?.({ kind: 'phase', data: { phase, at: new Date().toISOString() } })
  let initializedConnection = false
  let submitted = false
  let started = false
  let contentAt = 0
  let status: 'thinking' | 'retrying' | undefined
  let statusAt = 0
  const thinking = () => {
    if (status !== 'thinking' || Date.now() - statusAt >= 1000) {
      io.event?.({ kind: 'status', data: { state: 'thinking', source: 'codex' } })
      statusAt = Date.now()
    }
    status = 'thinking'
  }
  const recovered = () => {
    if (!status) return
    io.event?.({ kind: 'status', data: { state: 'running', source: 'codex' } })
    status = undefined
  }
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  const began = () => { if (!submitted || started || ended) return; started = true; clearTimeout(startupTimer); phase('started') }
  const work = codexWork()
  const children = work.children
  const execution = randomUUID()
  let host: Json = {}
  let cleanup: Cleanup = { status: 'confirmed', execution, kept: [] }
  let hostCleanup: 'confirmed' | 'unconfirmed' | undefined
  let settlement: { work: ManagedWork[]; polled: Set<string>; reply?: Json } | undefined
  const settlementReplies: string[] = []
  let replySnapshots = new Map<string, string>()
  const visible = new Map<string, string>()
  const retained = new Map<string, string>()
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  const presented = new Map<string, string>()
  const offered = new Map<string, string>()
  const snapshot = (w: ManagedWork) => JSON.stringify([w.threadId, w.processId, w.status, w.exitCode, w.result])
  const hasResult = (w: ManagedWork) => w.status !== 'running' && w.status !== 'unknown'
  const childEvents = new Map<string, string>()
  const freshOutput = progressSnapshots()
  const seenItems = new Set<string>()
  const completedTurns = new Set<string>()
  const historicalTurns = new Set<string>()
  const ownCommands = new Set<string>()
  let currentTurn = ''
  let threadId = ''
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let ended = false
  let checking = false
  let checkingCommands = false
  let commandProbeFailed = false
  let commandCheckedAt = -Infinity
  let commandHandles = new Map<string, string>()
  let context: ContextWindow | undefined
  let total: TokenUsage | undefined
  let baseline: TokenUsage | undefined
  let model: string | undefined
  let provider: string | undefined
  let resolve!: (end: TurnEnd) => void
  const done = new Promise<TurnEnd>(r => { resolve = r })
  const emit = (type: string, extra: Json = {}) => {
    io.log(renderer.push(JSON.stringify({ type, ...extra }) + '\n'))
    for (const event of renderer.events?.() ?? []) io.event?.(event)
  }
  const end = (error?: string, classified?: ExecutionFailure) => {
    if (ended) return
    ended = true
    clearTimeout(timer)
    clearTimeout(startupTimer)
    clearTimeout(settleTimer)
    io.signal?.removeEventListener('abort', cancelled)
    io.idleSignal?.removeEventListener('abort', idle)
    count(0)
    io.stdout.off('close', closed)
    io.stdin.off('error', inputFailed)
    if (settlement && cleanup.status === 'confirmed') note('Codex cleanup ended before background results were verified.')
    if (classified?.code === 'codex_ownership_unconfirmed') {
      cleanup = { ...cleanup, status: 'unconfirmed', detail: classified.detail ?? classified.summary }
    }
    cleanup.items = work.work().map(({ id, threadId, processId, status, disposition }) => ({ id, threadId, processId, status, disposition }))
    io.log(renderer.flush())
    const usage = ownUsage(total, baseline)
    const child = childSpend(children, since)
    const cost = priceUsd(provider, model, usage)
    const combinedUsage = usage && child.usage ? addUsage(usage, child.usage) : usage ?? child.usage
    const costUsd = cost === undefined ? child.costUsd : cost + (child.costUsd ?? 0)
    const failure = error || (cleanup.status === 'unconfirmed' ? cleanup.detail : undefined)
    if (failure) io.event?.({ kind: 'error', data: { text: failure } })
    const mainReply = renderer.result()
    const result = settlementReplies.length ? [mainReply, ...settlementReplies].filter(Boolean).join('\n\n') : mainReply
    const replyParts: LocalReplyPart[] = renderer.replyParts?.().filter(part => part.type !== 'text') ?? []
    if (result) replyParts.push({ type: 'text', text: result })
    resolve({ ok: !failure, ...(failure && !initializedConnection && !io.signal?.aborted && !io.idleSignal?.aborted ? { canFallback: true } : {}), error: failure, failure: failure ? classified ?? makeFailure('runtime', failure, { code: 'execution_failed', detail: failure }) : undefined, cleanup, result, replyParts, usage: combinedUsage, context, costUsd, costIncomplete: child.costIncomplete || (cost === undefined && child.costUsd !== undefined) || undefined })
  }
  const closed = () => {
    const reason = 'Codex connection closed before all work and results finished.'
    if (hostCleanup !== 'confirmed' && work.work().some(w => ['running', 'unknown'].includes(w.status))) note('Connection lost; managed cleanup is unconfirmed.')
    end(reason, makeFailure('runtime', reason, { code: 'connection_lost', detail: reason }))
  }
  const inputFailed = (e: Error) => {
    if (hostCleanup !== 'confirmed' && work.work().some(w => ['running', 'unknown'].includes(w.status))) note('Connection input failed; managed cleanup is unconfirmed.')
    end(e.message, executionFailure(e))
  }
  io.stdout.once('close', closed)
  io.stdin.once('error', inputFailed)
  const note = (detail: string) => {
    cleanup = { ...cleanup, status: 'unconfirmed', detail }
    io.log(`[Codex cleanup] ${detail}\n`)
    io.event?.({ kind: 'log', data: { text: `[Codex cleanup] ${detail}` } })
  }
  const cancelled = () => {
    work.freeze()
    for (const [id, entry] of work.entries) if (!itemTerminal(entry)) work.background.add(id)
    if (submitted && !started) note('Execution stopped before turn startup was confirmed.')
    else if (work.work().some(w => !itemTerminal(w))) note(STOPPED_CLEANUP_DETAIL)
    end('Codex execution stopped.')
  }
  io.signal?.addEventListener('abort', cancelled, { once: true })
  const idle = async () => {
    if (ended || idling) return
    idling = true
    const unknownWork = () => [...work.entries.values()].some(item => ['running', 'unknown', 'interrupted'].includes(item.status))
    const uncertain = unknownWork()
    const ownedTurn = currentTurn
    try {
      if (host.idleRecovery !== true || !threadId || !ownedTurn || !active || settlement) throw Error('Codex did not confirm that this turn can be interrupted for recovery.')
      const receipt = await bounded(rpc.call('wildcrane/stopForRetry', { threadId, turnId: ownedTurn, instance: host.instance, lease: host.lease }),
        CONVERSATION_MS.prepare, 'Codex did not confirm stopping the idle turn.')
      if (receipt.instance !== host.instance || receipt.lease !== host.lease || receipt.threadId !== threadId || receipt.turnId !== ownedTurn) throw Error('Codex returned a different turn or owner.')
      if (uncertain || unknownWork()) throw Error('Codex has operations with unconfirmed results.')
      cleanup.idleStop = { threadId, turnId: ownedTurn }
    } catch (error) {
      if (!ended) note(error instanceof Error ? error.message : String(error))
    }
    const reason = io.idleSignal?.reason as ExecutionFailure | undefined
    const failure = reason?.code === 'idle_timeout' ? reason : idleFailure(DEFAULT_IDLE_TIMEOUT_MS)
    if (!ended) end(failure.summary, failure)
  }
  io.idleSignal?.addEventListener('abort', idle, { once: true })
  const childUpdates = () => {
    for (const w of work.entries.values()) {
      if (w.kind !== 'agent') continue
      if (w.status === 'running' && freshOutput(w.id, toolOutput(w.result))) io.activity?.()
      if (childEvents.get(w.id) === w.status) continue
      if (!childEvents.has(w.id)) io.event?.({ kind: 'tool_call', data: { toolCallId: w.id, title: 'Agent', kind: 'other', status: 'in_progress', subagent: true } })
      if (w.status !== 'running') io.event?.({ kind: 'tool_call_update', data: { toolCallId: w.id, status: w.status === 'completed' ? 'completed' : 'failed', result: w.result } })
      childEvents.set(w.id, w.status)
    }
  }
  const observeVisibleResults = (raw: Json) => {
    if (raw.type === 'commandExecution' && typeof raw.exitCode === 'number') {
      const entry = work.entries.get(terminalKey(threadId, str(raw.id)))
      if (entry && hasResult(entry)) visible.set(entry.id, snapshot(entry))
    } else if (raw.type === 'collabAgentToolCall') {
      for (const [id, rawState] of Object.entries(obj(raw.agentsStates))) {
        const state = obj(rawState)
        const status = state.status === 'errored' ? 'failed' : state.status === 'shutdown' ? 'interrupted' : state.status
        const entry = work.entries.get(`agent:${id}`)
        if (entry && hasResult(entry) && entry.status === status && entry.result === summary(str(state.message))) {
          visible.set(entry.id, snapshot(entry))
        }
      }
    }
  }
  const item = (raw: Json, completed: boolean, proof = true) => {
    if (ended) return
    const id = str(raw.id)
    if (['collabAgentToolCall', 'subAgentActivity'].includes(str(raw.type))) { if (proof) began(); childUpdates(); return }
    const key = `${id}:${completed}`
    if (seenItems.has(key)) return
    seenItems.add(key)
    if (raw.type === 'agentMessage' && raw.phase !== 'commentary') {
      if (completed) {
        replySnapshots = new Map(visible)
        for (const entry of settlement?.work ?? []) {
          if (hasResult(entry) && !replySnapshots.has(entry.id)) replySnapshots.set(entry.id, snapshot(entry))
        }
        if (!str(raw.text).trim()) replySnapshots.clear()
        if (settlement) settlement.reply = raw
      }
      if (settlement) { if (proof) began(); return }
    }
    const types: Record<string, string> = { agentMessage: 'agent_message', commandExecution: 'command_execution', fileChange: 'file_change', mcpToolCall: 'mcp_tool_call', webSearch: 'web_search', imageGeneration: 'image_generation' }
    const type = types[str(raw.type)]
    if (!type) return
    if (proof) began()
    emit(completed ? 'item.completed' : 'item.started', { item: {
      ...raw, type, ...(raw.type === 'imageGeneration' ? { path: raw.savedPath ?? raw.path } : {}),
      ...(raw.type === 'fileChange' ? { changes: list(raw.changes).map(c => ({ ...c, kind: str(obj(c.kind).type) || c.kind })) } : {}),
      aggregated_output: raw.aggregatedOutput, exit_code: raw.exitCode,
      status: raw.status === 'inProgress' ? 'in_progress' : raw.status,
    } })
  }
  const start = async (text: string, images: string[] = []) => {
    if (ended || io.signal?.aborted) return
    active = true
    submitted = true
    currentTurn = ''
    replySnapshots.clear()
    visible.clear()
    started = false
    phase('submitted')
    startupTimer = setTimeout(() => { if (!started) io.event?.({ kind: 'log', data: { text: '[conversation] start_unconfirmed' } }) }, CONVERSATION_MS.start)
    await bounded(rpc.call('turn/start', { threadId, input: [{ type: 'text', text }, ...images.map(path => ({ type: 'localImage', path }))] }), CONVERSATION_MS.start, 'Codex turn/start timed out; submission outcome is unknown.').catch(error => { if (!started) throw error })
  }
  const schedule = () => {
    if (ended || timer) return
    timer = setTimeout(() => { timer = undefined; void check() }, 1000)
  }
  const refresh = async (until: number) => {
    let expired = false
    try { await bounded(work.refresh(rpc, () => !ended && !expired), Math.max(0, until - Date.now()), 'Codex background verification timed out.') }
    finally { expired = true }
    childUpdates()
  }
  const finishManaged = async (until: number) => {
    if (ended) return
    const kept = work.work().filter(w => w.disposition === 'keep' && w.status === 'running')
    cleanup.kept = kept.map(w => w.id)
    const confirmed = cleanup.status === 'confirmed'
    if (host.instance && (confirmed || kept.length)) {
      try {
        const answer = await bounded(rpc.call('wildcrane/settled', { threadId, execution, instance: host.instance,
          lease: host.lease, confirmed,
          kept: kept.map(w => ({ threadId: w.threadId, itemId: w.itemId, processId: w.processId })),
        }), Math.max(0, until - Date.now()), 'Codex host did not confirm retention and release.')
        if (answer.confirmed !== confirmed || answer.instance !== host.instance || answer.lease !== host.lease) throw Error('Codex host returned an invalid retention acknowledgement.')
      } catch (e) {
        cleanup.kept = []
        const detail = e instanceof Error ? e.message : String(e)
        note([cleanup.detail, detail].filter(Boolean).join(' '))
      }
    } else if (kept.length) { cleanup.kept = []; note('This connection cannot retain services after its exclusive backend closes.') }
    end()
  }
  const terminate = async (entry: ManagedWork, until: number) => {
    let expired = false
    const failure = `Could not confirm stopping Codex background terminal ${entry.id}`
    try {
      const remaining = until - Date.now()
      if (remaining <= 0) throw Error('Termination verification timed out.')
      await bounded(work.terminate(rpc, entry, () => !ended && !expired), remaining, 'Termination verification timed out.')
    } catch (e) {
      if (ended) return
      const current = work.entries.get(entry.id)
      if (!current || current.processId !== entry.processId) throw Error('Codex background ownership changed during termination.')
      current.disposition = 'unconfirmed'
      note(`${failure}: ${e instanceof Error ? e.message : String(e)}`)
    } finally { expired = true }
  }
  const armCleanup = () => {
    const pending = settlement
    if (!pending || ended) return
    const necessary = pending.work.some(w => {
      const current = work.entries.get(w.id)
      return current?.status === 'running' && !current.intentionalStop && (w.kind === 'agent' || pending.polled.has(w.id))
    })
    if (necessary) { clearTimeout(settleTimer); settleTimer = undefined; return }
    if (settleTimer) return
    settleTimer = setTimeout(() => {
      if (ended) return
      note('Codex cleanup exceeded 60 seconds; operations remain unconfirmed.')
      if (currentTurn) void rpc.call('turn/interrupt', { threadId, turnId: currentTurn }).catch(() => {})
      end()
    }, CODEX_SETTLE_MS.turn)
  }
  const check = async () => {
    if (ended || checking || active) return
    checking = true
    try {
      const verifyUntil = Date.now() + CODEX_SETTLE_MS.verify
      await refresh(verifyUntil)
      if (ended) return
      if (settlement) {
        clearTimeout(settleTimer)
        settleTimer = undefined
        const pending = settlement
        for (const before of pending.work) {
          const current = work.entries.get(before.id)
          if (!current || current.threadId !== before.threadId || current.processId !== before.processId) throw Error('Codex background ownership changed during cleanup.')
          if (current.status === 'running') {
            if (current.kind === 'terminal' && current.processId && retained.get(current.id) === current.processId && host.instance) current.disposition = 'keep'
            else if (current.kind === 'terminal' && current.processId && current.intentionalStop) {
              await terminate(current, verifyUntil)
              if (ended) return
            } else if (current.kind === 'agent' || pending.polled.has(current.id)) current.disposition = 'await'
            else throw Error(`Background work ${current.id} is still running; neither a necessary wait nor service retention could be verified.`)
          } else if (current.status === 'unknown') throw Error(`Background work ${current.id} disappeared without a verified result.`)
          else {
            if (!current.intentionalStop && replySnapshots.get(current.id) !== snapshot(current)) {
              if (before.status === 'running' && (current.kind === 'agent' || pending.polled.has(current.id))) continue
              throw Error(`Codex did not deliver the new result for ${current.id} in a final reply.`)
            }
            current.disposition = current.intentionalStop ? 'stopped' : 'collected'
          }
        }
        settlement = undefined
      }
      const outstanding = work.work().filter(w => offered.get(w.id) !== snapshot(w) && presented.get(w.id) !== snapshot(w) && w.disposition !== 'keep' && w.disposition !== 'unconfirmed' && !(w.intentionalStop && hasResult(w)))
      if (outstanding.length) {
        const entries = batch(outstanding).map(w => ({ ...w }))
        for (const entry of entries) offered.set(entry.id, snapshot(entry))
        settlement = { work: entries, polled: new Set() }
        armCleanup()
        await start(settlementPrompt(entries, execution, !!host.instance))
        return
      }
      const awaited = work.work().filter(w => w.status === 'running' && w.disposition !== 'keep' && w.disposition !== 'unconfirmed')
      if (awaited.length) { count(awaited.length); schedule(); return }
      count(0)
      await finishManaged(Date.now() + CODEX_SETTLE_MS.verify)
    } catch (e) {
      note(e instanceof Error ? e.message : String(e))
      end(cleanup.detail)
    } finally { checking = false; if (!ended && !active) schedule() }
  }
  const rpc = connect(io.stdout, io.stdin, msg => {
    if (ended) return
    if (msg.id !== undefined) {
      // Never silently grant an approval the user's command did not grant.
      rpc.refuse(msg.id, 'WildCrane cannot answer interactive requests in an unattended run.')
      const reason = `Codex requested interaction: ${msg.method}`
      end(reason, makeFailure('runtime', reason, { code: 'provider_refused' }))
      return
    }
    const p = obj(msg.params)
    if (msg.method === 'wildcrane/cleanup') {
      if (p.status === 'confirmed') hostCleanup = 'confirmed'
      else if (p.status === 'unconfirmed') {
        hostCleanup = 'unconfirmed'
        note(str(p.diagnostic) || 'Codex cleanup is unconfirmed.')
      }
      return
    }
    const source = str(p.threadId)
    if (!work.own(source)) return
    if (msg.method === 'item/commandExecution/terminalInteraction') {
      const turnId = str(p.turnId)
      if (source === threadId && (!active || historicalTurns.has(turnId) || completedTurns.has(turnId) || currentTurn && turnId && currentTurn !== turnId)) return
      const w = work.entries.get(terminalKey(source, str(p.itemId)))
      if (w && w.processId && w.processId === p.processId && w.status === 'running') {
        if (str(p.stdin).includes('\u0003')) w.intentionalStop = true
        else if (settlement && p.stdin === '') settlement.polled.add(w.id)
        armCleanup()
      }
    }
    if (msg.method === 'item/started' || msg.method === 'item/completed') {
      const raw = obj(p.item)
      work.observe(source, raw)
      const itemTurn = str(p.turnId)
      if (source === threadId && submitted && active && itemTurn === currentTurn && itemTurn &&
          raw.type === 'commandExecution' && str(raw.id)) {
        const id = terminalKey(source, str(raw.id))
        if (!retained.has(id)) ownCommands.add(id)
      }
      if (source === threadId && active && msg.method === 'item/completed' && !historicalTurns.has(itemTurn)) observeVisibleResults(raw)
      armCleanup()
      if (source === threadId && obj(p.item).type !== 'agentMessage') item(obj(p.item), msg.method === 'item/completed', false)
    }
    const turnId = str(p.turnId) || str(obj(p.turn).id)
    const main = source === threadId
    const live = main ? !historicalTurns.has(turnId) && (!currentTurn || !turnId || currentTurn === turnId)
      : work.entries.get(`agent:${source}`)?.status === 'running'
    const delta = str(p.delta)
    if (submitted && live && delta) {
      if (['item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'].includes(msg.method ?? '')) {
        if (main) {
          if (msg.method?.startsWith('item/reasoning/')) thinking()
          else recovered()
        }
        io.activity?.()
      }
      const terminal = terminalKey(source, str(p.itemId))
      if (msg.method === 'item/commandExecution/outputDelta' && work.entries.get(terminal)?.status === 'running'
        && freshOutput(terminal, toolOutput(delta))) io.activity?.()
    }
    if (!main) {
      if (live && msg.method === 'item/completed') {
        const item = obj(p.item)
        if (freshOutput(`${source}:${str(item.id)}`, toolOutput(str(item.text) || str(item.aggregatedOutput)))) io.activity?.()
      }
      if (msg.method === 'turn/completed') { work.observeTurn(source, obj(p.turn)); armCleanup() }
      childUpdates(); return
    }
    if (!live) return
    if (msg.method === 'turn/started') { if (!submitted || completedTurns.has(turnId)) return; currentTurn = turnId; active = true; began(); return }
    if (submitted && msg.method === 'item/agentMessage/delta' && Date.now() - contentAt >= 1000) {
      began(); contentAt = Date.now(); io.event?.({ kind: 'phase', data: { phase: 'started', at: new Date().toISOString(), contentAt: new Date(contentAt).toISOString() } })
    }
    if (msg.method === 'item/started' || msg.method === 'item/completed') { recovered(); item(obj(p.item), msg.method === 'item/completed', !completedTurns.has(turnId)) }
    if (msg.method === 'thread/tokenUsage/updated') {
      if (!submitted) return
      const token = obj(p.tokenUsage)
      const counts = obj(token.total)
      const input = Number(counts.inputTokens) || 0
      const read = Number(counts.cachedInputTokens) || 0
      const write = Number(counts.cacheWriteInputTokens) || 0
      total = { input: Math.max(0, input - read - write), cacheRead: read, cacheCreation: write, output: Number(counts.outputTokens) || 0 }
      const last = obj(token.last)
      if (!baseline && Object.keys(last).length) {
        const cached = Number(last.cachedInputTokens) || 0
        const written = Number(last.cacheWriteInputTokens) || 0
        baseline = ownUsage(total, { input: Math.max(0, (Number(last.inputTokens) || 0) - cached - written), cacheRead: cached, cacheCreation: written, output: Number(last.outputTokens) || 0 })
      }
      context = { used: (Number(last.inputTokens) || 0) + (Number(last.outputTokens) || 0), ...(Number(token.modelContextWindow) > 0 ? { limit: Number(token.modelContextWindow) } : {}) }
      io.gotContext?.(context)
    }
    if (msg.method === 'error') {
      const failure = codexFailure(p.error, 'Codex failed.')
      if (p.willRetry === true && submitted && active && !idling) {
        status = 'retrying'
        io.log(`[Codex recovery] ${failure.code ?? 'error'}: ${failure.summary}\n`)
        io.event?.({ kind: 'status', data: { state: 'retrying', source: 'codex', code: failure.code } })

      } else if (p.willRetry !== true) end(failure.summary, failure)
    }
    if (msg.method === 'turn/completed') {
      const turn = obj(p.turn)
      const id = str(turn.id)
      if (completedTurns.has(id)) return
      completedTurns.add(id)
      for (const raw of list(turn.items)) { work.observe(threadId, raw); observeVisibleResults(raw); item(raw, true) }
      if (idling) return
      if (turn.status !== 'completed') {
        const reason = str(obj(turn.error).message) || `Codex turn ${str(turn.status)}.`
        const failure = turn.status === 'failed' ? codexFailure(turn.error, reason) : makeFailure('runtime', reason, { code: 'turn_stopped', detail: reason })
        end(reason, failure)
        return
      }
      active = false
      clearTimeout(settleTimer)
      settleTimer = undefined
      work.freeze()
      for (const [id, value] of replySnapshots) presented.set(id, value)
      const reply = settlement?.reply
      const update = str(reply?.text).trim()
      if (update && update !== 'No update.') {
        settlementReplies.push(update)
        emit('item.completed', { item: { ...reply, type: 'agent_message', phase: 'commentary' } })
      }
      count(work.work().filter(w => w.status === 'running' && w.disposition !== 'keep').length)
      void check()
    }
  })
  commandCheck(() => {
    if (ended || idling || !threadId || commandProbeFailed) return false
    const running = (id: string) => ownCommands.has(id) && work.entries.get(id)?.status === 'running'
    const now = Date.now()
    if (!checkingCommands && now - commandCheckedAt >= 1_000 && [...ownCommands].some(running)) {
      checkingCommands = true
      let settled = false
      void bounded(activeTerminalHandles(rpc, threadId, () => !ended && !idling && !settled),
        2_000, 'Codex background verification timed out.').then(handles => {
        commandHandles = handles
        commandCheckedAt = Date.now()
      }, () => { commandProbeFailed = true }).finally(() => {
        settled = true
        checkingCommands = false
      })
    }
    return now - commandCheckedAt <= 3_000 && [...commandHandles].some(([id, handle]) => {
      if (!running(id)) return false
      const observed = work.entries.get(id)?.processId
      return !observed || observed === handle
    })
  })
  try {
    if (io.signal?.aborted) { cancelled(); return done }
    if (io.idleSignal?.aborted) { void idle(); return done }
    phase('preparing')
    const initialized = await bounded(rpc.call('initialize', { clientInfo: { name: 'wildcrane', version: '1' }, capabilities: { experimentalApi: true } }), preparingUntil - Date.now(), 'Codex initialize timed out.')
    initializedConnection = true
    host = obj(initialized.wildcrane)
    if (host.instance) cleanup.instance = str(host.instance)
    phase('initialized')
    rpc.notify('initialized')
    const mode = options.mode ?? (io.resumeId ? 'resume' : undefined)
    const method = `thread/${mode ?? 'start'}`
    const params = { cwd: options.cwd ?? io.cwd, ...(mode ? { threadId: options.threadId ?? io.resumeId } : {}) }
    let response: Json | undefined
    let waiting = false
    while (!ended && !response) {
      try {
        response = await bounded(rpc.call(method, params), preparingUntil - Date.now(), `Codex ${method} timed out.`)
      } catch (error) {
        const failure = error instanceof RpcError ? codexFailure(error.data, error.message) : undefined
        if (mode === 'fork' && error instanceof RpcError && (isSessionMissingFailure(failure) || isSessionMissingText(error.message))) {
          end(error.message, makeFailure('runtime', error.message, { code: 'codex_fork_source_missing', detail: failure?.detail ?? error.message }))
          return done
        }
        if (mode !== 'fork' || failure?.code !== 'codex_source_busy') throw error
        if (!waiting) {
          waiting = true
          io.event?.({ kind: 'log', data: { text: failure.summary } })
        }
        await delay(500, undefined, { signal: io.signal })
        preparingUntil = Date.now() + CONVERSATION_MS.prepare
      }
    }
    if (ended || !response) return done
    const thread = obj(response.thread)
    for (const turn of list(thread.turns)) historicalTurns.add(str(turn.id))
    threadId = str(thread.id)
    if (!threadId) throw Error('Codex did not return a thread id.')
    if (mode === 'resume' && threadId !== params.threadId) throw Error('Codex did not return the requested session.')
    work.root(threadId, list(response.retainedThreads).map(t => str(t.id)))
    for (const terminal of list(response.retainedTerminals)) retained.set(terminalKey(str(terminal.threadId), str(terminal.itemId)), str(terminal.processId))
    provider = str(thread.modelProvider) || undefined
    model = str(response.model) || str(thread.model) || undefined
    if (model) io.gotModel(model)
    io.gotResumeId(threadId)
    baseline = readCodexRunFacts(threadId)?.turns?.at(-1)?.total
      ?? (!options.threadId && !io.resumeId ? ZERO_USAGE : undefined)
    emit('thread.started', { thread_id: threadId })
    if (Date.now() >= preparingUntil) throw Error('Codex preparation timed out.')
    phase('ready')
    await start(io.prompt, options.images)
  } catch (e) {
    const failure = e instanceof RpcError ? codexFailure(e.data, e.message) : executionFailure(e)
    end(failure.summary, failure)
  }
  return done
}
