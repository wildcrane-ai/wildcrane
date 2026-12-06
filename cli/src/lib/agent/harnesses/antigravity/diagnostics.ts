import path from 'node:path'
import { translating } from '../../language'
import { makeFailure, type ExecutionFailure } from '../../retry'
import { ExecutionError, providerFailure } from '../shared/failures'
import { obj, str, type Json } from '../shared/json'

export const ANTIGRAVITY_ACP_VERSION = '1.5.21'

export function antigravityResumeFailure(mismatch = false): ExecutionError {
  const summary = translating()
    ? 'Antigravity 无法续接指定会话。请在本机恢复原会话后续接。'
    : 'Antigravity could not resume the requested session. Restore the original conversation on this computer before resuming.'
  return new ExecutionError(makeFailure('runtime', summary, { code: mismatch ? 'session_mismatch' : 'session_not_found' }))
}

export function antigravityFailure(reason: string, data?: unknown, stopping = false): ExecutionFailure {
  const provider = providerFailure(data, reason)
  const zh = translating()
  if (stopping || /^(?:the turn was )?cancel(?:led|ed)\b/i.test(reason)) {
    return makeFailure('runtime', zh ? 'Antigravity 运行已停止。' : 'Antigravity turn stopped.', { code: 'antigravity_cancelled', detail: reason })
  }
  let code = provider.code
  let hint: string | undefined
  const info = obj(data)
  const diagnostic = [reason, str(info.code), str(info.type)].join(' ')
  if (info.status === 401 || /sign in|log in|authentication|unauthenticated|unauthorized|invalid credentials/i.test(diagnostic)) {
    code = 'unauthenticated'
    hint = zh ? '请在本机运行 agy 登录后重试。' : 'Run agy on this computer to sign in, then retry.'
  } else if (/unknown model|invalid model|model.*(?:unavailable|not found|not recognized)|thought[_ ]level|unknown config option/i.test(diagnostic)) {
    code = 'invalid_model'
    hint = zh ? '请运行 agy models 检查模型和思考强度。' : 'Run agy models to check the model and reasoning level.'
  } else if (info.status === 403 || permissionDenied(diagnostic)) {
    code = 'permission_denied'
    hint = zh ? '请检查 Antigravity 的权限规则后重试。' : 'Check Antigravity permission rules, then retry.'
  } else if (/quota|credits|resource.exhausted/i.test(diagnostic)) {
    code = 'quota_exhausted'
    hint = zh ? '请等待额度恢复，或检查 Antigravity 账号额度后重试。' : 'Wait for the limit to reset or check your Antigravity credits, then retry.'
  } else if (code === 'rate_limited' || /rate.?limit|\b429\b/i.test(diagnostic)) {
    code = 'antigravity_rate_limited'
    hint = zh ? '请等待限额恢复后重试。' : 'Wait for the rate limit to reset, then retry.'
  } else if (code === 'service_overloaded' || /\b(?:502|503|504|529|service unavailable|overloaded)\b/i.test(diagnostic)) {
    code = 'service_overloaded'
  } else if (code === 'connection_lost' || /network|\bEOF\b|connection|unavailable|deadline|timed?\s*out|timeout|dial tcp|\bDNS\b/i.test(diagnostic)) {
    code = 'connection_lost'
    hint = zh ? '请检查网络连接后重试。' : 'Check the network connection, then retry.'
  }
  return makeFailure('runtime', hint ? `${reason}\n${hint}` : reason, {
    code, detail: [reason, hint].filter(Boolean).join('\n'), retryAfterMs: provider.retryAfterMs,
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
