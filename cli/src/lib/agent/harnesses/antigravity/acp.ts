import { translating } from '../../language'
import { compareVersions } from '../../locate'
import { isSessionMissingFailure, makeFailure } from '../../retry'
import { bounded } from '../../../shared/conversation'
import { ACP_STOP_REASONS, acpToolOutput, acpUsage, createAcpClient } from '../shared/acp'
import { isPollingTool } from '../shared/events'
import { ExecutionError, providerFailure } from '../shared/failures'
import { num, obj, str } from '../shared/json'
import { RpcError } from '../shared/rpc'
import { ANTIGRAVITY_ACP_VERSION, antigravityFailure, antigravityImageReads, antigravityResumeFailure, permissionDenied } from './diagnostics'
import { antigravityAccounting } from './session'
import type { TurnEnd } from '../shared/client'

export function antigravityAcpClient(conversations: string, wanted?: string, effort?: string) {
  const variant = wanted && /^(.*)-(low|medium|high|xhigh|max)$/i.exec(wanted)
  return createAcpClient({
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
        async resume({ rpc, cwd, until }, sessionId) {
          try {
            const opened = await bounded(rpc.call('session/resume', { sessionId, cwd, mcpServers: [] }),
              until - Date.now(), 'ACP session/resume timed out.')
            if (opened.sessionId !== undefined && opened.sessionId !== sessionId) throw antigravityResumeFailure(true)
            return opened
          } catch (error) {
            if (error instanceof RpcError && (/failed to read session|invalid session id/i.test(error.message)
              || isSessionMissingFailure(providerFailure(error.data, error.message)))) throw antigravityResumeFailure()
            throw error
          }
        },
        preparingPrompt(id, files) {
          account = antigravityAccounting(conversations, id)
          imageReads = antigravityImageReads(io.cwd, files)
        },
        update(change, events) {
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
          const usage = acpUsage(done.usage)
          return account?.(usage) ?? {}
        },
        stopFailure(stopReason) {
          return stopReason === 'cancelled' || io.signal?.aborted
            ? antigravityFailure(ACP_STOP_REASONS.cancelled!, undefined, true)
            : denied ? antigravityFailure(denied)
            : stopReason !== 'end_turn' ? makeFailure('runtime', ACP_STOP_REASONS[stopReason] ?? 'Antigravity returned no successful result.', { code: stopReason || 'result_missing' })
            : imageReads?.failure()
        },
        diagnose(error, failure) {
          const reason = error instanceof Error ? error.message : String(error)
          if (io.signal?.aborted) failure = antigravityFailure(reason, undefined, true)
          else if (denied) failure = antigravityFailure(denied)
          else if (!(error instanceof ExecutionError) || error.failure.code === 'connection_lost') {
            failure = antigravityFailure(reason, error instanceof RpcError ? error.data : undefined)
          }
          return { error: failure.summary, failure }
        },
        partialSpend(submitted) {
          return { ...account?.(), ...(submitted ? { costIncomplete: true } : {}) }
        },
      }
    },
  })
}
