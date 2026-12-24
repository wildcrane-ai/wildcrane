// Local read-only file gateway on 127.0.0.1:47822 (isolated from settings-link 47821).
// Enforces Host whitelist against DNS rebinding, Ed25519 Grant verification,
// sandbox subdomain isolation (t-{sandbox}.localhost:47822), and strict path safety (#2091).

import type { FileHandle } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'

import { readSession } from '../../cli/src/lib/cloud/session'
import {
  extractGrantsFromRequest,
  GATEWAY_DIRECT_DOMAIN_DEFAULT,
  GATEWAY_DIRECT_PORT,
  GATEWAY_LOCAL_PORT,
  GATEWAY_PROTOCOL,
  gatewaySandboxCsp,
  isAllowedDirectPeerIp,
  isValidGatewayRoot,
  isValidGatewayTaskId,
  parseDirectGatewayHost,
  parseGatewayFingerprintsPath,
  parseGatewayHlsPath,
  parseGatewayPath,
  peekGatewayGrantKid,
  stripGatewayGrantPrefix,
  verifyGatewayGrant,
  type GatewayDirectNetwork,
  type GatewayGrantPayload,
  type GatewayView,
} from '../../shared/gateway-protocol'
import { fetchGatewayKeys } from './api'
import { openGatewayFile } from './gateway-fs'
import { getGatewayKeys } from './gateway-keys'
import { machineId, runnerHome } from './home'

const ALLOWED_ORIGINS = new Set([
  'https://app.wildcrane.ai',
  'https://cloud.ai4kanban.dev',
  'https://wildcrane.ai',
  'https://www.wildcrane.ai',
  'https://ai4kanban.dev',
  'https://www.ai4kanban.dev',
])
const LOCAL_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/
const SANDBOX_HOST_RE = /^(t-[a-z0-9]{20})\.localhost:(\d{1,5})$/
const FRAME_ANCESTORS = 'https://app.wildcrane.ai https://cloud.ai4kanban.dev http://127.0.0.1:* http://localhost:*'
const MAX_SESSION_BODY_BYTES = 16 * 1024
const DEFAULT_KEY_REFRESH_COOLDOWN_MS = 30_000
const DIRECT_LISTEN_RETRY_DELAYS_MS = [200, 500, 1_000, 2_000, 4_000] as const

export interface FileGatewayOptions {
  port?: number
  /** Test overrides for identity, public keys, key refresh, and authorized project directories. */
  identity?: () => { machine: string; subject: string } | null
  publicKeys?: () => Record<string, string>
  refreshPublicKeys?: () => Promise<Record<string, string> | null | void>
  keyRefreshCooldownMs?: number
  projectDirs?: () => string[]
}

export interface DirectHttpsGatewayOptions extends FileGatewayOptions {
  slug: string
  directDomain?: string
  keyPem: string
  certPem: string
  /** Bind host override (defaults to `0.0.0.0`). */
  host?: string
  /** Backoff delays in ms for EADDRINUSE listen retries. */
  listenRetryDelaysMs?: readonly number[]
  /** Called once listen fails fatally (non-EADDRINUSE or retry budget exhausted). */
  onFatalError?: (error: NodeJS.ErrnoException) => void
  /** Test override for peer IP checks. */
  remoteAddress?: (req: IncomingMessage) => string | undefined
}

type ParsedHostInfo =
  | { kind: 'file'; network?: GatewayDirectNetwork }
  | { kind: 'sandbox'; sandbox: string; network?: GatewayDirectNetwork }

function allowedOrigin(origin: string | undefined): string | null {
  if (!origin) return null
  return ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin) ? origin : null
}

function parseAllowedHost(host: string | undefined, expectedPort: number): { kind: 'file' } | { kind: 'sandbox'; sandbox: string } | null {
  if (!host) return null
  if (host === `127.0.0.1:${expectedPort}` || host === `localhost:${expectedPort}`) {
    return { kind: 'file' }
  }
  const match = SANDBOX_HOST_RE.exec(host)
  if (match && Number(match[2]) === expectedPort) {
    return { kind: 'sandbox', sandbox: match[1]! }
  }
  return null
}

function defaultIdentity(): { machine: string; subject: string } | null {
  const session = readSession(runnerHome())
  if (!session?.subject) return null
  return { machine: machineId(session.subject), subject: session.subject }
}

function applyCors(res: ServerResponse, origin: string | null, privateNetwork: boolean): void {
  if (!origin) return
  res.setHeader('access-control-allow-origin', origin)
  res.setHeader('access-control-allow-credentials', 'true')
  res.setHeader(
    'access-control-expose-headers',
    'accept-ranges, content-range, etag, retry-after, x-wildcrane-canvas-size, x-wildcrane-motion-size',
  )
  if (privateNetwork) res.setHeader('access-control-allow-private-network', 'true')
}

function sendJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
  retryAfter?: number,
): void {
  res.setHeader('cache-control', 'private, no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
  if (retryAfter !== undefined) res.setHeader('retry-after', String(retryAfter))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: { code, message, ...extra } }))
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.byteLength
    if (size > maxBytes) return null
    chunks.push(buf)
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

async function defaultRefreshGatewayKeys(): Promise<Record<string, string>> {
  await fetchGatewayKeys().catch(() => {})
  return getGatewayKeys()
}

function createGatewayRequestHandler(
  options: FileGatewayOptions,
  mode:
    | { tls: false; getBoundPort: () => number }
    | {
        tls: true
        slug: string
        directDomain: string
        getBoundPort: () => number
        remoteAddress?: (req: IncomingMessage) => string | undefined
      },
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const getIdentity = options.identity ?? defaultIdentity
  const getKeys = options.publicKeys ?? getGatewayKeys
  const refreshKeys = options.refreshPublicKeys ?? (options.publicKeys ? undefined : defaultRefreshGatewayKeys)
  const keyRefreshCooldownMs = options.keyRefreshCooldownMs ?? DEFAULT_KEY_REFRESH_COOLDOWN_MS
  let lastKeyRefreshAt = 0
  let keyRefreshInFlight: Promise<Record<string, string>> | null = null

  const maybeRefreshKeysForTokens = async (
    tokens: string[],
    currentKeys: Record<string, string>,
  ): Promise<Record<string, string>> => {
    if (!refreshKeys) return currentKeys
    const hasUnknownKid = tokens.some((t) => {
      const kid = peekGatewayGrantKid(t)
      return kid !== null && !Object.hasOwn(currentKeys, kid)
    })
    if (!hasUnknownKid) return currentKeys
    if (keyRefreshInFlight) return keyRefreshInFlight
    const now = Date.now()
    if (now - lastKeyRefreshAt < keyRefreshCooldownMs) return currentKeys
    lastKeyRefreshAt = now
    const pending = Promise.resolve(refreshKeys())
      .then((updated) => (updated && Object.keys(updated).length ? updated : getKeys()))
      .catch(() => getKeys())
      .finally(() => {
        if (keyRefreshInFlight === pending) keyRefreshInFlight = null
      })
    keyRefreshInFlight = pending
    return pending
  }

  return async (req, res) => {
    if (mode.tls) {
      const peerIp = mode.remoteAddress ? mode.remoteAddress(req) : req.socket.remoteAddress
      if (!isAllowedDirectPeerIp(peerIp)) {
        res.setHeader('connection', 'close')
        return sendJsonError(res, 403, 'forbidden', 'Peer IP is not allowed.')
      }
    }

    const boundPort = mode.getBoundPort()
    const hostInfo: ParsedHostInfo | null = mode.tls
      ? parseDirectGatewayHost(req.headers.host, boundPort, mode.slug, mode.directDomain)
      : parseAllowedHost(req.headers.host, boundPort)
    if (!hostInfo) {
      return sendJsonError(res, 403, 'forbidden', 'Host is not allowed.')
    }

    const origin = allowedOrigin(req.headers.origin)
    const pna = req.headers['access-control-request-private-network'] === 'true' || !!origin

    let url: URL
    try {
      url = new URL(req.url ?? '/', `${mode.tls ? 'https' : 'http'}://${req.headers.host}`)
    } catch {
      return sendJsonError(res, 400, 'bad_request', 'Invalid request URL.')
    }

    if (req.method === 'OPTIONS') {
      if (!origin) return void res.writeHead(403).end()
      applyCors(res, origin, true)
      res.setHeader('vary', 'Origin')
      res.setHeader('access-control-allow-methods', 'GET, HEAD, POST, DELETE, OPTIONS')
      res.setHeader('access-control-allow-headers', 'authorization, content-type, range, if-range, if-none-match')
      res.setHeader('access-control-max-age', '600')
      return void res.writeHead(204).end()
    }

    // 1. Fast health probe: GET /__health
    if (url.pathname === '/__health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJsonError(res, 405, 'method_not_allowed', 'Method not allowed.')
      }
      const id = getIdentity()
      applyCors(res, origin, pna)
      res.setHeader('vary', 'Origin')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('referrer-policy', 'no-referrer')
      if (!id) {
        return sendJsonError(res, 503, 'runner_offline', 'Runner is not signed in.')
      }
      const payload = JSON.stringify({
        ok: true,
        machine: id.machine,
        protocol: GATEWAY_PROTOCOL,
        ...(hostInfo.network ? { network: hostInfo.network } : {}),
      })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(req.method === 'HEAD' ? undefined : payload)
      return
    }

    // 2. Partitioned session cookie exchange & logout cleanup: POST/DELETE /__session
    if (url.pathname === '/__session') {
      if (req.method === 'DELETE') {
        if (!origin) {
          return sendJsonError(res, 403, 'forbidden', 'Origin is not allowed.')
        }
        applyCors(res, origin, pna)
        res.setHeader('vary', 'Origin')
        const tasks = new Set<string>()
        const addTask = (value: unknown) => {
          if (typeof value === 'string' && isValidGatewayTaskId(value) && tasks.size < 64) {
            tasks.add(value)
          }
        }
        for (const value of url.searchParams.getAll('task')) addTask(value)
        const body = await readJsonBody(req, MAX_SESSION_BODY_BYTES)
        if (body) {
          addTask(body.task)
          if (Array.isArray(body.tasks)) {
            for (const item of body.tasks) addTask(item)
          }
        }
        const cookies: string[] = []
        if (mode.tls) {
          cookies.push('__Host-wc_preview=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0')
          if (hostInfo.kind === 'file') {
            for (const task of tasks) {
              const taskPath = `/v1/tasks/${encodeURIComponent(task)}/`
              cookies.push(`__Secure-wc_preview=; Path=${taskPath}; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0`)
            }
          }
        } else {
          const secureAttrs = origin.startsWith('https://')
            ? 'HttpOnly; SameSite=None; Secure; Partitioned'
            : 'HttpOnly; SameSite=Lax'
          cookies.push(`wc_preview=; Path=/; ${secureAttrs}; Max-Age=0`)
          if (hostInfo.kind === 'file') {
            for (const task of tasks) {
              const taskPath = `/v1/tasks/${encodeURIComponent(task)}/`
              cookies.push(`wc_preview=; Path=${taskPath}; ${secureAttrs}; Max-Age=0`)
            }
          }
        }
        res.setHeader('cache-control', 'private, no-store')
        res.setHeader('x-content-type-options', 'nosniff')
        res.setHeader('referrer-policy', 'no-referrer')
        res.setHeader('set-cookie', cookies)
        return void res.writeHead(204).end()
      }
      if (req.method !== 'POST') {
        return sendJsonError(res, 405, 'method_not_allowed', 'Method not allowed.')
      }
      if (!origin) {
        return sendJsonError(res, 403, 'forbidden', 'Origin is not allowed.')
      }
      applyCors(res, origin, pna)
      res.setHeader('vary', 'Origin')
      const body = await readJsonBody(req, MAX_SESSION_BODY_BYTES)
      const token = typeof body?.grant === 'string' ? body.grant : ''
      const id = getIdentity()
      if (!id || !token) {
        return sendJsonError(res, 403, 'forbidden', 'Invalid gateway grant.')
      }
      let keys = getKeys()
      let grant = await verifyGatewayGrant(token, keys)
      if (!grant) {
        const refreshed = await maybeRefreshKeysForTokens([token], keys)
        if (refreshed !== keys) {
          keys = refreshed
          grant = await verifyGatewayGrant(token, keys)
        }
      }
      if (!grant
        || grant.machine.toLowerCase() !== id.machine.toLowerCase()
        || (grant.owner ?? grant.sub) !== id.subject
        || (mode.tls && grant.sub !== id.subject)
        || (hostInfo.kind === 'sandbox' && hostInfo.sandbox !== grant.sandbox)) {
        return sendJsonError(res, 403, 'forbidden', 'Gateway grant is invalid or expired.')
      }
      const maxAge = Math.max(0, grant.exp - Math.floor(Date.now() / 1000))
      res.setHeader('cache-control', 'private, no-store')
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('referrer-policy', 'no-referrer')
      if (mode.tls) {
        if (hostInfo.kind === 'sandbox') {
          res.setHeader(
            'set-cookie',
            `__Host-wc_preview=${token}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAge}`,
          )
        } else {
          const taskPath = `/v1/tasks/${encodeURIComponent(grant.task)}/`
          res.setHeader('set-cookie', [
            `__Secure-wc_preview=${token}; Path=${taskPath}; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAge}`,
            '__Host-wc_preview=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0',
          ])
        }
      } else {
        const secureAttrs = origin.startsWith('https://')
          ? 'HttpOnly; SameSite=None; Secure; Partitioned'
          : 'HttpOnly; SameSite=Lax'
        if (hostInfo.kind === 'sandbox') {
          res.setHeader(
            'set-cookie',
            `wc_preview=${token}; Path=/; ${secureAttrs}; Max-Age=${maxAge}`,
          )
        } else {
          const taskPath = `/v1/tasks/${encodeURIComponent(grant.task)}/`
          res.setHeader('set-cookie', [
            `wc_preview=${token}; Path=${taskPath}; ${secureAttrs}; Max-Age=${maxAge}`,
            `wc_preview=; Path=/; ${secureAttrs}; Max-Age=0`,
          ])
        }
      }
      return void res.writeHead(204).end()
    }

    // 3. Read-only task file gateway, fingerprints manifest, & HLS routes:
    // GET / HEAD /v1/tasks/{task}/gateway/fingerprints
    // GET / HEAD /v1/tasks/{task}/gateway/{scope}/{path}
    // GET / HEAD /v1/tasks/{task}/gateway-hls/{scope}/{path}/(index.m3u8|seg-{i}.ts)
    const stripped = hostInfo.kind === 'sandbox' || mode.tls
      ? stripGatewayGrantPrefix(url.pathname)
      : { grant: null, pathname: url.pathname }
    const effectivePathname = stripped.pathname

    const parsedFingerprints = hostInfo.kind === 'file' && !stripped.grant
      ? parseGatewayFingerprintsPath(effectivePathname)
      : null
    const parsedFile = parsedFingerprints ? null : parseGatewayPath(effectivePathname)
    const parsedHls = parsedFingerprints || parsedFile ? null : parseGatewayHlsPath(effectivePathname)
    const parsed = parsedFile ?? parsedHls
    if (!parsed && !parsedFingerprints) {
      applyCors(res, origin, pna)
      return sendJsonError(res, 404, 'asset_not_found', 'Asset path was not found.')
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      applyCors(res, origin, pna)
      return sendJsonError(res, 405, 'method_not_allowed', 'Method not allowed.')
    }

    const targetTask = parsedFingerprints ? parsedFingerprints.task : parsed!.task
    const targetScope = parsedFingerprints ? 'files' : parsed!.scope
    const targetPath = parsedFingerprints ? '__fingerprints' : parsed!.path

    applyCors(res, origin, pna)
    const tokens = stripped.grant
      ? [stripped.grant]
      : extractGrantsFromRequest(req.headers.authorization, req.headers.cookie)?.tokens ?? null
    if (!tokens || tokens.length === 0) {
      res.setHeader('vary', 'Origin, Cookie, Authorization')
      return sendJsonError(res, 403, 'forbidden', 'Missing gateway grant.')
    }
    res.setHeader('vary', 'Origin')

    const id = getIdentity()
    if (!id) {
      return sendJsonError(res, 503, 'runner_offline', 'Runner is not signed in.')
    }
    let keys = getKeys()
    const matchGrant = async (keyMap: Record<string, string>): Promise<GatewayGrantPayload | null> => {
      for (const token of tokens) {
        const candidate = await verifyGatewayGrant(token, keyMap)
        if (candidate
          && candidate.task === targetTask
          && (parsedFingerprints !== null || candidate.scopes.includes(targetScope))
          && candidate.machine.toLowerCase() === id.machine.toLowerCase()
          && (candidate.owner ?? candidate.sub) === id.subject
          && (!mode.tls || candidate.sub === id.subject)
          && (hostInfo.kind !== 'sandbox' || hostInfo.sandbox === candidate.sandbox)) {
          return candidate
        }
      }
      return null
    }
    let grant = await matchGrant(keys)
    if (!grant) {
      const refreshed = await maybeRefreshKeysForTokens(tokens, keys)
      if (refreshed !== keys) {
        keys = refreshed
        grant = await matchGrant(keys)
      }
    }
    if (!grant) {
      return sendJsonError(res, 403, 'forbidden', 'Gateway grant is invalid, expired, or out of scope.')
    }

    let view: GatewayView | undefined
    let seg: number | undefined
    if (parsedFingerprints) {
      view = 'fingerprints'
    } else if (parsedHls) {
      view = parsedHls.view
      if (parsedHls.view === 'hls-segment') seg = parsedHls.seg
    } else {
      const rawView = url.searchParams.get('view')
      if (rawView !== null) {
        if (rawView !== 'media-info' && rawView !== 'pdf' && rawView !== 'bundle-files' && rawView !== 'preview') {
          return sendJsonError(res, 400, 'bad_request', 'Invalid gateway view parameter.')
        }
        view = rawView
      }
    }

    let rev: number | null = null
    const rawRev = url.searchParams.get('rev')
    if (rawRev !== null) {
      if (!/^\d+$/.test(rawRev) || !Number.isSafeInteger(Number(rawRev))) {
        return sendJsonError(res, 400, 'bad_request', 'Invalid revision parameter.')
      }
      rev = Number(rawRev)
    }

    const isSandbox = hostInfo.kind === 'sandbox'
    const motion = isSandbox && !view && url.searchParams.get('motion') === '1'
    const rawRoot = motion ? url.searchParams.get('root') : null
    if (rawRoot !== null && (!isValidGatewayRoot(rawRoot) || ((targetScope === 'project' || targetScope === 'board') && rawRoot === '.'))) {
      return sendJsonError(res, 400, 'bad_request', 'Invalid motion root parameter.')
    }

    const reqAbort = new AbortController()
    const onReqClose = () => { if (!res.writableEnded) reqAbort.abort() }
    req.once('close', onReqClose)

    let resultFile: FileHandle | undefined
    try {
      const result = await openGatewayFile({
        method: req.method,
        project: grant.prj,
        task: targetTask,
        taskNumber: grant.task_number,
        scope: targetScope,
        relPath: targetPath,
        sandbox: isSandbox,
        motion,
        root: rawRoot,
        versionParam: url.searchParams.get('v'),
        view,
        seg,
        rev,
        transport: 'local',
        signal: reqAbort.signal,
        headers: {
          range: typeof req.headers.range === 'string' ? req.headers.range : null,
          'if-range': typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : null,
          'if-none-match': typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : null,
        },
        projectDirs: options.projectDirs,
      })

      if (!result.ok) {
        return sendJsonError(res, result.status, result.code, result.message, undefined, result.retryAfter)
      }
      resultFile = result.file

      for (const [name, value] of Object.entries(result.headers)) {
        res.setHeader(name, value)
      }
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('referrer-policy', 'no-referrer')
      res.setHeader('vary', 'Origin')
      if (hostInfo.kind === 'sandbox') {
        res.setHeader(
          'content-security-policy',
          gatewaySandboxCsp({ isHtml: result.isHtml, frameAncestors: FRAME_ANCESTORS }),
        )
      } else {
        res.setHeader('content-security-policy', "sandbox; default-src 'none'")
      }

      if (!result.hasBody) {
        if (resultFile) {
          await resultFile.close().catch(() => {})
          resultFile = undefined
        }
        res.writeHead(result.status)
        res.end()
        return
      }

      if (result.bytes) {
        if (resultFile) {
          await resultFile.close().catch(() => {})
          resultFile = undefined
        }
        res.writeHead(result.status)
        res.end(result.bytes)
        return
      }

      if (resultFile) {
        const handle = resultFile
        resultFile = undefined
        let onAbort: (() => void) | undefined
        try {
          res.writeHead(result.status)
          const stream = handle.createReadStream(
            result.range
              ? { start: result.range.offset, end: result.range.offset + result.range.length - 1, autoClose: false }
              : { start: 0, autoClose: false },
          )
          onAbort = () => stream.destroy()
          req.once('close', onAbort)
          await pipeline(stream, res)
        } catch {
          // Client disconnected or stream aborted.
        } finally {
          if (onAbort) req.off('close', onAbort)
          await handle.close().catch(() => {})
        }
        return
      }

      res.writeHead(result.status)
      res.end()
    } catch {
      if (resultFile) {
        await resultFile.close().catch(() => {})
        resultFile = undefined
      }
      if (res.headersSent) res.destroy()
      else sendJsonError(res, 500, 'internal_error', 'Failed to read local asset.')
    } finally {
      req.off('close', onReqClose)
    }
  }
}

export function createFileGatewayServer(options: FileGatewayOptions = {}): http.Server {
  const configuredPort = options.port ?? GATEWAY_LOCAL_PORT
  const server = http.createServer()
  const handler = createGatewayRequestHandler(options, {
    tls: false,
    getBoundPort: () => {
      const address = server.address()
      return typeof address === 'object' && address ? address.port : configuredPort
    },
  })
  server.on('request', (req, res) => { void handler(req, res) })
  return server
}

export function serveFileGateway(options: FileGatewayOptions = {}): http.Server {
  const port = options.port ?? GATEWAY_LOCAL_PORT
  const server = createFileGatewayServer(options)
  server.on('error', () => server.close())
  server.listen(port, '127.0.0.1')
  server.unref()
  return server
}

/** Private LAN / Tailscale HTTPS file gateway on independent port 47823 with peer IP & single-machine Host whitelists (#2138). */
export function createDirectHttpsGatewayServer(options: DirectHttpsGatewayOptions): https.Server {
  const configuredPort = options.port ?? GATEWAY_DIRECT_PORT
  const directDomain = options.directDomain ?? GATEWAY_DIRECT_DOMAIN_DEFAULT
  const server = https.createServer({
    key: options.keyPem,
    cert: options.certPem,
    minVersion: 'TLSv1.2',
  })
  if (!options.remoteAddress) {
    server.on('connection', (socket) => {
      const addr = (socket as { remoteAddress?: string }).remoteAddress
      if (!isAllowedDirectPeerIp(addr)) {
        socket.destroy()
      }
    })
  }
  const handler = createGatewayRequestHandler(options, {
    tls: true,
    slug: options.slug,
    directDomain,
    remoteAddress: options.remoteAddress,
    getBoundPort: () => {
      const address = server.address()
      return typeof address === 'object' && address ? address.port : configuredPort
    },
  })
  server.on('request', (req, res) => { void handler(req, res) })
  return server
}

export function serveDirectHttpsGateway(options: DirectHttpsGatewayOptions): https.Server {
  const port = options.port ?? GATEWAY_DIRECT_PORT
  const host = options.host ?? '0.0.0.0'
  const retryDelays = options.listenRetryDelaysMs ?? DIRECT_LISTEN_RETRY_DELAYS_MS
  const server = createDirectHttpsGatewayServer(options)
  let closed = false
  let retryIndex = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  const clearRetryTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const origClose = server.close.bind(server)
  server.close = ((cb?: (err?: Error) => void) => {
    closed = true
    clearRetryTimer()
    if (!server.listening) {
      if (cb) queueMicrotask(() => cb())
      return server
    }
    return origClose(cb)
  }) as typeof server.close

  server.on('listening', () => {
    retryIndex = 0
    clearRetryTimer()
    server.unref()
  })

  server.on('close', () => {
    closed = true
    clearRetryTimer()
  })

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (!closed && err.code === 'EADDRINUSE' && retryIndex < retryDelays.length) {
      const delay = retryDelays[retryIndex++]!
      clearRetryTimer()
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (closed || server.listening) return
        server.listen(port, host)
        server.unref()
      }, delay)
      retryTimer.unref?.()
      return
    }
    closed = true
    clearRetryTimer()
    if (server.listening) origClose()
    options.onFatalError?.(err)
  })

  server.listen(port, host)
  server.unref()
  return server
}

export function updateDirectHttpsGatewayCert(server: https.Server, keyPem: string, certPem: string): void {
  server.setSecureContext({ key: keyPem, cert: certPem })
}
