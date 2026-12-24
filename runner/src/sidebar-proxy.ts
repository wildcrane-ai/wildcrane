import crypto from 'node:crypto'
import fs from 'node:fs'
import type http from 'node:http'
import { Readable } from 'node:stream'

import { cloudEndpoints } from '../../cli/src/lib/cloud/config'
import { accessToken, readSession } from '../../cli/src/lib/cloud/session'
import * as api from './api'
import { machineId } from './home'
import { accountGeneration } from './settings-control'
import type { SettingsContext } from './settings-server'
import { WEB_URL } from './urls'

export interface SidebarEntry {
  bound: boolean
  sidebarUrl: string
  boardUrl?: string
  settingsUrl: string
}

export interface SidebarContextRequest {
  projectDir?: string
  host?: string
}

interface SidebarTicket {
  projectDir: string | null
  host?: string
  until: number
}

interface SidebarSession {
  subject: string | null
  generation: string
  projectDir: string | null
  until: number
}

interface ResolvedBinding {
  signedIn: boolean
  bound: boolean
  project: string | null
  workspaceSlug: string | null
  boardUrl: string | null
}

const TTL_MS = 12 * 3600_000
const MAX_BODY_BYTES = 16 * 1024 * 1024
const random = () => crypto.randomBytes(32).toString('hex')

const FORWARDED_REQ_HEADERS = [
  'accept',
  'content-type',
  'idempotency-key',
  'last-event-id',
  'x-akb-lang',
  'x-wildcrane-pricing-version',
  'x-wildcrane-task',
  'range',
  'if-none-match',
  'if-range',
] as const

const FORWARDED_RES_HEADERS = [
  'content-type',
  'cache-control',
  'etag',
  'content-disposition',
  'content-range',
  'accept-ranges',
  'retry-after',
  'x-request-id',
] as const

function realpathSafe(dir: string): string {
  try { return fs.realpathSync(dir) } catch { return dir }
}

function boardUrlOf(folder: api.Folder): string {
  if (folder.workspace_slug && folder.slug) {
    return `${WEB_URL()}/projects/${encodeURIComponent(folder.workspace_slug)}/${encodeURIComponent(folder.slug)}`
  }
  return `${WEB_URL()}/projects/${encodeURIComponent(folder.project)}`
}

async function resolveBinding(projectDir: string | null): Promise<ResolvedBinding> {
  const session = readSession()
  if (!session) return { signedIn: false, bound: false, project: null, workspaceSlug: null, boardUrl: null }
  const list = await api.listFolders(machineId())
  if (!list.ok) {
    return { signedIn: true, bound: false, project: null, workspaceSlug: null, boardUrl: WEB_URL() }
  }
  const folders = list.value.folders
  const target = projectDir ? realpathSafe(projectDir) : null
  const matched = target
    ? folders.find((f) => {
      const fReal = realpathSafe(f.path)
      return fReal === target || target.startsWith(`${fReal}${process.platform === 'win32' ? '\\' : '/'}`)
    }) ?? null
    : folders[0] ?? null
  if (!matched) {
    return { signedIn: true, bound: !projectDir, project: null, workspaceSlug: null, boardUrl: WEB_URL() }
  }
  return {
    signedIn: true,
    bound: true,
    project: matched.project,
    workspaceSlug: matched.workspace_slug ?? null,
    boardUrl: boardUrlOf(matched),
  }
}

function isStaticWebPath(pathname: string): boolean {
  return pathname === '/embed/sidebar'
    || pathname === '/embed/sidebar/'
    || pathname.startsWith('/assets/')
    || pathname.startsWith('/pdfjs/')
    || pathname.startsWith('/fonts/')
    || pathname.startsWith('/brand/')
    || /^\/(?:favicon[^/]*|manifest[^/]*|icon[^/]*|apple-touch-icon[^/]*)$/.test(pathname)
}

function stripFrameAncestors(csp: string | null): string | null {
  if (!csp) return null
  const kept = csp
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !/^frame-ancestors\b/i.test(part))
  return kept.length ? kept.join('; ') : null
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw Object.assign(new Error('too_large'), { code: 'too_large' })
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function json(res: http.ServerResponse, code: number, value: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

const OFFLINE_FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WildCrane</title>
<style>body{margin:0;padding:24px;font:12.5px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;background:#161618;color:#e4e4e7;display:flex;flex-direction:column;gap:10px}button{height:32px;border:0;border-radius:6px;background:#e55322;color:#fff;font-weight:600;cursor:pointer}</style>
</head>
<body><div>Could not load WildCrane sidebar view.</div><button onclick="location.reload()">Retry</button></body>
</html>`

export function createSidebarProxy(options: {
  origin: () => string
  issueSettingsUrl: (context: SettingsContext) => string
}) {
  const tickets = new Map<string, SidebarTicket>()
  const sessions = new Map<string, SidebarSession>()

  const prune = () => {
    const now = Date.now()
    for (const [k, v] of tickets) if (v.until < now) tickets.delete(k)
    for (const [k, v] of sessions) if (v.until < now) sessions.delete(k)
  }

  async function issueEntry(context: SidebarContextRequest = {}): Promise<SidebarEntry> {
    prune()
    const projectDir = typeof context.projectDir === 'string' && context.projectDir.trim() ? context.projectDir.trim() : null
    const host = typeof context.host === 'string' && context.host.trim() ? context.host.trim() : undefined
    const ticket = random()
    tickets.set(ticket, { projectDir, host, until: Date.now() + TTL_MS })
    const binding = await resolveBinding(projectDir)
    const settingsUrl = options.issueSettingsUrl(projectDir ? { path: projectDir } : {})
    const params = new URLSearchParams()
    if (host) params.set('host', host)
    if (projectDir) params.set('projectDir', projectDir)
    if (binding.project) params.set('project', binding.project)
    if (binding.workspaceSlug) params.set('workspaceSlug', binding.workspaceSlug)
    const qs = params.toString()
    const sidebarUrl = `${options.origin()}/embed/sidebar${qs ? `?${qs}` : ''}#ticket=${ticket}`
    return {
      bound: binding.bound,
      sidebarUrl,
      ...(binding.boardUrl ? { boardUrl: binding.boardUrl } : {}),
      settingsUrl,
    }
  }

  function validateSession(token: string | undefined): SidebarSession | null {
    if (!token) return null
    prune()
    const held = sessions.get(token)
    if (!held || held.until < Date.now()) {
      sessions.delete(token)
      return null
    }
    const current = readSession()
    const generation = accountGeneration()
    if (held.subject !== null) {
      if (current?.subject !== held.subject || generation !== held.generation) {
        sessions.delete(token)
        return null
      }
    } else if (current?.subject) {
      held.subject = current.subject
      held.generation = generation
    }
    return held
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname
    const origin = options.origin()

    if (pathname === '/embed/session' && req.method === 'POST') {
      if (req.headers.origin && req.headers.origin !== origin) return json(res, 403, { error: 'forbidden' }), true
      let body: Record<string, unknown>
      try {
        const raw = await readBody(req, 16_384)
        body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>
      } catch {
        return json(res, 400, { error: 'bad_request' }), true
      }
      prune()
      const ticket = typeof body.ticket === 'string' ? body.ticket : ''
      const entry = tickets.get(ticket)
      if (!entry || entry.until < Date.now()) return json(res, 403, { error: 'expired' }), true
      const projectDir = typeof body.projectDir === 'string' && body.projectDir.trim()
        ? body.projectDir.trim()
        : entry.projectDir
      const current = readSession()
      const token = random()
      sessions.set(token, {
        subject: current?.subject ?? null,
        generation: accountGeneration(),
        projectDir,
        until: Date.now() + TTL_MS,
      })
      const binding = await resolveBinding(projectDir)
      const settingsUrl = options.issueSettingsUrl(projectDir ? { path: projectDir } : {})
      json(res, 200, {
        token,
        signedIn: binding.signedIn,
        bound: binding.bound,
        project: binding.project,
        workspaceSlug: binding.workspaceSlug,
        projectDir,
        boardUrl: binding.boardUrl,
        settingsUrl,
        webUrl: WEB_URL(),
      })
      return true
    }

    if (pathname === '/embed/state' && req.method === 'GET') {
      if (req.headers.origin && req.headers.origin !== origin) return json(res, 403, { error: 'forbidden' }), true
      const token = String(req.headers['x-wildcrane-sidebar'] ?? '')
      const session = validateSession(token)
      if (!session) return json(res, 401, { error: 'expired' }), true
      const queryDir = url.searchParams.get('projectDir')
      if (queryDir !== null) session.projectDir = queryDir.trim() || null
      const binding = await resolveBinding(session.projectDir)
      const settingsUrl = options.issueSettingsUrl(session.projectDir ? { path: session.projectDir } : {})
      json(res, 200, {
        signedIn: binding.signedIn,
        bound: binding.bound,
        project: binding.project,
        workspaceSlug: binding.workspaceSlug,
        projectDir: session.projectDir,
        boardUrl: binding.boardUrl,
        settingsUrl,
        webUrl: WEB_URL(),
      })
      return true
    }

    if (pathname.startsWith('/proxy/api/')) {
      if (req.headers.origin && req.headers.origin !== origin) return json(res, 403, { error: 'forbidden' }), true
      const token = String(req.headers['x-wildcrane-sidebar'] ?? '')
      const session = validateSession(token)
      if (!session || !session.subject) return json(res, 401, { error: 'unauthenticated' }), true
      const upstreamPath = pathname.slice('/proxy/api'.length)
      if (!upstreamPath.startsWith('/v1/') || upstreamPath.includes('..') || /[\r\n]/.test(upstreamPath)) {
        return json(res, 403, { error: 'forbidden' }), true
      }
      const auth = await accessToken()
      if (!auth.ok) return json(res, 401, { error: 'unauthenticated' }), true
      if (readSession()?.subject !== session.subject || accountGeneration() !== session.generation) {
        sessions.delete(token)
        return json(res, 401, { error: 'unauthenticated' }), true
      }
      const method = (req.method ?? 'GET').toUpperCase()
      let body: Buffer | undefined
      if (!['GET', 'HEAD'].includes(method)) {
        try { body = await readBody(req, MAX_BODY_BYTES) }
        catch { return json(res, 413, { error: 'too_large' }), true }
      }
      const headers: Record<string, string> = { authorization: `Bearer ${auth.token}` }
      for (const name of FORWARDED_REQ_HEADERS) {
        const value = req.headers[name]
        if (typeof value === 'string' && value) headers[name] = value
      }
      const controller = new AbortController()
      const onClose = () => controller.abort()
      req.once('close', onClose)
      res.once('close', onClose)
      try {
        const upstream = await fetch(`${cloudEndpoints().api}${upstreamPath}${url.search}`, {
          method,
          headers,
          body: body && body.length ? new Uint8Array(body) : undefined,
          signal: controller.signal,
        })
        const outHeaders: Record<string, string> = { 'cache-control': 'no-store' }
        for (const name of FORWARDED_RES_HEADERS) {
          const value = upstream.headers.get(name)
          if (value) outHeaders[name] = value
        }
        res.writeHead(upstream.status, outHeaders)
        const isStream = (upstream.headers.get('content-type') ?? '').includes('text/event-stream')
        if (isStream) res.flushHeaders()
        if (!upstream.body || method === 'HEAD') {
          res.end()
          return true
        }
        const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
        nodeStream.on('error', () => { if (!res.writableEnded) res.destroy() })
        nodeStream.pipe(res)
      } catch {
        if (!res.headersSent) json(res, 502, { error: { code: 'offline', message: 'Upstream unavailable' } })
        else if (!res.writableEnded) res.destroy()
      } finally {
        req.off('close', onClose)
        res.off('close', onClose)
      }
      return true
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && isStaticWebPath(pathname)) {
      try {
        const upstream = await fetch(`${WEB_URL()}${pathname}${url.search}`, {
          method: req.method,
          headers: { accept: req.headers.accept ?? '*/*' },
          signal: AbortSignal.timeout(15_000),
        })
        const outHeaders: Record<string, string> = {}
        const ct = upstream.headers.get('content-type')
        if (ct) outHeaders['content-type'] = ct
        const cc = upstream.headers.get('cache-control')
        if (cc && pathname.startsWith('/assets/')) outHeaders['cache-control'] = cc
        else outHeaders['cache-control'] = 'no-store'
        const csp = stripFrameAncestors(upstream.headers.get('content-security-policy'))
        if (csp) outHeaders['content-security-policy'] = csp
        res.writeHead(upstream.status, outHeaders)
        if (!upstream.body || req.method === 'HEAD') {
          res.end()
          return true
        }
        const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
        nodeStream.on('error', () => { if (!res.writableEnded) res.destroy() })
        nodeStream.pipe(res)
      } catch {
        if (pathname === '/embed/sidebar' || pathname === '/embed/sidebar/') {
          res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(OFFLINE_FALLBACK_HTML)
        } else {
          res.writeHead(502).end()
        }
      }
      return true
    }

    return false
  }

  return { issueEntry, handle }
}
