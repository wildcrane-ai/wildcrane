import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import { mockupCache } from './studio-mockups'

declare const __MOCKUP_PAYLOAD__: string | undefined

export type MockupRuntimeModule = typeof import('./check-mockup')

export interface MockupRuntimeContext {
  work: string
  signal: AbortSignal
  isInterrupted: () => boolean
}

const HOST = [process.platform, process.arch, process.versions.modules]
const ENV_KEYS = ['PLAYWRIGHT_BROWSERS_PATH', 'TMPDIR', 'TMP', 'TEMP'] as const

const errCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code

export function mockupPayload(): string {
  if (typeof __MOCKUP_PAYLOAD__ !== 'string' || !__MOCKUP_PAYLOAD__) {
    throw new Error('Mockup runtime payload is missing; build the CLI first.')
  }
  return __MOCKUP_PAYLOAD__
}

export function mockupDigest(...parts: string[]): string {
  return createHash('sha256').update([...parts, ...HOST].join('\0')).digest('hex')
}

function inventory(dir: string, prefix = ''): [string, number, number, number][] {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const name = path.join(prefix, entry.name)
    if (entry.isDirectory()) return inventory(dir, name)
    const stat = fs.statSync(path.join(dir, name))
    return [[name, stat.size, stat.mtimeMs, stat.mode]]
  })
}

function cached(bucket: string): string | undefined {
  try {
    const name = fs.readFileSync(path.join(bucket, 'current'), 'utf8')
    if (!/^env-[\w-]+$/.test(name)) return
    const dir = path.join(bucket, name)
    const files = JSON.parse(fs.readFileSync(path.join(dir, 'ready.json'), 'utf8')) as [string, number, number, number][]
    if (!files.length || !files.every(([file, size, mtime, mode]) => {
      const stat = fs.statSync(path.join(dir, file))
      return stat.isFile() && stat.size === size && stat.mtimeMs === mtime && stat.mode === mode
    })) return
    return dir
  } catch { /* Incomplete or damaged environments are rebuilt under the preparation lock. */ }
}

async function lock(dir: string, interrupted: () => boolean): Promise<() => void> {
  const token = `${process.pid}-${randomUUID()}`
  const candidate = fs.mkdtempSync(`${dir}.`)
  fs.writeFileSync(path.join(candidate, token), '')
  const remove = (name?: string) => {
    try { if (name) fs.unlinkSync(path.join(dir, name)) } catch (error) { if (errCode(error) !== 'ENOENT') throw error }
    try { fs.rmdirSync(dir) } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errCode(error) ?? '')) throw error }
  }
  const until = Date.now() + 900000
  try {
    while (!interrupted()) {
      try {
        fs.renameSync(candidate, dir)
        return () => remove(token)
      } catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(errCode(error) ?? '')) throw error }
      let names: string[]
      try { names = fs.readdirSync(dir) } catch (error) { if (errCode(error) === 'ENOENT') continue; throw error }
      if (names.length === 1 && /^\d+-[a-f0-9-]{36}$/.test(names[0]!)) {
        let alive = true
        try { process.kill(Number(names[0]!.split('-')[0]), 0) } catch (error) { alive = errCode(error) !== 'ESRCH' }
        if (!alive) { remove(names[0]); continue }
      }
      if (Date.now() > until) throw new Error('Timed out waiting for mockup environment preparation')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('Check interrupted')
  } finally { fs.rmSync(candidate, { recursive: true, force: true }) }
}

export async function withMockupRuntime<T>(
  fn: (runtime: MockupRuntimeModule, context: MockupRuntimeContext) => Promise<T>,
  payload = mockupPayload(),
): Promise<T> {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node 24 or newer is required')
  let work: string | undefined
  let child: ChildProcess | undefined
  let interrupted = false
  const controller = new AbortController()
  const stop = () => { interrupted = true; controller.abort(); child?.kill('SIGTERM') }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  const savedEnv = new Map<typeof ENV_KEYS[number], string | undefined>(
    ENV_KEYS.map(key => [key, process.env[key]]),
  )

  const run = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 240000) =>
    new Promise<void>((resolve, reject) => {
      if (interrupted) return reject(new Error('Check interrupted'))
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' })
      let stderr = ''
      const record = (data: Buffer | string) => { stderr = (stderr + data).slice(-8000) }
      child.stdout?.on('data', record)
      child.stderr?.on('data', record)
      const timer = setTimeout(() => child?.kill('SIGTERM'), timeout)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('close', code => {
        clearTimeout(timer)
        child = undefined
        if (code !== 0 || interrupted) reject(new Error(`${command} ${args.join(' ')} failed (${code})\n${stderr}`))
        else resolve()
      })
    })

  try {
    // Neither the reusable environment nor per-check sources belong to a task's upload tree.
    const root = mockupCache()
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    work = fs.mkdtempSync(path.join(root, 'work-'))
    const { 'runtime.mjs': runtimeSource, ...dependencies } = JSON.parse(
      Buffer.from(payload, 'base64').toString(),
    ) as { 'runtime.mjs': string; [name: string]: string }
    const bucket = path.join(root, mockupDigest(JSON.stringify(dependencies)))
    fs.mkdirSync(bucket, { recursive: true })
    let environment = cached(bucket)
    if (!environment) {
      const release = await lock(`${bucket}.lock`, () => interrupted)
      let preparing: string | undefined
      try {
        environment = cached(bucket)
        if (!environment) {
          preparing = fs.mkdtempSync(path.join(bucket, 'env-'))
          for (const [name, content] of Object.entries(dependencies)) fs.writeFileSync(path.join(preparing, name), content)
          const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: path.join(preparing, 'browsers'), PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', TMPDIR: work, TMP: work, TEMP: work }
          console.error('Preparing mockup checker dependencies …')
          await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], preparing, env)
          console.error('Preparing offline Chromium …')
          await run(process.execPath, [path.join(preparing, 'node_modules/playwright/cli.js'), 'install', 'chromium', '--only-shell'], preparing, env, 600000)
          fs.writeFileSync(path.join(preparing, 'ready.json'), JSON.stringify(inventory(preparing)))
          const pointer = path.join(bucket, `current-${process.pid}`)
          fs.writeFileSync(pointer, path.basename(preparing))
          fs.renameSync(pointer, path.join(bucket, 'current'))
          environment = preparing
          preparing = undefined
        }
      } finally {
        if (preparing) fs.rmSync(preparing, { recursive: true, force: true })
        release()
      }
    }
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(environment, 'browsers')
    process.env.TMPDIR = process.env.TMP = process.env.TEMP = work
    fs.symlinkSync(path.join(environment, 'node_modules'), path.join(work, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    const script = path.join(work, 'runtime.mjs')
    fs.writeFileSync(script, runtimeSource)
    const runtime = await import(pathToFileURL(script).href) as MockupRuntimeModule
    return await fn(runtime, { work, signal: controller.signal, isInterrupted: () => interrupted })
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    if (work) fs.rmSync(work, { recursive: true, force: true })
  }
}
