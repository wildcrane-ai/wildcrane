import { installedCommand } from './shared/planning'
import { protocolTransport } from './transport'
import { join } from 'node:path'
import { advertisedFork, createAcpClient, missingSessionService } from './shared/acp'
import { applyAcpReasoning, reasoningFallback } from './shared/acp-reasoning'
import { home, modelChoices, modelsIn, obj, output, reasoningChoices, reasoningSetting, str, versionAtLeast } from './models'
import { openCodeUpdates } from './opencode-acp'
import { discoverOpenCodeV2 } from './opencode-models'
import { machineFile, type Harness } from './types'

// OpenCode, reached through ACP: `opencode acp` holds the conversation over stdin and stdout,
// driven by the same wire/acp.ts client dsh and grok run on. The session is opened with the
// project as its `cwd`, which is where OpenCode works and where it stores the session.
//
// Nothing about permissions: OpenCode writes inside the project and runs its commands without
// asking, and refuses what lies outside it.
// OpenCode can wrap a missing fork source in a generic session service error.
const openFork = advertisedFork('OpenCode', { isMissingSource: missingSessionService })

async function openCodeModels(binary: string, signal: AbortSignal) {
  const version = await output(binary, ['--version'], signal)
  if (versionAtLeast(version, [2, 0, 0])) return discoverOpenCodeV2(binary, signal)
  if (signal.aborted) return { models: [] }
  const verbose = await output(binary, ['models', '--verbose'], signal)
  const supportsEffort = versionAtLeast(version, [1, 18, 30])
  const chunks = verbose.split(/^([^\s/]+\/\S+)\s*$/m)
  const models = []
  for (let i = 1; i < chunks.length; i += 2) {
    const id = chunks[i]!
    let model = {}
    try { model = obj(JSON.parse(chunks[i + 1] ?? '')) } catch {}
    const { name, variants } = obj(model)
    const reasoning = supportsEffort ? reasoningChoices(Object.keys(obj(variants))) : []
    models.push({ id, name: str(name) || id, ...(reasoning.length ? { reasoning } : {}) })
  }
  if (models.length) return { models }
  const plain = await output(binary, ['models'], signal)
  return { models: modelChoices(plain.split(/\r?\n/).map(line => line.trim()).filter(line => /^\S+\/\S+$/.test(line))) }
}

export const OPENCODE: Harness = {
  name: 'opencode',
  protocolFork: true,
  label: 'OpenCode',
  icon: '/agents/opencode.svg',
  command: 'opencode acp',
  idleTimeoutMs: 16 * 60_000,
  capabilities: {
    resumes: true, forks: 'acp_advertised', earlyResume: 'persists_at_open', loginProbe: false,
    stopsOnRateLimit: false, models: 'command', images: { mode: 'protocol' },
    reports: ['cost', 'tokens', 'model', 'context'], contextRequires: 'usage_update',
    costAccounting: 'per_turn', replyImages: false,
    costSources: [{ source: 'upstream', accounting: 'session_cumulative' }],
  },
  buildSessionArgs() {
    return []
  },
  createTransport({ argv, values, forkSource, localize }) {
    const command = localize(argv)
    const transport = (source?: string) =>
      protocolTransport(command, createAcpClient({
        costKey: 'opencode', model: values.model, requireNativeImages: true,
        preferModelConfig: true, cancelOnAbort: true,
        clientMeta: { 'opencode/child-session-updates': true },
        fork: source ? { source, open: openFork } : undefined,
        extend: io => ({
          ...openCodeUpdates(io),
          async configure(session, id, config, _initialized, log) {
            const effort = values.reasoning
            if (!effort) return
            if (!await applyAcpReasoning(session, id, config, 'effort', effort)) {
              log(`[board] ${reasoningFallback('OpenCode', effort)}\n`)
            }
          },
        }),
      }))
    return { ...transport(forkSource), ...(forkSource ? { fallback: () => transport() } : {}) }
  },

  settings: [
    {
      key: 'model',
      agentOwned: true,
      label: 'Model',
      kind: 'text',
      placeholder: 'anthropic/claude-opus-5',
      help: "Written as provider/model, and chosen as the run's session opens. Empty runs the agent's default. A wrong id fails the run; the log says why.",
    },
    reasoningSetting,
  ],

  // OpenCode caches the whole models.dev catalogue — two hundred-odd providers, thousands of
  // models, nearly all of them unreachable from this machine. What is offered is cut down to
  // the providers `opencode auth login` has saved a login for, which is the same cut
  // OpenCode's own picker makes, and each id is qualified the way the session takes it.
  discoverModels({ allowProbe, signal, binary }) {
    if (allowProbe) return openCodeModels(binary ?? installedCommand(OPENCODE).argv[0], signal)
    const cache = process.env.XDG_CACHE_HOME || home('.cache')
    const data = process.env.XDG_DATA_HOME || home('.local', 'share')
    const mine = modelsIn(join(data, 'opencode', 'auth.json'), (auth) => Object.keys(obj(auth)))
    if (!mine.length) return { models: [] }
    return { models: modelChoices(modelsIn(
      join(cache, 'opencode', 'models.json'),
      (catalogue) =>
        mine.flatMap((provider) =>
          Object.keys(obj(obj(obj(catalogue)[provider]).models)).map((model) => `${provider}/${model}`),
        ),
      mine.join(' '),
    )) }
  },

  env: () => ({ ...process.env }),

  // `instructions` files join the system prompt, and OpenCode adds this config's list to the
  // user's own rather than replacing it.
  systemPrompt(text, _argv, env) {
    const file = machineFile('opencode-language.md', `${text}\n`)
    let own: Record<string, unknown> = {}
    try {
      own = obj(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}'))
    } catch {
      // Not JSON: OpenCode would refuse it anyway.
    }
    const { instructions, ...rest } = own
    const config = JSON.stringify(rest).slice(1, -1)
    const previous = Array.isArray(instructions) ? JSON.stringify(instructions).slice(1, -1) : ''
    // OpenCode substitutes config variables before parsing JSON. Escape the path we inject.
    const literal = JSON.stringify(file).replace(/\{(?=(?:env|file):)/g, '\\u007b')
    const added = `"instructions":[${[previous, literal].filter(Boolean).join(',')}]`
    return { env: { OPENCODE_CONFIG_CONTENT: `{${[config, added].filter(Boolean).join(',')}}` } }
  },

  // All four come out of the conversation (shared/acp.ts). A blank cost is a real answer:
  // OpenCode prices off the models.dev catalogue, which rates free and plan models at zero.

  // OpenCode retries a 429 itself and no switch turns that off, so the card is held meanwhile.

  // Killed right after `session/new`, a fresh `opencode acp` reopens the id.

  // No login probe: OpenCode's free models need no sign-in, so a machine with no saved
  // credential is not logged out.

  installs: () => [...(process.env.OPENCODE_INSTALL_DIR ? [join(process.env.OPENCODE_INSTALL_DIR, 'opencode')] : []), home('.opencode', 'bin', 'opencode')],
  install: 'curl -fsSL https://opencode.ai/install | bash',
}
