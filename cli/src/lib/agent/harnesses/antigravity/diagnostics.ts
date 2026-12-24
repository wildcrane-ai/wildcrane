import fs from 'node:fs'
import path from 'node:path'
import { machineHome } from '../../../machine/home'
import { translating } from '../../language'
import { makeFailure, type ExecutionFailure } from '../../retry'
import { ExecutionError, retryAfterMs } from '../shared/failures'
import { obj, str, type Json } from '../shared/json'
import { RpcError } from '../shared/rpc'
import type { TerminalError } from './session'

export const ANTIGRAVITY_ACP_VERSION = '1.5.21'

export function antigravityResumeFailure(mismatch = false): ExecutionError {
  const summary = translating()
    ? 'Antigravity 无法续接指定会话。请在本机恢复原会话后续接。'
    : 'Antigravity could not resume the requested session. Restore the original conversation on this computer before resuming.'
  return new ExecutionError(makeFailure('runtime', summary, { code: mismatch ? 'session_mismatch' : 'session_not_found' }))
}

const isManualHttp = (status: number) => status >= 400 && status < 500 && status !== 408
const MANUAL_STATUS = new Set([
  'VALIDATION_REQUIRED', 'LOGIN_REQUIRED', 'UNAUTHENTICATED', 'UNAUTHORIZED', 'PERMISSION_DENIED', 'AUTHENTICATION_ERROR',
  'PERMISSION_ERROR', 'INVALID_REQUEST_ERROR', 'INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'INVALID_MODEL',
  'INVALID_CONFIG', 'CONFIGURATION_ERROR', 'NOT_FOUND', 'SESSION_NOT_FOUND', 'RESOURCE_EXHAUSTED', 'QUOTA_EXHAUSTED', 'INSUFFICIENT_QUOTA',
  'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED', 'RATE_LIMIT_ERROR',
])

function httpStatus(value: unknown): number | undefined {
  const status = typeof value === 'string' && /^[1-5]\d\d$/.test(value) ? Number(value) : value
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) return status
}

function shortError(message: string): string {
  return (message.trim().split(/\r?\n/, 1)[0] ?? '')
    .split(/\s*(?:(?:response\s+)?headers?|set-cookie|authorization)\s*[:=]|\s*[\[{]\s*"/i, 1)[0]!
    .replace(/https?:\/\/[^\s<>"]+/gi, '[URL]')
    .replace(/\bBearer\s+\S+|\b[\w-]*(?:token|api[_-]?key)\s*[=:]\s*[^,\s]+/gi, '[redacted]')
    .trim()
}

export function antigravityCancelled(reason: string): ExecutionFailure {
  return makeFailure('runtime', translating() ? 'Antigravity 运行已停止。' : 'Antigravity turn stopped.', {
    code: 'antigravity_cancelled', detail: reason,
  })
}

const QUOTA_NOTICE = /^(?:\r?\n)?(?:⚠️? )?Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\.(?:\r?\n)?$/u

export function antigravityQuotaNotice() {
  let text = ''
  let receivedAt = 0
  let modelReply = false
  let sawTool = false
  return {
    update(change: Json) {
      const kind = change.sessionUpdate
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        // The final step can hit quota after earlier generations have run tools.
        sawTool = true
        text = ''
        modelReply = false
      } else if (kind === 'agent_thought_chunk' || kind === 'usage_update' && text) {
        modelReply = true
      } else if (kind === 'agent_message_chunk' && !modelReply) {
        const chunk = str(obj(change.content).text)
        if (text.length + chunk.length > 256) modelReply = true
        else {
          text += chunk
          receivedAt = Date.now()
        }
      }
    },
    failure(done: Json): ExecutionFailure | undefined {
      if (done.stopReason !== 'end_turn' || modelReply || (!sawTool && done.usage != null)) return
      const match = QUOTA_NOTICE.exec(text)
      if (!match || match[0] !== text) return
      const delay = (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000
      const reset = new Date(receivedAt + delay)
      if (!Number.isFinite(reset.getTime())) return
      const detail = translating() ? `预计重置时间 ${reset.toISOString()}。` : `Estimated reset time ${reset.toISOString()}.`
      return makeFailure('runtime', text.trim(), {
        code: 'antigravity_quota_exhausted', detail, retryAfterMs: Math.max(0, reset.getTime() - Date.now()),
      })
    },
  }
}

const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i
const KNOWN_MODEL_TTL_MS = 30 * 24 * 60 * 60_000
const KNOWN_MODEL_REFRESH_MS = 60 * 60_000
const MODEL_ERROR_CODES = new Set(['INVALID_MODEL', 'MODEL_NOT_FOUND'])
const UNKNOWN_MODEL_MESSAGE = /\b(?:unknown|invalid|unsupported)\s+model(?:\s+id)?\b|\bmodel(?:\s+id)?\b[^.\n]*\b(?:not\s+found|unknown|unavailable|invalid)\b/i

export const antigravityBaseModelId = (id: string): string => id.trim().replace(EFFORT_SUFFIX, '')

const knownModelsFile = () => path.join(machineHome(), 'antigravity-known-models.json')

function readKnownAntigravityModels(now: number): Record<string, number> {
  try {
    const raw = JSON.parse(fs.readFileSync(knownModelsFile(), 'utf8')) as { models?: unknown }
    const entries = obj(raw?.models)
    const active: Record<string, number> = {}
    for (const [key, seenAt] of Object.entries(entries)) {
      const id = antigravityBaseModelId(key)
      if (id && typeof seenAt === 'number' && Number.isFinite(seenAt) && now - seenAt <= KNOWN_MODEL_TTL_MS) {
        active[id] = Math.max(active[id] ?? 0, seenAt)
      }
    }
    return active
  } catch {
    return {}
  }
}

export function rememberAntigravityModels(ids: Iterable<string>, now = Date.now()): void {
  const normalized = [...new Set([...ids].map(antigravityBaseModelId).filter(Boolean))]
  if (!normalized.length) return
  try {
    const existing = readKnownAntigravityModels(now)
    if (normalized.every(id => existing[id] !== undefined && now - existing[id]! < KNOWN_MODEL_REFRESH_MS)) return
    for (const id of normalized) existing[id] = now
    const file = knownModelsFile()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ models: existing }), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch {
    // Best-effort cache; never block session startup.
  }
}

export function isKnownAntigravityModel(id: string, now = Date.now()): boolean {
  const base = antigravityBaseModelId(id)
  if (!base) return false
  return readKnownAntigravityModels(now)[base] !== undefined
}

export function antigravityModelSelectionFailure({ modelId, openedModels, error, known }: {
  modelId: string
  openedModels: Iterable<string>
  error: unknown
  known?: boolean
}): ExecutionFailure | undefined {
  const rpc = error instanceof RpcError ? error : undefined
  const data = obj(rpc?.data)
  const nested = obj(data.error)
  const details = [data.details, nested.details].flatMap(value => Array.isArray(value) ? value : []).map(obj)
  const reasons = details.filter(item => item['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo').map(item => item.reason)
  const signals = [data.status, data.code, data.type, nested.status, nested.code, data.reason, nested.reason, ...reasons]
  const rawMessage = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const message = [str(nested.message), str(data.message), rawMessage].find(Boolean) ?? ''
  const isModelError = signals.some(value => MODEL_ERROR_CODES.has(str(value).toUpperCase()))
    || UNKNOWN_MODEL_MESSAGE.test(message)
  if (!isModelError) return undefined

  const base = antigravityBaseModelId(modelId)
  const available = new Set([...openedModels].map(antigravityBaseModelId).filter(Boolean))
  const summary = shortError(message) || `Unknown model ID: ${modelId}`
  if (!available.has(base) && (available.size === 0 || (known ?? isKnownAntigravityModel(base)))) {
    return makeFailure('runtime', summary, { code: 'antigravity_temporary', detail: rawMessage || message })
  }
  return makeFailure('runtime', summary, { code: 'invalid_model', detail: rawMessage || message })
}

export function antigravityFailure({ terminal, error }: {
  terminal?: TerminalError
  error?: unknown
  transportLost?: boolean
  submitted?: boolean
}): ExecutionFailure {
  const rpc = error instanceof RpcError ? error : undefined
  const data = obj(rpc?.data)
  const nested = obj(data.error)
  const signals = [data.status, data.statusCode, data.httpStatus, data.code, data.type,
    nested.status, nested.statusCode, nested.code, data.reason, nested.reason, rpc?.code]
  const details = [...(terminal?.details ?? []), ...[data.details, nested.details].flatMap(value => Array.isArray(value) ? value : [])].map(obj)
  const reasons = details.filter(item => item['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo').map(item => item.reason)
  const statuses = new Set([terminal?.status, ...signals].map(httpStatus).filter(status => status !== undefined))
  const manual = [...signals, ...reasons].some(value => MANUAL_STATUS.has(str(value).toUpperCase()))
    || [...statuses].some(isManualHttp)
  const transient = !manual
  const headers = obj(data.headers)
  const waits = details.filter(item => item['@type'] === 'type.googleapis.com/google.rpc.RetryInfo')
    .map(item => str(item.retryDelay)).filter(delay => /^\d+(?:\.\d{1,9})?s$/.test(delay))
    .map(delay => Math.min(Number(delay.slice(0, -1)) * 1000, Number.MAX_SAFE_INTEGER))
  const wait = Math.max(retryAfterMs(headers['retry-after'] ?? headers['Retry-After']) ?? -1, ...waits)
  const reason = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const message = [terminal?.message, str(nested.message), str(data.message), reason].map(text => shortError(text ?? '')).find(Boolean)
  return makeFailure('runtime', message || (translating() ? 'Antigravity 本轮执行失败。' : 'Antigravity turn failed.'), {
    code: transient ? 'antigravity_temporary' : 'antigravity_error',
    retryAfterMs: transient && wait >= 0 ? wait : undefined,
  })
}

export const permissionDenied = (text: string): boolean =>
  /permission[_ ](?:denied|error)|permission check failed|denied permission|(?:denied|blocked) by (?:the )?(?:user|policy|permission)|deny rule|soft.den|user rejected/i.test(text)

export function antigravityImageReads(cwd: string, files: readonly string[]) {
  const missing = new Map(files.map(file => [path.resolve(cwd, file), '']))
  const reads = new Map<string, string>()
  return {
    update(change: Json, reason: string) {
      const id = str(change.toolCallId)
      if (!id || !missing.size) return
      if (change.kind === 'read' || ['read_file', 'view_file'].includes(str(change.name))) {
        const input = obj(change.rawInput ?? change.args)
        const location = Array.isArray(change.locations) ? str(obj(change.locations[0]).path) : ''
        const target = location || str(input.Path) || str(input.AbsolutePath) || str(input.TargetFile)
        if (target) {
          const file = path.resolve(cwd, target)
          if (missing.has(file)) reads.set(id, file)
        }
      }
      const file = reads.get(id)
      if (!file) return
      if (change.status === 'completed') missing.delete(file)
      else if (change.status === 'failed') missing.set(file, reason)
    },
    failure() {
      if (!missing.size) return
      const zh = translating()
      const summary = [...missing].map(([file, reason]) => zh
        ? `Antigravity 无法读取必需图片 ${file}${reason ? `：${reason}` : ''}`
        : `Antigravity did not read required image ${file}${reason ? `: ${reason}` : ''}`).join('\n')
      return makeFailure('runtime', summary, { code: 'image_read_failed' })
    },
  }
}
