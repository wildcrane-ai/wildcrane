import { spawn } from 'node:child_process'
import { copyEnv } from '../../locate'
import { spawnable } from '../../spawnable'
import { arr, obj, str } from '../models'
import { connect } from '../shared/rpc'
import { GROK_INITIALIZE_META } from './protocol'

export function grokModelState(initialized: unknown) {
  const state = obj(obj(obj(initialized)._meta).modelState)
  const models = arr(state.availableModels).map(obj).flatMap(model => {
    const id = str(model.modelId)
    if (!id) return []
    const meta = obj(model._meta)
    const levels = meta.supportsReasoningEffort === false ? [] : arr(meta.reasoningEfforts).map(obj)
    const reasoning = levels.flatMap(level => {
      const value = str(level.value)
      return value ? [{ value, label: str(level.label) || value }] : []
    })
    return [{ id, name: str(model.name) || id, reasoning, defaultEffort: str(levels.find(level => level.default === true)?.value) }]
  })
  return { current: str(state.currentModelId), models }
}

export async function discoverGrokModels(argv: string[], signal: AbortSignal, env: NodeJS.ProcessEnv) {
  signal.throwIfAborted()
  const start = spawnable(argv[0]!, argv.slice(1), { env: copyEnv(argv[0]!, env), stdio: ['pipe', 'pipe', 'ignore'] })
  const child = spawn(start.command, start.args, start.options)
  const stop = () => child.kill('SIGKILL')
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  child.on('error', () => {})
  signal.addEventListener('abort', stop, { once: true })
  const rpc = connect(child.stdout!, child.stdin!, msg => {
    if (msg.id !== undefined) rpc.refuse(msg.id, 'Unavailable during model discovery.')
  }, { jsonrpc: true })
  try {
    const initialized = await rpc.call('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: GROK_INITIALIZE_META })
    return grokModelState(initialized).models.map(({ id, name, reasoning }) => ({ id, name, ...(reasoning.length ? { reasoning } : {}) }))
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await closed
  }
}
