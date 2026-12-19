import { assetFileHash } from '../../cli/src/lib/cloud/task-assets-upload'
import { readSession } from '../../cli/src/lib/cloud/session'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { assetHandle } from '../../preview-components/src/internal/asset-store'
import { rangeResponse } from '../../shared/asset-range'
import { machineId, runnerHome } from './home'
import { resolveLocalAsset } from './api'
import { accountGeneration } from './settings-control'

type Registration = { path: string; sha256: string; size: number; fingerprint: string }
type LocalAssetGrant = { sha256: string; size: number; content_type: string; revision?: number }
const TICKET_CACHE_TTL_MS = 60_000
const TICKET_CACHE_LIMIT = 256
const CORS_MAX_AGE_SECONDS = 600
const directory = () => path.join(runnerHome(), 'task-assets')
const fingerprint = (stat: Awaited<ReturnType<typeof lstat>>) => [stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':')

let cachedScope = ''
const ticketCache = new Map<string, { value: LocalAssetGrant; until: number }>()
const inFlight = new Map<string, Promise<LocalAssetGrant | null>>()

export function clearLocalAssetTicketCache(): void {
  cachedScope = ''
  ticketCache.clear()
  inFlight.clear()
}

function currentAccountScope(): { scope: string; machine: string } | null {
  const home = runnerHome()
  const session = readSession(home)
  if (!session) return null
  const machine = machineId(session.subject)
  return {
    machine,
    scope: JSON.stringify([home, session.subject, session.supabaseUrl, accountGeneration(), machine]),
  }
}

async function resolveCachedLocalAsset(handle: string, ticket: string, origin: string): Promise<LocalAssetGrant | null> {
  const account = currentAccountScope()
  if (!account) {
    clearLocalAssetTicketCache()
    return null
  }
  if (cachedScope !== account.scope) {
    clearLocalAssetTicketCache()
    cachedScope = account.scope
  }
  const key = JSON.stringify([account.scope, handle, ticket, origin])
  const now = Date.now()
  const held = ticketCache.get(key)
  if (held) {
    ticketCache.delete(key)
    if (held.until > now) {
      ticketCache.set(key, held)
      return held.value
    }
  }
  const existing = inFlight.get(key)
  if (existing) return existing

  const started = now
  const pending = (async (): Promise<LocalAssetGrant | null> => {
    const grant = await resolveLocalAsset(account.machine, handle, ticket, origin)
    if (!grant.ok) {
      if (grant.code === 'unauthenticated' && cachedScope === account.scope) clearLocalAssetTicketCache()
      return null
    }
    const latest = currentAccountScope()
    if (!latest || latest.scope !== account.scope) {
      if (cachedScope === account.scope) clearLocalAssetTicketCache()
      return null
    }
    const until = started + TICKET_CACHE_TTL_MS
    const finished = Date.now()
    if (cachedScope === account.scope && until > finished) {
      for (const [entryKey, entry] of ticketCache) {
        if (entry.until <= finished) ticketCache.delete(entryKey)
      }
      while (ticketCache.size >= TICKET_CACHE_LIMIT) {
        ticketCache.delete(ticketCache.keys().next().value!)
      }
      ticketCache.set(key, { value: grant.value, until })
    }
    return grant.value
  })().finally(() => {
    if (inFlight.get(key) === pending) inFlight.delete(key)
  })
  inFlight.set(key, pending)
  return pending
}

export async function registerLocalAsset(file: string, sha256: string, size: number) {
  const actual = await realpath(file)
  const stat = await lstat(actual)
  if (!stat.isFile() || stat.size !== size || await assetFileHash(actual) !== sha256
    || fingerprint(stat) !== fingerprint(await lstat(actual))) throw new Error('The local asset changed while it was indexed.')
  const handle = createHash('sha256').update(JSON.stringify([machineId(), actual, sha256])).digest('hex').slice(0,48)
  const dir = directory()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `${handle}.${crypto.randomUUID()}`)
  await writeFile(temp, JSON.stringify({ path: actual, sha256, size, fingerprint: fingerprint(stat) } satisfies Registration), { mode: 0o600 })
  await rename(temp, path.join(dir,handle))
  return handle
}

async function registration(handle: string): Promise<Registration> {
  if (!assetHandle.test(handle)) throw new Error('Invalid local asset handle.')
  return JSON.parse(await readFile(path.join(directory(),handle),'utf8')) as Registration
}

async function openLocalAsset(held: Registration) {
  if (await realpath(held.path) !== held.path) throw new Error('The local asset moved.')
  const file = await open(held.path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || held.fingerprint !== fingerprint(stat)) throw new Error('The local asset changed.')
    return file
  } catch (error) { await file.close(); throw error }
}

export async function localAssetSource(handle: string, sha256: string) {
  const held = await registration(handle)
  if (held.sha256 !== sha256) throw new Error('The local asset no longer matches.')
  const file = await openLocalAsset(held)
  await file.close()
  return held.path
}

export async function serveLocalAsset(req: IncomingMessage, res: ServerResponse, handle: string, ticket: string) {
  const origin = req.headers.origin
  if (!origin || !assetHandle.test(handle) || !assetHandle.test(ticket)) return void res.writeHead(403).end()
  const grant = await resolveCachedLocalAsset(handle, ticket, origin)
  if (!grant) return void res.writeHead(403).end()
  const revision = new URL(req.url ?? '/', 'http://localhost').searchParams.get('rev')
  if (grant.revision !== undefined && revision !== String(grant.revision)) return void res.writeHead(403).end()
  res.setHeader('vary','Origin')
  res.setHeader('access-control-allow-origin',origin)
  res.setHeader('access-control-allow-methods','GET, HEAD, OPTIONS')
  res.setHeader('access-control-allow-headers','range, if-range, if-none-match')
  res.setHeader('access-control-allow-private-network','true')
  res.setHeader('access-control-expose-headers','accept-ranges, content-range, etag')
  if (req.method === 'OPTIONS') {
    res.setHeader('access-control-max-age', String(CORS_MAX_AGE_SECONDS))
    return void res.writeHead(204).end()
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end()
  try {
    const held = await registration(handle)
    const { sha256, size, content_type } = grant
    if (sha256 !== held.sha256 || size !== held.size) return void res.writeHead(404).end()
    const file = await openLocalAsset(held)
    try {
      const headers = new Headers()
      for (const name of ['range','if-range','if-none-match']) {
        const value = req.headers[name]
        if (typeof value === 'string') headers.set(name,value)
      }
      const response = rangeResponse(req.method, headers, size, `"${sha256}"`, content_type)
      response.headers.set('content-security-policy', "sandbox; default-src 'none'")
      response.headers.forEach((value, name) => res.setHeader(name,value))
      res.writeHead(response.status)
      if (!response.body || !size) res.end()
      else {
        const range = response.range
        await pipeline(file.createReadStream(range ? { start:range.offset,end:range.offset+range.length-1,autoClose:false } : { autoClose:false }),res)
      }
    } finally { await file.close() }
  } catch {
    if (res.headersSent) res.destroy()
    else res.writeHead(404).end()
  }
}
