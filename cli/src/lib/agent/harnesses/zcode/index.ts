import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { splitCommand } from '../../argv'
import { spawnPrepared } from '../../spawnable'
import { killTreeOnWindows } from '../../stop'
import { createZcodeClient, readZcodeModels } from './app-server'
import { installedCommand, planHarness } from '../shared/planning'
import { protocolTransport } from '../transport'
import { home, modelChoices, modelsIn, obj, type ModelCatalog } from '../models'
import type { Harness } from '../types'

export const ZCODE: Harness = {
  name: 'zcode',
  protocolFork: true,
  label: 'ZCode',
  icon: '/agents/zcode.svg',
  command: 'zcode app-server',
  capabilities: {
    resumes: true, forks: true, earlyResume: 'none', loginProbe: false,
    stopsOnRateLimit: false, models: 'app_server_probe', images: { mode: 'protocol', fallbackToPath: true },
    reports: ['tokens', 'model', 'context'], contextRequires: 'session/read',
    costAccounting: 'per_turn', replyImages: false,
  },
  buildSessionArgs() {
    return []
  },
  createTransport({ argv, values, forkSource, localize }) {
    const command = localize(argv)
    const transport = (source?: string) => protocolTransport(command, createZcodeClient({
      model: values.model, reasoning: values.reasoning, forkSource: source,
    }))
    return { ...transport(forkSource), ...(forkSource ? { fallback: () => transport() } : {}) }
  },

  settings: [
    {
      key: 'model',
      agentOwned: true,
      label: 'Model',
      kind: 'text',
      placeholder: 'glm-5.3',
      help: "Chosen as the run's session opens. Empty runs the model ZCode is set to. A wrong id fails the run; the log says why.",
    },
    {
      key: 'reasoning',
      agentOwned: true,
      label: 'Reasoning effort',
      kind: 'select',
      choices: [{ value: '', label: "Agent's default" }],
    },
    {
      key: 'apiKey',
      label: 'Z.AI Coding Plan key',
      kind: 'secret',
      env: 'ZAI_API_KEY',
      envAs: 'ANTHROPIC_API_KEY',
      placeholder: 'sk-…',
      help: 'From Z.ai, or BigModel for the same plan. A `zcode login` is not enough — a run signs in with this key. Stored on this computer, kept out of git, never shown back.',
    },
  ],

  discoverModels({ allowProbe, signal, binary }) {
    if (allowProbe) return probeModels(signal, binary)
    return { models: modelChoices(modelsIn(home('.zcode', 'v2', 'config.json'), (data) =>
      Object.values(obj(obj(data).provider)).flatMap((provider) =>
        Object.keys(obj(obj(provider).models)),
      ),
    )) }
  },

  // Keep Claude Code's credentials and endpoint away from ZCode's Z.AI provider.
  providerEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ZCODE_MODEL', 'ZCODE_BASE_URL'],

  env: () => ({ ...process.env, ZCODE_DISABLE_UPDATE_CHECK: '1', NO_UPDATE_NOTIFIER: '1' }),
  install: 'npm install -g zcode-app-cli',

}

async function probeModels(signal: AbortSignal, binary?: string): Promise<ModelCatalog> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'wildcrane-zcode-models-'))
  try {
    const command = binary ? [binary, ...splitCommand(ZCODE.command).slice(1)] : installedCommand(ZCODE).argv
    const launch = planHarness(ZCODE, {
      command, cwd, language: null, session: { kind: 'start', id: '' },
      settings: { values: {}, secretsSet: [] }, secrets: {},
    })
    signal.throwIfAborted()
    const detached = process.platform !== 'win32'
    const child = spawnPrepared(launch.command, launch.args, {
      cwd, env: launch.env, detached, stdio: ['pipe', 'pipe', 'ignore'],
    }, launch.prepare)
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    child.on('error', () => {})
    const kill = () => {
      if (detached && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch {}
      } else if (!killTreeOnWindows(child.pid)) child.kill('SIGKILL')
    }
    signal.addEventListener('abort', kill, { once: true })
    try {
      return { models: await readZcodeModels(child.stdout!, child.stdin!, cwd) }
    } finally {
      signal.removeEventListener('abort', kill)
      child.stdin!.end()
      const stop = setTimeout(kill, 1000)
      await closed
      clearTimeout(stop)
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true })
  }
}
