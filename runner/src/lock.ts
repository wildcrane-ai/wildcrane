import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'

import { type HarnessName } from '../../cli/src/lib/agent/harnesses/names'
import { tryLock } from '../../cli/src/lib/lock'
import { probeRunner, runnerSocketPath as lockPath } from '../../cli/src/lib/machine/runner'
import { handleBoardSyncMessage } from './board-sync'
import { isOrcaBridgeMessage, serveOrcaBridge } from './orca-bridge'
import { drainBoardSync, runBoardRequest } from './task-folder'

export type Holder = HarnessName | 'cursor' | 'orca' | 'terminal'
export type MachineLock = () => Promise<void>
export class RunnerAlreadyRunning extends Error {}

export { lockPath }

function socketIdentity(file: string): string | undefined {
  try {
    const stat = fs.lstatSync(file, { bigint: true })
    if (stat.isSocket()) return `${stat.dev}:${stat.ino}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function foreignPid(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Clear an `.owner` directory left behind by a dead Runner whose PID was reused. */
async function clearStaleOwner(ownerDir: string, where: string): Promise<boolean> {
  let entries: string[]
  try { entries = fs.readdirSync(ownerDir) } catch { return false }
  if (entries.length !== 1 || !/^\d+-[a-f0-9-]{36}$/.test(entries[0]!)) return false
  const token = entries[0]!
  const pid = Number(token.split('-')[0])
  const identity = socketIdentity(where)
  const probed = await probeRunner(where)
  if (probed === true) return false
  let stale = foreignPid(pid)
  if (!stale && probed === 'ECONNREFUSED' && identity !== undefined && identity === socketIdentity(where)) {
    try { stale = fs.statSync(where).mtimeMs >= fs.statSync(ownerDir).mtimeMs - 1_000 } catch { stale = false }
  }
  if (!stale) return false
  try { fs.unlinkSync(path.join(ownerDir, token)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  try { fs.rmdirSync(ownerDir) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') return false
  }
  return true
}

export async function acquireMachine(kind: Holder): Promise<MachineLock> {
  const where = lockPath()
  const unix = process.platform !== 'win32'
  let unlock: (() => void) | undefined
  if (unix) {
    const ownerDir = `${where}.owner`
    fs.mkdirSync(path.dirname(where), { recursive: true, mode: 0o700 })
    // The listening path can disappear while the owner is still alive.
    unlock = tryLock(ownerDir)
    if (!unlock && await clearStaleOwner(ownerDir, where)) unlock = tryLock(ownerDir)
    if (!unlock) throw new RunnerAlreadyRunning()
  }
  const peers = new Set<net.Socket>()
  let closing: Promise<void> | undefined
  const listen = () => new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer((peer) => {
      if (closing) return void peer.destroy()
      peers.add(peer)
      peer.on('error', () => {}).on('close', () => peers.delete(peer))
      // Older open settings pages read this marker during a Runner update.
      peer.write(`${JSON.stringify({ kind, settings: 1, boardSync: 1, orcaBridge: 1 })}\n`)
      const lines = createInterface({ input: peer })
      lines.on('error', () => peer.destroy())
      peer.once('close', () => lines.close())
      lines.once('line', (line) => {
        try {
          const first: unknown = JSON.parse(line)
          if (isOrcaBridgeMessage(first)) {
            serveOrcaBridge(peer, first, lines)
            return
          }
          lines.close()
          void handleBoardSyncMessage(peer, first as { subject?: unknown; generation?: unknown; request?: unknown }, runBoardRequest)
        } catch (error) {
          lines.close()
          if (!peer.destroyed) peer.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`)
        }
      })
    })
    server.once('error', reject)
    server.listen(where, () => {
      server.off('error', reject)
      resolve(server)
    })
  })

  try {
    const server = await listen().catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EADDRINUSE') throw error
      if (!unix) throw new RunnerAlreadyRunning()
      const identity = socketIdentity(where)
      const result = await probeRunner(where)
      if (result === 'ECONNREFUSED' && identity !== undefined && identity === socketIdentity(where)) fs.unlinkSync(where)
      else if (result !== 'ENOENT') throw new RunnerAlreadyRunning()
      return listen().catch((retry: NodeJS.ErrnoException) => {
        if (retry.code === 'EADDRINUSE') throw new RunnerAlreadyRunning()
        throw retry
      })
    })
    return () => closing ??= (async () => {
      for (const peer of peers) peer.destroy()
      await drainBoardSync()
      await new Promise<void>(resolve => server.close(() => resolve()))
      unlock?.()
    })()
  } catch (error) {
    unlock?.()
    throw error
  }
}
