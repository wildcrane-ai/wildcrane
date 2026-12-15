import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { machineHome } from '../../../machine/home'
import { itemTerminal, type Cleanup } from '../shared/cleanup'
import { findCodexRollout } from './session'
import { obj, str, type Json } from '../shared/json'
export interface CodexVerifyRun {
  sessionId: string
  cardId?: number | null
  resumeId?: string
  continues?: { resumeId: string; fork?: boolean }
  cloudExecution?: { job: string; machine: string; card?: number }
}

export interface CodexVerifyInput {
  session: string
  cwd?: string
  deliveryId?: string
  cleanup?: Cleanup
  pendingIds?: Iterable<string>
  eventsPath?: string
  cardId?: number | null
  taskId?: string | null
  runs?: readonly CodexVerifyRun[]
  selfSessionId?: string
  codexHome?: string
}

export interface CodexStopVerification {
  ownershipOk: boolean
  found: boolean
  settled: boolean
}

function stripFileUrl(value: string): string {
  if (!value.startsWith('file://')) return value
  try {
    return decodeURIComponent(new URL(value).pathname)
  } catch {
    return value.slice('file://'.length)
  }
}

function realOrResolved(dir: string): string {
  const clean = stripFileUrl(dir)
  try {
    return fs.realpathSync(clean)
  } catch {
    return path.resolve(clean)
  }
}

const WORKTREE_PATTERN = /^(.*)[\\/]\.akb[\\/]worktrees[\\/]([^\\/]+)(?:[\\/]([^\\/]+))?(?:[\\/]|$)/

function worktreePartsOf(dir: string | undefined): { projectRoot: string; id: string } | undefined {
  if (!dir) return undefined
  const clean = stripFileUrl(dir).trim()
  const match = WORKTREE_PATTERN.exec(clean)
  if (!match?.[1] || !match[2]) return undefined
  const id = /^\d+$/.test(match[2]) && match[3] && match[3] !== 'work' ? match[3] : match[2]
  return { projectRoot: match[1], id }
}

function sameDir(a: string, b: string): boolean {
  return realOrResolved(a) === realOrResolved(b)
}

function cwdsMatch(
  expectedCwd: string | undefined,
  expectedDeliveryId: string | undefined,
  actualCwds: readonly string[],
): boolean {
  const observed = actualCwds.map((dir) => dir.trim()).filter(Boolean)
  if (!observed.length) return true

  const expectedParts = worktreePartsOf(expectedCwd)
  const expectedWt = expectedDeliveryId || expectedParts?.id

  if (expectedParts) {
    if (expectedDeliveryId && expectedParts.id !== expectedDeliveryId) return false
    let sawTargetWorktree = false
    for (const actual of observed) {
      const actualParts = worktreePartsOf(actual)
      if (actualParts) {
        if (actualParts.id !== expectedParts.id || !sameDir(actualParts.projectRoot, expectedParts.projectRoot)) return false
        sawTargetWorktree = true
      } else if (!sameDir(actual, expectedParts.projectRoot)) {
        return false
      }
    }
    return sawTargetWorktree
  }

  if (expectedWt) {
    for (const actual of observed) {
      const actualParts = worktreePartsOf(actual)
      if (actualParts) {
        if (actualParts.id !== expectedWt) return false
        if (expectedCwd && !sameDir(actualParts.projectRoot, expectedCwd)) return false
      } else if (expectedCwd && !sameDir(actual, expectedCwd)) {
        return false
      }
    }
    return true
  }

  if (expectedCwd) {
    return observed.every((actual) => !worktreePartsOf(actual) && sameDir(actual, expectedCwd))
  }
  return true
}

function checkOwnership(input: CodexVerifyInput, threadCwds: readonly string[]): boolean {
  const { session, cardId, taskId, runs, selfSessionId, cwd, deliveryId } = input
  if (cardId != null && runs) {
    for (const r of runs) {
      if (r.sessionId === selfSessionId) continue
      const sameSession = r.resumeId === session || (r.continues?.resumeId === session && !r.continues.fork)
      if (!sameSession) continue
      if ((r.cardId != null && r.cardId !== cardId) || (r.cloudExecution?.card !== undefined && r.cloudExecution.card !== cardId)) {
        return false
      }
    }
  }
  const cleanTask = taskId?.trim()
  if (cleanTask) {
    const safeTask = cleanTask.replace(/[^\w.@-]/g, '_')
    const hashFile = `${crypto.createHash('sha256').update(session).digest('hex')}.json`
    const sessionsDir = path.join(machineHome(), 'studios', 'sessions')
    if (!fs.existsSync(path.join(sessionsDir, safeTask, hashFile))) {
      let tasks: string[] = []
      try {
        tasks = fs.readdirSync(sessionsDir)
      } catch {
        tasks = []
      }
      if (tasks.some((other) => other !== safeTask && fs.existsSync(path.join(sessionsDir, other, hashFile)))) {
        return false
      }
    }
  }
  return cwdsMatch(cwd, deliveryId, threadCwds)
}

interface RolloutState {
  valid: boolean
  cwds: string[]
  turnOpen: boolean
  lastTurnAborted: boolean
  pendingCalls: Set<string>
  inProgressItems: Set<string>
  terminalItems: Set<string>
  exitedProcesses: Set<string>
  children: Set<string>
}

function collectItemChildren(item: Json, root: string, children: Set<string>): void {
  const t = str(item.type)
  if (t === 'SubAgentActivity' || t === 'subAgentActivity' || t === 'sub_agent_activity') {
    const child = str(item.agentThreadId) || str(item.agent_thread_id)
    if (child && child !== root) children.add(child)
  } else if (t === 'CollabAgentToolCall' || t === 'collabAgentToolCall' || t === 'collab_tool_call') {
    const ids = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds
      : Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : []
    for (const id of ids) if (typeof id === 'string' && id && id !== root) children.add(id)
    for (const id of Object.keys(obj(item.agentsStates ?? item.agents_states))) {
      if (id && id !== root) children.add(id)
    }
  }
}

function observeItemCompletion(
  item: Json,
  root: string,
  children: Set<string>,
  inProgressItems: Set<string>,
  terminalItems: Set<string>,
  exitedProcesses: Set<string>,
): void {
  collectItemChildren(item, root, children)
  const id = str(item.id)
  const type = str(item.type).toLowerCase()
  const status = str(item.status)
  if (type === 'commandexecution' || type === 'command_execution') {
    const exitCode = typeof item.exit_code === 'number' ? item.exit_code
      : typeof item.exitCode === 'number' ? item.exitCode : undefined
    const pid = str(item.process_id) || str(item.processId)
    if ((status === 'completed' || status === 'failed') && exitCode !== undefined) {
      if (id) {
        terminalItems.add(id)
        inProgressItems.delete(id)
      }
      if (pid) exitedProcesses.add(pid)
    } else if (id && !terminalItems.has(id)) {
      inProgressItems.add(id)
    }
  } else if (type === 'mcptoolcall' || type === 'mcp_tool_call' || type === 'filechange' || type === 'file_change') {
    if (status === 'completed' || status === 'failed') {
      if (id) {
        terminalItems.add(id)
        inProgressItems.delete(id)
      }
    } else if (id && !terminalItems.has(id)) {
      inProgressItems.add(id)
    }
  }
}

function inspectRolloutFile(file: string, threadId: string): RolloutState | undefined {
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const state: RolloutState = {
    valid: true,
    cwds: [],
    turnOpen: false,
    lastTurnAborted: false,
    pendingCalls: new Set(),
    inProgressItems: new Set(),
    terminalItems: new Set(),
    exitedProcesses: new Set(),
    children: new Set(),
  }
  for (const line of trimmed.split('\n')) {
    if (!line.trim()) continue
    let entry: { type?: unknown; payload?: unknown }
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object') {
        state.valid = false
        return state
      }
      entry = parsed as { type?: unknown; payload?: unknown }
    } catch {
      state.valid = false
      return state
    }
    if (entry.type === 'compacted') {
      state.pendingCalls.clear()
      continue
    }
    const payload = obj(entry.payload)
    if (entry.type === 'session_meta' || entry.type === 'turn_context') {
      const dir = str(payload.cwd).trim()
      if (dir && !state.cwds.includes(dir)) state.cwds.push(dir)
      continue
    }
    if (entry.type === 'response_item') {
      const pType = str(payload.type)
      const callId = str(payload.call_id)
      if (!callId) continue
      if (pType === 'function_call' || pType === 'custom_tool_call') state.pendingCalls.add(callId)
      else if (pType === 'function_call_output' || pType === 'custom_tool_call_output') state.pendingCalls.delete(callId)
      continue
    }
    if (entry.type === 'event_msg') {
      const eType = str(payload.type)
      if (eType === 'task_started') {
        state.turnOpen = true
        state.lastTurnAborted = false
      } else if (eType === 'task_complete') {
        state.turnOpen = false
        state.lastTurnAborted = false
      } else if (eType === 'turn_aborted') {
        state.turnOpen = false
        state.lastTurnAborted = true
      } else if (eType === 'sub_agent_activity') {
        collectItemChildren(payload, threadId, state.children)
      } else if (eType === 'collab_agent_spawn_end') {
        const child = str(payload.new_thread_id)
        if (child && child !== threadId) state.children.add(child)
      } else if (eType === 'item_started') {
        const item = obj(payload.item)
        collectItemChildren(item, threadId, state.children)
        const id = str(item.id)
        const iType = str(item.type).toLowerCase()
        if (id && (iType === 'commandexecution' || iType === 'command_execution'
          || iType === 'mcptoolcall' || iType === 'mcp_tool_call'
          || iType === 'filechange' || iType === 'file_change') && !state.terminalItems.has(id)) {
          state.inProgressItems.add(id)
        }
      } else if (eType === 'item_completed') {
        observeItemCompletion(
          obj(payload.item),
          threadId,
          state.children,
          state.inProgressItems,
          state.terminalItems,
          state.exitedProcesses,
        )
      }
    }
  }
  return state
}

interface Requirements {
  byThread: Map<string, { itemId: string; processId?: string }[]>
  stoppedIds: Set<string>
  stoppedProcesses: Set<string>
  children: Set<string>
}

function collectRequirements(input: CodexVerifyInput): Requirements {
  const byThread = new Map<string, { itemId: string; processId?: string }[]>()
  const stoppedIds = new Set<string>()
  const stoppedProcesses = new Set<string>()
  const children = new Set<string>()
  const addReq = (tid: string, itemId: string, processId?: string) => {
    if (!itemId) return
    const list = byThread.get(tid) ?? []
    if (!list.some((entry) => entry.itemId === itemId)) list.push({ itemId, processId })
    byThread.set(tid, list)
  }

  for (const item of input.cleanup?.items ?? []) {
    if (item.id.startsWith('agent:')) {
      const child = item.id.slice('agent:'.length)
      if (child && child !== input.session) children.add(child)
      if (itemTerminal(item)) stoppedIds.add(item.id)
      continue
    }
    const tid = item.threadId || input.session
    const prefix = `terminal:${tid}:`
    const rawId = item.id.startsWith(prefix) ? item.id.slice(prefix.length) : item.id.replace(/^terminal:[^:]+:/, '')
    if (itemTerminal(item)) {
      if (rawId) stoppedIds.add(`${tid}:${rawId}`)
      if (item.processId) stoppedProcesses.add(item.processId)
    } else {
      addReq(tid, rawId, item.processId)
    }
  }

  for (const id of input.pendingIds ?? []) {
    if (id.startsWith('agent:')) {
      const child = id.slice('agent:'.length)
      if (child && child !== input.session) children.add(child)
    } else {
      addReq(input.session, id)
    }
  }

  if (input.eventsPath && fs.existsSync(input.eventsPath)) {
    try {
      const open = new Set<string>()
      for (const line of fs.readFileSync(input.eventsPath, 'utf8').split('\n')) {
        if (!line.includes('"tool_call')) continue
        const ev = obj(JSON.parse(line))
        const data = obj(ev.data)
        const id = str(data.toolCallId)
        const status = str(data.status)
        if (!id) continue
        if (ev.kind === 'tool_call') {
          if (status === 'completed' || status === 'failed') open.delete(id)
          else open.add(id)
        } else if (ev.kind === 'tool_call_update' && (status === 'completed' || status === 'failed')) {
          open.delete(id)
        }
      }
      for (const id of open) {
        if (id.startsWith('agent:')) {
          const child = id.slice('agent:'.length)
          if (child && child !== input.session) children.add(child)
        } else if (!stoppedIds.has(`${input.session}:${id}`)) {
          addReq(input.session, id)
        }
      }
    } catch {
      addReq(input.session, '__corrupt_events__')
    }
  }

  return { byThread, stoppedIds, stoppedProcesses, children }
}

/** Check the saved rollout after the caller confirms the per-turn process has exited. */
export function verifyCodexStopState(input: CodexVerifyInput): CodexStopVerification {
  if (!input.session) return { ownershipOk: true, found: false, settled: false }
  const reqs = collectRequirements(input)
  const visited = new Set<string>()
  const queue = [input.session, ...reqs.children]
  let rootFound = false
  let rootCwds: string[] = []
  let settled = true

  while (queue.length > 0) {
    const tid = queue.shift()!
    if (!tid || visited.has(tid)) continue
    visited.add(tid)

    const rolloutPath = findCodexRollout(tid, input.codexHome)
    const rollout = rolloutPath ? inspectRolloutFile(rolloutPath, tid) : undefined
    if (tid === input.session) {
      rootFound = !!rollout
      rootCwds = rollout?.cwds ?? []
    }
    if (!rollout) {
      if (!reqs.stoppedIds.has(`agent:${tid}`)) settled = false
      continue
    }

    if (!rollout.valid || rollout.pendingCalls.size > 0) settled = false
    if (tid !== input.session && (rollout.turnOpen || rollout.lastTurnAborted) && !reqs.stoppedIds.has(`agent:${tid}`)) {
      settled = false
    }
    for (const child of rollout.children) {
      if (!visited.has(child)) queue.push(child)
    }

    const exited = new Set([...rollout.exitedProcesses, ...reqs.stoppedProcesses])
    for (const id of rollout.inProgressItems) {
      if (!rollout.terminalItems.has(id) && !reqs.stoppedIds.has(`${tid}:${id}`)) settled = false
    }
    for (const req of reqs.byThread.get(tid) ?? []) {
      const ok = rollout.terminalItems.has(req.itemId)
        || reqs.stoppedIds.has(`${tid}:${req.itemId}`)
        || (!!req.processId && exited.has(req.processId))
      if (!ok) settled = false
    }
  }

  return {
    ownershipOk: checkOwnership(input, rootCwds),
    found: rootFound,
    settled: rootFound && settled,
  }
}
