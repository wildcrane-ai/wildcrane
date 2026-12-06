import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { machineHome } from '../../machine/home'
import type { LaunchPreparation } from '../spawnable'
import type { CostSource, HarnessOption, HarnessSetting } from '../types'
import type { HarnessTransport } from './transport'
import type { ModelCatalog, ModelDiscoveryContext } from './models'

export interface LoginProbe {
  /** What to run, after the binary the installed answer resolved. Side-effect free, and
   *  cheap enough to run every time the picker opens. */
  args: string[]
  /** A slow network probe must leave readiness unknown without holding the picker. */
  timeoutMs?: number
  /** True for output that says somebody is logged in. Read FIRST, so a CLI that prints both
   *  never draws a warning. */
  ready(output: string): boolean
  /** True for output that says nobody is. */
  loggedOut(output: string): boolean
  /** The command that logs the user back in, as a person would type it. */
  login: string
}

export type ImageCapability =
  | { mode: 'none' }
  | { mode: 'args'; args(file: string): string[] }
  | { mode: 'path'; verified: boolean }
  | { mode: 'protocol'; fallbackToPath?: boolean }

export interface HarnessCapabilities {
  resumes: boolean
  forks: boolean | 'acp_advertised'
  earlyResume: 'none' | 'adopts_id' | 'persists_at_open'
  loginProbe: boolean
  stopsOnRateLimit: boolean
  models: 'cache' | 'command' | 'acp_probe' | 'app_server_probe' | 'local_config' | 'history_only'
  images: ImageCapability
  reports: readonly ('cost' | 'tokens' | 'model' | 'context')[]
  /** Protocol or local data required for a context reading. */
  contextRequires?: string
  costAccounting: 'per_turn' | 'session_cumulative'
  /** Cost sources in priority order, with accounting before normalization. */
  costSources?: readonly { source: CostSource; accounting: 'per_turn' | 'session_cumulative' }[]
  replyImages: boolean
}

export type SessionMode =
  | { kind: 'start'; id: string }
  | { kind: 'resume'; resumeId: string }
  | { kind: 'fork'; id: string; resumeId: string }

export interface SessionArgsRequest {
  argv: string[]
  cwd: string
  session: SessionMode
}

type SystemPrompt = (text: string, argv: string[], env: NodeJS.ProcessEnv) => { args?: string[]; env?: NodeJS.ProcessEnv }

export interface TransportContext {
  argv: string[]
  cwd: string
  values: Record<string, string>
  nativeImages: boolean
  resumeId: string | null
  forkSource?: string
  localize(argv: string[], systemPrompt?: SystemPrompt | null): string[]
}

export interface Harness
  extends Omit<HarnessOption, 'binary' | 'installed' | 'version' | 'gaps' | 'runs' | 'values' | 'secretsSet' | 'ignored' | 'name'> {
  name: import('./names').HarnessName
  settings: HarnessSetting[]
  capabilities: HarnessCapabilities
  idleTimeoutMs?: number
  /** A native fork happens over the protocol. A predicate can reject saved CLI arguments. */
  protocolFork?: true | ((argv: string[], values: Record<string, string>) => boolean)
  /** A turn cannot recover by replacing the original session. */
  requiresOriginalSession?: boolean
  /** A live context reading is provisional when the turn has no final reading. */
  contextFromResult?: boolean
  discoverModels?(ctx: ModelDiscoveryContext): Promise<ModelCatalog> | ModelCatalog
  buildSessionArgs(req: SessionArgsRequest): string[]
  createTransport(ctx: TransportContext): HarnessTransport
  installs?(): string[]
  pinned?(): string | undefined
  formerCommands?: string[]
  providerEnv?: string[]
  env(): NodeJS.ProcessEnv
  configureLaunch?(argv: string[], env: NodeJS.ProcessEnv, values: Record<string, string>): void | LaunchPreparation
  quietStderr?(line: string): boolean
  login?: LoginProbe
  systemPrompt?: SystemPrompt
}

export function namesFlag(argv: string[], flags: string[]): boolean {
  return argv.some(tok => flags.some(flag => tok === flag || tok.startsWith(`${flag}=`)))
}

export function flagValue(argv: string[], flags: readonly string[]): string | undefined {
  let value: string | undefined
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!
    const equals = token.indexOf('=')
    if (equals > 0 && flags.includes(token.slice(0, equals))) value = token.slice(equals + 1)
    else if (flags.includes(token)) value = argv[++i]
  }
  return value
}

/** Whether argv can be translated without dropping options. */
export function onlyFlags(argv: string[], switches: readonly string[], options: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!
    if (switches.includes(token)) continue
    const equals = token.indexOf('=')
    if (equals > 0 && options.includes(token.slice(0, equals))) continue
    if (!options.includes(token) || argv[++i] === undefined) return false
  }
  return true
}

export const RAW_ARGS_KEY = 'args'

/** The key every connector's Model box saves under. Named here because it is the one
 *  setting the board itself fills anything into — discovered ids reach the box through
 *  it (agent/resolve.ts). */
export const MODEL_KEY = 'model'

export const RAW_ARGS: HarnessSetting = {
  key: RAW_ARGS_KEY,
  label: 'Extra arguments',
  kind: 'text',
  placeholder: '--max-budget-usd 5',
  help: "Appended to the command as written, for whatever the settings above don't cover. Split on spaces; a bad one fails the run and the log says why.",
}

/** `text` in a file of the machine's own folder, for a connector that reads its system prompt
 *  from one (#104). Never in the project. */
export function machineFile(name: string, text: string): string {
  const suffix = createHash('sha256').update(text).digest('hex').slice(0, 16)
  const file = path.join(machineHome(), 'prompts', `${path.parse(name).name}-${suffix}${path.extname(name)}`)
  try {
    if (fs.readFileSync(file, 'utf8') === text) return file
  } catch {
    // Not written yet.
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}
