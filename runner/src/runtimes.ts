import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'

import { LANGUAGE_ENV } from '../../cli/src/lib/agent/language'
import { splitCommand } from '../../cli/src/lib/agent/argv'
import { HARNESSES as ALL, harnessByName } from '../../cli/src/lib/agent/harnesses'
import { installedCommand, planHarnessTurn, promptInput, resolveForkStrategy, type HarnessPlan } from '../../cli/src/lib/agent/harnesses/launch'
import { MODEL_KEY, type Harness } from '../../cli/src/lib/agent/harnesses/types'
import { hasModelReasoning } from '../../cli/src/lib/agent/harnesses/names'
import { copyEnv, locate, spawnName, warm } from '../../cli/src/lib/agent/locate'
import { spawnable } from '../../cli/src/lib/agent/spawnable'
import { providerFor, type SettingValues } from '../../cli/src/lib/agent/run-settings'
import type { HarnessSetting } from '../../cli/src/lib/agent/types'
import { ModelLists, type ModelSource } from './model-list'
import { discoverHarnessModels, type ModelCatalog } from '../../cli/src/lib/agent/harnesses/models'
import type { SessionMode } from '../../cli/src/lib/agent/harnesses/types'
import { RUNTIMES, type Job, type RuntimeReport, type SettingDecl } from './api'

const HARNESSES = Object.fromEntries(RUNTIMES.map((name) => [name, ALL.find((h) => h.name === name)!])) as Record<Job['runtime'], Harness>

const LOGIN_PROBE_MS = 5_000

export interface Plan extends HarnessPlan {
  prompt: string
  fallback?(): Plan
}

export const LABELS = Object.fromEntries(RUNTIMES.map((name) => [name, HARNESSES[name].label])) as Record<Job['runtime'], string>

/** The settings a runtime takes, and the ones of them that are keys. */
export const settingKeys = (runtime: Job['runtime']) => HARNESSES[runtime].settings.map((s) => s.key)
export const secretKeys = (runtime: Job['runtime']) => HARNESSES[runtime].settings.filter((s) => s.kind === 'secret').map((s) => s.key)

/** The key of the runtime's provider list, and the provider its settings pick. */
export const providerKey = (runtime: Job['runtime']) => HARNESSES[runtime].settings.find((s) => s.kind === 'provider')?.key
export const providerOf = (runtime: Job['runtime'], model?: string | null, given: Settings = {}) =>
  providerFor(HARNESSES[runtime], held(runtime, model, given))?.id

/** A runtime's settings beside its model, and the keys this computer holds for it (#2135). */
export interface Settings {
  settings?: Record<string, string> | null
  secrets?: Record<string, string>
}

function held(runtime: Job['runtime'], model: string | null | undefined, given: Settings): SettingValues {
  const keys = new Set(HARNESSES[runtime].settings.map((s) => s.key))
  const values = Object.fromEntries(Object.entries(given.settings ?? {}).filter(([k, v]) => keys.has(k) && k !== MODEL_KEY && typeof v === 'string' && v))
  if (model) values[MODEL_KEY] = model
  return { values, secretsSet: Object.keys(given.secrets ?? {}).filter((k) => given.secrets![k]) }
}

/** What a person runs to sign the runtime's CLI in. */
export const hints = (runtime: Job['runtime']) => ({ login: HARNESSES[runtime].login?.login })

export function plan(runtime: Job['runtime'], prompt: string, cwd: string, resume?: string | null, model?: string | null, given: Settings = {}, fork = false, language: 'zh' | 'en' | null = null, images: readonly string[] = [], writePrompt?: (prompt: string) => string): Plan {
  const harness = harnessByName(runtime)
  if (!harness) throw new Error(`Unsupported harness: ${runtime}.`)
  const { argv, note } = installedCommand(harness)
  const session: SessionMode = fork
    ? resume && resolveForkStrategy(runtime, resume) === 'native' ? { kind: 'fork', id: randomUUID(), resumeId: resume } : { kind: 'start', id: randomUUID() }
    : resume ? { kind: 'resume', resumeId: resume } : { kind: 'start', id: randomUUID() }
  const launch = planHarnessTurn({
    harness: runtime, command: argv, session, cwd, settings: held(runtime, model, given),
    secrets: given.secrets ?? {}, language, images, note,
    env: { WILDCRANE_JOB: '1', [LANGUAGE_ENV]: language ?? '' },
  })
  const adapt = (started: HarnessPlan): Plan => ({
    ...started, ...promptInput(started, prompt, writePrompt), prompt,
    fallback: started.fallback && (() => adapt(started.fallback!())),
  })
  return adapt(launch)
}

/** What a form needs of one setting: never how it reaches a run. */
export function declOf(setting: HarnessSetting): SettingDecl {
  return {
    key: setting.key,
    label: setting.label,
    kind: setting.kind,
    ...(setting.help ? { help: setting.help } : {}),
    ...(setting.placeholder ? { placeholder: setting.placeholder } : {}),
    ...(setting.choices ? { choices: setting.choices.map(({ value, label }) => ({ value, label })) } : {}),
    ...(setting.providers ? { providers: setting.providers.map(({ id, label, blurb, needs }) => ({ id, label, blurb, needs })) } : {}),
    ...(setting.defaultProvider ? { defaultProvider: setting.defaultProvider } : {}),
  }
}

/** Quick detection starts model discovery in the background. */
export async function detectRuntimes(quick = false, only?: Job['runtime']): Promise<RuntimeReport[]> {
  return Promise.all(
    (Object.keys(HARNESSES) as Job['runtime'][]).filter((name) => !only || name === only).map(async (name) => {
      const harness = HARNESSES[name]
      const settings = harness.settings.map(declOf)
      await warm(harness)
      const copy = locate(harness)
      if (!copy) return { name, installed: false, settings }
      const loggedIn = harness.login ? await probeLogin(spawnName(copy, splitCommand(harness.command)[0]!), harness) : undefined
      const report = { name, installed: true, ...(copy.version ? { version: copy.version } : {}), ...(loggedIn === undefined ? {} : { loggedIn }), settings }
      return readModels(report, !quick)
    }),
  )
}

/** Refresh every source without waiting for a CLI or discarding a successful list. */
export function refreshModels(found: RuntimeReport[]): Promise<RuntimeReport[]> {
  return Promise.all(found.map((report) => report.installed ? readModels(report) : report))
}

async function readModels(report: RuntimeReport, wait = false): Promise<RuntimeReport> {
  let scope: { stamp: string; binary: string } | undefined
  if (hasModelReasoning(report.name)) {
    const copy = locate(HARNESSES[report.name])
    if (!copy) return { ...report, installed: false, version: undefined, models: undefined }
    const stat = statSync(copy.file, { throwIfNoEntry: false })
    if (!stat) return { ...report, installed: false, version: undefined, models: undefined }
    scope = { binary: copy.file, stamp: JSON.stringify([copy.file, copy.version, stat.ino, stat.mtimeMs, stat.size]) }
    report = { ...report, version: copy.version ?? undefined }
  }
  let previous: ModelCatalog = { models: report.models ?? [], defaultReasoning: report.settings?.find(setting => setting.key === 'reasoning')?.choices }
  if (!report.models) {
    const local = await discoverHarnessModels(report.name, { allowProbe: false })
    previous = { ...local, defaultReasoning: local.defaultReasoning ?? previous.defaultReasoning }
  }
  const { models, defaultReasoning } = await modelLists.read(report.name, previous, wait, scope)
  const settings = defaultReasoning
    ? report.settings?.map(setting => setting.key === 'reasoning' ? { ...setting, choices: defaultReasoning } : setting)
    : report.settings
  return { ...report, models: models.length ? models : undefined, settings }
}

const sources = Object.fromEntries(ALL.filter(harness => harness.discoverModels).map(({ name }) => [
  name, (signal: AbortSignal, previous: ModelCatalog, binary?: string) => discoverHarnessModels(name, { allowProbe: true, signal, previous, binary }),
])) as Partial<Record<Job['runtime'], ModelSource>>
export const modelLists = new ModelLists(sources)

function probeLogin(binary: string, harness: Harness): Promise<boolean | undefined> {
  const probe = harness.login!
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      const start = spawnable(binary, probe.args, { stdio: ['ignore', 'pipe', 'pipe'], env: copyEnv(binary, harness.probeEnv?.()) })
      child = spawn(start.command, start.args, start.options)
    } catch {
      return resolve(undefined)
    }
    const timer = setTimeout(() => { child.kill(); resolve(undefined) }, probe.timeoutMs ?? LOGIN_PROBE_MS)
    child.stdout?.setEncoding('utf8').on('data', (d) => (stdout += d))
    child.stderr?.setEncoding('utf8').on('data', (d) => (stderr += d))
    child.on('error', () => resolve(undefined))
    child.on('close', () => {
      clearTimeout(timer)
      resolve(probe.status(stdout, stderr))
    })
  })
}
