// A Runner workspace's new tasks go to Cloud (#2063): the Runner names the task a job runs for
// in `AI4KANBAN_TASK`, and a task made there is a Cloud task of the same project, numbered by
// Cloud and linked back to that task. Without the variable nothing here is used.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { readStudioDownload } from '../shared/studio-package'
import type { PreviewDefinition } from '../shared/preview-definitions'
import type { FlatReviewPlan } from '../shared/review-plan'
import { cloudConfigured, cloudEndpoints, NOT_CONFIGURED } from './config'
import { accessToken, type TokenResult } from './session'
import { runnerBoardRoot } from '../machine/project'
import { cloudProblem, invalidResponse, isRecord, readCloudJson } from './response'

/** A refusal with no `code` never reached the service. */
export type CloudCall<T> = { ok: true; value: T } | { ok: false; error: string; code?: string; status?: number; retryable?: boolean }

export const TASK_ENV = 'AI4KANBAN_TASK'

/** The Cloud task this process works for, when a Runner started it — otherwise null. */
export function workspaceTask(): string | null {
  const id = process.env[TASK_ENV]
  return id && id.trim() ? id.trim() : null
}

export interface CloudTask {
  id: string
  key: string
  project: string
  studio: { id: string } | null
}

/** `WC-12` → 12. */
export const numberOf = (key: string): number => Number(/-(\d+)$/.exec(key)?.[1] ?? NaN)

/** An akb studio name as Cloud's id: a built-in's (`coding` → `wf_builtin_coding`), or an
 *  account's own folder (`wf-0190ab` → `wf_0190ab`). */
export function cloudStudio(name: string): string {
  if (/^wf-/.test(name)) return name.replace('-', '_')
  return `wf_builtin_${name.replace(/-/g, '_')}`
}

export async function call<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', route: string, body?: unknown, key?: string,
  { allowResultError = false, downloadBytes, maxDownloadBytes, auth, signal, timeoutMs }: {
    signal?: AbortSignal; allowResultError?: boolean; downloadBytes?: number; maxDownloadBytes?: number;
    auth?: Extract<TokenResult, { ok: true }>; timeoutMs?: number
  } = {},
): Promise<CloudCall<T> & { replayed?: boolean }> {
  if (!cloudConfigured()) return { ok: false, error: NOT_CONFIGURED, code: 'bad_request' }
  const token = auth ?? await accessToken()
  if (!token.ok) {
    return token.reason === 'unreachable'
      ? { ok: false, error: `Cloud could not be reached: ${token.error}`, code: 'unreachable', retryable: true }
      : { ok: false, error: token.reason === 'expired' ? 'Cloud sign-in has expired. Sign in again.' : 'This machine is not signed in to Cloud.', code: 'unauthenticated' }
  }
  let response: Response
  const defaultTimeout = body instanceof Blob || downloadBytes !== undefined || maxDownloadBytes !== undefined
    ? 10 * 60_000
    : 20_000
  const timeout = AbortSignal.timeout(timeoutMs ?? defaultTimeout)
  try {
    response = await fetch(`${cloudEndpoints().api}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token.token}`,
        ...(body ? { 'content-type': body instanceof Blob ? body.type : 'application/json' } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      ...(body ? { body: body instanceof Blob ? body : JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (e) {
    return { ok: false, error: `Cloud could not be reached: ${e instanceof Error ? e.message : String(e)}`, code: 'unreachable', retryable: true }
  }
  if (response.ok && maxDownloadBytes !== undefined) {
    const size = Number(response.headers.get('content-length'))
    if (Number.isSafeInteger(size) && size > 0 && size <= maxDownloadBytes) {
      try {
        return { ok: true, value: await readStudioDownload(response, size) as T }
      } catch {
        // The caller can retry the download.
      }
    } else {
      await response.body?.cancel().catch(() => {})
    }
    const problem = invalidResponse('a complete audio artifact')
    return { ok: false, ...problem, error: problem.message }
  }
  if (response.ok && downloadBytes !== undefined) {
    try {
      return { ok: true, value: await readStudioDownload(response, downloadBytes) as T }
    } catch (error) {
      return { ok: false, error: (error as Error).message, code: 'invalid_response' }
    }
  }
  if (response.status === 204) return { ok: true, value: undefined as T }
  const parsed = await readCloudJson(response)
  const problem = (response.ok && allowResultError ? null : cloudProblem(response, parsed))
    ?? (isRecord(parsed) ? null : invalidResponse('a valid JSON response'))
  if (problem) return { ok: false, ...problem, error: problem.message }
  return { ok: true, value: parsed as T, replayed: response.headers.get('idempotent-replayed') === 'true' }
}

export interface NewTask {
  title: string
  /** What the task's own card is written from. */
  request?: string
  /** An akb studio name; left off, the source task's. */
  studio?: string
  /** Cloud runs it at once, from planning. */
  run?: boolean
  /** What tells this task apart from another made from the same one, with the title. */
  slug?: string
  /** The card's fields, for the card a task that runs gets in Cloud. */
  metadata?: CardFields
  /** Selected Previews (`[]` for explicit none; omitted for undecided). */
  review_plan?: FlatReviewPlan | []
  /** Custom Preview definitions saved alongside the task. */
  preview_definitions?: PreviewDefinition[]
  /** The agent making it, recorded as its creator (#95). */
  agent?: string
}

export interface CardFields {
  related?: string[]
  blocked_by?: string[]
}

export type Made = CloudCall<{ task: CloudTask; number: number; from: CloudTask; replayed: boolean }>

/** A task of the source task's project. A retry of the same one answers the task already made. */
export async function createTask(from: string, said: NewTask): Promise<Made> {
  const source = await call<CloudTask>('GET', `/v1/tasks/${encodeURIComponent(from)}`)
  if (!source.ok) return source
  const studio = said.studio ? cloudStudio(said.studio) : source.value.studio?.id
  const body = {
    title: said.title,
    project: source.value.project,
    ...(studio ? { studio } : {}),
    ...(said.request?.trim() ? { request: said.request.trim() } : {}),
    source: 'api',
    source_context: { task: from, ...(said.agent ? { agent: said.agent } : {}) },
    ...(said.run ? { run: true } : {}),
    ...(said.review_plan !== undefined ? { review_plan: said.review_plan } : {}),
    ...(said.preview_definitions !== undefined ? { preview_definitions: said.preview_definitions } : {}),
    ...(said.metadata && Object.keys(said.metadata).length ? { metadata: said.metadata } : {}),
  }
  const key = `akb-${crypto.createHash('sha256').update(`${from}\n${said.slug?.trim() || said.title}`).digest('hex').slice(0, 40)}`
  const made = await call<CloudTask>('POST', '/v1/tasks', body, key)
  if (!made.ok) return made
  const number = numberOf(made.value.key)
  if (!Number.isInteger(number)) return { ok: false, error: `Cloud answered a task with no number: ${made.value.key}`, code: 'refused' }
  return { ok: true, value: { task: made.value, number, from: source.value, replayed: made.replayed === true } }
}

/** The Cloud project a Runner keeps this board for: the board is `<project>/.akb/kanban`, and the
 *  Runner's `.akb/base.json` beside it holds that project's files. Null on a board no Runner keeps. */
export function runnerProject(board: string): string | null {
  const root = runnerBoardRoot(board)
  if (!root) return null
  const linked = linkedProject(root)
  return linked.ok ? linked.value : null
}

/** 严格读取 Runner 已有的项目关联，不猜测项目。 */
export function linkedProject(root: string): CloudCall<string | null> {
  const binding = linkedBoard(root)
  return binding.ok ? { ok: true, value: binding.value?.project ?? null } : binding
}

export function runnerWorkspace(board: string, project: string): string | undefined {
  const root = runnerBoardRoot(board)
  const binding = root && linkedBoard(root)
  if (binding && binding.ok && binding.value?.project === project) return binding.value.workspace
}

function linkedBoard(root: string): CloudCall<{ project: string; workspace?: string } | null> {
  const baseFile = path.join(root, '.akb', 'base.json')
  const markerFile = path.join(root, '.akb', 'project.json')
  const hasBase = fs.existsSync(baseFile)
  const hasMarker = fs.existsSync(markerFile)
  if (!hasBase && !hasMarker) return { ok: true, value: null }
  let baseProject: string | undefined
  let workspace: string | undefined
  if (hasBase) {
    try {
      const base = JSON.parse(fs.readFileSync(baseFile, 'utf8')) as { project?: unknown; workspace?: unknown; files?: unknown }
      if (!base || typeof base !== 'object' || (base.project !== undefined && (typeof base.project !== 'string' || !base.project.trim()))
        || (base.files !== undefined && (!base.files || typeof base.files !== 'object' || Array.isArray(base.files)))) throw new Error()
      const projects = new Set(Object.keys(base.files ?? {}).flatMap((p) => /^projects\/([^/]+)\//.exec(p)?.[1] ?? []))
      if (typeof base.project === 'string') projects.add(base.project)
      if (projects.size !== 1) throw new Error()
      baseProject = [...projects][0]!
      workspace = typeof base.workspace === 'string' && base.workspace.trim() ? base.workspace : undefined
    } catch {
      return { ok: false, error: 'The project link is invalid or names multiple projects.', code: 'invalid-link' }
    }
  }
  let markerProject: string | undefined
  if (hasMarker) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')) as { project?: unknown }
      const id = typeof marker?.project === 'string' ? marker.project.trim() : ''
      if (!id || !/^[\w-]{1,100}$/.test(id)) throw new Error()
      markerProject = id
    } catch {
      return { ok: false, error: 'The project link is invalid or names multiple projects.', code: 'invalid-link' }
    }
  }
  if (baseProject && markerProject && baseProject !== markerProject) {
    return { ok: false, error: 'The project link is invalid or names multiple projects.', code: 'invalid-link' }
  }
  return { ok: true, value: { project: (baseProject ?? markerProject)!, workspace } }
}

export async function creationProject(root: string, task = workspaceTask()): Promise<CloudCall<string>> {
  const link = linkedProject(root)
  if (!link.ok) return link
  let project = link.value
  if (task) {
    const source = await call<CloudTask>('GET', `/v1/tasks/${encodeURIComponent(task)}`)
    if (!source.ok) return {
      ...source,
      error: source.code === 'forbidden'
        ? 'Cannot access this task. Check your account and task access in WildCrane, then try again.'
        : source.code === 'not_found'
          ? 'This task does not exist. Start a new task from the WildCrane web app.'
          : source.error,
    }
    if (project && project !== source.value.project) return { ok: false, error: 'The source task conflicts with this board’s project link.', code: 'invalid-link' }
    project = source.value.project
  }
  if (!project) return { ok: false, error: 'This board is not linked to a Cloud project.', code: 'unlinked' }
  const checked = await call<unknown>('GET', `/v1/projects/${encodeURIComponent(project)}`)
  return checked.ok ? { ok: true, value: project } : checked
}

export async function createProjectTask(project: string, said: NewTask, key: string): Promise<CloudCall<{ task: CloudTask; number: number }>> {
  const made = await call<CloudTask>('POST', '/v1/tasks', {
    title: said.title, project, source: 'api',
    ...(said.studio ? { studio: cloudStudio(said.studio) } : {}),
    ...(said.request?.trim() ? { request: said.request.trim() } : {}),
    ...(said.agent ? { source_context: { agent: said.agent } } : {}),
    ...(said.review_plan !== undefined ? { review_plan: said.review_plan } : {}),
    ...(said.preview_definitions !== undefined ? { preview_definitions: said.preview_definitions } : {}),
  }, key)
  if (!made.ok) return made
  const number = numberOf(made.value.key)
  if (!Number.isInteger(number)) return { ok: false, error: `Cloud answered a task with no number: ${made.value.key}`, code: 'refused' }
  return { ok: true, value: { task: made.value, number } }
}
