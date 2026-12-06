import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { parseDocument, stringify } from 'yaml'

import { DSH_CREDENTIAL_ERRORS } from '../../../shared/dsh-credentials'
import { ExecutionError } from '../shared/failures'
import { makeFailure } from '../../retry'
import type { LaunchPreparation } from '../../spawnable'
import { flagValue } from '../types'
import { dshBridgeRuntime, dshPathEntries, dshScriptDir } from './runtime'

function credentialFormat(explicit: string | undefined, env: NodeJS.ProcessEnv, cwd: string): 'flat' | 'versioned' | undefined {
  if (explicit === 'bundled') return 'versioned'
  const dirs = explicit
    ? (() => {
        const location = path.resolve(cwd, explicit)
        return [dshScriptDir(location), location, path.join(location, 'node_modules'), path.join(location, 'lib', 'node_modules')]
      })()
    : [cwd, ...dshPathEntries('dsh', env, cwd).map(dshScriptDir)]
  for (const dir of dirs) {
    if (!dir) continue
    const require = createRequire(path.join(dir, 'noop.js'))
    try { require.resolve('@deepseek-ai/dsh-agent/package.json') } catch { continue }
    try {
      const file = require.resolve('@deepseek-ai/dsh-credentials-local/package.json')
      const { version } = JSON.parse(fs.readFileSync(file, 'utf8'))
      const match = /^(\d+)\.(\d+)\./.exec(version)
      if (match) return match[1] === '0' && Number(match[2]) < 2 ? 'flat' : 'versioned'
    } catch {}
    return undefined
  }
}

function readPrivate(file: string): string | undefined {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error(DSH_CREDENTIAL_ERRORS.format)
    if (process.platform !== 'win32' && (stat.uid !== process.geteuid?.() || stat.mode & 0o077 || !(stat.mode & 0o400))) {
      throw new Error(DSH_CREDENTIAL_ERRORS.permissions)
    }
    return fs.readFileSync(fd, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return undefined
    if (code === 'EACCES' || code === 'EPERM') throw new Error(DSH_CREDENTIAL_ERRORS.permissions)
    if (error instanceof Error && error.message === DSH_CREDENTIAL_ERRORS.permissions) throw error
    throw new Error(DSH_CREDENTIAL_ERRORS.format)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function entriesOf(value: unknown): Map<unknown, unknown> {
  if (value == null) return new Map()
  if (value instanceof Map) return value
  throw new Error(DSH_CREDENTIAL_ERRORS.format)
}

function savedCredentials(text: string) {
  try {
    const doc = parseDocument(text, { prettyErrors: false })
    if (doc.errors.length || doc.warnings.length) throw new Error()
    const root = entriesOf(doc.toJS({ mapAsMap: true }))
    const versioned = root.has('version')
    if (versioned && root.get('version') !== 1) throw new Error()
    const refs = new Map<string, string>()
    for (const [key, value] of versioned ? entriesOf(root.get('refs')) : root) {
      if (typeof key !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(key) || typeof value !== 'string' || !value) throw new Error()
      refs.set(key, value)
    }
    const records = versioned && entriesOf(root.get('records')).size > 0
    return { versioned, refs, records }
  } catch {
    throw new Error(DSH_CREDENTIAL_ERRORS.format)
  }
}

function compatibleCredentials(host: string | undefined, env: NodeJS.ProcessEnv, cwd: string) {
  const userHome = process.platform === 'win32' ? env.USERPROFILE || os.homedir() : env.HOME || os.homedir()
  const override = env.DSH_HOME
  const home = !override?.trim() ? path.join(userHome, '.dsh')
    : override === '~' || /^~[/\\]/.test(override) ? path.join(userHome, override.slice(2))
    : path.resolve(cwd, override)
  const text = readPrivate(path.join(home, '.credentials.yaml'))
  if (text === undefined) return
  const { versioned, refs, records } = savedCredentials(text)
  if (!versioned && !refs.size) return
  const format = credentialFormat(host, env, cwd)
  if (!format || (format === 'flat' && records && !refs.size)) throw new Error(DSH_CREDENTIAL_ERRORS.format)
  if ((format === 'versioned') === versioned) return
  return stringify(format === 'flat' ? refs : { version: 1, refs })
}

const credentialFailure = (error: unknown) => new ExecutionError(makeFailure('runtime',
  error instanceof Error ? error.message : DSH_CREDENTIAL_ERRORS.format, { code: 'provider_refused' }))

// The agent preset can shadow DSH's global persona. A separate section keeps both.
const PROMPT_PLUGIN = `export const inject = ['systemPrompt']
export function apply(ctx, { text }) {
  ctx.systemPrompt.section({ name: 'wildcrane:instructions', order: 90, text })
}
`

export const prepareDshLaunch = (endpoint?: { baseUrl: string; model: string }): LaunchPreparation => (args, env, cwd, command) => {
  const argv = [command, ...args]
  const runtime = dshBridgeRuntime(command, env, cwd)
  const explicit = flagValue(argv, ['--dsh-path']) || (runtime.standalone ? env.DSH_ACP_HOST : undefined) || env.DSH_PATH
  if (!explicit && runtime.home) args.push('--dsh-path', runtime.home)
  env.DSH_PERMISSION_MODE = flagValue(argv, ['--permission-mode']) ?? 'workspace-write'

  let credentials: string | undefined
  if (!endpoint) {
    try {
      credentials = compatibleCredentials(explicit || runtime.home || (runtime.standalone ? 'bundled' : undefined), env, cwd)
    } catch (error) {
      throw credentialFailure(error)
    }
  }
  const patches: object[] = [{ id: 'llm-retry', disabled: true }]
  if (endpoint) {
    const { baseUrl, model } = endpoint
    const provider = runtime.standalone ? 'wildcrane-dsh-endpoint' : 'deepseek-official'
    args.push(`--provider=${provider}`, `--model=${model}`)
    patches.push({ id: 'agent-default-model', config: { provider, model } })
    if (runtime.standalone) {
      // The bundled DeepSeek adapter uses Messages. Existing endpoints use Chat Completions.
      const apiKeyEnv = 'WILDCRANE_DSH_ENDPOINT_API_KEY'
      env[apiKeyEnv] = env.DEEPSEEK_API_KEY
      delete env.DEEPSEEK_API_KEY
      patches.push({ id: 'llm-pi-ai', config: { providers: {
        [provider]: {
          api: 'openai-completions', apiKeyEnv, baseURL: baseUrl,
          compat: { supportsDeveloperRole: false, thinkingFormat: 'deepseek' },
          models: [{ id: model, ...(/^deepseek-(?:v4-|flash)/.test(model)
            ? { reasoningEfforts: { off: null, high: 'high', max: 'max' } } : {}) }],
        },
      } } })
    }
  }
  const persona = flagValue(argv, ['--persona']) ?? env.DSH_SYSTEM_PROMPT

  const dir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'wildcrane-dsh-'))
  const clean = () => fs.rmSync(dir, { recursive: true, force: true })
  try {
    const write = (name: string, value: string) => fs.writeFileSync(path.join(dir, name), value, { mode: 0o600, flag: 'wx' })
    if (credentials !== undefined) {
      write('credentials.yaml', credentials)
      patches.push({ id: 'credentials', config: { path: path.join(dir, 'credentials.yaml') } })
    }
    const name = 'wildcrane-dsh-launch'
    if (persona) {
      write('prompt.mjs', PROMPT_PLUGIN)
      patches.push({ insert: [{ id: 'wildcrane-system-prompt', name, config: { text: persona } }] })
    }
    write('package.json', JSON.stringify({ name, ...(persona ? { main: 'prompt.mjs' } : {}), dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
    write('cordis.patch.yml', stringify(patches))
    args.push('--bundle', dir)
    return clean
  } catch (error) {
    clean()
    if (credentials !== undefined) throw credentialFailure(new Error(DSH_CREDENTIAL_ERRORS.permissions))
    throw error
  }
}
