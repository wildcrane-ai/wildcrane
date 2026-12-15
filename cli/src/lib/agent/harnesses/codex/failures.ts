import { makeFailure, type ExecutionFailure } from '../../retry'
import { providerFailure } from '../shared/failures'
import { obj, str, type Json } from '../shared/json'

function providerPayload(reason: string) {
  const message = reason.replace(/^\s*Error running remote compact task:\s*/i, '')
  const http = /^unexpected status (\d{3})\b[^:\n]*:\s*/i.exec(message)
  const body = message.slice(http?.[0].length ?? 0).trim()
  let payload: Json = {}
  if (body.startsWith('{')) {
    const json = body.replace(/(?<=\})\s*,\s*(?:url|cf-ray|request id):[\s\S]*$/i, '')
    try { payload = obj(JSON.parse(json)) } catch { /* Keep the server's diagnostic for invalid JSON. */ }
  }
  return { message, payload, status: http ? Number(http[1]) : undefined }
}

function resetDelay(value: unknown): number | undefined {
  const epoch = typeof value === 'number' ? value : /^\d+$/.test(str(value)) ? Number(value) : NaN
  if (Number.isFinite(epoch) && epoch > 0) return Math.max(0, epoch * 1000 - Date.now())
}

export function codexFailure(raw: unknown, fallback: string): ExecutionFailure {
  const error = obj(raw)
  const original = str(error.message) || str(raw) || fallback
  const detail = [original, str(error.additionalDetails)].filter(Boolean).join('\n')
  const { message, payload, status } = providerPayload(original)
  const body = { ...payload, ...obj(payload.detail), ...obj(payload.error) }
  const reason = str(body.message) || str(body.detail) || message || fallback
  const info = error.codexErrorInfo ?? body.codexErrorInfo
  const type = str(body.code) || str(body.type) || str(error.code) || str(error.type)
  const wait = resetDelay(body.resets_at ?? error.resets_at)
  const classified = (code: string, retryAfterMs?: number) => makeFailure('runtime', reason, { code, detail, retryAfterMs })

  if (info === 'unauthorized' || type === 'unauthorized') return classified('unauthenticated')
  if (info === 'modelNotFound' || type === 'model_not_found') return classified('invalid_model')
  if (info === 'contextWindowExceeded' || type === 'context_length_exceeded') return classified('context_window_exceeded')
  if (['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded',
    'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded', 'usage_limit_reached', 'insufficient_quota', 'quota_exhausted']
    .some(code => code === info || code === type)) {
    return classified('quota_exhausted', wait)
  }
  if (/\balready has an active writer\b/i.test(detail)) return classified('codex_active_writer')
  if (/\b(?:thread|session|conversation)\b[^\n]*\b(?:is|was|has been|already) (?:already )?archived\b|\b(?:cannot|can't) (?:resume|fork) (?:an? )?archived (?:thread|session|conversation)\b/i.test(detail)) {
    return classified('session_archived')
  }
  if (/\bconfig\.toml\b/i.test(detail) && /\b(?:TOML parse error|failed to (?:parse|load|read)|error (?:parsing|loading|reading)|invalid configuration)\b/i.test(detail)) {
    return classified('codex_config_invalid')
  }

  const provider = { ...error, ...body, ...(type ? { code: type } : {}), status: status ?? body.status ?? error.status }
  const classifyProvider = (payload: Json) => {
    const failure = providerFailure(payload, reason, detail)
    return failure.code === 'rate_limited' && wait !== undefined ? { ...failure, retryAfterMs: wait } : failure
  }
  if (info === 'rateLimitExceeded' || status === 429) {
    return classifyProvider({ ...provider, code: 'rate_limit_error' })
  }
  if (info === 'internalServerError' || info === 'serverOverloaded' || status === 500) {
    return classifyProvider({ ...provider, code: 'overloaded_error' })
  }
  const types = obj(info)
  for (const kind of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts']) {
    if (!(kind in types)) continue
    const httpStatus = obj(types[kind]).httpStatusCode ?? provider.status
    if (typeof httpStatus === 'number') return classifyProvider({ ...provider, status: httpStatus })
    if (kind !== 'responseTooManyFailedAttempts') return classifyProvider({ ...provider, code: 'ECONNRESET' })
  }
  return classifyProvider(provider)
}
