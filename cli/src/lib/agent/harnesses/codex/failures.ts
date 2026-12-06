import { readFailure, type ExecutionFailure } from '../../retry'
import { providerFailure } from '../shared/failures'
import { obj, str } from '../shared/json'

export function codexFailure(raw: unknown, fallback: string): ExecutionFailure {
  const error = obj(raw)
  const failure = readFailure(error.wildcraneFailure)
  if (failure) return failure
  const reason = str(error.message) || fallback
  const additional = str(error.additionalDetails)
  const detail = [reason, additional].filter(Boolean).join('\n')
  const info = error.codexErrorInfo
  if (info === 'serverOverloaded') return providerFailure({ ...error, type: 'overloaded_error' }, reason, detail)
  if (info === 'rateLimitExceeded') return providerFailure({ ...error, type: 'rate_limit_error' }, reason, detail)
  const types = obj(info)
  for (const kind of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts']) {
    if (!(kind in types)) continue
    const status = obj(types[kind]).httpStatusCode
    if (typeof status === 'number') return providerFailure({ ...error, status }, reason, detail)
    if (kind !== 'responseTooManyFailedAttempts') return providerFailure({ ...error, code: 'ECONNRESET' }, reason, detail)
  }
  return providerFailure(error, reason, detail)
}
