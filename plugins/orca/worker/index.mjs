import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const STATUS_ITEM_ID = 'wildcrane-status'
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000]
const PENDING_ENV_TTL_MS = 30_000
const DELTA_THROTTLE_MS = 100
const STATE_PUSH_THROTTLE_MS = 400
const EXIT_POLL_MS = 4_000
const EXIT_GRACE_MS = 5_000
const REPLY_POLL_MS = 1_500
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
const MAX_ATTACHMENT_BASE64_CHARS = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4
const MAX_ATTACHMENTS_PER_MESSAGE = 5
const MAX_CHUNK_BASE64_CHARS = 40_960
const MAX_ATTACHMENT_CHUNKS = 256
const MAX_STAGED_BASE64_BUDGET = 32 * 1024 * 1024
const STAGED_ATTACHMENT_TTL_MS = 120_000
const STAGED_ATTACHMENT_SWEEP_MS = 30_000
const DEFAULT_SETTINGS_URL = 'http://127.0.0.1:47821/settings'
const DEFAULT_WEB_URL = 'https://app.wildcrane.ai'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LAUNCHER_ENTRY = path.join(PLUGIN_ROOT, 'server', 'dist', 'start.mjs')

function runnerHome() {
  const configured = process.env.WILDCRANE_HOME || process.env.AI4KANBAN_HOME
  return configured ? path.resolve(configured) : path.join(os.homedir(), '.wildcrane')
}

function runnerSocketPath() {
  const home = runnerHome()
  if (process.platform === 'win32') {
    const hash = crypto.createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 16)
    return `\\\\.\\pipe\\wildcrane-runner-${hash}`
  }
  return path.join(home, 'runner.sock')
}

function realpathSafe(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return ''
  try {
    return fs.realpathSync(dir.trim())
  } catch {
    return path.resolve(dir.trim())
  }
}

function dirMatches(baseDir, targetDir) {
  if (!baseDir || !targetDir) return false
  if (baseDir === targetDir) return true
  const sep = process.platform === 'win32' ? '\\' : '/'
  return targetDir.startsWith(`${baseDir}${sep}`)
}

function isLocalHost(hostId) {
  return !hostId || hostId === 'local'
}

function readAccountIdentity() {
  const home = runnerHome()
  let subject = ''
  let generation = ''
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, 'session.json'), 'utf8'))
    if (typeof raw?.subject === 'string') subject = raw.subject
  } catch {}
  try {
    generation = fs.readFileSync(path.join(home, 'account-generation'), 'utf8')
  } catch {}
  return { subject, generation }
}

function readOrcaDispatchPref() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(runnerHome(), 'preferences.json'), 'utf8'))
    return raw?.orcaDispatch === 'off' ? 'off' : 'auto'
  } catch {
    return 'auto'
  }
}

function readSettingsRecord() {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(runnerHome(), 'settings-page.json'), 'utf8'))
    if (typeof record?.port === 'number' && typeof record?.secret === 'string') return record
  } catch {}
  return null
}

async function querySidebarViaSettingsServer(projectDir) {
  const record = readSettingsRecord()
  if (!record) return null
  try {
    const res = await fetch(`http://127.0.0.1:${record.port}/control/sidebar`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${record.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ projectDir, host: 'orca' }),
      signal: AbortSignal.timeout(2_500),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

function openExternalFallback(url) {
  if (!url) return
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref()
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true, windowsHide: true }).unref()
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
    }
  } catch {}
}

function normalizeOrcaStatus(rawStatus) {
  const s = String(rawStatus ?? '').toLowerCase()
  if (s === 'exited' || s === 'closed' || s === 'stopped' || s === 'terminated' || s === 'error' || s === 'failed') {
    return 'exited'
  }
  if (s === 'waiting' || s === 'blocked' || s === 'done' || s === 'idle' || s === 'completed' || s === 'ready') {
    return 'idle'
  }
  return 'running'
}

function parseSidebarTicket(sidebarUrl) {
  if (typeof sidebarUrl !== 'string' || !sidebarUrl) return null
  try {
    const parsed = new URL(sidebarUrl)
    const hash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : ''
    const ticket = new URLSearchParams(hash).get('ticket') || parsed.searchParams.get('ticket')
    if (!ticket) return null
    return { origin: parsed.origin, ticket }
  } catch {
    return null
  }
}

function makePanelError(code, message) {
  const err = new Error(message || code)
  err.code = code
  return err
}

function splitAttachments(attachments) {
  const images = []
  const text_attachments = []
  if (!Array.isArray(attachments)) return { images, text_attachments }
  for (const item of attachments) {
    if (!item || typeof item !== 'object') continue
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'attachment'
    const mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim() : ''
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64 : ''
    if (!dataBase64) continue
    if (mimeType.startsWith('image/')) {
      images.push({ name, type: mimeType, content: dataBase64 })
    } else {
      text_attachments.push({ name, text: Buffer.from(dataBase64, 'base64').toString('utf8') })
    }
  }
  return { images, text_attachments }
}

function formatGoalBody(goal) {
  const parts = []
  if (typeof goal.outcome === 'string' && goal.outcome.trim()) parts.push(goal.outcome.trim())
  if (Array.isArray(goal.acceptance) && goal.acceptance.length > 0) {
    parts.push(goal.acceptance.map((item) => `- ${item}`).join('\n'))
  }
  return parts.join('\n\n')
}

function mapDiscussionState(raw, fallbackRowState) {
  if (raw?.status === 'replying' || raw?.status === 'queued') return 'replying'
  if (fallbackRowState === 'waiting_you' || fallbackRowState === 'replying' || fallbackRowState === 'idle') {
    return fallbackRowState
  }
  const msgs = Array.isArray(raw?.messages) ? raw.messages : []
  const last = msgs[msgs.length - 1]
  if (last && last.role !== 'user') return 'waiting_you'
  return 'idle'
}

export function createWildCraneWorker(orca) {
  let disposed = false
  let sock = null
  let connected = false
  let reconnectAttempt = 0
  let reconnectTimer = null
  let watchTimer = null
  let exitPollTimer = null
  let replyPollTimer = null
  let pluginChild = null
  let lastIdentity = readAccountIdentity()

  const disposables = []
  /** taskId -> { workspaceId, terminalId, isolation } */
  const sessions = new Map()
  /** terminalId -> { jobId, taskId, workspaceId, startedAt } */
  const activeJobs = new Map()
  /** id -> { resolve, timer } */
  const pendingLinks = new Map()
  /** Short-lived env payloads waiting for agent.launch.before */
  const pendingEnvQueue = []
  /** uploadId -> staged chunk upload session */
  const stagedAttachments = new Map()
  let stagedTotalChars = 0
  let stagedSweepTimer = null

  let cachedProjects = []
  let cachedWorkspaces = []
  let activeOrcaWorkspaceId = null
  let activeProjectDir = null

  // Local Runner HTTP sidebar proxy state
  let proxyOrigin = null
  let proxyToken = null
  let proxyWebUrl = DEFAULT_WEB_URL
  let lastLinks = {
    signedIn: false,
    bound: false,
    sidebarUrl: null,
    boardUrl: null,
    settingsUrl: DEFAULT_SETTINGS_URL,
    projectId: null,
    workspaceSlug: null,
    projectDir: null,
  }

  let cachedWorkspaceId = null
  let cachedProjectId = null
  let cachedProjectName = null
  let cachedProjectHref = null
  let cachedStudios = new Map()
  let cachedDiscussionStates = new Map()
  let cachedDiscussionMeta = new Map()

  // Streaming & throttled panel events
  let subscribedDiscussionId = null
  let lastSubscribedTextByMsg = new Map()
  let sseAbort = null
  let sseRetryTimer = null
  let sseRunning = false
  let lastSseEventId = ''
  let pendingDelta = null
  let deltaFlushTimer = null
  let statePushTimer = null

  function log(msg) {
    try {
      orca?.log?.(msg)
    } catch {}
  }

  async function hostCall(method, params) {
    if (!orca?.host?.call) throw new Error(`orca_host_unavailable:${method}`)
    if (typeof orca.host.has === 'function' && !orca.host.has(method)) {
      throw new Error(`orca_host_unsupported:${method}`)
    }
    return params === undefined ? orca.host.call(method) : orca.host.call(method, params)
  }

  function send(msg) {
    if (!sock || sock.destroyed || !sock.writable) return false
    try {
      sock.write(`${JSON.stringify(msg)}\n`)
      return true
    } catch {
      return false
    }
  }

  function prunePendingEnv() {
    const now = Date.now()
    for (let i = pendingEnvQueue.length - 1; i >= 0; i--) {
      if (now - pendingEnvQueue[i].createdAt > PENDING_ENV_TTL_MS) {
        pendingEnvQueue.splice(i, 1)
      }
    }
  }

  function enqueuePendingEnv(entry) {
    prunePendingEnv()
    const item = { ...entry, token: crypto.randomUUID(), createdAt: Date.now() }
    pendingEnvQueue.push(item)
    return item.token
  }

  function removePendingEnv(token) {
    const idx = pendingEnvQueue.findIndex((item) => item.token === token)
    if (idx !== -1) pendingEnvQueue.splice(idx, 1)
  }

  function stagedEntryCost(entry) {
    return Math.max(entry.reservedChars, entry.totalChars)
  }

  function stopStagedSweep() {
    if (stagedSweepTimer) {
      clearInterval(stagedSweepTimer)
      stagedSweepTimer = null
    }
  }

  function deleteStagedAttachment(uploadId) {
    const entry = stagedAttachments.get(uploadId)
    if (!entry) return false
    stagedTotalChars = Math.max(0, stagedTotalChars - stagedEntryCost(entry))
    stagedAttachments.delete(uploadId)
    if (stagedAttachments.size === 0) stopStagedSweep()
    return true
  }

  function pruneStagedAttachments(now = Date.now()) {
    for (const [uploadId, entry] of [...stagedAttachments.entries()]) {
      if (entry.expiresAt <= now) {
        deleteStagedAttachment(uploadId)
      }
    }
  }

  function ensureStagedSweep() {
    if (disposed || stagedSweepTimer || stagedAttachments.size === 0) return
    stagedSweepTimer = setInterval(() => {
      pruneStagedAttachments()
    }, STAGED_ATTACHMENT_SWEEP_MS)
    stagedSweepTimer.unref?.()
  }

  function clearStagedAttachments() {
    stopStagedSweep()
    stagedAttachments.clear()
    stagedTotalChars = 0
  }

  function beginStagedAttachment(input) {
    pruneStagedAttachments()
    const name = typeof input?.name === 'string' && input.name.trim() ? input.name.trim() : 'attachment'
    const mimeType = typeof input?.mimeType === 'string' ? input.mimeType.trim() : ''
    const totalChunks = input?.totalChunks
    const byteSize = input?.byteSize
    if (!Number.isInteger(byteSize) || byteSize < 1) {
      throw makePanelError('invalid_params', 'Invalid attachment byteSize.')
    }
    if (byteSize > MAX_ATTACHMENT_BYTES) {
      throw makePanelError('too_large', 'Attachment exceeds 4 MB limit.')
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_ATTACHMENT_CHUNKS) {
      throw makePanelError('invalid_params', 'Invalid attachment totalChunks.')
    }
    const reservedChars = Math.ceil(byteSize / 3) * 4
    if (reservedChars > MAX_ATTACHMENT_BASE64_CHARS || stagedTotalChars + reservedChars > MAX_STAGED_BASE64_BUDGET) {
      throw makePanelError('too_large', 'Attachment staging quota exceeded.')
    }
    const uploadId = crypto.randomUUID()
    stagedAttachments.set(uploadId, {
      name,
      mimeType,
      byteSize,
      totalChunks,
      chunks: new Array(totalChunks),
      received: 0,
      reservedChars,
      totalChars: 0,
      expiresAt: Date.now() + STAGED_ATTACHMENT_TTL_MS,
    })
    stagedTotalChars += reservedChars
    ensureStagedSweep()
    return { uploadId }
  }

  function appendStagedChunk(input) {
    const now = Date.now()
    pruneStagedAttachments(now)
    const uploadId = typeof input?.uploadId === 'string' ? input.uploadId.trim() : ''
    const index = input?.index
    const data = input?.data
    const entry = uploadId ? stagedAttachments.get(uploadId) : null
    if (!entry) {
      throw makePanelError('invalid_params', 'Attachment upload not found or expired.')
    }
    if (!Number.isInteger(index) || index < 0 || index >= entry.totalChunks) {
      throw makePanelError('invalid_params', 'Invalid attachment chunk index.')
    }
    if (typeof data !== 'string' || data.length === 0) {
      throw makePanelError('invalid_params', 'Invalid attachment chunk data.')
    }
    if (data.length > MAX_CHUNK_BASE64_CHARS) {
      throw makePanelError('too_large', 'Attachment chunk exceeds size limit.')
    }
    const prev = entry.chunks[index]
    const prevLen = typeof prev === 'string' ? prev.length : 0
    const nextTotalChars = entry.totalChars - prevLen + data.length
    if (nextTotalChars > MAX_ATTACHMENT_BASE64_CHARS) {
      throw makePanelError('too_large', 'Attachment exceeds 4 MB limit.')
    }
    const oldCost = stagedEntryCost(entry)
    const nextCost = Math.max(entry.reservedChars, nextTotalChars)
    if (stagedTotalChars - oldCost + nextCost > MAX_STAGED_BASE64_BUDGET) {
      throw makePanelError('too_large', 'Attachment staging quota exceeded.')
    }
    entry.chunks[index] = data
    if (prevLen === 0) entry.received += 1
    entry.totalChars = nextTotalChars
    stagedTotalChars = stagedTotalChars - oldCost + nextCost
    entry.expiresAt = now + STAGED_ATTACHMENT_TTL_MS
    return { ok: true, received: entry.received }
  }

  function discardStagedAttachments(input) {
    pruneStagedAttachments()
    if (input?.uploadIds !== undefined && !Array.isArray(input.uploadIds)) {
      throw makePanelError('invalid_params', 'uploadIds must be an array.')
    }
    const uploadIds = Array.isArray(input?.uploadIds) ? input.uploadIds : []
    for (const id of uploadIds) {
      if (typeof id === 'string' && id.trim()) {
        deleteStagedAttachment(id.trim())
      }
    }
    return { ok: true }
  }

  function validateAttachmentsInput(attachmentIds, inlineAttachments) {
    pruneStagedAttachments()
    if (attachmentIds.length + inlineAttachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw makePanelError('invalid_params', `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed.`)
    }
    const seen = new Set()
    for (const rawId of attachmentIds) {
      const uploadId = typeof rawId === 'string' ? rawId.trim() : ''
      if (!uploadId || seen.has(uploadId)) {
        throw makePanelError('invalid_params', 'Invalid or duplicate attachment uploadId.')
      }
      seen.add(uploadId)
      const entry = stagedAttachments.get(uploadId)
      if (!entry) {
        throw makePanelError('invalid_params', 'Attachment upload not found or expired.')
      }
      if (entry.received !== entry.totalChunks) {
        throw makePanelError('invalid_params', 'Attachment upload is incomplete.')
      }
      for (let i = 0; i < entry.totalChunks; i++) {
        if (typeof entry.chunks[i] !== 'string') {
          throw makePanelError('invalid_params', 'Attachment upload is incomplete.')
        }
      }
      if (entry.totalChars > MAX_ATTACHMENT_BASE64_CHARS) {
        throw makePanelError('too_large', 'Attachment exceeds 4 MB limit.')
      }
    }
    for (const item of inlineAttachments) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.dataBase64 === 'string' && item.dataBase64.length > MAX_ATTACHMENT_BASE64_CHARS) {
        throw makePanelError('too_large', 'Attachment exceeds 4 MB limit.')
      }
    }
  }

  function consumeAttachments(attachmentIds, inlineAttachments) {
    validateAttachmentsInput(attachmentIds, inlineAttachments)
    const resolved = []
    for (const rawId of attachmentIds) {
      const uploadId = rawId.trim()
      const entry = stagedAttachments.get(uploadId)
      deleteStagedAttachment(uploadId)
      resolved.push({
        name: entry.name,
        mimeType: entry.mimeType,
        dataBase64: entry.chunks.join(''),
      })
    }
    for (const item of inlineAttachments) {
      resolved.push(item)
    }
    return resolved
  }

  function consumePendingEnv(event) {
    prunePendingEnv()
    if (!pendingEnvQueue.length) return null
    const agent = String(event?.agent ?? '')
    const workspaceId = event?.workspaceId ?? null
    const workspaceKind = event?.workspaceKind ?? null

    // 1. Exact workspaceId + agent match
    if (workspaceId) {
      const idx = pendingEnvQueue.findIndex((item) => item.workspaceId === workspaceId && item.agent === agent)
      if (idx !== -1) return pendingEnvQueue.splice(idx, 1)[0]
    }
    // 2. Newly created worktree (workspaceId wasn't known before workspace.create)
    const idx = pendingEnvQueue.findIndex(
      (item) => item.workspaceId === null
        && item.agent === agent
        && (!item.workspaceKind || !workspaceKind || item.workspaceKind === workspaceKind),
    )
    if (idx !== -1) return pendingEnvQueue.splice(idx, 1)[0]
    return null
  }

  function updateStatusBar() {
    const text = connected
      ? (lastLinks.bound ? 'WildCrane' : 'WildCrane: Setup')
      : 'WildCrane: Offline'
    const tooltip = connected
      ? (lastLinks.bound
        ? 'WildCrane Runner connected — click to open board'
        : 'WildCrane Runner connected — sign in & bind repository')
      : 'WildCrane Runner offline'
    const tone = connected ? (lastLinks.bound ? 'success' : 'accent') : 'warning'
    void hostCall('statusBar.update', {
      id: STATUS_ITEM_ID,
      text,
      tooltip,
      tone,
      visible: true,
    }).catch(() => {})
  }

  async function readProjectDirs() {
    const dirs = new Set()
    let activeDir = null
    let context = null
    try {
      context = await hostCall('workspace.readContext')
    } catch {}
    try {
      const res = await hostCall('workspace.list')
      cachedWorkspaces = Array.isArray(res?.workspaces) ? res.workspaces : []
    } catch {}
    try {
      const res = await hostCall('project.list')
      cachedProjects = Array.isArray(res?.projects) ? res.projects : []
    } catch {}

    activeOrcaWorkspaceId = typeof context?.workspaceId === 'string' && context.workspaceId ? context.workspaceId : null
    const localWorkspaces = cachedWorkspaces.filter((w) => isLocalHost(w?.hostId) && typeof w?.path === 'string' && w.path.trim())
    const localProjects = cachedProjects.filter((p) => isLocalHost(p?.hostId) && typeof p?.path === 'string' && p.path.trim())

    if (activeOrcaWorkspaceId) {
      const ws = localWorkspaces.find((w) => w.id === activeOrcaWorkspaceId)
      if (ws) {
        const proj = ws.projectId ? localProjects.find((p) => p.id === ws.projectId) : null
        activeDir = (ws.kind === 'worktree' && proj?.path) ? proj.path.trim() : ws.path.trim()
      }
    }
    if (activeDir) dirs.add(activeDir)
    for (const proj of localProjects) {
      const p = proj.path.trim()
      dirs.add(p)
      activeDir ??= p
    }
    for (const ws of localWorkspaces) {
      const p = ws.path.trim()
      dirs.add(p)
      activeDir ??= p
    }
    activeProjectDir = activeDir
    return { activeDir, projectDirs: [...dirs], context }
  }

  function findOrcaTargets(projectDir) {
    const target = realpathSafe(projectDir)
    const localProjects = cachedProjects.filter((p) => isLocalHost(p?.hostId) && typeof p?.path === 'string' && p.path.trim())
    const localWorkspaces = cachedWorkspaces.filter((w) => isLocalHost(w?.hostId) && typeof w?.path === 'string' && w.path.trim())

    const matchedProject = localProjects.find((p) => realpathSafe(p.path) === target)
      || localProjects.find((p) => dirMatches(realpathSafe(p.path), target))
      || null

    let matchedWorkspace = localWorkspaces.find((w) => realpathSafe(w.path) === target) || null
    if (!matchedWorkspace && matchedProject) {
      const byProject = localWorkspaces.filter((w) => w.projectId === matchedProject.id)
      matchedWorkspace = byProject.find((w) => w.id === activeOrcaWorkspaceId)
        || byProject.find((w) => w.kind === 'folder')
        || byProject[0]
        || null
    }
    if (!matchedWorkspace) {
      matchedWorkspace = localWorkspaces.find((w) => dirMatches(realpathSafe(w.path), target)) || null
    }
    return { matchedProject, matchedWorkspace }
  }

  function ensureSharedPluginLauncher() {
    if (disposed || pluginChild) return
    if (!fs.existsSync(LAUNCHER_ENTRY)) return
    try {
      const child = spawn(process.execPath, [LAUNCHER_ENTRY, 'orca'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env },
      })
      pluginChild = child
      child.once('exit', () => {
        if (pluginChild === child) pluginChild = null
      })
      child.once('error', () => {
        if (pluginChild === child) pluginChild = null
      })
    } catch {}
  }

  function requestLinkFromRunner(projectDir) {
    if (!connected) return Promise.resolve(null)
    const id = crypto.randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingLinks.delete(id)
        resolve(null)
      }, 5_000)
      pendingLinks.set(id, { resolve, timer })
      if (!send({ type: 'orca.link_req', id, projectDir: projectDir || '' })) {
        clearTimeout(timer)
        pendingLinks.delete(id)
        resolve(null)
      }
    })
  }

  async function exchangeSidebarSession(sidebarUrl, projectDir) {
    const parsed = parseSidebarTicket(sidebarUrl)
    if (!parsed) return null
    try {
      const res = await fetch(`${parsed.origin}/embed/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: parsed.ticket, projectDir: projectDir || null }),
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) return null
      const data = await res.json()
      if (typeof data?.token !== 'string' || !data.token) return null
      proxyOrigin = parsed.origin
      proxyToken = data.token
      if (typeof data.webUrl === 'string' && data.webUrl) proxyWebUrl = data.webUrl.replace(/\/+$/, '')
      lastLinks = {
        ...lastLinks,
        signedIn: data.signedIn === true,
        bound: data.bound === true,
        projectId: typeof data.project === 'string' && data.project ? data.project : null,
        workspaceSlug: typeof data.workspaceSlug === 'string' && data.workspaceSlug ? data.workspaceSlug : null,
        projectDir: typeof data.projectDir === 'string' ? data.projectDir : projectDir ?? null,
        boardUrl: typeof data.boardUrl === 'string' && data.boardUrl ? data.boardUrl : lastLinks.boardUrl,
        settingsUrl: typeof data.settingsUrl === 'string' && data.settingsUrl ? data.settingsUrl : lastLinks.settingsUrl,
      }
      return data
    } catch {
      return null
    }
  }

  async function refreshLinks(givenDir, forceSession = false) {
    const projectDir = givenDir !== undefined ? givenDir : (await readProjectDirs()).activeDir
    lastLinks.projectDir = projectDir ?? null
    const fromRunner = await requestLinkFromRunner(projectDir)
    const resolved = fromRunner ?? await querySidebarViaSettingsServer(projectDir)
    if (resolved) {
      const prevSidebarUrl = lastLinks.sidebarUrl
      lastLinks = {
        ...lastLinks,
        bound: Boolean(resolved.bound),
        sidebarUrl: resolved.sidebarUrl || lastLinks.sidebarUrl,
        boardUrl: resolved.boardUrl || lastLinks.boardUrl,
        settingsUrl: resolved.settingsUrl || lastLinks.settingsUrl,
        projectDir: projectDir ?? null,
      }
      if (lastLinks.sidebarUrl && (forceSession || !proxyToken || !proxyOrigin || lastLinks.sidebarUrl !== prevSidebarUrl)) {
        await exchangeSidebarSession(lastLinks.sidebarUrl, projectDir)
      }
    }
    updateStatusBar()
    return lastLinks
  }

  async function ensureProxySession(forceRefresh = false) {
    if (!forceRefresh && proxyOrigin && proxyToken) {
      try {
        const qs = activeProjectDir ? `?projectDir=${encodeURIComponent(activeProjectDir)}` : ''
        const res = await fetch(`${proxyOrigin}/embed/state${qs}`, {
          headers: { 'x-wildcrane-sidebar': proxyToken },
          signal: AbortSignal.timeout(5_000),
        })
        if (res.ok) {
          const data = await res.json()
          if (typeof data.webUrl === 'string' && data.webUrl) proxyWebUrl = data.webUrl.replace(/\/+$/, '')
          lastLinks = {
            ...lastLinks,
            signedIn: data.signedIn === true,
            bound: data.bound === true,
            projectId: typeof data.project === 'string' && data.project ? data.project : null,
            workspaceSlug: typeof data.workspaceSlug === 'string' && data.workspaceSlug ? data.workspaceSlug : null,
            projectDir: typeof data.projectDir === 'string' ? data.projectDir : activeProjectDir,
            boardUrl: typeof data.boardUrl === 'string' && data.boardUrl ? data.boardUrl : null,
            settingsUrl: typeof data.settingsUrl === 'string' && data.settingsUrl ? data.settingsUrl : lastLinks.settingsUrl,
          }
          updateStatusBar()
          return true
        }
        if (res.status === 401 || res.status === 403) {
          proxyToken = null
        }
      } catch {
        proxyToken = null
      }
    }
    await refreshLinks(undefined, true)
    return Boolean(proxyOrigin && proxyToken)
  }

  async function proxyFetch(apiPath, init = {}, retried = false) {
    if (!proxyOrigin || !proxyToken) {
      const ok = await ensureProxySession(true)
      if (!ok) throw makePanelError('unavailable', 'WildCrane Runner is not connected.')
    }
    const headers = {
      ...(init.headers || {}),
      'x-wildcrane-sidebar': proxyToken,
    }
    const res = await fetch(`${proxyOrigin}/proxy/api${apiPath}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(30_000),
    })
    if ((res.status === 401 || res.status === 403) && !retried) {
      proxyToken = null
      const ok = await ensureProxySession(true)
      if (ok) return proxyFetch(apiPath, init, true)
    }
    return res
  }

  async function proxyJson(apiPath, init = {}) {
    const res = await proxyFetch(apiPath, init)
    const raw = await res.text()
    let data = null
    try {
      data = raw ? JSON.parse(raw) : null
    } catch {}
    if (!res.ok) {
      const code = data?.error?.code || data?.error || (res.status === 401 ? 'unauthenticated' : 'action_failed')
      const message = data?.error?.message || data?.message || `Request failed (${res.status})`
      throw makePanelError(
        code === 'conflict' || code === 'version_conflict' ? 'conflict'
          : res.status === 413 ? 'too_large'
            : res.status === 400 ? 'invalid_params'
              : 'action_failed',
        message,
      )
    }
    return data
  }

  function buildTaskUrl(taskKeyOrId) {
    const enc = encodeURIComponent(taskKeyOrId)
    if (cachedProjectHref) return `${proxyWebUrl}${cachedProjectHref}/tasks/${enc}`
    if (lastLinks.boardUrl) return `${lastLinks.boardUrl.replace(/\/+$/, '')}/tasks/${enc}`
    return `${proxyWebUrl}/tasks/${enc}`
  }

  function resolveStudioName(studioId) {
    const s = cachedStudios.get(studioId)
    if (!s) return studioId
    return s.name || s.names?.en || s.names?.zh || studioId
  }

  async function buildPanelState({ refresh = false } = {}) {
    await readProjectDirs()
    const hasProxy = await ensureProxySession(refresh)
    const runnerConnected = connected || hasProxy
    const orcaDispatch = readOrcaDispatchPref()

    const base = {
      runnerConnected,
      signedIn: lastLinks.signedIn,
      bound: lastLinks.bound,
      orcaDispatch,
      projectId: lastLinks.projectId,
      projectName: cachedProjectName,
      projectDir: lastLinks.projectDir ?? activeProjectDir,
      workspaceId: cachedWorkspaceId,
      boardUrl: lastLinks.boardUrl,
      settingsUrl: lastLinks.settingsUrl || DEFAULT_SETTINGS_URL,
      runtimes: [],
      discussions: [],
    }

    if (!hasProxy || !lastLinks.signedIn || !lastLinks.bound) {
      cachedWorkspaceId = null
      cachedProjectId = null
      cachedProjectName = null
      cachedProjectHref = null
      return { ...base, workspaceId: null, projectName: null }
    }

    try {
      const wsPage = await proxyJson('/v1/workspaces?limit=100')
      const workspaces = Array.isArray(wsPage?.data) ? wsPage.data : []
      const ws = (lastLinks.workspaceSlug
        ? workspaces.find((w) => w.slug?.toLowerCase() === lastLinks.workspaceSlug.toLowerCase())
        : null) || workspaces[0] || null

      cachedWorkspaceId = ws?.id ?? null
      if (!cachedWorkspaceId) return { ...base, workspaceId: null }

      const [projectsPage, runtimesRes, studiosPage] = await Promise.all([
        proxyJson(`/v1/projects?workspace=${encodeURIComponent(cachedWorkspaceId)}&limit=100`).catch(() => ({ data: [] })),
        proxyJson('/v1/runtimes').catch(() => null),
        proxyJson(`/v1/studios?workspace=${encodeURIComponent(cachedWorkspaceId)}&limit=100`).catch(() => ({ data: [] })),
      ])

      const projects = Array.isArray(projectsPage?.data) ? projectsPage.data : []
      const proj = (lastLinks.projectId ? projects.find((p) => p.id === lastLinks.projectId) : null)
        || projects.find((p) => p.general)
        || projects[0]
        || null

      cachedProjectId = proj?.id ?? lastLinks.projectId ?? null
      cachedProjectName = proj?.name ?? null
      cachedProjectHref = proj?.workspace_slug && proj?.slug
        ? `/projects/${encodeURIComponent(proj.workspace_slug)}/${encodeURIComponent(proj.slug)}`
        : cachedProjectId
          ? `/projects/${encodeURIComponent(cachedProjectId)}`
          : null

      cachedStudios = new Map()
      for (const st of Array.isArray(studiosPage?.data) ? studiosPage.data : []) {
        if (st?.id) cachedStudios.set(st.id, st)
      }

      const runnersById = new Map()
      for (const r of Array.isArray(runtimesRes?.runners) ? runtimesRes.runners : []) {
        if (r?.id) runnersById.set(r.id, r)
      }
      const globalConnectors = runtimesRes?.connectors || {}
      const runtimes = (Array.isArray(runtimesRes?.data) ? runtimesRes.data : []).map((r) => {
        const runnerObj = r.runner ? runnersById.get(r.runner) : null
        const connState = runnerObj?.connectors?.[r.connector]?.state ?? globalConnectors[r.connector]
        const available = Boolean(r.runner && runnerObj?.online !== false && runtimesRes?.runner_connected !== false && connState === 'ready')
        return {
          id: r.id,
          name: r.name || r.connector,
          connector: r.connector,
          available,
        }
      })

      const chatsQuery = cachedProjectId
        ? `/v1/chats?workspace=${encodeURIComponent(cachedWorkspaceId)}&limit=50&external=1&project=${encodeURIComponent(cachedProjectId)}`
        : `/v1/chats?workspace=${encodeURIComponent(cachedWorkspaceId)}&limit=50&external=1`
      const chatsPage = await proxyJson(chatsQuery).catch(() => ({ data: [] }))
      const discussions = []
      cachedDiscussionStates = new Map()
      for (const row of Array.isArray(chatsPage?.data) ? chatsPage.data : []) {
        if (!row?.discussion) continue
        const state = row.state === 'replying' || row.state === 'waiting_you' ? row.state : 'idle'
        cachedDiscussionStates.set(row.discussion, state)
        discussions.push({
          id: row.discussion,
          title: row.title || 'Untitled',
          state,
          updatedAt: row.last_message_at || '',
          ...(row.host ? { host: row.host } : {}),
        })
      }

      const boardUrl = lastLinks.boardUrl || (cachedProjectHref ? `${proxyWebUrl}${cachedProjectHref}` : proxyWebUrl)
      return {
        runnerConnected,
        signedIn: true,
        bound: true,
        orcaDispatch,
        projectId: cachedProjectId,
        projectName: cachedProjectName,
        projectDir: lastLinks.projectDir ?? activeProjectDir,
        workspaceId: cachedWorkspaceId,
        boardUrl,
        settingsUrl: lastLinks.settingsUrl || DEFAULT_SETTINGS_URL,
        runtimes,
        discussions,
      }
    } catch (error) {
      log(`state refresh error: ${error instanceof Error ? error.message : String(error)}`)
      return base
    }
  }

  function mapDiscussionOutput(raw) {
    const fallbackState = cachedDiscussionStates.get(raw.id)
    const state = mapDiscussionState(raw, fallbackState)
    const messages = (Array.isArray(raw.messages) ? raw.messages : []).map((m) => ({
      id: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      text: typeof m.body === 'string' ? m.body : '',
      createdAt: m.created_at || '',
      ...(Array.isArray(m.image_names) && m.image_names.length ? { imageNames: m.image_names } : {}),
      ...(Array.isArray(m.text_attachments) && m.text_attachments.length
        ? { textAttachments: m.text_attachments.map((t) => ({ name: t.name })) }
        : {}),
    }))
    const goals = (Array.isArray(raw.goals) ? raw.goals : [])
      .filter((g) => !g.dropped)
      .map((g) => ({
        id: g.id,
        title: g.title || '',
        body: formatGoalBody(g),
        studioName: resolveStudioName(g.studio),
        status: g.task ? 'started' : 'not_started',
        ...(g.task?.key ? { taskKey: g.task.key } : {}),
        ...(g.task ? { taskUrl: buildTaskUrl(g.task.key ?? g.task.id) } : {}),
      }))
    cachedDiscussionMeta.set(raw.id, {
      version: raw.version,
      goals: Array.isArray(raw.goals) ? raw.goals : [],
      project: raw.project ?? null,
    })
    return {
      id: raw.id,
      title: raw.title || '',
      state,
      runtimeId: raw.runtime ?? null,
      messages,
      goals,
      ...(raw.external ? { external: true, host: raw.host || null } : {}),
      ...(raw.failure ? { failure: raw.failure } : {}),
    }
  }

  function scheduleStatePush() {
    if (disposed || statePushTimer) return
    statePushTimer = setTimeout(() => {
      statePushTimer = null
      void buildPanelState().then((state) => {
        if (disposed) return
        try {
          orca?.panels?.post?.('wildcrane.state.changed', state)
        } catch {}
      })
    }, STATE_PUSH_THROTTLE_MS)
    statePushTimer.unref?.()
  }

  function queueDiscussionDelta(delta) {
    if (disposed || !delta || !delta.id) return
    if (pendingDelta && pendingDelta.id === delta.id) {
      pendingDelta.state = delta.state ?? pendingDelta.state
      if (delta.appendText && (!pendingDelta.messageId || pendingDelta.messageId === delta.messageId)) {
        pendingDelta.messageId = delta.messageId
        pendingDelta.appendText = (pendingDelta.appendText || '') + delta.appendText
      } else if (delta.appendText) {
        pendingDelta.refresh = true
      }
      if (delta.refresh) pendingDelta.refresh = true
    } else {
      if (pendingDelta) flushDiscussionDelta()
      pendingDelta = { ...delta }
    }
    if (!deltaFlushTimer) {
      deltaFlushTimer = setTimeout(flushDiscussionDelta, DELTA_THROTTLE_MS)
      deltaFlushTimer.unref?.()
    }
  }

  function flushDiscussionDelta() {
    if (deltaFlushTimer) {
      clearTimeout(deltaFlushTimer)
      deltaFlushTimer = null
    }
    if (!pendingDelta || disposed) {
      pendingDelta = null
      return
    }
    const payload = pendingDelta
    pendingDelta = null
    try {
      orca?.panels?.post?.('wildcrane.discussion.delta', payload)
    } catch {}
  }

  function stopReplyPoll() {
    if (replyPollTimer) {
      clearInterval(replyPollTimer)
      replyPollTimer = null
    }
  }

  function ensureReplyPoll() {
    if (disposed || !subscribedDiscussionId || replyPollTimer) return
    replyPollTimer = setInterval(() => {
      if (disposed || !subscribedDiscussionId) {
        stopReplyPoll()
        return
      }
      const id = subscribedDiscussionId
      void proxyJson(`/v1/discussions/${encodeURIComponent(id)}`)
        .then((raw) => {
          if (disposed || subscribedDiscussionId !== id || !raw) return
          const mapped = mapDiscussionOutput(raw)
          const lastMsg = mapped.messages[mapped.messages.length - 1]
          let pushedDelta = false
          if (lastMsg && lastMsg.role === 'assistant') {
            const prev = lastSubscribedTextByMsg.get(lastMsg.id)
            if (typeof prev === 'string' && lastMsg.text.startsWith(prev) && lastMsg.text.length > prev.length) {
              const appendText = lastMsg.text.slice(prev.length)
              lastSubscribedTextByMsg.set(lastMsg.id, lastMsg.text)
              queueDiscussionDelta({ id, state: mapped.state, messageId: lastMsg.id, appendText })
              pushedDelta = true
            } else if (prev !== lastMsg.text) {
              lastSubscribedTextByMsg.set(lastMsg.id, lastMsg.text)
              queueDiscussionDelta({ id, state: mapped.state, refresh: true })
              pushedDelta = true
            }
          }
          if (mapped.state !== 'replying') {
            stopReplyPoll()
            if (!pushedDelta) queueDiscussionDelta({ id, state: mapped.state, refresh: true })
            scheduleStatePush()
          }
        })
        .catch(() => {})
    }, REPLY_POLL_MS)
    replyPollTimer.unref?.()
  }

  function stopSseStream() {
    if (sseRetryTimer) {
      clearTimeout(sseRetryTimer)
      sseRetryTimer = null
    }
    if (sseAbort) {
      sseAbort.abort()
      sseAbort = null
    }
    sseRunning = false
  }

  function startSseStream() {
    if (disposed || sseRunning || !proxyOrigin || !proxyToken || !lastLinks.signedIn) return
    sseRunning = true
    const controller = new AbortController()
    sseAbort = controller

    void (async () => {
      try {
        const headers = {
          accept: 'text/event-stream',
          'x-wildcrane-sidebar': proxyToken,
          ...(lastSseEventId ? { 'last-event-id': lastSseEventId } : {}),
        }
        const res = await fetch(`${proxyOrigin}/proxy/api/v1/events/stream`, {
          headers,
          signal: controller.signal,
        })
        if (!res.ok || !res.body) throw new Error(`sse_${res.status}`)
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
        let buf = ''
        for (;;) {
          const { value, done } = await reader.read()
          if (done || disposed || controller.signal.aborted) break
          buf += value
          let cut
          while ((cut = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, cut)
            buf = buf.slice(cut + 2)
            const data = block
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n')
            if (!data) continue
            let ev
            try {
              ev = JSON.parse(data)
            } catch {
              continue
            }
            if (ev?.id) lastSseEventId = String(ev.id)
            if (ev?.type === 'discussion.updated' || ev?.type === 'chat.updated') {
              const targetId = ev?.data?.discussion
              if (subscribedDiscussionId && (!targetId || targetId === subscribedDiscussionId)) {
                const rawState = ev?.data?.state
                const state = rawState === 'replying' || rawState === 'waiting_you' ? rawState : 'idle'
                const appendText = typeof ev?.data?.appendText === 'string' ? ev.data.appendText : undefined
                const messageId = typeof ev?.data?.messageId === 'string' ? ev.data.messageId : undefined
                queueDiscussionDelta({
                  id: subscribedDiscussionId,
                  state,
                  ...(appendText ? { messageId, appendText } : { refresh: true }),
                })
                if (state === 'replying') ensureReplyPoll()
              }
              scheduleStatePush()
            }
          }
        }
      } catch {
        // Retry while active.
      } finally {
        if (sseAbort === controller) {
          sseAbort = null
          sseRunning = false
        }
        if (!disposed && subscribedDiscussionId && proxyOrigin && proxyToken && lastLinks.signedIn) {
          sseRetryTimer = setTimeout(() => {
            sseRetryTimer = null
            startSseStream()
          }, 3_000)
          sseRetryTimer.unref?.()
        }
      }
    })()
  }

  async function registerWithRunner() {
    if (!connected) return
    const { projectDirs, activeDir } = await readProjectDirs()
    const { subject, generation } = readAccountIdentity()
    lastIdentity = { subject, generation }
    const sessionsObj = Object.fromEntries(sessions.entries())
    send({
      type: 'orca.register',
      subject,
      generation,
      projectDirs,
      sessions: sessionsObj,
    })
    await refreshLinks(activeDir)
  }

  function emitSessionExited(terminalId, exitCode) {
    const active = activeJobs.get(terminalId)
    if (!active) return
    activeJobs.delete(terminalId)
    const held = sessions.get(active.taskId)
    if (held?.terminalId === terminalId) sessions.delete(active.taskId)
    send({
      type: 'orca.session_state',
      jobId: active.jobId,
      taskId: active.taskId,
      terminalId,
      state: 'exited',
      ...(typeof exitCode === 'number' ? { exitCode } : {}),
    })
    if (activeJobs.size === 0 && exitPollTimer) {
      clearInterval(exitPollTimer)
      exitPollTimer = null
    }
  }

  async function pollActiveTerminals() {
    if (disposed || activeJobs.size === 0) {
      if (exitPollTimer) {
        clearInterval(exitPollTimer)
        exitPollTimer = null
      }
      return
    }
    const now = Date.now()
    const byWorkspace = new Map()
    for (const [terminalId, job] of activeJobs.entries()) {
      if (now - job.startedAt < EXIT_GRACE_MS) continue
      const wsId = job.workspaceId || ''
      if (!wsId) continue
      if (!byWorkspace.has(wsId)) byWorkspace.set(wsId, [])
      byWorkspace.get(wsId).push(terminalId)
    }

    for (const [workspaceId, terminalIds] of byWorkspace.entries()) {
      const liveIds = new Set()
      let inspected = false
      try {
        const res = await hostCall('agents.list', { workspaceId })
        if (Array.isArray(res?.agents)) {
          inspected = true
          for (const a of res.agents) {
            if (a?.terminalId) liveIds.add(a.terminalId)
          }
        }
      } catch {}
      try {
        const res = await hostCall('terminal.list', { workspaceId })
        if (Array.isArray(res?.terminals)) {
          inspected = true
          for (const t of res.terminals) {
            if (t?.id) liveIds.add(t.id)
          }
        }
      } catch {}
      if (!inspected) continue
      for (const tid of terminalIds) {
        if (!liveIds.has(tid)) emitSessionExited(tid)
      }
    }
  }

  function ensureExitPoll() {
    if (disposed || exitPollTimer || activeJobs.size === 0) return
    exitPollTimer = setInterval(() => {
      void pollActiveTerminals()
    }, EXIT_POLL_MS)
    exitPollTimer.unref?.()
  }

  async function handleDispatch(msg) {
    const { jobId, mode, taskId, taskKey, projectDir, runtime, isolation, prompt, env, workspaceId, terminalId } = msg
    let pendingToken = null
    try {
      const known = mode === 'followup' ? sessions.get(taskId) : undefined
      const compatibleKnown = known && (!known.isolation || known.isolation === isolation) ? known : undefined
      const targetTerminalId = terminalId || compatibleKnown?.terminalId
      const targetWorkspaceId = workspaceId || compatibleKnown?.workspaceId

      // 1. Follow-up on an existing live terminal uses terminal.sendText.
      if (mode === 'followup' && targetTerminalId) {
        try {
          const sent = await hostCall('terminal.sendText', {
            terminalId: targetTerminalId,
            text: prompt,
            enter: true,
          })
          if (sent?.accepted !== false) {
            sessions.set(taskId, { workspaceId: targetWorkspaceId || '', terminalId: targetTerminalId, isolation })
            activeJobs.set(targetTerminalId, { jobId, taskId, workspaceId: targetWorkspaceId || '', startedAt: Date.now() })
            ensureExitPoll()
            send({ type: 'orca.dispatch_ack', jobId, ok: true, workspaceId: targetWorkspaceId, terminalId: targetTerminalId })
            return
          }
        } catch {
          sessions.delete(taskId)
        }
      }

      // 2. Resolve Orca project / workspace IDs from local projectDir.
      let { matchedProject, matchedWorkspace } = findOrcaTargets(projectDir)
      if (!matchedProject && !matchedWorkspace) {
        await readProjectDirs()
        ;({ matchedProject, matchedWorkspace } = findOrcaTargets(projectDir))
      }

      const agent = runtime === 'claude-code' ? 'claude' : String(runtime || 'claude')
      const launchEnv = {
        ...(env && typeof env === 'object' ? env : {}),
        WILDCRANE_TASK_KEY: taskKey || '',
      }

      let nextWorkspaceId = targetWorkspaceId || ''
      let nextTerminalId = ''

      if (isolation === 'worktree' && !nextWorkspaceId) {
        if (!matchedProject?.id) {
          send({ type: 'orca.dispatch_ack', jobId, ok: false, error: 'orca_project_not_found' })
          return
        }
        pendingToken = enqueuePendingEnv({
          workspaceId: null,
          projectId: matchedProject.id,
          workspaceKind: 'worktree',
          agent,
          env: launchEnv,
        })
        const created = await hostCall('workspace.create', {
          projectId: matchedProject.id,
          ...(matchedProject.hostId ? { hostId: matchedProject.hostId } : {}),
          name: taskKey || taskId,
          agent,
          prompt,
          open: true,
        })
        nextWorkspaceId = created?.workspaceId || ''
        nextTerminalId = created?.terminalId || ''
        if (!nextTerminalId && nextWorkspaceId) {
          removePendingEnv(pendingToken)
          pendingToken = enqueuePendingEnv({
            workspaceId: nextWorkspaceId,
            projectId: matchedProject.id,
            workspaceKind: 'worktree',
            agent,
            env: launchEnv,
          })
          const launched = await hostCall('agent.launch', {
            workspaceId: nextWorkspaceId,
            agent,
            prompt,
          })
          nextTerminalId = launched?.terminalId || ''
        }
      } else {
        if (!nextWorkspaceId) nextWorkspaceId = matchedWorkspace?.id || ''
        if (!nextWorkspaceId) {
          send({ type: 'orca.dispatch_ack', jobId, ok: false, error: 'orca_workspace_not_found' })
          return
        }
        pendingToken = enqueuePendingEnv({
          workspaceId: nextWorkspaceId,
          projectId: matchedProject?.id ?? null,
          workspaceKind: null,
          agent,
          env: launchEnv,
        })
        const launched = await hostCall('agent.launch', {
          workspaceId: nextWorkspaceId,
          agent,
          prompt,
        })
        nextTerminalId = launched?.terminalId || ''
      }

      if (!nextTerminalId) {
        send({ type: 'orca.dispatch_ack', jobId, ok: false, error: 'orca_missing_terminal_id' })
        return
      }

      sessions.set(taskId, { workspaceId: nextWorkspaceId, terminalId: nextTerminalId, isolation })
      activeJobs.set(nextTerminalId, { jobId, taskId, workspaceId: nextWorkspaceId, startedAt: Date.now() })
      ensureExitPoll()
      send({
        type: 'orca.dispatch_ack',
        jobId,
        ok: true,
        ...(nextWorkspaceId ? { workspaceId: nextWorkspaceId } : {}),
        terminalId: nextTerminalId,
      })
    } catch (error) {
      if (pendingToken) removePendingEnv(pendingToken)
      send({
        type: 'orca.dispatch_ack',
        jobId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function handleStop(msg) {
    const { terminalId } = msg
    if (!terminalId) return
    try {
      await hostCall('terminal.close', { terminalId })
    } catch {
      try {
        await hostCall('terminal.sendText', { terminalId, text: '\x03', enter: false })
      } catch {}
    }
  }

  function handleAgentStatus(event) {
    const terminalId = event?.terminalId
    if (!terminalId) return
    const active = activeJobs.get(terminalId)
    if (!active) return
    const state = normalizeOrcaStatus(event?.state ?? event?.status)
    const exitCode = typeof event?.exitCode === 'number' ? event.exitCode : undefined
    send({
      type: 'orca.session_state',
      jobId: active.jobId,
      taskId: active.taskId,
      terminalId,
      state,
      ...(exitCode !== undefined ? { exitCode } : {}),
    })
    if (state === 'idle' || state === 'exited') {
      activeJobs.delete(terminalId)
      if (state === 'exited') {
        const held = sessions.get(active.taskId)
        if (held?.terminalId === terminalId) sessions.delete(active.taskId)
      }
      if (activeJobs.size === 0 && exitPollTimer) {
        clearInterval(exitPollTimer)
        exitPollTimer = null
      }
    }
  }

  function handleWorkspaceChanged(event) {
    const context = event?.context ?? null
    const wsId = context?.workspaceId ?? null
    if (wsId && Array.isArray(context?.terminals)) {
      const liveIds = new Set(context.terminals.map((t) => t?.id).filter(Boolean))
      const now = Date.now()
      for (const [terminalId, job] of [...activeJobs.entries()]) {
        if (job.workspaceId === wsId && now - job.startedAt >= EXIT_GRACE_MS && !liveIds.has(terminalId)) {
          emitSessionExited(terminalId)
        }
      }
    }
    if (wsId !== activeOrcaWorkspaceId) {
      activeOrcaWorkspaceId = wsId
      void registerWithRunner().then(() => scheduleStatePush())
    }
  }

  function handleWorkspaceRemoved(event) {
    const removedIds = new Set([event?.workspaceId, event?.workspaceListId].filter(Boolean))
    if (removedIds.size > 0) {
      for (const [terminalId, job] of [...activeJobs.entries()]) {
        if (removedIds.has(job.workspaceId)) emitSessionExited(terminalId)
      }
      for (const [taskId, ref] of [...sessions.entries()]) {
        if (removedIds.has(ref.workspaceId)) sessions.delete(taskId)
      }
    }
    void registerWithRunner().then(() => scheduleStatePush())
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer) return
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt++, RECONNECT_DELAYS_MS.length - 1)]
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connectRunner()
    }, delay)
    reconnectTimer.unref?.()
  }

  function connectRunner() {
    if (disposed || sock) return
    const socketPath = runnerSocketPath()
    const peer = net.connect(socketPath)
    sock = peer
    let shook = false
    const lines = createInterface({ input: peer })

    const cleanup = () => {
      if (sock === peer) sock = null
      const wasConnected = connected
      connected = false
      lines.close()
      for (const [id, pending] of pendingLinks) {
        clearTimeout(pending.timer)
        pending.resolve(null)
        pendingLinks.delete(id)
      }
      if (wasConnected) {
        updateStatusBar()
        scheduleStatePush()
      }
      if (!disposed) {
        ensureSharedPluginLauncher()
        scheduleReconnect()
      }
    }

    peer.on('error', () => {
      if (!shook) ensureSharedPluginLauncher()
    })
    peer.once('close', cleanup)

    lines.on('line', (line) => {
      if (!line.trim()) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (!shook) {
        shook = true
        if (msg?.orcaBridge !== 1) {
          peer.destroy()
          return
        }
        connected = true
        reconnectAttempt = 0
        void registerWithRunner().then(() => scheduleStatePush())
        return
      }
      if (msg?.type === 'orca.link_res' && typeof msg.id === 'string') {
        const pending = pendingLinks.get(msg.id)
        if (pending) {
          clearTimeout(pending.timer)
          pendingLinks.delete(msg.id)
          pending.resolve(msg)
        }
        return
      }
      if (msg?.type === 'orca.dispatch') {
        void handleDispatch(msg)
        return
      }
      if (msg?.type === 'orca.stop') {
        void handleStop(msg)
      }
    })
  }

  function registerOrcaContributions() {
    // 1. Inject short-lived WildCrane task dispatch env variables via agent.launch.before.
    if (orca?.hooks?.on) {
      const sub = orca.hooks.on('agent.launch.before', (event, next) => {
        if (!event || typeof event !== 'object') return
        const matched = consumePendingEnv(event)
        if (!matched) return
        return next({
          ...event,
          env: {
            ...(event.env && typeof event.env === 'object' ? event.env : {}),
            ...matched.env,
          },
        })
      })
      if (sub) disposables.push(sub)
    }

    // 2. Subscribe to declared Orca events.
    if (orca?.events?.on) {
      const subs = [
        orca.events.on('agent.status.changed', handleAgentStatus),
        orca.events.on('workspace.changed', handleWorkspaceChanged),
        orca.events.on('workspace.removed', handleWorkspaceRemoved),
      ]
      for (const sub of subs) if (sub) disposables.push(sub)
    }

    // 3. Register declared commands (Worker opens external URLs via OS fallback).
    if (orca?.commands?.register) {
      const c1 = orca.commands.register('wildcrane.openBoard', async () => {
        const links = await refreshLinks()
        openExternalFallback(links.boardUrl || links.settingsUrl || DEFAULT_SETTINGS_URL)
      })
      const c2 = orca.commands.register('wildcrane.openSettings', async () => {
        const links = await refreshLinks()
        openExternalFallback(links.settingsUrl || DEFAULT_SETTINGS_URL)
      })
      if (c1) disposables.push(c1)
      if (c2) disposables.push(c2)
    }

    // 4. Register offline panel RPC handlers.
    if (orca?.panels?.handle) {
      const handlers = [
        orca.panels.handle('wildcrane.state', async (input) => {
          const state = await buildPanelState({ refresh: Boolean(input?.refresh) })
          if (state.signedIn && state.bound) startSseStream()
          return state
        }),
        orca.panels.handle('wildcrane.discussion.get', async (input) => {
          const id = typeof input?.id === 'string' ? input.id.trim() : ''
          if (!id) throw makePanelError('invalid_params', 'Missing discussion id.')
          const raw = await proxyJson(`/v1/discussions/${encodeURIComponent(id)}`)
          const mapped = mapDiscussionOutput(raw)
          if (subscribedDiscussionId === id) {
            lastSubscribedTextByMsg = new Map(mapped.messages.map((m) => [m.id, m.text]))
            if (mapped.state === 'replying') ensureReplyPoll()
            else stopReplyPoll()
          }
          return mapped
        }),
        orca.panels.handle('wildcrane.attachment.begin', async (input) => beginStagedAttachment(input)),
        orca.panels.handle('wildcrane.attachment.chunk', async (input) => appendStagedChunk(input)),
        orca.panels.handle('wildcrane.attachment.discard', async (input) => discardStagedAttachments(input)),
        orca.panels.handle('wildcrane.discussion.create', async (input) => {
          const body = typeof input?.body === 'string' ? input.body : ''
          if (input?.attachmentIds !== undefined && !Array.isArray(input.attachmentIds)) {
            throw makePanelError('invalid_params', 'attachmentIds must be an array.')
          }
          if (input?.attachments !== undefined && !Array.isArray(input.attachments)) {
            throw makePanelError('invalid_params', 'attachments must be an array.')
          }
          const attachmentIds = Array.isArray(input?.attachmentIds) ? input.attachmentIds : []
          const inlineAttachments = Array.isArray(input?.attachments) ? input.attachments : []
          const idempotencyKey = typeof input?.idempotencyKey === 'string' && input.idempotencyKey
            ? input.idempotencyKey
            : crypto.randomUUID()
          if (!body.trim() && attachmentIds.length === 0 && inlineAttachments.length === 0) {
            throw makePanelError('invalid_params', 'Message body or attachment is required.')
          }
          validateAttachmentsInput(attachmentIds, inlineAttachments)
          if (!cachedWorkspaceId) await buildPanelState()
          if (!cachedWorkspaceId) throw makePanelError('unavailable', 'Project is not bound.')
          const attachments = consumeAttachments(attachmentIds, inlineAttachments)
          const { images, text_attachments } = splitAttachments(attachments)
          const payload = {
            workspace: cachedWorkspaceId,
            ...(cachedProjectId ? { project: cachedProjectId } : {}),
            body,
            ...(input?.runtimeId ? { runtime: input.runtimeId } : {}),
            ...(images.length ? { images } : {}),
            ...(text_attachments.length ? { text_attachments } : {}),
          }
          const created = await proxyJson('/v1/discussions', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': idempotencyKey,
            },
            body: JSON.stringify(payload),
          })
          scheduleStatePush()
          return { id: created.id }
        }),
        orca.panels.handle('wildcrane.discussion.reply', async (input) => {
          const id = typeof input?.id === 'string' ? input.id.trim() : ''
          const body = typeof input?.body === 'string' ? input.body : ''
          if (input?.attachmentIds !== undefined && !Array.isArray(input.attachmentIds)) {
            throw makePanelError('invalid_params', 'attachmentIds must be an array.')
          }
          if (input?.attachments !== undefined && !Array.isArray(input.attachments)) {
            throw makePanelError('invalid_params', 'attachments must be an array.')
          }
          const attachmentIds = Array.isArray(input?.attachmentIds) ? input.attachmentIds : []
          const inlineAttachments = Array.isArray(input?.attachments) ? input.attachments : []
          const idempotencyKey = typeof input?.idempotencyKey === 'string' && input.idempotencyKey
            ? input.idempotencyKey
            : crypto.randomUUID()
          if (!id || (!body.trim() && attachmentIds.length === 0 && inlineAttachments.length === 0)) {
            throw makePanelError('invalid_params', 'Discussion id and message body are required.')
          }
          const attachments = consumeAttachments(attachmentIds, inlineAttachments)
          const { images, text_attachments } = splitAttachments(attachments)
          const payload = {
            body,
            ...(input?.runtimeId ? { runtime: input.runtimeId } : {}),
            ...(images.length ? { images } : {}),
            ...(text_attachments.length ? { text_attachments } : {}),
          }
          await proxyJson(`/v1/discussions/${encodeURIComponent(id)}/chat`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': idempotencyKey,
            },
            body: JSON.stringify(payload),
          })
          if (subscribedDiscussionId === id) ensureReplyPoll()
          scheduleStatePush()
          return { accepted: true }
        }),
        orca.panels.handle('wildcrane.goal.start', async (input) => {
          const discussionId = typeof input?.discussionId === 'string' ? input.discussionId.trim() : ''
          const goalId = typeof input?.goalId === 'string' ? input.goalId.trim() : ''
          if (!discussionId || !goalId) {
            throw makePanelError('invalid_params', 'Discussion id and goal id are required.')
          }
          let meta = cachedDiscussionMeta.get(discussionId)
          if (!meta) {
            const raw = await proxyJson(`/v1/discussions/${encodeURIComponent(discussionId)}`)
            mapDiscussionOutput(raw)
            meta = cachedDiscussionMeta.get(discussionId)
          }
          const goal = meta?.goals?.find((g) => g.id === goalId)
          const action = goal && goal.review_plan == null ? 'refine' : 'start'
          const project = meta?.project || cachedProjectId || undefined
          const task = await proxyJson(
            `/v1/discussions/${encodeURIComponent(discussionId)}/goals/${encodeURIComponent(goalId)}/start`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                ...(project ? { project } : {}),
                ...(meta?.version != null ? { expectedVersion: meta.version } : {}),
                action,
              }),
            },
          )
          const taskKey = task?.key || task?.id || ''
          scheduleStatePush()
          return {
            taskId: task?.id || '',
            taskKey,
            taskUrl: buildTaskUrl(taskKey || task?.id || ''),
          }
        }),
        orca.panels.handle('wildcrane.discussion.subscribe', async (input) => {
          const nextId = typeof input?.id === 'string' && input.id.trim() ? input.id.trim() : null
          subscribedDiscussionId = nextId
          lastSubscribedTextByMsg = new Map()
          stopReplyPoll()
          if (nextId) {
            startSseStream()
          } else {
            stopSseStream()
          }
          return { ok: true }
        }),
      ]
      for (const sub of handlers) if (sub) disposables.push(sub)
    }
  }

  return {
    async start() {
      registerOrcaContributions()
      updateStatusBar()
      ensureSharedPluginLauncher()
      connectRunner()
      void refreshLinks()
      watchTimer = setInterval(() => {
        const now = readAccountIdentity()
        if (now.subject !== lastIdentity.subject || now.generation !== lastIdentity.generation) {
          lastIdentity = now
          proxyToken = null
          stopSseStream()
          if (sock) sock.destroy()
          else connectRunner()
          scheduleStatePush()
        }
      }, 2_000)
      watchTimer.unref?.()
    },
    async stop() {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (watchTimer) clearInterval(watchTimer)
      if (exitPollTimer) clearInterval(exitPollTimer)
      if (deltaFlushTimer) clearTimeout(deltaFlushTimer)
      if (statePushTimer) clearTimeout(statePushTimer)
      stopReplyPoll()
      stopSseStream()
      clearStagedAttachments()
      reconnectTimer = null
      watchTimer = null
      exitPollTimer = null
      deltaFlushTimer = null
      statePushTimer = null
      if (sock) sock.destroy()
      sock = null
      if (pluginChild && pluginChild.exitCode === null) {
        try {
          pluginChild.kill('SIGTERM')
        } catch {}
      }
      pluginChild = null
      for (const item of disposables) {
        try {
          if (typeof item === 'function') item()
          else if (typeof item?.dispose === 'function') item.dispose()
        } catch {}
      }
      disposables.length = 0
    },
  }
}

let activeWorker = null

export default async function activate(orca) {
  if (activeWorker) await activeWorker.stop()
  activeWorker = createWildCraneWorker(orca)
  await activeWorker.start()
}

export async function deactivate() {
  if (!activeWorker) return
  const current = activeWorker
  activeWorker = null
  await current.stop()
}
