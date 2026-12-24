import { SYNC_REPAIR_ENV } from '../../cli/src/lib/shared/sync-repair'
import { cacheKeys } from '../../cli/src/lib/agent/cache-context'
import { STUDIO_SNAPSHOT_ENV } from '../../cli/src/lib/agent/cloud-studios'
import type { ContextReceipt } from '../../cli/src/lib/agent/context'
// The akb the Runner carries (#2020), built beside it into `akb/` (scripts/build.mjs), or one
// Cloud named (#171, akb-version.ts): run by path with this Node. An `akb` shim leads the PATH of
// everything it starts, so a command a flow prints, or an agent types, reaches that copy and not
// another one on the computer. Each version has its own shim, so a switch leaves a started agent
// on the version it began with.

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { CONTEXT_HISTORY_FILE_ENV, DELIVERY_PHASE_ENV, DISCUSSION_ENV, ORCA_CONTEXT_FILE_ENV, REVIEW_FINGERPRINT_ENV, RUNNER_RECEIPT_ENV, SAVED_PREVIEW_FILE_ENV, SESSION_COST_ENV } from '../../cli/src/lib/agent/env'
import { PROXY_KEYS } from '../../cli/src/lib/agent/proxy'
import { EXECUTION_RUNTIMES_ENV } from '../../cli/src/lib/agent/runtimes'
import { LANGUAGE_ENV } from '../../cli/src/lib/agent/language'
import { shellWord } from '../../cli/src/lib/paths'
import { runnerHome } from './home'
import { HOST_PROXY_ENV, hostProxy, proxyEnv, withLoopback } from './proxy'
import { AKB_VERSION } from './protocol'

export interface Akb {
  command: string
  args: string[]
  version: string
  /** The folder its `akb` shim lives in. */
  shim: string
}

export const akbHome = () => path.join(runnerHome(), 'bin', 'akb')
export const BUNDLED_SHIM = `bundled-${AKB_VERSION}`

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Node arguments that run `entry` on the Runner's proxy route (akb-proxy.ts), the entry last. */
export function akbArgs(entry: string, dist = HERE): string[] {
  const preload = path.join(dist, 'akb-proxy.mjs')
  return fs.existsSync(preload) ? ['--import', pathToFileURL(preload).href, entry] : [entry]
}

/** The akb a Runner's `dist` carries: this one's unless named. */
export const bundledAkb = (dist = HERE): Akb => ({
  command: process.execPath,
  args: akbArgs(path.join(dist, 'akb', 'bin', 'ai4kanban.mjs'), dist),
  version: AKB_VERSION,
  shim: path.join(akbHome(), BUNDLED_SHIM),
})

function writeShim(file: string, text: string): void {
  try {
    if (fs.readFileSync(file, 'utf8') === text) {
      fs.accessSync(file, fs.constants.X_OK)
      return
    }
  } catch { /* Missing or not executable. */ }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const staged = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(staged, text, { mode: 0o755 })
    fs.renameSync(staged, file)
  } finally {
    fs.rmSync(staged, { force: true })
  }
}

/** Install the shim for native shells and, on Windows, shells such as Git Bash. */
export function writeAkbShim(akb: Akb, dir = akb.shim): string {
  const windows = process.platform === 'win32'
  const args = [akb.command, ...akb.args]
  const line = args.map(arg => shellWord(windows ? arg.replaceAll('\\', '/') : arg)).join(' ')
  const shell = path.resolve(dir, 'akb')
  writeShim(shell, `#!/bin/sh\nexec ${line} "$@"\n`)
  if (!windows) return shell
  const cmd = path.resolve(dir, 'akb.cmd')
  const cmdLine = args.map(arg => `"${arg.replaceAll('%', '%%')}"`).join(' ')
  writeShim(cmd, `@setlocal DisableDelayedExpansion\r\n@${cmdLine} %*\r\n`)
  return cmd
}

/** 清除上游运行标记，并向子 CLI 传递 Cloud 语言代码；空值禁止本机回退。 */
export function akbEnv(akb: Akb, board?: string, task?: string, language?: 'zh' | 'en' | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const dropped = [...cacheKeys, CONTEXT_HISTORY_FILE_ENV, DELIVERY_PHASE_ENV, DISCUSSION_ENV, ORCA_CONTEXT_FILE_ENV, 'AI4KANBAN_REVIEW_SYNC', 'AI4KANBAN_PREVIEW_BRIDGE', 'AI4KANBAN_REPLY_APPROVAL',
    'AI4KANBAN_BOARD', 'AI4KANBAN_TASK', 'AI4KANBAN_TASK_REVIEW', 'AI4KANBAN_REVIEW_STAGES', REVIEW_FINGERPRINT_ENV,
    'AI4KANBAN_EXECUTION', 'AI4KANBAN_SCHEDULED_AGENTS', STUDIO_SNAPSHOT_ENV, LANGUAGE_ENV, SAVED_PREVIEW_FILE_ENV, SESSION_COST_ENV, EXECUTION_RUNTIMES_ENV, RUNNER_RECEIPT_ENV, SYNC_REPAIR_ENV]
  for (const [k, v] of Object.entries({ ...proxyEnv(), ...base })) if (!k.startsWith('KANBAN_') && !dropped.includes(k)) env[k] = v
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  env[key] = [path.dirname(writeAkbShim(akb)), env[key]].filter(Boolean).join(path.delimiter)
  if (PROXY_KEYS.some(key => env[key])) {
    env.NODE_USE_ENV_PROXY ??= '1'
    env.NO_PROXY = withLoopback(env.NO_PROXY ?? env.no_proxy)
    if (env.no_proxy !== undefined) env.no_proxy = withLoopback(env.no_proxy)
  }
  env[HOST_PROXY_ENV] = JSON.stringify(hostProxy())
  env.AI4KANBAN_COMMAND = 'akb'
  if (board) env.AI4KANBAN_BOARD = board
  if (task) env.AI4KANBAN_TASK = task
  if (language !== undefined) env[LANGUAGE_ENV] = language ?? ''
  return env
}

export interface Ran {
  code: number | null
  /** The tail of stdout. */
  out: string
  /** The last line it printed that says something, for a refusal. */
  last: string
}

const KEEP = 256 * 1024

/** Run one akb command to its end. `env` goes on top of `akbEnv`'s; `show` receives its output
 *  as it arrives. */
interface RunAkbOptions {
  cwd: string
  board?: string
  task?: string
  language?: 'zh' | 'en' | null
  env?: NodeJS.ProcessEnv
  show?: (text: string) => void
  track?: (child: ChildProcess) => void
  fullReceipt?: boolean
}

export function runAkb(akb: Akb, args: string[], opts: RunAkbOptions): Promise<Ran> {
  return new Promise((resolve) => {
    let out = ''
    const chunks: string[] = []
    let last = ''
    const note = (text: string) => {
      const line = text.split('\n').map((l) => l.trim()).filter(Boolean).at(-1)
      if (line) last = line
    }
    let child: ChildProcess
    try {
      child = spawn(akb.command, [...akb.args, ...args], { cwd: opts.cwd, env: { ...akbEnv(akb, opts.board, opts.task, opts.language), ...opts.env, [RUNNER_RECEIPT_ENV]: '1' }, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return resolve({ code: null, out: '', last: e instanceof Error ? e.message : String(e) })
    }
    opts.track?.(child)
    child.stdout!.setEncoding('utf8')
    child.stderr!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      if (opts.fullReceipt) chunks.push(chunk)
      else out = (out + chunk).slice(-KEEP)
      note(chunk)
      opts.show?.(chunk)
    })
    child.stderr!.on('data', (chunk: string) => {
      note(chunk)
      opts.show?.(chunk)
    })
    child.on('error', (e) => resolve({ code: null, out, last: e.message }))
    child.on('close', (code) => resolve({ code, out: opts.fullReceipt ? chunks.join('') : out, last }))
  })
}

export async function readAkbContext(akb: Akb, args: string[], opts: RunAkbOptions): Promise<ContextReceipt> {
  const ran = await runAkb(akb, args, { ...opts, fullReceipt: true, env: { ...opts.env, DO_NOT_TRACK: '1' } })
  const answer = answerOf<ContextReceipt | { ok: false; error?: { message?: string } }>(ran)
  if (ran.code === 0 && answer?.ok && Array.isArray(answer.blocks)) return answer
  const detail = answer && !answer.ok ? answer.error?.message : ran.code !== 0 && !answer ? ran.last : ''
  throw new Error(detail || 'The selected AKB version did not return the expected context receipt.')
}

/** The structured receipt on the last line of stdout. */
export function answerOf<T>(ran: Ran): T | null {
  const line = ran.out.trim().split('\n').at(-1) ?? ''
  try {
    return JSON.parse(line) as T
  } catch {
    return null
  }
}
