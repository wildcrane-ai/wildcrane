import { acpSelect, setAcpOption, type AcpSession } from './acp'
import { str, type Json } from './json'
import { RpcError } from './rpc'

export const reasoningFallback = (label: string, value: string) =>
  `${label} reasoning effort ${JSON.stringify(value)} is unavailable for this model or transport; using the upstream setting.`

export async function applyAcpReasoning(session: AcpSession, sessionId: string, config: Json, option: string, value: string): Promise<boolean> {
  const { current, choices } = acpSelect(config, option)
  if (!choices.some(choice => choice.value === value)) return false
  if (current === value) return true
  try {
    const result = await setAcpOption(session, sessionId, option, value)
    return acpSelect(result, option).current === value
  } catch (error) {
    if (!(error instanceof RpcError)) throw error
    const detail = `${error.message} ${str(error.data)}`
    if (error.code === -32601 || error.code === -32602 &&
        /\b(?:unsupported|unknown|invalid|unrecognized)\b.*\b(?:effort|variant|config(?:uration)? option|option value)\b|\b(?:effort|variant)\b.*\b(?:unsupported|not supported|invalid|unavailable)\b/i.test(detail)) return false
    throw error
  }
}
