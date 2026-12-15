import { makeFailure, type ExecutionFailure } from '../../retry'
import { obj, str } from './json'

export class ExecutionError extends Error {
  constructor(readonly failure: ExecutionFailure) { super(failure.summary) }
}

const NETWORK = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET'])
const TEMPORARY_HTTP = new Set([502, 503, 504, 529])

export function executionFailure(error: unknown): ExecutionFailure {
  if (error instanceof ExecutionError) return error.failure
  const code = str(obj(error).code)
  const raw = error instanceof Error ? error.message : String(error)
  const resolvedCode = NETWORK.has(code) ? 'connection_lost' : code === 'ENOENT' ? 'executable_missing' : 'execution_failed'
  return makeFailure('runner', raw, { code: resolvedCode, detail: raw })
}

export function retryAfterMs(value: unknown, now = Date.now()): number | undefined {
  if (typeof value !== 'string') return
  const header = value.trim()
  if (/^\d+$/.test(header)) return Math.min(Number(header) * 1000, Number.MAX_SAFE_INTEGER)
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) return
  const date = Date.parse(header)
  if (Number.isFinite(date)) return Math.max(0, date - now)
}

/** Legacy third-party session lookup RPCs can report a missing session only in their error message. */
export function sessionMissingMessage(message: string): boolean {
  return /^(?:no rollout found for thread id\b|invalid paginated history lineage\b|missing source rollout\b|no conversation found with session id\b|(?:session|thread|conversation)(?:[ _-]+\S+)?[ _-]+not[ _-]+found\b|unknown (?:session|thread)\b)/i.test(message.trim())
}

const PROVIDER_CODES = new Map([
  ['authentication_failed', 'unauthenticated'],
  ['unauthenticated', 'unauthenticated'],
  ['permission_denied', 'permission_denied'],
  ['billing_error', 'quota_exhausted'],
  ['quota_exhausted', 'quota_exhausted'],
  ['insufficient_quota', 'quota_exhausted'],
  ['invalid_model', 'invalid_model'],
  ['model_not_found', 'invalid_model'],
  ['session_not_found', 'session_not_found'],
  ['session_mismatch', 'session_mismatch'],
  ['thread_not_found', 'session_not_found'],
])

export function providerFailure(error: unknown, reason: string, detail?: string): ExecutionFailure {
  const info = obj(error)
  const status = typeof info.status === 'number' ? info.status : undefined
  const headers = obj(info.headers)
  const wait = retryAfterMs(headers['retry-after'] ?? headers['Retry-After'])
  const rawCode = info.code ?? info.type
  const fullDetail = detail || reason
  const code = PROVIDER_CODES.get(str(rawCode))
  if (code) return makeFailure('runtime', reason, { code, detail: fullDetail })
  if (status === 401 || status === 403 || ['authentication_error', 'permission_error', 'invalid_request_error'].includes(str(rawCode))) {
    return makeFailure('runtime', reason, { code: 'provider_refused', detail: fullDetail })
  }
  if (status === 429 || rawCode === 'rate_limit_error' || rawCode === 'rate_limited') {
    return makeFailure('runtime', reason, { code: 'rate_limited', detail: fullDetail, retryAfterMs: wait })
  }
  if (TEMPORARY_HTTP.has(status ?? 0) || rawCode === 'overloaded_error') {
    return makeFailure('runtime', reason, { code: 'service_overloaded', detail: fullDetail, retryAfterMs: wait })
  }
  if (NETWORK.has(str(rawCode))) {
    return makeFailure('runtime', reason, { code: 'connection_lost', detail: fullDetail, retryAfterMs: wait })
  }
  return makeFailure('runtime', reason, { code: 'provider_failed', detail: fullDetail, retryAfterMs: wait })
}
