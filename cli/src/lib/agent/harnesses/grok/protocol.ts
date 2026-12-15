import { makeFailure, type ExecutionFailure } from '../../retry'
import { bounded } from '../../../shared/conversation'
import type { AcpSession } from '../shared/acp'
import { providerFailure } from '../shared/failures'
import { obj, str, type Json } from '../shared/json'
import { RpcError } from '../shared/rpc'

export const GROK_INITIALIZE_META = {
  clientIdentifier: 'ai4kanban',
  clientType: 'generic',
  startupHints: { nonInteractive: true, skipGitStatus: true, skipProjectLayout: true },
}

export async function authenticateGrok({ rpc, until }: AcpSession, initialized: Json): Promise<void> {
  const methods = new Set((Array.isArray(initialized.authMethods) ? initialized.authMethods : []).map(method => str(obj(method).id)))
  const preferred = str(obj(initialized._meta).defaultAuthMethodId)
  const methodId = preferred && methods.has(preferred) ? preferred
    : ['cached_token', 'xai.api_key'].find(method => methods.has(method))
  if (methodId) {
    await bounded(rpc.call('authenticate', { methodId }), until - Date.now(), 'Grok ACP authenticate timed out.')
  }
}

export function grokSupportsImages(initialized: Json): boolean {
  const image = obj(obj(initialized.agentCapabilities).promptCapabilities).image
  // Grok 1.x can consume native image blocks despite advertising image: false.
  return image === true || image === false && /^v?1\./.test(str(obj(initialized.agentInfo).version))
}

export const grokSessionMissing = (error: RpcError): boolean => obj(error.data).code === 'FS_NOT_FOUND'

const RETRY_CODES = new Map([
  ['auth', 'unauthenticated'],
  ['context_length', 'context_window_exceeded'],
  ['rate_limited', 'rate_limited'],
  ['api', 'provider_failed'],
])

function grokRetryCode(retry: Json): string | undefined {
  return RETRY_CODES.get(str(retry.error_type)) ?? (retry.is_rate_limited === true ? 'rate_limited' : undefined)
}

function grokFailure(error: RpcError, failure: ExecutionFailure, retry: Json = {}): ExecutionFailure {
  const retryCode = grokRetryCode(retry)
  if (error.code !== -32003 && error.code !== -32603 && !(error.code === -32602 && retryCode === 'context_window_exceeded')) return failure

  const data = obj(error.data)
  const status = data.http_status
  const message = str(data.message) || str(error.data) || str(retry.message) || str(retry.reason) || error.message
  const detail = [error.message, message !== error.message ? message : ''].filter(Boolean).join('\n')
  const provider = providerFailure({ ...data, status: status ?? data.status }, message, detail)
  const quota = status === 402 || provider.code === 'quota_exhausted'
    || [data.code, data.type, message, retry.reason, error.message].some(value => /\b(?:subscription:free-usage-exhausted|insufficient_quota)\b/i.test(str(value)))
  let code = provider.code
  if (quota) code = 'quota_exhausted'
  else if (error.code === -32003) code = 'rate_limited'
  else if (status === 401) code = 'unauthenticated'
  else if (status === 403) code = 'permission_denied'
  else if (status === 413) code = 'context_window_exceeded'
  else if (retryCode && retryCode !== 'provider_failed') code = retryCode
  return makeFailure('runtime', message, { code, detail, retryAfterMs: provider.retryAfterMs ?? failure.retryAfterMs })
}

export function grokRetryDiagnostics() {
  let terminalRetry: Json | undefined
  return {
    notification(method: string, params: Json, sessionId: string) {
      if (method !== '_x.ai/session_notification' || params.sessionId !== sessionId) return
      const update = obj(params.update)
      if (update.sessionUpdate !== 'retry_state') return
      if (update.type === 'failed' || update.type === 'exhausted') terminalRetry = update
      if (update.type === 'retrying') {
        terminalRetry = undefined
        const code = grokRetryCode(update)
        return code ? { code } : {}
      }
    },
    diagnose(error: unknown, failure: ExecutionFailure) {
      if (!(error instanceof RpcError)) return
      const classified = grokFailure(error, failure, terminalRetry)
      if (classified !== failure) return { error: classified.summary, failure: classified }
    },
  }
}
