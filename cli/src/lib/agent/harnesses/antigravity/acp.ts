import { translating } from '../../language'
import { compareVersions } from '../../locate'
import { antigravityProviderFailure, makeFailure, type ExecutionFailure } from '../../retry'
import { bounded } from '../../../shared/conversation'
import { ACP_STOP_REASONS, acpToolOutput, acpUsage, createAcpClient } from '../shared/acp'
import { isPollingTool } from '../shared/events'
import { ExecutionError, sessionMissingMessage } from '../shared/failures'
import { num, obj, str } from '../shared/json'
import { RpcError } from '../shared/rpc'
import { ANTIGRAVITY_ACP_VERSION, antigravityCancelled, antigravityFailure, antigravityImageReads, antigravityQuotaNotice, antigravityResumeFailure, permissionDenied } from './diagnostics'
import { antigravityAccounting, type TerminalError } from './session'
import type { TurnEnd } from '../shared/client'

const MAX_PROMPT_BYTES = 185_000

export function antigravityAcpClient(conversations: string, wanted?: string, effort?: string, systemPrompt?: string) {
  const variant = wanted && /^(.*)-(low|medium|high|xhigh|max)$/i.exec(wanted)
  const client = createAcpClient({
    model: variant ? variant[1] : wanted,
    config: { thought_level: effort || (variant ? variant[2]!.toLowerCase() : undefined) },
    modelConfigOnly: true,
    sessionScopedPermissions: true,
    cancelOnAbort: true,
    progressFromToolsAndThought: true,
    usageUpdatesReportContext: false,
    imageReadError(file, error) {
      const summary = translating() ? `无法打开 Antigravity 图片附件 ${file}。` : `Could not open Antigravity image attachment ${file}.`
      return new ExecutionError(makeFailure('runtime', summary, { code: 'execution_blocked', detail: String(error) }))
    },
    extend(io) {
      let account: ReturnType<typeof antigravityAccounting> | undefined
      let terminalError: TerminalError | undefined
      let quotaFailure: ExecutionFailure | undefined
      const quota = antigravityQuotaNotice()
      let failedSpend: Pick<TurnEnd, 'usage' | 'context' | 'costUsd' | 'costIncomplete'> | undefined
      let imageReads: ReturnType<typeof antigravityImageReads> | undefined
      let denied: string | undefined
      let context: TurnEnd['context']
      const calls = new Set<string>()
      return {
        validate(initialized, capabilities) {
          const resume = obj(capabilities.sessionCapabilities).resume
          const version = str(obj(initialized.agentInfo).version)
          if (!resume || typeof resume !== 'object' || (version && (compareVersions(version, ANTIGRAVITY_ACP_VERSION) ?? 0) < 0)) {
            const summary = translating()
              ? `请将 Antigravity CLI 升级到 ${ANTIGRAVITY_ACP_VERSION} 或更高版本。`
              : `Update Antigravity CLI to ${ANTIGRAVITY_ACP_VERSION} or later.`
            throw new ExecutionError(makeFailure('runtime', summary, { code: 'execution_blocked' }))
          }
        },
        sessionMeta(capabilities, log) {
          if (!systemPrompt) return
          const native = obj(obj(capabilities._meta).antigravity)
          if (obj(native.systemPrompt).append === true) {
            return { antigravity: { systemPrompt: { append: systemPrompt } } }
          }
          log(translating()
            ? '[board] 此版本的 Antigravity CLI 不支持追加系统提示词，本次沿用项目已有规则。\n'
            : '[board] This Antigravity CLI does not advertise system prompt append. This run uses the existing project rules.\n')
        },
        async resume({ rpc, cwd, until }, sessionId, meta) {
          try {
            const opened = await bounded(rpc.call('session/resume', { sessionId, cwd, mcpServers: [], _meta: meta }),
              until - Date.now(), 'ACP session/resume timed out.')
            if (opened.sessionId !== undefined && opened.sessionId !== sessionId) throw antigravityResumeFailure(true)
            return opened
          } catch (error) {
            if (error instanceof RpcError) {
              const { code, status, statusCode, httpStatus, error: nested } = obj(error.data)
              if (code === 'session_not_found' || status === undefined && statusCode === undefined && httpStatus === undefined
                && code === undefined && nested === undefined && (error.code === undefined || error.code < 0)
                && (/^(?:failed to read session|invalid session id)\b/i.test(error.message) || sessionMissingMessage(error.message))) {
                throw antigravityResumeFailure()
              }
            }
            throw error
          }
        },
        preparingPrompt(id, files) {
          account = antigravityAccounting(conversations, id)
          imageReads = antigravityImageReads(io.cwd, files)
        },
        validatePromptText(text) {
          const bytes = Buffer.byteLength(text, 'utf8')
          if (bytes <= MAX_PROMPT_BYTES) return
          const summary = translating()
            ? `Antigravity 提示词为 ${bytes} 字节，超过 ${MAX_PROMPT_BYTES} 字节上限。请缩短文本，或让 Antigravity 读取文件。`
            : `The Antigravity prompt is ${bytes} bytes and exceeds the ${MAX_PROMPT_BYTES}-byte limit. Shorten the text or ask Antigravity to read a file.`
          throw new ExecutionError(makeFailure('runtime', summary, { code: 'execution_blocked' }))
        },
        update(change, events) {
          quota.update(change)
          const kind = change.sessionUpdate
          if (kind === 'usage_update' && num(change.used) > 0) {
            const reading = account?.().context
            if (reading && (reading.used !== context?.used || reading.limit !== context?.limit)) {
              context = reading
              io.gotContext?.(reading)
            }
          }
          if (kind !== 'tool_call' && kind !== 'tool_call_update') return
          const reason = acpToolOutput(change) || str(change.rawOutput)
          if (change.status === 'failed' && permissionDenied(reason)) denied ??= reason
          imageReads?.update(change, reason)
          const id = str(change.toolCallId)
          const name = str(change.name)
          if (isPollingTool(name)) change.title = name
          const input = obj(change.rawInput ?? change.args)
          change.rawInput = {
            ...input, path: input.path ?? input.Path ?? input.AbsolutePath ?? input.TargetFile,
            command: input.command ?? input.CommandLine,
          }
          if (id && !calls.has(id)) {
            calls.add(id)
            if (kind === 'tool_call_update') events.update({ ...change, sessionUpdate: 'tool_call', status: 'pending' })
          }
        },
        permissionRequested(params) {
          denied ??= `Permission denied: ${str(obj(params.toolCall).title) || 'Antigravity tool'}`
        },
        spend(done) {
          quotaFailure = quota.failure(done)
          const usage = acpUsage(done.usage)
          const { terminalError: error, ...spend } = account?.(usage, true) ?? {}
          terminalError = error
          return spend
        },
        stopFailure(stopReason) {
          return stopReason === 'cancelled' || io.signal?.aborted
            ? antigravityCancelled(ACP_STOP_REASONS.cancelled!)
            : denied ? makeFailure('runtime', denied, { code: 'permission_denied' })
            : stopReason !== 'end_turn' ? makeFailure('runtime', ACP_STOP_REASONS[stopReason] ?? 'Antigravity returned no successful result.', { code: stopReason || 'result_missing' })
            : quotaFailure ?? imageReads?.failure() ?? (terminalError && antigravityFailure({ terminal: terminalError }))
        },
        diagnose(error, failure) {
          const reason = error instanceof Error ? error.message : String(error)
          if (io.signal?.aborted) failure = antigravityCancelled(reason)
          else if (denied) failure = makeFailure('runtime', denied, { code: 'permission_denied' })
          else if (!(error instanceof ExecutionError) || error.failure.code === 'connection_lost') {
            const { terminalError, ...spend } = account?.(undefined, true) ?? {}
            failedSpend = spend
            failure = antigravityFailure({
              terminal: terminalError,
              error,
              transportLost: error instanceof ExecutionError && error.failure.code === 'connection_lost',
              submitted: !!account,
            })
          }
          return { error: failure.summary, failure }
        },
        partialSpend(submitted) {
          return { ...(failedSpend ?? account?.()), ...(submitted ? { costIncomplete: true } : {}) }
        },
      }
    },
  })
  return {
    ...client,
    async turn(io: Parameters<typeof client.turn>[0]) {
      const end = await client.turn(io)
      return antigravityProviderFailure(end.failure) ? { ...end, result: undefined } : end
    },
  }
}
