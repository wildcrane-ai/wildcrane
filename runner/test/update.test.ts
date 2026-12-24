import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'
import { after, beforeEach, describe, it, type TestContext } from 'node:test'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

import { DEFAULT_IDLE_TIMEOUT_MS } from '../../cli/src/lib/agent/idle'
import { protocolTransport } from '../../cli/src/lib/agent/harnesses/transport'
import { makeFailure } from '../../cli/src/lib/agent/retry'
import { akbVersionDir, currentAkb, followAkb, readAkbState } from '../src/akb-version'
import { startRunner, type Runner } from '../src/connect'
import { runnerHome, useRunnerHome } from '../src/home'
import { defaultDeps } from '../src/jobs'
import { launch, pluginEntry, pluginOf, provenNewer, readState } from '../src/launcher'
import { createInstallMcpServer, installPlanOf, runInstallCommand } from '../src/plugin-install-mcp'
import { AKB_CONTRACT, AKB_VERSION } from '../src/protocol'
import { checkpointEvent, readCheckpoint, settleCheckpointPending, type Checkpoint } from '../src/recovery'
import { resolveRunnerPolicy } from '../src/runner-policy'
import { extract, install, OFFICIAL_REGISTRY, setTestRegistry, versionDir } from '../src/update'

// The launcher against a stand-in registry and Cloud. Each fake Runner version records that it
// ran, then connects, crashes or hangs.

const CONNECTS = `process.send({ type: 'started' }); process.send({ type: 'connected' }, () => process.exit(0))`
const CRASHES = `process.send({ type: 'started' }, () => process.exit(1))`
const RECORD = `require('fs').appendFileSync(require('path').join(process.env.WILDCRANE_HOME, 'ran'), process.env.WILDCRANE_RUNNER_VERSION + '\\n');`

/** One npm tarball holding `package/dist/runner.mjs`. */
function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(name, 0)
    header.write('0000644\0', 100)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('0', 156)
    header.write('        ', 148)
    let sum = 0
    for (const b of header) sum += b
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(blocks))
}

const runnerScript = (behaviour: string) => `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); ${RECORD} ${behaviour}`

interface Published {
  script: string
  pluginScript?: string
  corrupt?: boolean
  badSignature?: boolean
  redirectTo?: string
  download?: (res: http.ServerResponse, tar: Buffer) => void
}

let published: Record<string, Published> = {}
let target: string | null = null
let requests: string[] = []
let own: { version: string; entry: string }
const registryKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const registryKeyId = 'npm-test-key-1'
const registrySpkiBase64 = (registryKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64')
const signDist = (name: string, version: string, integrity: string) => [{
  keyid: registryKeyId,
  sig: crypto.sign('sha256', Buffer.from(`${name}@${version}:${integrity}`), registryKeys.privateKey).toString('base64'),
}]

const server = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://x')
  requests.push(url.pathname)
  if (url.pathname === '/-/npm/v1/keys') {
    return void res.end(JSON.stringify({ keys: [{ keyid: registryKeyId, key: registrySpkiBase64, expires: null }] }))
  }
  if (url.pathname === '/v1/runner/version') {
    return void res.end(JSON.stringify({ version: target, restartable: true }))
  }
  const meta = /^\/(wildcrane(?:-runner)?)\/(.+)$/.exec(url.pathname)
  const tgz = /^\/(tarballs|tarballs-direct)\/([^/]+)\/(.+)\.tgz$/.exec(url.pathname)
  const name = meta?.[1] ?? tgz?.[2] ?? ''
  const encodedVersion = meta?.[2] ?? tgz?.[3] ?? ''
  const version = decodeURIComponent(encodedVersion)
  const pkg = published[version]
  if (!pkg) return void res.writeHead(404).end()
  const tar = name === 'wildcrane'
    ? tarball({ 'package/package.json': JSON.stringify({ akbContract: AKB_CONTRACT }), 'package/bin/ai4kanban.mjs': pkg.script })
    : tarball({
      'package/package.json': '{}',
      'package/dist/runner.mjs': runnerScript(pkg.script),
      ...(pkg.pluginScript ? { 'package/dist/plugin.mjs': pkg.pluginScript } : {}),
    })
  if (tgz) {
    if (tgz[1] === 'tarballs' && pkg.redirectTo) {
      return void res.writeHead(302, { location: pkg.redirectTo }).end()
    }
    if (pkg.download) return pkg.download(res, tar)
    return void res.end(tar)
  }
  const integrity = `sha512-${crypto.createHash('sha512').update(pkg.corrupt ? Buffer.from('other') : tar).digest('base64')}`
  const { port } = server.address() as AddressInfo
  res.end(JSON.stringify({
    dist: {
      tarball: `http://127.0.0.1:${port}/tarballs/${name}/${version}.tgz`,
      integrity,
      signatures: signDist(name, version, pkg.badSignature ? 'different integrity' : integrity),
    },
  }))
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address() as AddressInfo
process.env.AI4KANBAN_CLOUD_URL = `http://127.0.0.1:${port}`
setTestRegistry(`http://127.0.0.1:${port}`)
process.env.WILDCRANE_UPDATE_MS = '25'

after(() => {
  setTestRegistry(null)
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
})

beforeEach(() => {
  process.env.WILDCRANE_CONNECT_MS = '2000'
  useRunnerHome()
  fs.rmSync(runnerHome(), { recursive: true, force: true })
  fs.mkdirSync(runnerHome(), { recursive: true })
  own = { version: '1.0.0', entry: path.join(runnerHome(), 'runner.mjs') }
  fs.writeFileSync(own.entry, runnerScript(CONNECTS))
  published = {}
  target = null
  requests = []
  for (const key of ['WILDCRANE_RUNNER_DIR', 'WILDCRANE_RUNNER_PIN', 'WILDCRANE_RUNNER_SHA512', 'WILDCRANE_RUNNER_AUTO_UPDATE', 'WILDCRANE_RUNNER_REQUIRE_CONFIRM', 'WILDCRANE_RUNNER_KIND']) {
    delete process.env[key]
  }
})

const ran = () => fs.readFileSync(path.join(runnerHome(), 'ran'), 'utf8').trim().split('\n')
const akbScript = (version: string) => `console.log(${JSON.stringify(version)})`

function holdDownload(version: string, script: string) {
  return new Promise<{ res: http.ServerResponse; tar: Buffer }>((resolve) => {
    published[version] = { script, download: (res, tar) => resolve({ res, tar }) }
  })
}

function downloadClock(test: TestContext) {
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const { setTimeout: setTimer, clearTimeout: clearTimer } = globalThis
  const armed = new EventEmitter()
  globalThis.setTimeout = Object.assign((...args: Parameters<typeof setTimeout>) => {
    const timer = setTimer(...args)
    // Wait for fetch to deliver the chunk before advancing the clock again.
    if (args[1] === 60_000) armed.emit('arm')
    return timer
  }, setTimer)
  // Node 22.0 mock timers throw for the launcher's unset handles.
  globalThis.clearTimeout = timer => { if (timer !== undefined) clearTimer(timer) }
  test.after(() => {
    globalThis.setTimeout = setTimer
    globalThis.clearTimeout = clearTimer
    test.mock.timers.reset()
  })
  return { nextArm: () => once(armed, 'arm'), tick: (ms: number) => test.mock.timers.tick(ms) }
}

describe('the launcher', () => {
  it('updates to the version Cloud names, and keeps it once it connects', async () => {
    published['1.1.0'] = { script: CONNECTS }
    target = '1.1.0'
    assert.equal(await launch(own), 0)
    assert.deepEqual(ran(), ['1.1.0'])
    assert.equal(readState().verified, '1.1.0')
    assert.ok(fs.existsSync(path.join(versionDir('1.1.0'), 'dist', 'runner.mjs')))
  })

  it('waits for the running version to save and exit before starting the update', async () => {
    fs.writeFileSync(own.entry, runnerScript(`
      process.send({ type: 'started' }); process.send({ type: 'connected' });
      process.on('message', (m) => {
        if (m.type === 'update') {
          require('fs').writeFileSync(require('path').join(process.env.WILDCRANE_HOME, 'saved'), 'yes');
          process.exit(12);
        }
      });
    `))
    published['1.1.0'] = { script: `
      if (!require('fs').existsSync(require('path').join(process.env.WILDCRANE_HOME, 'saved'))) process.exit(1);
      ${CONNECTS}
    ` }
    const signal = AbortSignal.timeout(4000)
    assert.equal(await launch(own, {
      signal,
      onMessage: message => { if (message.type === 'connected') target = '1.1.0' },
    }), 0)
    assert.deepEqual(ran(), ['1.0.0', '1.1.0'])
  })

  it('rolls back after a crash, skips the target during cooldown and retries the same version', async (test) => {
    target = '1.1.0'
    const healthy = path.join(runnerHome(), 'healthy')
    published[target] = { script: `
      if (!require('fs').existsSync(${JSON.stringify(healthy)})) { ${CRASHES} }
      else { ${CONNECTS} }
    ` }
    assert.equal(await launch(own), 0)
    assert.deepEqual(ran(), ['1.1.0', '1.0.0'])
    assert.equal(readState().verified, '1.0.0')
    const retry = readState().retry!
    assert.equal(retry.version, target)
    assert.ok(retry.after > Date.now())

    fs.writeFileSync(healthy, '')
    assert.equal(await launch(own), 0)
    assert.deepEqual(ran(), ['1.1.0', '1.0.0', '1.0.0'])
    test.mock.method(Date, 'now', () => retry.after)
    assert.equal(await launch(own), 0)
    assert.deepEqual(ran(), ['1.1.0', '1.0.0', '1.0.0', '1.1.0'])
    assert.equal(readState().verified, target)
    assert.equal(readState().retry, undefined)

  })

  it('discards a download whose sha512 does not match', async () => {
    published['1.1.0'] = { script: CONNECTS, corrupt: true }
    target = '1.1.0'
    assert.equal(await launch(own), 0)
    assert.deepEqual(ran(), ['1.0.0'])
    assert.ok(!fs.existsSync(versionDir('1.1.0')))
  })

  it('keeps the verified Runner if the tarball request gets no first byte, then retries', { timeout: 4000 }, async (test) => {
    target = '1.1.0'
    published[target] = { script: CONNECTS }
    assert.equal(await launch(own), 0)

    target = '1.2.0'
    const request = holdDownload(target, CONNECTS)
    const clock = downloadClock(test)
    const launching = launch(own)
    const { res } = await request
    const closed = once(res, 'close')
    clock.tick(60_000)
    assert.equal(await launching, 0)
    await closed
    assert.deepEqual(ran(), ['1.1.0', '1.1.0'])
    assert.equal(readState().verified, '1.1.0')
    assert.ok(!fs.existsSync(versionDir(target)))

    published[target] = { script: CONNECTS }
    assert.equal(await launch(own), 0)
    assert.deepEqual(ran(), ['1.1.0', '1.1.0', '1.2.0'])
    assert.equal(readState().verified, target)
  })
})

describe('on-demand AKB', () => {
  const version = '1.1.0'

  it('installs with progress spanning more than 60 seconds', { timeout: 4000 }, async (test) => {
    const request = holdDownload(version, akbScript(version))
    const clock = downloadClock(test)
    const following = followAkb({ version })
    const { res, tar } = await request
    clock.tick(45_000)
    const received = clock.nextArm()
    res.write(tar.subarray(0, 1))
    await received
    clock.tick(45_000)
    assert.equal(currentAkb().version, AKB_VERSION)
    assert.ok(!fs.existsSync(akbVersionDir(version)))
    res.end(tar.subarray(1))

    await following
    assert.equal(currentAkb().version, version)
  })

  it('keeps the current AKB when a partial download stalls, then retries', { timeout: 4000 }, async (test) => {
    published[version] = { script: akbScript(version) }
    await followAkb({ version })
    assert.equal(currentAkb().version, version)

    const next = '1.2.0'
    const request = holdDownload(next, akbScript(next))
    const clock = downloadClock(test)
    const following = followAkb({ version: next })
    const { res, tar } = await request
    const closed = once(res, 'close')
    clock.tick(45_000)
    const received = clock.nextArm()
    res.write(tar.subarray(0, 1))
    await received
    clock.tick(60_000)
    await following
    await closed
    assert.equal(currentAkb().version, version)
    assert.ok(!fs.existsSync(akbVersionDir(next)))

    published[next] = { script: akbScript(next) }
    await followAkb({ version: next })
    assert.equal(currentAkb().version, next)
  })

  it('uses the bundled AKB when the tarball connection breaks mid-download, then retries', { timeout: 4000 }, async (test) => {
    const request = holdDownload(version, akbScript(version))
    const clock = downloadClock(test)
    const following = followAkb({ version })
    const { res, tar } = await request
    const received = clock.nextArm()
    res.write(tar.subarray(0, 1))
    await received
    res.destroy()
    await following
    assert.equal(currentAkb().version, AKB_VERSION)
    assert.ok(!fs.existsSync(akbVersionDir(version)))

    published[version] = { script: akbScript(version) }
    await followAkb({ version })
    assert.equal(currentAkb().version, version)
  })

  it('refuses an AKB tarball with a matching sha512 and an invalid npm signature', async () => {
    published[version] = { script: akbScript(version), badSignature: true }
    await followAkb({ version })
    assert.equal(currentAkb().version, AKB_VERSION)
    assert.deepEqual(readAkbState(), { current: null, bad: [] })
    assert.ok(!fs.existsSync(akbVersionDir(version)))
  })
})

async function until(check: () => boolean, failure: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (!check()) {
    assert.ok(Date.now() < deadline, failure)
    await delay(25)
  }
}

describe('hot update recovery', () => {
  async function runHotUpdateScenario(options: {
    jobId: string
    sessionId: string
    mode: 'schedule_wait' | 'cancel_settle'
  }) {
    const account = 'a0a0a0a0-2131-4131-8131-000000000001'
    const machine = 'b0b0b0b0-2131-4131-8131-000000000001'
    const previousCloudUrl = process.env.AI4KANBAN_CLOUD_URL
    const previousSupabaseUrl = process.env.AI4KANBAN_SUPABASE_URL
    const supabaseUrl = 'http://127.0.0.1:9'
    process.env.AI4KANBAN_SUPABASE_URL = supabaseUrl
    fs.writeFileSync(path.join(runnerHome(), 'session.json'), JSON.stringify({
      version: 1, supabaseUrl, accessToken: 'test', refreshToken: 'test', expiresAt: Date.now() + 86_400_000, subject: account,
    }))
    fs.writeFileSync(path.join(runnerHome(), 'projects.json'), JSON.stringify({ projects: [] }))

    let jobState: 'waiting' | 'claimed' | 'finished' = 'waiting'
    let jobOutcome: string | undefined
    let jobReason: string | undefined
    let savedSession: string | null = null
    const finishes: string[] = []
    const resumes: (string | null | undefined)[] = []
    const currentJob = () => ({
      id: options.jobId,
      state: jobState,
      outcome: jobOutcome,
      reason: jobReason,
      runtime: 'antigravity' as const,
      prompt: 'Wait for release check and continue.',
      attachments: [],
      discussion: { id: 'disc_2131', workspace: 'ws_2131' },
      resume: savedSession,
    })

    const cloud = http.createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { outcome?: string; reason?: string; report?: { session?: string } }
        const url = new URL(req.url!, 'http://localhost')
        const pathname = url.pathname
        let result: unknown
        if (pathname === '/v1/runner') result = { runner: { machineId: machine, machineName: 'update-test', live: true } }
        else if (pathname === '/v1/runner/release') result = { released: true }
        else if (pathname === '/v1/runner/folders') result = url.searchParams.has('elsewhere') ? { projects: [] } : { folders: [] }
        else if (pathname === '/v1/runner/chats') result = { chats: [] }
        else if (pathname === '/v1/runner/jobs') result = { jobs: jobState === 'finished' ? [] : [currentJob()] }
        else if (pathname === `/v1/runner/jobs/${options.jobId}`) result = { job: currentJob() }
        else if (pathname === `/v1/runner/jobs/${options.jobId}/claim`) {
          if (jobState === 'waiting') {
            jobState = 'claimed'
            result = { claimed: true, job: currentJob() }
          } else {
            result = { claimed: false, reason: 'already_claimed' }
          }
        } else if (pathname === `/v1/runner/jobs/${options.jobId}/renew`) {
          result = { renewed: jobState === 'claimed', stop: false }
        } else if (pathname === `/v1/runner/jobs/${options.jobId}/history`) {
          result = { messages: [] }
        } else if (pathname === `/v1/runner/jobs/${options.jobId}/finish`) {
          assert.ok(body.outcome)
          finishes.push(body.outcome)
          if (body.report?.session) savedSession = body.report.session
          if (body.outcome === 'update_prepare') {
            result = { finished: false, prepared: true }
          } else if (body.outcome === 'update_resume') {
            jobState = 'waiting'
            result = { finished: false, resumed: true }
          } else {
            jobState = 'finished'
            jobOutcome = body.outcome
            jobReason = body.reason
            result = { finished: true }
          }
        }
        res.writeHead(result === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
      } catch (error) {
        res.writeHead(500).end(String(error))
      }
    })

    let runner: Runner | undefined
    const akbShim = path.join(runnerHome(), 'akb-shim')
    fs.mkdirSync(akbShim, { recursive: true })
    const start = () => runner = startRunner({
      registration: async () => ({ machineId: machine, machineName: 'update-test', version: 'test', runtimes: [] }),
      kind: 'terminal', heartbeatMs: 1000, pollMs: 25,
      deps: {
        ...defaultDeps(machine), watchMs: null, flushMs: 20, endMs: 100, stopMs: 1000, renewMs: 500, retryMs: 50,
        api: { ...defaultDeps(machine).api, openLog: async () => null },
        akb: () => ({
          command: process.execPath,
          args: ['-e', `console.log(JSON.stringify({ ok: true, blocks: [], output: '', env: {} }))`, '--'],
          version: 'test',
          shim: akbShim,
        }),
        runtimes: async () => [{ name: 'antigravity', installed: true }],
        plan: (harness, prompt, _cwd, resume) => {
          resumes.push(resume)
          const args = ['-e', 'const t = setInterval(() => {}, 1000); process.on("SIGTERM", () => { clearInterval(t); process.exit(0) })']
          return {
            harness, prompt, command: process.execPath, args, env: process.env,
            idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
            images: { mode: 'none', files: [] },
            resumeId: resume ?? null,
            transport: protocolTransport([process.execPath, ...args], {
              structured: true,
              cancelOnAbort: true,
              turn: (io) => new Promise((resolve) => {
                io.gotResumeId(resume ?? options.sessionId)
                if (resume) {
                  io.event?.({ kind: 'message', data: { text: 'Resumed after hot update.' } })
                  resolve({ ok: true, result: 'Resumed after hot update.' })
                  return
                }
                if (options.mode === 'schedule_wait') {
                  io.event?.({ kind: 'tool_call', data: { toolCallId: 'timer-1', title: 'schedule', kind: 'other', status: 'in_progress' } })
                } else {
                  io.event?.({ kind: 'tool_call', data: { toolCallId: 'op-1', title: 'read_file', kind: 'read', status: 'in_progress' } })
                }
                const cancel = () => {
                  if (options.mode === 'cancel_settle') {
                    io.event?.({ kind: 'tool_call_update', data: { toolCallId: 'op-1', status: 'failed', result: 'cancelled' } })
                  }
                  resolve({ ok: false, error: 'Cancelled', failure: makeFailure('runtime', 'Cancelled', { code: 'cancelled' }) })
                }
                if (io.signal?.aborted) cancel()
                else io.signal?.addEventListener('abort', cancel, { once: true })
              }),
            }),
          }
        },
      },
    })

    try {
      await new Promise<void>((resolve) => cloud.listen(0, '127.0.0.1', resolve))
      process.env.AI4KANBAN_CLOUD_URL = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`
      start()
      if (options.mode === 'schedule_wait') {
        await until(() => readCheckpoint(options.jobId)?.session === options.sessionId && readCheckpoint(options.jobId)?.submitted === true,
          'Runner did not checkpoint the schedule wait')
        const active = readCheckpoint(options.jobId)!
        assert.deepEqual(active.pending, [])
        assert.notEqual(active.effects, true)
      } else {
        await until(() => readCheckpoint(options.jobId)?.pending.includes('op-1') === true,
          'Runner did not checkpoint the active Antigravity tool call')
      }

      await runner!.update()
      const afterUpdate = readCheckpoint(options.jobId)!
      assert.equal(afterUpdate.updating, true)
      assert.deepEqual(afterUpdate.pending, [])
      assert.equal(jobState, 'claimed')

      start()
      await until(() => jobState === 'finished' && readCheckpoint(options.jobId) === null,
        'Restarted Runner did not auto-resume and finish the job')
      assert.equal(jobOutcome, 'done', jobReason)
      assert.deepEqual(resumes, [null, options.sessionId])
      assert.ok(finishes.includes('update_prepare'))
      assert.ok(finishes.includes('update_resume'))
      assert.ok(!finishes.includes('failed'))
    } finally {
      try { await runner?.close() }
      finally {
        cloud.closeAllConnections()
        await new Promise<void>((resolve) => cloud.close(() => resolve()))
        process.env.AI4KANBAN_CLOUD_URL = previousCloudUrl
        if (previousSupabaseUrl === undefined) delete process.env.AI4KANBAN_SUPABASE_URL
        else process.env.AI4KANBAN_SUPABASE_URL = previousSupabaseUrl
      }
    }
  }

  it('excludes non-writing wait tools like schedule from pending and keeps write tools guarded', () => {
    const checkpoint: Checkpoint = { pending: [] }
    checkpointEvent(checkpoint, { kind: 'tool_call', data: { toolCallId: 't1', title: 'schedule', kind: 'other', status: 'in_progress' } }, 'antigravity')
    checkpointEvent(checkpoint, { kind: 'tool_call', data: { toolCallId: 't2', title: 'default_api:schedule', kind: 'other', status: 'in_progress' } }, 'antigravity')
    checkpointEvent(checkpoint, { kind: 'tool_call', data: { toolCallId: 't3', title: 'ScheduleWakeup', kind: 'other', status: 'in_progress' } }, 'claude-code')
    assert.equal(checkpoint.submitted, true)
    assert.deepEqual(checkpoint.pending, [])
    assert.notEqual(checkpoint.effects, true)

    checkpointEvent(checkpoint, { kind: 'tool_call', data: { toolCallId: 'w1', title: 'schedule', kind: 'edit', status: 'in_progress' } }, 'antigravity')
    assert.deepEqual(checkpoint.pending, ['w1'])
    assert.equal(checkpoint.effects, true)
    assert.equal(settleCheckpointPending(checkpoint, { kind: 'tool_call_update', data: { toolCallId: 'w1', status: 'in_progress' } }), false)
    assert.equal(settleCheckpointPending(checkpoint, { kind: 'tool_call_update', data: { toolCallId: 'w1', status: 'completed' } }), true)
    assert.deepEqual(checkpoint.pending, [])
  })

  it('auto-resumes a discussion waiting on schedule across a Runner hot update', { timeout: 10_000 }, async () => {
    await runHotUpdateScenario({ jobId: 'job_schedule_wait', sessionId: 'ag-session-schedule', mode: 'schedule_wait' })
  })

  it('removes pending tools completed during hot-update cancellation and auto-resumes', { timeout: 10_000 }, async () => {
    await runHotUpdateScenario({ jobId: 'job_cancel_settle', sessionId: 'ag-session-cancel', mode: 'cancel_settle' })
  })
})

function tarballWithSymlink(): Buffer {
  const header = Buffer.alloc(512)
  header.write('package/dist/link', 0)
  header.write('0000777\0', 100)
  header.write('00000000000\0', 124)
  header.write('2', 156)
  header.write('/etc/passwd', 157)
  header.write('        ', 148)
  let sum = 0
  for (const b of header) sum += b
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return Buffer.concat([header, Buffer.alloc(1024)])
}

function runnerTarballIntegrity(version: string, script: string, pluginScript?: string): string {
  const tar = tarball({
    'package/package.json': '{}',
    'package/dist/runner.mjs': runnerScript(script),
    ...(pluginScript ? { 'package/dist/plugin.mjs': pluginScript } : {}),
  })
  return `sha512-${crypto.createHash('sha512').update(tar).digest('base64')}`
}

describe('DSH pinned runner, integrity and confirmation', () => {
  it('rejects cross-origin redirects on tarball download and allows same-origin redirects', async () => {
    let crossOriginHits = 0
    const otherServer = http.createServer((_req, res) => {
      crossOriginHits++
      res.writeHead(200).end('evil')
    })
    await new Promise<void>((resolve) => otherServer.listen(0, '127.0.0.1', resolve))
    try {
      const otherPort = (otherServer.address() as AddressInfo).port
      published['1.3.0'] = { script: CONNECTS, redirectTo: `http://127.0.0.1:${otherPort}/evil.tgz` }
      const rejected = await install('1.3.0')
      assert.equal(rejected.ok, false)
      assert.equal(rejected.why, 'integrity')
      assert.match(rejected.detail, /redirect outside official registry/)
      assert.equal(crossOriginHits, 0)
      assert.ok(!fs.existsSync(versionDir('1.3.0')))

      published['1.3.1'] = { script: CONNECTS, redirectTo: '/tarballs-direct/wildcrane-runner/1.3.1.tgz' }
      const allowed = await install('1.3.1')
      assert.equal(allowed.ok, true)
      assert.ok(fs.existsSync(path.join(versionDir('1.3.1'), 'dist', 'runner.mjs')))
    } finally {
      otherServer.closeAllConnections()
      await new Promise<void>((resolve) => otherServer.close(() => resolve()))
    }
  })

  it('rejects a tarball when expected pinned sha512 does not match, and rejects symlink entries on extract', async () => {
    published['1.4.0'] = { script: CONNECTS }
    const wrong = `sha512-${crypto.createHash('sha512').update('wrong').digest('base64')}`
    const failed = await install('1.4.0', { expectedIntegrity: wrong })
    assert.equal(failed.ok, false)
    assert.equal(failed.why, 'integrity')
    assert.match(failed.detail, /pinned sha512 mismatch/)
    assert.ok(!fs.existsSync(versionDir('1.4.0')))

    const right = runnerTarballIntegrity('1.4.0', CONNECTS)
    const ok = await install('1.4.0', { expectedIntegrity: right })
    assert.equal(ok.ok, true)
    assert.equal(ok.integrity, right)

    const into = path.join(runnerHome(), 'symlink-test')
    assert.throws(() => extract(tarballWithSymlink(), into), /refusing link/)
  })

  it('disables askTarget, provenNewer and followAkb in pinned mode (DSH default)', async () => {
    published['1.2.0'] = { script: CONNECTS }
    target = '1.2.0'
    assert.equal(await launch(own), 0)
    assert.equal(readState().verified, '1.2.0')

    requests = []
    published['1.3.0'] = { script: CONNECTS }
    target = '1.3.0'
    assert.equal(await launch(own, { kind: 'dsh' }), 0)
    assert.deepEqual(ran(), ['1.2.0', '1.0.0'])
    assert.ok(!requests.includes('/v1/runner/version'))
    assert.equal(provenNewer('1.0.0', 'dsh'), null)

    process.env.WILDCRANE_RUNNER_KIND = 'dsh'
    published['1.5.0'] = { script: akbScript('1.5.0') }
    await followAkb({ version: '1.5.0' })
    assert.equal(currentAkb().version, AKB_VERSION)
    assert.ok(!fs.existsSync(akbVersionDir('1.5.0')))
    assert.ok(!requests.includes('/wildcrane/1.5.0'))
  })

  it('makes zero network requests on DSH startup until confirmed, then verifies and installs via MCP or CLI', async () => {
    const pinnedVersion = '1.6.0'
    const pluginScript = 'export const loaded = true\n'
    const expectedIntegrity = runnerTarballIntegrity(pinnedVersion, CONNECTS, pluginScript)
    published[pinnedVersion] = { script: CONNECTS, pluginScript }
    target = '1.9.0'

    const manifestRoot = path.join(runnerHome(), 'dsh-plugin')
    fs.mkdirSync(manifestRoot, { recursive: true })
    fs.writeFileSync(path.join(manifestRoot, 'package.json'), JSON.stringify({
      name: 'wildcrane-dsh',
      version: '0.1.28',
      wildcrane: { runner: { version: pinnedVersion, integrity: expectedIntegrity } },
    }))

    assert.equal(await pluginEntry('dsh', '1.0.0', { manifestRoot }), null)
    assert.deepEqual(requests, [])

    const policy = resolveRunnerPolicy('dsh', '1.0.0', { manifestRoot })
    assert.equal(policy.pinned, true)
    assert.equal(policy.requireConfirm, true)
    assert.equal(policy.version, pinnedVersion)
    assert.equal(policy.expectedIntegrity, expectedIntegrity)

    const cliErrors: string[] = []
    const nonInteractiveCode = await runInstallCommand(policy, { yes: false, isTTY: false, stderr: (line) => cliErrors.push(line) })
    assert.equal(nonInteractiveCode, 1)
    assert.deepEqual(requests, [])

    const plan = installPlanOf(policy, '1.0.0')
    const mcp = createInstallMcpServer(plan)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
    try {
      const statusCall = await client.callTool({ name: 'wildcrane_status', arguments: {} })
      assert.equal(statusCall.isError, true)
      const statusBody = JSON.parse(((statusCall.content as Array<{ text: string }>)[0])!.text)
      assert.equal(statusBody.error, 'runner_not_installed')
      assert.equal(statusBody.version, pinnedVersion)
      assert.equal(statusBody.registry, OFFICIAL_REGISTRY)
      assert.equal(statusBody.integrity, expectedIntegrity)
      assert.deepEqual(requests, [])

      const dryRun = await client.callTool({ name: 'wildcrane_install_runner', arguments: {} })
      assert.notEqual(dryRun.isError, true)
      const dryBody = JSON.parse(((dryRun.content as Array<{ text: string }>)[0])!.text)
      assert.equal(dryBody.status, 'confirmation_required')
      assert.equal(dryBody.version, pinnedVersion)
      assert.equal(dryBody.integrity, expectedIntegrity)
      assert.equal(dryBody.cliCommand, 'wildcrane-dsh install')
      assert.deepEqual(requests, [])

      const confirmed = await client.callTool({ name: 'wildcrane_install_runner', arguments: { confirm: true } })
      assert.notEqual(confirmed.isError, true)
      const confirmedBody = JSON.parse(((confirmed.content as Array<{ text: string }>)[0])!.text)
      assert.equal(confirmedBody.installed, true)
      assert.equal(confirmedBody.restartRequired, true)
      assert.equal(confirmedBody.version, pinnedVersion)
      assert.equal(confirmedBody.integrity, expectedIntegrity)
      assert.ok(fs.existsSync(pluginOf(versionDir(pinnedVersion))))
    } finally {
      await Promise.all([client.close(), mcp.close()])
    }

    requests = []
    const resolved = await pluginEntry('dsh', '1.0.0', { manifestRoot })
    assert.equal(resolved, pluginOf(versionDir(pinnedVersion)))
    assert.deepEqual(requests, [])
  })
})
