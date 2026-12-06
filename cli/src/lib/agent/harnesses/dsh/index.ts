import { dshModels, lastDshModels } from './models'
import { protocolTransport } from '../transport'
import fs from 'node:fs'
import path from 'node:path'

import { DSH_ENDPOINT_KEY, dshEndpointBaseUrl, dshEndpointKey } from '../../../shared/dsh-endpoint'
import { DSH_LOCAL_PROVIDER_LABEL } from '../../../shared/dsh-credentials'
import { machineHome } from '../../../machine/home'
import { dshAcpClient } from './acp'
import { dshRateSettings, dshRuntimeRates } from './cost'
import { prepareDshLaunch } from './credentials'
import { namesFlag, type Harness } from '../types'

export { dshFound } from './runtime'

const ENDPOINT_KEY_ENV = 'DSH_ENDPOINT_API_KEY'
const DEFAULT_MODEL = 'deepseek-v4-flash'
const ENDPOINT_PATCH = `- id: tool-web
  disabled: true
`

function endpointHome(): string {
  // Local settings can override the inherited URL, and DSH's web search uses the chat key.
  const home = path.resolve(machineHome(), 'dsh-endpoint')
  const patch = path.join(home, 'cordis.patch.yml')
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const temporary = `${patch}.${process.pid}.tmp`
  try {
    fs.writeFileSync(temporary, ENDPOINT_PATCH, { mode: 0o600 })
    fs.renameSync(temporary, patch)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
  return home
}

export const DSH: Harness = {
  name: 'dsh',
  protocolFork: true,
  label: 'DSH',
  icon: '/agents/dsh.svg',
  command: 'dsh-acp --permission-mode workspace-write',
  capabilities: {
    resumes: true, forks: 'acp_advertised', earlyResume: 'persists_at_open', loginProbe: false,
    stopsOnRateLimit: true, models: 'acp_probe', images: { mode: 'protocol', fallbackToPath: true },
    reports: ['cost', 'tokens', 'model', 'context'], contextRequires: 'ACP usage_update',
    costAccounting: 'per_turn', replyImages: false,
    costSources: [
      { source: 'runtime_rate', accounting: 'per_turn' },
      { source: 'upstream', accounting: 'session_cumulative' },
      { source: 'built_in_rate', accounting: 'per_turn' },
    ],
  },
  buildSessionArgs({ argv }) {
    return namesFlag(argv, ['--permission-mode']) ? [] : ['--permission-mode', 'workspace-write']
  },
  createTransport({ argv, values, forkSource, localize }) {
    const { provider, model, reasoning, baseUrl } = values
    const endpoint = provider === 'endpoint' ? dshEndpointBaseUrl(baseUrl ?? '') : null
    const dshPricing = {
      custom: dshRuntimeRates(values),
      // Bundles and local DSH settings can override the provider's actual URL.
      official: (endpoint === 'https://api.deepseek.com' || endpoint === 'https://api.deepseek.com/v1')
        && !namesFlag(argv, ['--bundle']) && !argv.includes('--'),
    }
    const localized = localize(argv)
    const transport = (source?: string) => protocolTransport(localized, dshAcpClient({
      model: provider === 'endpoint' ? undefined : model, forkSource: source,
      endpointModel: provider === 'endpoint', reasoning, pricing: dshPricing,
    }))
    return { ...transport(forkSource), ...(forkSource ? { fallback: () => transport() } : {}) }
  },

  discoverModels({ allowProbe, signal, binary }) {
    return allowProbe ? dshModels(DSH, signal, binary)
      : lastDshModels() ?? { models: [DEFAULT_MODEL, 'deepseek-v4-pro'].map(id => ({ id, name: id })) }
  },

  settings: [
    {
      key: 'provider',
      label: 'Provider',
      kind: 'provider',
      defaultProvider: 'local',
      providers: [
        { id: 'local', label: DSH_LOCAL_PROVIDER_LABEL, blurb: 'Use the settings and API key saved in DSH on the Runner computer.', needs: [] },
        {
          id: 'endpoint',
          label: 'OpenAI Chat Completions endpoint',
          blurb: 'Use a compatible endpoint with its own API key.',
          needs: ['baseUrl', DSH_ENDPOINT_KEY],
          requires: ['baseUrl', DSH_ENDPOINT_KEY],
        },
      ],
    },
    {
      key: 'model',
      agentOwned: true,
      label: 'Model',
      kind: 'text',
      placeholder: DEFAULT_MODEL,
      help: "Chosen as the run's session opens. Empty runs the agent's default. A wrong id fails the run; the log says why.",
    },
    {
      key: 'reasoning',
      agentOwned: true,
      label: 'Reasoning effort',
      kind: 'select',
    },
    {
      key: 'baseUrl',
      label: 'Endpoint base URL',
      kind: 'text',
      placeholder: 'https://api.example.com/v1',
    },
    {
      key: DSH_ENDPOINT_KEY,
      label: 'Endpoint key',
      kind: 'secret',
      env: ENDPOINT_KEY_ENV,
      placeholder: 'sk-…',
    },
    ...dshRateSettings,
  ],

  env: () => ({ ...process.env }),

  configureLaunch(_argv, env, values) {
    if (values.provider !== 'endpoint') return prepareDshLaunch()
    const baseUrl = dshEndpointBaseUrl(values.baseUrl ?? '')
    if (!baseUrl) throw new Error('Enter a valid DSH endpoint base URL.')
    const key = dshEndpointKey(baseUrl, env[ENDPOINT_KEY_ENV])
    if (!key) throw new Error('Enter the API key for this DSH endpoint.')

    delete env[ENDPOINT_KEY_ENV]
    env.DSH_HOME = endpointHome()
    env.DEEPSEEK_BASE_URL = baseUrl
    env.DEEPSEEK_API_KEY = key
    const model = env.DSH_MODEL = values.model || DEFAULT_MODEL
    return prepareDshLaunch({ baseUrl, model })
  },

  // Append the reply-language prompt when DSH_SYSTEM_PROMPT is set; leave `--persona` untouched.
  systemPrompt(text, argv, env) {
    if (namesFlag(argv, ['--persona'])) return {}
    return { env: { DSH_SYSTEM_PROMPT: env.DSH_SYSTEM_PROMPT ? `${env.DSH_SYSTEM_PROMPT}\n\n${text}` : text } }
  },

  install: 'npm install -g @openma/deepseek-harness-acp',
}
