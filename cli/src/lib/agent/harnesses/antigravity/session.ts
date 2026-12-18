import path from 'node:path'
import type { TokenUsage } from '../../types'
import { priceUsd } from '../shared/prices'
import type { TurnEnd } from '../shared/client'

function varint(bytes: Uint8Array, offset: { value: number }): number {
  let value = 0
  for (let shift = 0; shift < 70 && offset.value < bytes.length; shift += 7) {
    const byte = bytes[offset.value++]!
    value += (byte & 127) * 2 ** shift
    if (byte < 128) return value
  }
  throw new Error('Invalid Antigravity conversation metadata')
}

function* fields(bytes: Uint8Array): Generator<[number, number | Uint8Array]> {
  const offset = { value: 0 }
  while (offset.value < bytes.length) {
    const tag = varint(bytes, offset)
    const number = Math.floor(tag / 8)
    const wire = tag % 8
    if (number < 1 || number >= 2 ** 29) throw new Error('Invalid Antigravity conversation metadata')
    if (wire === 0) {
      yield [number, varint(bytes, offset)]
      continue
    }
    const size = wire === 2 ? varint(bytes, offset) : wire === 1 ? 8 : wire === 5 ? 4 : -1
    const end = offset.value + size
    if (size < 0 || end > bytes.length) throw new Error('Invalid Antigravity conversation metadata')
    if (wire === 2) yield [number, bytes.subarray(offset.value, end)]
    offset.value = end
  }
}

function bytesField(data: unknown, field: number): Uint8Array | undefined {
  if (!(data instanceof Uint8Array)) return
  for (const [number, value] of fields(data)) {
    if (number === field && value instanceof Uint8Array) return value
  }
}

function varintField(data: unknown, field: number): number | undefined {
  if (!(data instanceof Uint8Array)) return
  for (const [number, value] of fields(data)) {
    if (number === field && typeof value === 'number') return value
  }
}

function stepIndices(data: Uint8Array): number[] {
  const out: number[] = []
  for (const [field, value] of fields(data)) {
    if (field !== 2) continue
    if (typeof value === 'number') out.push(value)
    else {
      const offset = { value: 0 }
      while (offset.value < value.length) out.push(varint(value, offset))
    }
  }
  return out
}

function recordedContextLimit(data: Uint8Array): number | undefined {
  const limit = varintField(bytesField(bytesField(bytesField(data, 1), 9), 10), 4)
  return limit !== undefined && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined
}

const utf8 = (bytes: Uint8Array | undefined) => bytes && Buffer.from(bytes).toString('utf8')

// The conversation database stores protobuf step and generation records in append order.
const RESPONSE = 15
const ERROR_MESSAGE = 17
const TOOL_CALL = 132
const DONE = 3
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const INVOKE_SUBAGENT_TYPE = 'type.googleapis.com/exa.cortex.core.tools.InvokeSubagent'
const SEND_MESSAGE_TYPE = 'type.googleapis.com/exa.cortex.core.tools.SendMessage'
const CONVERSATION_ID_JSON = /"conversationId"\s*:\s*"([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})"/i
const MAX_TRACKED_SUBAGENTS = 64
const MAX_SUBAGENT_DEPTH = 8

type Baseline = { step: number; generation?: number }
type Accounting = Pick<TurnEnd, 'usage' | 'context' | 'costUsd' | 'costIncomplete'>
export type TerminalError = { message?: string; status?: number; details?: unknown[] }
type Reading = Accounting & { terminalError?: TerminalError }

function terminalError(payload: unknown): TerminalError {
  try {
    const error = bytesField(bytesField(payload, 24), 3)
    const details = []
    if (error) {
      for (const [field, value] of fields(error)) {
        if (field !== 10 || typeof value === 'number') continue
        try { details.push(JSON.parse(utf8(value)!)) } catch { /* Older records can omit JSON details. */ }
      }
    }
    return {
      message: utf8(bytesField(error, 2))?.trim() || utf8(bytesField(error, 1))?.trim(),
      status: varintField(error, 7),
      details,
    }
  } catch {
    return {}
  }
}

function withConversation<T>(file: string, read: (db: import('node:sqlite').DatabaseSync) => T): T | undefined {
  try {
    const sqlite = process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined
    if (!sqlite) return
    const db = new sqlite.DatabaseSync(file, { readOnly: true })
    try {
      db.exec('BEGIN')
      return read(db)
    } finally {
      db.close()
    }
  } catch {
    // Older Node versions and unavailable or unreadable databases still allow ACP turns.
    return
  }
}

function usageOf(metadata: unknown): { usage: TokenUsage; invocation?: string } | undefined {
  try {
    const counts = bytesField(metadata, 9)
    if (!counts) return
    const input = varintField(counts, 2)
    const output = varintField(counts, 3)
    const cacheRead = varintField(counts, 5)
    if (input === undefined && output === undefined && cacheRead === undefined) return
    const usage = { input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheCreation: 0 }
    if (Object.values(usage).every(n => Number.isSafeInteger(n) && n >= 0)) {
      return { usage, invocation: utf8(bytesField(metadata, 12)) }
    }
  } catch {
    return
  }
}

export function antigravityAccounting(directory: string, sessionId: string) {
  const file = UUID.test(sessionId) ? path.join(directory, sessionId + '.db') : undefined
  const at = Date.now()
  const before = file && withConversation(file, (db): Baseline => {
    const { step } = db.prepare('SELECT coalesce(max(idx), -1) AS step FROM steps').get()!
    let generation: number | undefined
    try { generation = Number(db.prepare('SELECT coalesce(max(idx), -1) AS idx FROM gen_metadata').get()!.idx) }
    catch { /* The step boundary is still usable. */ }
    return { step: Number(step), generation }
  })
  return (reported?: TokenUsage, finish = false): Reading => {
    const reading = before && file ? withConversation(file, (db): Reading => {
      const last = finish && db.prepare('SELECT * FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1').get(before.step)
      const error = last && last.step_type === ERROR_MESSAGE ? terminalError(last.step_payload) : undefined
      let accounting: Accounting
      try { accounting = readTurn(db, before, at) }
      catch { accounting = { costIncomplete: true } }
      return { ...accounting, terminalError: error, costIncomplete: accounting.costIncomplete || !!(error && last && last.status !== DONE) }
    }) : undefined
    if (!reading) return { usage: reported, costIncomplete: true }
    const { usage, context, costUsd, costIncomplete } = reading
    const unmatched = reported && (!usage || reported.input !== usage.input || reported.output !== usage.output || reported.cacheRead !== usage.cacheRead)
    const missingUsage = reported && (!usage || reported.input > usage.input || reported.output > usage.output || reported.cacheRead > usage.cacheRead)
    return {
      usage: missingUsage ? reported : usage,
      context, costUsd, terminalError: reading.terminalError,
      costIncomplete: costIncomplete || !!unmatched || undefined,
    }
  }
}

function readTurn(db: import('node:sqlite').DatabaseSync, before: Baseline, at: number): Accounting {
  const recorded = new Map<number, { id?: number; model?: string; limit?: number; invocation?: string }>()
  let costIncomplete = before.generation === undefined
  try {
    const generations = before.generation === undefined ? [] :
      db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').iterate(before.generation)
    for (const { idx, data } of generations) {
      if (!(data instanceof Uint8Array)) continue
      try {
        const generation = {
          id: Number(idx),
          model: utf8(bytesField(bytesField(data, 1), 19)),
          limit: recordedContextLimit(data),
          invocation: utf8(bytesField(data, 4)),
        }
        for (const index of stepIndices(data)) {
          if (index <= before.step) continue
          const previous = recorded.get(index)
          if (!previous) recorded.set(index, generation)
          else if (previous.model !== generation.model || previous.limit !== generation.limit || previous.invocation !== generation.invocation) {
            recorded.set(index, {})
          }
        }
      } catch {
        costIncomplete = true
      }
    }
  } catch {
    costIncomplete = true
  }

  const counted = new Map<number, TokenUsage>()
  let usage: TokenUsage | undefined
  let context: TurnEnd['context']
  let costUsd: number | undefined
  for (const step of db.prepare('SELECT idx, step_type, metadata FROM steps WHERE idx > ? AND status = ? AND step_type IN (?, ?) ORDER BY idx')
    .iterate(before.step, DONE, RESPONSE, ERROR_MESSAGE)) {
    const found = usageOf(step.metadata)
    const counts = found?.usage
    const candidate = recorded.get(Number(step.idx))
    const generation = found?.invocation && found.invocation === candidate?.invocation ? candidate : undefined
    if (step.step_type === RESPONSE) {
      const used = counts && counts.input + counts.cacheRead
      context = used && generation?.limit ? { used, limit: generation.limit } : undefined
    }
    if (!counts || generation?.id === undefined) costIncomplete = true
    else {
      const previous = counted.get(generation.id)
      if (previous) {
        if (counts.input !== previous.input || counts.output !== previous.output || counts.cacheRead !== previous.cacheRead) costIncomplete = true
        continue
      }
      counted.set(generation.id, counts)
      const usd = priceUsd('antigravity', generation.model, counts, at)
      if (usd === undefined) costIncomplete = true
      else costUsd = (costUsd ?? 0) + usd
    }
    if (!counts) continue
    usage = {
      input: (usage?.input ?? 0) + counts.input,
      output: (usage?.output ?? 0) + counts.output,
      cacheRead: (usage?.cacheRead ?? 0) + counts.cacheRead,
      cacheCreation: 0,
    }
  }
  return { usage, context, costUsd, costIncomplete }
}

type ChildRef = { id: string; spawned: boolean }
type TrackedSession = {
  id: string
  depth: number
  root: boolean
  spawned: boolean
  scanCursor?: number
  signature?: string
}

function conversationFile(directory: string, sessionId: string): string | undefined {
  return UUID.test(sessionId) ? path.join(directory, sessionId + '.db') : undefined
}

function extractSubagentRef(payload: unknown, metadata: unknown): ChildRef | undefined {
  try {
    const tool = bytesField(payload, 140)
    const result = bytesField(tool, 2)
    const detail = bytesField(result, 6)
    const typeUrl = utf8(bytesField(detail, 1))
    if (typeUrl === INVOKE_SUBAGENT_TYPE) {
      const id = utf8(bytesField(bytesField(bytesField(detail, 2), 2), 1))
      if (id && UUID.test(id)) return { id, spawned: true }
    } else if (typeUrl === SEND_MESSAGE_TYPE) {
      const id = utf8(bytesField(bytesField(detail, 2), 1))
      if (id && UUID.test(id)) return { id, spawned: false }
    }
    const call = bytesField(metadata, 4) ?? bytesField(bytesField(payload, 5), 4)
    const name = utf8(bytesField(call, 2))
    if (name === 'invoke_subagent') {
      const id = utf8(bytesField(bytesField(bytesField(bytesField(result, 3), 9), 5), 1))
        ?? CONVERSATION_ID_JSON.exec(utf8(bytesField(result, 1)) ?? '')?.[1]
      if (id && UUID.test(id)) return { id, spawned: true }
    } else if (name === 'send_message') {
      if (tool) {
        for (const [field, value] of fields(tool)) {
          if (field !== 1 || !(value instanceof Uint8Array)) continue
          if (utf8(bytesField(value, 1)) !== 'Recipient') continue
          const id = utf8(bytesField(value, 2))
          if (id && UUID.test(id)) return { id, spawned: false }
        }
      }
      const rawArgs = utf8(bytesField(call, 3))
      if (rawArgs) {
        const recipient = (JSON.parse(rawArgs) as { Recipient?: unknown }).Recipient
        if (typeof recipient === 'string' && UUID.test(recipient)) return { id: recipient, spawned: false }
      }
    }
  } catch {
    return
  }
}

export function antigravitySubagentTracker(
  directory: string,
  sessionId: string,
  options?: { existingSession?: boolean },
) {
  const rootFile = conversationFile(directory, sessionId)
  if (!rootFile) return { poll: () => false }
  const baseline = withConversation(rootFile, db =>
    Number(db.prepare('SELECT coalesce(max(idx), -1) AS step FROM steps').get()!.step))
  const rootCursor = baseline ?? (options?.existingSession ? undefined : -1)
  const tracked = new Map<string, TrackedSession>([[sessionId.toLowerCase(), {
    id: sessionId,
    depth: 0,
    root: true,
    spawned: false,
    scanCursor: rootCursor,
  }]])

  return {
    poll(): boolean {
      const root = tracked.get(sessionId.toLowerCase())
      if (!root || root.scanCursor === undefined) return false
      const queue = [...tracked.values()]
      let progressed = false
      for (let i = 0; i < queue.length; i++) {
        const entry = queue[i]!
        const file = conversationFile(directory, entry.id)
        if (!file) continue
        withConversation(file, db => {
          const initialRead = !entry.root && entry.signature === undefined
          if (!entry.root) {
            const row = db.prepare(
              'SELECT count(*) AS total, coalesce(max(idx), -1) AS maxIdx, coalesce(sum(status), 0) AS statusSum FROM steps',
            ).get() as { total: number; maxIdx: number; statusSum: number }
            const total = Number(row.total)
            const maxIdx = Number(row.maxIdx)
            const sig = `${total}:${maxIdx}:${Number(row.statusSum)}`
            if (initialRead) {
              entry.signature = sig
              if (entry.spawned && (total > 1 || maxIdx > 0)) progressed = true
            } else if (sig !== entry.signature) {
              entry.signature = sig
              progressed = true
            }
          }
          if (entry.depth >= MAX_SUBAGENT_DEPTH || entry.scanCursor === undefined) return
          const descendantsSpawned = entry.root || entry.spawned || !initialRead
          let nextCursor = entry.scanCursor
          let blocked = false
          const rows = db.prepare(
            'SELECT idx, status, step_payload, metadata FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx',
          ).iterate(entry.scanCursor, TOOL_CALL)
          for (const row of rows) {
            const ref = extractSubagentRef(row.step_payload, row.metadata)
            if (ref) {
              const key = ref.id.toLowerCase()
              if (!tracked.has(key) && tracked.size <= MAX_TRACKED_SUBAGENTS) {
                const child: TrackedSession = {
                  id: ref.id,
                  depth: entry.depth + 1,
                  root: false,
                  spawned: ref.spawned && descendantsSpawned,
                  scanCursor: -1,
                }
                tracked.set(key, child)
                queue.push(child)
              }
            }
            if (Number(row.status) < DONE) blocked = true
            else if (!blocked) nextCursor = Number(row.idx)
          }
          entry.scanCursor = nextCursor
        })
      }
      return progressed
    },
  }
}
