import { protocolTransport, streamTransport } from '../transport'
import { join } from 'node:path'

import { installedCommand } from '../shared/planning'
import { home, reasoningSetting } from '../models'
import { reasoningFallback } from '../shared/acp-reasoning'
import { kimiModels } from './models'
import { kimiAcpClient } from './acp'
import { createKimiStreamRenderer } from './stream'
import type { HarnessTransport } from '../transport'
import { flagValue, machineFile, namesFlag, onlyFlags, type Harness } from '../types'

// Print mode uses automatic permissions. Keep -p last so the appended prompt is its value.
function kimiExtraArgs(argv: string[], before: string[] = []): string[] {
  const extra: string[] = []
  if (!namesFlag(argv, ['--output-format'])) extra.push('--output-format', 'stream-json')
  extra.push(...before)
  if (!namesFlag(argv, ['-p', '--prompt'])) extra.push('-p')
  return extra
}

const SESSION_FLAGS = ['--session', '-S', '--resume', '-r']

function canUseKimiAcp(argv: string[], resumeId: string | null, args?: string): boolean {
  return !args && (!namesFlag(argv, SESSION_FLAGS) || !!resumeId && flagValue(argv, SESSION_FLAGS) === resumeId)
    && onlyFlags(argv, ['-p', '--prompt', '--auto'], ['--output-format', '-m', '--model', ...SESSION_FLAGS])
}

export function kimiReasoningModel(argv: string[], values: Record<string, string>, resumeId: string | null = null): string | undefined {
  if (values.provider !== 'endpoint' && canUseKimiAcp(argv, resumeId, values.args)) return flagValue(argv, ['-m', '--model'])
}

export const KIMI: Harness = {
  name: 'kimi',
  protocolFork: (argv, values) => canUseKimiAcp(argv, null, values.args),
  label: 'Kimi Code',
  icon: '/agents/kimi.svg',
  // No `-p` here on purpose: it has to be the last flag on the line, and this is only the
  // start of one. `kimiExtraArgs` adds it after everything else.
  command: 'kimi --output-format stream-json',
  capabilities: {
    resumes: true, forks: 'acp_advertised', earlyResume: 'none', loginProbe: false,
    stopsOnRateLimit: false, models: 'command', images: { mode: 'protocol', fallbackToPath: true },
    reports: ['tokens', 'model', 'context', 'cost'], contextRequires: 'ACP usage_update or Kimi session records',
    costAccounting: 'per_turn', replyImages: false,
    costSources: [{ source: 'upstream', accounting: 'session_cumulative' }],
  },
  async discoverModels({ allowProbe, signal, binary }) {
    if (!allowProbe) return { models: [] }
    return { models: await kimiModels(binary ?? installedCommand(KIMI).argv[0], signal) }
  },
  buildSessionArgs({ argv, session }) {
    if (session.kind === 'resume') {
      return kimiExtraArgs(argv, namesFlag(argv, SESSION_FLAGS) ? [] : ['--session', session.resumeId])
    }
    return kimiExtraArgs(argv)
  },
  createTransport({ argv, cwd, values, forkSource, nativeImages, resumeId, localize }) {
    const model = flagValue(argv, ['-m', '--model'])
    const effort = values.reasoning
    const prepareEnv: HarnessTransport['prepareEnv'] = effort ? async (env, cwd, log, signal) => {
      const selected = kimiReasoningModel(argv, values, resumeId)
      if (selected && !env.KIMI_MODEL_NAME) {
        const timeout = AbortSignal.timeout(5_000)
        const models = await kimiModels(argv[0]!, signal ? AbortSignal.any([signal, timeout]) : timeout, { cwd, env }).catch(() => [])
        if (models.find(found => found.id === selected)?.reasoning?.some(choice => choice.value === effort)) {
          return { ...env, KIMI_MODEL_THINKING_EFFORT: effort }
        }
      }
      log(`[board] ${reasoningFallback('Kimi Code', effort)}\n`)
      return env
    } : undefined
    const print = () => {
      const args = localize(argv)
      const session = flagValue(args, SESSION_FLAGS)
      return { ...streamTransport(args, createKimiStreamRenderer(cwd, session)), prepareEnv, useImagePaths: nativeImages }
    }
    if ((forkSource || nativeImages) && canUseKimiAcp(argv, resumeId, values.args)) {
      const client = kimiAcpClient(model ?? values.model, forkSource)
      return { ...protocolTransport(localize([argv[0]!, 'acp'], null), client), prepareEnv, fallback: forkSource ? print : undefined }
    }
    if (forkSource) throw new Error('Kimi session forking requires ACP-compatible arguments.')
    return print()
  },
  // An agent file wrapping Kimi's own prompt in `${base_prompt}`. Only a new session takes one;
  // a resumed one keeps the agent it opened with, and Kimi refuses the flag beside `--session`.
  systemPrompt(text, argv) {
    if (namesFlag(argv, ['--session', '-S', '--resume', '-r', '--continue', '-C', '--agent', '--agent-file'])) return {}
    const file = machineFile('kimi-language.md', `---\nname: akb-language\ndescription: Kimi's default agent, told which language to write in\n---\n\n\${base_prompt}\n\n${text}\n`)
    return { args: ['--agent-file', file] }
  },

  // What Kimi takes: who pays for the run and where it goes, then the model. The provider
  // comes first because it decides the rest.
  settings: [
    {
      key: 'provider',
      label: 'Provider',
      kind: 'provider',
      defaultProvider: 'signin',
      providers: [
        {
          id: 'signin',
          label: 'Kimi sign-in',
          blurb: 'Runs on the login your kimi CLI already has. Nothing else to fill in.',
          // The Model box belongs to this pick alone. Under it a model is an ALIAS out of
          // Kimi's own config.toml, which `-m` selects; the other pick names a model id and
          // an endpoint to send it to instead, so one box each rather than two on screen.
          needs: ['model'],
        },
        {
          id: 'endpoint',
          label: 'Custom model endpoint',
          blurb: 'Any Kimi-, Anthropic- or OpenAI-shaped endpoint, with its own key.',
          needs: ['modelName', 'protocol', 'baseUrl', 'apiKey'],
          // Three of the four have to be filled: KIMI_MODEL_NAME is the switch that turns
          // this channel on and Kimi fails immediately when a required variable beside it is
          // missing. The base URL is what makes the pick mean anything — left empty Kimi
          // falls back to that format's own default address, which for the default format is
          // where the sign-in pick already goes. The format itself is optional: empty is
          // Kimi's own, which is what the box's first choice says.
          requires: ['modelName', 'baseUrl', 'apiKey'],
          // A board that pasted an endpoint key before this list existed pasted it to run
          // on it, so it reads as this provider until the user picks otherwise.
          preferWhenSet: ['apiKey'],
        },
      ],
    },
    {
      key: 'model',
      agentOwned: true,
      label: 'Model',
      kind: 'text',
      placeholder: 'kimi-for-coding',
      flags: ['-m', '--model'],
      help: "An alias from your kimi config. Empty runs the agent's default. A wrong one fails the run; the log says why.",
      overriddenHelp: `Not in effect: this agent's "command" in your ui.config.json already names a model, and that wins.`,
    },
    reasoningSetting,
    // The endpoint pick's own boxes. Each reaches the run as the variable Kimi reads for it
    // rather than as a flag, because its CLI takes none of them on the command line.
    {
      key: 'modelName',
      agentOwned: true,
      label: 'Model id',
      kind: 'text',
      env: 'KIMI_MODEL_NAME',
      placeholder: 'kimi-k2-thinking',
      help: 'The id sent to the endpoint, as that endpoint spells it.',
    },
    // Which shape the endpoint answers in. A list, not a box: these three are Kimi's own
    // vocabulary and can't go stale. Without it the pick reaches Kimi-shaped endpoints only,
    // which is not what most gateways are.
    {
      key: 'protocol',
      label: 'Endpoint format',
      kind: 'select',
      env: 'KIMI_MODEL_PROVIDER_TYPE',
      choices: [
        { value: '', label: 'Kimi (default)' },
        { value: 'anthropic', label: 'Anthropic' },
        { value: 'openai', label: 'OpenAI' },
      ],
      help: 'The API your gateway answers in — OpenRouter and LiteLLM speak OpenAI.',
    },
    {
      key: 'baseUrl',
      label: 'Endpoint base URL',
      kind: 'text',
      env: 'KIMI_MODEL_BASE_URL',
      placeholder: 'https://api.moonshot.ai/v1',
      help: 'The address the endpoint answers on.',
    },
    {
      key: 'apiKey',
      label: 'Endpoint key',
      kind: 'secret',
      env: 'KIMI_MODEL_API_KEY',
      placeholder: 'sk-…',
      help: 'Stored on this computer, kept out of git, never shown back.',
    },
  ],

  // Everything that could send a Kimi run somewhere the pick didn't ask for.
  //
  // The rest of the `KIMI_MODEL_*` family goes because the family is one channel: setting
  // KIMI_MODEL_NAME makes Kimi build a provider out of ALL of them, so an exported one of
  // these would reshape the endpoint this board's own boxes describe. The four the settings
  // name are dropped already, by being that provider's `needs` — which is why the endpoint's
  // format is a box rather than a name on this list: the variable behind it moves a run
  // either way, and a pick is better than a leftover.
  //
  // KIMI_CODE_CUSTOM_HEADERS is here for the same reason Claude Code drops
  // ANTHROPIC_CUSTOM_HEADERS: an exact `Authorization` entry in it replaces the token Kimi
  // would have signed with, so it moves a run as surely as a base URL would. The last three
  // move where a signed-in run goes — the managed API it talks to and the host it logged in
  // against.
  //
  // What is NOT here is Kimi's OAuth credentials. They live in a file under
  // `~/.kimi-code/credentials/`, not in a variable, so an empty key box runs on that login
  // by design.
  providerEnv: [
    'KIMI_MODEL_MAX_CONTEXT_SIZE',
    'KIMI_MODEL_CAPABILITIES',
    'KIMI_MODEL_DISPLAY_NAME',
    'KIMI_MODEL_MAX_OUTPUT_SIZE',
    'KIMI_MODEL_REASONING_KEY',
    'KIMI_MODEL_THINKING_EFFORT',
    'KIMI_MODEL_ADAPTIVE_THINKING',
    'KIMI_CODE_CUSTOM_HEADERS',
    'KIMI_CODE_BASE_URL',
    'KIMI_CODE_OAUTH_HOST',
    'KIMI_OAUTH_HOST',
  ],

  env: () => ({ ...process.env }),

  // Neither is on the stream — Kimi's JSON rows are the conversation and nothing else — so
  // both are read out of the session it writes to disk (session.ts). A
  // session that can't be read shows a blank for both, which is what a board with a
  // KIMI_CODE_HOME the run didn't use will see. Print turns have no cost source.
  installs: () => [...(process.env.KIMI_INSTALL_DIR ? [join(process.env.KIMI_INSTALL_DIR, 'bin', 'kimi')] : []), home('.kimi-code', 'bin', 'kimi')],
  install: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
}
