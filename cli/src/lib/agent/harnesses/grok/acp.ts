import { isSessionMissingFailure, makeFailure } from '../../retry'
import { bounded } from '../../../shared/conversation'
import { acpSelect, acpUsage, createAcpClient, distinctForkId, FORK_UNAVAILABLE } from '../shared/acp'
import { applyAcpReasoning, reasoningFallback } from '../shared/acp-reasoning'
import { acpCostFile } from '../shared/acp-cost'
import { readFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TurnEnd } from '../shared/client'
import { ExecutionError, providerFailure, sessionMissingMessage } from '../shared/failures'
import { num, obj, str, type Json } from '../shared/json'
import { RpcError, type Rpc } from '../shared/rpc'
import { grokModelState } from './models'
import { authenticateGrok, grokRetryDiagnostics, grokSessionMissing, grokSupportsImages, GROK_INITIALIZE_META } from './protocol'

const GROK_SESSION_INFO_TIMEOUT_MS = 3_000

async function grokContext(rpc: Rpc, sessionId: string): Promise<TurnEnd['context']> {
  const answer = await bounded(rpc.call('_x.ai/session/info', { sessionId }),
    GROK_SESSION_INFO_TIMEOUT_MS, 'Grok ACP session info timed out.').catch(() => undefined)
  const info = obj(answer?.result)
  if (answer?.error != null || info.sessionId !== sessionId) return
  const { used, total } = obj(info.context)
  if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 &&
      typeof total === 'number' && Number.isSafeInteger(total) && total > 0) {
    return { used, limit: total }
  }
}

async function grokSourceCwd(rpc: Rpc, sessionId: string, cwd: string, until: number): Promise<string | undefined> {
  try {
    const state = await bounded(rpc.call('_x.ai/session/state', { sessionId, cwd }),
      until - Date.now(), 'Grok ACP session lookup timed out.')
    const info = obj(obj(state.summary).info)
    if (info.id !== sessionId || !str(info.cwd).trim()) throw Error('Grok ACP returned invalid source session metadata.')
    return str(info.cwd)
  } catch (error) {
    if (!(error instanceof RpcError) || error.code !== -32601) throw error
  }

  // Older versions can list sessions across working directories without the state extension.
  let cursor: string | undefined
  const cursors = new Set<string>()
  do {
    const page = await bounded(rpc.call('session/list', { cursor }), until - Date.now(), 'Grok ACP session lookup timed out.')
    if (!Array.isArray(page.sessions)) throw Error('Grok ACP returned an invalid session list.')
    const source = page.sessions.map(obj).find(session => session.sessionId === sessionId)
    if (source) {
      if (!str(source.cwd).trim()) throw Error('Grok ACP returned invalid source session metadata.')
      return str(source.cwd)
    }
    cursor = str(page.nextCursor)
    if (cursors.has(cursor)) throw Error('Grok ACP repeated a session list cursor.')
    cursors.add(cursor)
  } while (cursor)
}

async function forkGrokSession(rpc: Rpc, cwd: string, source: string, until: number) {
  let method = 'session lookup'
  try {
    const sourceCwd = await grokSourceCwd(rpc, source, cwd, until)
    if (!sourceCwd) throw new ExecutionError(makeFailure('runtime', 'Grok fork source session not found.', { code: FORK_UNAVAILABLE }))
    method = '_x.ai/session/fork'
    const opened = await bounded(rpc.call(method, { sourceSessionId: source, sourceCwd, newCwd: cwd }),
      until - Date.now(), `Grok ACP ${method} timed out.`)
    const sessionId = distinctForkId(opened.newSessionId, source, 'Grok ACP fork')
    const inherited = readEffort(sourceCwd, source)
    if (inherited) rememberEffort(cwd, sessionId, inherited)
    return { sessionId, opened, load: true }
  } catch (error) {
    if (!(error instanceof RpcError)) throw error
    const failure = providerFailure(error.data, error.message)
    const missing = grokSessionMissing(error) || isSessionMissingFailure(failure) || failure.code === 'provider_failed'
      && (sessionMissingMessage(error.message) || sessionMissingMessage(str(error.data)))
      || method === '_x.ai/session/fork' && error.code === -32603
        && (obj(error.data).code === 'not_found' || /^No such file or directory \(os error 2\)$/.test(str(error.data)))
    if (error.code !== -32601 && !missing) throw error
    throw new ExecutionError(makeFailure('runtime', missing ? 'Grok fork source session not found.' : 'Grok ACP session forking is unavailable.', {
      code: FORK_UNAVAILABLE, detail: `${method}: ${error.message} (ACP ${error.code ?? 'error'})`,
    }))
  }
}

// A price in xAI's exact integer ticks, in the dollars the board keeps everywhere else.
// The field is absent — never zero — whenever the server's cost was partial, so nothing is
// shown rather than a bill that is too small.
const TICKS_PER_USD = 1e10

function ticksUsd(value: unknown): number | undefined {
  const ticks = num(value)
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? ticks / TICKS_PER_USD : undefined
}

function grokUsage(raw: Json) {
  const usage = acpUsage(raw)
  if (!usage) return
  // Grok includes cached tokens in inputTokens.
  usage.input = Math.max(usage.input - usage.cacheRead - usage.cacheCreation, 0)
  return usage
}

const effortFile = (cwd: string, id: string) => `${acpCostFile('grok', cwd, id)}.reasoning`

function readEffort(cwd: string, id: string): string {
  try { return readFileSync(effortFile(cwd, id), 'utf8') } catch { return '' }
}

function rememberEffort(cwd: string, id: string, value: string): void {
  const file = effortFile(cwd, id)
  if (!value) return rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, value, { mode: 0o600 })
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

export function grokAcpClient(model?: string, forkSource?: string, reasoning?: string) {
  return createAcpClient({
    costKey: 'grok', model, requireNativeImages: true, sessionScopedPermissions: true,
    initializeMeta: GROK_INITIALIZE_META, cancelOnAbort: true,
    usageUpdatesReportContext: false, preferModelConfig: true,
    fork: forkSource ? { source: forkSource, open: ({ rpc, cwd, until }, source) => forkGrokSession(rpc, cwd, source, until) } : undefined,
    extend: io => ({
      authenticate: authenticateGrok,
      isMissingSession: grokSessionMissing,
      supportsImages: grokSupportsImages,
      ...grokRetryDiagnostics(),
      async configure(session, id, config, initialized, log) {
        const option = 'reasoning_effort'
        const state = grokModelState(initialized)
        const active = acpSelect(config, 'model').current || str(obj(config.models).currentModelId) || model || state.current
        const picked = state.models.find(entry => entry.id === active)
        const previous = readEffort(io.cwd, id)
        if (model && reasoning && picked?.reasoning.some(choice => choice.value === reasoning)
            && await applyAcpReasoning(session, id, config, option, reasoning)) {
          if (acpSelect(config, option).current !== reasoning || previous) rememberEffort(io.cwd, id, reasoning)
          return
        }
        if (reasoning) log(`[board] ${reasoningFallback('Grok Build', reasoning)}\n`)
        if (!previous) return
        const { current } = acpSelect(config, option)
        if (current && (current !== previous || picked?.defaultEffort && await applyAcpReasoning(session, id, config, option, picked.defaultEffort))) {
          rememberEffort(io.cwd, id, '')
        } else {
          log('[board] Grok Build could not restore the upstream reasoning effort for this session.\n')
        }
      },
      spend(done, _model, usd, hasTotal) {
        const spent = obj(obj(done._meta).usage)
        return {
          usage: acpUsage(done.usage) ?? grokUsage(spent),
          costUsd: (!forkSource || io.resumeId) && hasTotal ? usd : usd ?? ticksUsd(spent.costUsdTicks),
        }
      },
      readContext: grokContext,
    }),
  })
}
