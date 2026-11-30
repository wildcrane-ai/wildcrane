import type { AssetInput } from '../../artifact-sdk/src/internal/asset-store'
import type { ArchiveCompletionReceipt } from '../../cli/src/lib/shared/delivery-evidence'
import type { SourceProblem } from '../../cli/src/lib/shared/preview-blocks'
// A stand-in for Cloud's /v1/runner routes, holding the migration's rules in memory: one
// Runner per account, a job claimed once, a lapsed lease refused. It also holds one project's
// board files (#2081, #2114) and one task's artifacts, for the task folder (#2037).
// A job's log arrives over a WebSocket, as the job's `RunLog` takes it (#2085), and so does
// the Runner's presence when `presence` is on (#2163).

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo, Socket } from 'node:net'

export interface FakeJob {
  sessionKind?: import('../src/api').Job['sessionKind']
  taskReview?: import('../src/api').Job['taskReview']
  reviewAtDispatch?: boolean
  handoff?: import('../src/api').Job['handoff']
  id: string
  runtime: 'claude-code' | 'codex' | 'cursor' | 'opencode' | 'kimi' | 'dsh' | 'zcode' | 'grok' | 'antigravity'
  runtimeId?: string | null
  model?: string | null
  settings?: Record<string, string> | null
  test?: boolean
  secret?: boolean
  secrets?: Record<string, string | null> | null
  projectDir: string | null
  project?: string | null
  task?: string | null
  number?: number | null
  studio?: string | null
  recoveryOf?: string | null
  syncRecoveryOf?: string | null
  manualRecovery?: boolean
  retryReplay?: boolean
  resume?: string | null
  resumeCostUsd?: number | null
  fork?: boolean
  transcript?: string | null
  flow?: { phase?: 'implement' | 'land'; land_from?: string; delivery_id?: string; review_stages?: string[]; review_revision?: number; session_from?: string; sync_recovery_of?: string; resume_execution?: string; verb: string; studio: string; card?: number; text?: string; title?: string; resume?: boolean; replan?: boolean; skip_plan?: boolean; metadata?: Record<string, unknown> } | null
  discussion?: { id: string; workspace: string; version?: number; goals: Record<string, unknown>[] } | null
  chat?: { message: string; body: string } | null
  replyInput?: import('../src/api').Job['replyInput']
  review?: { tasks: string[] } | null
  agent?: { name: string; studio?: string; tasks?: { id: string; number: number }[] } | null
  prompt: string
  language?: 'zh' | 'en' | null
  languageLine?: string
  attachments: { name: string; content: string }[]
  state: 'waiting' | 'claimed' | 'finished'
  machine?: string
  outcome?: string
  reason?: string
  taskRecovery?: import('../src/api').TaskRecovery
  report?: import('../src/api').JobReport & Record<string, unknown>
  events: { seq: number; text: string; kind?: string; data?: Record<string, unknown> }[]
  claims: number
  leaseLost?: boolean
  /** Its chat asked it to stop, said on the next renewal (#2133). */
  stop?: boolean
  /** The Runner said its log is complete. */
  logEnded?: boolean
  /** Whether the log was complete when the job finished. */
  finishedLogEnded?: boolean
}

export interface FakeAlert {
  id: string
  kind: 'review' | 'done' | 'failed' | 'comment'
  task: string
  task_title: string
  phase: number | null
  comment?: { id: string; author: { email?: string; handle?: string | null }; body: string } | null
  shown?: boolean
  read?: boolean
}

type Send = (status: number, value: unknown) => void
const BYTES = Symbol('bytes')

export interface FakeTask {
  review?: import('../src/api').Job['taskReview']
  previewInputs?: import('../../cli/src/lib/shared/review-plan').SavedPreviewInputs
  project?: string
  artifacts: Map<string, Buffer[]>
  /** The studio version the task runs on (#2040); none for a task made before. */
  studio?: { studio: string; version: number; files: Record<string, string>; builtin?: boolean }
  title?: string
  request?: string
  context?: { studio?: string }
}

export class FakeCloud {
  multipartSize: number | null = null
  multipartUploads = new Map<string, Buffer[]>()
  task: FakeTask = { artifacts: new Map() }
  /** A task's status as `GET /v1/tasks/{id}` answers it; `gone` is no such task, `down` a failing read. */
  taskStatus: Record<string, string> = {}
  taskDetails: Record<string, { card_version?: number; last_job?: string; landing?: import('../src/api').JobReport['landing'] }> = {}
  replyApprovals: { job: string; fields: Record<string, unknown>; card: string | null }[] = []
  /** The workspace's own studios' files, by id (#2004). */
  studios: Record<string, Record<string, string>> = {}
  /** What the workspace's rejection review has not learned, and each batch marked learned. */
  rejections: { tasks: Record<string, unknown>[] } = { tasks: [] }
  reviewed: { tasks: string[] }[] = []
  /** The workspace's board (#2114): each file with the `seq` it was last written at; null once
   *  deleted. `prj_1`'s files under `projects/prj_1/`, the shared memory under `memory/`. */
  board = new Map<string, { content: string | null; seq: number }>()
  head = 0
  /** `METHOD /path` of every task folder call, in order. */
  log: string[] = []
  /** Runs just before the next board write lands, as another writer would. */
  beforeNextCommit: (() => void) | null = null
  beforeNextBoardRead: (() => void) | null = null
  previewProblems?: (path: string, content: string) => SourceProblem[]
  /** Every call fails as if Cloud could not be reached. */
  offline = false
  beforeReadJob: ((id: string) => void | Promise<void>) | null = null
  registrationUnavailable = 0
  uploads = new Map<string, Buffer>()
  uploadFailure: { after: number; code: string } | null = null
  beforeNextUpload: (() => void) | null = null
  closedArtifacts = new Set<string>()
  refusedUploads = new Map<string, string>()
  unreachableArtifacts = new Set<string>()
  serviceUnavailableUploads = false
  unavailableUploadTypes = new Set<string>()
  boardTimeouts = 0
  boardWritesUnavailable = false
  refuseBoardWrite?: (job: string | null, files: import('../src/api').BoardWrite[]) => string | undefined
  refuseJobFinish?: (job: string, report?: import('../src/api').JobReport) => string | undefined
  cancelTask?: (task: string, body: { reason?: string; discard: boolean }) => { status: number; value: unknown }
  taskCancelReasons: Record<string, string> = {}
  completeArchives?: (body: any) => { receipts?: ArchiveCompletionReceipt[] } | null
  loseVersionReply = false
  private lostVersion?: { key: string; version: number }
  /** The type each artifact was made with. */
  types = new Map<string, string>()
  jobs = new Map<string, FakeJob>()
  onClaim?: (id: string) => 'unavailable' | 'lose-response' | undefined
  jobFinishes: { job: string; outcome: string }[] = []
  unavailableJobRead: string | null = null
  replyHistoryReads: string[] = []
  replyHistories = new Map<string, import('../src/api').ReplyHistoryMessage[]>()
  runner: { machineId: string; machineName: string; live: boolean; notify?: boolean } | null = null
  alerts: FakeAlert[] = []
  folders: { project: string; name: string; path: string; notify: boolean; machine: string }[] = []
  /** The account's projects with no folder anywhere yet (#2022). */
  others: { project: string; name: string; workspace: string; workspace_name: string; personal: boolean }[] = []
  /** Claude Code and Codex sessions' discussions, by the session they were opened for. */
  draftGoals: Record<string, unknown>[] = []
  draftVersion = 1
  draftWrites = 0
  draftBodies: Record<string, unknown>[] = []
  discussions: { id: string; request: string; project: string | null }[] = []
  inbox: { review: unknown[]; running: unknown[] } = { review: [], running: [] }
  /** This computer's running and queued tasks (#18), and every stop asked for. */
  machineTasks: Record<string, unknown>[] = []
  stops: string[] = []
  /** The archived tasks this computer reviews, chat or none (#2065, #165). */
  chats: { task: string; project: string; number: number; archivedAt: string }[] = []
  reviewProjects?: import('../src/api').ReviewProject[]
  /** Each task's chat as Cloud keeps it (#2110); a task with none answers 404. */
  taskChats: Record<string, { id: string; role: 'user' | 'agent'; body: string; created_at: string }[]> = {}
  /** Each task's decisions, oldest first, two a page (#212). */
  taskDecisions: Record<string, { id: string; comment: string; created_at: string }[]> = {}
  failArtifactRead: string | null = null
  versionContent = new Map<string, unknown>()
  assetVersions = new Map<string, AssetInput>()
  private assetBlobData = new Map<string, Buffer>()

  seedAssetEntry(bytes: Buffer, content_type: string) {
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    this.assetBlobData.set(sha256, bytes)
    return { source: { sha256, size: bytes.length, content_type }, variants: { original: { upload: 'upl_seed' } } }
  }
  private uploadDigests = new Map<string, string>()
  private pendingAssetUploads = new Map<string, number>()
  emulateAssetDedup = false
  failDecisions = false
  failAgents = false
  /** Every review asked for. */
  reviews: { project: string; tasks: string[]; runtime: string; model: string | null }[] = []
  /** The project's periodic agents as Cloud answers them (#2068), and every one asked for. */
  periodic: Record<string, unknown>[] = []
  asked: { project: string; agent: string; studio: string | null; seen: string | null }[] = []
  registrations = 0
  jobReads = 0
  /** Which keys the Runner said it holds, on its last register. */
  secrets: unknown
  runtimes: unknown = null
  protocol = 0
  minProtocol = 1
  version: string | null = null
  /** What a registration hears about akb, and the contract the last one said. */
  akb: { version: string | null } | null = null
  akbContract: number | undefined
  /** Whether a page watches the log, as the log object tells the Runner. */
  watched = true
  /** Log connections stay open but answer nothing, as one dropped without saying so. */
  deafLogs = false
  /** Answer the log's end with nothing, as a log object that went away would. */
  silentEnd = false
  /** Every log connection opened, open or not. */
  logs: { job: string; protocol: string | undefined; after: number; sent: unknown[]; socket: Socket }[] = []
  /** Answer the presence route (#2163); off, it is a Cloud from before it. */
  presence = false
  /** Every presence connection asked for, answered or not, and the pings each sent. */
  presences: { machine: string | null; protocol: string | undefined; pings: number; socket: Socket | null }[] = []
  service?: (method: string, url: URL, body: any) => Promise<unknown | undefined>
  private server: http.Server | null = null
  port = 0

  async start(port = 0): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res))
    this.server.on('upgrade', (req, socket: Socket) => this.upgrade(req, socket))
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve))
    this.port = (this.server!.address() as AddressInfo).port
    process.env.AI4KANBAN_CLOUD_URL = `http://127.0.0.1:${this.port}`
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    server?.closeAllConnections()
    for (const log of this.logs) log.socket.destroy()
    for (const p of this.presences) p.socket?.destroy()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  }

  /** Written as another computer or the page would, to `prj_1`'s files: one new `seq` for all of them. */
  put(files: Record<string, string | null>, root = 'projects/prj_1/'): void {
    this.head++
    for (const [p, content] of Object.entries(files)) this.board.set(root + p, { content, seq: this.head })
  }

  /** The same, to the workspace's shared memory: `memory/<name>`. */
  putShared(files: Record<string, string | null>): void {
    this.put(files, '')
  }

  /** Ask a job to stop over its log (#2133). */
  stopOverLog(job: string): void {
    for (const log of this.logs) if (log.job === job && !log.socket.destroyed) frame(log.socket, { type: 'stop' })
  }

  /** Tell every open log connection whether a page watches. */
  watch(on: boolean): void {
    this.watched = on
    for (const log of this.logs) if (!log.socket.destroyed) frame(log.socket, { type: 'watched', on })
  }

  notifyJob(job: string): void {
    for (const p of this.presences) if (p.socket && !p.socket.destroyed) frame(p.socket, { type: 'job', job })
  }

  private upgrade(req: http.IncomingMessage, socket: Socket): void {
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error
    })
    const url = new URL(req.url!, 'http://x')
    if (url.pathname === '/v1/runner/presence') return this.presenceUpgrade(req, url, socket)
    const id = /^\/v1\/runner\/jobs\/([^/]+)\/stream$/.exec(url.pathname)?.[1]
    const job = id ? this.jobs.get(id) : undefined
    const machine = url.searchParams.get('machine')
    if (this.offline || !job || job.state !== 'claimed' || job.machine !== machine || job.leaseLost) {
      socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n')
      return
    }
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\nsec-websocket-protocol: bearer\r\n\r\n`)
    const after = job.events.reduce((n, e) => Math.max(n, e.seq), -1)
    const log = { job: job.id, protocol: req.headers['sec-websocket-protocol'], after, sent: [] as unknown[], socket }
    this.logs.push(log)
    const deaf = this.deafLogs
    frame(socket, { type: 'hello', after, watched: this.watched })
    readFrames(socket, (text) => {
      if (text === 'ping') return deaf ? undefined : frame(socket, 'pong', false)
      const said = JSON.parse(text as string)
      log.sent.push(said)
      if (said.type === 'events') for (const e of said.events) if (!job.events.some((x) => x.seq === e.seq)) job.events.push(e)
      if (said.type === 'end' && !this.silentEnd) {
        job.logEnded = true
        frame(socket, { type: 'ended' })
      }
    }, (m) => m)
  }

  private presenceUpgrade(req: http.IncomingMessage, url: URL, socket: Socket): void {
    const held = { machine: url.searchParams.get('machine'), protocol: req.headers['sec-websocket-protocol'], pings: 0, socket: null as Socket | null }
    this.presences.push(held)
    if (this.offline || !this.presence) {
      socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n')
      return
    }
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\nsec-websocket-protocol: bearer\r\n\r\n`)
    held.socket = socket
    readFrames(socket, (said) => {
      if (said !== 'ping') return
      held.pings++
      frame(socket, 'pong', false)
    }, (m) => m)
  }

  /** `prj_1`'s file. */
  file(p: string, root = 'projects/prj_1/'): string | null {
    return this.board.get(root + p)?.content ?? null
  }

  /** The workspace's shared memory file `memory/<name>`. */
  shared(p: string): string | null {
    return this.file(p, '')
  }

  /** The project's linked folder Cloud names on a task job that names none, as it does. */
  folder: ((project: string) => string) | null = null

  dispatch(job: Partial<FakeJob> & { id: string }): FakeJob {
    const linked = job.projectDir === undefined && (job.task || job.review) && this.folder ? this.folder(job.project ?? 'prj_1') : null
    const held: FakeJob = { runtime: 'codex', projectDir: linked, prompt: 'go', attachments: [], state: 'waiting', events: [], claims: 0, ...job }
    this.jobs.set(held.id, held)
    return held
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.offline) return void req.socket.destroy()
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks)
    const fileUpload = req.method === 'PUT' && req.url?.startsWith('/v1/uploads/')
    const body = raw.length && !fileUpload && req.headers['content-type'] === 'application/json' ? JSON.parse(raw.toString()) : {}
    const url = new URL(req.url!, 'http://x')
    const send = (status: number, value: unknown) => {
      const bytes = value && typeof value === 'object' ? (value as { [BYTES]?: Buffer })[BYTES] : undefined
      res.writeHead(status, bytes ? { 'content-type': 'application/octet-stream', 'content-length': bytes.length } : { 'content-type': 'application/json' })
      res.end(bytes ?? JSON.stringify(value))
    }
    const refuse = (status: number, code: string, message: string) => send(status, { error: { code, message } })
    const route = url.pathname
    if (fileUpload && this.unavailableUploadTypes.has(req.headers['content-type'] ?? '')) {
      this.log.push(`${req.method} ${route}`)
      return refuse(503, 'service_unavailable', 'Upload temporarily unavailable.')
    }
    if (this.service) {
      try {
        const result = await this.service(req.method!, url, body)
        if (result !== undefined) return send(200, Buffer.isBuffer(result) ? { [BYTES]: result } : result)
      } catch (e) { return refuse(500, 'internal', e instanceof Error ? e.message : String(e)) }
    }
    const upload = /^\/v1\/artifacts\/([^/]+)\/uploads$/.exec(route)
    if (upload && this.serviceUnavailableUploads) return refuse(503, 'service_unavailable', 'Cloud is not answering right now. Try again shortly.')
    if (upload && this.unreachableArtifacts.has(upload[1]!)) {
      this.log.push(`${req.method} ${route}`)
      return void req.socket.destroy()
    }

    const stop = /^\/v1\/tasks\/([^/]+)\/(stop|chat\/stop)$/.exec(route)
    if (stop && req.method === 'POST') {
      if (stop[1] === 'refused') return refuse(403, 'forbidden', 'Not yours to stop.')
      this.stops.push(`${stop[2]} ${stop[1]}`)
      return send(200, {})
    }
    if (/^\/v1\/(tasks|projects|artifacts|uploads)\b|^\/v1\/studios\/[^/]+$/.test(route)) return this.handleTask(req.method!, url, body, raw, String(req.headers['idempotency-key'] ?? ''), send, refuse)
    if (route === '/v1/rejections') return send(200, this.rejections)
    if (route === '/v1/rejections/reviewed') {
      this.log.push(`${req.method} ${route}`)
      this.reviewed.push(body)
      return send(200, { tasks: body.tasks.length })
    }
    if (route === '/v1/studios') {
      const own = Object.keys(this.studios).map((id) => ({ id, name: id }))
      return send(200, { data: [{ id: 'wf_builtin_coding', name: 'Coding', names: { en: 'Coding', zh: '软件开发' }, description: 'Build software.', when: 'Software changes.' }, ...own], next: null })
    }
    if (route === '/v1/runner/version') return send(200, { version: this.version })
    if (route === '/v1/runner/presence' && this.presence) return refuse(400, 'bad_request', 'Open this as a WebSocket.')
    if (route === '/v1/runner' && req.method === 'GET') return send(200, { runner: this.runner })
    if (route === '/v1/runner') {
      if (this.registrationUnavailable > 0) {
        this.registrationUnavailable--
        return refuse(503, 'service_unavailable', 'Cloud is not answering right now. Try again shortly.')
      }
      if (!(body.protocol >= this.minProtocol)) return refuse(426, 'runner_outdated', 'Restart to update.')
      if (this.runner?.live && this.runner.machineId !== body.machineId) {
        return refuse(409, 'runner_elsewhere', `Your WildCrane Runner is already connected on ${this.runner.machineName}.`)
      }
      this.registrations++
      this.protocol = body.protocol
      this.akbContract = body.akbContract
      this.runtimes = body.runtimes
      this.secrets = body.secrets
      this.runner = { machineId: body.machineId, machineName: body.machineName, live: true, notify: body.notify === true }
      return send(200, { runner: this.runner, ...(this.akb ? { akb: this.akb } : {}) })
    }
    if (route === '/v1/session') return send(200, { session: { handle: 'lin', name: 'Lin Chen', email: 'lin@acme.dev' } })
    if (route === '/v1/runner/inbox') return send(200, this.inbox)
    if (route === '/v1/runner/alerts') {
      const machine = url.searchParams.get('machine')!
      const comments = url.searchParams.get('comments') === '1'
      const unseen = this.alerts.filter((a) => !a.shown && !a.read && (comments || a.kind !== 'comment'))
      return send(200, { alerts: this.runner?.machineId === machine ? unseen : [] })
    }
    const alert = /^\/v1\/(?:runner\/)?alerts\/([^/]+)\/(shown|read)$/.exec(route)
    if (alert) {
      const held = this.alerts.find((a) => a.id === alert[1])
      if (!held) return refuse(404, 'not_found', 'no')
      held[alert[2] as 'shown' | 'read'] = true
      return send(200, { shown: true })
    }
    if (route === '/v1/runner/folders' && req.method === 'GET') {
      const machine = url.searchParams.get('machine')!
      if (url.searchParams.get('elsewhere') === '1') {
        return send(200, { projects: this.others.filter((o) => !this.folders.some((f) => f.project === o.project && f.machine === machine)) })
      }
      return send(200, { folders: this.folders.filter((f) => f.machine === machine).map(({ machine: _, ...f }) => f) })
    }
    if (route === '/v1/runner/folders') {
      const holder = this.folders.find((f) => f.path === body.path && f.machine === body.machineId)
      if (holder && body.project && holder.project !== body.project) {
        return send(409, { error: { code: 'folder_taken', message: 'taken', project: holder.name } })
      }
      const other = this.others.find((o) => o.project === body.project)
      const folder = { project: other?.project ?? `prj_${this.folders.length + 1}`, name: other?.name ?? body.name, path: body.path, notify: true, machine: body.machineId }
      this.folders.push(folder)
      return send(200, { folder })
    }
    const folder = /^\/v1\/runner\/folders\/([^/]+)\/(remove|notify)$/.exec(route)
    if (folder) {
      const held = this.folders.find((f) => f.project === folder[1])
      if (folder[2] === 'remove') this.folders = this.folders.filter((f) => f !== held)
      else if (held) held.notify = body.on
      return send(200, { removed: true, folder: held })
    }
    if (/^\/v1\/discussions\/[^/]+\/draft$/.test(route)) {
      this.draftBodies.push(body)
      const discussion = { id: route.split('/')[3], workspace: 'ws_me', project: null, title: '', version: this.draftVersion, goals: this.draftGoals, updated_at: new Date(0).toISOString() }
      if (body.expectedVersion !== this.draftVersion) return send(409, { error: { code: 'version_conflict', message: 'changed' }, discussion })
      const goals = body.goals
      if (!Array.isArray(goals)) return refuse(400, 'bad_request', 'array required')
      this.draftGoals = goals.map((goal: Record<string, unknown>, i: number) => ({ ...goal, id: goal.id ?? `idea_${i + 1}`, task: null }))
      this.draftVersion++
      this.draftWrites++
      return send(200, { ...discussion, version: this.draftVersion, goals: this.draftGoals })
    }
    if (route === '/v1/discussions/external' || /^\/v1\/discussions\/[^/]+$/.test(route)) {
      const held = route === '/v1/discussions/external'
        ? this.discussions.find((d) => d.request === body.requestId) ?? this.discussions[this.discussions.push({ id: `dsc_${this.discussions.length + 1}`, request: body.requestId, project: body.project ?? null }) - 1]!
        : this.discussions.find((d) => d.id === route.split('/').pop())
      if (!held) return refuse(404, 'not_found', 'no')
      return send(200, { id: held.id, workspace: 'ws_me', project: held.project, title: '', version: this.draftVersion, goals: this.draftGoals, updated_at: new Date(0).toISOString() })
    }
    if (route === '/v1/runner/release') {
      if (this.runner && this.runner.machineId === body.machineId) this.runner.live = false
      return send(200, { released: true })
    }
    const mine = (machine: string) => this.runner?.live && this.runner.machineId === machine
    if (route === '/v1/runner/tasks') return send(200, { tasks: this.machineTasks })
    if (route === '/v1/runner/chats') return send(200, { chats: mine(url.searchParams.get('machine')!) ? this.chats : [], projects: this.reviewProjects })
    if (route === '/v1/runner/reviews') {
      this.reviews.push({ project: body.project, tasks: body.tasks, runtime: body.runtime, model: body.model })
      if (!body.tasks.length) return send(200, { job: null })
      const job = this.dispatch({ id: `review-${this.reviews.length}`, project: body.project, runtime: body.runtime, review: { tasks: body.tasks } })
      return send(200, { job })
    }
    if (route === '/v1/runner/agents' && this.failAgents) return refuse(500, 'internal', 'Down.')
    if (route === '/v1/runner/agents') return send(200, { agents: mine(url.searchParams.get('machine')!) ? this.periodic : [] })
    if (route === '/v1/runner/jobs' && req.method === 'POST' && body.agent) {
      this.asked.push({ project: body.project, agent: body.agent, studio: body.studio, seen: body.seen })
      const open = [...this.jobs.values()].some((j) => j.agent?.name === body.agent && j.state !== 'finished')
      if (open) return send(200, { job: null })
      const dir = this.folders.find((f) => f.project === body.project && f.machine === body.machineId)?.path ?? null
      const job = this.dispatch({ id: `agent-${this.asked.length}`, project: body.project, projectDir: dir, machine: body.machineId,
        agent: { name: body.agent, ...(body.studio ? { studio: body.studio } : {}) } })
      return send(200, { job })
    }
    if (route === '/v1/runner/jobs') {
      if (req.method === 'GET') this.jobReads++
      const machine = url.searchParams.get('machine')!
      if (!mine(machine)) return send(200, { jobs: [] })
      const jobs = [...this.jobs.values()].filter((j) => j.state === 'waiting' || (j.state === 'claimed' && j.machine === machine && !j.leaseLost))
      return send(200, { jobs: jobs.map(({ events, claims, ...j }) => j) })
    }
    const readJob = /^\/v1\/runner\/jobs\/([^/]+)$/.exec(route)
    if (readJob && req.method === 'GET') {
      const id = decodeURIComponent(readJob[1]!)
      await this.beforeReadJob?.(id)
      if (this.unavailableJobRead === id) return refuse(503, 'service_unavailable', 'Job status unavailable.')
      const job = this.jobs.get(id)
      return job ? send(200, { job }) : refuse(404, 'not_found', 'no')
    }
    const history = /^\/v1\/runner\/jobs\/([^/]+)\/history$/.exec(route)
    if (history && req.method === 'GET') {
      const id = history[1]!
      const job = this.jobs.get(id)
      if (job?.state !== 'claimed' || job.machine !== url.searchParams.get('machine')) return refuse(404, 'not_found', 'No active reply.')
      this.replyHistoryReads.push(id)
      return send(200, { messages: this.replyHistories.get(id) ?? [] })
    }
    const move = /^\/v1\/runner\/jobs\/([^/]+)\/(claim|renew|finish|approve)$/.exec(route)
    const job = move && this.jobs.get(move[1]!)
    if (!move || !job) return refuse(404, 'not_found', 'no')
    const held = job.state === 'claimed' && job.machine === body.machineId && !job.leaseLost
    switch (move[2]) {
      case 'approve':
        if (!held) return refuse(409, 'conflict', 'No active reply.')
        if (body.cancel) return send(200, { cancelled: true })
        this.replyApprovals.push({ job: job.id, fields: body.fields, card: this.file('todo/1-task-1.md') })
        return send(200, { id: job.id, status: 'pending', task: job.task })
      case 'claim': {
        const fault = this.onClaim?.(job.id)
        if (fault === 'unavailable') return refuse(503, 'service_unavailable', 'Claim temporarily unavailable.')
        if (!mine(body.machineId) || job.state !== 'waiting') return send(200, { claimed: false, reason: 'taken' })
        job.claims++
        job.state = 'claimed'
        job.machine = body.machineId
        delete job.taskRecovery
        if (fault === 'lose-response') { req.socket.destroy(); return }
        return send(200, { claimed: true, job: { ...job, events: undefined } })
      }
      case 'renew':
        if (job.state === 'waiting' && mine(body.machineId) && body.progress?.taskRecovery?.code === 'claim') {
          job.taskRecovery = body.progress.taskRecovery
        }
        return send(200, { renewed: held, ...(job.stop ? { stop: true } : {}) })
      default:
        if (!held) return send(200, { finished: false })
        const refusal = this.refuseJobFinish?.(job.id, body.report)
        if (refusal) return refuse(409, 'conflict', refusal)
        this.jobFinishes.push({ job: job.id, outcome: body.outcome })
        if (body.outcome === 'update_prepare' && !job.stop) return send(200, { finished: false, prepared: true })
        if (body.outcome === 'update_resume' && !job.stop) {
          Object.assign(job, { state: 'waiting', resume: body.report?.session ?? job.resume, fork: false })
          if (job.flow) job.flow = { ...job.flow, resume: true }
          return send(200, { finished: false, resumed: true })
        }
        if (body.outcome === 'update_prepare' || body.outcome === 'update_resume') body.outcome = 'stopped'
        if (body.outcome === 'interrupted') { body.outcome = 'failed'; body.reason = 'The Runner restarted while this job was running.' }
        Object.assign(job, { state: 'finished', outcome: body.outcome, reason: body.reason, report: body.report, finishedLogEnded: job.logEnded === true })
        return send(200, { finished: true })
    }
  }

  private handleTask(method: string, url: URL, body: any, raw: Buffer, key: string, send: Send, refuse: (status: number, code: string, message: string) => void): void {
    const task = this.task
    const route = url.pathname
    this.log.push(`${method} ${route}`)
    const cancel = /^\/v1\/tasks\/([^/]+)\/cancel$/.exec(route)
    if (cancel && method === 'POST' && this.cancelTask) {
      const result = this.cancelTask(cancel[1]!, body)
      return send(result.status, result.value)
    }
    if (route.endsWith('/board/archive-completions') && method === 'POST') {
      const result = this.completeArchives ? this.completeArchives(body) : { receipts: body.cards.map(({ task }: { task: string }) => ({ task, status: 'confirmed' })) }
      return result ? send(200, result) : refuse(503, 'service_unavailable', 'Completion interrupted.')
    }
    const board = /^\/v1\/projects\/([^/]+)\/board(\/commits)?$/.exec(route)
    const ours = (p: string) => p.startsWith(`projects/${board![1]}/`) || p.startsWith('memory/')
    if (board && !board[2] && method === 'GET') {
      this.beforeNextBoardRead?.()
      this.beforeNextBoardRead = null
      if (this.boardTimeouts > 0) {
        this.boardTimeouts--
        return refuse(408, 'refused', 'Sync request timed out.')
      }
      const since = url.searchParams.get('since')
      const files = [...this.board].filter(([p, f]) => ours(p) && (since === null ? f.content !== null : f.seq > Number(since)))
        .map(([p, f]) => ({ path: p, content: f.content, seq: f.seq }))
      return send(200, { head_seq: this.head, files })
    }
    if (board) {
      // No job: a change made on the board outside one (#59).
      const job = body.job === null ? null : this.jobs.get(body.job)
      if (body.job !== null && (!job || job.state !== 'claimed' || job.machine !== body.machine || job.leaseLost)) {
        return refuse(409, 'conflict', 'This job has ended or moved to another computer.')
      }
      if (this.boardWritesUnavailable) return refuse(503, 'service_unavailable', 'Could not save board files.')
      const writes = body.files as { path: string; content: string | null; base_seq: number }[]
      if (!writes.every((w) => ours(w.path))) return refuse(400, 'bad_request', 'A path is not this project’s.')
      const refusal = this.refuseBoardWrite?.(body.job, writes)
      if (refusal) return refuse(409, 'conflict', refusal)
      const problems = writes.flatMap(w => w.content === null ? [] : this.previewProblems?.(w.path, w.content) ?? [])
      if (problems.length) {
        return send(400, { error: { code: 'bad_request', message: 'Cloud rejected Preview blocks', details: { problems } } })
      }
      this.beforeNextCommit?.()
      this.beforeNextCommit = null
      const now = (p: string) => this.board.get(p)
      const stale = writes.filter((w) => {
        const held = now(w.path)
        if ((held?.content ?? null) === w.content) return false
        return !(w.base_seq === (held?.seq ?? 0) || (held?.content === null && w.base_seq === 0))
      })
      if (stale.length) {
        return send(409, { error: { code: 'version_conflict', message: 'These files changed.' },
          files: stale.map((w) => ({ path: w.path, content: now(w.path)?.content ?? null, seq: now(w.path)?.seq ?? 0 })) })
      }
      const changed = writes.filter((w) => (now(w.path)?.content ?? null) !== w.content)
      if (changed.length) this.head++
      for (const w of changed) this.board.set(w.path, { content: w.content, seq: this.head })
      return send(200, { head_seq: this.head, files: writes.map((w) => ({ path: w.path, seq: now(w.path)?.seq ?? 0 })) })
    }
    if (/^\/v1\/tasks\/[^/]+\/studio$/.test(route)) {
      return send(200, { object: 'studio', deleted: false, ...(task.studio ?? { studio: 'wf_builtin_coding', builtin: true, files: { 'STUDIO.md': '---\nname: Coding\n---\n\nDo the requested work.' } }) })
    }
    const chat = /^\/v1\/tasks\/([^/]+)\/chat$/.exec(route)
    if (chat && method === 'GET') {
      const messages = this.taskChats[chat[1]!]
      return messages ? send(200, { messages }) : refuse(404, 'not_found', 'No chat.')
    }
    const decisions = /^\/v1\/tasks\/([^/]+)\/decisions$/.exec(route)
    if (decisions && method === 'GET') {
      if (this.failDecisions) return refuse(500, 'internal', 'Down.')
      const all = this.taskDecisions[decisions[1]!] ?? []
      const from = all.findIndex((d) => d.id === url.searchParams.get('after')) + 1
      const data = all.slice(from, from + 2)
      return send(200, { data, next: from + 2 < all.length ? data.at(-1)!.id : null })
    }
    if (/^\/v1\/tasks\/[^/]+$/.test(route)) {
      const status = this.taskStatus[route.split('/')[3]!] ?? 'running'
      if (status === 'gone') return refuse(404, 'not_found', 'No task has this id.')
      if (status === 'down') return refuse(500, 'internal', 'Down.')
      if (status === 'unauthenticated' || status === 'forbidden') return refuse(status === 'unauthenticated' ? 401 : 403, status, 'Task read refused.')
      return send(200, { status, cancel_reason: this.taskCancelReasons[route.split('/')[3]!] ?? null, project: task.project ?? 'prj_1', key: 'WC-1', card_version: this.board.get('projects/prj_1/todo/1-task-1.md')?.seq, review: task.review ?? { revision: 1 }, preview_inputs: task.previewInputs, id: route.split('/')[3], title: task.title ?? 'Pricing', request: task.request ?? 'Two tiers.', context: task.context ?? {}, ...this.taskDetails[route.split('/')[3]!] })
    }
    if (/^\/v1\/studios\/[^/]+$/.test(route)) {
      const files = this.studios[route.split('/')[3]!]
      return files ? send(200, { id: route.split('/')[3], version: 1, files }) : refuse(404, 'not_found', 'No studio has this id.')
    }
    if (/^\/v1\/projects\/[^/]+$/.test(route)) return send(200, { id: route.split('/')[3], unfiled: false, workspace: 'ws_1' })
    let m = /^\/v1\/artifacts\/([^/]+)$/.exec(route)
    if (m && this.failArtifactRead === m[1]) return refuse(503, 'offline', '类型读取失败')
    if (m) return send(200, { id: m[1], type: this.types.get(m[1]!) ?? 'asset', latest_version: task.artifacts.get(m[1]!)?.length ?? null })
    m = /^\/v1\/artifacts\/([^/]+)\/versions\/(\d+)(\/file)?$/.exec(route)
    if (m) {
      if (!m[3] && this.versionContent.has(`${m[1]}/${m[2]}`)) return send(200, { content: this.versionContent.get(`${m[1]}/${m[2]}`), file: null })
      const saved = this.assetVersions.get(`${m[1]}/${m[2]}`)
      if (saved) {
        const info = (entry: import('../../artifact-sdk/src/internal/asset-store').AssetEntryInput) => ({
          source: { ...entry.source, local_available: !!entry.source.local_handle },
          default_variant: entry.default_variant,
          variants: Object.fromEntries(Object.entries(entry.variants).map(([name,variant]) =>
            [name, 'upload' in variant ? { state: 'ready', content_type: variant.content_type ?? entry.source.content_type }
              : { state: 'preparing', content_type: variant.content_type }])),
        })
        const asset = saved.layout === 'file' ? { layout: 'file', entry: info(saved.entry) }
          : { layout: 'manifest', entrypoint: saved.entrypoint, entries: Object.fromEntries(Object.entries(saved.entries).map(([name,entry]) => [name,info(entry)])) }
        if (!m[3]) return send(200, { content:null, file:{ url:`${route}/file` }, asset })
        const entry = saved.layout === 'file' ? saved.entry : saved.entries[url.searchParams.get('path') ?? saved.entrypoint]
        const bytes = entry && this.assetBlobData.get(entry.source.sha256)
        if (bytes) return send(200, { [BYTES]:bytes })
      }
      const bytes = task.artifacts.get(m[1]!)?.[Number(m[2]) - 1]
      if (!bytes) return refuse(404, 'not_found', 'no')
      if (!m[3]) return send(200, {
        content: null, file: { url: `${route}/file` },
        asset: { layout: 'file', entry: {
          source: { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length, content_type: 'application/octet-stream' },
          variants: { original: { state: 'ready' } },
        } },
      })
      return send(200, { [BYTES]: bytes })
    }
    m = /^\/v1\/tasks\/[^/]+\/artifacts$/.exec(route)
    if (m) {
      const id = `art_${task.artifacts.size + 1}`
      task.artifacts.set(id, [])
      this.types.set(id, body.type)
      return send(201, { id })
    }
    m = /^\/v1\/artifacts\/([^/]+)\/uploads$/.exec(route)
    if (m) {
      if (this.closedArtifacts.has(m[1]!)) return refuse(409, 'conflict', 'This task has finished.')
      const refusal = this.refusedUploads.get(m[1]!)
      if (refusal) return refuse(402, refusal, '上传被拒绝')
      if (this.uploadFailure && this.uploadFailure.after-- === 0) {
        const { code } = this.uploadFailure
        this.uploadFailure = null
        return refuse(code === 'storage_limit' ? 402 : 503, code, '上传被中断')
      }
      const artifact = m[1]!
      const count = this.pendingAssetUploads.get(artifact) ?? 0
      const upload = count ? `${artifact}_${count}` : artifact
      this.pendingAssetUploads.set(artifact,count+1)
      if (body.sha256) this.uploadDigests.set(upload,body.sha256)
      if (body.sha256 && this.emulateAssetDedup && this.assetBlobData.has(body.sha256)) {
        this.uploads.set(upload,this.assetBlobData.get(body.sha256)!)
        return send(201,{ id:`upl_${upload}`, reused:true })
      }
      if (this.multipartSize && body.size > this.multipartSize) {
        this.multipartUploads.set(upload, [])
        return send(201, { id: `upl_${upload}`, url: `/v1/uploads/upl_${upload}/complete`,
          parts: { count: Math.ceil(body.size / this.multipartSize), size: this.multipartSize, url: `/v1/uploads/upl_${upload}/parts/{part}` } })
      }
      return send(201, { id: `upl_${upload}` })
    }
    m = /^\/v1\/uploads\/upl_([^/]+)\/parts\/(\d+)$/.exec(route)
    if (m) {
      this.multipartUploads.get(m[1]!)![Number(m[2]) - 1] = raw
      return send(200, { part: Number(m[2]) })
    }
    m = /^\/v1\/uploads\/upl_([^/]+)\/complete$/.exec(route)
    if (m) {
      const bytes = Buffer.concat(this.multipartUploads.get(m[1]!)!)
      this.uploads.set(m[1]!,bytes)
      const digest = this.uploadDigests.get(m[1]!)
      if (digest) this.assetBlobData.set(digest,bytes)
      return send(200, { uploaded: true })
    }
    m = /^\/v1\/uploads\/upl_(.+)$/.exec(route)
    if (m) {
      const before = this.beforeNextUpload
      this.beforeNextUpload = null
      before?.()
      this.uploads.set(m[1]!, raw)
      const digest = this.uploadDigests.get(m[1]!)
      if (digest) this.assetBlobData.set(digest,raw)
      return send(200, { uploaded: true })
    }
    m = /^\/v1\/artifacts\/([^/]+)\/versions$/.exec(route)
    if (m) {
      if (this.lostVersion && this.lostVersion.key === key) return send(201, { version: this.lostVersion.version })
      const versions = task.artifacts.get(m[1]!)!
      this.pendingAssetUploads.delete(m[1]!)
      const asset = body.asset as AssetInput | undefined
      if (!asset) return refuse(400, 'bad_request', 'An Asset is required.')
      this.assetVersions.set(`${m[1]}/${versions.length + 1}`, asset)
      const entry = asset.layout === 'file' ? asset.entry : asset.entries[asset.entrypoint]
      const original = entry?.variants.original
      versions.push(original && 'upload' in original ? this.uploads.get(original.upload.replace(/^upl_/, ''))! : Buffer.alloc(0))
      if (this.loseVersionReply) {
        this.loseVersionReply = false
        this.lostVersion = { key, version: versions.length }
        return refuse(503, 'service_unavailable', 'The version was saved, but its response was lost.')
      }
      return send(201, { version: versions.length })
    }
    return refuse(404, 'not_found', 'no')
  }
}

/** One unmasked text frame, as a server sends. */
function frame(socket: Socket, value: unknown, json = true): void {
  const body = Buffer.from(json ? JSON.stringify(value) : String(value))
  const head = body.length < 126 ? Buffer.from([0x81, body.length])
    : body.length < 65536 ? Buffer.from([0x81, 126, body.length >> 8, body.length & 255])
    : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(body.length)); return b })()])
  socket.write(Buffer.concat([head, body]))
}

/** A client's masked frames, each whole text message parsed; a close is answered and ends it. */
function readFrames(socket: Socket, onMessage: (value: unknown) => void, parse: (text: string) => unknown = JSON.parse): void {
  let held = Buffer.alloc(0)
  let text: Buffer[] = []
  socket.on('error', () => {})
  socket.on('data', (chunk: Buffer) => {
    held = Buffer.concat([held, chunk])
    for (;;) {
      if (held.length < 2) return
      const fin = (held[0]! & 0x80) !== 0
      const op = held[0]! & 0x0f
      let len = held[1]! & 0x7f
      let at = 2
      if (len === 126) {
        if (held.length < 4) return
        len = held.readUInt16BE(2)
        at = 4
      } else if (len === 127) {
        if (held.length < 10) return
        len = Number(held.readBigUInt64BE(2))
        at = 10
      }
      if (held.length < at + 4 + len) return
      const mask = held.subarray(at, at + 4)
      const body = Buffer.from(held.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]!)
      held = held.subarray(at + 4 + len)
      if (op === 8) {
        socket.end(Buffer.from([0x88, 0]))
        return
      }
      if (op !== 1 && op !== 0) continue
      text.push(Buffer.from(body))
      if (!fin) continue
      const message = Buffer.concat(text).toString()
      text = []
      onMessage(parse(message))
    }
  })
}

/** A session good for a day, so the Runner never refreshes or signs in. */
export function writeFakeSession(home: string): void {
  process.env.AI4KANBAN_SUPABASE_URL = 'http://127.0.0.1:9'
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(
    path.join(home, 'session.json'),
    JSON.stringify({ version: 1, supabaseUrl: 'http://127.0.0.1:9', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 86_400_000, subject: 'acct' }),
  )
}

export async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 20))
  }
}
