import crypto from 'node:crypto'
import diagnosticsChannel from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { Agent, WebSocket } from 'undici'
import { bounded } from '../../cli/src/lib/shared/conversation'
import { connectionIdentity, connectionStopped } from '../../cli/src/lib/agent/connection-process'
import { connect, RpcError, type Message } from '../../cli/src/lib/agent/harnesses/shared/rpc'
import type { Json } from '../../cli/src/lib/agent/harnesses/shared/json'
import { CODEX_TIMEOUT, unloadedThread } from '../../cli/src/lib/agent/harnesses/codex/native-rpc'
import { runnerCwd } from './home'

export const CODEX_PROTOCOL = 3
export interface NativeBackend {
  pid: number
  identity?: string
  instance: string
  generation: string
  endpoint: string
  token?: string
  key: string
}
export interface ThreadLease {
  pid: number
  identity?: string
  lease: string
  instance: string
  settings: string
  threads: string[]
  retained?: { root: string; execution: string; kept: Json[] }
  uncertain?: boolean
  adopting?: string
  thread?: string
  run?: string
  task?: string
  job?: string
}
export const nativeDirectory = () => path.join(runnerCwd(), 'codex-native')
export const codexRecordFile = () => path.join(nativeDirectory(), 'runner.json')
export const backendFile = (key: string) => path.join(nativeDirectory(), `${key}.json`)
export const leaseFile = (backend: NativeBackend, thread: string) => path.join(nativeDirectory(), 'threads', backend.instance, `${crypto.createHash('sha256').update(thread).digest('hex')}.json`)
export const liveBackend = (backend: NativeBackend) => !connectionStopped(backend)
export const liveLease = (lease: ThreadLease) => !connectionStopped(lease)
export const processIdentity = () => ({ pid: process.pid, identity: connectionIdentity(process.pid) })

export function writePrivate(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 })
  fs.renameSync(temporary, file)
}
export function readPrivate<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
}
export function writeLease(backend: NativeBackend, thread: string, value: ThreadLease) {
  writePrivate(leaseFile(backend, thread), { ...value, thread })
}
export function nativeEndpoint(key: string): string {
  const directory = path.join(os.tmpdir(), `wc-codex-${crypto.createHash('sha256').update(runnerCwd()).digest('hex').slice(0, 12)}`)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.chmodSync(directory, 0o700)
  return `unix://${path.join(directory, `${key.slice(0, 12)}-${crypto.randomBytes(6).toString('hex')}.sock`)}`
}

function nativeErrorText(error: unknown): string {
  if (!error) return ''
  if (error instanceof RpcError) return `RPC ${error.code ?? 'unknown'}: ${error.message}`
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    const text = error.message.trim() || error.name
    return code && !text.includes(code) ? `${code}: ${text}` : text
  }
  return String(error)
}

function nativeEventDetail(event: Event, fallback?: string) {
  const value = event as Event & { error?: unknown; message?: string; code?: number; reason?: string }
  const message = typeof value.message === 'string' && value.message.trim() && value.message !== 'undefined' ? value.message.trim() : ''
  const code = typeof value.code === 'number' ? `code ${value.code}${value.reason ? `: ${value.reason}` : ''}` : ''
  const error = value.error instanceof Error && !value.error.message.trim() ? '' : nativeErrorText(value.error)
  return fallback || error || message || code || nativeErrorText(value.error)
}

/** Native connections belong to executions, so replacing Runner does not break their streams. */
export async function nativeConnection(backend: NativeBackend, onMessage: (message: Message) => void) {
  const unix = backend.endpoint.startsWith('unix://')
  const socketPath = unix ? backend.endpoint.slice(7) : undefined
  const dispatcher = unix ? new Agent({ connect: { socketPath } }) : undefined
  let lastError = ''
  const onSocketError = (err: unknown) => { lastError = nativeErrorText(err) || lastError }
  const onConnectError = (data: unknown) => {
    const record = data as { connectParams?: { socketPath?: string }; error?: unknown }
    if (!socketPath || record.connectParams?.socketPath === socketPath) lastError = nativeErrorText(record.error) || lastError
  }
  diagnosticsChannel.subscribe('undici:websocket:socket_error', onSocketError)
  diagnosticsChannel.subscribe('undici:client:connectError', onConnectError)
  const unsubscribeDiagnostics = () => {
    diagnosticsChannel.unsubscribe('undici:websocket:socket_error', onSocketError)
    diagnosticsChannel.unsubscribe('undici:client:connectError', onConnectError)
  }
  const ws = new WebSocket(unix ? 'ws://localhost' : backend.endpoint, {
    ...(dispatcher ? { dispatcher } : {}),
    ...(backend.token ? { headers: { authorization: `Bearer ${backend.token}` } } : {}),
  })
  const incoming = new PassThrough()
  const outgoing = new Writable({ write(chunk, _encoding, done) {
    try { ws.send(String(chunk).trimEnd()); done() } catch (error) { done(error as Error) }
  } })
  incoming.on('error', () => {})
  outgoing.on('error', () => {})
  let closing = false
  ws.addEventListener('message', event => incoming.write(String(event.data) + '\n'))
  ws.addEventListener('close', event => {
    unsubscribeDiagnostics()
    if (!closing && !incoming.destroyed && (!event.wasClean || event.code !== 1000 && event.code !== 1005)) {
      const detail = nativeEventDetail(event, lastError)
      const message = detail ? `Codex native connection closed (${detail}).` : 'Codex native connection closed.'
      console.error(message)
      incoming.destroy(Error(message))
      return
    }
    incoming.destroy()
  })
  ws.addEventListener('error', event => {
    if (closing || incoming.destroyed) return
    const detail = nativeEventDetail(event, lastError)
    const message = detail ? `Codex native connection failed: ${detail}` : 'Codex native connection failed.'
    console.error(message)
    incoming.destroy(Error(message))
  })
  const close = () => {
    closing = true
    unsubscribeDiagnostics()
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
    incoming.destroy(); outgoing.destroy(); void dispatcher?.destroy()
  }
  try {
    await bounded(new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', event => {
        const detail = nativeEventDetail(event, lastError)
        reject(Error(detail ? `Codex native listener did not answer (${detail}).` : 'Codex native listener did not answer.'))
      }, { once: true })
    }), CODEX_TIMEOUT, 'Codex native connection timed out.')
  } catch (error) { close(); throw error }
  const unloads = new EventTarget()
  const rpc = connect(incoming, outgoing, message => {
    const id = unloadedThread(message)
    if (id) unloads.dispatchEvent(new Event(id))
    onMessage(message)
  })
  return { rpc, incoming, close, unloads }
}

export function stopNativeBackends() {
  let files: string[] = []
  try { files = fs.readdirSync(nativeDirectory()).filter(name => /^[a-f0-9]{64}\.json$/.test(name)) } catch { return [] }
  const targets: NativeBackend[] = []
  for (const file of files) {
    const backend = readPrivate<NativeBackend>(path.join(nativeDirectory(), file))
    if (backend?.identity && liveBackend(backend) && connectionIdentity(backend.pid) === backend.identity) {
      targets.push(backend)
      try { process.kill(backend.pid, 'SIGTERM') } catch {}
    }
  }
  return targets
}
