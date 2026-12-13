// File layout shared by the CLI and Runner.
import fs from 'node:fs'
import path from 'node:path'

export const RUNS_FOLDER = 'runs'
export const DELIVERIES_FOLDER = 'deliveries'
export const REFINE_STATE_FILE = 'refine-state.json'
export const LEGACY_STATE_FILE = 'sessions.json'
export const LEGACY_STATE_ARCHIVE = 'sessions.json.migrated'

type Row = Record<string, unknown>
type Rows = Map<string, Row | null>

export interface StateFiles {
  runs: Rows
  deliveries: Rows
  refine: Row
}

const isRow = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (error) { if (!missing(error)) throw error }
}

const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w.-]+$/.test(id)

export function recordFile(dir: string, folder: string, id: string): string {
  if (!validId(id)) throw new Error(`Invalid execution record ID: ${id}`)
  return path.join(dir, folder, `${id}.json`)
}

export function legacyStatePath(dir: string): string {
  return path.join(dir, LEGACY_STATE_FILE)
}

export function hasLegacyState(dir: string): boolean {
  return fs.existsSync(legacyStatePath(dir)) && !fs.existsSync(path.join(dir, LEGACY_STATE_ARCHIVE))
}

function legacyRows(entries: unknown[], key: string): Rows {
  return new Map(entries.flatMap(entry => isRow(entry) && validId(entry[key]) ? [[entry[key], entry]] : []))
}

export function readLegacyState(dir: string): StateFiles | undefined {
  if (!hasLegacyState(dir)) return undefined
  const legacy = readJson(legacyStatePath(dir))
  if (legacy === undefined) return undefined
  if (!isRow(legacy)) throw new Error('Invalid legacy execution state.')
  const runs = Array.isArray(legacy.runs) ? legacy.runs : [
    ...(Array.isArray(legacy.live) ? legacy.live : []),
    ...(Array.isArray(legacy.finished) ? legacy.finished : []),
  ]
  return {
    runs: legacyRows(runs, 'sessionId'),
    deliveries: legacyRows(Array.isArray(legacy.deliveries) ? legacy.deliveries : [], 'deliveryId'),
    refine: { marks: legacy.marks ?? {}, ...(legacy.refined === undefined ? {} : { refined: legacy.refined }) },
  }
}

function readRows(dir: string, folder: string, key: string, legacy: Rows | undefined): Rows {
  let names: string[]
  try { names = fs.readdirSync(path.join(dir, folder)).sort() }
  catch (error) { if (!missing(error)) throw error; names = [] }
  const rows = new Map(legacy)
  for (const name of names) {
    const id = name.slice(0, -'.json'.length)
    if (!name.endsWith('.json') || !validId(id)) continue
    const row = readJson(recordFile(dir, folder, id))
    if (row === undefined) continue
    if (row !== null && (!isRow(row) || row[key] !== id)) throw new Error(`Invalid execution record: ${name}`)
    rows.set(id, row)
  }
  return rows
}

export function readRunRows(dir: string): Rows {
  return readRows(dir, RUNS_FOLDER, 'sessionId', readLegacyState(dir)?.runs)
}

export function readDeliveryRows(dir: string): Rows {
  return readRows(dir, DELIVERIES_FOLDER, 'deliveryId', readLegacyState(dir)?.deliveries)
}

export function readDeliveryState(dir: string, id: string): Row | undefined {
  const legacy = readLegacyState(dir)?.deliveries.get(id)
  const row = readJson(recordFile(dir, DELIVERIES_FOLDER, id))
  return row === undefined ? legacy ?? undefined : isRow(row) && row.deliveryId === id ? row : undefined
}

export function readStateFiles(dir: string, legacy: StateFiles | null | undefined = readLegacyState(dir)): StateFiles {
  const refine = readJson(path.join(dir, REFINE_STATE_FILE))
  return {
    runs: readRows(dir, RUNS_FOLDER, 'sessionId', legacy?.runs),
    deliveries: readRows(dir, DELIVERIES_FOLDER, 'deliveryId', legacy?.deliveries),
    refine: isRow(refine) ? refine : legacy?.refine ?? {},
  }
}

export function hasRunState(dir: string): boolean {
  return hasLegacyState(dir) || [RUNS_FOLDER, DELIVERIES_FOLDER, REFINE_STATE_FILE]
    .some(name => fs.existsSync(path.join(dir, name)))
}
