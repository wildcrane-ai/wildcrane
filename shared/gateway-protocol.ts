// Shared wire protocol, Ed25519 grant verification, and path/header rules
// for the Runner local file gateway and Cloud streaming tunnel (#2091).

export const GATEWAY_LOCAL_PORT = 47822
export const GATEWAY_DIRECT_PORT = 47823
export const GATEWAY_DIRECT_DOMAIN_DEFAULT = 'lan.wildcraneusercontent.com'
export const GATEWAY_PROTOCOL = 1
export const GATEWAY_GRANT_TTL_SECONDS = 3600

export const TUNNEL_INITIAL_WINDOW = 4 * 1024 * 1024
export const TUNNEL_CHUNK_SIZE = 64 * 1024
export const TUNNEL_FIRST_BYTE_TIMEOUT_MS = 10_000
export const TUNNEL_PDF_FIRST_BYTE_TIMEOUT_MS = 15_000
export const TUNNEL_HLS_SEGMENT_FIRST_BYTE_TIMEOUT_MS = 25_000
export const TUNNEL_FRAME_HEADER_BYTES = 9
export const TUNNEL_COMPRESS_MIN_BYTES = 1024

export const FRAME_OPEN = 0x01
export const FRAME_HEADERS = 0x02
export const FRAME_DATA = 0x03
export const FRAME_WINDOW_UPDATE = 0x04
export const FRAME_END = 0x05
export const FRAME_CANCEL = 0x06
export const FRAME_ERROR = 0x07

export type TunnelFrameType =
  | typeof FRAME_OPEN
  | typeof FRAME_HEADERS
  | typeof FRAME_DATA
  | typeof FRAME_WINDOW_UPDATE
  | typeof FRAME_END
  | typeof FRAME_CANCEL
  | typeof FRAME_ERROR

export interface TunnelFrame {
  streamId: number
  type: TunnelFrameType
  payload: Uint8Array
}

export const GATEWAY_SCOPES = ['files', 'board', 'tools', 'project'] as const
export type GatewayScope = (typeof GATEWAY_SCOPES)[number]

export const GATEWAY_IMAGE_PREVIEW_MIN_BYTES = 200 * 1024

// Private R2 hot preview cache limits (#2146).
export const PREVIEW_CACHE_MAX_FILE_BYTES = 50 * 1024 * 1024
export const PREVIEW_CACHE_MAX_TASK_BYTES = 150 * 1024 * 1024
export const PREVIEW_CACHE_MAX_FILES = 512
export const PREVIEW_CACHE_PROJECT_MAX_FILE_BYTES = 10 * 1024 * 1024
export const PREVIEW_CACHE_CHECK_BATCH_SIZE = 64
export const PREVIEW_CACHE_MAX_MANIFEST_BYTES = 2 * 1024 * 1024
export const PREVIEW_CACHE_EDGE_MAX_BYTES = 20 * 1024 * 1024

const PREVIEW_CACHE_PROJECT_RAW_MEDIA_EXT_RE = /\.(?:mp4|mov|m4v|mkv|webm|avi|wmv|flv|mpeg|mpg|m2ts|mts|ts|mxf|prores|r3d|braw|dng)$/i

export function isPreviewCacheProjectRawMediaPath(relPath: string): boolean {
  return PREVIEW_CACHE_PROJECT_RAW_MEDIA_EXT_RE.test(relPath)
}

export type GatewayView = 'media-info' | 'pdf' | 'hls-playlist' | 'hls-segment' | 'bundle-files' | 'preview' | 'fingerprints'
export type GatewayTransport = 'local' | 'tunnel'
export type GatewayEndpointKind = 'local' | 'lan' | 'tailscale' | 'tunnel'
export type GatewayDirectNetwork = 'lan' | 'tailscale'
export type TunnelLane = 'control' | 'bulk'

export interface GatewayEndpoint {
  kind: GatewayEndpointKind
  file_origin: string
  sandbox_origin: string
}

export interface DirectNetworkState {
  lanIp: string | null
  tailscaleIp: string | null
  tlsReady: boolean
  port: number
}

export const TUNNEL_GENERATION_RE = /^[A-Za-z0-9_-]{1,64}$/

export function isTunnelLane(value: unknown): value is TunnelLane {
  return value === 'control' || value === 'bulk'
}

const CONTROL_LANE_EXT_RE = /\.(?:html?|tsx?|jsx?|mjs|cjs|css|json|svg|mdx?|txt|xml|ya?ml|vtt|srt|csv|tsv|woff2?|ttf|otf)$/i

export function classifyTunnelLane(req: {
  method: string
  view?: GatewayView | null
  path: string
  headers?: { range?: string }
}): TunnelLane {
  if (req.method === 'HEAD') return 'control'
  if (req.view === 'fingerprints'
    || req.view === 'media-info'
    || req.view === 'bundle-files'
    || req.view === 'hls-playlist'
    || req.view === 'preview') {
    return 'control'
  }
  if (req.view === 'hls-segment' || req.view === 'pdf') return 'bulk'
  if (req.headers?.range) return 'bulk'
  return CONTROL_LANE_EXT_RE.test(req.path) ? 'control' : 'bulk'
}

export function tunnelFirstByteTimeoutMs(view?: GatewayView | null): number {
  if (view === 'hls-segment') return TUNNEL_HLS_SEGMENT_FIRST_BYTE_TIMEOUT_MS
  if (view === 'pdf' || view === 'preview') return TUNNEL_PDF_FIRST_BYTE_TIMEOUT_MS
  return TUNNEL_FIRST_BYTE_TIMEOUT_MS
}

const PREVIEWABLE_RASTER_EXT_RE = /\.(?:png|jpe?g|webp|bmp|tiff?|heic|heif)$/i

export function isPreviewableRasterPath(relPath: string): boolean {
  return PREVIEWABLE_RASTER_EXT_RE.test(relPath)
}

export const GATEWAY_SANDBOX_RE = /^t-[a-z0-9]{20}$/
export const GATEWAY_DIRECT_SLUG_RE = /^m-[a-z0-9]{16}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const TASK_ID_RE = /^task_[0-9a-zA-Z_-]{1,80}$/
const PROJECT_ID_RE = /^prj_[0-9a-zA-Z_-]{1,80}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface GatewayGrantPayload {
  v: 1
  kid: string
  sub: string
  /** Runner account owner UUID; defaults to `sub` when omitted. */
  owner?: string
  ws: string
  prj: string
  task: string
  task_number: number
  machine: string
  /** Display name of the Runner machine, for offline diagnostics. */
  computer?: string
  sandbox: string
  scopes: GatewayScope[]
  exp: number
}

export interface TunnelOpenPayload {
  method: 'GET' | 'HEAD'
  project: string
  task: string
  task_number: number
  scope: GatewayScope
  path: string
  sandbox: boolean
  motion?: boolean
  root?: string | null
  v?: string | null
  view?: GatewayView
  seg?: number
  rev?: number | null
  transport?: GatewayTransport
  headers: {
    range?: string
    'if-range'?: string
    'if-none-match'?: string
    'accept-encoding'?: string
  }
  window: number
}

export interface TunnelHeadersPayload {
  status: number
  headers: Record<string, string>
}

export interface TunnelErrorPayload {
  status: number
  code: string
  message: string
}

export interface ParsedGatewayPath {
  task: string
  scope: GatewayScope
  path: string
}

export type ParsedGatewayHlsPath =
  | { task: string; scope: GatewayScope; path: string; view: 'hls-playlist' }
  | { task: string; scope: GatewayScope; path: string; view: 'hls-segment'; seg: number }

export function isGatewayScope(value: unknown): value is GatewayScope {
  return value === 'files' || value === 'board' || value === 'tools' || value === 'project'
}

export function isGatewayView(value: unknown): value is GatewayView {
  return value === 'media-info'
    || value === 'pdf'
    || value === 'hls-playlist'
    || value === 'hls-segment'
    || value === 'bundle-files'
    || value === 'preview'
    || value === 'fingerprints'
}

const BLOCKED_PROJECT_SEGMENTS = new Set(['.git', '.akb', '.ssh', '.aws', '.npmrc', '.netrc'])
const BLOCKED_BOARD_SEGMENTS = new Set(['.git', '.akb', '.sync'])
const BLOCKED_BOARD_ASSET_RE = /^assets\/task_[0-9a-f]+\.json$/i

/** Reject internal/sensitive project paths (.git/, .akb/, .env*, keys/certs, credential files). */
export function isBlockedProjectRelPath(relPath: string): boolean {
  const segments = relPath.split('/')
  for (const seg of segments) {
    const lower = seg.toLowerCase()
    if (BLOCKED_PROJECT_SEGMENTS.has(lower)) return true
    if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) return true
    if (lower.endsWith('.pem') || lower.endsWith('.key')) return true
  }
  return false
}

/** Reject internal/sensitive board state paths (.git/, .akb/, .sync/, assets/task_*.json), case-insensitively. */
export function isBlockedBoardRelPath(relPath: string): boolean {
  if (BLOCKED_BOARD_ASSET_RE.test(relPath)) return true
  for (const seg of relPath.split('/')) {
    if (BLOCKED_BOARD_SEGMENTS.has(seg.toLowerCase())) return true
  }
  return false
}

/** Unified scope-aware path safety check reused by Runner, Cloud R2 preview cache, and Gateway reads. */
export function isBlockedGatewayRelPath(scope: GatewayScope, relPath: string): boolean {
  if (!isValidGatewayRelPath(relPath)) return true
  if (scope === 'project') return isBlockedProjectRelPath(relPath)
  if (scope === 'board') return isBlockedBoardRelPath(relPath)
  return false
}

const GATEWAY_PATH_GRANT_RE = /^\/g\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(\/.*)$/
const GATEWAY_PATH_GRANT_REDACT_RE = /\/g\/[A-Za-z0-9_.-]+(?=\/|$)/g

/** Extract optional `/g/{grant}` prefix used on cross-site sandbox origins (Safari ITP cookie-free auth). */
export function stripGatewayGrantPrefix(pathname: string): { grant: string | null; pathname: string } {
  const match = GATEWAY_PATH_GRANT_RE.exec(pathname)
  if (!match || match[1]!.length > 4096) return { grant: null, pathname }
  return { grant: match[1]!, pathname: match[2]! }
}

/** Redact `/g/{grant}` path segments before writing URLs to logs or diagnostics. */
export function redactGatewayGrantPath(input: string): string {
  return input.includes('/g/') ? input.replace(GATEWAY_PATH_GRANT_REDACT_RE, '/g/<redacted>') : input
}

export function isValidGatewayTaskId(value: string): boolean {
  return TASK_ID_RE.test(value)
}

export function isValidGatewayRelPath(relPath: string): boolean {
  if (!relPath || relPath.length > 1024) return false
  if (relPath.startsWith('/') || relPath.endsWith('/') || /[\\:\u0000-\u001f\u007f]/.test(relPath)) return false
  return relPath.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

export function isValidGatewayRoot(root: string): boolean {
  return root === '.' || isValidGatewayRelPath(root)
}

/** Parse `/v1/tasks/{task}/gateway/fingerprints` safely. */
export function parseGatewayFingerprintsPath(pathname: string): { task: string } | null {
  const match = /^\/v1\/tasks\/([^/]+)\/gateway\/fingerprints$/.exec(pathname)
  if (!match) return null
  let task: string
  try {
    task = decodeURIComponent(match[1]!)
  } catch {
    return null
  }
  return TASK_ID_RE.test(task) ? { task } : null
}

/** Parse `/v1/tasks/{task}/gateway/{scope}/{path...}` safely. */
export function parseGatewayPath(pathname: string): ParsedGatewayPath | null {
  const match = /^\/v1\/tasks\/([^/]+)\/gateway\/([^/]+)\/(.+)$/.exec(pathname)
  if (!match) return null
  let task: string
  let scope: string
  let segments: string[]
  try {
    task = decodeURIComponent(match[1]!)
    scope = decodeURIComponent(match[2]!)
    segments = match[3]!.split('/').map(decodeURIComponent)
  } catch {
    return null
  }
  if (!TASK_ID_RE.test(task) || !isGatewayScope(scope)) return null
  if (!segments.length || segments.some(part => !part || part === '.' || part === '..' || part.includes('/') || part.includes('\\'))) return null
  const relPath = segments.join('/')
  if (!isValidGatewayRelPath(relPath)) return null
  return { task, scope, path: relPath }
}

/** Parse `/v1/tasks/{task}/gateway-hls/{scope}/{path...}/(index.m3u8|seg-{n}.ts)` safely. */
export function parseGatewayHlsPath(pathname: string): ParsedGatewayHlsPath | null {
  const match = /^\/v1\/tasks\/([^/]+)\/gateway-hls\/([^/]+)\/(.+)\/(index\.m3u8|seg-(0|[1-9]\d*)\.ts)$/.exec(pathname)
  if (!match) return null
  let task: string
  let scope: string
  let segments: string[]
  try {
    task = decodeURIComponent(match[1]!)
    scope = decodeURIComponent(match[2]!)
    segments = match[3]!.split('/').map(decodeURIComponent)
  } catch {
    return null
  }
  if (!TASK_ID_RE.test(task) || !isGatewayScope(scope)) return null
  if (!segments.length || segments.some(part => !part || part === '.' || part === '..' || part.includes('/') || part.includes('\\'))) return null
  const relPath = segments.join('/')
  if (!isValidGatewayRelPath(relPath)) return null
  const leaf = match[4]!
  if (leaf === 'index.m3u8') {
    return { task, scope, path: relPath, view: 'hls-playlist' }
  }
  const seg = Number(match[5]!)
  if (!Number.isSafeInteger(seg) || seg < 0) return null
  return { task, scope, path: relPath, view: 'hls-segment', seg }
}

// --- Binary frame codec (9-byte big-endian header) ---------------------------

export function encodeFrame(streamId: number, type: TunnelFrameType, payload?: Uint8Array): Uint8Array {
  const body = payload ?? new Uint8Array(0)
  const frame = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES + body.byteLength)
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  view.setUint32(0, streamId >>> 0, false)
  view.setUint8(4, type)
  view.setUint32(5, body.byteLength >>> 0, false)
  if (body.byteLength) frame.set(body, TUNNEL_FRAME_HEADER_BYTES)
  return frame
}

export function encodeJsonFrame(streamId: number, type: TunnelFrameType, value: unknown): Uint8Array {
  return encodeFrame(streamId, type, new TextEncoder().encode(JSON.stringify(value)))
}

export function encodeWindowUpdate(streamId: number, increment: number): Uint8Array {
  const payload = new Uint8Array(4)
  new DataView(payload.buffer).setUint32(0, increment >>> 0, false)
  return encodeFrame(streamId, FRAME_WINDOW_UPDATE, payload)
}

export function decodeWindowUpdate(payload: Uint8Array): number | null {
  if (payload.byteLength !== 4) return null
  const value = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false)
  return value > 0 ? value : null
}

export function decodeFrame(input: Uint8Array | ArrayBuffer): TunnelFrame | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < TUNNEL_FRAME_HEADER_BYTES) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const streamId = view.getUint32(0, false)
  const type = view.getUint8(4)
  const length = view.getUint32(5, false)
  if (type < FRAME_OPEN || type > FRAME_ERROR) return null
  if (bytes.byteLength !== TUNNEL_FRAME_HEADER_BYTES + length) return null
  return {
    streamId,
    type: type as TunnelFrameType,
    payload: bytes.subarray(TUNNEL_FRAME_HEADER_BYTES, TUNNEL_FRAME_HEADER_BYTES + length),
  }
}

export function decodeJsonPayload<T>(payload: Uint8Array): T | null {
  try {
    return JSON.parse(new TextDecoder().decode(payload)) as T
  } catch {
    return null
  }
}

// --- Ed25519 Grant signing & verification (WebCrypto, Node 24 & Workers) -----

const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
])

export function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

export async function importEd25519Seed(seed32: Uint8Array): Promise<{ privateKey: CryptoKey; publicKeyBase64Url: string }> {
  if (seed32.byteLength !== 32) throw new Error('Ed25519 seed must be 32 bytes.')
  const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32)
  pkcs8.set(ED25519_PKCS8_PREFIX)
  pkcs8.set(seed32, ED25519_PKCS8_PREFIX.length)
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign'])
  const jwk = await crypto.subtle.exportKey('jwk', privateKey) as { x?: string }
  if (!jwk.x) throw new Error('Failed to derive Ed25519 public key.')
  return { privateKey, publicKeyBase64Url: jwk.x }
}

const verifiedKeyCache = new Map<string, Promise<CryptoKey>>()

function importEd25519PublicKey(publicKeyBase64Url: string): Promise<CryptoKey> {
  let held = verifiedKeyCache.get(publicKeyBase64Url)
  if (!held) {
    const raw = fromBase64Url(publicKeyBase64Url)
    if (!raw || raw.byteLength !== 32) return Promise.reject(new Error('Invalid Ed25519 public key.'))
    held = crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, 'Ed25519', false, ['verify'])
    if (verifiedKeyCache.size >= 32) verifiedKeyCache.delete(verifiedKeyCache.keys().next().value!)
    verifiedKeyCache.set(publicKeyBase64Url, held)
  }
  return held
}

export async function signGatewayGrant(payload: GatewayGrantPayload, privateKey: CryptoKey): Promise<string> {
  const encodedPayload = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))
  const sig = await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(encodedPayload))
  return `${encodedPayload}.${toBase64Url(new Uint8Array(sig))}`
}

function validGrantPayload(value: unknown): value is GatewayGrantPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const p = value as Partial<GatewayGrantPayload>
  return p.v === 1
    && typeof p.kid === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(p.kid)
    && typeof p.sub === 'string' && p.sub.length > 0 && p.sub.length <= 128
    && (p.owner === undefined || (typeof p.owner === 'string' && p.owner.length > 0 && p.owner.length <= 128))
    && typeof p.ws === 'string' && p.ws.length > 0 && p.ws.length <= 128
    && typeof p.prj === 'string' && PROJECT_ID_RE.test(p.prj)
    && typeof p.task === 'string' && TASK_ID_RE.test(p.task)
    && typeof p.task_number === 'number' && Number.isSafeInteger(p.task_number) && p.task_number >= 0
    && typeof p.machine === 'string' && UUID_RE.test(p.machine)
    && (p.computer === undefined || (typeof p.computer === 'string' && p.computer.length <= 120))
    && typeof p.sandbox === 'string' && GATEWAY_SANDBOX_RE.test(p.sandbox)
    && Array.isArray(p.scopes) && p.scopes.length > 0 && p.scopes.every(isGatewayScope)
    && typeof p.exp === 'number' && Number.isSafeInteger(p.exp)
}

/** Extract the unverified `kid` from a structurally valid, unexpired grant token (for rotated-key refresh). */
export function peekGatewayGrantKid(
  token: string,
  nowSec = Math.floor(Date.now() / 1000),
  clockSkewSec = 30,
): string | null {
  if (!token || token.length > 4096) return null
  const dot = token.indexOf('.')
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return null
  const payloadBytes = fromBase64Url(token.slice(0, dot))
  const sigBytes = fromBase64Url(token.slice(dot + 1))
  if (!payloadBytes || !sigBytes || sigBytes.byteLength !== 64) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes))
  } catch {
    return null
  }
  if (!validGrantPayload(parsed)) return null
  if (parsed.exp + clockSkewSec < nowSec) return null
  return parsed.kid
}

export async function verifyGatewayGrant(
  token: string,
  publicKeys: Record<string, string>,
  nowSec = Math.floor(Date.now() / 1000),
  clockSkewSec = 30,
): Promise<GatewayGrantPayload | null> {
  if (!token || token.length > 4096) return null
  const dot = token.indexOf('.')
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return null
  const encodedPayload = token.slice(0, dot)
  const encodedSig = token.slice(dot + 1)
  const payloadBytes = fromBase64Url(encodedPayload)
  const sigBytes = fromBase64Url(encodedSig)
  if (!payloadBytes || !sigBytes || sigBytes.byteLength !== 64) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes))
  } catch {
    return null
  }
  if (!validGrantPayload(parsed)) return null
  if (parsed.exp + clockSkewSec < nowSec) return null
  const pub = publicKeys[parsed.kid]
  if (!pub) return null
  try {
    const key = await importEd25519PublicKey(pub)
    const ok = await crypto.subtle.verify(
      'Ed25519',
      key,
      sigBytes as Uint8Array<ArrayBuffer>,
      new TextEncoder().encode(encodedPayload),
    )
    return ok ? parsed : null
  } catch {
    return null
  }
}

// --- Response header rules ---------------------------------------------------

export function gatewaySandboxCsp(options: { isHtml: boolean; frameAncestors: string }): string {
  const ancestors = options.frameAncestors
    .split(/\s+/)
    .filter((token) => token && token !== "'self'")
  return [
    `sandbox allow-scripts allow-same-origin${options.isHtml ? ' allow-pointer-lock' : ''}`,
    `frame-ancestors 'self'${ancestors.length ? ` ${ancestors.join(' ')}` : ''}`,
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline' blob:",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "connect-src 'self' data: blob:",
    "frame-src 'self' blob:",
    "worker-src 'self' blob:",
    "base-uri 'self'",
    "form-action 'none'",
  ].join('; ')
}

/** Anti-exfiltration `<meta http-equiv="Content-Security-Policy">` for opaque-origin `srcDoc` previews. */
export function gatewaySrcDocCsp(options: { scripts: boolean }): string {
  return [
    "default-src 'none'",
    options.scripts ? "script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:" : "script-src 'none'",
    "style-src 'unsafe-inline' data: blob:",
    "img-src data: blob:",
    "media-src data: blob:",
    "font-src data: blob:",
    "connect-src data: blob:",
    options.scripts ? "worker-src blob:" : "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

export function gatewayCacheControl(options: {
  sandbox: boolean
  isHtml: boolean
  versionParam?: string | null
  sha256: string
}): string {
  if (!options.isHtml && options.versionParam && SHA256_RE.test(options.versionParam) && options.versionParam === options.sha256) {
    return 'private, max-age=31536000, immutable'
  }
  return 'private, max-age=0, must-revalidate'
}

const PREVIEW_COOKIE_NAMES = new Set(['__Secure-wc_preview', '__Host-wc_preview', 'wc_preview'])
const MAX_COOKIE_GRANT_CANDIDATES = 8

export function extractGrantsFromRequest(
  authorizationHeader: string | null | undefined,
  cookieHeader: string | null | undefined,
): { tokens: string[]; authMode: 'header' | 'cookie' } | null {
  const auth = authorizationHeader?.trim()
  if (auth && /^Bearer\s+/i.test(auth)) {
    const token = auth.slice(auth.indexOf(' ') + 1).trim()
    if (token) return { tokens: [token], authMode: 'header' }
  }
  if (cookieHeader) {
    const tokens: string[] = []
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=')
      if (idx <= 0) continue
      const name = part.slice(0, idx).trim()
      if (PREVIEW_COOKIE_NAMES.has(name)) {
        const value = part.slice(idx + 1).trim()
        if (value && !tokens.includes(value)) {
          tokens.push(value)
          if (tokens.length >= MAX_COOKIE_GRANT_CANDIDATES) break
        }
      }
    }
    if (tokens.length > 0) return { tokens, authMode: 'cookie' }
  }
  return null
}

export function extractGrantFromRequest(
  authorizationHeader: string | null | undefined,
  cookieHeader: string | null | undefined,
): { token: string; authMode: 'header' | 'cookie' } | null {
  const extracted = extractGrantsFromRequest(authorizationHeader, cookieHeader)
  return extracted ? { token: extracted.tokens[0]!, authMode: extracted.authMode } : null
}

/** Whitelisted headers Runner may send back over the tunnel. */
export const TUNNEL_ALLOWED_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-range',
  'accept-ranges',
  'etag',
  'cache-control',
  'vary',
  'retry-after',
  'x-wildcrane-canvas-size',
  'x-wildcrane-motion-size',
])

const COMPRESSIBLE_EXACT_MIMES = new Set([
  'application/javascript',
  'application/ecmascript',
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/vnd.apple.mpegurl',
  'image/svg+xml',
])

export function isCompressibleContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!mime) return false
  if (mime.startsWith('text/')) return true
  if (COMPRESSIBLE_EXACT_MIMES.has(mime)) return true
  return mime.endsWith('+json') || mime.endsWith('+xml')
}

export function negotiateContentEncoding(acceptEncoding: string | null | undefined): 'br' | 'gzip' | null {
  if (!acceptEncoding) return null
  let brQ = -1
  let gzipQ = -1
  let starQ = -1
  for (const part of acceptEncoding.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const [rawName, ...params] = trimmed.split(';')
    const name = rawName!.trim().toLowerCase()
    let q = 1
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param)
      if (match) {
        const parsed = Number(match[1])
        if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed))
      }
    }
    if (name === 'br') brQ = Math.max(brQ, q)
    else if (name === 'gzip' || name === 'x-gzip') gzipQ = Math.max(gzipQ, q)
    else if (name === '*') starQ = Math.max(starQ, q)
  }
  const effBr = brQ >= 0 ? brQ : starQ
  const effGzip = gzipQ >= 0 ? gzipQ : starQ
  if (effBr <= 0 && effGzip <= 0) return null
  return effBr >= effGzip ? 'br' : 'gzip'
}

export function mergeVaryHeader(existing: string | null | undefined, added: string): string {
  const seen = new Map<string, string>()
  for (const raw of [added, existing]) {
    if (!raw) continue
    for (const token of raw.split(',')) {
      const trimmed = token.trim()
      if (!trimmed) continue
      const lower = trimmed.toLowerCase()
      if (!seen.has(lower)) seen.set(lower, trimmed)
    }
  }
  return [...seen.values()].join(', ')
}

// --- Private LAN / Tailscale direct HTTPS gateway helpers (#2138) ------------

export function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out.push(n)
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!]
}

/** RFC 1918 private IPv4 ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16. */
export function isRfc1918Ipv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip)
  if (!octets) return false
  const [a, b] = octets
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** CGNAT / Tailscale IPv4 range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255). */
export function isTailscaleIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip)
  if (!octets) return false
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127
}

export function isLoopbackIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip)
  return octets !== null && octets[0] === 127
}

function normalizeRemoteIp(remoteAddress: string): string {
  const trimmed = remoteAddress.trim().toLowerCase()
  const zoneIdx = trimmed.indexOf('%')
  const clean = zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7)
    if (parseIpv4Octets(mapped)) return mapped
  }
  return clean
}

/** Allow only loopback, RFC1918 LAN, Tailscale/CGNAT 100.64.0.0/10, and IPv6 ULA/link-local peers. */
export function isAllowedDirectPeerIp(remoteAddress: string | undefined | null): boolean {
  if (!remoteAddress || typeof remoteAddress !== 'string') return false
  const ip = normalizeRemoteIp(remoteAddress)
  if (!ip) return false
  if (ip === '::1') return true
  if (parseIpv4Octets(ip)) {
    return isLoopbackIpv4(ip) || isRfc1918Ipv4(ip) || isTailscaleIpv4(ip)
  }
  // IPv6 ULA (fc00::/7, includes Tailscale fd7a:115c:a1e0::/48) or link-local (fe80::/10).
  const firstHextet = ip.split(':', 1)[0] ?? ''
  if (/^[0-9a-f]{1,4}$/.test(firstHextet) && ip.includes(':')) {
    const value = parseInt(firstHextet, 16)
    if ((value & 0xfe00) === 0xfc00) return true
    if ((value & 0xffc0) === 0xfe80) return true
  }
  return false
}

export function directNetworkLabel(network: GatewayDirectNetwork): 'lan' | 'ts' {
  return network === 'lan' ? 'lan' : 'ts'
}

export function directWildcardDomains(slug: string, directDomain = GATEWAY_DIRECT_DOMAIN_DEFAULT): {
  lan: string
  tailscale: string
  all: [string, string]
} {
  const base = directDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
  const lan = `*.lan.${slug}.${base}`
  const tailscale = `*.ts.${slug}.${base}`
  return { lan, tailscale, all: [lan, tailscale] }
}

export function directFileHost(
  network: GatewayDirectNetwork,
  slug: string,
  directDomain = GATEWAY_DIRECT_DOMAIN_DEFAULT,
): string {
  const base = directDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
  return `gw.${directNetworkLabel(network)}.${slug}.${base}`
}

export function directSandboxHost(
  sandbox: string,
  network: GatewayDirectNetwork,
  slug: string,
  directDomain = GATEWAY_DIRECT_DOMAIN_DEFAULT,
): string {
  const base = directDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
  return `${sandbox}.${directNetworkLabel(network)}.${slug}.${base}`
}

export function directOrigin(host: string, port = GATEWAY_DIRECT_PORT): string {
  return port === 443 ? `https://${host}` : `https://${host}:${port}`
}

export function isDirectGatewayHostname(
  hostname: string,
  directDomain = GATEWAY_DIRECT_DOMAIN_DEFAULT,
): boolean {
  const lower = hostname.trim().toLowerCase()
  const suffix = `.${directDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')}`
  if (!lower.endsWith(suffix)) return false
  const prefix = lower.slice(0, -suffix.length)
  const parts = prefix.split('.')
  if (parts.length !== 3) return false
  const [lead, net, slug] = parts
  if (net !== 'lan' && net !== 'ts') return false
  if (!GATEWAY_DIRECT_SLUG_RE.test(slug!)) return false
  return lead === 'gw' || GATEWAY_SANDBOX_RE.test(lead!)
}

export function parseDirectGatewayHost(
  host: string | undefined,
  expectedPort: number,
  allowedSlug: string,
  directDomain = GATEWAY_DIRECT_DOMAIN_DEFAULT,
): { kind: 'file'; network: GatewayDirectNetwork } | { kind: 'sandbox'; network: GatewayDirectNetwork; sandbox: string } | null {
  if (!host) return null
  const lower = host.trim().toLowerCase()
  const colonIdx = lower.lastIndexOf(':')
  let hostname = lower
  let port = 443
  if (colonIdx !== -1) {
    const portStr = lower.slice(colonIdx + 1)
    if (!/^\d{1,5}$/.test(portStr)) return null
    port = Number(portStr)
    hostname = lower.slice(0, colonIdx)
  } else if (expectedPort !== 443) {
    return null
  }
  if (port !== expectedPort) return null
  const suffix = `.${allowedSlug.toLowerCase()}.${directDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')}`
  if (!hostname.endsWith(suffix)) return null
  const prefix = hostname.slice(0, -suffix.length)
  const dot = prefix.indexOf('.')
  if (dot <= 0 || prefix.indexOf('.', dot + 1) !== -1) return null
  const lead = prefix.slice(0, dot)
  const net = prefix.slice(dot + 1)
  if (net !== 'lan' && net !== 'ts') return null
  const network: GatewayDirectNetwork = net === 'lan' ? 'lan' : 'tailscale'
  if (lead === 'gw') return { kind: 'file', network }
  if (GATEWAY_SANDBOX_RE.test(lead)) return { kind: 'sandbox', network, sandbox: lead }
  return null
}
