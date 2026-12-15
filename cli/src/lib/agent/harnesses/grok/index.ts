import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import { grokAcpClient } from './acp'
import { discoverGrokModels } from './models'
import { home, modelChoices, modelsIn, obj, reasoningSetting } from '../models'
import { installedCommand } from '../shared/planning'
import { protocolTransport } from '../transport'
import { namesFlag, type Harness } from '../types'

// Default to Grok's workspace sandbox and preserve an explicit profile.
function grokEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GROK_SANDBOX: process.env.GROK_SANDBOX || 'workspace',
    GROK_DISABLE_AUTOUPDATER: process.env.GROK_DISABLE_AUTOUPDATER ?? '1',
  }
}

export const GROK: Harness = {
  name: 'grok',
  protocolFork: true,
  label: 'Grok Build',
  icon: '/agents/grok.svg',
  command: 'grok agent --always-approve --no-leader stdio',
  formerCommands: ['grok agent --always-approve stdio'],
  idleTimeoutMs: 11 * 60_000,
  capabilities: {
    resumes: true, forks: true, earlyResume: 'persists_at_open', loginProbe: true,
    stopsOnRateLimit: false, models: 'acp_probe', images: { mode: 'protocol' },
    reports: ['cost', 'tokens', 'model', 'context'], contextRequires: '_x.ai/session/info',
    costAccounting: 'per_turn', replyImages: false,
    costSources: [
      { source: 'upstream', accounting: 'session_cumulative' },
      { source: 'upstream', accounting: 'per_turn' },
    ],
  },
  buildSessionArgs() {
    return []
  },
  createTransport({ argv, values, forkSource, localize }) {
    const [binary, agent, approve, stdio, ...extra] = argv
    const oldDefault = agent === 'agent' && approve === '--always-approve' && stdio === 'stdio'
      && !namesFlag(extra, ['--leader', '--no-leader'])
    const command = localize(oldDefault ? [binary!, agent, approve, '--no-leader', stdio, ...extra] : argv)
    const transport = (source?: string) =>
      protocolTransport(command, grokAcpClient(values.model, source, values.reasoning))
    return { ...transport(forkSource), ...(forkSource ? { fallback: () => transport() } : {}) }
  },

  // `--rules` appends to Grok's system prompt. A top-level option, so it goes before `agent`.
  systemPrompt(text, argv) {
    return namesFlag(argv, ['--rules']) ? {} : { args: ['--rules', text] }
  },

  // What Grok takes: a model, and the xAI key. Both boxes can stay empty — someone already
  // set up with grok has a login in `~/.grok` and a default model in its own
  // `~/.grok/config.toml`, and a board run uses exactly what `grok` would.
  settings: [
    // A box with `models()` below under it, free text for the same reason the others' are:
    // a list that hasn't heard of a model must not be able to block it. It carries no flag —
    // grok's own `-m` sits BEFORE the subcommand and `extraArgs` is appended after it — so
    // this reaches the run through ACP session configuration.
    {
      key: 'model',
      agentOwned: true,
      label: 'Model',
      kind: 'text',
      placeholder: 'grok-4.6',
      help: "Chosen as the run's session opens. Empty runs the model Grok is set to. A wrong id fails the run; the log says why.",
    },
    reasoningSetting,
    // Grok's own order, not the board's: a session token from `grok login` outranks this
    // key, so on a machine that has logged in the box changes nothing until that login is
    // dropped. It is the way in for a machine with no browser.
    {
      key: 'apiKey',
      label: 'xAI API key',
      kind: 'secret',
      env: 'XAI_API_KEY',
      placeholder: 'xai-…',
      help: 'Used when `grok login` has not been run — a saved login outranks it. Stored on this computer, kept out of git, never shown back.',
    },
  ],

  // The models xAI's own proxy told grok about, cached in `~/.grok/models_cache.json` and
  // keyed by id. The list is the login's: a machine signed in with a session sees the
  // subscription's models, one on a key sees the key's, and the board reads whichever is
  // there rather than deciding.
  async discoverModels({ allowProbe, signal, binary }) {
    if (allowProbe) {
      const argv = installedCommand(GROK).argv
      if (binary) argv[0] = binary
      const env = grokEnv()
      for (const name of GROK.providerEnv ?? []) delete env[name]
      const models = await discoverGrokModels(argv, signal, env).catch(() => [])
      if (models.length) return { models }
    }
    const cache = join(process.env.GROK_HOME || home('.grok'), 'models_cache.json')
    return { models: modelChoices(modelsIn(cache, (data) => Object.keys(obj(obj(data).models)))) }
  },

  // Everything that could send a Grok run to a provider the user didn't pick: where the
  // requests go, the second name the key answers to, and the three that decide who issues
  // the session token a request is signed with.
  //
  // A `~/.grok/auth.json` written by `grok login` is not reachable from here — it is a
  // file, not a variable — so an empty key box runs on that login by design.
  providerEnv: [
    'GROK_CLI_CHAT_PROXY_BASE_URL',
    'GROK_CODE_XAI_API_KEY',
    'GROK_AUTH_PROVIDER_COMMAND',
    'GROK_OIDC_ISSUER',
    'GROK_OIDC_CLIENT_ID',
  ],

  env: grokEnv,
  probeEnv: grokEnv,

  login: {
    args: ['models'],
    status(stdout, stderr) {
      const lines = stripVTControlCharacters(`${stdout}\n${stderr}`).split(/\r?\n/).map(line => line.trim())
      if (lines.includes('You are not authenticated.')) return false
      if (lines.some(line => line === 'You are using XAI_API_KEY.' || line === 'You are authenticated via deployment key.'
        || /^(?:You are logged in with .+|Model '.+' is using its own API key)\.$/.test(line))) return true
    },
    login: 'grok login',
  },
  installs: () => [
    ...(process.env.GROK_BIN_DIR ? [join(process.env.GROK_BIN_DIR, 'grok')] : []),
    ...(process.env.GROK_HOME ? [join(process.env.GROK_HOME, 'bin', 'grok')] : []),
    home('.grok', 'bin', 'grok'),
  ],
  install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
}
