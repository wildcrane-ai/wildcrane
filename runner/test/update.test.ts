import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import { after, before, beforeEach, describe, it } from 'node:test'

import { runnerHome, useRunnerHome } from '../src/home'
import { launch, readState } from '../src/launcher'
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
}

let published: Record<string, Published> = {}
let target: string | null = null
let server: http.Server
let own: { version: string; entry: string }
const registryKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const registryKeyId = 'npm-test-key-1'
const registrySpkiBase64 = (registryKeys.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64')
const signDist = (name: string, version: string, integrity: string) => [{
  keyid: registryKeyId,
  sig: crypto.sign('sha256', Buffer.from(`${name}@${version}:${integrity}`), registryKeys.privateKey).toString('base64'),
}]

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    if (url.pathname === '/-/npm/v1/keys') {
      return void res.end(JSON.stringify({ keys: [{ keyid: registryKeyId, key: registrySpkiBase64, expires: null }] }))
    }
    if (url.pathname === '/v1/runner/version') {
      return void res.end(JSON.stringify({ version: target, restartable: true }))
    }
    const meta = /^\/wildcrane-runner\/(.+)$/.exec(url.pathname)
    const tgz = /^\/tarballs\/(.+)\.tgz$/.exec(url.pathname)
    const version = decodeURIComponent((meta ?? tgz)?.[1] ?? '')
    const pkg = published[version]
    if (!pkg) return void res.writeHead(404).end()
    const tar = tarball({ 'package/package.json': '{}', 'package/dist/runner.mjs': runnerScript(pkg.script) })
    if (tgz) return void res.end(tar)
    const integrity = `sha512-${crypto.createHash('sha512').update(pkg.corrupt ? Buffer.from('other') : tar).digest('base64')}`
    const { port } = server.address() as AddressInfo
    res.end(JSON.stringify({
      dist: { tarball: `http://127.0.0.1:${port}/tarballs/${version}.tgz`, integrity, signatures: signDist('wildcrane-runner', version, integrity) },
    }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  process.env.AI4KANBAN_CLOUD_URL = `http://127.0.0.1:${port}`
  setTestRegistry(`http://127.0.0.1:${port}`)
  process.env.WILDCRANE_UPDATE_MS = '25'
})

after(() => {
  setTestRegistry(null)
  return new Promise<void>((resolve) => server.close(() => resolve()))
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
})
