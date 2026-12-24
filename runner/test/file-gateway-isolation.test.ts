import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  decodeFrame,
  decodeJsonPayload,
  directWildcardDomains,
  encodeFrame,
  encodeJsonFrame,
  encodeWindowUpdate,
  FRAME_CANCEL,
  FRAME_DATA,
  FRAME_END,
  FRAME_HEADERS,
  FRAME_OPEN,
  importEd25519Seed,
  signGatewayGrant,
  type GatewayGrantPayload,
} from '../../shared/gateway-protocol'
import { localPathOfAsset } from '../../cli/src/lib/cloud/asset-files'
import { writeProjectMarker } from '../src/cache'
import { createDirectCsrPem, generateDirectKeyPem, isDirectCertUsable } from '../src/direct-cert'
import { detectDirectNetworks } from '../src/direct-network'
import { createDirectHttpsGatewayServer, createFileGatewayServer, serveDirectHttpsGateway } from '../src/file-gateway'
import { clearGatewayFileCaches } from '../src/gateway-fs'
import { setOfficeCacheTestOverrides } from '../src/office-cache'
import {
  peekPendingPreviewCacheWarmJob,
  resetPreviewCacheWarmState,
  schedulePreviewCacheWarm,
  stopPreviewCacheWarm,
  warmTaskPreviewCache,
} from '../src/preview-cache'
import { setMediaHlsTestOverrides } from '../src/media-hls'
import { openTaskFolder, push, pushBoard } from '../src/task-folder'
import { writeSession } from '../../cli/src/lib/cloud/session'
import { cloudEndpoints } from '../../cli/src/lib/cloud/config'
import { cleanupTaskSnapshots, collectCardReviewSnapshotEntries, createReviewSnapshot, hasSnapshotEntry, resolveSnapshotEntry } from '../src/review-snapshots'
import { attachTunnelSession } from '../src/tunnel'

const MACHINE = '550e8400-e29b-41d4-a716-446655440000'
const OTHER_MACHINE = '660e8400-e29b-41d4-a716-446655440000'
const SUBJECT = 'acct_owner_1'
const PROJECT = 'prj_gateway_test'
const TASK = 'task_gateway_01'
const SANDBOX = 't-7f9a3c2e1b4d8a6f0c12'
const OTHER_SANDBOX = 't-00000000000000000000'

function httpRequest(port: number, options: {
  method?: string
  path: string
  host?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: options.method ?? 'GET',
      path: options.path,
      headers: {
        host: options.host ?? `127.0.0.1:${port}`,
        ...(options.body ? { 'content-length': String(Buffer.byteLength(options.body)) } : {}),
        ...options.headers,
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

async function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-gateway-test-'))
  const projectDir = path.join(root, 'project')
  const outsideDir = path.join(root, 'outside')
  const assetsDir = path.join(projectDir, '.akb', 'state', 'assets', '42')
  const toolsDir = path.join(projectDir, '.akb', 'state', 'tools')
  const boardDir = path.join(projectDir, '.akb', 'kanban')
  fs.mkdirSync(assetsDir, { recursive: true })
  fs.mkdirSync(path.join(toolsDir, '42'), { recursive: true })
  fs.mkdirSync(path.join(toolsDir, '99'), { recursive: true })
  fs.mkdirSync(path.join(boardDir, 'todo'), { recursive: true })
  fs.mkdirSync(path.join(boardDir, '.sync'), { recursive: true })
  fs.mkdirSync(path.join(boardDir, 'assets'), { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  writeProjectMarker(projectDir, PROJECT)

  const sampleBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz', 'utf8')
  const sampleSha = crypto.createHash('sha256').update(sampleBytes).digest('hex')
  fs.writeFileSync(path.join(assetsDir, 'clip.bin'), sampleBytes)
  fs.writeFileSync(path.join(assetsDir, 'index.html'), '<!doctype html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>')
  fs.writeFileSync(path.join(assetsDir, 'large.bin'), Buffer.alloc(200_000, 0x41))
  fs.writeFileSync(path.join(toolsDir, '42', 'out.txt'), 'task-42-tool-output')
  fs.writeFileSync(path.join(toolsDir, '99', 'other.txt'), 'task-99-tool-secret')
  fs.writeFileSync(path.join(toolsDir, 'root-leak.txt'), 'tools-root-secret')
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret')
  fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(assetsDir, 'escape.txt'))
  fs.writeFileSync(path.join(boardDir, 'notes.md'), '# Board Note')
  fs.writeFileSync(path.join(boardDir, 'unreferenced.md'), '# Unreferenced Board Note')
  fs.writeFileSync(path.join(boardDir, 'todo', '42-demo.md'), '---\ntitle: Demo 42\n---\n\n<Asset src="../notes.md" label="Notes" />\n')
  fs.writeFileSync(path.join(boardDir, 'todo', '99-other.md'), '---\ntitle: Other Task 99\n---\n\nSecret card\n')
  fs.writeFileSync(path.join(boardDir, '.sync', 'private.json'), '{}')
  fs.writeFileSync(path.join(boardDir, 'assets', 'task_0123abcd.json'), '{"secret":true}')

  const seed = new Uint8Array(crypto.createHash('sha256').update('runner-gateway-test-key').digest())
  const { privateKey, publicKeyBase64Url } = await importEd25519Seed(seed)

  const sign = (overrides: Partial<GatewayGrantPayload> = {}) =>
    signGatewayGrant({
      v: 1,
      kid: 'k1',
      sub: SUBJECT,
      ws: 'ws_1',
      prj: PROJECT,
      task: TASK,
      task_number: 42,
      machine: MACHINE,
      sandbox: SANDBOX,
      scopes: ['files', 'board', 'tools', 'project'],
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    }, privateKey)

  return {
    root,
    projectDir,
    sampleBytes,
    sampleSha,
    publicKeys: { k1: publicKeyBase64Url },
    sign,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

test('local file gateway enforces Host whitelist, Ed25519 grant isolation, symlink boundary, caching, and Range', async () => {
  const fx = await setupFixture()
  const server = createFileGatewayServer({
    port: 0,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => fx.publicKeys,
    projectDirs: () => [fx.projectDir],
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  try {
    const validGrant = await fx.sign()

    // 1. DNS rebinding defense: disallowed Host header rejected.
    const rebind = await httpRequest(port, { path: '/__health', host: `evil.attacker:${port}` })
    assert.equal(rebind.status, 403)
    const badSubdomain = await httpRequest(port, { path: '/__health', host: `t-short.localhost:${port}` })
    assert.equal(badSubdomain.status, 403)

    // 2. Health probe returns machine identity and protocol.
    const health = await httpRequest(port, {
      path: '/__health',
      headers: { origin: 'https://app.wildcrane.ai' },
    })
    assert.equal(health.status, 200)
    assert.equal(health.headers['cache-control'], 'no-store')
    assert.deepEqual(JSON.parse(health.body.toString('utf8')), { ok: true, machine: MACHINE, protocol: 1 })

    // 3. Grant auth & isolation checks.
    const noAuth = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/files/clip.bin` })
    assert.equal(noAuth.status, 403)

    const tampered = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      headers: { authorization: `Bearer ${validGrant.slice(0, -4)}AAAA` },
    })
    assert.equal(tampered.status, 403)

    const expired = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      headers: { authorization: `Bearer ${await fx.sign({ exp: Math.floor(Date.now() / 1000) - 120 })}` },
    })
    assert.equal(expired.status, 403)

    const wrongMachine = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      headers: { authorization: `Bearer ${await fx.sign({ machine: OTHER_MACHINE })}` },
    })
    assert.equal(wrongMachine.status, 403)

    const wrongAccount = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      headers: { authorization: `Bearer ${await fx.sign({ sub: 'acct_other' })}` },
    })
    assert.equal(wrongAccount.status, 403)

    const wrongTask = await httpRequest(port, {
      path: '/v1/tasks/task_other_99/gateway/files/clip.bin',
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(wrongTask.status, 403)

    // 4. Symlink escape, path traversal, and .sync board state files are blocked.
    const symlinkEscape = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/escape.txt`,
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(symlinkEscape.status, 404)

    const traversal = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/%2e%2e/%2e%2e/outside/secret.txt`,
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(traversal.status, 404)

    const boardSyncSecret = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/.sync/private.json`,
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(boardSyncSecret.status, 404)

    const boardNote = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/notes.md`,
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(boardNote.status, 200)
    assert.equal(boardNote.body.toString('utf8'), '# Board Note')

    const ownCard = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/todo/42-demo.md`,
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(ownCard.status, 200)

    // Unreferenced board files, other task cards, and tools root/cross-task outputs are blocked.
    for (const blockedPath of [
      `/v1/tasks/${TASK}/gateway/board/unreferenced.md`,
      `/v1/tasks/${TASK}/gateway/board/todo/99-other.md`,
      `/v1/tasks/${TASK}/gateway/board/.SYNC/private.json`,
      `/v1/tasks/${TASK}/gateway/board/assets/task_0123abcd.json`,
      `/v1/tasks/${TASK}/gateway/board/ASSETS/TASK_0123ABCD.JSON`,
      `/v1/tasks/${TASK}/gateway/tools/root-leak.txt`,
      `/v1/tasks/${TASK}/gateway/tools/99/other.txt`,
    ]) {
      const blockedRes = await httpRequest(port, {
        path: blockedPath,
        headers: { authorization: `Bearer ${validGrant}` },
      })
      assert.equal(blockedRes.status, 404, `expected 404 for ${blockedPath}`)
    }

    const ownTool = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/tools/out.txt`,
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(ownTool.status, 200)
    assert.equal(ownTool.body.toString('utf8'), 'task-42-tool-output')

    // 5. Immutable single-file cache contract, ETag/304, Range/206/416, and sandbox CSP.
    const full = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin?v=${fx.sampleSha}`,
      headers: { origin: 'https://app.wildcrane.ai', authorization: `Bearer ${validGrant}` },
    })
    assert.equal(full.status, 200)
    assert.equal(full.body.toString('utf8'), fx.sampleBytes.toString('utf8'))
    assert.equal(full.headers['cache-control'], 'private, max-age=31536000, immutable')
    assert.equal(full.headers['etag'], `"${fx.sampleSha}"`)
    assert.equal(full.headers['accept-ranges'], 'bytes')
    assert.equal(full.headers['content-security-policy'], "sandbox; default-src 'none'")
    assert.equal(full.headers['x-content-type-options'], 'nosniff')
    assert.equal(full.headers['referrer-policy'], 'no-referrer')
    assert.equal(full.headers['vary'], 'Origin')

    const notModified = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin?v=${fx.sampleSha}`,
      headers: { authorization: `Bearer ${validGrant}`, 'if-none-match': `"${fx.sampleSha}"` },
    })
    assert.equal(notModified.status, 304)
    assert.equal(notModified.body.byteLength, 0)

    const partial = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin?v=${fx.sampleSha}`,
      headers: { authorization: `Bearer ${validGrant}`, range: 'bytes=0-9' },
    })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers['content-range'], `bytes 0-9/${fx.sampleBytes.byteLength}`)
    assert.equal(partial.body.toString('utf8'), '0123456789')

    const badRange = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin?v=${fx.sampleSha}`,
      headers: { authorization: `Bearer ${validGrant}`, range: 'bytes=9999-10000' },
    })
    assert.equal(badRange.status, 416)

    // 6. Sandbox subdomain isolation + /__session partitioned cookie exchange.
    const wrongSandboxSession = await httpRequest(port, {
      method: 'POST',
      path: '/__session',
      host: `${OTHER_SANDBOX}.localhost:${port}`,
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: validGrant }),
    })
    assert.equal(wrongSandboxSession.status, 403)

    const sessionRes = await httpRequest(port, {
      method: 'POST',
      path: '/__session',
      host: `${SANDBOX}.localhost:${port}`,
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: validGrant }),
    })
    assert.equal(sessionRes.status, 204)
    const setCookie = String(sessionRes.headers['set-cookie']?.[0] ?? '')
    assert.match(setCookie, /^wc_preview=.*; Path=\/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=\d+$/)
    const cookiePair = setCookie.split(';', 1)[0]!

    const wrongSandboxGet = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/index.html?v=1`,
      host: `${OTHER_SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(wrongSandboxGet.status, 403)

    const sandboxHtml = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/index.html?v=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(sandboxHtml.status, 200)
    assert.equal(sandboxHtml.headers['cache-control'], 'private, max-age=0, must-revalidate')
    assert.equal(sandboxHtml.headers['vary'], 'Origin')
    const sandboxCsp = String(sandboxHtml.headers['content-security-policy'] ?? '')
    assert.match(sandboxCsp, /(?:^|; )frame-ancestors 'self' https:\/\/app\.wildcrane\.ai https:\/\/cloud\.ai4kanban\.dev http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*(?:;|$)/)
    assert.match(sandboxCsp, /default-src 'none'/)
    assert.match(sandboxCsp, /script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:/)
    assert.match(sandboxCsp, /connect-src 'self' data: blob:/)
    assert.match(sandboxCsp, /(?:^|; )frame-src 'self' blob:(?:;|$)/)
    assert.match(sandboxCsp, /form-action 'none'/)
    assert.match(sandboxHtml.body.toString('utf8'), /<h1>Hi<\/h1>/)

    // 7. Shared loopback file_origin scopes session cookies by task path so multiple tasks never overwrite each other.
    const fileSessionA = await httpRequest(port, {
      method: 'POST',
      path: '/__session',
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: validGrant }),
    })
    assert.equal(fileSessionA.status, 204)
    const fileCookiesA = fileSessionA.headers['set-cookie'] ?? []
    assert.equal(fileCookiesA.length, 2)
    assert.match(fileCookiesA[0]!, new RegExp(`^wc_preview=.*; Path=/v1/tasks/${TASK}/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=\\d+$`))
    assert.match(fileCookiesA[1]!, /^wc_preview=; Path=\/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0$/)
    // Local HTTP origins omit Secure/Partitioned so non-HTTPS dev/browser environments persist the cookie.
    const httpOriginSession = await httpRequest(port, {
      method: 'POST',
      path: '/__session',
      headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: validGrant }),
    })
    assert.equal(httpOriginSession.status, 204)
    const httpOriginCookies = httpOriginSession.headers['set-cookie'] ?? []
    assert.equal(httpOriginCookies.length, 2)
    assert.match(httpOriginCookies[0]!, new RegExp(`^wc_preview=.*; Path=/v1/tasks/${TASK}/; HttpOnly; SameSite=Lax; Max-Age=\\d+$`))
    assert.match(httpOriginCookies[1]!, /^wc_preview=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/)
    const otherGrant = await fx.sign({ task: 'task_gateway_02', task_number: 43, sandbox: OTHER_SANDBOX })
    const multiCookieRead = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      headers: { cookie: `wc_preview=${otherGrant}; ${fileCookiesA[0]!.split(';', 1)[0]!}` },
    })
    assert.equal(multiCookieRead.status, 200)
    assert.equal(multiCookieRead.body.toString('utf8'), fx.sampleBytes.toString('utf8'))

    // 8. Sandbox CSS without project: streams complete bytes (no EOF offset) on both local HTTP and tunnel; <style> project: preserves &.
    const assetsDir = path.join(fx.projectDir, '.akb', 'state', 'assets', '42')
    const plainCss = 'body { color: #111; }\n' + '/* pad */ '.repeat(12_000)
    fs.writeFileSync(path.join(assetsDir, 'plain.css'), plainCss)
    const cssRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/plain.css`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(cssRes.status, 200)
    assert.equal(Number(cssRes.headers['content-length']), Buffer.byteLength(plainCss))
    assert.equal(cssRes.body.toString('utf8'), plainCss)

    fs.writeFileSync(
      path.join(assetsDir, 'styled.html'),
      '<!doctype html><html><head><meta name="wildcrane-preview-canvas" content="800x600"><style>body { background: url("project:raw/bg.png?a=1&b=2"); }</style></head><body><img src="project:raw/bg.png?a=1&amp;b=2"></body></html>',
    )
    const styledRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/styled.html`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(styledRes.status, 200)
    assert.equal(styledRes.headers['x-wildcrane-canvas-size'], '800x600')
    const styledBody = styledRes.body.toString('utf8')
    assert.match(styledBody, /url\("\.\.\/project\/raw\/bg\.png\?a=1&b=2"\)/)
    assert.match(styledBody, /src="\.\.\/project\/raw\/bg\.png\?a=1&amp;b=2"/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    fx.cleanup()
  }
})

test('tunnel session enforces per-stream sliding window backpressure and immediate CANCEL', async () => {
  const fx = await setupFixture()
  const sent: Uint8Array[] = []
  const fakeWs = {
    readyState: WebSocket.OPEN,
    send(data: Uint8Array) { sent.push(new Uint8Array(data)) },
  } as unknown as WebSocket

  const session = attachTunnelSession(fakeWs, { projectDirs: () => [fx.projectDir] })
  try {
    // 1. Open 200 KB file with 64 KB initial window -> must pause after 64 KB until WINDOW_UPDATE.
    session.handleMessage(encodeJsonFrame(1, FRAME_OPEN, {
      method: 'GET',
      project: PROJECT,
      task: TASK,
      task_number: 42,
      scope: 'files',
      path: 'large.bin',
      sandbox: false,
      headers: {},
      window: 65536,
    }))

    await new Promise(resolve => setTimeout(resolve, 60))
    const decoded1 = sent.map(f => decodeFrame(f)!)
    const headersFrame = decoded1.find(f => f.type === FRAME_HEADERS)
    assert.ok(headersFrame)
    assert.equal(decodeJsonPayload<{ status: number }>(headersFrame.payload)?.status, 200)
    const bytesBeforeUpdate = decoded1.filter(f => f.type === FRAME_DATA).reduce((sum, f) => sum + f.payload.byteLength, 0)
    assert.equal(bytesBeforeUpdate, 65536)
    assert.equal(decoded1.some(f => f.type === FRAME_END), false)

    // Replenish window and verify remaining bytes + END arrive.
    session.handleMessage(encodeWindowUpdate(1, 200_000))
    await new Promise(resolve => setTimeout(resolve, 60))
    const decoded2 = sent.map(f => decodeFrame(f)!)
    const totalBytes = decoded2.filter(f => f.type === FRAME_DATA).reduce((sum, f) => sum + f.payload.byteLength, 0)
    assert.equal(totalBytes, 200_000)
    assert.equal(decoded2.some(f => f.type === FRAME_END), true)

    // 2. Open stream 2 with 64 KB window, then CANCEL -> must stop immediately without END.
    sent.length = 0
    session.handleMessage(encodeJsonFrame(2, FRAME_OPEN, {
      method: 'GET',
      project: PROJECT,
      task: TASK,
      task_number: 42,
      scope: 'files',
      path: 'large.bin',
      sandbox: false,
      headers: {},
      window: 65536,
    }))
    await new Promise(resolve => setTimeout(resolve, 40))
    session.handleMessage(encodeFrame(2, FRAME_CANCEL))
    const countAtCancel = sent.length
    session.handleMessage(encodeWindowUpdate(2, 200_000))
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(sent.length, countAtCancel)
    assert.equal(sent.map(f => decodeFrame(f)!).some(f => f.type === FRAME_END), false)
  } finally {
    session.cleanup()
    fx.cleanup()
  }
})

test('sandbox gateway compiles motion previews on demand with root/symlink isolation, dep cache invalidation, and tunnel forwarding', async () => {
  const fx = await setupFixture()
  const assetsDir = path.join(fx.projectDir, '.akb', 'state', 'assets', '42')
  const motionProj = path.join(assetsDir, 'motion-proj')
  const scenesDir = path.join(motionProj, 'scenes')
  const partsDir = path.join(motionProj, 'parts')
  const otherDir = path.join(assetsDir, 'other-dir')
  fs.mkdirSync(scenesDir, { recursive: true })
  fs.mkdirSync(partsDir, { recursive: true })
  fs.mkdirSync(otherDir, { recursive: true })

  const partFile = path.join(partsDir, 'badge.html')
  const badgeHtml = (label: string) => `<!doctype html>
<html><body>
  <div id="badge" data-composition-id="badge" data-start="0" data-duration="1" data-width="1920" data-height="1080">${label}</div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.badge = gsap.timeline({ paused: true }).to('#badge', { opacity: 1, duration: 1 });</script>
</body></html>`
  fs.writeFileSync(partFile, badgeHtml('v1-badge'))
  const entryHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Motion</title></head>
<body>
  <div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="1920" data-height="1080" data-fps="30">
    <div data-composition-id="badge" data-composition-src="../parts/badge.html" data-start="0" data-duration="1"></div>
  </div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.main = gsap.timeline({ paused: true }).to('#root', { opacity: 1, duration: 2 });</script>
</body>
</html>`
  fs.writeFileSync(path.join(scenesDir, 'intro.html'), entryHtml)
  fs.writeFileSync(path.join(motionProj, 'asset.txt'), 'motion-subresource')
  fs.writeFileSync(
    path.join(motionProj, 'broken.html'),
    `<!doctype html><html><body><div data-composition-id="broken" data-root="true" data-duration="1" data-width="1920" data-height="1080"><div data-composition-src="missing.html"></div></div></body></html>`,
  )
  fs.symlinkSync(motionProj, path.join(assetsDir, 'link-root'))

  const server = createFileGatewayServer({
    port: 0,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => fx.publicKeys,
    projectDirs: () => [fx.projectDir],
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  try {
    const validGrant = await fx.sign()
    const sessionRes = await httpRequest(port, {
      method: 'POST',
      path: '/__session',
      host: `${SANDBOX}.localhost:${port}`,
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: validGrant }),
    })
    assert.equal(sessionRes.status, 204)
    const cookiePair = String(sessionRes.headers['set-cookie']?.[0] ?? '').split(';', 1)[0]!

    // 1. Non-sandbox endpoint strictly ignores motion=1 and root (returns raw HTML).
    const nonSandbox = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/scenes/intro.html?motion=1&root=../outside`,
      headers: { authorization: `Bearer ${validGrant}` },
    })
    assert.equal(nonSandbox.status, 200)
    const nonSandboxBody = nonSandbox.body.toString('utf8')
    assert.equal(nonSandboxBody, entryHtml)
    assert.equal(nonSandbox.headers['content-security-policy'], "sandbox; default-src 'none'")

    // 2. Sandbox motion request compiles on demand with strict self CSP and root-relative <base>.
    const compiled1 = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/scenes/intro.html?v=1&motion=1&root=motion-proj`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(compiled1.status, 200, compiled1.body.toString('utf8'))
    const body1 = compiled1.body.toString('utf8')
    assert.match(body1, /data-motion-preview/)
    assert.match(body1, /Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'self'/)
    assert.match(body1, /<base href="\.\.\/">/)
    assert.match(body1, /v1-badge/)
    const etag1 = String(compiled1.headers['etag'] ?? '')
    assert.ok(etag1)

    // 3. Cached hit returns 304 on matching If-None-Match.
    const cached304 = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/scenes/intro.html?v=1&motion=1&root=motion-proj`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair, 'if-none-match': etag1 },
    })
    assert.equal(cached304.status, 304)

    // 4. Editing a nested dependency invalidates renderedCache and produces a new ETag & body.
    const nextTime = new Date(Date.now() + 2000)
    fs.writeFileSync(partFile, badgeHtml('v2-updated-badge'))
    fs.utimesSync(partFile, nextTime, nextTime)
    const compiled2 = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/scenes/intro.html?v=1&motion=1&root=motion-proj`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair, 'if-none-match': etag1 },
    })
    assert.equal(compiled2.status, 200)
    assert.notEqual(compiled2.headers['etag'], etag1)
    assert.match(compiled2.body.toString('utf8'), /v2-updated-badge/)

    // 5. Same-origin sub-resource under <base> loads with the Partitioned session cookie.
    const subRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/asset.txt`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(subRes.status, 200)
    assert.equal(subRes.body.toString('utf8'), 'motion-subresource')

    // 6. Invalid root parameters (traversal, non-ancestor dir, symlink) are rejected with 400.
    for (const badRoot of ['../outside', 'other-dir', 'link-root']) {
      const bad = await httpRequest(port, {
        path: `/v1/tasks/${TASK}/gateway/files/motion-proj/scenes/intro.html?motion=1&root=${encodeURIComponent(badRoot)}`,
        host: `${SANDBOX}.localhost:${port}`,
        headers: { cookie: cookiePair },
      })
      assert.equal(bad.status, 400, `expected 400 for root=${badRoot}`)
    }

    // 7. Compilation failure returns explicit 422 motion_compile_failed (never 500) without leaking local path.
    const brokenRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/broken.html?motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(brokenRes.status, 422)
    const brokenJson = JSON.parse(brokenRes.body.toString('utf8')) as { error: { code: string; message: string } }
    assert.equal(brokenJson.error.code, 'motion_compile_failed')
    assert.equal(brokenJson.error.message.includes(fx.projectDir), false)

    // 7.5. Root single-file motion without explicit root ignores unrelated symlinks in assets/<task>/.
    const rootSingleHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Single</title></head>
<body>
  <div id="solo" data-composition-id="solo" data-root="true" data-start="0" data-duration="1" data-width="1920" data-height="1080" data-fps="30">solo-motion</div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.solo = gsap.timeline({ paused: true }).to('#solo', { opacity: 1, duration: 1 });</script>
</body>
</html>`
    fs.writeFileSync(path.join(assetsDir, 'solo.html'), rootSingleHtml)
    const rootSingleRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/solo.html?motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(rootSingleRes.status, 200, rootSingleRes.body.toString('utf8'))
    const rootSingleBody = rootSingleRes.body.toString('utf8')
    assert.match(rootSingleBody, /solo-motion/)
    assert.match(rootSingleBody, /<base href="\.\/">/)

    // 7.6. Historical ?rev= snapshots preserve scopeRoot, root validation, and <base href> when live HTML/motion files are modified or deleted.
    const stateDir = path.join(fx.projectDir, '.akb', 'state')
    const snapPagePath = path.join(assetsDir, 'rev-page.html')
    const snapPageV1 = '<!doctype html><html><body><h1>Page V1</h1></body></html>'
    const snapPageV1Sha = crypto.createHash('sha256').update(snapPageV1).digest('hex')
    fs.writeFileSync(snapPagePath, snapPageV1)

    const standalonePath = path.join(motionProj, 'standalone.html')
    const standaloneHtml = (label: string) => `<!doctype html>
<html><body>
  <div id="sub" data-composition-id="sub" data-root="true" data-start="0" data-duration="1" data-width="1920" data-height="1080" data-fps="30">${label}</div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.sub = gsap.timeline({ paused: true }).to('#sub', { opacity: 1, duration: 1 });</script>
</body></html>`
    const standaloneV1 = standaloneHtml('standalone-v1')
    fs.writeFileSync(standalonePath, standaloneV1)
    const introPath = path.join(scenesDir, 'intro.html')
    const badgeV2Snap = fs.readFileSync(partFile)
    createReviewSnapshot({
      projectDir: fx.projectDir,
      boardDir: path.join(fx.projectDir, '.akb', 'kanban'),
      stateDir,
      taskNumber: 42,
      rev: 1,
      entries: {
        'files/rev-page.html': {
          kind: 'html',
          source: { sha256: snapPageV1Sha, size: Buffer.byteLength(snapPageV1), content_type: 'text/html' },
          variants: {},
        },
        'files/motion-proj/scenes/intro.html': {
          kind: 'html',
          source: { sha256: crypto.createHash('sha256').update(entryHtml).digest('hex'), size: Buffer.byteLength(entryHtml), content_type: 'text/html' },
          variants: {},
        },
        'files/motion-proj/parts/badge.html': {
          kind: 'html',
          source: { sha256: crypto.createHash('sha256').update(badgeV2Snap).digest('hex'), size: badgeV2Snap.byteLength, content_type: 'text/html' },
          variants: {},
        },
        'files/motion-proj/standalone.html': {
          kind: 'html',
          source: { sha256: crypto.createHash('sha256').update(standaloneV1).digest('hex'), size: Buffer.byteLength(standaloneV1), content_type: 'text/html' },
          variants: {},
        },
      },
      pinned: true,
    })

    // Overwrite live files atomically (new inodes so snapshot copies/hardlinks stay frozen at rev 1).
    const writeAtomic = (target: string, content: string) => {
      const tmp = target + '.next'
      fs.writeFileSync(tmp, content)
      fs.renameSync(tmp, target)
    }
    writeAtomic(snapPagePath, '<!doctype html><html><body><h1>Page V2 Live</h1></body></html>')
    writeAtomic(partFile, badgeHtml('v3-live-badge'))
    writeAtomic(standalonePath, standaloneHtml('standalone-v2-live'))

    const fakeCompiledSha = 'a'.repeat(64)
    const htmlRevModified = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/rev-page.html?rev=1&v=${snapPageV1Sha}`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(htmlRevModified.status, 200)
    assert.equal(htmlRevModified.headers['cache-control'], 'private, max-age=0, must-revalidate')
    assert.match(htmlRevModified.body.toString('utf8'), /Page V1/)

    const motionRevModified = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/scenes/intro.html?rev=1&v=${fakeCompiledSha}&motion=1&root=motion-proj`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(motionRevModified.status, 200, motionRevModified.body.toString('utf8'))
    const motionRevModifiedBody = motionRevModified.body.toString('utf8')
    assert.equal(motionRevModified.headers['cache-control'], 'private, max-age=0, must-revalidate')
    assert.match(motionRevModifiedBody, /v2-updated-badge/)
    assert.match(motionRevModifiedBody, /<base href="\.\.\/">/)

    // Delete live files and confirm ?rev=1 snapshot still resolves scopeRoot, root param, and subfolder <base href>.
    fs.rmSync(snapPagePath)
    fs.rmSync(introPath)
    fs.rmSync(partFile)
    fs.rmSync(standalonePath)

    const htmlRevDeleted = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/rev-page.html?rev=1&v=${snapPageV1Sha}`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(htmlRevDeleted.status, 200)
    assert.match(htmlRevDeleted.body.toString('utf8'), /Page V1/)

    const motionRevDeletedRoot = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/scenes/intro.html?rev=1&v=${fakeCompiledSha}&motion=1&root=motion-proj`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(motionRevDeletedRoot.status, 200, motionRevDeletedRoot.body.toString('utf8'))
    const motionRevDeletedRootBody = motionRevDeletedRoot.body.toString('utf8')
    assert.match(motionRevDeletedRootBody, /v2-updated-badge/)
    assert.match(motionRevDeletedRootBody, /<base href="\.\.\/">/)

    const motionRevDeletedSubfolder = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-proj/standalone.html?rev=1&v=1&motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(motionRevDeletedSubfolder.status, 200, motionRevDeletedSubfolder.body.toString('utf8'))
    const motionRevDeletedSubfolderBody = motionRevDeletedSubfolder.body.toString('utf8')
    assert.match(motionRevDeletedSubfolderBody, /standalone-v1/)
    assert.match(motionRevDeletedSubfolderBody, /<base href="\.\/">/)

    cleanupTaskSnapshots(stateDir, 42)
    // Restore live files for tunnel forwarding check below.
    fs.writeFileSync(introPath, entryHtml)
    fs.writeFileSync(partFile, badgeHtml('v2-updated-badge'))

    // 8. Tunnel session compiles motion when sandbox=true & motion=true, and ignores motion when sandbox=false.
    const sent: Uint8Array[] = []
    const fakeWs = {
      readyState: WebSocket.OPEN,
      send(data: Uint8Array) { sent.push(new Uint8Array(data)) },
    } as unknown as WebSocket
    const session = attachTunnelSession(fakeWs, { projectDirs: () => [fx.projectDir] })
    try {
      session.handleMessage(encodeJsonFrame(10, FRAME_OPEN, {
        method: 'GET',
        project: PROJECT,
        task: TASK,
        task_number: 42,
        scope: 'files',
        path: 'motion-proj/scenes/intro.html',
        sandbox: true,
        motion: true,
        root: 'motion-proj',
        headers: {},
        window: 1024 * 1024,
      }))
      await new Promise(resolve => setTimeout(resolve, 150))
      const frames10 = sent.map(f => decodeFrame(f)!).filter(f => f.streamId === 10)
      const h10 = frames10.find(f => f.type === FRAME_HEADERS)
      assert.ok(h10)
      assert.equal(decodeJsonPayload<{ status: number }>(h10.payload)?.status, 200)
      const html10 = Buffer.concat(frames10.filter(f => f.type === FRAME_DATA).map(f => Buffer.from(f.payload))).toString('utf8')
      assert.match(html10, /data-motion-preview/)
      assert.match(html10, /v2-updated-badge/)
      assert.match(html10, /<base href="\.\.\/">/)

      sent.length = 0
      session.handleMessage(encodeJsonFrame(11, FRAME_OPEN, {
        method: 'GET',
        project: PROJECT,
        task: TASK,
        task_number: 42,
        scope: 'files',
        path: 'motion-proj/scenes/intro.html',
        sandbox: false,
        motion: true,
        root: 'motion-proj',
        headers: {},
        window: 1024 * 1024,
      }))
      await new Promise(resolve => setTimeout(resolve, 60))
      const frames11 = sent.map(f => decodeFrame(f)!).filter(f => f.streamId === 11)
      const html11 = Buffer.concat(frames11.filter(f => f.type === FRAME_DATA).map(f => Buffer.from(f.payload))).toString('utf8')
      assert.equal(html11, entryHtml)
    } finally {
      session.cleanup()
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    fx.cleanup()
  }
})

test('project scope enforces task static reference allowlist, sensitive path blocklist, HTML rewriting, snapshots, and Office PDF states', async () => {
  const fx = await setupFixture()
  const rawDir = path.join(fx.projectDir, 'raw')
  const keysDir = path.join(fx.projectDir, 'keys')
  const todoDir = path.join(fx.projectDir, '.akb', 'kanban', 'todo', '40-media')
  const assetsDir = path.join(fx.projectDir, '.akb', 'state', 'assets', '42')
  const stateDir = path.join(fx.projectDir, '.akb', 'state')
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(keysDir, { recursive: true })
  fs.mkdirSync(todoDir, { recursive: true })
  fs.mkdirSync(path.join(fx.projectDir, '.git'), { recursive: true })
  fs.mkdirSync(path.join(fx.projectDir, '.ssh'), { recursive: true })

  fs.writeFileSync(path.join(rawDir, 'demo.txt'), 'referenced-project-file')
  fs.writeFileSync(path.join(rawDir, 'from-html.txt'), 'referenced-from-html')
  fs.writeFileSync(path.join(rawDir, 'unlisted.txt'), 'should-not-be-readable')
  fs.writeFileSync(path.join(fx.projectDir, '.env'), 'SECRET=1')
  fs.writeFileSync(path.join(fx.projectDir, '.env.local'), 'SECRET=2')
  fs.writeFileSync(path.join(fx.projectDir, '.env.example'), 'EXAMPLE=1')
  fs.writeFileSync(path.join(fx.projectDir, '.git', 'config'), '[core]')
  fs.writeFileSync(path.join(fx.projectDir, '.ssh', 'id_rsa'), 'PRIVATE')
  fs.writeFileSync(path.join(keysDir, 'tls.key'), 'KEY')
  fs.writeFileSync(path.join(keysDir, 'ca.pem'), 'PEM')
  fs.writeFileSync(path.join(fx.projectDir, '.npmrc'), '//registry/:_authToken=x')
  fs.symlinkSync(path.join(rawDir, 'demo.txt'), path.join(rawDir, 'linked.txt'))

  // Card statically references demo.txt, .env.example, linked.txt, and sensitive paths (which must still be blocked).
  fs.rmSync(path.join(fx.projectDir, '.akb', 'kanban', 'todo', '42-demo.md'), { force: true })
  fs.writeFileSync(
    path.join(todoDir, '42-media-test.md'),
    [
      '---',
      'title: Media Test',
      '---',
      '',
      '<Asset src="project:raw/demo.txt" label="Demo" />',
      '<Asset src="project:.env.example" label="Env Example" />',
      '<Asset src="project:.env" label="Env Secret" />',
      '<Asset src="project:.env.local" label="Env Local" />',
      '<Asset src="project:.git/config" label="Git Config" />',
      '<Asset src="project:.ssh/id_rsa" label="SSH Key" />',
      '<Asset src="project:keys/tls.key" label="TLS Key" />',
      '<Asset src="project:keys/ca.pem" label="CA Pem" />',
      '<Asset src="project:.npmrc" label="NPMRC" />',
      '<Asset src="project:raw/linked.txt" label="Symlink" />',
      '<Asset src="project:proj-motion/safe.html" label="Project Safe Motion" />',
      '<Asset src="project:proj-motion/helper.css" label="Project Safe CSS" />',
      '<Asset src="project:proj-motion/leak.html" label="Project Leak Motion" />',
      '<Asset src="project:proj-tsx/ok.tsx" label="Project Safe TSX" />',
      '<Asset src="project:proj-tsx/badge.tsx" label="Project Safe TSX Helper" />',
      '<Asset src="project:proj-tsx/bad-import.tsx" label="Project Bad TSX" />',
      '<Asset src="project:proj-tsx/bad-pem.tsx" label="Project Bad Pem TSX" />',
      '<Asset src="asset:page.html" label="HTML Page" />',
    ].join('\n'),
  )
  const projMotionDir = path.join(fx.projectDir, 'proj-motion')
  const projTsxDir = path.join(fx.projectDir, 'proj-tsx')
  fs.mkdirSync(projMotionDir, { recursive: true })
  fs.mkdirSync(projTsxDir, { recursive: true })
  fs.writeFileSync(path.join(projMotionDir, 'helper.css'), '.ok { color: green; }')
  fs.writeFileSync(path.join(projMotionDir, 'unlisted.css'), '.secret { content: "LEAKED_UNLISTED_CSS"; }')
  fs.writeFileSync(path.join(projMotionDir, 'secret.pem'), 'PRIVATE-PEM-CONTENT')
  fs.writeFileSync(
    path.join(projMotionDir, 'safe.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="helper.css"></head><body><div id="root" data-composition-id="safe" data-root="true" data-start="0" data-width="320" data-height="180" data-duration="1" data-fps="30">ok</div><script>window.__timelines = window.__timelines || {}; window.__timelines.safe = gsap.timeline({ paused: true }).to("#root", { opacity: 1, duration: 1 });</script></body></html>',
  )
  fs.writeFileSync(
    path.join(projMotionDir, 'leak.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="unlisted.css"><link rel="stylesheet" href="secret.pem"></head><body><div id="root" data-composition-id="leak" data-root="true" data-start="0" data-width="320" data-height="180" data-duration="1" data-fps="30">leak</div><script>window.__timelines = window.__timelines || {}; window.__timelines.leak = gsap.timeline({ paused: true }).to("#root", { opacity: 1, duration: 1 });</script></body></html>',
  )
  fs.writeFileSync(path.join(projTsxDir, 'badge.tsx'), 'export function Badge() { return <span>ALLOWED_BADGE</span> }')
  fs.writeFileSync(path.join(projTsxDir, 'secret.tsx'), 'export function Secret() { return <span>LEAKED_TSX_SECRET</span> }')
  fs.writeFileSync(path.join(projTsxDir, 'ca.pem'), 'export const PEM = "LEAKED_PEM"')
  fs.writeFileSync(path.join(projTsxDir, 'ok.tsx'), 'import { Badge } from "./badge"; export default function Ok() { return <div><Badge /></div> }')
  fs.writeFileSync(path.join(projTsxDir, 'bad-import.tsx'), 'import { Secret } from "./secret"; export default function Bad() { return <div><Secret /></div> }')
  fs.writeFileSync(path.join(projTsxDir, 'bad-pem.tsx'), 'import "./ca.pem"; export default function BadPem() { return <div>x</div> }')
  fs.writeFileSync(
    path.join(assetsDir, 'page.html'),
    '<!doctype html><html><body><video src="project:raw/from-html.txt" poster="project:raw/demo.txt"></video></body></html>',
  )
  fs.writeFileSync(path.join(assetsDir, 'report.docx'), Buffer.from('fake-docx-bytes'))

  const server = createFileGatewayServer({
    port: 0,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => fx.publicKeys,
    projectDirs: () => [fx.projectDir],
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  try {
    clearGatewayFileCaches()
    const validGrant = await fx.sign()
    const auth = { authorization: `Bearer ${validGrant}` }

    // 1. Statically referenced project files (from card & HTML) and .env.example succeed.
    const okDemo = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/project/raw/demo.txt`, headers: auth })
    assert.equal(okDemo.status, 200)
    assert.equal(okDemo.body.toString('utf8'), 'referenced-project-file')

    const okHtmlDep = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/project/raw/from-html.txt`, headers: auth })
    assert.equal(okHtmlDep.status, 200)
    assert.equal(okHtmlDep.body.toString('utf8'), 'referenced-from-html')

    const okEnvExample = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/project/.env.example`, headers: auth })
    assert.equal(okEnvExample.status, 200)

    // 2. Unlisted project files, symlinks, and sensitive paths are always rejected with 404.
    for (const blocked of [
      'raw/unlisted.txt',
      'raw/linked.txt',
      '.env',
      '.env.local',
      '.git/config',
      '.akb/kanban/notes.md',
      '.ssh/id_rsa',
      'keys/tls.key',
      'keys/ca.pem',
      '.npmrc',
    ]) {
      const res = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/project/${blocked}`, headers: auth })
      assert.equal(res.status, 404, `expected 404 for blocked project path: ${blocked}`)
    }

    // 3. Sandbox HTML rewrites project: references to same-origin /v1/tasks/{task}/gateway/project/...
    const sessionRes = await httpRequest(port, {
      method: 'POST',
      path: '/__session',
      host: `${SANDBOX}.localhost:${port}`,
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: validGrant }),
    })
    assert.equal(sessionRes.status, 204)
    const cookiePair = String(sessionRes.headers['set-cookie']?.[0] ?? '').split(';', 1)[0]!
    const htmlRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/page.html`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(htmlRes.status, 200)
    const htmlBody = htmlRes.body.toString('utf8')
    const fromHtmlSha = crypto.createHash('sha256').update('referenced-from-html').digest('hex')
    const demoSha = crypto.createHash('sha256').update('referenced-project-file').digest('hex')
    assert.match(htmlBody, new RegExp(`src="\\.\\.\\/project\\/raw\\/from-html\\.txt\\?v=${fromHtmlSha}"`))
    assert.match(htmlBody, new RegExp(`poster="\\.\\.\\/project\\/raw\\/demo\\.txt\\?v=${demoSha}"`))

    // 4. Local zero-copy review snapshot preserves older revision when live file changes.
    createReviewSnapshot({
      projectDir: fx.projectDir,
      boardDir: path.join(fx.projectDir, '.akb', 'kanban'),
      stateDir,
      taskNumber: 42,
      rev: 1,
      entries: {
        'files/clip.bin': {
          kind: 'asset',
          source: { sha256: fx.sampleSha, size: fx.sampleBytes.byteLength, content_type: 'application/octet-stream' },
          variants: {},
        },
      },
      pinned: true,
    })
    // Overwrite live file atomically (new inode so hardlinks/CoW snapshots stay intact).
    const clipPath = path.join(assetsDir, 'clip.bin')
    const tmpClip = clipPath + '.next'
    fs.writeFileSync(tmpClip, 'updated-draft-bytes')
    fs.renameSync(tmpClip, clipPath)

    const liveRes = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/files/clip.bin`, headers: auth })
    assert.equal(liveRes.status, 200)
    assert.equal(liveRes.body.toString('utf8'), 'updated-draft-bytes')

    const snapRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin?rev=1&v=${fx.sampleSha}`,
      headers: auth,
    })
    assert.equal(snapRes.status, 200)
    assert.equal(snapRes.body.toString('utf8'), fx.sampleBytes.toString('utf8'))
    cleanupTaskSnapshots(stateDir, 42)

    // 5. Office ?view=pdf returns 422 preview_unavailable when LibreOffice missing, 503 asset_preparing + Retry-After on slow convert, then 200 PDF cache hit.
    const officeCacheDir = path.join(fx.root, 'office-cache')
    setOfficeCacheTestOverrides({ cacheDir: officeCacheDir, available: false })
    const noOffice = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/files/report.docx?view=pdf`, headers: auth })
    assert.equal(noOffice.status, 422)
    assert.equal(JSON.parse(noOffice.body.toString('utf8')).error.code, 'preview_unavailable')

    setOfficeCacheTestOverrides({
      cacheDir: officeCacheDir,
      available: true,
      syncWaitMs: 30,
      render: async () => {
        await new Promise(resolve => setTimeout(resolve, 90))
        return Buffer.from('%PDF-1.4\n%fake-pdf\n')
      },
    })
    const preparing = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/files/report.docx?view=pdf`, headers: auth })
    assert.equal(preparing.status, 503)
    assert.equal(preparing.headers['retry-after'], '2')
    assert.equal(JSON.parse(preparing.body.toString('utf8')).error.code, 'asset_preparing')

    await new Promise(resolve => setTimeout(resolve, 120))
    const readyPdf = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/files/report.docx?view=pdf`, headers: auth })
    assert.equal(readyPdf.status, 200)
    assert.equal(readyPdf.headers['content-type'], 'application/pdf')
    assert.match(readyPdf.body.toString('utf8'), /^%PDF-1\.4/)

    // 6. Office ?view=pdf enforces source size limit BEFORE reading the file into memory.
    let renderCalled = false
    fs.writeFileSync(path.join(assetsDir, 'oversized.docx'), Buffer.alloc(64, 0x41))
    setOfficeCacheTestOverrides({
      cacheDir: officeCacheDir,
      available: true,
      maxSourceBytes: 32,
      render: async () => {
        renderCalled = true
        return Buffer.from('%PDF-1.4\n')
      },
    })
    const tooLargeOffice = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/files/oversized.docx?view=pdf`, headers: auth })
    assert.equal(tooLargeOffice.status, 413)
    assert.equal(JSON.parse(tooLargeOffice.body.toString('utf8')).error.code, 'payload_too_large')
    assert.equal(renderCalled, false)

    // 7. project: scope blocks ?motion=1&root=. repo-copy DoS, unlisted/sensitive motion refs, and unauthorized TSX imports.
    const projRootDot = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-motion/safe.html?motion=1&root=.`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(projRootDot.status, 400)

    const projMotionOk = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-motion/safe.html?motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(projMotionOk.status, 200, projMotionOk.body.toString('utf8'))
    assert.match(projMotionOk.body.toString('utf8'), /color:\s*green/)

    const projMotionLeak = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-motion/leak.html?motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(projMotionLeak.status, 422)
    assert.equal(projMotionLeak.body.toString('utf8').includes('LEAKED_UNLISTED_CSS'), false)
    assert.equal(projMotionLeak.body.toString('utf8').includes('PRIVATE-PEM-CONTENT'), false)

    const projTsxOk = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-tsx/ok.tsx`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(projTsxOk.status, 200, projTsxOk.body.toString('utf8'))
    assert.match(projTsxOk.body.toString('utf8'), /ALLOWED_BADGE/)

    const projTsxUnlisted = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-tsx/bad-import.tsx`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(projTsxUnlisted.status, 403)
    assert.equal(projTsxUnlisted.body.toString('utf8').includes('LEAKED_TSX_SECRET'), false)

    const projTsxPem = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-tsx/bad-pem.tsx`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: { cookie: cookiePair },
    })
    assert.equal(projTsxPem.status, 403)
    assert.equal(projTsxPem.body.toString('utf8').includes('LEAKED_PEM'), false)
  } finally {
    setOfficeCacheTestOverrides(null)
    clearGatewayFileCaches()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fx.cleanup()
  }
})

test('review snapshot collects directory bundles, HTML/Motion sub-files, pointer sha256, and bundle-files listing', async () => {
  clearGatewayFileCaches()
  const fx = await setupFixture()
  const server = createFileGatewayServer({
    port: 0,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => fx.publicKeys,
    projectDirs: () => [fx.projectDir],
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  try {
    const boardDir = path.join(fx.projectDir, '.akb', 'kanban')
    const stateDir = path.join(fx.projectDir, '.akb', 'state')
    const assetsDir = path.join(stateDir, 'assets', '42')

    fs.mkdirSync(path.join(fx.projectDir, 'raw'), { recursive: true })
    const rawPoster = path.join(fx.projectDir, 'raw', 'poster.png')
    fs.writeFileSync(rawPoster, 'poster-v1')
    const rawPosterSha = crypto.createHash('sha256').update('poster-v1').digest('hex')

    fs.mkdirSync(path.join(assetsDir, 'site', 'css'), { recursive: true })
    fs.writeFileSync(
      path.join(assetsDir, 'site', 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="css/app.css"></head><body><img src="project:raw/poster.png"></body></html>',
    )
    fs.writeFileSync(path.join(assetsDir, 'site', 'css', 'app.css'), 'body{color:red}/*v1*/')
    fs.writeFileSync(path.join(assetsDir, 'site', '.hidden'), 'secret')

    fs.mkdirSync(path.join(assetsDir, 'motion-rev', 'scenes'), { recursive: true })
    fs.writeFileSync(
      path.join(assetsDir, 'motion-rev', 'index.html'),
      `<!doctype html><html><body>
        <div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="1" data-width="1920" data-height="1080" data-fps="30">
          <div data-composition-id="part" data-composition-src="scenes/part.html" data-start="0" data-duration="1"></div>
          <img src="project:raw/poster.png">
        </div>
        <script>window.__timelines = window.__timelines || {}; window.__timelines.main = gsap.timeline({ paused: true }).to('#root', { opacity: 1, duration: 1 });</script>
      </body></html>`,
    )
    fs.writeFileSync(
      path.join(assetsDir, 'motion-rev', 'scenes', 'part.html'),
      `<!doctype html><html><body>
        <div id="part" data-composition-id="part" data-start="0" data-duration="1" data-width="1920" data-height="1080" data-fps="30">PART_V1</div>
        <script>window.__timelines = window.__timelines || {}; window.__timelines.part = gsap.timeline({ paused: true }).to('#part', { opacity: 1, duration: 1 });</script>
      </body></html>`,
    )

    const cardBody = [
      '---',
      'title: Snapshot Rev',
      'status: waiting_review',
      '---',
      '',
      '<Asset bundle="asset:site/" label="Site" />',
      '<Asset src="asset:motion-rev/index.html" frame="motion" label="Motion" />',
    ].join('\n')
    fs.mkdirSync(path.join(boardDir, 'todo'), { recursive: true })
    fs.rmSync(path.join(boardDir, 'todo', '42-demo.md'), { force: true })
    fs.writeFileSync(path.join(boardDir, 'todo', '42-snap.md'), cardBody)

    const entries = collectCardReviewSnapshotEntries({
      projectDir: fx.projectDir,
      boardDir,
      stateDir,
      taskNumber: 42,
      cardPath: 'todo/42-snap.md',
      cardContent: cardBody,
    })
    assert.ok(entries['files/site/index.html'])
    assert.ok(entries['files/site/css/app.css'])
    assert.ok(entries['files/motion-rev/index.html'])
    assert.ok(entries['files/motion-rev/scenes/part.html'])
    assert.ok(entries['project/raw/poster.png'])

    createReviewSnapshot({
      projectDir: fx.projectDir,
      boardDir,
      stateDir,
      taskNumber: 42,
      rev: 3,
      entries,
    })

    // Pointer snapshot for project/ file must record real sha256 digest.
    const ptrJson = JSON.parse(fs.readFileSync(path.join(stateDir, 'snapshots', '42', 'rev-3', 'project', 'raw', 'poster.png.wc-ptr.json'), 'utf8')) as { digest: string }
    assert.equal(ptrJson.digest, rawPosterSha)

    // Delete live Motion sub-composition and modify live CSS after snapshot.
    fs.rmSync(path.join(assetsDir, 'motion-rev', 'scenes', 'part.html'))
    fs.writeFileSync(path.join(assetsDir, 'site', 'css', 'app.css') + '.tmp', 'body{color:blue}/*v2*/')
    fs.renameSync(path.join(assetsDir, 'site', 'css', 'app.css') + '.tmp', path.join(assetsDir, 'site', 'css', 'app.css'))

    const grant = await fx.sign()
    const auth = { authorization: `Bearer ${grant}` }

    // ?rev=3 serves frozen bundle CSS and compiles historical Motion without 422.
    const snapCss = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/files/site/css/app.css?rev=3`, headers: auth })
    assert.equal(snapCss.status, 200)
    assert.equal(snapCss.body.toString('utf8'), 'body{color:red}/*v1*/')

    const snapMotion = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-rev/index.html?motion=1&rev=3`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(snapMotion.status, 200)
    assert.equal(snapMotion.body.toString('utf8').includes('PART_V1'), true)
    assert.equal(snapMotion.body.toString('utf8').includes('../../project/raw/poster.png?rev=3'), true)

    // Pointer snapshot validates against ?v=<sha256> when unchanged.
    const ptrOk = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/raw/poster.png?rev=3&v=${rawPosterSha}`,
      headers: auth,
    })
    assert.equal(ptrOk.status, 200)
    assert.equal(ptrOk.body.toString('utf8'), 'poster-v1')

    // ?view=bundle-files lists safe files (excluding hidden files) and blocks project/sandbox listing.
    const listRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/site?view=bundle-files`,
      headers: auth,
    })
    assert.equal(listRes.status, 200)
    assert.deepEqual(JSON.parse(listRes.body.toString('utf8')), {
      files: ['css/app.css', 'index.html'],
    })

    const listRevRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/motion-rev?view=bundle-files&rev=3`,
      headers: auth,
    })
    assert.equal(listRevRes.status, 200)
    assert.deepEqual(JSON.parse(listRevRes.body.toString('utf8')), {
      files: ['index.html', 'scenes/part.html'],
    })

    const listProject = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/raw?view=bundle-files`,
      headers: auth,
    })
    assert.equal(listProject.status, 400)

    const listSandbox = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/site?view=bundle-files`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(listSandbox.status, 400)

    cleanupTaskSnapshots(stateDir, 42)
  } finally {
    clearGatewayFileCaches()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fx.cleanup()
  }
})

test('blocked board paths cannot bypass via ?rev= snapshots or uppercase segments, and Runner supports DELETE /__session + on-demand key refresh', async () => {
  clearGatewayFileCaches()
  const fx = await setupFixture()
  const boardDir = path.join(fx.projectDir, '.akb', 'kanban')
  const stateDir = path.join(fx.projectDir, '.akb', 'state')

  // 1. localPathOfAsset rejects case-insensitive sensitive board paths.
  for (const sensitive of [
    'board/.sync/private.json',
    'board/.SYNC/private.json',
    'board/.Git/config',
    'board/.AKB/state.json',
    'board/assets/task_0123abcd.json',
    'board/ASSETS/TASK_0123ABCD.JSON',
  ]) {
    assert.throws(
      () => localPathOfAsset({ board: boardDir, number: 42 }, sensitive),
      /board state files/,
      `expected localPathOfAsset to block ${sensitive}`,
    )
  }

  // 2. createReviewSnapshot refuses sensitive board paths (including uppercase).
  createReviewSnapshot({
    projectDir: fx.projectDir,
    boardDir,
    stateDir,
    taskNumber: 42,
    rev: 7,
    entries: {
      'board/.sync/private.json': { source: {} },
      'board/.SYNC/private.json': { source: {} },
      'board/assets/task_0123abcd.json': { source: {} },
      'board/ASSETS/TASK_0123ABCD.JSON': { source: {} },
    },
    pinned: true,
  })
  assert.equal(fs.existsSync(path.join(stateDir, 'snapshots', '42', 'rev-7', 'board', '.sync', 'private.json')), false)
  assert.equal(fs.existsSync(path.join(stateDir, 'snapshots', '42', 'rev-7', 'board', 'assets', 'task_0123abcd.json')), false)

  // Even if sensitive files already exist inside a snapshot directory, ?rev= must reject them.
  const plantedSync = path.join(stateDir, 'snapshots', '42', 'rev-7', 'board', '.sync', 'private.json')
  const plantedAsset = path.join(stateDir, 'snapshots', '42', 'rev-7', 'board', 'assets', 'task_0123abcd.json')
  fs.mkdirSync(path.dirname(plantedSync), { recursive: true })
  fs.mkdirSync(path.dirname(plantedAsset), { recursive: true })
  fs.writeFileSync(plantedSync, '{"leaked":true}')
  fs.writeFileSync(plantedAsset, '{"leaked":true}')

  // 3. Key rotation + debounce cooldown on unknown kid, plus DELETE /__session.
  const seed2 = new Uint8Array(crypto.createHash('sha256').update('runner-gateway-rotated-key-2').digest())
  const key2 = await importEd25519Seed(seed2)
  const seed3 = new Uint8Array(crypto.createHash('sha256').update('runner-gateway-unknown-key-3').digest())
  const key3 = await importEd25519Seed(seed3)
  let currentKeys: Record<string, string> = { ...fx.publicKeys }
  let refreshCount = 0

  const server = createFileGatewayServer({
    port: 0,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => currentKeys,
    refreshPublicKeys: async () => {
      refreshCount++
      currentKeys = { ...currentKeys, k2: key2.publicKeyBase64Url }
      return currentKeys
    },
    keyRefreshCooldownMs: 60_000,
    projectDirs: () => [fx.projectDir],
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  try {
    const validGrant = await fx.sign()
    for (const bypassPath of [
      `/v1/tasks/${TASK}/gateway/board/.sync/private.json?rev=7`,
      `/v1/tasks/${TASK}/gateway/board/.SYNC/private.json?rev=7`,
      `/v1/tasks/${TASK}/gateway/board/assets/task_0123abcd.json?rev=7`,
      `/v1/tasks/${TASK}/gateway/board/ASSETS/TASK_0123ABCD.JSON?rev=7`,
    ]) {
      const res = await httpRequest(port, {
        path: bypassPath,
        headers: { authorization: `Bearer ${validGrant}` },
      })
      assert.equal(res.status, 404, `expected 404 for snapshot bypass ${bypassPath}`)
    }

    // Rotated kid k2 triggers on-demand refresh once and succeeds.
    const rotatedGrant = await signGatewayGrant({
      v: 1,
      kid: 'k2',
      sub: SUBJECT,
      ws: 'ws_1',
      prj: PROJECT,
      task: TASK,
      task_number: 42,
      machine: MACHINE,
      sandbox: SANDBOX,
      scopes: ['files', 'board', 'tools', 'project'],
      exp: Math.floor(Date.now() / 1000) + 3600,
    }, key2.privateKey)
    const rotatedRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      headers: { authorization: `Bearer ${rotatedGrant}` },
    })
    assert.equal(rotatedRes.status, 200)
    assert.equal(refreshCount, 1)

    // Unknown kid k3 during cooldown does not re-trigger refresh and returns 403.
    const unknownGrant = await signGatewayGrant({
      v: 1,
      kid: 'k3',
      sub: SUBJECT,
      ws: 'ws_1',
      prj: PROJECT,
      task: TASK,
      task_number: 42,
      machine: MACHINE,
      sandbox: SANDBOX,
      scopes: ['files'],
      exp: Math.floor(Date.now() / 1000) + 3600,
    }, key3.privateKey)
    const unknownRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      headers: { authorization: `Bearer ${unknownGrant}` },
    })
    assert.equal(unknownRes.status, 403)
    assert.equal(refreshCount, 1)

    // DELETE /__session clears both root and task-scoped preview cookies.
    const preflight = await httpRequest(port, {
      method: 'OPTIONS',
      path: '/__session',
      headers: { origin: 'https://app.wildcrane.ai' },
    })
    assert.equal(preflight.status, 204)
    assert.match(String(preflight.headers['access-control-allow-methods'] ?? ''), /\bDELETE\b/)

    const delSandbox = await httpRequest(port, {
      method: 'DELETE',
      path: '/__session',
      host: `${SANDBOX}.localhost:${port}`,
      headers: { origin: 'https://app.wildcrane.ai' },
    })
    assert.equal(delSandbox.status, 204)
    assert.deepEqual(delSandbox.headers['set-cookie'], [
      'wc_preview=; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0',
    ])

    const delFile = await httpRequest(port, {
      method: 'DELETE',
      path: '/__session',
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ tasks: [TASK, 'task_gateway_02', '../evil'] }),
    })
    assert.equal(delFile.status, 204)
    assert.deepEqual(delFile.headers['set-cookie'], [
      'wc_preview=; Path=/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0',
      `wc_preview=; Path=/v1/tasks/${TASK}/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0`,
      'wc_preview=; Path=/v1/tasks/task_gateway_02/; HttpOnly; SameSite=None; Secure; Partitioned; Max-Age=0',
    ])
  } finally {
    cleanupTaskSnapshots(stateDir, 42)
    clearGatewayFileCaches()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fx.cleanup()
  }
})

test('task fingerprints manifest respects allowlist/isolation and sandbox static subresources get immutable cache on matching ?v=', async () => {
  clearGatewayFileCaches()
  const fx = await setupFixture()
  const assetsDir = path.join(fx.projectDir, '.akb', 'state', 'assets', '42')
  fs.writeFileSync(path.join(fx.projectDir, '.env'), 'SECRET=1')
  fs.writeFileSync(path.join(assetsDir, 'style.css'), 'body { background: url("bg.png"); }')
  fs.writeFileSync(path.join(assetsDir, 'bg.png'), Buffer.from('FAKE-PNG-BYTES'))
  fs.writeFileSync(path.join(assetsDir, 'app.js'), 'console.log("ok")')
  fs.writeFileSync(
    path.join(assetsDir, 'bundle.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><script src="app.js"></script><img src="bg.png"></body></html>',
  )

  const server = createFileGatewayServer({
    port: 0,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => fx.publicKeys,
    projectDirs: () => [fx.projectDir],
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  try {
    const grant = await fx.sign()
    const auth = { authorization: `Bearer ${grant}` }

    // 1. Fingerprints endpoint returns task files & allowlisted board files, never symlinks/secrets/other tasks.
    const fpRes = await httpRequest(port, { path: `/v1/tasks/${TASK}/gateway/fingerprints`, headers: auth })
    assert.equal(fpRes.status, 200)
    assert.equal(fpRes.headers['cache-control'], 'private, max-age=0, must-revalidate')
    const manifest = JSON.parse(fpRes.body.toString('utf8')) as { files: Record<string, string>; sizes: Record<string, number> }
    assert.equal(manifest.files['files/clip.bin'], fx.sampleSha)
    assert.equal(manifest.sizes['files/clip.bin'], fx.sampleBytes.byteLength)
    assert.ok(manifest.files['board/notes.md'])
    assert.equal(manifest.files['files/escape.txt'], undefined)
    assert.equal(manifest.files['project/.env'], undefined)
    assert.equal(manifest.files['board/todo/99-other.md'], undefined)
    assert.equal(manifest.files['board/.sync/private.json'], undefined)

    // ETag 304 revalidation on unchanged fingerprints manifest.
    const fp304 = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/fingerprints`,
      headers: { ...auth, 'if-none-match': String(fpRes.headers.etag) },
    })
    assert.equal(fp304.status, 304)

    // Cross-task and sandbox-host access to /gateway/fingerprints are refused.
    const wrongTaskFp = await httpRequest(port, { path: '/v1/tasks/task_other_99/gateway/fingerprints', headers: auth })
    assert.equal(wrongTaskFp.status, 403)
    const sandboxFp = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/fingerprints`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(sandboxFp.status, 404)

    // 2. Sandbox HTML rewrites static subresources with ?v=<sha256>, and matching ?v= returns immutable in sandbox.
    const htmlRes = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/bundle.html`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(htmlRes.status, 200)
    assert.equal(htmlRes.headers['cache-control'], 'private, max-age=0, must-revalidate')
    const htmlBody = htmlRes.body.toString('utf8')
    const cssMatch = /href="style\.css\?v=([a-f0-9]{64})"/.exec(htmlBody)
    const jsMatch = /src="app\.js\?v=([a-f0-9]{64})"/.exec(htmlBody)
    const imgMatch = /src="bg\.png\?v=([a-f0-9]{64})"/.exec(htmlBody)
    assert.ok(cssMatch && jsMatch && imgMatch, htmlBody)

    const cssImmutable = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/style.css?v=${cssMatch[1]}`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(cssImmutable.status, 200)
    assert.equal(cssImmutable.headers['cache-control'], 'private, max-age=31536000, immutable')
    assert.match(cssImmutable.body.toString('utf8'), new RegExp(`url\\("bg\\.png\\?v=${imgMatch[1]}"\\)`))

    const jsImmutable = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/app.js?v=${jsMatch[1]}`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(jsImmutable.status, 200)
    assert.equal(jsImmutable.headers['cache-control'], 'private, max-age=31536000, immutable')

    // Mismatched ?v= falls back to must-revalidate.
    const jsStale = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/app.js?v=${'0'.repeat(64)}`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(jsStale.status, 200)
    assert.equal(jsStale.headers['cache-control'], 'private, max-age=0, must-revalidate')
  } finally {
    clearGatewayFileCaches()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fx.cleanup()
  }
})

test('board and CoW rev motion allow project: refs safely, snapshot blocks .wc-ptr.json leaks, and rev board bundle-files uses frozen snapshots', async () => {
  clearGatewayFileCaches()
  const fx = await setupFixture()
  const boardDir = path.join(fx.projectDir, '.akb', 'kanban')
  const stateDir = path.join(fx.projectDir, '.akb', 'state')
  const assetsDir = path.join(stateDir, 'assets', '42')
  const rawDir = path.join(fx.projectDir, 'raw')
  const boardMotionDir = path.join(boardDir, 'motion-board')
  const boardDeckDir = path.join(boardDir, 'deck')
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(boardMotionDir, { recursive: true })
  fs.mkdirSync(boardDeckDir, { recursive: true })
  fs.mkdirSync(path.join(assetsDir, 'bundle'), { recursive: true })
  fs.mkdirSync(path.join(assetsDir, 'live-ptr'), { recursive: true })

  const posterBytes = Buffer.from('poster-bytes-v1')
  const posterSha = crypto.createHash('sha256').update(posterBytes).digest('hex')
  const posterPath = path.join(rawDir, 'poster.png')
  fs.writeFileSync(posterPath, posterBytes)
  fs.writeFileSync(path.join(rawDir, 'unlisted.txt'), 'unlisted-secret')
  fs.writeFileSync(path.join(fx.projectDir, '.env'), 'SECRET=1')

  const motionDoc = (id: string, headExtra: string, bodyExtra: string) => `<!doctype html>
<html><head><meta charset="utf-8">${headExtra}</head><body>
  <div id="root" data-composition-id="${id}" data-root="true" data-start="0" data-duration="1" data-width="320" data-height="180" data-fps="30">${bodyExtra}</div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.${id} = gsap.timeline({ paused: true }).to('#root', { opacity: 1, duration: 1 });</script>
</body></html>`

  // Board motion referencing local board CSS and allowlisted project: asset, plus negative cases.
  fs.writeFileSync(path.join(boardMotionDir, 'theme.css'), '.ok { color: teal; }')
  fs.writeFileSync(
    path.join(boardMotionDir, 'ok.html'),
    motionDoc('boardOk', '<link rel="stylesheet" href="theme.css">', '<img src="project:raw/poster.png">'),
  )
  fs.writeFileSync(
    path.join(boardMotionDir, 'bad-env.html'),
    motionDoc('boardEnv', '', '<img src="project:.env">'),
  )
  fs.writeFileSync(
    path.join(boardMotionDir, 'bad-local.html'),
    motionDoc('boardLocal', '<link rel="stylesheet" href="../todo/99-other.md">', '<img src="project:raw/poster.png">'),
  )

  // Board deck bundle and files bundle with large-file pointer simulation.
  const deckBigBytes = Buffer.from('board-deck-large-payload')
  const deckBigSha = crypto.createHash('sha256').update(deckBigBytes).digest('hex')
  const deckBigPath = path.join(boardDeckDir, 'large.bin')
  fs.writeFileSync(path.join(boardDeckDir, 'index.html'), '<!doctype html><html><body>Deck V1</body></html>')
  fs.writeFileSync(path.join(boardDeckDir, 'style.css'), 'body { color: navy; }')
  fs.writeFileSync(deckBigPath, deckBigBytes)

  const filesBigBytes = Buffer.from('files-bundle-large-payload')
  const filesBigSha = crypto.createHash('sha256').update(filesBigBytes).digest('hex')
  const filesBigPath = path.join(assetsDir, 'bundle', 'big.bin')
  fs.writeFileSync(path.join(assetsDir, 'bundle', 'small.txt'), 'small-v1')
  fs.writeFileSync(filesBigPath, filesBigBytes)
  fs.writeFileSync(path.join(assetsDir, 'live-ptr', 'sample.wc-ptr.json'), '{"live":true}')

  // Card references board motion (ok/bad-env/bad-local) and deck bundle.
  fs.writeFileSync(
    path.join(boardDir, 'todo', '42-demo.md'),
    [
      '---',
      'title: Demo 42',
      '---',
      '',
      '<Asset src="../motion-board/ok.html" frame="motion" label="Board Motion" />',
      '<Asset src="../motion-board/bad-env.html" frame="motion" label="Board Motion Env" />',
      '<Asset src="../motion-board/bad-local.html" frame="motion" label="Board Motion Local" />',
      '<Asset bundle="../deck/" label="Board Deck" />',
    ].join('\n'),
  )

  // Build rev 5 snapshot for board deck, files bundle, and simulated CoW project motion.
  createReviewSnapshot({
    projectDir: fx.projectDir,
    boardDir,
    stateDir,
    taskNumber: 42,
    rev: 5,
    entries: {
      'board/deck/index.html': { source: {} },
      'board/deck/style.css': { source: {} },
      'files/bundle/small.txt': { source: {} },
      'project/raw/poster.png': { source: { sha256: posterSha } },
      // Internal metadata entries must be refused by createReviewSnapshot.
      'files/bundle/small.txt.wc-ptr.json': { source: {} },
      'files/.meta.json': { source: {} },
    },
    pinned: true,
  })

  const revDir = path.join(stateDir, 'snapshots', '42', 'rev-5')
  const realFilesBig = fs.realpathSync(filesBigPath)
  const realDeckBig = fs.realpathSync(deckBigPath)
  const realOutsideSecret = fs.realpathSync(path.join(fx.root, 'outside', 'secret.txt'))
  const filesBigStat = fs.statSync(realFilesBig)
  const deckBigStat = fs.statSync(realDeckBig)
  const outsideStat = fs.statSync(realOutsideSecret)

  // Plant valid pointers (simulating >32 MiB files), duplicate pointer, stale/out-of-scope/uppercase pointers,
  // plus CoW-cloned project motion files and another task's card / blocked dir inside snapshot.
  fs.writeFileSync(
    path.join(revDir, 'files', 'bundle', 'big.bin.wc-ptr.json'),
    JSON.stringify({ path: realFilesBig, digest: filesBigSha, size: filesBigStat.size, mtimeMs: filesBigStat.mtimeMs }),
  )
  fs.writeFileSync(
    path.join(revDir, 'files', 'bundle', 'small.txt.wc-ptr.json'),
    JSON.stringify({ path: fs.realpathSync(path.join(assetsDir, 'bundle', 'small.txt')), digest: crypto.createHash('sha256').update('small-v1').digest('hex'), size: 8, mtimeMs: Date.now() }),
  )
  fs.writeFileSync(
    path.join(revDir, 'files', 'bundle', 'stale.bin.wc-ptr.json'),
    JSON.stringify({ path: realFilesBig, digest: '0'.repeat(64), size: filesBigStat.size, mtimeMs: filesBigStat.mtimeMs }),
  )
  fs.writeFileSync(
    path.join(revDir, 'files', 'bundle', 'escape.bin.wc-ptr.json'),
    JSON.stringify({ path: realOutsideSecret, digest: crypto.createHash('sha256').update('top-secret').digest('hex'), size: outsideStat.size, mtimeMs: outsideStat.mtimeMs }),
  )
  fs.writeFileSync(
    path.join(revDir, 'files', 'bundle', 'upper.bin.WC-PTR.JSON'),
    JSON.stringify({ path: realFilesBig, digest: filesBigSha, size: filesBigStat.size, mtimeMs: filesBigStat.mtimeMs }),
  )

  fs.writeFileSync(
    path.join(revDir, 'board', 'deck', 'large.bin.wc-ptr.json'),
    JSON.stringify({ path: realDeckBig, digest: deckBigSha, size: deckBigStat.size, mtimeMs: deckBigStat.mtimeMs }),
  )
  fs.mkdirSync(path.join(revDir, 'board', 'deck', '.sync'), { recursive: true })
  fs.writeFileSync(path.join(revDir, 'board', 'deck', '.sync', 'private.json'), '{"secret":true}')
  fs.mkdirSync(path.join(revDir, 'board', 'todo', '40-group'), { recursive: true })
  fs.writeFileSync(path.join(revDir, 'board', 'todo', '40-group', 'index.html'), '<!doctype html><html><body>Group</body></html>')
  fs.writeFileSync(path.join(revDir, 'board', 'todo', '40-group', '99-other.md'), '---\ntitle: Other 99\n---\nsecret')

  const snapProjMotionDir = path.join(revDir, 'project', 'proj-cow-motion')
  fs.mkdirSync(snapProjMotionDir, { recursive: true })
  fs.writeFileSync(path.join(snapProjMotionDir, 'helper.css'), '.cow { color: purple; }')
  fs.writeFileSync(
    path.join(snapProjMotionDir, 'cow-ok.html'),
    motionDoc('cowOk', '<link rel="stylesheet" href="helper.css">', '<img src="project:raw/poster.png">'),
  )
  fs.writeFileSync(
    path.join(snapProjMotionDir, 'cow-unlisted.html'),
    motionDoc('cowBad', '', '<img src="project:raw/unlisted.txt">'),
  )
  const snapBoardMotionDir = path.join(revDir, 'board', 'motion-board')
  fs.mkdirSync(snapBoardMotionDir, { recursive: true })
  fs.writeFileSync(
    path.join(snapBoardMotionDir, 'snap-unlisted-proj.html'),
    motionDoc('boardRevBad', '', '<img src="project:raw/unlisted.txt">'),
  )

  const server = createFileGatewayServer({
    port: 0,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => fx.publicKeys,
    projectDirs: () => [fx.projectDir],
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  try {
    const grant = await fx.sign()
    const auth = { authorization: `Bearer ${grant}` }

    // 1. scope=board Motion preview compiles allowlisted project: assets while blocking .env and unreferenced board files.
    const boardMotionOk = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/motion-board/ok.html?motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(boardMotionOk.status, 200, boardMotionOk.body.toString('utf8'))
    const boardMotionBody = boardMotionOk.body.toString('utf8')
    assert.match(boardMotionBody, /color:\s*teal/)
    assert.match(boardMotionBody, new RegExp(`\\.\\.\\/\\.\\.\\/project\\/raw\\/poster\\.png\\?v=${posterSha}`))

    const boardMotionEnv = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/motion-board/bad-env.html?motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(boardMotionEnv.status, 422)

    const boardMotionLocal = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/motion-board/bad-local.html?motion=1`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(boardMotionLocal.status, 422)

    const boardMotionUnlistedProj = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/motion-board/snap-unlisted-proj.html?motion=1&rev=5`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(boardMotionUnlistedProj.status, 422)

    // 2. CoW ?rev= scope=project Motion preview compiles snapshot-allowed project: assets and rejects unlisted ones.
    const cowOk = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-cow-motion/cow-ok.html?motion=1&rev=5`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(cowOk.status, 200, cowOk.body.toString('utf8'))
    const cowBody = cowOk.body.toString('utf8')
    assert.match(cowBody, /color:\s*purple/)
    assert.match(cowBody, new RegExp(`\\.\\.\\/\\.\\.\\/project\\/raw\\/poster\\.png\\?rev=5&(?:amp;)?v=${posterSha}`))

    const cowUnlisted = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/project/proj-cow-motion/cow-unlisted.html?motion=1&rev=5`,
      host: `${SANDBOX}.localhost:${port}`,
      headers: auth,
    })
    assert.equal(cowUnlisted.status, 422)

    // 3. Snapshot internals (.wc-ptr.json case-insensitively and .meta.json) cannot be read directly or via helper APIs.
    for (const badSnap of [
      { scope: 'project' as const, relPath: 'raw/poster.png.wc-ptr.json' },
      { scope: 'project' as const, relPath: 'raw/poster.png.WC-PTR.JSON' },
      { scope: 'files' as const, relPath: 'bundle/big.bin.wc-ptr.json' },
      { scope: 'board' as const, relPath: 'deck/large.bin.wc-ptr.json' },
      { scope: 'files' as const, relPath: '.meta.json' },
      { scope: 'files' as const, relPath: 'bundle/.META.JSON' },
    ]) {
      assert.equal(hasSnapshotEntry({ stateDir, taskNumber: 42, rev: 5, ...badSnap }), false)
      assert.equal(await resolveSnapshotEntry({ projectDir: fx.projectDir, stateDir, taskNumber: 42, rev: 5, ...badSnap }), null)
      const res = await httpRequest(port, {
        path: `/v1/tasks/${TASK}/gateway/${badSnap.scope}/${badSnap.relPath}?rev=5`,
        headers: auth,
      })
      assert.equal(res.status, 404, `expected 404 for internal snapshot path ${badSnap.scope}/${badSnap.relPath}`)
    }

    // 4. Snapshot bundle-files restores valid pointers, deduplicates, drops invalid/out-of-scope pointers, and preserves live dir listing.
    const filesBundleRev = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/bundle?view=bundle-files&rev=5`,
      headers: auth,
    })
    assert.equal(filesBundleRev.status, 200)
    assert.deepEqual(JSON.parse(filesBundleRev.body.toString('utf8')), {
      files: ['big.bin', 'small.txt'],
    })

    const livePtrList = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/live-ptr?view=bundle-files`,
      headers: auth,
    })
    assert.equal(livePtrList.status, 200)
    assert.deepEqual(JSON.parse(livePtrList.body.toString('utf8')), {
      files: ['sample.wc-ptr.json'],
    })

    // 5. Removing live board deck reference & files breaks live listing (404), but ?rev=5 still lists frozen files + valid pointers and blocks other cards/todo.
    fs.writeFileSync(path.join(boardDir, 'todo', '42-demo.md'), '---\ntitle: Demo 42\n---\n\nDeck removed.\n')
    fs.rmSync(path.join(boardDeckDir, 'style.css'))
    clearGatewayFileCaches()

    const liveDeckList = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/deck?view=bundle-files`,
      headers: auth,
    })
    assert.equal(liveDeckList.status, 404)

    const revDeckList = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/deck?view=bundle-files&rev=5`,
      headers: auth,
    })
    assert.equal(revDeckList.status, 200, revDeckList.body.toString('utf8'))
    assert.deepEqual(JSON.parse(revDeckList.body.toString('utf8')), {
      files: ['index.html', 'large.bin', 'style.css'],
    })

    const revDeckLarge = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/deck/large.bin?rev=5`,
      headers: auth,
    })
    assert.equal(revDeckLarge.status, 200)
    assert.equal(revDeckLarge.body.toString('utf8'), deckBigBytes.toString('utf8'))

    const revGroupList = await httpRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/board/todo/40-group?view=bundle-files&rev=5`,
      headers: auth,
    })
    assert.equal(revGroupList.status, 200)
    assert.deepEqual(JSON.parse(revGroupList.body.toString('utf8')), {
      files: ['index.html'],
    })

    for (const blockedDir of ['todo', '.archive']) {
      const blockedList = await httpRequest(port, {
        path: `/v1/tasks/${TASK}/gateway/board/${blockedDir}?view=bundle-files&rev=5`,
        headers: auth,
      })
      assert.equal(blockedList.status, 404, `expected 404 for board/${blockedDir}?view=bundle-files&rev=5`)
    }
  } finally {
    cleanupTaskSnapshots(stateDir, 42)
    clearGatewayFileCaches()
    await new Promise<void>(resolve => server.close(() => resolve()))
    fx.cleanup()
  }
})

test('Runner preview-cache warm-up enforces project/raw-video/sensitive limits, warms sandbox HTML/CSS, and degrades silently when disabled', async () => {
  resetPreviewCacheWarmState()
  clearGatewayFileCaches()
  const fx = await setupFixture()
  const assetsDir = path.join(fx.projectDir, '.akb', 'state', 'assets', '42')
  const boardDir = path.join(fx.projectDir, '.akb', 'kanban')
  const stateDir = path.join(fx.projectDir, '.akb', 'state')

  try {
    fs.mkdirSync(path.join(assetsDir, 'site'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(fx.projectDir, '.env'), 'SECRET=1')
    fs.writeFileSync(path.join(fx.projectDir, 'raw', 'poster.png'), 'PNG-POSTER')
    fs.writeFileSync(path.join(fx.projectDir, 'raw', 'footage.mov'), 'RAW-VIDEO-DATA')
    fs.writeFileSync(path.join(assetsDir, 'site', 'style.css'), 'body { background: url("project:raw/poster.png"); }')
    fs.writeFileSync(path.join(assetsDir, 'site', 'data.json'), '{"ok":true}')
    fs.writeFileSync(
      path.join(assetsDir, 'site', 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><img src="project:raw/poster.png"><video src="project:raw/footage.mov"></video></body></html>',
    )
    const cardPath = 'todo/42-demo.md'
    const cardContent = [
      '---',
      'title: Demo 42',
      '---',
      '',
      '<Asset src="asset:site/index.html" bundle="asset:site/" />',
      '<Asset src="project:raw/poster.png" />',
      '<Asset src="project:raw/footage.mov" />',
      '<Asset src="project:.env" />',
      '',
    ].join('\n')
    fs.writeFileSync(path.join(boardDir, cardPath), cardContent)

    // 1. Disabled Cloud R2 returns cleanly with zero blob/manifest uploads.
    let putCalls = 0
    const disabledRes = await warmTaskPreviewCache(
      {
        project: PROJECT,
        projectDir: fx.projectDir,
        boardDir,
        stateDir,
        taskId: TASK,
        taskNumber: 42,
        rev: 3,
        cardPath,
        cardContent,
      },
      undefined,
      {
        checkBlobs: async () => ({ ok: true, value: { enabled: false, upload_token: null, missing: [] } }),
        putBlob: async () => { putCalls++; return { ok: true, value: { stored: true } } },
        putManifest: async () => { putCalls++; return { ok: true, value: { stored: true } } },
      },
    )
    assert.equal(disabledRes.warmed, false)
    assert.equal(disabledRes.reason, 'disabled')
    assert.equal(putCalls, 0)

    // 2. Active warm-up WITHOUT a frozen rev-4 snapshot uploads ONLY latest.json (target='latest', no rev),
    // excludes raw project video and sensitive .env, and records media_native when ffprobe is available.
    resetPreviewCacheWarmState()
    fs.writeFileSync(path.join(assetsDir, 'clip.mp4'), 'FAKE-NATIVE-MP4')
    fs.writeFileSync(path.join(assetsDir, 'prores.mov'), 'FAKE-PRORES-MOV')
    const cardWithMedia = [
      cardContent.trimEnd(),
      '<Asset src="asset:clip.mp4" />',
      '<Asset src="asset:prores.mov" />',
      '',
    ].join('\n')
    fs.writeFileSync(path.join(boardDir, cardPath), cardWithMedia)

    setMediaHlsTestOverrides({
      ffmpegAvailable: true,
      probe: async (realFile, _fp, size, contentType) => ({
        kind: 'video',
        duration: 5,
        size,
        bitrate: 1_000_000,
        width: 1280,
        height: 720,
        codec: realFile.endsWith('.mp4') ? { video: 'h264', audio: 'aac' } : { video: 'prores', audio: 'pcm_s16le' },
        pixFmt: realFile.endsWith('.mp4') ? 'yuv420p' : 'yuv422p10le',
        formatNames: realFile.endsWith('.mp4') ? ['mp4'] : ['mov'],
        nativeCompatible: contentType === 'video/mp4',
        uncompressedAudio: false,
      }),
    })

    const uploadedBlobs = new Map<string, Buffer>()
    const savedManifests: Array<{ manifest: Record<string, unknown>; options?: { rev?: number | null } }> = []
    const warmed = await warmTaskPreviewCache(
      {
        project: PROJECT,
        projectDir: fx.projectDir,
        boardDir,
        stateDir,
        taskId: TASK,
        taskNumber: 42,
        rev: 4,
        cardPath,
        cardContent: cardWithMedia,
      },
      undefined,
      {
        checkBlobs: async (_task, blobs) => ({
          ok: true,
          value: { enabled: true, upload_token: 'tok_test', missing: blobs.map(b => b.sha256) },
        }),
        putBlob: async (sha, _token, payload) => {
          const buf = payload instanceof Uint8Array ? Buffer.from(payload) : fs.readFileSync(payload.filePath)
          uploadedBlobs.set(sha, buf)
          return { ok: true, value: { stored: true, sha256: sha, size: buf.byteLength } }
        },
        putManifest: async (_task, _token, manifest, _signal, options) => {
          savedManifests.push({ manifest, options })
          return { ok: true, value: { stored: true, task: TASK } }
        },
      },
    )
    assert.equal(warmed.warmed, true)
    assert.equal(savedManifests.length, 1, 'must not write rev-4 manifest when frozen snapshot does not exist')
    const manifest = savedManifests[0]!.manifest as {
      target?: string
      rev?: number
      entries: Record<string, { raw?: { sha256: string }; sandbox?: { sha256: string }; media_native?: boolean }>
      bundles?: Record<string, string[]>
      fingerprints?: { files: Record<string, string>; sizes: Record<string, number> }
    }
    assert.equal(manifest.target, 'latest')
    assert.equal(manifest.rev, undefined)
    assert.equal(savedManifests[0]!.options?.rev ?? null, null)
    assert.ok(manifest.entries['files/site/index.html']?.sandbox)
    assert.ok(manifest.entries['files/site/style.css']?.sandbox)
    assert.ok(manifest.entries['files/site/data.json']?.raw)
    assert.ok(manifest.entries['project/raw/poster.png']?.raw)
    assert.equal(manifest.entries['files/clip.mp4']?.media_native, true)
    assert.equal(manifest.entries['files/prores.mov']?.media_native, false)
    // Raw project video and sensitive .env are excluded from preview cache.
    assert.equal(manifest.entries['project/raw/footage.mov'], undefined)
    assert.equal(manifest.entries['project/.env'], undefined)
    assert.deepEqual(manifest.bundles?.['files/site'], ['data.json', 'index.html', 'style.css'])
    assert.ok(manifest.fingerprints?.files['files/site/index.html'])

    // Verify sandbox HTML & CSS contain relative project: paths compatible with /g/{grant} and NO ?rev=.
    const sandboxHtml = uploadedBlobs.get(manifest.entries['files/site/index.html']!.sandbox!.sha256)!.toString('utf8')
    const sandboxCss = uploadedBlobs.get(manifest.entries['files/site/style.css']!.sandbox!.sha256)!.toString('utf8')
    assert.match(sandboxHtml, /\.\.\/\.\.\/project\/raw\/poster\.png\?v=[a-f0-9]{64}/)
    assert.match(sandboxCss, /\.\.\/\.\.\/project\/raw\/poster\.png\?v=[a-f0-9]{64}/)
    assert.equal(sandboxHtml.includes('rev=4'), false)
    assert.equal(sandboxHtml.includes('/v1/tasks/'), false)

    // 3. With a frozen rev-4 snapshot and mutated live disk, warmTaskPreviewCache writes SEPARATE latest & rev-4
    // manifests, compiles rev-4 subresources with ?rev=4 from frozen snapshot only, and deduplicates shared blobs.
    createReviewSnapshot({
      projectDir: fx.projectDir,
      boardDir,
      stateDir,
      taskNumber: 42,
      rev: 4,
      entries: {
        'files/site/index.html': { source: {} },
        'files/site/style.css': { source: {} },
        'files/site/data.json': { source: {} },
        'project/raw/poster.png': { source: {} },
      },
      pinned: true,
    })
    // Mutate live disk after snapshot is frozen.
    fs.writeFileSync(path.join(assetsDir, 'site', 'index.html'), '<!doctype html><html><body>LIVE-V2<link rel="stylesheet" href="./style.css"></body></html>')
    fs.writeFileSync(path.join(assetsDir, 'site', 'style.css'), 'body { color: crimson; }')
    fs.writeFileSync(path.join(assetsDir, 'site', 'v2-only.js'), 'console.log("v2")')
    clearGatewayFileCaches()

    const splitBlobs = new Map<string, Buffer>()
    let splitBlobUploadCount = 0
    let splitCheckCalls = 0
    const splitManifests: Array<{ token: string; manifest: Record<string, unknown>; options?: { rev?: number | null } }> = []
    const warmedSplit = await warmTaskPreviewCache(
      {
        project: PROJECT,
        projectDir: fx.projectDir,
        boardDir,
        stateDir,
        taskId: TASK,
        taskNumber: 42,
        rev: 4,
        cardPath,
        cardContent: cardWithMedia,
      },
      undefined,
      {
        checkBlobs: async (_task, blobs) => {
          splitCheckCalls++
          return {
            ok: true,
            value: { enabled: true, upload_token: 'tok_shared', missing: blobs.map(b => b.sha256) },
          }
        },
        putBlob: async (sha, _token, payload) => {
          splitBlobUploadCount++
          const buf = payload instanceof Uint8Array ? Buffer.from(payload) : fs.readFileSync(payload.filePath)
          assert.equal(splitBlobs.has(sha), false, `shared blob ${sha} must not be uploaded twice`)
          splitBlobs.set(sha, buf)
          return { ok: true, value: { stored: true, sha256: sha, size: buf.byteLength } }
        },
        putManifest: async (_task, token, m, _signal, options) => {
          splitManifests.push({ token, manifest: m, options })
          return { ok: true, value: { stored: true, task: TASK } }
        },
      },
    )
    assert.equal(warmedSplit.warmed, true)
    assert.equal(splitCheckCalls, 1)
    assert.ok(splitBlobUploadCount > 0)
    assert.equal(splitManifests.length, 2)
    assert.equal(splitManifests[0]!.token, 'tok_shared')
    assert.equal(splitManifests[1]!.token, 'tok_shared')

    const latestM = splitManifests[0]!.manifest as {
      target: string; rev?: number; fingerprints?: unknown; bundles?: Record<string, string[]>
      entries: Record<string, { sandbox?: { sha256: string }; raw?: { sha256: string } }>
    }
    const revM = splitManifests[1]!.manifest as {
      target: string; rev?: number; fingerprints?: unknown; bundles?: Record<string, string[]>
      entries: Record<string, { sandbox?: { sha256: string }; raw?: { sha256: string } }>
    }
    assert.equal(latestM.target, 'latest')
    assert.equal(latestM.rev, undefined)
    assert.ok(latestM.fingerprints)
    assert.ok(latestM.entries['files/site/v2-only.js'])
    assert.deepEqual(latestM.bundles?.['files/site'], ['data.json', 'index.html', 'style.css', 'v2-only.js'])
    const latestHtml = splitBlobs.get(latestM.entries['files/site/index.html']!.sandbox!.sha256)!.toString('utf8')
    assert.match(latestHtml, /LIVE-V2/)
    assert.equal(latestHtml.includes('rev=4'), false)

    assert.equal(revM.target, 'rev')
    assert.equal(revM.rev, 4)
    assert.equal(splitManifests[1]!.options?.rev, 4)
    assert.equal(revM.fingerprints, undefined)
    assert.equal(revM.entries['files/site/v2-only.js'], undefined, 'rev-4 must not leak live-only files')
    assert.deepEqual(revM.bundles?.['files/site'], ['data.json', 'index.html', 'style.css'])
    const revHtml = splitBlobs.get(revM.entries['files/site/index.html']!.sandbox!.sha256)!.toString('utf8')
    const revCss = splitBlobs.get(revM.entries['files/site/style.css']!.sandbox!.sha256)!.toString('utf8')
    assert.equal(revHtml.includes('LIVE-V2'), false)
    assert.match(revHtml, /href="\.\/style\.css\?rev=4&(?:amp;)?v=[a-f0-9]{64}"/)
    assert.match(revHtml, /\.\.\/\.\.\/project\/raw\/poster\.png\?rev=4&(?:amp;)?v=[a-f0-9]{64}/)
    assert.match(revCss, /\.\.\/\.\.\/project\/raw\/poster\.png\?rev=4&(?:amp;)?v=[a-f0-9]{64}/)

    // 4. schedulePreviewCacheWarm coalescing preserves pending rev when a later rev=null asset edit arrives.
    stopPreviewCacheWarm()
    schedulePreviewCacheWarm({
      project: PROJECT,
      projectDir: fx.projectDir,
      boardDir,
      stateDir,
      taskId: TASK,
      taskNumber: 42,
      rev: 5,
      cardPath,
      cardContent: 'card-v5',
    })
    schedulePreviewCacheWarm({
      project: PROJECT,
      projectDir: fx.projectDir,
      boardDir,
      stateDir,
      taskId: TASK,
      taskNumber: 42,
      rev: null,
      cardPath,
      cardContent: 'card-v5-live',
    })
    const pending = peekPendingPreviewCacheWarmJob(TASK)
    assert.equal(pending?.rev, 5)
    assert.equal(pending?.revCardContent, 'card-v5')
    assert.equal(pending?.cardContent, 'card-v5-live')
    stopPreviewCacheWarm()
  } finally {
    stopPreviewCacheWarm()
    setMediaHlsTestOverrides(null)
    cleanupTaskSnapshots(stateDir, 42)
    clearGatewayFileCaches()
    resetPreviewCacheWarmState()
    fx.cleanup()
  }
})

test('Runner triggers preview-cache warm-up on in-place asset edits, zero-change task push, and archived card commits', async (t) => {
  stopPreviewCacheWarm()
  resetPreviewCacheWarmState()
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-warm-trigger-')))
  const origEnv = { ...process.env }
  t.after(() => {
    stopPreviewCacheWarm()
    resetPreviewCacheWarmState()
    process.env = origEnv
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  process.env.AI4KANBAN_HOME = process.env.WILDCRANE_HOME = path.join(cwd, 'home')
  process.env.AI4KANBAN_CLOUD_URL = 'http://127.0.0.1:1'
  writeSession({
    version: 1,
    supabaseUrl: cloudEndpoints().supabaseUrl,
    subject: 'test-sub',
    accessToken: 'tok',
    refreshToken: 'ref',
    expiresAt: Date.now() + 3_600_000,
  })

  const taskId = 'task_warmtrigger01'
  const projectId = 'prj_warm01'
  const machineId = '00000000-0000-4000-8000-000000000099'
  const ws = openTaskFolder({ project: projectId, task: taskId, number: 7 }, cwd)
  const cardRel = 'todo/7-demo.md'
  const cardBody = '---\ntitle: Warm Demo\nstatus: implementing\nblocked_by: []\nrelated: []\nquestions: []\n---\n\n<Asset src="asset:hero.png" />\n'
  const assetFile = path.join(cwd, '.akb', 'state', 'assets', '7', 'hero.png')
  fs.mkdirSync(path.dirname(path.join(ws.board, cardRel)), { recursive: true })
  fs.mkdirSync(path.dirname(assetFile), { recursive: true })
  fs.writeFileSync(path.join(ws.board, cardRel), cardBody)
  fs.writeFileSync(assetFile, 'PNG-V1')
  fs.mkdirSync(path.join(ws.board, '.sync'), { recursive: true })
  fs.writeFileSync(path.join(ws.board, '.sync', `${taskId}.json`), JSON.stringify({ task: taskId, number: 7 }))
  fs.writeFileSync(path.join(cwd, '.akb', 'base.json'), JSON.stringify({
    layout: 'workspace',
    project: projectId,
    workspace: 'ws_1',
    head_seq: 10,
    files: { [`projects/${projectId}/${cardRel}`]: { seq: 10, content: cardBody } },
  }))

  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/board/commits')) {
      const body = JSON.parse(String(init?.body)) as { files: Array<{ path: string; content: string | null }> }
      return Response.json({
        head_seq: 11,
        files: body.files.map((f) => ({ path: f.path, seq: 11 })),
      })
    }
    if (String(url).endsWith('/archive-completions')) {
      return Response.json({ receipts: [{ task: taskId, status: 'confirmed' }] })
    }
    return Response.json({ enabled: false, missing: [], upload_token: null })
  })

  // 1. In-place asset edit via pushBoard (card Markdown unchanged -> changes.length === 0) still queues latest warm-up.
  fs.writeFileSync(assetFile, 'PNG-V2')
  const boardWs = { ...ws, task: 'board', cloudTask: null, number: null }
  const res1 = await pushBoard(boardWs, machineId, ['../state/assets/7/hero.png'])
  assert.equal(res1.ok, true)
  assert.equal(res1.changed, false)
  const pending1 = peekPendingPreviewCacheWarmJob(taskId)
  assert.ok(pending1, 'pushBoard with asset path change must schedule warm-up even when card Markdown is unchanged')
  assert.equal(pending1.rev, null)
  assert.equal(pending1.cardPath, cardRel)
  stopPreviewCacheWarm()

  // 2. Task turn push(ws, job) with changes.length === 0 still queues latest warm-up.
  const res2 = await push(ws, { id: '00000000-0000-4000-8000-000000000088', machineId })
  assert.equal(res2.ok, true)
  assert.equal(res2.changed, false)
  const pending2 = peekPendingPreviewCacheWarmJob(taskId)
  assert.ok(pending2, 'push(ws, job) must schedule warm-up even when changes.length === 0')
  assert.equal(pending2.rev, null)
  stopPreviewCacheWarm()

  // 3. Committing a newly archived card under .archive/ schedules warm-up with rev = committed seq.
  const archiveRel = '.archive/7-demo.md'
  const archivedBody = '---\ntitle: Warm Demo\nstatus: done\narchived_at: 2026-12-24T00:00:00Z\nblocked_by: []\nrelated: []\nquestions: []\n---\n\n<Asset src="asset:hero.png" />\n'
  fs.mkdirSync(path.join(ws.board, '.archive'), { recursive: true })
  fs.rmSync(path.join(ws.board, cardRel))
  fs.writeFileSync(path.join(ws.board, archiveRel), archivedBody)
  const res3 = await push(ws, { id: '00000000-0000-4000-8000-000000000089', machineId })
  assert.equal(res3.ok, true)
  assert.equal(res3.changed, true)
  const pending3 = peekPendingPreviewCacheWarmJob(taskId)
  assert.ok(pending3, 'archived card commit must schedule preview-cache warm-up')
  assert.equal(pending3.rev, 11)
  assert.equal(pending3.cardPath, archiveRel)
  stopPreviewCacheWarm()
})

/** Build a deterministic self-signed ECDSA P-256 v3 X.509 cert PEM with DNS SANs for unit tests (zero external tools). */
function buildSelfSignedTestCert(keyPem: string, domains: readonly string[], validDays: number): string {
  const derLen = (len: number): Buffer => {
    if (len < 0x80) return Buffer.from([len])
    const out: number[] = []
    let n = len
    while (n > 0) { out.unshift(n & 0xff); n >>= 8 }
    return Buffer.from([0x80 | out.length, ...out])
  }
  const derTag = (tag: number, buf: Buffer) => Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf])
  const derSeq = (items: Buffer[]) => derTag(0x30, Buffer.concat(items))
  const derSet = (items: Buffer[]) => derTag(0x31, Buffer.concat(items))
  const derOid = (oid: string): Buffer => {
    const p = oid.split('.').map(Number)
    const out = [p[0]! * 40 + p[1]!]
    for (let i = 2; i < p.length; i++) {
      let v = p[i]!
      const enc = [v & 0x7f]
      v >>>= 7
      while (v > 0) { enc.unshift((v & 0x7f) | 0x80); v >>>= 7 }
      out.push(...enc)
    }
    return derTag(0x06, Buffer.from(out))
  }
  const derUtcTime = (d: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0')
    const s = `${String(d.getUTCFullYear()).slice(-2)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
    return derTag(0x17, Buffer.from(s, 'ascii'))
  }
  const privateKey = crypto.createPrivateKey(keyPem)
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer
  const sigAlg = derSeq([derOid('1.2.840.10045.4.3.2')])
  const name = derSeq([derSet([derSeq([derOid('2.5.4.3'), derTag(0x0c, Buffer.from(domains[0]!, 'utf8'))])])])
  const now = new Date(Date.now() - 60_000)
  const end = new Date(Date.now() + validDays * 24 * 60 * 60 * 1000)
  const sanExt = derSeq([
    derOid('2.5.29.17'),
    derTag(0x04, derSeq(domains.map(d => derTag(0x82, Buffer.from(d, 'ascii'))))),
  ])
  const tbs = derSeq([
    derTag(0xa0, Buffer.from([0x02, 0x01, 0x02])), // v3
    Buffer.from([0x02, 0x01, 0x01]), // serial 1
    sigAlg,
    name,
    derSeq([derUtcTime(now), derUtcTime(end)]),
    name,
    spki,
    derTag(0xa3, derSeq([sanExt])),
  ])
  const sig = crypto.sign('sha256', tbs, privateKey)
  const certDer = derSeq([tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]))])
  const b64 = certDer.toString('base64').match(/.{1,64}/g)!.join('\n')
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`
}

function httpsRequest(port: number, options: {
  method?: string
  path: string
  host: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      rejectUnauthorized: false,
      method: options.method ?? 'GET',
      path: options.path,
      headers: {
        host: options.host,
        ...(options.body ? { 'content-length': String(Buffer.byteLength(options.body)) } : {}),
        ...options.headers,
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

test('direct HTTPS gateway enforces private peer IP, single-machine Host, owner-only grant, and path isolation', async () => {
  // 1. Network interface detection prefers physical LAN over virtual bridges and detects Tailscale CGNAT.
  const detected = detectDirectNetworks({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '172.17.0.1/16' }],
    en0: [{ address: '192.168.1.88', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.168.1.88/24' }],
    utun4: [{ address: '100.88.12.34', netmask: '255.192.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.88.12.34/10' }],
    eth1: [{ address: '203.0.113.9', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '203.0.113.9/24' }],
  })
  assert.equal(detected.lanIp, '192.168.1.88')
  assert.equal(detected.tailscaleIp, '100.88.12.34')

  // 2. ECDSA P-256 key/CSR generation and 30-day renewal check.
  const slug = 'm-0123456789abcdef'
  const directDomain = 'lan.wildcraneusercontent.com'
  const domains = directWildcardDomains(slug, directDomain).all
  const keyPem = generateDirectKeyPem()
  const csrPem = createDirectCsrPem(keyPem, domains)
  assert.match(csrPem, /^-----BEGIN CERTIFICATE REQUEST-----/)

  const freshCertPem = buildSelfSignedTestCert(keyPem, domains, 89)
  const freshCheck = isDirectCertUsable(keyPem, freshCertPem, domains)
  assert.equal(freshCheck.usable, true)
  assert.equal(freshCheck.needsRenewal, false)

  const expiringCertPem = buildSelfSignedTestCert(keyPem, domains, 10)
  const expiringCheck = isDirectCertUsable(keyPem, expiringCertPem, domains)
  assert.equal(expiringCheck.usable, true)
  assert.equal(expiringCheck.needsRenewal, true)

  const wrongKeyCheck = isDirectCertUsable(generateDirectKeyPem(), freshCertPem, domains)
  assert.equal(wrongKeyCheck.usable, false)

  // 3. Direct HTTPS gateway runtime security boundaries.
  const fx = await setupFixture()
  let simulatedPeerIp = '192.168.1.25'
  const server = createDirectHttpsGatewayServer({
    port: 0,
    slug,
    directDomain,
    keyPem,
    certPem: freshCertPem,
    identity: () => ({ machine: MACHINE, subject: SUBJECT }),
    publicKeys: () => fx.publicKeys,
    projectDirs: () => [fx.projectDir],
    remoteAddress: () => simulatedPeerIp,
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const lanFileHost = `gw.lan.${slug}.${directDomain}:${port}`
  const tsFileHost = `gw.ts.${slug}.${directDomain}:${port}`
  const lanSandboxHost = `${SANDBOX}.lan.${slug}.${directDomain}:${port}`

  try {
    const ownerGrant = await fx.sign()
    const collabGrant = await fx.sign({ sub: 'acct_collaborator_2', owner: SUBJECT })

    // Public peer IP is rejected before Host/grant logic.
    simulatedPeerIp = '203.0.113.5'
    const publicIpRes = await httpsRequest(port, { path: '/__health', host: lanFileHost })
    assert.equal(publicIpRes.status, 403)

    // RFC1918 LAN peer IP succeeds on /__health.
    simulatedPeerIp = '192.168.1.25'
    const lanHealth = await httpsRequest(port, {
      path: '/__health',
      host: lanFileHost,
      headers: { origin: 'https://app.wildcrane.ai' },
    })
    assert.equal(lanHealth.status, 200)
    assert.equal(lanHealth.headers['access-control-allow-private-network'], 'true')
    assert.equal(JSON.parse(lanHealth.body.toString('utf8')).network, 'lan')

    // Tailscale CGNAT peer IP succeeds on ts host.
    simulatedPeerIp = '100.88.5.9'
    const tsHealth = await httpsRequest(port, { path: '/__health', host: tsFileHost })
    assert.equal(tsHealth.status, 200)
    assert.equal(JSON.parse(tsHealth.body.toString('utf8')).network, 'tailscale')

    // Disallowed Host headers (bare IP, localhost, foreign machine slug) are rejected.
    for (const badHost of [`192.168.1.88:${port}`, `localhost:${port}`, `gw.lan.m-ffffffffffffffff.${directDomain}:${port}`]) {
      const bad = await httpsRequest(port, { path: '/__health', host: badHost })
      assert.equal(bad.status, 403, `expected 403 for host ${badHost}`)
    }

    // Collaborator grant is rejected on direct HTTPS gateway (owner-only defense-in-depth).
    const collabRead = await httpsRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      host: lanFileHost,
      headers: { authorization: `Bearer ${collabGrant}` },
    })
    assert.equal(collabRead.status, 403)

    const collabSession = await httpsRequest(port, {
      method: 'POST',
      path: '/__session',
      host: lanFileHost,
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: collabGrant }),
    })
    assert.equal(collabSession.status, 403)

    // Owner grant works with __Secure-wc_preview cookie on file host and /g/{grant} on sandbox host.
    const sessionRes = await httpsRequest(port, {
      method: 'POST',
      path: '/__session',
      host: lanFileHost,
      headers: { origin: 'https://app.wildcrane.ai', 'content-type': 'application/json' },
      body: JSON.stringify({ grant: ownerGrant }),
    })
    assert.equal(sessionRes.status, 204)
    const setCookies = Array.isArray(sessionRes.headers['set-cookie']) ? sessionRes.headers['set-cookie'] : []
    assert.ok(setCookies.some(c => c.startsWith(`__Secure-wc_preview=${ownerGrant};`) && c.includes('Secure; SameSite=None; Partitioned')))

    const fileRead = await httpsRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/clip.bin`,
      host: lanFileHost,
      headers: { cookie: `__Secure-wc_preview=${ownerGrant}` },
    })
    assert.equal(fileRead.status, 200)
    assert.equal(fileRead.body.toString('utf8'), '0123456789abcdefghijklmnopqrstuvwxyz')

    const sandboxRead = await httpsRequest(port, {
      path: `/g/${ownerGrant}/v1/tasks/${TASK}/gateway/files/index.html`,
      host: lanSandboxHost,
    })
    assert.equal(sandboxRead.status, 200)
    const directSandboxCsp = String(sandboxRead.headers['content-security-policy'] ?? '')
    assert.match(directSandboxCsp, /sandbox allow-scripts allow-same-origin/)
    assert.match(directSandboxCsp, /(?:^|; )frame-ancestors 'self' https:\/\/app\.wildcrane\.ai https:\/\/cloud\.ai4kanban\.dev http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*(?:;|$)/)
    assert.match(directSandboxCsp, /(?:^|; )frame-src 'self' blob:(?:;|$)/)

    // Cross-site LAN/Tailscale file host supports cookie-free `/g/{grant}` for file & HLS routes,
    // while strictly enforcing owner-only, task isolation, and rejecting `/g/{grant}` on `/fingerprints`.
    const pathGrantFile = await httpsRequest(port, {
      path: `/g/${ownerGrant}/v1/tasks/${TASK}/gateway/files/clip.bin`,
      host: lanFileHost,
      headers: { origin: 'https://app.wildcrane.ai' },
    })
    assert.equal(pathGrantFile.status, 200)
    assert.equal(pathGrantFile.body.toString('utf8'), '0123456789abcdefghijklmnopqrstuvwxyz')
    assert.equal(pathGrantFile.headers['content-security-policy'], "sandbox; default-src 'none'")
    assert.equal(pathGrantFile.headers['access-control-allow-origin'], 'https://app.wildcrane.ai')

    const pathGrantTsFile = await httpsRequest(port, {
      path: `/g/${ownerGrant}/v1/tasks/${TASK}/gateway/files/clip.bin`,
      host: tsFileHost,
    })
    assert.equal(pathGrantTsFile.status, 200)

    const pathGrantHlsMissing = await httpsRequest(port, {
      path: `/g/${ownerGrant}/v1/tasks/${TASK}/gateway-hls/files/missing.mp4/index.m3u8`,
      host: lanFileHost,
    })
    // Reaches media lookup (404 asset_not_found), proving `/g/{grant}` auth succeeded for HLS route.
    assert.equal(pathGrantHlsMissing.status, 404)

    const pathGrantCollab = await httpsRequest(port, {
      path: `/g/${collabGrant}/v1/tasks/${TASK}/gateway/files/clip.bin`,
      host: lanFileHost,
    })
    assert.equal(pathGrantCollab.status, 403)

    const pathGrantWrongTask = await httpsRequest(port, {
      path: `/g/${ownerGrant}/v1/tasks/task_other_99/gateway/files/clip.bin`,
      host: lanFileHost,
    })
    assert.equal(pathGrantWrongTask.status, 403)

    const pathGrantFingerprints = await httpsRequest(port, {
      path: `/g/${ownerGrant}/v1/tasks/${TASK}/gateway/fingerprints`,
      host: lanFileHost,
    })
    assert.equal(pathGrantFingerprints.status, 404)

    const bearerFingerprints = await httpsRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/fingerprints`,
      host: lanFileHost,
      headers: { authorization: `Bearer ${ownerGrant}` },
    })
    assert.equal(bearerFingerprints.status, 200)

    // Loopback HTTP file host MUST continue rejecting `/g/{grant}` prefix.
    const loopbackServer = createFileGatewayServer({
      port: 0,
      identity: () => ({ machine: MACHINE, subject: SUBJECT }),
      publicKeys: () => fx.publicKeys,
      projectDirs: () => [fx.projectDir],
    })
    await new Promise<void>(resolve => loopbackServer.listen(0, '127.0.0.1', resolve))
    try {
      const loopbackPort = (loopbackServer.address() as { port: number }).port
      const loopbackPathGrant = await httpRequest(loopbackPort, {
        path: `/g/${ownerGrant}/v1/tasks/${TASK}/gateway/files/clip.bin`,
      })
      assert.equal(loopbackPathGrant.status, 404)
    } finally {
      await new Promise<void>(resolve => loopbackServer.close(() => resolve()))
    }

    // Symlink escape returns 404 (no existence leak) and mismatched sandbox host is blocked with 403.
    const escapeRes = await httpsRequest(port, {
      path: `/v1/tasks/${TASK}/gateway/files/escape.txt`,
      host: lanFileHost,
      headers: { authorization: `Bearer ${ownerGrant}` },
    })
    assert.equal(escapeRes.status, 404)

    const wrongSandboxRes = await httpsRequest(port, {
      path: `/g/${ownerGrant}/v1/tasks/${TASK}/gateway/files/index.html`,
      host: `${OTHER_SANDBOX}.lan.${slug}.${directDomain}:${port}`,
    })
    assert.equal(wrongSandboxRes.status, 403)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    clearGatewayFileCaches()
    fx.cleanup()
  }
})

test('serveDirectHttpsGateway retries bounded EADDRINUSE handoff and reports fatal error when exhausted', async () => {
  const slug = 'm-0123456789abcdef'
  const directDomain = 'lan.wildcraneusercontent.com'
  const domains = directWildcardDomains(slug, directDomain).all
  const keyPem = generateDirectKeyPem()
  const certPem = buildSelfSignedTestCert(keyPem, domains, 30)

  // Occupy an ephemeral port with a blocker server, then release it after 40ms so retry succeeds.
  const blocker = http.createServer()
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
  const port = (blocker.address() as { port: number }).port

  let fatalCount = 0
  const recovered = serveDirectHttpsGateway({
    port,
    host: '127.0.0.1',
    slug,
    directDomain,
    keyPem,
    certPem,
    listenRetryDelaysMs: [30, 60, 120],
    onFatalError: () => { fatalCount++ },
  })
  setTimeout(() => { blocker.close() }, 40)

  try {
    await new Promise<void>((resolve, reject) => {
      if (recovered.listening) return resolve()
      const timer = setTimeout(() => reject(new Error('timed out waiting for EADDRINUSE retry recovery')), 2_000)
      recovered.once('listening', () => { clearTimeout(timer); resolve() })
    })
    assert.equal(recovered.listening, true)
    assert.equal(fatalCount, 0)

    // A second server hitting the still-bound port exhausts retries and triggers onFatalError cleanly.
    let exhaustedCode: string | undefined
    const doomed = serveDirectHttpsGateway({
      port,
      host: '127.0.0.1',
      slug,
      directDomain,
      keyPem,
      certPem,
      listenRetryDelaysMs: [15, 25],
      onFatalError: (err) => { exhaustedCode = err.code },
    })
    await new Promise<void>((resolve, reject) => {
      const started = Date.now()
      const poll = () => {
        if (exhaustedCode !== undefined) return resolve()
        if (Date.now() - started > 2_000) return reject(new Error('timed out waiting for onFatalError'))
        setTimeout(poll, 10)
      }
      poll()
    })
    assert.equal(exhaustedCode, 'EADDRINUSE')
    assert.equal(doomed.listening, false)
    doomed.close()
  } finally {
    recovered.closeAllConnections()
    await new Promise<void>(resolve => recovered.close(() => resolve()))
  }
})
