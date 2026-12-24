import fs from 'node:fs'
import type net from 'node:net'
import type { Interface as ReadlineInterface } from 'node:readline'

import { readSession } from '../../cli/src/lib/cloud/session'
import { accountGeneration } from './settings-control'
import type { SidebarEntry } from './sidebar-proxy'

export type OrcaIsolation = 'worktree' | 'project'

export interface OrcaSessionRef {
  workspaceId: string
  terminalId: string
  isolation?: OrcaIsolation
}

// Orca Worker -> Runner
export type OrcaToRunner =
  | {
      type: 'orca.register'
      subject: string
      generation: string
      projectDirs: string[]
      sessions: Record<string, OrcaSessionRef>
    }
  | {
      type: 'orca.dispatch_ack'
      jobId: string
      ok: boolean
      workspaceId?: string
      terminalId?: string
      error?: string
    }
  | {
      type: 'orca.session_state'
      jobId: string
      taskId: string
      terminalId: string
      state: 'running' | 'idle' | 'exited'
      exitCode?: number
    }
  | { type: 'orca.link_req'; id: string; projectDir: string }

// Runner -> Orca Worker
export type RunnerToOrca =
  | {
      type: 'orca.dispatch'
      jobId: string
      mode: 'start' | 'followup'
      taskId: string
      taskKey: string
      projectDir: string
      runtime: 'codex' | 'claude' | string
      isolation: 'worktree' | 'project'
      prompt: string
      env: Record<string, string>
      workspaceId?: string
      terminalId?: string
    }
  | { type: 'orca.stop'; jobId: string; terminalId: string }
  | {
      type: 'orca.link_res'
      id: string
      bound: boolean
      sidebarUrl: string
      boardUrl?: string
      settingsUrl: string
    }

export type OrcaDispatchPayload = Omit<Extract<RunnerToOrca, { type: 'orca.dispatch' }>, 'type'>

export type OrcaDispatchOutcome =
  | { dispatched: false; error: string }
  | {
      dispatched: true
      outcome: 'idle' | 'exited' | 'stopped' | 'disconnected'
      workspaceId?: string
      terminalId?: string
      exitCode?: number
    }

type LinkResolver = (projectDir: string) => Promise<SidebarEntry>

interface PendingAck {
  resolve: (ack: Extract<OrcaToRunner, { type: 'orca.dispatch_ack' }>) => void
  timer: ReturnType<typeof setTimeout>
}

interface ActiveRun {
  jobId: string
  taskId: string
  terminalId: string
  workspaceId?: string
  onState?: (event: Extract<OrcaToRunner, { type: 'orca.session_state' }>) => void
  finish: (result: Extract<OrcaDispatchOutcome, { dispatched: true }>) => void
}

interface ConnectedOrca {
  peer: net.Socket
  subject: string
  generation: string
  projectDirs: string[]
  sessions: Map<string, OrcaSessionRef>
  pendingAcks: Map<string, PendingAck>
  activeRuns: Map<string, ActiveRun>
}

const ACK_TIMEOUT_MS = 15_000
const clients = new Set<ConnectedOrca>()
let linkResolver: LinkResolver | null = null

export function setOrcaLinkResolver(resolver: LinkResolver | null): void {
  linkResolver = resolver
}

function realpathSafe(dir: string): string {
  try { return fs.realpathSync(dir) } catch { return dir }
}

function currentSubject(): string {
  return readSession()?.subject ?? ''
}

function send(peer: net.Socket, message: RunnerToOrca): boolean {
  if (peer.destroyed || !peer.writable) return false
  try {
    peer.write(`${JSON.stringify(message)}\n`)
    return true
  } catch {
    return false
  }
}

function sameAccount(client: ConnectedOrca): boolean {
  return client.subject === currentSubject() && client.generation === accountGeneration()
}

function dirMatches(registeredDir: string, targetDir: string): boolean {
  const sep = process.platform === 'win32' ? '\\' : '/'
  return registeredDir === targetDir || targetDir.startsWith(`${registeredDir}${sep}`)
}

function findClientForProject(projectDir: string): ConnectedOrca | null {
  const subject = currentSubject()
  if (!subject) return null
  const target = realpathSafe(projectDir)
  for (const client of clients) {
    if (!sameAccount(client) || client.peer.destroyed) continue
    if (client.projectDirs.some((dir) => dirMatches(dir, target))) return client
  }
  return null
}

export function isOrcaBridgeMessage(message: unknown): message is OrcaToRunner {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false
  const type = (message as { type?: unknown }).type
  return typeof type === 'string' && type.startsWith('orca.')
}

export function isOrcaOnlineFor(projectDir: string | null | undefined): boolean {
  if (!projectDir) return false
  return findClientForProject(projectDir) !== null
}

export function orcaSessionFor(projectDir: string, taskId: string): OrcaSessionRef | undefined {
  return findClientForProject(projectDir)?.sessions.get(taskId)
}

export function resetOrcaBridgeForTests(): void {
  for (const client of clients) client.peer.destroy()
  clients.clear()
}

export function serveOrcaBridge(peer: net.Socket, first: OrcaToRunner, lines: ReadlineInterface): void {
  if (first.type !== 'orca.register') {
    lines.close()
    peer.destroy()
    return
  }
  if (typeof first.subject !== 'string' || typeof first.generation !== 'string') {
    lines.close()
    peer.destroy()
    return
  }
  if (first.subject !== currentSubject() || first.generation !== accountGeneration()) {
    lines.close()
    peer.destroy()
    return
  }

  const client: ConnectedOrca = {
    peer,
    subject: first.subject,
    generation: first.generation,
    projectDirs: Array.isArray(first.projectDirs)
      ? first.projectDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(realpathSafe)
      : [],
    sessions: new Map(),
    pendingAcks: new Map(),
    activeRuns: new Map(),
  }
  const readSessionRef = (ref: unknown): OrcaSessionRef | null => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null
    const row = ref as Record<string, unknown>
    if (typeof row.workspaceId !== 'string' || typeof row.terminalId !== 'string' || !row.terminalId) return null
    const isolation = row.isolation === 'worktree' || row.isolation === 'project' ? row.isolation : undefined
    return { workspaceId: row.workspaceId, terminalId: row.terminalId, ...(isolation ? { isolation } : {}) }
  }
  if (first.sessions && typeof first.sessions === 'object') {
    for (const [taskId, ref] of Object.entries(first.sessions)) {
      const saved = readSessionRef(ref)
      if (saved) client.sessions.set(taskId, saved)
    }
  }
  clients.add(client)

  const cleanup = () => {
    clients.delete(client)
    for (const [jobId, pending] of client.pendingAcks) {
      clearTimeout(pending.timer)
      pending.resolve({ type: 'orca.dispatch_ack', jobId, ok: false, error: 'orca_disconnected' })
    }
    client.pendingAcks.clear()
    for (const run of client.activeRuns.values()) {
      run.finish({ dispatched: true, outcome: 'disconnected', workspaceId: run.workspaceId, terminalId: run.terminalId })
    }
    client.activeRuns.clear()
    lines.close()
  }

  peer.once('close', cleanup)
  peer.once('error', () => peer.destroy())

  const handleMessage = async (msg: OrcaToRunner) => {
    if (!sameAccount(client)) {
      peer.destroy()
      return
    }
    if (msg.type === 'orca.register') {
      if (msg.subject !== currentSubject() || msg.generation !== accountGeneration()) {
        peer.destroy()
        return
      }
      client.projectDirs = Array.isArray(msg.projectDirs)
        ? msg.projectDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(realpathSafe)
        : []
      client.sessions.clear()
      if (msg.sessions && typeof msg.sessions === 'object') {
        for (const [taskId, ref] of Object.entries(msg.sessions)) {
          const saved = readSessionRef(ref)
          if (saved) client.sessions.set(taskId, saved)
        }
      }
      return
    }
    if (msg.type === 'orca.dispatch_ack') {
      const pending = client.pendingAcks.get(msg.jobId)
      if (!pending) return
      clearTimeout(pending.timer)
      client.pendingAcks.delete(msg.jobId)
      pending.resolve(msg)
      return
    }
    if (msg.type === 'orca.session_state') {
      if (msg.state === 'exited') {
        const held = client.sessions.get(msg.taskId)
        if (held?.terminalId === msg.terminalId) client.sessions.delete(msg.taskId)
      }
      const run = client.activeRuns.get(msg.jobId)
      if (!run) return
      run.onState?.(msg)
      if (msg.state === 'idle' || msg.state === 'exited') {
        client.activeRuns.delete(msg.jobId)
        run.finish({
          dispatched: true,
          outcome: msg.state,
          workspaceId: run.workspaceId,
          terminalId: msg.terminalId || run.terminalId,
          exitCode: msg.exitCode,
        })
      }
      return
    }
    if (msg.type === 'orca.link_req') {
      if (!linkResolver) return
      try {
        const resolved = await linkResolver(msg.projectDir)
        if (!peer.destroyed) {
          send(peer, {
            type: 'orca.link_res',
            id: msg.id,
            bound: resolved.bound,
            sidebarUrl: resolved.sidebarUrl,
            ...(resolved.boardUrl ? { boardUrl: resolved.boardUrl } : {}),
            settingsUrl: resolved.settingsUrl,
          })
        }
      } catch {
        // Leave unanswered if settings server is unavailable.
      }
    }
  }

  lines.on('line', (line) => {
    if (!line.trim()) return
    try {
      const parsed: unknown = JSON.parse(line)
      if (!isOrcaBridgeMessage(parsed)) return
      void handleMessage(parsed)
    } catch {
      // Ignore malformed lines without tearing down the bridge.
    }
  })
}

export async function dispatchToOrca(
  payload: OrcaDispatchPayload,
  options: {
    signal?: AbortSignal
    onState?: (event: Extract<OrcaToRunner, { type: 'orca.session_state' }>) => void
    ackTimeoutMs?: number
  } = {},
): Promise<OrcaDispatchOutcome> {
  const client = findClientForProject(payload.projectDir)
  if (!client) return { dispatched: false, error: 'orca_offline' }
  if (options.signal?.aborted) return { dispatched: false, error: 'aborted' }

  const ack = await new Promise<Extract<OrcaToRunner, { type: 'orca.dispatch_ack' }>>((resolve) => {
    const timer = setTimeout(() => {
      client.pendingAcks.delete(payload.jobId)
      resolve({ type: 'orca.dispatch_ack', jobId: payload.jobId, ok: false, error: 'orca_ack_timeout' })
    }, options.ackTimeoutMs ?? ACK_TIMEOUT_MS)
    client.pendingAcks.set(payload.jobId, { resolve, timer })
    if (!send(client.peer, { type: 'orca.dispatch', ...payload })) {
      clearTimeout(timer)
      client.pendingAcks.delete(payload.jobId)
      resolve({ type: 'orca.dispatch_ack', jobId: payload.jobId, ok: false, error: 'orca_write_failed' })
    }
  })

  if (!ack.ok) {
    return { dispatched: false, error: ack.error || 'orca_dispatch_refused' }
  }

  const workspaceId = ack.workspaceId ?? payload.workspaceId ?? ''
  const terminalId = ack.terminalId ?? payload.terminalId ?? ''
  if (terminalId) {
    client.sessions.set(payload.taskId, { workspaceId, terminalId, isolation: payload.isolation })
  }

  return await new Promise<Extract<OrcaDispatchOutcome, { dispatched: true }>>((resolve) => {
    let settled = false
    const finish = (result: Extract<OrcaDispatchOutcome, { dispatched: true }>) => {
      if (settled) return
      settled = true
      client.activeRuns.delete(payload.jobId)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = () => {
      if (terminalId) send(client.peer, { type: 'orca.stop', jobId: payload.jobId, terminalId })
      finish({ dispatched: true, outcome: 'stopped', workspaceId, terminalId })
    }
    client.activeRuns.set(payload.jobId, {
      jobId: payload.jobId,
      taskId: payload.taskId,
      terminalId,
      workspaceId,
      onState: options.onState,
      finish,
    })
    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}
