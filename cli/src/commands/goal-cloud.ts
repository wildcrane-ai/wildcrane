import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { cloud } from './task'
import { cloudError, hasText, invalidResponse, requireResponse, temporaryCloudFailure } from '../lib/cloud/response'
import type { MoveResult } from '../lib/types'
import { die, projectRootOf } from '../lib/paths'
import { selectBoard } from '../lib/board-cli'
import { say } from '../lib/io'
import { cmdGoalPreviews, cmdGoalStudios, findGoal, goalDraft, goalMarkdown, studioOf, type GoalMove, type GoalOptions, type GoalStudio } from './goal'
import { goalIndex, goalRoute, type Goal, type GoalDraft } from '../lib/shared/goal'
import { confirmRunnerBinding } from '../lib/cloud/runner-binding'
import { linkedBoard, type TaskLocation } from './task'
import { runnerProject, runnerWorkspace } from '../lib/cloud/tasks'
import { readSession } from '../lib/cloud/session'
import { readRunnerMachineId, runnerHome } from '../lib/machine/runner'
import { buildGoalContext, buildGoalStudioContext } from '../lib/agent/context'
import { promptCommand } from '../lib/agent/command'
import { isStudioVersion, loadWorkspaceStudio, readVersion } from '../lib/agent/cloud-studios'
import { readWorkspaceStudioRules } from '../lib/agent/studio-rules-cache'
import { studioConfigContext } from '../lib/agent/studio-config'
import { CONTEXT_HISTORY_FILE_ENV, DISCUSSION_ENV } from '../lib/agent/env'

/** The host session the goals belong to; Cursor's and Kimi Code's models pass their session id themselves,
 *  and dsh's model the discussion `wildcrane_draft_read` opened. */
function hostSession(): { id: string; host: 'claude-code' | 'codex' | 'cursor' | 'kimi' | 'discussion' } | null {
  const discussion = process.env[DISCUSSION_ENV]?.trim()
  if (discussion) return { id: discussion, host: 'discussion' }
  if (process.env.KANBAN_RUN || process.env.WILDCRANE_JOB || process.env.AI4KANBAN_EXECUTION || process.env.AI4KANBAN_BOARD) return null
  const { CLAUDE_CODE_SESSION_ID: claude, CODEX_THREAD_ID: codex, CURSOR_CONVERSATION_ID: cursor, KIMI_SESSION_ID: kimi } = process.env
  if (claude) return { id: claude, host: 'claude-code' }
  if (codex) return { id: codex, host: 'codex' }
  if (cursor) return { id: cursor, host: 'cursor' }
  return kimi ? { id: kimi, host: 'kimi' } : null
}

export const goalSession = () => Boolean(hostSession())

function requireGoalSession() {
  return hostSession() ?? die('Goals exist only inside a WildCrane goal discussion.')
}

const request = <T>(method: string, route: string, body?: unknown): Promise<T> => cloud<T>(method, route, body)

async function studios(workspace: string): Promise<GoalStudio[]> {
  const all: GoalStudio[] = []
  const cursors = new Set<string>()
  let after: string | null = null
  do {
    const page: { data: GoalStudio[]; next: string | null } = await request('GET', `/v1/studios?workspace=${encodeURIComponent(workspace)}&limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`)
    requireResponse(page, 'a valid Studio list', value => Array.isArray(value.data)
      && value.data.every(studio => hasText(studio?.id) && hasText(studio.name))
      && (value.next === null || hasText(value.next) && !cursors.has(value.next)))
    all.push(...page.data)
    after = page.next
    if (after) cursors.add(after)
  } while (after)
  return all
}

interface Discussion { id: string; workspace: string; project: string | null; studio?: string | null; version: number; goals: Goal[] }

const discussionRoute = (id: string) => `/v1/discussions/${encodeURIComponent(id)}`

export async function readDiscussion(id: string): Promise<Discussion> {
  const held = discussionReceipt(await request<Discussion>('GET', discussionRoute(id)))
  return requireResponse(held, 'the current discussion', d => d.id === id)
}

async function externalProject(machine: string, dir: string): Promise<string | undefined> {
  const held = await request<{ folders: { path: string; project: string }[] }>('GET', `/v1/runner/folders?machine=${encodeURIComponent(machine)}`)
  const cwd = fs.realpathSync(dir)
  const folder = held.folders.filter((f) => { try { const root = fs.realpathSync(f.path); return cwd === root || cwd.startsWith(root + path.sep) } catch { return false } }).sort((a, b) => b.path.length - a.path.length)[0]
  return folder?.project
}

async function externalScope(cwd: string): Promise<{ workspace: string; project: string | null }> {
  const machine = readRunnerMachineId()
  const project = machine && await externalProject(machine, cwd)
  if (project) {
    const held = await request<{ workspace: string }>('GET', `/v1/projects/${encodeURIComponent(project)}`)
    return { workspace: requireResponse(held, 'a valid project workspace', value => hasText(value.workspace)).workspace, project }
  }
  const cursors = new Set<string>()
  let after: string | null = null
  do {
    const page: { data: { id: string; personal: boolean }[]; next: string | null } = await request(
      'GET', `/v1/workspaces?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`)
    requireResponse(page, 'a valid workspace list', value => Array.isArray(value.data)
      && (value.next === null || hasText(value.next) && !cursors.has(value.next)))
    const personal = page.data.find(workspace => workspace?.personal && hasText(workspace.id))
    if (personal) return { workspace: personal.id, project: null }
    after = page.next
    if (after) cursors.add(after)
  } while (after)
  return die('No personal workspace is available for this discussion.')
}

async function discussion(): Promise<Discussion> {
  const session = requireGoalSession()
  const home = runnerHome()
  process.env.AI4KANBAN_HOME ??= home
  if (session.host === 'discussion') return readDiscussion(session.id)
  const machineFile = path.join(home, 'machine.json')
  let machine: string
  try { machine = JSON.parse(fs.readFileSync(machineFile, 'utf8')).id } catch {
    machine = crypto.randomUUID()
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(machineFile, JSON.stringify({ id: machine }))
  }
  const project = await externalProject(machine, process.cwd())
  return discussionReceipt(await request('POST', '/v1/discussions/external', { requestId: session.id, host: session.host, ...(project ? { project } : {}) }))
}

const discussionReceipt = (value: Discussion) => requireResponse(value, 'a valid discussion draft', d =>
  hasText(d.id) && hasText(d.workspace) && Number.isSafeInteger(d.version) && Array.isArray(d.goals))

async function lookupDiscussion(session: NonNullable<ReturnType<typeof hostSession>>): Promise<Discussion | null> {
  if (session.host === 'discussion') return readDiscussion(session.id)
  const reply = await request<{ request: Discussion | null }>('GET', `/v1/chats?externalRequestId=${encodeURIComponent(session.id)}`)
  return reply.request === null ? null : discussionReceipt(reply.request)
}

async function loadGoalStudioContext(
  selected: GoalStudio,
  workspace: string,
  project: string | null,
  matchingBoard: string | undefined,
  account: string | undefined,
  strict: boolean,
) {
  const checked = await readWorkspaceStudioRules(workspace)
  if (!checked.ok) {
    if (!strict) return undefined
    throw cloudError({ code: checked.code ?? 'unreachable', message: checked.error, status: checked.status,
      retryable: checked.retryable ?? temporaryCloudFailure(checked) })
  }
  const rule = checked.value.studios.find(row => row.id === selected.id)
  if (!rule) {
    if (!strict) return undefined
    return die(`Studio \`${selected.id}\` is no longer installed in this workspace.`)
  }
  const version = isStudioVersion(selected.version) ? selected.version : undefined
  let published = version === undefined ? null : readVersion(selected.id, version)
  if (!published) {
    const fetched = await loadWorkspaceStudio(selected.id, workspace, version)
    if (!fetched.ok) {
      if (!strict) return undefined
      throw cloudError({ code: fetched.code ?? 'unreachable', message: fetched.error, status: fetched.status,
        retryable: fetched.retryable ?? temporaryCloudFailure(fetched) })
    }
    published = fetched.value
  }
  if (readSession()?.subject !== account) die('Account changed while reading Studio planning context.')
  const config = studioConfigContext(selected.id, project, 'discuss-goal', file => {
    if (!matchingBoard) return undefined
    try { return fs.readFileSync(path.join(matchingBoard, file), 'utf8') } catch { return undefined }
  }, rule.rule)
  return buildGoalStudioContext(published, workspace, config, selected.previews)
}

export async function goalContext(location: TaskLocation, studio?: string) {
  process.env.AI4KANBAN_HOME ??= runnerHome()
  const account = readSession()?.subject
  const session = hostSession()
  const history = process.env[CONTEXT_HISTORY_FILE_ENV]
  const localHistory = studio === undefined && history ? path.resolve(history) : undefined
  if (localHistory) {
    try {
      fs.accessSync(localHistory, fs.constants.R_OK)
      if (!fs.statSync(localHistory).isFile()) throw new Error()
    } catch { die(`Cannot read discussion history: ${localHistory}`) }
  }
  const held = session && (account || session.host === 'discussion') ? await lookupDiscussion(session) : null
  const board = linkedBoard(location)
  const project = board && runnerProject(board)
  const localWorkspace = board && project ? runnerWorkspace(board, project) : undefined
  const scope = held ?? (session && account ? await externalScope(location.cwd ?? process.cwd()) : undefined)
  const workspace = scope ? scope.workspace : localWorkspace
  const matchingBoard = board && project && (!scope || localWorkspace === workspace && project === scope.project) ? board : undefined
  const catalog = session && workspace && scope ? await studios(workspace) : undefined
  if (session && readSession()?.subject !== account) die('Account changed while reading the discussion.')
  if (studio === undefined) {
    if (matchingBoard) selectBoard({ board: matchingBoard, root: projectRootOf(matchingBoard), named: !!location.board }, !!location.dir)
    const picked = held?.studio && catalog ? catalog.find(row => row.id === held.studio) : undefined
    const preloaded = picked && workspace && scope
      ? await loadGoalStudioContext(picked, workspace, scope.project ?? null, matchingBoard, account, false)
      : undefined
    return buildGoalContext(
      held?.goals,
      localHistory,
      workspace,
      matchingBoard,
      catalog,
      promptCommand(matchingBoard ?? null, location.cwd),
      picked ? { studio: picked, context: preloaded } : undefined,
    )
  }
  if (!scope || !workspace || !catalog) return die('Studio planning context is available only in a WildCrane goal discussion.')

  const id = studioOf({ studios: catalog }, studio)
  const selected = catalog.find(row => row.id === id)!
  return (await loadGoalStudioContext(selected, workspace, scope.project ?? null, matchingBoard, account, true))!
}

export async function cloudGoal(move: GoalMove, opts: GoalOptions, cwd: string): Promise<MoveResult> {
  process.env.AI4KANBAN_HOME ??= runnerHome()
  const account = readSession()?.subject
  const d = await discussion()
  const board = process.env.AI4KANBAN_BOARD?.trim()
  const check = board ? await confirmRunnerBinding(path.resolve(cwd, board)) : undefined
  const active = d.goals.filter(g => !g.dropped)
  const goal = move === 'new' ? undefined : findGoal(active, opts.id)
  if (goal?.task) die(`${goal.id} is already a task.`)
  const recheck = () => {
    check?.()
    if (readSession()?.subject !== account) die('Account changed while reading the discussion.')
  }
  let result: MoveResult
  if (move === 'start') {
    recheck()
    const task = requireResponse(await request<{ id: string }>('POST', `${goalRoute(d.id, goal!.id)}/start`,
      { expectedVersion: d.version }), 'a started task', value => hasText(value.id))
    result = { id: goal!.id, start: true, task: task.id }
  } else {
    if (move === 'new' && active.length >= 10) die('A discussion holds at most 10 goals. Drop an open goal first.')
    const goals: GoalDraft[] = active.filter(g => !g.task && g.id !== goal?.id)
      .map(({ task, dropped, ...fields }) => fields)
    if (move !== 'drop') goals.push(goalDraft(opts, { workspace: d.workspace, studios: await studios(d.workspace) }, goal))
    recheck()
    const latest = discussionReceipt(await request('PUT', `${discussionRoute(d.id)}/draft`, { expectedVersion: d.version, goals }))
    if (latest.id !== d.id) throw cloudError(invalidResponse('the saved discussion'))
    if (move === 'drop') {
      if (latest.goals.some(g => g.id === goal!.id && !g.dropped)) throw cloudError(invalidResponse('the goal withdrawal'))
      result = { id: goal!.id, dropped: true }
    } else {
      const existing = new Set(d.goals.map(g => g.id))
      const saved = latest.goals.filter(g => !g.dropped && (goal ? g.id === goal.id : !existing.has(g.id)))
      if (saved.length !== 1 || !hasText(saved[0]?.id)) throw cloudError(invalidResponse('the saved goal'))
      const { id, title, studio, review_plan, preview_definitions } = saved[0]
      result = { id, title, studio, review_plan, preview_definitions }
    }
  }
  say(`${result.dropped ? 'Dropped' : result.start ? 'Started' : 'Saved'} goal ${result.id}${result.title ? `: ${result.title}` : ''}.`)
  const url = `${process.env.WILDCRANE_WEB_URL || 'https://app.wildcrane.ai'}/discussions/${d.id}`
  say(url)
  return { ...result, discussion: d.id, url }
}

export async function listGoals(): Promise<MoveResult> {
  const d = await lookupDiscussion(requireGoalSession())
  const goals = d?.goals.filter(g => !g.dropped) ?? []
  say(goalIndex(goals))
  return { goals: goals.map(({ id, title, studio, task }) => ({ id, title, studio, task })), discussion: d?.id }
}

export async function showGoal(id: string): Promise<MoveResult> {
  const d = await lookupDiscussion(requireGoalSession())
  const goal = findGoal(d?.goals ?? [], id)
  say(goalMarkdown(goal))
  return { goal, discussion: d?.id }
}

export async function cloudGoalStudios(): Promise<MoveResult> {
  const { workspace } = await discussion()
  return cmdGoalStudios({ workspace, studios: await studios(workspace) })
}

export async function queryPreviews(studio: string, workspace?: string) {
  if (!workspace) {
    if (!goalSession()) die('--workspace is required outside a goal discussion.')
    workspace = (await discussion()).workspace
  }
  return cmdGoalPreviews(studio, { workspace, studios: await studios(workspace) })
}
