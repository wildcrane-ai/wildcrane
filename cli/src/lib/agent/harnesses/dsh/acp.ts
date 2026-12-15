import { bounded } from '../../../shared/conversation'
import { DSH_CREDENTIAL_ERRORS } from '../../../shared/dsh-credentials'
import { makeFailure } from '../../retry'
import { sessionMissingMessage } from '../shared/failures'
import { compareVersions } from '../../locate'
import { acpSelect, advertisedFork, closeAcpSession, createAcpClient, hasSessionCapability, loadSession, setAcpOption } from '../shared/acp'
import { applyAcpReasoning, reasoningFallback } from '../shared/acp-reasoning'
import { obj, str } from '../shared/json'
import { RpcError } from '../shared/rpc'
import { dshEstimateLine, dshSpend, type DshPricing } from './cost'
import { dshMeta, dshProgress } from './progress'

const missingSession = (error: RpcError) => error.code === -32602 &&
  (sessionMissingMessage(error.message) || sessionMissingMessage(str(error.data)))

const openFork = advertisedFork('DSH', { isMissingSource: missingSession })

export function dshAcpClient({ model, reasoning, endpointModel, pricing, forkSource }: {
  model?: string
  reasoning?: string
  endpointModel: boolean
  pricing: DshPricing
  forkSource?: string
}) {
  return createAcpClient({
    costKey: 'dsh', allowZeroWithoutBaseline: true, model, sessionScopedPermissions: 'fork',
    cancelOnAbort: true, progressFromToolsAndThought: true,
    fork: forkSource ? { source: forkSource, open: openFork } : undefined,
    extend(io) {
      const models = new Set<string>()
      return {
        isMissingSession: missingSession,
        async resume(session, id) {
          const { rpc, capabilities, cwd, until } = session
          if (hasSessionCapability(capabilities, 'resume')) {
            try {
              return await bounded(rpc.call('session/resume', { sessionId: id, cwd, mcpServers: [] }),
                until - Date.now(), 'ACP session/resume timed out.')
            } catch (error) {
              if (!(error instanceof RpcError) || error.code !== -32601) throw error
            }
          }
          return loadSession(session, id)
        },
        close: closeAcpSession,
        async configure(session, id, config, _initialized, log) {
          const { current } = acpSelect(config, 'effort')
          const reapply = endpointModel && id === io.resumeId && !!current
          if (reasoning) {
            const applied = await applyAcpReasoning(session, id, config, 'effort', reasoning)
            if (!applied) log(reasoningFallback('DSH', reasoning) + '\n')
            else if (!reapply || current !== reasoning) return
          }
          // Reapply the current effort with the launch model on endpoint resume.
          if (!reapply) return
          try {
            await setAcpOption(session, id, 'effort', current)
          } catch (error) {
            if (!(error instanceof RpcError) || (error.code !== -32601 && error.code !== -32602)) throw error
          }
        },
        projectUpdate: dshProgress(),
        acceptsImages(initialized, config) {
          // Legacy ACP advertises attachment storage even for the text-only DeepSeek adapter.
          const version = str(obj(initialized.agentInfo).version)
          if (!version || (compareVersions(version, '0.4.14') ?? 1) > 0) return true
          const selected = acpSelect(config, 'model').current || model || ''
          const deepseek = selected.includes('::') ? selected.startsWith('deepseek-official::') : selected.startsWith('deepseek-')
          return !endpointModel && !deepseek
        },
        update(change) {
          if (change.sessionUpdate !== 'agent_message_chunk') return
          const meta = dshMeta(change)
          const model = str(meta.model).trim()
          if (model && meta.event === 'assistant_message' && !meta.subagent) {
            models.add(model)
            io.gotModel(model)
          }
        },
        retryImagesAsPaths(error) {
          // The bridge rejects these inputs before enqueueing the prompt.
          return error.code === -32602 && /unsupported prompt content type: image|image prompt has no verified consumer|unsupported image media type|unsupported or malformed image data/i.test(error.message)
        },
        spend(done, model, usd, _hasTotal, log) {
          const cost = dshSpend(done.usage, models.size ? [...models] : model ? [model] : [], pricing, usd)
          const line = dshEstimateLine(cost)
          if (line) log(line)
          return cost
        },
        diagnose(error, failure) {
          if (!(error instanceof RpcError)) return
          const data = obj(error.data)
          const detail = [error.message, str(error.data), str(data.code), str(data.type)].filter(Boolean).join(' ')
          const status = data.status
          const missing = /no API key for provider route|missing (?:an? )?(?:API key|credentials?)|no (?:saved )?(?:API key|credentials?)|run .?dsh-acp login/i.test(detail)
          let code: string
          if (missing) code = 'credential_missing'
          else if (status === 402 || /\b402\b|insufficient[_ -](?:quota|balance|credits?)|\bquota[_ -](?:exhausted|exceeded)\b|\bexceeded (?:your )?(?:current )?quota\b|\bbilling[_ -]hard[_ -]limit\b/i.test(detail)) code = 'quota_exhausted'
          else if (failure.code === 'rate_limited' || /\b429\b|\brate[_ -]?limit(?:ed|[_ -]error)?\b|too many requests/i.test(detail)) code = 'dsh_rate_limited'
          else if (error.code === -32000 || failure.code === 'provider_refused' || /\b(?:401|403|unauthorized|forbidden)\b|(?:invalid|incorrect|expired|revoked)[_ -]api[_ -]key|authentication[_ -](?:error|failed)/i.test(detail)) code = 'provider_refused'
          else return
          const summary = missing && !endpointModel ? DSH_CREDENTIAL_ERRORS.missing : error.message
          return { error: summary, failure: makeFailure('runtime', summary, { code, detail: error.message, retryAfterMs: failure.retryAfterMs }) }
        },
        partialSpend(_submitted, costUsd) {
          return { costUsd, ...(costUsd !== undefined ? { costSource: 'upstream' } : {}) }
        },
      }
    },
  })
}
