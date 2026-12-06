import { splitCommand } from '../../argv'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { installedCommand, planHarness } from '../shared/planning'
import type { Harness } from '../types'
import { spawnPrepared } from '../../spawnable'
import { acpSelect, closeAcpSession, type AcpSession } from '../shared/acp'
import { obj, str } from '../shared/json'
import { connect, RpcError } from '../shared/rpc'
import { runnerHome } from '../../../machine/runner'
import type { ModelChoice, ModelCatalog } from '../models'

const catalogFile = () => path.join(runnerHome(), 'dsh-models.json')

export function lastDshModels(): ModelCatalog | undefined {
  try {
    const catalog = JSON.parse(readFileSync(catalogFile(), 'utf8')) as ModelCatalog
    if (Array.isArray(catalog.models) && catalog.models.every((model) => typeof model?.id === 'string' && typeof model.name === 'string')) return catalog
  } catch {}
  return undefined
}

async function saveCatalog(catalog: ModelCatalog): Promise<void> {
  const file = catalogFile()
  const text = JSON.stringify(catalog)
  if (text === await fs.readFile(file, 'utf8').catch(() => undefined)) return
  const temp = `${file}.${process.pid}.tmp`
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  try {
    await fs.writeFile(temp, text, { mode: 0o600 })
    await fs.rename(temp, file)
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {})
  }
}

export async function dshModels(harness: Harness, signal: AbortSignal, binary?: string): Promise<ModelCatalog> {
  const catalog = await probeDshModels(harness, signal, binary)
  if (catalog.models.length && !signal.aborted) await saveCatalog(catalog).catch(() => {})
  return catalog
}

async function probeDshModels(harness: Harness, signal: AbortSignal, binary?: string): Promise<ModelCatalog> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'wildcrane-dsh-models-'))
  try {
    // DSH 0.4.14 persists sessions even without a prompt. Its bundle can redirect
    // the session store while keeping the user's credentials and configuration.
    await fs.writeFile(path.join(cwd, 'package.json'), '{"dsh":{"bundle":{"patch":"probe.yml"}}}')
    await fs.writeFile(path.join(cwd, 'probe.yml'), `- id: session-persistence-jsonl\n  config:\n    root: ${JSON.stringify(path.join(cwd, 'sessions'))}\n`)
    const command = binary ? [binary, ...splitCommand(harness.command).slice(1)] : installedCommand(harness).argv
    const launch = planHarness(harness, {
      command, cwd, language: null, session: { kind: 'start', id: '' },
      settings: { values: {}, secretsSet: [] }, secrets: {},
    })
    signal.throwIfAborted()
    const child = spawnPrepared(launch.command, [...launch.args, '--bundle', cwd], {
      cwd, env: { ...launch.env, DSH_TELEMETRY_DISABLED: '1' }, stdio: ['pipe', 'pipe', 'ignore'],
    }, launch.prepare)
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    child.on('error', () => {})
    const kill = () => child.kill('SIGKILL')
    const rpc = connect(child.stdout!, child.stdin!, (msg) => {
      if (msg.id !== undefined) rpc.refuse(msg.id, 'Unavailable during model discovery.')
    }, { jsonrpc: true })
    signal.addEventListener('abort', kill, { once: true })
    try {
      const initialized = await rpc.call('initialize', {
        protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      })
      return await catalogOf({ rpc, cwd, capabilities: obj(initialized.agentCapabilities), until: Infinity })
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

async function catalogOf(session: AcpSession): Promise<ModelCatalog> {
  const { rpc, cwd } = session
  const opened = await rpc.call('session/new', { cwd, mcpServers: [] })
  const sessionId = str(opened.sessionId)
  if (!sessionId) return { models: [] }
  try {
    const model = acpSelect(opened, 'model')
    const defaultReasoning = acpSelect(opened, 'effort').choices
    const models: ModelChoice[] = []
    for (const { value, label } of model.choices) {
      let reasoning = defaultReasoning
      if (value !== model.current) {
        try {
          const picked = await rpc.call('session/set_config_option', { sessionId, configId: 'model', value })
          reasoning = acpSelect(picked, 'effort').choices
        } catch (error) {
          if (!(error instanceof RpcError) || error.code !== -32602) throw error
          reasoning = []
        }
      }
      models.push({ id: value, name: label, reasoning })
    }
    return { models, defaultReasoning }
  } finally {
    await closeAcpSession(session, sessionId)
  }
}
