import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import { after, beforeEach, describe, it, type TestContext } from 'node:test'

import { akbVersionDir, currentAkb, followAkb, readAkbState } from '../src/akb-version'
import { runnerHome, useRunnerHome } from '../src/home'
import { launch, readState } from '../src/launcher'
import { AKB_CONTRACT, AKB_VERSION } from '../src/protocol'
import { setTestRegistry, versionDir } from '../src/update'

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
  corrupt?: boolean
  badSignature?: boolean
  download?: (res: http.ServerResponse, tar: Buffer) => void
}

let published: Record<string, Published> = {}
let target: string | null = null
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
  if (url.pathname === '/-/npm/v1/keys') {
    return void res.end(JSON.stringify({ keys: [{ keyid: registryKeyId, key: registrySpkiBase64, expires: null }] }))
  }
  if (url.pathname === '/v1/runner/version') {
    return void res.end(JSON.stringify({ version: target, restartable: true }))
  }
  const meta = /^\/(wildcrane(?:-runner)?)\/(.+)$/.exec(url.pathname)
  const tgz = /^\/tarballs\/([^/]+)\/(.+)\.tgz$/.exec(url.pathname)
  const [, name, encodedVersion] = meta ?? tgz ?? []
  const version = decodeURIComponent(encodedVersion ?? '')
  const pkg = published[version]
  if (!pkg) return void res.writeHead(404).end()
  const tar = name === 'wildcrane'
    ? tarball({ 'package/package.json': JSON.stringify({ akbContract: AKB_CONTRACT }), 'package/bin/ai4kanban.mjs': pkg.script })
    : tarball({ 'package/package.json': '{}', 'package/dist/runner.mjs': runnerScript(pkg.script) })
  if (tgz) {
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
