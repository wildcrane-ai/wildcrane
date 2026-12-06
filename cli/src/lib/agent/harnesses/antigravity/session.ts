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
const CHECKPOINT = 17
const DONE = 3
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

type Baseline = { step: number; generation: number }
type Accounting = Pick<TurnEnd, 'usage' | 'context' | 'costUsd' | 'costIncomplete'>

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
  const before = file && withConversation(file, db => db.prepare(
    'SELECT coalesce((SELECT max(idx) FROM steps), -1) AS step, coalesce((SELECT max(idx) FROM gen_metadata), -1) AS generation',
  ).get() as Baseline)
  return (reported?: TokenUsage): Accounting => {
    const recorded = before && file ? withConversation(file, db => readTurn(db, before, at)) : undefined
    if (!recorded) return { usage: reported, costIncomplete: true }
    const { usage, context, costUsd, costIncomplete } = recorded
    const unmatched = reported && (!usage || reported.input !== usage.input || reported.output !== usage.output || reported.cacheRead !== usage.cacheRead)
    const missingUsage = reported && (!usage || reported.input > usage.input || reported.output > usage.output || reported.cacheRead > usage.cacheRead)
    return {
      usage: missingUsage ? reported : usage,
      context, costUsd,
      costIncomplete: costIncomplete || !!unmatched || undefined,
    }
  }
}

function readTurn(db: import('node:sqlite').DatabaseSync, before: Baseline, at: number): Accounting {
  const recorded = new Map<number, { id?: number; model?: string; limit?: number; invocation?: string }>()
  for (const { idx, data } of db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx').iterate(before.generation)) {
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
      // Missing generation metadata leaves this step unpriced.
    }
  }

  const priced = new Set<number>()
  let usage: TokenUsage | undefined
  let context: TurnEnd['context']
  let costUsd: number | undefined
  let costIncomplete = false
  for (const step of db.prepare('SELECT idx, step_type, metadata FROM steps WHERE idx > ? AND status = ? AND step_type IN (?, ?) ORDER BY idx')
    .iterate(before.step, DONE, RESPONSE, CHECKPOINT)) {
    const found = usageOf(step.metadata)
    const counts = found?.usage
    const candidate = recorded.get(Number(step.idx))
    const generation = found?.invocation && found.invocation === candidate?.invocation ? candidate : undefined
    if (generation?.id === undefined) costIncomplete = true
    else if (!priced.has(generation.id)) {
      const usd = priceUsd('antigravity', generation.model, counts, at)
      if (usd === undefined) costIncomplete = true
      else {
        priced.add(generation.id)
        costUsd = (costUsd ?? 0) + usd
      }
    }
    if (step.step_type !== RESPONSE) continue
    const used = counts && counts.input + counts.cacheRead
    context = used && generation?.limit ? { used, limit: generation.limit } : undefined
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
