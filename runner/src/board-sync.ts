import net from 'node:net'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import type { StudioPin } from '../../cli/src/lib/agent/cloud-studios'
import { readSession } from '../../cli/src/lib/cloud/session'
import { runnerSocketPath } from '../../cli/src/lib/machine/runner'
import { accountGeneration } from './settings-control'

let worker = false
export const delegateBoardSync = () => { worker = true }

const account = () => readSession()?.subject
const send = (peer: net.Socket, data: unknown) => peer.write(JSON.stringify(data) + '\n')

type Stopped = () => boolean
type Reply<T> = { value: T } | { error: string; code?: string; path?: string }
type BindStudio = (snapshot: StudioPin) => void

export async function coordinateBoard<T>(request: () => unknown, stopped: Stopped, cancelled: T, local: () => Promise<T>,
  bindStudio: BindStudio): Promise<T> {
  if (!worker) return local()
  const subject = account()
  const generation = accountGeneration()
  const active = () => !!subject && !stopped() && account() === subject && accountGeneration() === generation
  while (active()) {
    const reply = await new Promise<Reply<T> | undefined>(resolve => {
      const peer = net.connect(runnerSocketPath())
      const lines = createInterface({ input: peer })
      const finish = (reply?: Reply<T>) => { resolve(reply); peer.destroy() }
      let ready = false
      const until = Date.now() + 1_000
      const check = setInterval(() => { if (!active() || !ready && Date.now() >= until) finish() }, 100)
      lines.on('error', () => finish())
      peer.on('error', () => finish()).on('close', () => { clearInterval(check); lines.close(); resolve(undefined) })
      lines.on('line', line => {
        try {
          const message = JSON.parse(line)
          if (ready) return message.studioSnapshot ? bindStudio(message.studioSnapshot) : finish(message)
          if (message.boardSync !== 1 || !active()) return finish()
          ready = true
          send(peer, { subject, generation, request: request() })
        } catch (error) { finish({ error: error instanceof Error ? error.message : String(error) }) }
      })
    })
    if (reply && active()) {
      if ('error' in reply) throw Object.assign(new Error(reply.error), { code: reply.code, path: reply.path })
      return reply.value
    }
    if (active()) await delay(250)
  }
  return cancelled
}

export async function handleBoardSyncMessage(
  peer: net.Socket,
  message: { subject?: unknown; generation?: unknown; request?: unknown },
  run: (request: unknown, stopped: Stopped, bindStudio: BindStudio) => Promise<unknown>,
) {
  try {
    const { subject, generation, request } = message
    const valid = () => typeof subject === 'string' && !!subject && account() === subject && accountGeneration() === generation
    if (!valid()) return void peer.destroy()
    const value = await run(request, () => peer.destroyed || !valid(), studioSnapshot => {
      if (!peer.destroyed) send(peer, { studioSnapshot })
    })
    if (!peer.destroyed) send(peer, { value })
  } catch (error) {
    const held = error as { code?: string; kind?: string; path?: string; details?: { code?: string } } | null
    if (!peer.destroyed) send(peer, { error: error instanceof Error ? error.message : String(error),
      code: held?.details?.code ?? held?.code ?? held?.kind, path: held?.path })
  }
}

export function serveBoardSync(peer: net.Socket, run: (request: unknown, stopped: Stopped, bindStudio: BindStudio) => Promise<unknown>) {
  const lines = createInterface({ input: peer })
  lines.on('error', () => peer.destroy())
  peer.once('close', () => lines.close())
  lines.once('line', async line => {
    lines.close()
    try {
      await handleBoardSyncMessage(peer, JSON.parse(line), run)
    } catch (error) {
      if (!peer.destroyed) send(peer, { error: error instanceof Error ? error.message : String(error) })
    }
  })
}
