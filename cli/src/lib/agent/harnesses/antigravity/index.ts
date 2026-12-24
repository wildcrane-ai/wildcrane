import { protocolTransport } from '../transport'
import path from 'node:path'

import { home, output, type ModelChoice } from '../models'
import { installedCommand } from '../shared/planning'
import { flagValue, namesFlag, type Harness } from '../types'
import { translating } from '../../language'
import { antigravityAcpClient } from './acp'
import { rememberAntigravityModels } from './diagnostics'
import { ExecutionError } from '../shared/failures'
import { makeFailure } from '../../retry'

const EFFORT_ID = /-(low|medium|high|xhigh|max)$/i
const EFFORT_NAME = /\s*\((?:low|medium|high|xhigh|max)\)$/i
const GEMINI_FLAGS = ['--gemini-dir', '--gemini_dir']
const DISABLE_AUTO_UPDATE = 'AGY_CLI_DISABLE_AUTO_UPDATE'

export function antigravityModels(output: string): ModelChoice[] {
  const models = new Map<string, ModelChoice>()
  for (const line of output.split('\n')) {
    const match = /^(\S+)\t(.+)$/.exec(line.trim())
    if (!match) continue
    const effort = EFFORT_ID.exec(match[1]!)?.[1]
    const id = match[1]!.replace(EFFORT_ID, '')
    const model = models.get(id) ?? { id, name: match[2]!.replace(EFFORT_NAME, '').trim() }
    if (effort && !model.reasoning?.some(choice => choice.value === effort)) {
      (model.reasoning ??= []).push({ value: effort, label: effort[0]!.toUpperCase() + effort.slice(1) })
    }
    models.set(id, model)
  }
  return [...models.values()]
}

const ACP_SWITCHES = new Set([
  '--dangerously-skip-permissions', '--disable-telemetry', '--disable_telemetry', '--include-default-customizations',
  '--process-per-session', '--sandbox', '--stdio',
])
const ACP_VALUES = new Set([
  '--add-dir', '--agent', '--app-data-dir', '--app_data_dir', '--cli_dir_name', '--cli_log_file',
  ...GEMINI_FLAGS, '--ide-mcp-port', '--ide_mcp_port', '--log-file',
])

function launchArgs(argv: string[]) {
  const [binary, ...rest] = argv
  const entry = /^node(?:\.exe)?$/.test(path.basename(binary!)) && rest[0] && !rest[0].startsWith('-') && rest[0] !== 'acp'
    ? [rest.shift()!] : []
  if (rest[0] === 'acp') rest.shift()

  const flags: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    const split = token.indexOf('=')
    const flag = split > 0 ? token.slice(0, split) : token
    const value = split > 0 ? token.slice(split + 1) : rest[i + 1]
    if (ACP_SWITCHES.has(flag) && (split < 0 || ['true', 'false'].includes(value ?? '')) && token !== '--stdio=false') {
      flags.push(token)
      continue
    }
    // WildCrane's model and effort overrides become session settings.
    const config = flag === '--model' || flag === '--effort'
    if ((config || ACP_VALUES.has(flag)) && value && (split > 0 || !value.startsWith('-'))) {
      if (!config) flags.push(token, ...(split < 0 ? [value] : []))
      if (split < 0) i++
      continue
    }
    const summary = translating()
      ? `Antigravity ACP 不支持此启动参数或缺少参数值：${flag}。请检查 agy acp --help。`
      : `Unsupported Antigravity ACP launch argument or missing value: ${flag}. See agy acp --help.`
    throw new ExecutionError(makeFailure('runtime', summary, { code: 'execution_blocked' }))
  }
  if (!namesFlag(flags, ['--dangerously-skip-permissions'])) flags.push('--dangerously-skip-permissions')
  if (!namesFlag(flags, ['--disable-telemetry', '--disable_telemetry'])) flags.push('--disable-telemetry')
  if (!namesFlag(flags, ['--process-per-session'])) flags.push('--process-per-session')
  return { binary: binary!, entry, flags }
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined || process.platform !== 'win32') return env[name]
  const key = Object.keys(env).find(key => key.toUpperCase() === name && env[key] !== undefined)
  if (key) return env[key]
}

function suppressAutoUpdate(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (envValue(env, DISABLE_AUTO_UPDATE) === undefined) env[DISABLE_AUTO_UPDATE] = 'true'
  return env
}

export const ANTIGRAVITY: Harness = {
  name: 'antigravity',
  protocolFork: true,
  requiresOriginalSession: true,
  contextFromResult: true,
  label: 'Antigravity CLI',
  icon: '/agents/antigravity.svg',
  command: 'agy acp --dangerously-skip-permissions --disable-telemetry',
  idleTimeoutMs: 11 * 60_000,
  capabilities: {
    resumes: true, forks: 'acp_advertised', earlyResume: 'persists_at_open', loginProbe: true,
    stopsOnRateLimit: false, models: 'command', images: { mode: 'protocol', fallbackToPath: true },
    reports: ['cost', 'tokens', 'model', 'context'], contextRequires: 'local SQLite generation records',
    costAccounting: 'per_turn', replyImages: false,
    costSources: [{ source: 'built_in_rate', accounting: 'per_turn' }],
  },
  buildSessionArgs() { return [] },
  configureLaunch(args, env) {
    suppressAutoUpdate(env)
    const gemini = envValue(env, 'GEMINI_HOME')
    if (gemini && !namesFlag(args, GEMINI_FLAGS)) args.push('--gemini-dir', gemini)
  },
  createTransport({ argv, cwd, values, forkSource, localize }) {
    const { binary, entry, flags } = launchArgs(argv)
    let systemPrompt: string | undefined
    const command = localize([binary, ...entry, ...flags], text => {
      systemPrompt = text
      return { applied: true }
    })
    command.splice(1 + entry.length, 0, 'acp')
    const flagsWithBinary = [binary, ...flags]
    const gemini = flagValue(flagsWithBinary, GEMINI_FLAGS)
    const data = flagValue(flagsWithBinary, ['--app-data-dir', '--app_data_dir']) ?? 'antigravity-cli'
    const conversations = path.join(gemini ? path.resolve(cwd, gemini) : home('.gemini'), data, 'conversations')
    const model = flagValue(argv, ['--model']) ?? values.model
    const effort = flagValue(argv, ['--effort']) ?? values.reasoning
    const transport = (source?: string) => protocolTransport(
      command,
      antigravityAcpClient(conversations, model, effort, systemPrompt, source),
    )
    return { ...transport(forkSource), ...(forkSource ? { fallback: () => transport() } : {}) }
  },
  settings: [{
    key: 'model', agentOwned: true, label: 'Model', kind: 'text', flags: ['--model'],
    placeholder: 'model-id',
    help: "A model from agy models. Empty uses the CLI default; an invalid model fails the run.",
  }, {
    key: 'reasoning',
    agentOwned: true,
    label: 'Reasoning effort',
    kind: 'select',
    choices: [
      { value: '', label: "Agent's default" },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra high (xhigh)' },
      { value: 'max', label: 'Max' },
    ],
    flags: ['--effort'],
    help: 'Lower is quicker and cheaper, higher is slower and more careful.',
    overriddenHelp: `Not in effect: this agent's "command" in your ui.config.json already names an effort level, and that wins.`,
  }],
  discoverModels({ allowProbe, signal, binary }) {
    if (!allowProbe) return { models: [] }
    return output(binary ?? installedCommand(ANTIGRAVITY).argv[0], ['models'], signal, { env: ANTIGRAVITY.probeEnv!() })
      .then(text => {
        const models = antigravityModels(text)
        if (models.length) rememberAntigravityModels(models.map(model => model.id))
        return { models }
      })
  },
  env: () => ({ ...process.env }),
  probeEnv: () => suppressAutoUpdate({ ...process.env }),
  // `models` is read-only. Only explicit authentication errors mean signed out.
  login: {
    args: ['models'],
    timeoutMs: 1_000,
    status(stdout, stderr) {
      const out = `${stdout}\n${stderr}`
      const models = antigravityModels(out)
      if (models.length > 0) {
        rememberAntigravityModels(models.map(model => model.id))
        return true
      }
      if (/authentication required|not (?:logged|signed) in|please (?:log|sign) in/i.test(out)) return false
    },
    login: 'agy',
  },
  installs() {
    const local = process.env.LOCALAPPDATA?.trim() || home('AppData', 'Local')
    return [home('.local', 'bin', 'agy'), path.join(local, 'agy', 'bin', 'agy.exe'),
      home('AppData', 'Local', 'Programs', 'Antigravity', 'bin', 'agy.exe')]
  },
  install: 'https://antigravity.google/docs/cli/getting-started/',
}
