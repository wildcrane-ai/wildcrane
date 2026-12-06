import type { Language } from '../../../machine/types'
import { quoteArg, splitCommand } from '../../argv'
import { commandBinary } from '../../installed'
import { brokenEntryNote, chooseCopy, copyEnv, isCopy, spawnName, SPAWN_MS } from '../../locate'
import { effectiveValues, settingArgs, settingEnv, withSystemLanguage, type SettingValues } from '../../run-settings'
import { DEFAULT_IDLE_TIMEOUT_MS } from '../../idle'
import type { LaunchPreparation } from '../../spawnable'
import type { HarnessName } from '../names'
import type { HarnessTransport } from '../transport'
import type { Harness, SessionMode } from '../types'

/** Saved command overrides keep their flags and any explicit binary. */
export function commandOf(block: Record<string, string>, harness: Harness): string {
  const command = ownCommand(block, harness)
  return pinnedBy(block, harness) ? command : locatedCommand(command, harness)
}

function ownCommand(block: Record<string, string>, harness: Harness): string {
  const saved = block.command?.trim()
  return saved && !harness.formerCommands?.includes(saved) ? saved : harness.command
}

export const pinnedBy = (block: Record<string, string>, harness: Harness) =>
  commandBinary(ownCommand(block, harness)) !== commandBinary(harness.command)

// The resolved path goes back QUOTED, because the command string is re-split by every reader
// (agent/argv.ts). Only the first word is rewritten: a hand-written argument is never re-spelt.
function locatedCommand(command: string, harness: Harness): string {
  const binary = commandBinary(command)
  const spawns = spawnName(chooseCopy(harness), binary)
  if (spawns === binary) return command
  return `${quoteArg(spawns)}${command.slice(command.indexOf(binary) + binary.length)}`
}

/** Recheck the binary of a saved plan when it starts. */
export function startableBinary(binary: string, harness: Harness, pinned = false): { binary: string; note?: string } {
  const own = commandBinary(harness.command)
  if (pinned || !binary || (binary !== own && !isCopy(harness, binary))) return { binary }
  const copy = chooseCopy(harness, SPAWN_MS)
  if (!copy) return { binary }
  const note = brokenEntryNote(copy, own, harness)
  return { binary: spawnName(copy, own), ...(note ? { note } : {}) }
}

export function installedCommand(harness: Harness): { argv: [string, ...string[]]; note?: string } {
  const [binary, ...flags] = splitCommand(harness.command)
  const start = startableBinary(binary!, harness)
  return { argv: [start.binary, ...flags], note: start.note }
}

export function sessionArgs(harness: Harness, command: string[], settings: SettingValues, cwd: string, session: SessionMode) {
  const argv = [...command, ...settingArgs(harness, settings)]
  const extra = harness.buildSessionArgs({ argv, cwd, session })
  const resumeId = session.kind === 'resume' ? session.resumeId
    : harness.capabilities.earlyResume === 'adopts_id' ? session.id : null
  return { argv: [...argv, ...extra], resumeId }
}

export type ImageDelivery = { mode: 'none' | 'args' | 'path' | 'protocol'; files: readonly string[] }

export function imageDelivery(harness: Harness, files: readonly string[]): ImageDelivery {
  const mode = harness.capabilities.images.mode
  if (!files.length) return { mode: 'none', files }
  if (mode === 'none') throw new Error(`${harness.label} does not support image input.`)
  return { mode, files }
}

export interface HarnessPlanRequest {
  harness: HarnessName
  command: string[]
  cwd: string
  session: SessionMode | { kind: 'saved'; resumeId: string | null; forkSource?: string }
  settings: SettingValues
  secrets: Record<string, string>
  language: Language | null
  env?: NodeJS.ProcessEnv
  images?: readonly string[]
  note?: string
}

export interface HarnessPlan {
  harness: HarnessName
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  images: ImageDelivery
  resumeId: string | null
  prepare?: LaunchPreparation
  startNote?: string
  managedProcess?: boolean
  idleRecovery?: boolean
  idleTimeoutMs: number
  quietStderr?(line: string): boolean
  transport: HarnessTransport
  fallback?(): HarnessPlan
}

export function planHarness(harness: Harness, req: Omit<HarnessPlanRequest, 'harness'>): HarnessPlan {
  const idleTimeoutMs = harness.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const { cwd, settings, secrets, language, session } = req
  if (session.kind === 'resume' && !harness.capabilities.resumes) throw new Error(`${harness.label} does not support resuming sessions.`)
  if (session.kind === 'fork' && !harness.capabilities.forks) throw new Error(`${harness.label} does not support forking sessions.`)
  const { argv, resumeId } = session.kind === 'saved' ? { argv: req.command, resumeId: session.resumeId }
    : sessionArgs(harness, req.command, settings, cwd, session)
  const forkSource = session.kind === 'fork' ? session.resumeId
    : session.kind === 'saved' && !session.resumeId ? session.forkSource : undefined
  const [binary, ...commandArgs] = argv
  const baseEnv = { ...settingEnv(harness, settings, secrets, cwd), ...req.env }
  const values = effectiveValues(harness, settings)
  const prepare = harness.configureLaunch?.(commandArgs, baseEnv, values) || undefined
  const capability = harness.capabilities.images
  const build = (images: ImageDelivery): HarnessPlan => {
    let env = baseEnv
    let languageNote: string | undefined
    const args = capability.mode === 'args' ? commandArgs.concat(images.files.flatMap(capability.args)) : commandArgs
    const transport = harness.createTransport({
      argv: [binary!, ...args], cwd, values, resumeId, forkSource, nativeImages: images.mode === 'protocol',
      localize(argv, systemPrompt = harness.systemPrompt) {
        const localized = withSystemLanguage({ systemPrompt: systemPrompt ?? undefined }, argv, baseEnv, language)
        env = localized.env
        languageNote = localized.note
        return localized.argv
      },
    })
    const wrap = (transport: HarnessTransport): HarnessPlan => {
      const [command, ...args] = transport.argv
      return {
        harness: harness.name, command: command!, args, resumeId, prepare,
        images: transport.useImagePaths ? { ...images, mode: 'path' } : images,
        env: copyEnv(binary!, env), quietStderr: harness.quietStderr, transport,
        startNote: [req.note, languageNote, transport.note].filter(Boolean).join('\n') || undefined,
        managedProcess: transport.managedProcess, idleRecovery: transport.idleRecovery, idleTimeoutMs,
        fallback: transport.fallback ? () => wrap(transport.fallback!())
          : !transport.useImagePaths && images.mode === 'protocol' && capability.mode === 'protocol' && capability.fallbackToPath
            ? () => build({ ...images, mode: 'path' }) : undefined,
      }
    }
    return wrap(transport)
  }
  return build(imageDelivery(harness, req.images ?? []))
}
