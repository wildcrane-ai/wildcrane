import { protocolTransport } from '../transport'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { machineHome } from '../../../machine/home'

import { home, output, type ModelChoice } from '../models'
import { installedCommand } from '../shared/planning'
import { flagValue, namesFlag, type Harness } from '../types'
import { translating } from '../../language'
import { antigravityAcpClient } from './acp'
import { ExecutionError } from '../shared/failures'
import { makeFailure } from '../../retry'

const EFFORT_ID = /-(low|medium|high|xhigh|max)$/i
const EFFORT_NAME = /\s*\((?:low|medium|high|xhigh|max)\)$/i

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
  '--gemini-dir', '--gemini_dir', '--ide-mcp-port', '--ide_mcp_port', '--log-file',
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
  return { binary: binary!, entry, flags }
}

function systemPrompt(text: string, _argv: string[], env: NodeJS.ProcessEnv) {
  const rule = `${text}\n\nThe task working directory is ${env.PWD ?? process.cwd()}. Use it as the base for project files and commands. This additional workspace contains only language rules; do not write task output here.`
  const hash = createHash('sha256').update(rule).digest('hex').slice(0, 16)
  const root = path.join(machineHome(), 'prompts', `antigravity-${hash}`)
  const file = path.join(root, '.agents', 'rules', 'language.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `---\ntrigger: always_on\n---\n\n${rule}\n`)
  return { args: ['--add-dir', root] }
}

export const ANTIGRAVITY: Harness = {
  name: 'antigravity',
  requiresOriginalSession: true,
  contextFromResult: true,
  label: 'Antigravity CLI',
  icon: '/agents/antigravity.svg',
  command: 'agy acp --dangerously-skip-permissions --disable-telemetry',
  idleTimeoutMs: 11 * 60_000,
  capabilities: {
    resumes: true, forks: false, earlyResume: 'persists_at_open', loginProbe: true,
    stopsOnRateLimit: false, models: 'command', images: { mode: 'protocol', fallbackToPath: true },
    reports: ['cost', 'tokens', 'model', 'context'], contextRequires: 'local SQLite generation records',
    costAccounting: 'per_turn', replyImages: false,
    costSources: [{ source: 'built_in_rate', accounting: 'per_turn' }],
  },
  buildSessionArgs() { return [] },
  createTransport({ argv, cwd, values, localize }) {
    const { binary, entry, flags } = launchArgs(argv)
    const command = localize([binary, ...entry, ...flags])
    command.splice(1 + entry.length, 0, 'acp')
    const flagsWithBinary = [binary, ...flags]
    const gemini = flagValue(flagsWithBinary, ['--gemini-dir', '--gemini_dir'])
    const data = flagValue(flagsWithBinary, ['--app-data-dir', '--app_data_dir']) ?? 'antigravity-cli'
    const conversations = path.join(gemini ? path.resolve(cwd, gemini) : home('.gemini'), data, 'conversations')
    return protocolTransport(command, antigravityAcpClient(conversations,
      flagValue(argv, ['--model']) ?? values.model, flagValue(argv, ['--effort']) ?? values.reasoning))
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
    return output(binary ?? installedCommand(ANTIGRAVITY).argv[0], ['models'], signal)
      .then(text => ({ models: antigravityModels(text) }))
  },
  env: () => ({ ...process.env }),
  systemPrompt,
  // `models` is read-only. Only explicit authentication errors mean signed out.
  login: {
    args: ['models'],
    timeoutMs: 1_000,
    ready: (out) => antigravityModels(out).length > 0,
    loggedOut: (out) => /authentication required|not (?:logged|signed) in|please (?:log|sign) in/i.test(out),
    login: 'agy',
  },
  installs: () => [home('.local', 'bin', 'agy'), home('AppData', 'Local', 'Programs', 'Antigravity', 'bin', 'agy.exe')],
  install: 'https://antigravity.google/docs/cli/getting-started/',
}
