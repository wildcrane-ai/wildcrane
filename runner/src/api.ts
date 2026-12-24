import fs from 'node:fs'
import { Readable } from 'node:stream'
import { CHAT_JOB_BASE64_CHARS, type ChatTextFile } from '../../cli/src/lib/shared/chat-content'
import { machineId } from './home'
import { readStudioDownload } from '../../cli/src/lib/shared/studio-package'
import type { ArchiveCompletion, ArchiveCompletionReceipt } from '../../cli/src/lib/shared/delivery-evidence'
import type { SourceProblem } from '../../cli/src/lib/shared/preview-blocks'
import type { ReplyPart } from '../../cli/src/lib/shared/reply-parts'
import type { Goal } from '../../cli/src/lib/shared/goal'
// The Runner's calls to Cloud (cloud/src/runners.ts), over plain `fetch`.
//
// Every call answers rather than throws: `code` is the service's refusal, and a missing
// code means Cloud was not reached.

import { cloudEndpoints } from '../../cli/src/lib/cloud/config'
import { accessToken } from '../../cli/src/lib/cloud/session'
import { cloudProblem, invalidResponse, isRecord, readCloudJson } from '../../cli/src/lib/cloud/response'
export { temporaryCloudFailure } from '../../cli/src/lib/cloud/response'
import { AKB_CONTRACT } from './protocol'
import { removeSecrets, secretsSet } from './secrets'
import { updateGatewayKeys } from './gateway-keys'
import type { ModelChoice } from '../../cli/src/lib/agent/harnesses/models'
import { HARNESS_NAMES, type HarnessName } from '../../cli/src/lib/agent/harnesses/names'
import { logSync } from './sync-debug'

import type { ExecutionFailure, FailureDetail, RetryRecord } from '../../cli/src/lib/agent/retry'

export type Call<T> = { ok: true; value: T } | { ok: false; error: string; code?: string; status?: number; project?: string; failure?: ExecutionFailure }

/** Every connector a job can run on, in the board's order. */
export const RUNTIMES = HARNESS_NAMES

export interface ReplyContext { review: string; setup: string }

export interface ReplyHistoryMessage {
  role: 'user' | 'agent'
  body: string
  image_names?: string[] | null
}

export interface Job {
  sessionKind?: import('../../cli/src/lib/cloud/execution').TaskSessionKind | null
  taskReview?: import("../../cli/src/lib/shared/review-plan").TaskReview
  reviewAtDispatch?: boolean
  handoff?: { kind: 'check' | 'execution'; action?: 'queue' | 'continue' | 'restart' | 'runtime'; started?: boolean; recovering?: boolean; isolation?: string; progressIsolation?: string | null; verb?: Flow['verb']; evidence?: string | null } | null
  id: string
  runtime: (typeof RUNTIMES)[number]
  /** The runtime the job runs as (#2135), whose keys this computer holds. */
  runtimeId?: string | null
  /** The runtime's model (#2074); null runs the connector's own default. */
  model?: string | null
  /** The runtime's own settings beside the model (#2135), by the harness's keys. Never a key. */
  settings?: Record<string, string> | null
  /** A runtime's connection test: the prompt is sent as it is, and nothing else happens. */
  test?: boolean
  /** A job handing over the runtime's keys (#2135): `secrets` on its claim, null to clear one. */
  secret?: boolean
  secrets?: Record<string, string | null> | null
  project?: string | null
  projectDir: string | null
  /** The task whose folder the job runs in (#2037). */
  task?: string | null
  /** The task's short number, which its card file starts with (#2081). */
  number?: number | null
  /** The task's studio id, whose files its project's board holds under `studios/` (#2081). */
  studio?: string | null
  /** A task's `plan` job, finished, submits its draft for review (#2040). */
  stage?: 'plan' | 'execute' | null
  attempt?: number
  claim?: string
  recoveryOf?: string | null
  syncRecoveryOf?: string | null
  manualRecovery?: boolean
  retryReplay?: boolean
  sessionFallback?: boolean
  /** The agent session a chat's job continues (#2027), or a discussion task's step (#2146). */
  resume?: string | null
  /** `resume` is a discussion's session, copied rather than continued (#2146). */
  fork?: boolean
  /** The last cost total recorded for `resume` (#627). */
  resumeCostUsd?: number | null
  /** The discussion a task came from, as the agent reads it when no session is carried (#2146). */
  transcript?: string | null
  /** A board verb to run with akb (#2020); null for every other job. Its `prompt` is ignored. */
  flow?: Flow | null
  discussion?: JobDiscussion | null
  /** A task chat's reply: the user's message it answers (#2065). */
  chat?: { message: string; body: string } | null
  replyInput?: { body: string; textAttachments?: ChatTextFile[] | null; historyOnDemand?: true; history?: string | null; firstCardChat?: boolean; previousReviewRevision: number | null; previousContext?: ReplyContext | null }
  /** A review of these tasks' chats, which this computer answered (#2065). */
  review?: { tasks: string[] } | null
  /** One of the project's periodic agents (#2068), on no task. */
  agent?: AgentJob | null
  prompt: string
  language?: 'zh' | 'en' | null
  /** 兼容迁移前的 Cloud 响应。 */
  attachments: { name: string; content?: string; type?: string; bytes?: number }[]
  state: 'waiting' | 'claimed' | 'interrupted' | 'finished'
  outcome?: 'done' | 'failed' | 'conflict' | 'stopped' | null
}

export interface AgentJob {
  name: string
  /** Present on outdated Studio jobs. */
  studio?: string
  /** A reflect's finished tasks, fixed as it was claimed. */
  tasks?: { id: string; number: number }[]
}

export const FLOW_VERBS = ['create', 'resolve', 'revise', 'implement', 'refine', 'discard'] as const

export interface Flow {
  /** The prior claim of this same step, used to verify its local run and process exit. */
  session_from?: string
  session_reset?: boolean
  phase?: 'implement' | 'land'
  land_from?: string
  delivery_id?: string
  review_stages?: string[]
  review_revision?: number
  sync_recovery_of?: string
  recovery_attempts?: number
  resume_execution?: string
  verify_delivery?: { id?: string; confirmed?: boolean; landing?: JobReport['landing']; attempts?: number }
  historical_recovery?: boolean
  historical_conflict?: boolean
  feedback?: string
  verb: typeof FLOW_VERBS[number]
  /** The task's studio id, e.g. `wf_builtin_coding`. */
  studio: string
  /** The akb card id this Runner reported before. */
  card?: number
  text?: string
  title?: string
  /** Run again after a stop or a failure, carrying on the work kept here (#2128). */
  resume?: boolean
  replan?: boolean
  /** On `create`: start an already authorized implementation after writing the card. */
  skip_plan?: boolean
  /** A first step's card fields; `related` and `blocked_by` as task keys. */
  metadata?: CardFields
}

export interface CardFields {
  previews?: string[]
  related?: string[]
  blocked_by?: string[]
}

interface JobDiscussion {
  id: string
  workspace: string
  catalog?: StudioCatalog
}

export interface RuntimeReport {
  name: Job['runtime']
  installed: boolean
  /** The version of the copy runs use here. */
  version?: string
  loggedIn?: boolean
  /** The models this connector offers here, for the model menu (#2087). */
  models?: ModelChoice[]
  /** What the connector takes, for the runtime form (#2135). */
  settings?: SettingDecl[]
}

/** One setting as a form draws it. */
export interface SettingDecl {
  key: string
  label: string
  kind: 'text' | 'select' | 'secret' | 'provider'
  help?: string
  placeholder?: string
  choices?: { value: string; label: string }[]
  providers?: { id: string; label: string; blurb: string; needs: string[] }[]
  defaultProvider?: string
}

/** Raised by Cloud when it no longer takes this Runner's protocol. 9 keeps keys (#2135); 10 stops
 *  a flow job, pausing its board runs (#2128); 11 holds the computer's lock (#2161); 14 shares local settings and account revocation; 18 says Studio (#645). */
export const PROTOCOL = 36

const TIMEOUT_MS = 20_000

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** A file's bytes go as they are, with their type; anything else as JSON. */
async function send(method: Method, route: string, body: unknown, signedIn: boolean, ms: number, type?: string, extra: Record<string, string> = {},
  signal?: AbortSignal, headersTimeout?: number): Promise<Call<Response>> {
  const started = performance.now()
  const endpoint = route.split('?')[0]
  const headers: Record<string, string> = { accept: 'application/json', ...extra }
  if (signedIn) {
    const token = await accessToken()
    logSync('http.auth', { method, endpoint, ms: Math.round(performance.now() - started), ok: token.ok })
    if (!token.ok) {
      return token.reason === 'unreachable'
        ? { ok: false, error: token.error }
        : { ok: false, error: 'Sign in again.', code: 'unauthenticated' }
    }
    headers.authorization = `Bearer ${token.token}`
  }
  const raw = body instanceof Uint8Array
  if (body !== undefined) headers['content-type'] = raw ? type ?? 'application/octet-stream' : 'application/json'
  try {
    const response = await fetch(`${cloudEndpoints().api}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms),
    })
    logSync('http.headers', { method, endpoint, ms: Math.round(performance.now() - started), status: response.status })
    return { ok: true, value: response }
  } catch (e) {
    logSync('http.failed', { method, endpoint, ms: Math.round(performance.now() - started) })
    const cause = e instanceof Error ? e.cause : undefined
    const timedOut = headersTimeout !== undefined && (e instanceof Error && e.name === 'TimeoutError'
      || isRecord(cause) && ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT'].includes(String(cause.code)))
    return { ok: false, error: e instanceof Error ? e.message : String(e), ...(timedOut ? { code: 'timeout' } : {}) }
  }
}

function refusalCode(error: unknown, code: string): string {
  if (code === 'conflict' && isRecord(error) && isRecord(error.details)) {
    const reason = error.details.code
    if (reason === 'task_finished' || reason === 'runner_job_lost' || reason === 'review_outdated') return reason
  }
  return code
}

async function answerOf<T>(response: Response): Promise<Call<T>> {
  const answer = await readCloudJson(response)
  const problem = cloudProblem(response, answer) ?? (answer === undefined ? invalidResponse('valid JSON') : null)
  if (!problem) return { ok: true, value: answer as T }
  const error = isRecord(answer) && isRecord(answer.error) ? answer.error : null
  return { ok: false, error: problem.message, code: refusalCode(error, problem.code), status: problem.status,
    ...(typeof error?.project === 'string' ? { project: error.project } : {}) }
}

export async function request<T>(method: Method, route: string, body?: unknown, signedIn = true): Promise<Call<T>> {
  const started = performance.now()
  const sent = await send(method, route, body, signedIn, TIMEOUT_MS)
  const result = sent.ok ? await answerOf<T>(sent.value) : sent
  logSync('http.done', { method, endpoint: route.split('?')[0], ms: Math.round(performance.now() - started), ok: result.ok })
  return result
}

/** Files move slower than calls. */
const FILE_TIMEOUT_MS = 10 * 60_000

export async function download(route: string, studioBytes?: number): Promise<Call<Uint8Array>> {
  const sent = await send('GET', route, undefined, true, studioBytes === undefined ? FILE_TIMEOUT_MS : 45_000)
  if (!sent.ok) return sent
  if (!sent.value.ok) return answerOf<never>(sent.value)
  try {
    return { ok: true, value: studioBytes === undefined ? new Uint8Array(await sent.value.arrayBuffer()) : await readStudioDownload(sent.value, studioBytes) }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function uploadReplyImage(machine: string, job: string, key: string, bytes: Uint8Array, mime: string) {
  const route = `/v1/runner/jobs/${encodeURIComponent(job)}/images/${key}?machine=${encodeURIComponent(machine)}`
  const sent = await send('PUT', route, bytes, true, 90_000, mime)
  return sent.ok ? answerOf<{ id?: string; status: 'saved' | 'not_saved' }>(sent.value) : sent
}

export interface Registration {
  machineId: string
  machineName: string
  version: string
  runtimes: RuntimeReport[]
  pluginHost?: HarnessName
  managedRoot?: string
  /** 兼容既有 Runner 的通知协议；当前客户端不发送。 */
  notify?: boolean
}

export async function register(r: Registration) {
  const secrets = secretsSet()
  const result = await request<{ runner: { machineName: string }; akb?: { version: string | null }; removeSecrets?: string[]; gatewayKeys?: Record<string, string> }>(
    'POST', '/v1/runner', { ...r, secrets, protocol: PROTOCOL, akbContract: AKB_CONTRACT })
  if (result.ok) {
    if (result.value.gatewayKeys) updateGatewayKeys(result.value.gatewayKeys)
    if (Array.isArray(result.value.removeSecrets)) {
      try {
        removeSecrets(result.value.removeSecrets.filter(id => Object.hasOwn(secrets, id)))
      } catch {
        console.warn('Could not remove unused runtime credentials.')
      }
    }
  }
  return result
}

export const readRunner = () => request<{ runner: { machineName: string; connected: boolean; protocol?: number; machineId?: string } | null }>('GET', '/v1/runner')

export async function fetchGatewayKeys() {
  const result = await request<{ gatewayKeys?: Record<string, string> }>('GET', '/v1/runner/gateway-keys')
  if (result.ok && result.value.gatewayKeys) updateGatewayKeys(result.value.gatewayKeys)
  return result
}

export const readDirectConfig = (machineId: string) =>
  request<{ enabled: boolean; slug?: string; domain?: string; domains?: string[]; port?: number }>(
    'GET',
    `/v1/runner/direct?machine=${q(machineId)}`,
  )

export const reportDirectNetwork = (body: {
  machineId: string
  lanIp: string | null
  tailscaleIp: string | null
  tlsReady: boolean
  port?: number
}) =>
  request<{ enabled: boolean; synced: boolean; slug?: string; domain?: string; port?: number }>(
    'POST',
    '/v1/runner/direct',
    body,
  )

export async function requestDirectCert(machineId: string, csrPem: string) {
  const sent = await send('POST', '/v1/runner/direct/cert', { machineId, csrPem }, true, 90_000)
  return sent.ok
    ? answerOf<{ certPem: string; slug: string; domain: string; domains: string[]; port: number }>(sent.value)
    : sent
}

export const release = (machineId: string) => request<{ released: boolean }>('POST', '/v1/runner/release', { machineId })

export const listJobs = (machineId: string) =>
  request<{ jobs: Job[] }>('GET', `/v1/runner/jobs?machine=${q(machineId)}`)

export const readJob = (job: string) =>
  request<{ job: Job }>('GET', `/v1/runner/jobs/${q(job)}`)

const move = <T>(job: string, what: string, body: Record<string, unknown>) =>
  request<T>('POST', `/v1/runner/jobs/${q(job)}/${what}`, body)

export const claimJob = (machineId: string, job: string, reply = false) =>
  move<{ claimed: true; job: Job } | { claimed: false; reason: string; retired?: boolean }>(
    job, 'claim', { machineId, attachmentFetch: true, ...(reply ? { reply: true } : {}) })

export async function downloadJobAttachment(machine: string, job: string, index: number, bytes: number | undefined, signal: AbortSignal): Promise<Call<Uint8Array>> {
  const route = `/v1/runner/jobs/${q(job)}/attachments/${index}?machine=${q(machine)}`
  const sent = await send('GET', route, undefined, true, TIMEOUT_MS, undefined, {}, signal)
  if (!sent.ok) return sent
  const response = sent.value
  if (!response.ok) return answerOf<never>(response)
  const badLength = { ok: false as const, code: 'invalid_response', error: invalidResponse('the expected image length').message }
  const max = CHAT_JOB_BASE64_CHARS * 3 / 4
  const declared = response.headers.get('content-length')
  const reader = response.body?.getReader()
  if (!reader) return badLength
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > max || (bytes !== undefined && size > bytes)) {
        await reader.cancel()
        return badLength
      }
      chunks.push(value)
    }
    if ((bytes !== undefined && size !== bytes) || (declared !== null && size !== Number(declared))) return badLength
    return { ok: true, value: Buffer.concat(chunks, size) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function ackJobAttachments(machine: string, job: string, count: number, signal?: AbortSignal): Promise<Call<void>> {
  const route = `/v1/runner/jobs/${q(job)}/attachments/ack?machine=${q(machine)}`
  const sent = await send('POST', route, { count }, true, TIMEOUT_MS, undefined, {}, signal)
  if (!sent.ok) return sent
  if (sent.value.status === 204) return { ok: true, value: undefined }
  return answerOf<void>(sent.value)
}

export const readReplyHistory = (machineId: string, job: string) =>
  request<{ messages: ReplyHistoryMessage[] }>('GET', `/v1/runner/jobs/${q(job)}/history?machine=${q(machineId)}`)

export interface ExecutionTiming {
  id: string
  startedAt: number
  endedAt?: number
}

/** `stop`: the user stopped the chat reply this job writes (#2133). */
export const renewJob = (machineId: string, job: string, progress?: ConversationProgress | { taskRecovery: TaskRecovery | null; attempt?: never } |
  { claim: string; executionTimings: ExecutionTiming[]; attempt?: never }) =>
  move<{ renewed: boolean; stop?: boolean; catalog?: StudioCatalog; projectDir?: string }>(job, 'renew', { machineId, ...(progress ? { progress } : {}) })

/** One event as Cloud keeps it (#2059): a `log` carries its text, the rest their data. */
export interface JobEvent {
  seq: number
  kind: string
  text: string
  data?: Record<string, unknown>
}

/** The job's log stream (#2085), or null when no token can be had. The token goes as a
 *  subprotocol: a WebSocket carries no headers of its own. */
export async function openLog(machineId: string, job: string): Promise<WebSocket | null> {
  const token = await accessToken()
  if (!token.ok) return null
  const url = `${cloudEndpoints().api.replace(/^http/, 'ws')}/v1/runner/jobs/${encodeURIComponent(job)}/stream?machine=${encodeURIComponent(machineId)}`
  return new WebSocket(url, ['bearer', token.token])
}

/** The presence connection (#2163), or null when no token can be had. */
export async function openPresence(machineId: string): Promise<WebSocket | null> {
  const token = await accessToken()
  if (!token.ok) return null
  return new WebSocket(`${cloudEndpoints().api.replace(/^http/, 'ws')}/v1/runner/presence?machine=${encodeURIComponent(machineId)}`, ['bearer', token.token])
}

/** The presence route read over plain HTTP: `not_found` on a Cloud from before it. */
export const presenceRoute = (machineId: string) => request('GET', `/v1/runner/presence?machine=${encodeURIComponent(machineId)}`)

/** The file gateway streaming tunnel (#2091), or null when no token can be had. */
export async function openTunnel(
  machineId: string,
  options?: { gen?: string; lane?: 'control' | 'bulk'; slot?: number },
): Promise<WebSocket | null> {
  const token = await accessToken()
  if (!token.ok) return null
  const params = new URLSearchParams({ machine: machineId })
  if (options?.gen) params.set('gen', options.gen)
  if (options?.lane) params.set('lane', options.lane)
  if (options?.slot !== undefined) params.set('slot', String(options.slot))
  return new WebSocket(`${cloudEndpoints().api.replace(/^http/, 'ws')}/v1/runner/tunnel?${params}`, ['bearer', token.token])
}

/** The tunnel route read over plain HTTP: `not_found` on a Cloud from before it. */
export const tunnelRoute = (machineId: string) => request('GET', `/v1/runner/tunnel?machine=${encodeURIComponent(machineId)}`)

/** What the agent said and where its session stands. */
/** Tokens: fresh input, cache writes, cache reads, output. */
export interface Usage {
  input: number
  cacheCreation: number
  cacheRead: number
  output: number
}

/** A reply's subagents (#628): what the agent said before the first, then one row each. */
export interface Subagents {
  before: string
  items: { title: string; state: 'done' | 'failed' | 'stopped'; duration_ms: number }[]
}

export interface JobReport {
  landReady?: { deliveryId?: string }
  deliveryCompleted?: boolean
  deliveryDirect?: boolean
  deliveryId?: string
  archive?: Omit<ArchiveCompletion, 'task'>
  recoveryAttempts?: number
  replyWriteSynced?: true
  replyReviewRevision?: number
  replyContext?: ReplyContext
  recovery?: { safe: boolean; stopped: boolean; resumable: boolean; writeback?: true }
  processesStopped?: boolean
  evidence?: string

  reply?: string
  parts?: ReplyPart[]
  session?: string
  sessionCostUsd?: number
  sessionReset?: true
  context?: { used: number; limit: number }
  usage?: Usage
  costUsd?: number
  costIncomplete?: boolean
  /** `costUsd` by the runtime each part ran on (#629); a null id is the job's own. */
  runtimeCosts?: { runtimeId: string | null; runtime: string; costUsd: number }[]
  /** Claude session totals for each attempt, in execution order. */
  attemptCosts?: { resume?: string | null; session?: string; costUsd?: number }[]
  /** A flow job's akb card id on this Runner's board. */
  card?: number
  refined?: true
  /** The card's first open question, `position` 1-based in its `questions:`. */
  review?: { question: string; options: string[]; position: number } | Record<string, never>
  /** How long a connection test took to answer. */
  ms?: number
  /** The commit a build landed as, on the branch checked out in the project (#2109). */
  landing?: { commit: string; branch: string }
  subagents?: Subagents
  /** A chat reply the user stopped part way (#2133). */
  stopped?: boolean
  /** Structured failure when paused/failed (#996). */
  failure?: FailureDetail
  /** Retained retry trail when recovered after >= 1 retry (#996). */
  retries?: RetryRecord[]
}

export const finishJob = (
  machineId: string,
  job: string,
  outcome: 'done' | 'failed' | 'conflict' | 'stopped' | 'update_prepare' | 'update_resume' | 'interrupted',
  reason = '',
  report?: JobReport,
) => move<{ finished: boolean; prepared?: boolean; resumed?: boolean }>(job, 'finish',
  { machineId, outcome, reason, ...(report ? { report } : {}) })

/** One file of a landed commit's diff (#2109); `patch` is its hunks, absent when too large. */
export interface DiffFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
  added: number
  removed: number
  binary?: boolean
  patch?: string
}

export type DiffAnswer = { files: DiffFile[]; truncated: boolean } | { gone: true }

/** What Cloud asked for in a `diff` hint, answered to the page waiting on it. */
export const answerDiff = (machineId: string, id: string, answer: DiffAnswer) =>
  request<{ answered: boolean }>('POST', `/v1/runner/diffs/${encodeURIComponent(id)}`, { machineId, ...answer })

export interface ReviewProject extends PeriodicAgent {
  project: string
  on: boolean
  manual: boolean
}

/** The archived tasks this computer reviews, and the project schedules on current Cloud. */
export const listChats = (machineId: string) =>
  request<{ chats: { task: string; project: string; number: number; archivedAt: string }[]; projects?: ReviewProject[] }>('GET', `/v1/runner/chats?machine=${encodeURIComponent(machineId)}`)

/** A task's whole chat as Cloud keeps it, whichever computer answered it (#2110). */
export const readChat = (task: string) =>
  request<{ messages: { id: string; role: 'user' | 'agent'; body: string; created_at: string }[] }>('GET', `/v1/tasks/${encodeURIComponent(task)}/chat`)

/** One page of a task's decisions: what the user wrote approving or sending it back (#212). */
export const readDecisions = (task: string, after?: string | null) =>
  request<{ data: { id: string; comment: string; created_at: string }[]; next: string | null }>('GET', `/v1/tasks/${q(task)}/decisions?limit=100${after ? `&after=${q(after)}` : ''}`)

/** A job reviewing these archived tasks, which only this computer runs. */
export const dispatchReview = (machineId: string, project: string, tasks: string[], runtime: Job['runtime'], model: string | null, expected?: string) =>
  request<{ job: Job | null }>('POST', '/v1/runner/reviews', { machineId, project, tasks, runtime, model, expected, ...(expected && { timeZone: runnerTimeZone() }) })

/** A project's periodic agents and what Cloud knows of each, to judge them due here (#2068). */
export interface PeriodicAgent {
  name: string
  studio?: string
  cadence: string
  fallback: string
  reads?: 'archived-cards' | 'chats' | 'dismissals'
  since: string | null
  lastSuccess: string | null
  attempts: { startedAt: string; status: 'running' | 'done' | 'error' }[]
  newWork: boolean
  expected?: string
}

export const readAgents = (machineId: string, project: string) =>
  request<{ agents: PeriodicAgent[] }>('GET', `/v1/runner/agents?machine=${encodeURIComponent(machineId)}&project=${encodeURIComponent(project)}`)

/** A job for an agent judged due; null when one is open, or a pass passed after `seen`. */
const runnerTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

export const requestAgent = (machineId: string, project: string, agent: string, seen: string | null, expected?: string) =>
  request<{ job: Job | null }>('POST', '/v1/runner/jobs', { machineId, project, agent, studio: null, seen, expected, ...(expected && { timeZone: runnerTimeZone() }) })

// --- 项目与任务 ---------------------------------------------------------------

export interface Folder {
  project: string
  slug?: string
  workspace_slug?: string
  name: string
  path: string
  managed?: boolean
  notify: boolean
}

/** A project of the account's workspaces with no folder on this computer (#2022). */
export interface Elsewhere {
  project: string
  slug?: string
  name: string
  workspace: string
  workspace_slug?: string
  workspace_name: string
  personal: boolean
  external?: boolean
}

const q = encodeURIComponent

export const listFolders = (machineId: string) => request<{ folders: Folder[] }>('GET', `/v1/runner/folders?machine=${q(machineId)}`)

export const listElsewhere = (machineId: string) =>
  request<{ projects: Elsewhere[] }>('GET', `/v1/runner/folders?machine=${q(machineId)}&elsewhere=1`)

/** A new project from the folder, or with `project` that project placed there. */
export const addFolder = (machineId: string, name: string, path: string, project?: string) =>
  request<{ folder: Folder }>('POST', '/v1/runner/folders', { machineId, name, path, ...(project ? { project } : {}) })

export async function createProject(name: string, workspace: string, key: string): Promise<Call<{ id: string }>> {
  const sent = await send('POST', '/v1/projects', { name, workspace }, true, TIMEOUT_MS, undefined, { 'idempotency-key': key })
  return sent.ok ? answerOf<{ id: string }>(sent.value) : sent
}

export const removeFolder = (machineId: string, project: string) =>
  request<{ removed: boolean }>('POST', `/v1/runner/folders/${q(project)}/remove`, { machineId })

// --- a task's folder (#2037) ----------------------------------------------------


/** One file of a workspace's board (#2081, #2114), by its path there; `content` null for a deleted one. */
export interface BoardFile {
  path: string
  content: string | null
  seq: number
}

export interface BoardWrite {
  path: string
  content: string | null
  /** The `seq` the file was read at; 0 for a new one. */
  base_seq: number
}

/** What changed after `since`, or the whole board without it. */
export const readBoard = (project: string, since: number | null) =>
  request<{ head_seq: number; files: BoardFile[] }>('GET', `/v1/projects/${q(project)}/board${since === null ? '' : `?since=${since}`}`)

export const completeArchives = (project: string, machine: string, cards: ArchiveCompletion[]) =>
  request<{ receipts: ArchiveCompletionReceipt[] }>('POST', `/v1/projects/${q(project)}/board/archive-completions`, { machine, cards })

/** A refused commit is atomic. Preview diagnostics name board-relative card files. */
export async function commitBoard(project: string, job: string | null, machine: string, files: BoardWrite[]):
  Promise<Call<{ head_seq: number; files: { path: string; seq: number; content?: string | null }[] }> & { files?: BoardFile[]; previewProblems?: SourceProblem[] }> {
  const sent = await send('POST', `/v1/projects/${q(project)}/board/commits`, { job, machine, files }, true, TIMEOUT_MS)
  if (!sent.ok) return sent
  if (sent.value.status !== 409 && sent.value.status !== 400) return answerOf(sent.value)
  const status = sent.value.status
  const answer = (await sent.value.json().catch(() => null)) as {
    error?: { code?: string; message?: string; details?: { problems?: SourceProblem[] } }; files?: BoardFile[]
  } | null
  const problems = answer?.error?.details?.problems
  return {
    ok: false, error: answer?.error?.message ?? `Cloud answered ${status}`, code: refusalCode(answer?.error, answer?.error?.code ?? 'refused'), status,
    ...(status === 409 && answer?.files ? { files: answer.files } : {}),
    ...(status === 400 && Array.isArray(problems) ? { previewProblems: problems } : {}),
  }
}

export interface StudioCatalog { account: string; version: string }
export interface TaskRecovery {
  code: 'recovering' | 'folder' | 'login' | 'allowance' | 'claim'
  attempt?: number
  at?: number
  step?: 'sync'
}

export interface ConversationProgress {
  claim?: string
  attempt: number
  phase?: string
  phases?: Record<string, string>
  firstContentAt?: string
  contentAt?: string
}

export interface Studio {
  previews?: import("../../cli/src/lib/agent/studio-def").StudioPreviewResponse[]
  id: string
  name: string
  names?: { en: string; zh: string }
  version?: number
  description?: string | null
  when?: string
}

export const listStudios = (workspace: string, after?: string | null) =>
  request<{ data: Studio[]; next: string | null; catalogVersion?: string }>('GET', `/v1/studios?workspace=${q(workspace)}&limit=100${after ? `&after=${q(after)}` : ''}`)

export const cancelTask = (task: string, reason: string, discard: boolean) =>
  request<{ id: string; status: string }>('POST', `/v1/tasks/${q(task)}/cancel`, { ...(reason ? { reason } : {}), discard })

export const readTask = (task: string) =>
  request<{ key?: string; project: string; title: string; request: string; status?: string; cancel_reason?: string | null; card_version?: number; last_job?: string | null; landing?: JobReport['landing'] | null; review?: import("../../cli/src/lib/shared/review-plan").TaskReview | null; preview_inputs?: import("../../cli/src/lib/shared/review-plan").SavedPreviewInputs; context?: { studio?: string } }>('GET', `/v1/tasks/${q(task)}`)


export const readProject = (project: string) => request<{ workspace?: string }>('GET', `/v1/projects/${q(project)}`)

// --- share snapshots (#2094) ---------------------------------------------------

export interface ShareSnapshotClaim {
  id: string
  share_link_id: string
  task_id: string
  project_id: string
  task_number: number
  card_path?: string | null
  preview_names?: Record<string, Record<string, string>>
  version: number
  lease_expires_at: string
}

export type ShareSnapshotBlobCheckResult =
  | { sha256: string; state: 'ready' }
  | {
      sha256: string
      state: 'missing'
      upload: {
        method: 'PUT' | 'POST'
        url: string
        expires_at: string
        parts?: { count: number; size: number; url: string }
      }
    }

export async function claimShareSnapshot(machineId: string, signal?: AbortSignal): Promise<Call<{ snapshot: ShareSnapshotClaim | null }>> {
  const sent = await send('POST', '/v1/runner/share-snapshots/claim', { machine_id: machineId }, true, TIMEOUT_MS, undefined, {}, signal)
  return sent.ok ? answerOf(sent.value) : sent
}

export async function renewShareSnapshot(id: string, machineId: string, signal?: AbortSignal): Promise<Call<{ lease_expires_at: string }>> {
  const sent = await send('POST', `/v1/runner/share-snapshots/${q(id)}/renew`, { machine_id: machineId }, true, TIMEOUT_MS, undefined, {}, signal)
  return sent.ok ? answerOf(sent.value) : sent
}

export async function checkShareSnapshotBlobs(
  id: string,
  blobs: Array<{ sha256: string; size: number; content_type: string }>,
  signal?: AbortSignal,
): Promise<Call<{ results: ShareSnapshotBlobCheckResult[] }>> {
  const sent = await send('POST', `/v1/runner/share-snapshots/${q(id)}/blobs/check`, { blobs }, true, TIMEOUT_MS, undefined, {}, signal)
  return sent.ok ? answerOf(sent.value) : sent
}

export async function putShareSnapshotBlob(
  url: string,
  bytes: Uint8Array,
  contentType: string,
  signal?: AbortSignal,
): Promise<Call<Record<string, unknown>>> {
  if (!/^\/v1\/runner\/share-snapshots\/blobs\//.test(url)) {
    return { ok: false, error: 'Invalid snapshot blob URL.', code: 'invalid_response' }
  }
  const sent = await send('PUT', url, bytes, true, FILE_TIMEOUT_MS, contentType, {
    'content-length': String(bytes.byteLength),
  }, signal, FILE_TIMEOUT_MS)
  return sent.ok ? answerOf(sent.value) : sent
}

export async function completeShareSnapshotBlob(url: string, signal?: AbortSignal): Promise<Call<Record<string, unknown>>> {
  if (!/^\/v1\/runner\/share-snapshots\/blobs\/[a-f0-9]{64}\/complete$/.test(url)) {
    return { ok: false, error: 'Invalid snapshot blob complete URL.', code: 'invalid_response' }
  }
  const sent = await send('POST', url, undefined, true, FILE_TIMEOUT_MS, undefined, {}, signal, FILE_TIMEOUT_MS)
  return sent.ok ? answerOf(sent.value) : sent
}

export async function commitShareSnapshot(
  id: string,
  body:
    | { card_body: string; preview_names: Record<string, Record<string, string>>; manifest: Record<string, unknown>; total_bytes: number }
    | { error: { code: string; message: string } },
  signal?: AbortSignal,
): Promise<Call<{ snapshot: Record<string, unknown> }>> {
  const sent = await send('POST', `/v1/runner/share-snapshots/${q(id)}/commit`, body, true, TIMEOUT_MS, undefined, {}, signal)
  return sent.ok ? answerOf(sent.value) : sent
}

// --- preview hot cache (#2146) -------------------------------------------------

export async function checkPreviewCacheBlobs(
  task: string,
  blobs: Array<{ sha256: string; size: number }>,
  uploadToken?: string,
  signal?: AbortSignal,
): Promise<Call<{ enabled: boolean; upload_token: string | null; missing: string[] }>> {
  const sent = await send(
    'POST',
    '/v1/runner/preview-cache/check',
    { task, blobs, ...(uploadToken ? { upload_token: uploadToken } : {}) },
    true,
    TIMEOUT_MS,
    undefined,
    {},
    signal,
  )
  return sent.ok ? answerOf(sent.value) : sent
}

export async function putPreviewCacheBlob(
  sha256: string,
  uploadToken: string,
  payload: Uint8Array | { filePath: string },
  size: number,
  contentType: string,
  signal?: AbortSignal,
): Promise<Call<{ stored: boolean; sha256?: string; size?: number }>> {
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return { ok: false, error: 'Invalid preview cache blob digest.', code: 'invalid_response' }
  }
  const route = `/v1/runner/preview-cache/blobs/${sha256}`
  if (payload instanceof Uint8Array) {
    const sent = await send(
      'PUT',
      route,
      payload,
      true,
      FILE_TIMEOUT_MS,
      contentType,
      {
        'content-length': String(size),
        'x-wildcrane-upload-token': uploadToken,
      },
      signal,
      FILE_TIMEOUT_MS,
    )
    return sent.ok ? answerOf(sent.value) : sent
  }
  const token = await accessToken()
  if (!token.ok) {
    return token.reason === 'unreachable'
      ? { ok: false, error: token.error }
      : { ok: false, error: 'Sign in again.', code: 'unauthenticated' }
  }
  let stream: fs.ReadStream | null = null
  try {
    stream = fs.createReadStream(payload.filePath)
    const webStream = Readable.toWeb(stream) as unknown as BodyInit
    const response = await fetch(`${cloudEndpoints().api}${route}`, {
      method: 'PUT',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token.token}`,
        'content-type': contentType,
        'content-length': String(size),
        'x-wildcrane-upload-token': uploadToken,
      },
      body: webStream,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FILE_TIMEOUT_MS)]) : AbortSignal.timeout(FILE_TIMEOUT_MS),
      ...({ duplex: 'half' } as Record<string, unknown>),
    })
    return await answerOf(response)
  } catch (e) {
    stream?.destroy()
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function putPreviewCacheManifest(
  task: string,
  uploadToken: string,
  manifest: Record<string, unknown>,
  signal?: AbortSignal,
  options?: { rev?: number | null },
): Promise<Call<{ stored: boolean; task?: string; rev?: number; target?: 'latest' | 'rev' }>> {
  const rev = options?.rev
  const query = rev !== undefined && rev !== null && Number.isSafeInteger(rev) && rev >= 0 ? `?rev=${rev}` : ''
  const sent = await send(
    'PUT',
    `/v1/runner/preview-cache/manifests/${q(task)}${query}`,
    manifest,
    true,
    TIMEOUT_MS,
    undefined,
    { 'x-wildcrane-upload-token': uploadToken },
    signal,
  )
  return sent.ok ? answerOf(sent.value) : sent
}

// --- rejection review (#2067) -----------------------------------

export interface Rejection {
  id: string
  number: number
  title: string
  request: string
  reason: string
  cancelled_at: string
}

/** What the workspace's rejection review has not learned yet. */
export const readRejections = (workspace: string) =>
  request<{ tasks: Rejection[] }>('GET', `/v1/rejections?workspace=${q(workspace)}`)

export const markReviewed = (tasks: string[]) =>
  request<{ tasks: number }>('POST', '/v1/rejections/reviewed', { tasks })


// --- a Claude Code discussion (#2161) ------------------------------------------

export interface Discussion {
  id: string
  workspace: string
  project: string | null
  title: string
  version: number
  goals: Goal[]
  updated_at: string
}

/** Without a project, the discussion is the personal workspace's, in no project. */
export const openDiscussion = (project: string | null, requestId: string, host: 'claude-code' | 'codex' | 'cursor' | 'orca' | 'dsh' | 'kimi' | 'grok' | 'opencode' | 'antigravity' = 'claude-code') =>
  request<Discussion>('POST', '/v1/discussions/external', { ...(project ? { project } : {}), requestId, host })

export const readDiscussion = (id: string) =>
  request<Discussion>('GET', `/v1/discussions/${q(id)}`)
