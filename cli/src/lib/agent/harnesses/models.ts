import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { copyEnv } from '../locate'
import { spawnable } from '../spawnable'
import type { Harness } from './types'
import { hasModelReasoning } from './names'
import type { HarnessSetting } from '../types'

export interface ReasoningChoice { value: string; label: string }
export interface ModelChoice { id: string; name: string; reasoning?: ReasoningChoice[] }
export interface ModelCatalog { models: ModelChoice[]; defaultReasoning?: ReasoningChoice[] }
export interface ModelDiscoveryContext { signal: AbortSignal; allowProbe: boolean; binary?: string }

export const MODEL_TIMEOUT_MS = 15_000
export const modelChoices = (ids: readonly string[]): ModelChoice[] => ids.map(id => ({ id, name: id }))
export const upstreamDefault = { value: '', label: 'Upstream default' }
export const reasoningSetting: HarnessSetting = { key: 'reasoning', kind: 'select', label: 'Reasoning effort', choices: [upstreamDefault] }
export const modelNamesOnly = (models: ModelChoice[]): ModelChoice[] => models.map(({ id, name }) => ({ id, name }))
export const reasoningChoices = (values: unknown[]): ReasoningChoice[] =>
  [...new Set(values.filter((value): value is string => typeof value === 'string' && !!value.trim()))]
    .map(value => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }))

export function versionAtLeast(output: string, minimum: [number, number, number]): boolean {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?=\s|$)/.exec(output.trim())
  if (!match) return false
  const version = match.slice(1).map(Number)
  const firstDifference = minimum.findIndex((part, index) => version[index] !== part)
  return firstDifference === -1 || version[firstDifference]! > minimum[firstDifference]!
}

export async function discoverHarnessModels(
  harness: Harness['name'],
  options: { allowProbe: boolean; previous?: ModelCatalog; history?: readonly string[]; signal?: AbortSignal; binary?: string },
): Promise<ModelCatalog> {
  const { harnessByName } = await import('./index')
  const source = harnessByName(harness)!.discoverModels
  const controller = new AbortController()
  const signal = controller.signal
  const abort = () => controller.abort()
  const timer = setTimeout(abort, MODEL_TIMEOUT_MS)
  timer.unref()
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()
  const previous = options.previous
  const scoped = hasModelReasoning(harness)
  let catalog = scoped && previous ? { models: modelNamesOnly(previous.models) } : previous
  try {
    if (options.allowProbe && source && !signal.aborted) {
      const probed = await new Promise<ModelCatalog | undefined>(resolve => {
        const aborted = () => resolve(undefined)
        signal.addEventListener('abort', aborted, { once: true })
        Promise.resolve().then(() => source({ signal, allowProbe: true, binary: options.binary }))
          .then(resolve, aborted).finally(() => signal.removeEventListener('abort', aborted))
      })
      if (probed?.models.length || probed?.defaultReasoning?.length) {
        catalog = { ...probed, models: probed.models.length ? probed.models : catalog?.models ?? [] }
      }
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
  if (!catalog?.models.length && source && !options.signal?.aborted) {
    try {
      const local = await source({ signal, allowProbe: false, binary: options.binary })
      catalog = { ...local, defaultReasoning: catalog?.defaultReasoning ?? local.defaultReasoning }
    } catch {}
  }
  return {
    ...catalog,
    models: normalizeModels([...(catalog?.models ?? []), ...modelChoices(options.history ?? [])]),
  }
}

export function normalizeModels(models: ModelChoice[]): ModelChoice[] {
  const seen = new Set<string>()
  return models.flatMap(model => {
    const id = model.id.trim()
    if (!id || seen.has(id)) return []
    seen.add(id)
    return [{ ...model, id, name: model.name.trim() || id }]
  })
}

/** A path under the user's home folder. */
export function home(...parts: string[]): string {
  return join(homedir(), ...parts)
}

export function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function num(value: unknown): number {
  return typeof value === 'number' ? value : Number.MAX_SAFE_INTEGER
}

/** The ids given, in the order given, without blanks or repeats. */
export function uniqueIds(list: string[]): string[] {
  return [...new Set(list.map((id) => id.trim()).filter(Boolean))]
}

const cached = new Map<string, { stamp: string; found: string[] }>()

/** The ids `pick` finds in a JSON file. `salt` belongs to a read whose answer depends on
 *  something outside the file — OpenCode's catalogue is cut down to the providers a second
 *  file names — so the cache turns over when that changes too. */
export function modelsIn(
  file: string,
  pick: (data: unknown) => string[],
  salt = '',
): string[] {
  let stamp: string
  try {
    const stat = statSync(file)
    stamp = `${stat.mtimeMs}:${stat.size}:${salt}`
  } catch {
    return cached.get(file)?.found ?? []
  }
  const hit = cached.get(file)
  if (hit?.stamp === stamp) return hit.found
  let found: string[] = []
  try {
    found = uniqueIds(pick(JSON.parse(readFileSync(file, 'utf8'))))
  } catch {
    found = []
  }
  if (found.length) cached.set(file, { stamp, found })
  return found.length ? found : hit?.found ?? []
}

/** What a command prints, or nothing when it fails or takes too long. */
export function output(command: string, args: string[], signal: AbortSignal, options: Pick<SpawnOptions, 'cwd' | 'env'> = {}): Promise<string> {
  return new Promise((resolve) => {
    let out = ''
    let child: ChildProcess
    try {
      const start = spawnable(command, args, { ...options, stdio: ['ignore', 'pipe', 'ignore'], env: copyEnv(command, options.env) })
      child = spawn(start.command, start.args, start.options)
    } catch {
      return resolve('')
    }
    let finished = false
    const done = (value: string) => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', aborted)
      child.kill()
      resolve(value)
    }
    const aborted = () => done('')
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) return done('')
    child.stdout?.on('data', (d) => (out += d))
    child.on('error', () => done(''))
    child.on('close', (code) => done(code === 0 ? out : ''))
  })
}
