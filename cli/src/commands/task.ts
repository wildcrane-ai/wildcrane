import { materializeDocs } from '../lib/docs'
import { hasInPlaceArchiveCommit, landingOf, recordDeliveryArchive } from '../lib/agent/delivery-archive'
import { cleanupCodingWorkspace } from '../lib/studios/coding-delivery'
import { isCodingStudio } from '../lib/shared/board-files'
import { lockDeliveryProject, verifiedDeliveryWorkspace } from '../lib/agent/delivery-workspace'
import { deliveryIdEnv, deliveryPhase, insideRun, readOrcaTurnContext, savedPreviewFile } from '../lib/agent/env'
import { activeStudioPin, materializeStudio, pinTaskStudio, readVersion } from '../lib/agent/cloud-studios'
import { buildTaskContext, localTaskRecord, readableFile, readTaskSnapshot, taskDiscussionFile, type ContextAction } from '../lib/agent/context'
import { promptCommand } from '../lib/agent/command'
import { runAgent } from '../lib/agent/project-agent'
import { activeDelivery, completedImplementationSession, findDelivery, IMPLEMENT_BEFORE_LAND, taskBuild } from '../lib/agent/deliveries'
import { taskChatFile } from '../lib/agent/task-chats'
import { runnerHome } from '../lib/machine/runner'
import { formatPreviewDefinitions, mergePreviewDefinitions, previewDefinitionsSchema } from '../lib/shared/preview-definitions'
import { addPreviewsToPlan, agentReview, isFlatReviewPlan, reviewAllows, reviewAuthorization, reviewPlanFromOptions, reviewPreviewIds, type SavedPreviewInputs, type TaskReview } from '../lib/shared/review-plan'
// `akb task`, `workspace`, `project`, `runner` (#550): the signed-in account's WildCrane tasks, read
// and changed from any chat.

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { cloudEndpoints } from '../lib/cloud/config'
import { accessToken, CLOUD_ACCESS_HINTS } from '../lib/cloud/session'
import { confirmRunnerBinding } from '../lib/cloud/runner-binding'
import { cloudStudio, linkedProject, numberOf, runnerProject, workspaceTask, type CardFields } from '../lib/cloud/tasks'
import { executionOf } from '../lib/cloud/execution'
import { prepareLocalArchiveInput } from '../lib/cloud/archive'
import { BOARD_LINK_HINT, resolveBoard, selectBoard, useBoard } from '../lib/board-cli'
import { locate, locateArchived } from '../lib/cards'
import { peekRun } from '../lib/agent/sessions'
import { readRuns } from '../lib/agent/store'
import { withCreationLock } from '../lib/agent/creation-lock'
import { withBoardLock } from '../lib/lock'
import { readRemoval, writeRemoval, type TaskOperationResult } from '../lib/cloud/task-operation'
import type { ArchiveInput } from '../lib/shared/delivery-evidence'
import { legacyStudioRuleFile, projectConfigFile, studioConfigFile, studioName } from '../lib/shared/board-files'
import { withSyncLock } from '../lib/shared/board-conflicts'
import { cmdResumeBuild } from './run'
import { cmdRemove, recoveredArchiveHandoff } from './remove'
import { updateCardQuestions } from './card'
import { BoardError, say, warn } from '../lib/io'
import { realPathOf, runnerBoardRoot } from '../lib/machine/project'
import { cloudError, cloudProblem, hasText, invalidResponse, isRecord, readCloudJson, requireResponse } from '../lib/cloud/response'
import { ASSETS, die, REPO_ROOT, projectRootOf, setBoardDir } from '../lib/paths'
import { extractPreviewBlocks } from '../lib/shared/preview-blocks'
import { normalizeCardFrontmatter, parseFrontmatter } from '../lib/frontmatter'
import { readQuestionOps } from '../lib/questions'
import { applyQuestionOps, questionPositions, QuestionOpError } from '../lib/question-ops'
import type { Typed } from '../lib/cli/shared'
import type { MoveResult } from '../lib/types'
import { parseTaskNumbers } from '../lib/validate'

const refuse = (message: string, code: string): never => { throw cloudError({ code, message, retryable: false }) }

/** One Cloud call as the signed-in account; every refusal ends the command with Cloud's words. */
export async function cloud<T>(
  method: string,
  route: string,
  body?: unknown,
  signal?: AbortSignal,
  idempotencyKey?: string,
  execution = false,
): Promise<T> {
  process.env.AI4KANBAN_HOME ??= process.env.WILDCRANE_HOME || path.join(os.homedir(), '.wildcrane')
  const token = await accessToken()
  if (!token.ok) throw cloudError({ code: token.reason.replace('-', '_'), message: ('error' in token ? token.error : undefined) ?? CLOUD_ACCESS_HINTS[token.reason],
    retryable: token.reason === 'unreachable' })
  let response: Response
  const request = new AbortController()
  const abort = () => request.abort()
  if (signal?.aborted) request.abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(abort, 30_000)
  try {
    try {
      const executionHeader = execution
        ? process.env.AI4KANBAN_EXECUTION ?? (() => {
            const orca = readOrcaTurnContext()
            return orca?.jobId && orca.machineId ? JSON.stringify({ job: orca.jobId, machine: orca.machineId }) : undefined
          })()
        : undefined
      response = await fetch(`${cloudEndpoints().api}${route}`, {
        method,
        headers: {
          authorization: `Bearer ${token.token}`,
          ...(executionHeader ? { 'x-wildcrane-execution': executionHeader } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: request.signal,
      })
    } catch {
      throw cloudError({ code: 'unreachable', message: CLOUD_ACCESS_HINTS.unreachable, retryable: true })
    }
    const value = await readCloudJson(response)
    const problem = cloudProblem(response, value)
    if (problem) throw cloudError(problem)
    if (!isRecord(value)) throw cloudError(invalidResponse('a valid JSON response'))
    return value as T
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

const enc = encodeURIComponent
const WEB = () => process.env.WILDCRANE_WEB_URL || 'https://app.wildcrane.ai'
export const taskUrl = (key: string) => `${WEB()}/tasks/${enc(key)}`

interface Page<T> { data: T[]; next: string | null }
interface Project { id: string; slug?: string; workspace: string; workspace_slug?: string; name: string; prefix: string }
interface Workspace { id: string; slug?: string; name: string }
type Task = {
  id: string
  key: string
  title: string
  status: string
  project?: string
  studio: { id: string; name: string } | null
  card_version?: number | null
  card_display?: { blockedBy: string[] } | null
  run?: { state: 'queued' | 'running'; runner_connected: boolean } | null
  waiting_for_slot?: boolean
  last_job?: string | null
  landing?: { commit: string; branch: string } | null
  failure?: string | null
  review?: TaskReview | null
  review_revision?: number
  preview_inputs?: SavedPreviewInputs
  preview_definitions?: TaskReview['preview_definitions']
}

export const agentTaskContext = () => Boolean(insideRun() || executionOf() || workspaceTask())

function taskReceipt<T extends Pick<Task, 'review' | 'review_revision'>>(task: T) {
  if (!agentTaskContext()) return task
  const { review, review_revision: _revision, ...rest } = task
  return { ...rest, ...(review !== undefined && { review: review && agentReview(review) }) }
}

async function all<T>(route: string): Promise<T[]> {
  const rows: T[] = []
  const cursors = new Set<string>()
  let after: string | null = null
  do {
    const page: Page<T> = await cloud('GET', `${route}${route.includes('?') ? '&' : '?'}limit=100${after ? `&after=${enc(after)}` : ''}`)
    requireResponse(page, 'a valid results page', value => Array.isArray(value.data)
      && (value.next === null || hasText(value.next) && !cursors.has(value.next)))
    rows.push(...page.data)
    after = page.next
    if (after) cursors.add(after)
  } while (after)
  return rows
}

export interface TaskLocation { board?: string | null; dir?: string | null; cwd?: string }

/** Read the selected board's project, or walk upward from the selected directory. */
function linked(location: TaskLocation): string | null {
  const cwd = location.cwd ?? process.cwd()
  const board = location.board ?? (process.env.AI4KANBAN_BOARD?.trim() || null)
  if (board) {
    const link = linkedProject(projectRootOf(path.resolve(cwd, board)))
    return link.ok ? link.value : null
  }
  for (let dir = path.resolve(cwd, location.dir ?? '.'); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.akb', 'base.json'))) {
      const link = linkedProject(dir)
      return link.ok ? link.value : null
    }
    if (path.dirname(dir) === dir) return null
  }
}

const projectLine = (p: Project) =>
  p.workspace_slug && p.slug
    ? `${p.workspace_slug}/${p.slug}  ${p.id}  ${p.prefix}  ${p.name}`
    : `${p.id}  ${p.prefix}  ${p.name}`

const workspaceLine = (w: Workspace) => (w.slug ? `${w.slug}  ${w.id}  ${w.name}` : `${w.id}  ${w.name}`)

const projectPath = (ref: string) => ref.split('/').map(enc).join('/')

async function project(asked: string | undefined, location: TaskLocation): Promise<string> {
  const id = asked ?? linked(location)
  if (id) return id
  const rows = await all<Project>('/v1/projects')
  return refuse(`Pick a project with --project: ${rows.map(projectLine).join(', ') || 'none yet'}`, 'no_project')
}

async function workspace(asked: string | undefined, location: TaskLocation): Promise<string> {
  if (asked) return asked
  const prj = linked(location)
  if (prj) return (await cloud<Project>('GET', `/v1/projects/${projectPath(prj)}`)).workspace
  const rows = await all<Workspace>('/v1/workspaces')
  return refuse(`Pick a workspace with --workspace: ${rows.map(workspaceLine).join(', ')}`, 'no_project')
}

/** `WC-12` and `task_…` as given; a bare `12` in the linked project's numbering. */
export async function taskRef(asked: string, location: TaskLocation = {}): Promise<string> {
  if (!/^\d+$/.test(asked.trim())) return asked.trim()
  const prj = linked(location)
  if (!prj) refuse('Write the full task key, like WC-12, or run this in a linked folder.', 'no_project')
  return `${(await cloud<Project>('GET', `/v1/projects/${projectPath(prj!)}`)).prefix}-${asked.trim()}`
}

export async function taskList(opts: { project?: string; workspace?: string; status?: string }, location: TaskLocation = {}): Promise<MoveResult> {
  const scope = opts.project || !opts.workspace ? `project=${enc(await project(opts.project, location))}` : `workspace=${enc(opts.workspace)}`
  const data = await all<Task>(`/v1/tasks?${scope}${opts.status ? `&status=${enc(opts.status)}` : ''}`)
  for (const t of data) say(`${t.key}  ${t.status}  ${t.title}`)
  return { data: data.map(taskReceipt), next: null }
}

function taskFiles(task: Pick<Task, 'id' | 'project' | 'studio'>, board: string | null, location: TaskLocation) {
  const local = board && runnerProject(board) === task.project ? localTaskRecord(board, task.id) : null
  const chat_file = /^task_[\w-]+$/.test(task.id) ? readableFile(taskChatFile(task.id)) : null
  if (!local) return { card_file: null, asset_folder: null, chat_file, discussion_file: null, approved_inputs_file: null, delivery: null, config_files: [] }
  const foundBoard = { root: projectRootOf(local.board), board: local.board, named: !!location.board }
  useBoard(foundBoard, !!location.dir, true)
  const found = (fs.existsSync(path.join(local.board, 'todo')) && locate(local.number)) || locateArchived(local.number)
  const card_file = found ? readableFile(found.kind === 'group' ? path.join(found.target, 'root.md') : found.target) : null
  const delivery = taskBuild(local.number)
  const current = workspaceTask() === local.task && !!runnerTaskBoard(location)
  const studio = task.studio?.id
  const config_files = [projectConfigFile, ...(studio ? [studioConfigFile(studio), legacyStudioRuleFile(studio)] : [])]
    .map(file => readableFile(path.join(local.board, file))).filter(file => file !== null)
  return {
    card_file,
    asset_folder: path.join(ASSETS, String(local.number)),
    chat_file,
    discussion_file: taskDiscussionFile(local.board, local.task),
    approved_inputs_file: current ? readableFile(savedPreviewFile()) : null,
    delivery: delivery ? buildSummary(delivery) : null,
    config_files,
  }
}

function showReview(task: Task, card: string) {
  const review = task.review
  const nodes = new Map(Array.isArray(review?.plan) ? review.plan.map(node => [node.id, node]) : [])
  const stages = new Map(review?.stages.map(stage => [stage.id, stage]))
  if (review) {
    say('\n## Review')
    for (const stage of stages.values()) {
      const node = nodes.get(stage.id)
      say(`- ${stage.id} · ${node?.previews.length ? node.previews.join(', ') + ' · ' : ''}${stage.status}${node?.after.length ? ' · after ' + node.after.join(', ') : ''}`)
    }
    if (isFlatReviewPlan(review.plan)) {
      if (review.plan.rule) say(review.plan.rule)
      const agent = agentTaskContext()
      for (const approval of review.approvals ?? []) {
        if ('question' in approval) say(`- ${approval.stage} · ${approval.preview} · ${agent ? '' : 'version ' + approval.revision + ' · '}${approval.question}`)
      }
    }
    const authorization = reviewAuthorization(review)
    if (review.execution_authorized ?? reviewAllows(authorization, 'implement')) say('Delivery authorized.')
    else if (review.execution_authorized === false || authorization.kind === 'plan') say('Planning only.')
  }

  const inputs = task.preview_inputs
  const blocks = extractPreviewBlocks(parseFrontmatter(card).body)
  const approved = [...stages.values()].filter(stage => stage.status === 'approved').map(stage => ({
    stage, previews: stage.previews ?? nodes.get(stage.id)?.previews ?? (stage.preview ? [stage.preview] : []),
  }))
  const previews = new Set([...blocks.map(block => block.id), ...Object.keys(inputs?.sections ?? {}),
    ...approved.flatMap(stage => stage.previews)])
  if (!previews.size) return
  say('\n## Previews')
  for (const id of previews) {
    say(`- ${id}`)
    for (const source of inputs?.sections?.[id]?.sources ?? []) {
      say(`  - ${source}`)
    }
    for (const { stage, previews } of approved) {
      if (previews.includes(id)) say(`  - Approved · ${stage.id}`)
    }
  }
}

async function readTask(id: string, location: TaskLocation): Promise<Task> {
  const task = requireTask(await cloud<Task>('GET', `/v1/tasks/${enc(await taskRef(id, location))}`))
  if (task.studio != null && (!isRecord(task.studio) || !hasText(task.studio.name))) {
    throw cloudError(invalidResponse('the task’s Studio'))
  }
  return task
}

async function readTaskCard(task: Task): Promise<{ body: string } | null> {
  let card: { body: string } | null = null
  if (task.studio) {
    try {
      card = requireResponse(await cloud<{ body: string }>('GET', `/v1/tasks/${enc(task.id)}/card`),
        'the card body', value => hasText(value.body))
    } catch (error) {
      if (!(error instanceof BoardError) || error.details.code !== 'not_found' || (task.card_version ?? 0) > 0) throw error
    }
  }
  return card
}

export async function taskContext(id: string, action: ContextAction, location: TaskLocation, notes?: string) {
  process.env.AI4KANBAN_HOME ??= runnerHome()
  const ref = id.trim()
  const number = /^#?(\d+)$/.exec(ref)?.[1]
  const current = workspaceTask()
  const runnerBoard = current ? runnerTaskBoard(location) : null
  const local = current && runnerBoard ? localTaskRecord(runnerBoard, current) : null

  if (!current && action !== 'card-chat' && number && !linked(location)) {
    const selected = resolveBoard('task context', { board: location.board, dir: location.dir ?? null,
      cwd: location.cwd ?? process.cwd(), installHint: BOARD_LINK_HINT })
    if (!runnerProject(selected.board)) {
      selectBoard(selected, !!location.dir)
      const snapshot = readTaskSnapshot({ action, board: selected.board, number: Number(number), current: true, notes })
      if (!snapshot.card) return refuse(`No card #${number} on this board.`, 'local_card_unavailable')
      return buildTaskContext(snapshot, promptCommand(selected.board, location.cwd))
    }
  }

  const ownRef = current && (ref === current || local && Number(number) === local.number)
  if (ownRef && !local) return refuse(`Cannot find the current task’s local card. Use \`akb task show ${current}\`.`, 'local_card_unavailable')
  const task = ownRef ? null : await readTask(number ?? ref, location)
  const taskId = task?.id ?? current!
  const own = taskId === current && !!runnerBoard
  const selected = own ? runnerBoard : linkedBoard(location)
  const project = task?.project ?? (own && selected ? runnerProject(selected) : null)
  const board = selected && runnerProject(selected) === project ? selected : null
  if (board) selectBoard({ board, root: projectRootOf(board), named: !!location.board }, !!location.dir)
  const snapshot = readTaskSnapshot({ action, board, task: taskId, ref: task?.key ?? taskId, project,
    current: own && !!board, notes, studioId: task?.studio?.id, review: task?.review, previewDefinitions: task?.preview_definitions })
  if (own && !snapshot.card) return refuse(`Cannot find the current task’s local card. Use \`akb task show ${current}\`.`, 'local_card_unavailable')
  if (!snapshot.studio) {
    if (!task?.studio?.id) return refuse(`Task ${task?.key ?? taskId} has no Studio.`, 'studio_version_missing')
    const loaded = await pinTaskStudio(taskId)
    if (!loaded.ok) return refuse(loaded.error, loaded.code ?? 'studio_version_missing')
    snapshot.studio = loaded.value
  }
  if (!snapshot.card && task) snapshot.body = (await readTaskCard(task))?.body ?? ''
  return buildTaskContext(snapshot, promptCommand(board, location.cwd))
}

function buildSummary(delivery: NonNullable<ReturnType<typeof taskBuild>>) {
  let directory: string | null = null
  try { directory = verifiedDeliveryWorkspace(REPO_ROOT, delivery) ?? null } catch {}
  return {
    status: delivery.status,
    landing: delivery.landing ?? null,
    directory,
    completedSteps: [...new Set([
      ...(delivery.implementation ? ['Implement'] : []),
      ...(delivery.completions ?? []).map(receipt =>
        receipt.commit && !receipt.finished ? 'Implement' : delivery.steps[receipt.step - 1]?.step ?? String(receipt.step)),
      ...(delivery.status === 'finished' ? ['Archive'] : []),
    ])],
    ...(delivery.branch !== undefined ? { branch: delivery.branch } : {}),
    ...(delivery.targetBranch !== undefined ? { targetBranch: delivery.targetBranch } : {}),
    ...(delivery.base !== undefined ? { base: delivery.base } : {}),
  }
}

function showBuildSummary(delivery: ReturnType<typeof buildSummary>) {
  say(`- Status: ${delivery.status}`)
  say(`- Directory: ${delivery.directory ?? 'unavailable'}`)
  if (delivery.branch) say(`- Work branch: ${delivery.branch}`)
  if (delivery.targetBranch) say(`- Target branch: ${delivery.targetBranch}`)
  if (delivery.base) say(`- Base commit: ${delivery.base}`)
  if (delivery.completedSteps.length) say(`- Completed steps: ${delivery.completedSteps.join(', ')}`)
  if (delivery.landing) say(`- Landing: ${delivery.landing.commit ?? delivery.landing.status}`)
}

function localTaskBoard(id: string, location: TaskLocation) {
  if (!/^#?\d+$/.test(id) || workspaceTask() || linked(location)) return
  const board = resolveBoard('task', { board: location.board, dir: location.dir ?? null, cwd: location.cwd ?? process.cwd(), installHint: BOARD_LINK_HINT })
  if (!runnerProject(board.board)) return board
}

export async function taskShow(id: string, location: TaskLocation = {}): Promise<MoveResult> {
  const local = localTaskBoard(id, location)
  if (local) {
    selectBoard(local, !!location.dir)
    const number = Number(id.replace('#', ''))
    const found = locate(number) ?? locateArchived(number)
    if (!found) return refuse(`No task #${number} on this board.`, 'not_found')
    const file = found.kind === 'group' ? path.join(found.target, 'root.md') : found.target
    const body = fs.readFileSync(file, 'utf8')
    const asset_folder = path.join(ASSETS, String(number))
    const build = taskBuild(number)
    const delivery = build ? buildSummary(build) : null
    say(`Task #${number}
Card file: ${file}
Asset folder: ${asset_folder}

${body.trimEnd()}`)
    if (delivery) {
      say('\n## Build')
      showBuildSummary(delivery)
    }
    return { cardId: number, card: { body }, asset_folder, delivery }
  }
  const task = await readTask(id, location)
  const card = await readTaskCard(task)
  const board = linkedBoard(location)
  const removal = board && /^task_[\w-]+$/.test(task.id) ? readRemoval(board, task.id) : null
  const archive = board ? archiveReceipt(board, task.id) : null
  const sync = removal && (removal.status !== 'confirmed' || task.status === 'cancelled')
    ? { kind: 'remove', ...operationStatus(removal) }
    : archive && (archive.status === 'confirmed') === (task.status === 'done') ? { kind: 'archive', ...operationStatus(archive) } : null
  const files = taskFiles(task, board, location)
  say(`${task.key}  ${task.title}`)
  say(`${task.status}${task.studio ? `  ${task.studio.name}` : ''}  ${taskUrl(task.key)}`)
  const blockers = task.card_display?.blockedBy ?? []
  if (task.run?.state === 'queued') {
    if (!task.run.runner_connected) say('Waiting for the Runner to connect.')
    if (task.waiting_for_slot) say('Waiting for a Runner slot.')
  }
  if (blockers.length && !task.run) say(`Execution waits for ${blockers.join(', ')}.`)
  if (task.project) say(`Project: ${task.project}`)
  if (files.card_file || task.studio) say(`Card file: ${files.card_file ?? 'unavailable on this computer'}`)
  if (files.asset_folder) say(`Asset folder: ${files.asset_folder}`)
  if (card) say(`\n${normalizeCardFrontmatter(card.body).trim()}`)
  else if (task.studio) say('The card has not been generated yet.')
  const questions = parseFrontmatter(card?.body ?? '').meta?.questions ?? []
  if (card) {
    say('\n## Questions')
    say(questions.length ? questions.map(q => `- ${q.text}${q.options?.length ? ` (${q.options.join(' / ')})` : ''}`).join('\n') : 'No open questions.')
  }
  showReview(task, card?.body ?? '')
  if (task.review || files.delivery || files.approved_inputs_file) {
    say('\n## Build')
    if (files.delivery) showBuildSummary(files.delivery)
    say(`- Approved inputs: ${files.approved_inputs_file ?? 'no local manifest available'}`)
    if (task.review?.stages.some(stage => stage.snapshot)) say(`- Review snapshots: \`akb task review ${task.key}\``)
  }
  say('\n## Chat')
  say(`- Recent task chat: ${files.chat_file ?? `no local file; use \`akb task chat ${task.key}\``}`)
  if (files.discussion_file) say(`- Source discussion: ${files.discussion_file}`)
  if (task.studio?.id) {
    const pin = activeStudioPin(task.id)
    const held = pin?.studio === task.studio.id ? readVersion(pin.studio, pin.version) : null
    const studioDir = held ? materializeStudio(held) : undefined
    const componentDocsDir = path.join(materializeDocs(), 'components')
    const studio = studioName(task.studio.id)
    say(`\n## Studio\n- ${task.studio.name} · ${studio}`)
    if (studioDir) say(`- Studio files: ${studioDir} (read STUDIO.md and shared/RULES.md if present).`)
    else say(`- Studio files unavailable. Load the pinned version with \`akb task context ${task.key} --action card-chat\`.`)
    say(`- Component documentation: ${componentDocsDir}.`)
    for (const file of files.config_files) say(`- Configuration file: ${file}`)
  }
  const definitions = formatPreviewDefinitions(mergePreviewDefinitions(task.review?.preview_definitions ?? [], task.preview_definitions ?? []))
  if (definitions) say(`\n${definitions}`)
  if (sync) say(`${sync.kind === 'remove' ? 'Removal' : 'Archive'}: ${sync.status}${'code' in sync && sync.code ? ` [${sync.code}] ${sync.message ?? ''}` : ''}.`)
  return { ...taskReceipt(task), card, local_context: files, card_read_status: card ? 'available' : task.studio ? 'not_generated' : 'no_studio', ...(sync ? { sync } : {}) }
}

export interface TaskCreateOptions {
  source?: string[]
  slug?: string
  project?: string
  studio?: string
  previews?: string
  previewDefinitionsFile?: string
  blockedBy?: string[]
  related?: string[]
}

async function taskCreateMetadata(opts: TaskCreateOptions, target: string): Promise<CardFields> {
  const blockers = parseTaskNumbers(opts.blockedBy ?? [], 'blocked-by')
  const related = parseTaskNumbers(opts.related ?? [], 'related')
  const open = new Set<number>()
  await Promise.all([...new Set([...blockers, ...related])].map(async number => {
    const matches = await all<Task>(`/v1/tasks?project=${enc(target)}&q=${enc(`#${number}`)}`)
    if (matches.some(task => (!target.startsWith('prj_') || task.project === target) && numberOf(task.key) === number
      && !['done', 'cancelled'].includes(task.status))) open.add(number)
  }))
  for (const [flag, numbers] of [['blocked-by', blockers], ['related', related]] as const) {
    for (const number of numbers) {
      if (!open.has(number)) die(`--${flag} points at #${number}, which is not an open task in this project.`, 'bad-args')
    }
  }
  return {
    ...(blockers.length && { blocked_by: blockers.map(String) }),
    ...(related.length && { related: related.map(String) }),
  }
}

export async function taskCreate(request: string, opts: TaskCreateOptions, location: TaskLocation = {}): Promise<MoveResult> {
  const text = request.trim()
  if (!text) die('Say what the task is.', { kind: 'bad-args', exitCode: 2 })
  const line = text.split('\n')[0]!.trim()
  const title = line.length > 80 ? `${line.slice(0, 79)}…` : line
  if (opts.source !== undefined || opts.slug !== undefined) {
    const task = await createFollowUp(title, text, opts, location)
    return createdTask(task)
  }
  const target = await project(opts.project, location)
  if (!opts.studio?.trim()) return refuse('Choose --studio from akb studio list.', 'no_studio')
  const from = workspaceTask()
  const agent = runAgent() ?? (insideRun() || executionOf() ? 'agent' : null)
  const body: Record<string, unknown> = {
    title,
    request: text,
    project: target,
    studio: cloudStudio(opts.studio),
    source: 'api',
    ...(from || agent ? { source_context: { ...(from ? { task: from } : {}), ...(agent ? { agent } : {}) } } : {}),
    run: true,
  }
  Object.assign(body, taskCreatePreviews(opts))
  const metadata = await taskCreateMetadata(opts, target)
  if (Object.keys(metadata).length) body.metadata = metadata
  return createdTask(await cloud<Task>('POST', '/v1/tasks', body))
}

function taskCreatePreviews(opts: TaskCreateOptions) {
  const plan = reviewPlanFromOptions(opts.previews)
  return {
    ...(plan && { review_plan: plan.previews.length ? plan : [] }),
    ...(opts.previewDefinitionsFile !== undefined && {
      preview_definitions: previewDefinitionsSchema.parse(JSON.parse(fs.readFileSync(opts.previewDefinitionsFile, 'utf8'))),
    }),
  }
}

async function createFollowUp(title: string, request: string, opts: TaskCreateOptions, location: TaskLocation): Promise<Task> {
  if (opts.studio !== undefined || opts.project !== undefined) {
    return refuse('A follow-up (--source/--slug) inherits the source project and Studio. Omit --source and --slug to create a task with --studio or --project.', 'bad_args')
  }
  const execution = executionOf()
  const number = /^#([1-9]\d{0,8})$/.exec(opts.source?.[0] ?? '')?.[1]
  if (!execution || opts.source?.length !== 1 || !number || !opts.slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(opts.slug)) {
    return refuse('A Runner follow-up needs --source "#<card-number>" and a short English --slug.', 'bad_args')
  }
  const current = execution.card === Number(number) ? workspaceTask() : null
  const ref = current ?? await taskRef(number, location)
  const source = requireTask(await cloud<Task>('GET', `/v1/tasks/${enc(ref)}`))
  if (!source.project) return refuse('The source task has no project.', 'no_project')
  const metadata = await taskCreateMetadata(opts, source.project)
  const key = `akb-follow-up-${createHash('sha256').update(`${source.id}\n${opts.slug}`).digest('hex')}`
  return cloud<Task>('POST', '/v1/tasks', {
    title, request, source: 'api', source_context: { agent: 'proposer', task: source.id }, run: true,
    ...taskCreatePreviews(opts),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  }, undefined, key, true)
}

function createdTask(task: Task): MoveResult {
  say(`Created ${task.key}: ${task.title}  ${taskUrl(task.key)}`)
  say(`Status: ${task.status}${task.failure ? ` — ${task.failure}` : ''}`)
  return taskReceipt(task)
}

function requireTask(task: Task): Task {
  return requireResponse(task, 'a task receipt', value => hasText(value.id) && hasText(value.key) && hasText(value.status))
}

async function act(id: string, route: string, body: unknown, done: (key: string, value: Record<string, unknown>) => string,
  location: TaskLocation): Promise<MoveResult> {
  const ref = await taskRef(id, location)
  const value = await cloud<Record<string, unknown> & Pick<Task, 'review' | 'review_revision'>>('POST', `/v1/tasks/${enc(ref)}/${route}`, body)
  say(done(ref, value))
  return route === 'cancel' ? taskReceipt(value) : value
}

export interface ReviewOptions { previewDefinitionsFile?: string; revision?: string; previews?: string; addPreviews?: string }

function reviewRevision(value?: string): number {
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) die('--revision must match the review you read.')
  return Number(value)
}

export async function taskReview(id: string, opts: ReviewOptions = {}, location: TaskLocation = {}): Promise<MoveResult> {
  const plan = reviewPlanFromOptions(opts.previews)
  const addingPreviews = opts.addPreviews !== undefined
  if (plan && addingPreviews) die('Use --previews or --add-previews.')
  const ref = await taskRef(id, location)
  const route = `/v1/tasks/${enc(ref)}`
  let task = await cloud<Task>('GET', route)
  if (plan || addingPreviews || opts.previewDefinitionsFile !== undefined) {
    const previous = task.review
    if (!previous) return refuse('This task has no review.', 'review_refused')
    const review_revision = !agentTaskContext() && opts.revision !== undefined ? reviewRevision(opts.revision) : previous.revision
    if ((plan || addingPreviews) && previous.revision !== review_revision) {
      return refuse('Review changed. Read it again.', 'review_outdated')
    }
    const fields: Record<string, unknown> = { operation: 'plan' }
    if (plan) fields.review_plan = plan
    if (addingPreviews) {
      const previewsToAdd = opts.addPreviews!.split(',').map(s => s.trim()).filter(Boolean)
      if (!previewsToAdd.length) die('--add-previews requires at least one Preview ID.')
      fields.review_plan = addPreviewsToPlan(previous.plan, previewsToAdd)
    }
    if (opts.previewDefinitionsFile !== undefined) {
      const incoming = previewDefinitionsSchema.parse(JSON.parse(fs.readFileSync(opts.previewDefinitionsFile, 'utf8')))
      fields.preview_definitions = addingPreviews ? mergePreviewDefinitions(previous.preview_definitions ?? [], incoming) : incoming
    }
    try {
      task = await cloud<Task>('POST', `${route}/review`, { ...fields, review_revision }, undefined, undefined, Boolean(task.id && task.id === workspaceTask()))
    } catch (error) {
      if (error instanceof BoardError && error.details.code === 'review_outdated') {
        return refuse('Review changed. Read the task and retry.', 'review_outdated')
      }
      throw error
    }
  }
  const { review } = taskReceipt(task)
  if (review == null) {
    say('No review.\nPreviews: not selected')
  } else {
    showTaskReview(review)
  }
  return { review }
}

function showTaskReview(review: TaskReview | ReturnType<typeof agentReview>): void {
  if ('revision' in review) say(`Revision: ${review.revision}`)
  const selected = reviewPreviewIds(review.plan)
  say(`Previews: ${selected.join(', ') || (review.plan == null ? 'not selected' : 'none selected (explicit)')}`)
  if (isFlatReviewPlan(review.plan) && review.plan.rule) say(`Review rule: ${review.plan.rule}`)
  const nodes = new Map(Array.isArray(review.plan) ? review.plan.map(node => [node.id, node]) : [])
  for (const stage of review.stages) {
    const node = nodes.get(stage.id)
    const previews = stage.previews ?? (stage.preview ? [stage.preview] : node?.previews ?? [])
    say(`- ${stage.id} · ${stage.status}${previews.length ? ` · Previews: ${previews.join(', ')}` : ''}${node?.after.length ? ` · after ${node.after.join(', ')}` : ''}${'revision' in stage ? ` · revision ${stage.revision}` : ''}`)
    if (stage.snapshot) {
      const { kind, body, evidence } = stage.snapshot
      say(`  Snapshot${typeof kind === 'string' ? `: ${kind}` : ' saved'}`)
      if (isRecord(evidence) && isRecord(evidence.assets)) {
        for (const [file, pin] of Object.entries(evidence.assets)) {
          const details = isRecord(pin) ? [pin.artifact, typeof pin.version === 'number' && `version ${pin.version}`, pin.error] : []
          say(`  - ${[file, ...details].filter(hasText).join(' · ')}`)
        }
      }
      if (typeof body === 'string' && body) say(body)
    }
  }
  const approvals = review.approvals ?? []
  if (approvals.length) say('Pending approvals:')
  for (const approval of approvals) {
    const revision = 'revision' in approval ? ` · revision ${approval.revision}` : ''
    say('question' in approval
      ? `- ${approval.stage} · ${approval.preview}${revision} · ${approval.question}`
      : `- ${approval.stage}${revision}${approval.starts.length ? ` · starts ${approval.starts.join(', ')}` : ''}`)
  }
}

export async function taskUpdateQuestions(id: string, typed: Typed[], location: TaskLocation = {}): Promise<MoveResult> {
  const ops = readQuestionOps(typed)
  const current = executionOf() || readOrcaTurnContext() ? workspaceTask() : null
  const board = current ? runnerTaskBoard(location, false) : null
  const localNumber = board && current ? localTaskRecord(board, current)?.number : undefined
  const ref = current && /^\d+$/.test(id.trim()) && Number(id) === localNumber ? current : await taskRef(id, location)
  const selected = current && !ref.startsWith('task_')
    ? requireTask(await cloud<Task>('GET', `/v1/tasks/${enc(ref)}`))
    : null
  const target = selected?.id ?? ref
  if (current && target === current) {
    const unavailable = () => refuse('Cannot find the current task’s local card on its Runner board.', 'local_card_unavailable')
    if (!board) return unavailable()
    const check = await confirmRunnerBinding(board)
    return withSyncLock(board, async () => {
      check?.()
      const project = runnerProject(board)
      const mapped = localTaskRecord(board, current)
      if (!mapped || !project || (selected && (selected.project !== project || numberOf(selected.key) !== mapped.number))) {
        return unavailable()
      }
      const root = runnerBoardRoot(board)!
      useBoard({ board, root, named: true }, false, true)
      return withBoardLock(() => {
        const run = insideRun()
        const runCard = run ? peekRun(run)?.cardId : null
        if ((runCard != null && runCard !== mapped.number) || !fs.existsSync(path.join(board, 'todo')) || !locate(mapped.number)) {
          return unavailable()
        }
        return updateCardQuestions(mapped.number, ops)
      })
    })
  }

  const card = requireResponse(await cloud<{ version: number; body: string }>('GET', `/v1/tasks/${enc(target)}/card`),
    'the card body and version', value => hasText(value.body) && Number.isSafeInteger(value.version) && value.version >= 0)
  const meta = parseFrontmatter(card.body).meta
  if (!meta) return refuse('The card has no frontmatter.', 'bad_request')
  let changes: string[]
  let open: number
  try {
    const done = applyQuestionOps(meta.questions, ops, randomUUID)
    changes = done.changes
    open = done.questions.length
  } catch (e) {
    if (e instanceof QuestionOpError) die(`${ref}: ${e.message}`)
    throw e
  }
  const body = ops.map((op) => {
    const q = op.question && { text: op.question.text, options: op.question.options, recommend: op.question.recommend, mode: op.question.mode, agent: op.question.agent }
    if (op.kind === 'append') return { append: q }
    if (op.kind === 'update') return { update: op.n, question: q }
    if (op.kind === 'drop') return { drop: questionPositions(op.ns, Infinity, 'drop') }
    return { clear: true }
  })
  const task = await cloud<Task>('PATCH', `/v1/tasks/${enc(target)}/questions`, { base_version: card.version, ops: body })
  say(`updated ${task.key} questions: ${changes.join(', ')} (${open} open)`)
  return { ...taskReceipt(task), changes, open }
}

export const taskChat = (id: string, message: string, location: TaskLocation = {}) =>
  act(id, 'chat?preserveWhitespace=true', { body: message }, (key, chat) => {
    requireResponse(chat, 'a chat message receipt', value => Array.isArray(value.messages)
      && value.messages.some(msg => isRecord(msg) && hasText(msg.id) && msg.role === 'user'
        && (msg.body === message || msg.body === message.trim())))
    if (hasText(chat.failure) || ['failed', 'conflict', 'runner_offline', 'stopped'].includes(String(chat.status))) {
      return refuse(hasText(chat.failure) ? chat.failure : `Chat reply: ${chat.status}.`, 'reply_failed')
    }
    return ['queued', 'replying'].includes(String(chat.status)) ? `Sent to ${key}. Reply pending.` : `Sent to ${key}.`
  }, location)

function runnerTaskBoard(location: TaskLocation, requireLink = true): string | null {
  const runnerBoard = process.env.AI4KANBAN_BOARD?.trim()
  if (!runnerBoard) return null
  const cwd = location.cwd ?? process.cwd()
  try {
    const board = path.resolve(cwd, location.board ?? runnerBoard)
    const real = fs.realpathSync(board)
    if (real !== fs.realpathSync(path.resolve(cwd, runnerBoard))) return null
    return requireLink ? (runnerProject(real) && real) : (runnerBoardRoot(real) && real)
  } catch { return null }
}

function localTaskTarget(location: TaskLocation) {
  const task = workspaceTask()
  if (!task || !executionOf()) return null
  const board = runnerTaskBoard(location)
  return board ? localTaskRecord(board, task) : null
}

export function linkedBoard(location: TaskLocation, strict = false): string | null {
  const cwd = location.cwd ?? process.cwd()
  const named = location.board ?? process.env.AI4KANBAN_BOARD
  const projectOf = (board: string) => {
    if (!strict) return runnerProject(board)
    if (path.basename(board) !== 'kanban' || path.basename(path.dirname(board)) !== '.akb') return null
    const link = linkedProject(path.resolve(board, '../..'))
    if (!link.ok) return refuse(`${link.error} Restore the Runner's project link before archiving.`, 'invalid_link')
    return link.value
  }
  if (named) {
    const board = realPathOf(path.resolve(cwd, named))
    return projectOf(board) ? board : null
  }
  for (let dir = path.resolve(cwd, location.dir ?? '.'); ; dir = path.dirname(dir)) {
    const board = path.join(dir, '.akb', 'kanban')
    if (projectOf(board)) return board
    if (path.dirname(dir) === dir) return null
  }
}

function operationStatus(result: TaskOperationResult): TaskOperationResult {
  if (result.status === 'confirmed') return { status: result.status }
  return { status: result.status, code: result.code, message: result.message }
}

function archiveReceipt(board: string, task: string): TaskOperationResult | null {
  try {
    const base = JSON.parse(fs.readFileSync(path.join(board, '..', 'base.json'), 'utf8'))
    const receipt = base.archiveReceipts?.[task]
    const root = `projects/${runnerProject(board)}/`
    const synced = receipt && base.files?.[root + receipt.path]
    if (synced && synced.seq === receipt.seq) {
      const local = (name: string) => {
        try { return fs.readFileSync(path.join(board, name), 'utf8') } catch { return null }
      }
      if (synced.content === local(receipt.path)) return operationStatus(receipt)
    }
    return base.pendingArchives?.[task] ? { status: 'pending' } : null
  } catch { return null }
}

function archived(receipt: MoveResult): MoveResult {
  say('Archive: archived')
  return { ...receipt, archive_status: 'archived' }
}

export async function taskArchive(asked: string, location: TaskLocation = {}): Promise<MoveResult> {
  const ref = asked.trim()
  const execution = executionOf()
  const currentTask = workspaceTask()
  const runnerTask = execution ? currentTask : null
  const orcaTurn = readOrcaTurnContext()
  const orcaTask = orcaTurn && currentTask && orcaTurn.taskId === currentTask ? currentTask : null
  const phase = deliveryPhase()
  const checkArchivePhase = (task: string) => {
    if (task === runnerTask && phase !== 'land') refuse('Archive this task during Land.', 'conflict')
    if (task === currentTask && phase === 'implement') refuse('Archive this task during Land.', 'conflict')
  }
  checkArchivePhase(ref)
  const board = linkedBoard(location, true)
  const current = localTaskTarget(location)
    ?? (currentTask && board && (phase === 'implement' || orcaTask === currentTask) ? localTaskRecord(board, currentTask) : null)
  const currentRef = current && (ref === current.task || /^\d+$/.test(ref) && Number(ref) === current.number)
  if (currentRef) checkArchivePhase(current.task)
  const session = insideRun()
  const archiveContext = (number: number, land: boolean) => {
    const run = session ? peekRun(session) : undefined
    const envDeliveryId = deliveryIdEnv()
    const binding = run?.deliveryId ?? envDeliveryId
    const boundDelivery = land ? binding ?? taskBuild(number)?.deliveryId : undefined
    const requireLocalCard = land || (run?.cardId === number && run.status === 'running' &&
      run.action === 'implement' && !!run.deliveryId)
    const allowUnmanagedOrcaLand = land
      && !execution
      && !binding
      && !!orcaTurn
      && orcaTurn.allowUnmanagedLandArchive === true
      && orcaTurn.deliveryPhase === 'land'
      && !orcaTurn.deliveryId
      && orcaTurn.taskId === currentTask
      && !!board
      && realPathOf(orcaTurn.board) === realPathOf(board)
    if (!boundDelivery) {
      if (land && !allowUnmanagedOrcaLand) return refuse('Land requires a saved build for this task.', 'conflict')
      return { run, boundDelivery, requireLocalCard }
    }
    if (!taskBuild(number, boundDelivery) || run?.deliveryId && envDeliveryId &&
        run.deliveryId !== envDeliveryId) return refuse('The saved build does not match this archive.', 'conflict')
    const saved = findDelivery(boundDelivery)
    const active = activeDelivery(number)
    if (!saved || saved.deliveryId !== boundDelivery || saved.cardId !== number ||
        saved.status !== 'active' && saved.status !== 'finished' ||
        run && (run.cardId !== number || run.status !== 'running') ||
        active && active.deliveryId !== boundDelivery) {
      return refuse('The archive does not match this delivery.', 'conflict')
    }
    if (execution && (execution.card !== undefined && execution.card !== number ||
        saved.cloudExecution && execution.machine !== saved.cloudExecution.machine) ||
        run && land && run.deliveryPhase !== 'land') {
      return refuse('The saved build does not match this archive.', 'conflict')
    }
    if (saved.status === 'active' && !completedImplementationSession(saved)) return refuse(IMPLEMENT_BEFORE_LAND, 'conflict')
    return { run, boundDelivery, requireLocalCard, saved }
  }
  if (!workspaceTask() && /^\d+$/.test(ref) && !board) {
    if (linked(location)) return refuse('Select the linked kanban folder with --board before archiving a local card.', 'invalid_link')
    const found = resolveBoard('archive', { board: location.board, dir: location.dir ?? null, cwd: location.cwd ?? process.cwd(), installHint: BOARD_LINK_HINT })
    useBoard(found, !!location.dir)
    const number = Number(ref)
    return withCreationLock(() => withBoardLock(() => {
      if (phase === 'implement') return refuse('Archive is unavailable during implementation.', 'conflict')
      const { saved: delivery, boundDelivery, requireLocalCard } = archiveContext(number, phase === 'land')
      if (delivery?.targetBranch && (!hasInPlaceArchiveCommit(number) || !landingOf(delivery))) {
        return refuse('The saved implementation commit could not be verified on the target branch.', 'conflict')
      }
      const existing = locateArchived(number)
      if (existing && !locate(number)) {
        const file = existing.kind === 'group' ? path.join(existing.target, 'root.md') : existing.target
        const { meta } = parseFrontmatter(fs.readFileSync(file, 'utf8'))
        if (!meta?.archived || meta.rejected) return refuse('This task is not eligible for archive.', 'conflict')
        const active = activeDelivery(number)
        if (active && requireLocalCard && existing.kind === 'file' && meta.questions.length) {
          return refuse('Resolve the open questions before archiving.', 'conflict')
        }
        const receipt = active ? recoveredArchiveHandoff(number) : { archived_to: path.relative(found.root, existing.target) }
        recordDeliveryArchive(number, session, boundDelivery)
        return archived(receipt)
      }
      const result = cmdRemove(number, 'completed', { archivingTask: true })
      recordDeliveryArchive(number, session, boundDelivery)
      return archived(result)
    }))
  }
  const target = currentRef ? current.task : await taskRef(ref, location)
  const landTask = runnerTask ?? (orcaTurn?.deliveryPhase === 'land' ? orcaTask : null)
  if (landTask && phase === 'land' && (!current || target !== landTask)) {
    return refuse('Land can archive only the task bound to this execution.', 'conflict')
  }
  const archive = async (id: string, input?: ArchiveInput) => {
    checkArchivePhase(id)
    const result = requireResponse(requireTask(await cloud<Task>('POST', `/v1/tasks/${enc(id)}/archive`, input, undefined, undefined, id === workspaceTask())),
      'confirmation that the task was archived', task => task.status === 'done')
    say(`Archived ${result.key}.`)
    return result
  }
  const project = board && runnerProject(board)
  if (!board || !project) {
    const task = runnerTask && phase !== 'land' && !target.startsWith('task_') ? await readTask(target, location) : undefined
    return archived({ task: (await archive(task?.id ?? target)).id })
  }
  const task = requireTask(await cloud<Task>('GET', `/v1/tasks/${enc(target)}`))
  checkArchivePhase(task.id)
  const number = numberOf(task.key)
  if (project !== task.project || !Number.isSafeInteger(number)) return archived({ task: (await archive(task.id)).id })

  const { prepare, delivery, landing, file, land, run, boundDelivery } = await withSyncLock(board, async () => {
    setBoardDir(board, path.resolve(board, '../..'))
    const own = task.id === workspaceTask()
    const land = own && phase === 'land'
    const { run, boundDelivery, requireLocalCard, saved } = archiveContext(number, land)
    const delivery = saved ?? activeDelivery(number)
    const landing = delivery && landingOf(delivery)
    if (land && (!hasInPlaceArchiveCommit(number) || delivery?.targetBranch && !landing)) {
      return refuse('The saved implementation commit could not be verified. Apply it to the target branch and retry from Land.', 'conflict')
    }
    const found = (fs.existsSync(path.join(board, 'todo')) && locate(number)) || locateArchived(number)
    if (!found && requireLocalCard && task.status !== 'done') {
      return refuse('The task card is missing from the delivery workspace. Refresh the board and retry.', 'not_found')
    }
    const file = found && (found.kind === 'group' ? path.join(found.target, 'root.md') : found.target)
    const prepare = file && task.status !== 'done'
      ? prepareLocalArchiveInput(board, project, task.id, number, file)
      : undefined
    return { prepare, delivery, landing, file, land, run, boundDelivery }
  }, { migrateState: false })
  const input = prepare || boundDelivery ? {
    ...await prepare?.(),
    ...(delivery ? { delivery_id: delivery.deliveryId } : {}),
    ...(landing ? { landing } : {}),
  } : undefined
  const result = await archive(task.id, input)
  const codingLand = land && boundDelivery && isCodingStudio(delivery?.studio?.id ?? run?.studioPin?.studio ?? run?.studio ?? task.studio?.id)
  const matchingArchive = result.id === task.id && result.project === project &&
    (!landing || result.landing?.commit === landing.commit && result.landing.branch === landing.branch)
  const archivedByBuild = execution && (result.last_job === execution.job || readRuns().some(prior =>
    prior.cardId === number && prior.deliveryId === boundDelivery && prior.deliveryPhase === 'land' &&
    prior.cloudExecution?.job === result.last_job && prior.cloudExecution?.machine === execution.machine))
  const confirmed = !boundDelivery || matchingArchive && (!!prepare || !!archivedByBuild)
  if (confirmed && (file || land) && activeDelivery(number)?.deliveryId === delivery?.deliveryId) {
    recordDeliveryArchive(number, session, delivery?.deliveryId)
  }
  if (!confirmed && delivery?.status === 'active') {
    return refuse('The confirmed archive could not be matched to this build.', 'conflict')
  }
  // During an agent turn the Land watcher holds the lock and cleans up after the turn stops.
  if (codingLand && matchingArchive && !session && findDelivery(boundDelivery)?.status === 'finished') {
    const release = await lockDeliveryProject(REPO_ROOT, () => false)
    try {
      const warning = cleanupCodingWorkspace(boundDelivery, number)
      if (warning) warn(warning)
    } finally { release?.() }
  }
  return archived({ task: result.id })
}

export async function taskRemove(asked: string, reason: string, location: TaskLocation = {}, discard = false): Promise<MoveResult> {
  const ref = asked.trim()
  const text = reason.trim()
  if (text.length > 2000) return refuse('The removal reason must be at most 2000 characters.', 'payload_too_large')
  const local = localTaskTarget(location)
  const numeric = /^\d+$/.test(ref)
  const run = insideRun()
  const keyMatch = local && /^[a-z][a-z0-9]{0,9}-[1-9]\d{0,8}$/i.test(ref) && ref.endsWith(`-${local.number}`)
    ? await cloud<Task>('GET', `/v1/tasks/${enc(ref)}`) : null
  if (local && (ref === local.task || numeric && Number(ref) === local.number || keyMatch?.id === local.task)) {
    const queuePending = (held: ReturnType<typeof readRemoval>) => {
      if (held?.status !== 'pending') writeRemoval(local.board, local.task, { status: 'pending', reason: text, discard: true })
      const pending = held?.status === 'pending' && held.code ? operationStatus(held) : null
      say(`Removal: pending_sync · queued for Runner synchronization${pending && pending.status !== 'confirmed' ? ` [${pending.code}] ${pending.message}` : ''}`)
      return { task: local.task, board: local.board, remove_status: 'pending_sync', ...(pending ? { sync: pending } : {}) }
    }
    const checkStatus = (held: NonNullable<ReturnType<typeof readRemoval>>, current: Task): MoveResult | null => {
      if (held.status === 'confirmed' && current.status === 'cancelled') {
        say('Removal: removed · confirmed by Cloud')
        return { task: local.task, remove_status: 'removed' }
      }
      if (held.status === 'rejected' && (current.status === 'done' || current.status === 'cancelled')) {
        return refuse(held.message ?? 'Cloud rejected the removal.', held.code ?? 'conflict')
      }
      return null
    }
    const sameRemoval = (a: ReturnType<typeof readRemoval>, b: ReturnType<typeof readRemoval>) =>
      JSON.stringify(a) === JSON.stringify(b)

    type RemovalStep = { kind: 'done'; result: MoveResult } | { kind: 'check'; held: NonNullable<ReturnType<typeof readRemoval>> }

    let inspected: RemovalStep = await withSyncLock<RemovalStep>(local.board, async () => {
      const held = readRemoval(local.board, local.task)
      if (!held || held.status === 'pending') return { kind: 'done', result: queuePending(held) }
      if (keyMatch) {
        const matched = checkStatus(held, requireTask(keyMatch))
        return { kind: 'done', result: matched ?? queuePending(held) }
      }
      return { kind: 'check', held }
    })
    if (inspected.kind === 'done') return inspected.result

    for (let attempt = 0; attempt < 3; attempt++) {
      const current = requireTask(await cloud<Task>('GET', `/v1/tasks/${enc(local.task)}`))
      const expected = inspected.held
      const next: RemovalStep = await withSyncLock<RemovalStep>(local.board, async () => {
        const latest = readRemoval(local.board, local.task)
        if (!latest || latest.status === 'pending') return { kind: 'done', result: queuePending(latest) }
        if (sameRemoval(latest, expected)) {
          const matched = checkStatus(latest, current)
          return { kind: 'done', result: matched ?? queuePending(latest) }
        }
        return { kind: 'check', held: latest }
      })
      if (next.kind === 'done') return next.result
      inspected = next
    }
    return refuse('The local removal state changed while checking Cloud. Try again.', 'conflict')
  }

  if (!workspaceTask() && run && numeric) {
    const found = resolveBoard('reject', { board: location.board, dir: location.dir ?? null,
      cwd: location.cwd ?? process.cwd(), installHint: BOARD_LINK_HINT })
    useBoard(found, location.dir != null, true)
    const number = Number(ref)
    if (peekRun(run)?.cardId === number) {
      useBoard(found, location.dir != null)
      return { board: found.board, ...withCreationLock(() => withBoardLock(() => cmdRemove(number, 'rejected', { reason: text, discard }))) }
    }
  }

  const skipLearning = discard || Boolean(workspaceTask() || run)
  const body = { ...(text ? { reason: text } : {}), ...(skipLearning ? { discard: true } : {}) }
  return act(keyMatch?.id ?? ref, 'cancel', Object.keys(body).length ? body : undefined,
    (key, value) => {
      requireResponse(value, 'confirmation that the task was removed', task => hasText(task.id) && task.status === 'cancelled')
      const removed = keyMatch ? ref : key
      const receipt = `Removed ${removed} in Cloud.`
      return value.studio_deleted === true ? receipt : `${receipt} Restore it with akb task restore ${removed}.`
    }, location)
}
export async function taskRestore(id: string, location: TaskLocation = {}): Promise<MoveResult> {
  const task = await cloud<Task>('POST', `/v1/tasks/${enc(await taskRef(id, location))}/restore`)
  requireResponse(requireTask(task), 'confirmation that the task was restored', value => ['stopped', 'waiting_review', 'failed'].includes(value.status))
  say(`Restored ${task.key}. Status: ${task.status}.`)
  return taskReceipt(task)
}
export async function taskResume(id: string, location: TaskLocation = {}, runtime?: string): Promise<MoveResult> {
  const local = localTaskBoard(id, location)
  if (local) {
    useBoard(local, !!location.dir)
    if (runtime) return refuse('Use the saved runtime to resume a local build.', 'conflict')
    return cmdResumeBuild(Number(id.replace('#', '')))
  }
  const ref = await taskRef(id, location)
  const body = runtime === undefined ? undefined : { runtime: await resolveCloudRuntime(ref, runtime) }
  const task = requireTask(await cloud<Task>('POST', `/v1/tasks/${enc(ref)}/resume`, body))
  if (!['queued', 'running'].includes(task.status)) {
    const messages: Record<string, string> = {
      land_runtime_unavailable: 'The original Implement runtime on the computer holding the saved work is unavailable. Restore it to resume Land.',
      operation_runtime_unavailable: 'The selected runtime is unavailable. Choose an available runtime and resume.',
    }
    const reason = messages[task.failure ?? ''] ?? (task.failure || (task.status === 'waiting_review' ? 'The task is waiting for review.' :
      ['done', 'cancelled'].includes(task.status) ? 'This task has finished.' : `The task is ${task.status}.`))
    return refuse(reason, task.status === 'failed' ? 'execution_failed' : 'conflict')
  }
  say(task.status === 'queued' ? `Resume queued for ${task.key}.` : `Resumed ${task.key}.`)
  return taskReceipt(task)
}

interface CloudRuntime { id: string; name: string; default?: boolean }

async function resolveCloudRuntime(task: string, asked: string): Promise<string> {
  const value = asked.trim()
  if (!value) die('Specify a runtime id or name.', { kind: 'bad-args', exitCode: 2 })
  if (value.startsWith('rt_')) return value
  const list = await cloud<{ data: CloudRuntime[] }>('GET', `/v1/tasks/${enc(task)}/runtimes?for=resume`)
  requireResponse(list, 'a list of runtimes', v => Array.isArray(v.data))
  const matches = list.data.filter(r => r.name === value || (r.default && value === 'Global default'))
  if (!matches.length) return refuse(`No runtime named "${value}".`, 'not_found')
  if (matches.length > 1) return refuse(`Multiple runtimes are named "${value}". Use its rt_... id instead.`, 'conflict')
  return matches[0]!.id
}

export async function taskStop(id: string, location: TaskLocation = {}): Promise<MoveResult> {
  const task = requireTask(await cloud<Task>('POST', `/v1/tasks/${enc(await taskRef(id, location))}/stop`))
  requireResponse(task, 'a stop receipt', value => ['running', 'queued', 'waiting_review', 'stopped'].includes(value.status))
  const stop_status = task.status === 'stopped' ? 'stopped' : 'requested'
  say(stop_status === 'stopped' ? `Stopped ${task.key}.` : `Stop requested for ${task.key}.`)
  return { ...taskReceipt(task), stop_status }
}

export const taskComment = (id: string, text: string, location: TaskLocation = {}) =>
  act(id, 'comments', { body: text }, (key, value) => {
    requireResponse(value, 'a comment receipt', receipt => hasText(receipt.id) && receipt.body === text.trim())
    return `Commented on ${key}.`
  }, location)

export async function workspaceList(): Promise<MoveResult> {
  const data = await all<Workspace>('/v1/workspaces')
  for (const w of data) say(workspaceLine(w))
  return { data }
}

export async function projectList(opts: { workspace?: string }): Promise<MoveResult> {
  const data = await all<Project>(`/v1/projects${opts.workspace ? `?workspace=${enc(opts.workspace)}` : ''}`)
  for (const p of data) say(projectLine(p))
  return { data }
}

export async function runnerList(opts: { workspace?: string }, location: TaskLocation = {}): Promise<MoveResult> {
  const held = await cloud<{ runners: { name: string; connected: boolean }[] }>('GET', `/v1/workspaces/${enc(await workspace(opts.workspace, location))}/runners`)
  for (const r of held.runners) say(`${r.name}  ${r.connected ? 'online' : 'offline'}`)
  return held
}
