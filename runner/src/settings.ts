import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { accessToken, clearSession, readSession } from '../../cli/src/lib/cloud/session'
import { readRunnerMachineId } from '../../cli/src/lib/machine/runner'
import * as api from './api'
import { cleanAkbForSignOut, clearAkbForProject, dirtyAkb, forceClearAkb, inspectAkb, keptForProject, noteActiveAccount, writeProjectMarker } from './cache'
import { adoptLegacy, allow, allowedProjects, disallow, refusal } from './folders'
import { retireKanbanSkill } from './kanban-skill'
import { runnerHome, machineId, machineName } from './home'
import { LABELS, detectRuntimes, hints } from './runtimes'
import { standaloneAkb } from './launcher'
import { RUNTIMES } from './api'
import { signIn } from './signin'
import { acceptAlphaUpdates, orcaDispatch, saveAlphaUpdates, saveOrcaDispatch } from './preferences'
import { stopExecutors } from './settings-control'
import { clearGatewayFileCaches } from './gateway-fs'
import { clearGatewayKeys } from './gateway-keys'
import { pickFolder } from './settings-browser'
import { registrationFailure } from './runner-log'
import { WEB_URL } from './urls'
import type { SettingsContext } from './settings-server'

const failure = (call: { error: string; code?: string }) => ({ error: call.code ?? 'offline', message: call.error })
let signing: { url: string | null; failed: string | null } | null = null
let signAbort: AbortController | null = null
let stopping = false
let callback = () => {}
const reconnectFile = () => path.join(runnerHome(), 'settings-reconnect')
export function runnerReconnectGeneration(): string {
  try { return fs.readFileSync(reconnectFile(), 'utf8') } catch { return '' }
}
function requestRunnerReconnect(): void {
  const target = reconnectFile()
  const generation = crypto.randomUUID()
  const temporary = `${target}.${generation}.tmp`
  fs.mkdirSync(runnerHome(), { recursive: true, mode: 0o700 })
  try {
    fs.writeFileSync(temporary, generation, { mode: 0o600 })
    fs.renameSync(temporary, target)
  } finally { fs.rmSync(temporary, { force: true }) }
}
const notify = (reconnect = true) => {
  fs.mkdirSync(runnerHome(), { recursive: true, mode: 0o700 })
  if (reconnect) requestRunnerReconnect()
  fs.writeFileSync(path.join(runnerHome(), 'settings-refresh'), crypto.randomUUID(), { mode: 0o600 })
  callback()
}
export const onSettingsChange = (next: () => void) => { callback = next }
export const signingState = () => signing

export function startSignIn(): void {
  if (stopping || readSession() || signing && !signing.failed) return
  signing = { url: null, failed: null }
  const held = signing
  signAbort = new AbortController()
  void signIn({ signal: signAbort.signal, onUrl: (url) => { held.url = url } }).then((error) => {
    if (signing !== held) return
    signAbort = null
    if (error) held.failed = error.why
    else { signing = null; adoptLegacy(); noteActiveAccount(); clearGatewayFileCaches(); clearGatewayKeys(); notify() }
  })
}

export function cancelSignIn(): void {
  signAbort?.abort()
  signAbort = null
  signing = null
}

export async function signOut() {
  stopping = true
  cancelSignIn()
  const dirs = allowedProjects()
  clearSession()
  clearGatewayFileCaches()
  clearGatewayKeys()
  try {
    const stopped = await stopExecutors()
    for (const dir of dirs) cleanAkbForSignOut(dir)
    notify()
    return stopped ? { signedIn: false } : { error: 'stopping' }
  } finally { stopping = false }
}

function realpathOf(dir: string): string {
  try { return fs.realpathSync(dir) } catch { return dir }
}

export async function folderOf(cwd: string) {
  const list = await api.listFolders(machineId())
  if (!list.ok) return { ...failure(list), folders: [] as api.Folder[], folder: null }
  return { folders: list.value.folders, folder: list.value.folders.find((f) => realpathOf(f.path) === realpathOf(cwd)) ?? null }
}

export async function addFolder(dir: string, bind?: string, options?: { reset?: boolean; confirmDirty?: boolean }) {
  if (!readSession()) return { error: 'signed_out' }
  adoptLegacy()
  const subject = readSession()!.subject
  const why = refusal(dir)
  if (why) return { error: why }
  const real = fs.realpathSync(dir)
  const akb = inspectAkb(real)
  const preNeedsReset = Boolean(akb.project && (!bind || akb.project !== bind))
  if (preNeedsReset) {
    if (akb.busy) return { error: 'busy' }
    if (options?.reset !== true) return { error: 'folder_occupied', project: akb.project }
    if (akb.dirty && options?.confirmDirty !== true) return { error: 'dirty_confirmation_required', dirty: true, busy: false }
  }
  const found = await folderOf(real)
  if ('error' in found) return found
  let project = found.folder?.project
  if (found.folder && bind && bind !== project) return { error: 'folder_taken', message: 'taken', name: found.folder.name }
  const previous = bind ? found.folders.find((f) => f.project === bind && (realpathOf(f.path) !== real)) : undefined
  if (previous && keptForProject(previous.path, bind!)) return { error: 'busy' }
  if (!project) {
    const added = await api.addFolder(machineId(), path.basename(real) || real, real, bind)
    if (!added.ok) return failure(added)
    project = added.value.folder.project
  }
  if (readSession()?.subject !== subject) return { error: 'signed_out' }
  const needsReset = Boolean(akb.project && akb.project !== project)
  if (needsReset) {
    if (options?.reset !== true) return { error: 'folder_occupied', project: akb.project }
    if (!options.confirmDirty && dirtyAkb(real)) return { error: 'dirty_confirmation_required', dirty: true, busy: false, project }
    if (!forceClearAkb(real)) return { error: 'busy', project }
  }
  writeProjectMarker(real, project)
  try { allow(real) } catch { return { error: 'authorization_write', project } }
  if (previous && !previous.managed && !found.folders.some((f) => f.project !== bind && realpathOf(f.path) === realpathOf(previous.path))) {
    try { disallow(previous.path) } catch { /* Best-effort cleanup of previous custom grant. */ }
  }
  retireKanbanSkill(real)
  notify()
  return { added: true, project }
}

export async function removeFolder(project: string) {
  const subject = readSession()?.subject
  if (!subject) return { error: 'signed_out' }
  const found = await folderOf('')
  if ('error' in found) return found
  const held = found.folders.find((f) => f.project === project)
  if (!held) return { error: 'not_found' }
  if (keptForProject(held.path, project)) return { error: 'busy' }
  const removed = await api.removeFolder(machineId(), project)
  if (!removed.ok) return failure(removed)
  if (readSession()?.subject !== subject) return { error: 'signed_out' }
  try { for (const dir of disallow(held.path)) clearAkbForProject(dir, project) } catch { return { error: 'authorization_write' } }
  notify()
  return { removed: true }
}

export async function connections(only?: unknown, reconnect = false) {
  const one = RUNTIMES.find((name) => name === only)
  const found = await detectRuntimes(true, one)
  if (!one) notify(reconnect)
  return { akb: standaloneAkb(), connections: found.map((r) => {
    const state: 'notInstalled' | 'signedOut' | 'ready' = !r.installed ? 'notInstalled' : r.loggedIn === false ? 'signedOut' : 'ready'
    return { name: r.name, label: LABELS[r.name], state, version: r.version ?? null, command: state === 'signedOut' ? hints(r.name).login ?? null : null }
  }) }
}

interface Workspace { id: string; slug?: string; name: string; role: string | null; scope?: 'workspace' | 'project'; personal: boolean }
interface Project { id: string; slug?: string; name: string; workspace: string; workspace_slug?: string; general?: boolean; external?: boolean }
export type OccupiedInfo =
  | { access: 'granted'; project: string; name: string; workspace: string; workspace_name: string; dirty: boolean; busy: boolean }
  | { access: 'none'; dirty: boolean; busy: boolean }

async function all<T>(route: string): Promise<api.Call<T[]>> {
  const list: T[] = []
  for (let after: string | null = null;;) {
    const result: api.Call<{ data: T[]; next: string | null }> = await api.request('GET', `${route}${route.includes('?') ? '&' : '?'}limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`)
    if (!result.ok) return result
    list.push(...result.value.data)
    if (!result.value.next) return { ok: true, value: list }
    after = result.value.next
  }
}

async function accessibleProjects(): Promise<api.Call<{ workspaces: Workspace[]; projects: Project[] }>> {
  const workspaces = await all<Workspace>('/v1/workspaces')
  if (!workspaces.ok) return workspaces
  const lists = await Promise.all(workspaces.value.map((ws) => all<Project>(`/v1/projects?workspace=${encodeURIComponent(ws.id)}`)))
  const failed = lists.find((list) => !list.ok)
  if (failed && !failed.ok) return failed
  return { ok: true, value: { workspaces: workspaces.value, projects: lists.flatMap((list) => (list.ok ? list.value : [])) } }
}

async function inspectOccupied(dir: string): Promise<api.Call<OccupiedInfo | null>> {
  const akb = inspectAkb(dir)
  if (!akb.project) return { ok: true, value: null }
  const accessible = await accessibleProjects()
  if (!accessible.ok) return accessible
  const match = accessible.value.projects.find((p) => !p.general && p.id === akb.project)
  if (!match) return { ok: true, value: { access: 'none', dirty: akb.dirty, busy: akb.busy } }
  const ws = accessible.value.workspaces.find((w) => w.id === match.workspace)
  return {
    ok: true,
    value: {
      access: 'granted',
      project: match.id,
      name: match.name,
      workspace: match.workspace,
      workspace_name: ws?.name ?? '',
      dirty: akb.dirty,
      busy: akb.busy,
    },
  }
}

export async function settingsState(context: SettingsContext, retryTransport = false) {
  adoptLegacy()
  const session = readSession()
  const currentMachineId = session ? machineId(session.subject) : (readRunnerMachineId() ?? '')
  const base = { machine: machineName(), machineId: currentMachineId, signedIn: !!session, signing, context, acceptAlphaUpdates: acceptAlphaUpdates(), orcaDispatch: orcaDispatch() }
  if (!session) return base
  noteActiveAccount(session.subject)
  if (retryTransport) await accessToken({ retryTransport: true })
  const account = { id: session.subject, name: session.name ?? session.handle, email: session.email }
  const subject = session.subject
  const [folders, workspaces, runner] = await Promise.all([api.listFolders(machineId()), all<Workspace>('/v1/workspaces'), api.readRunner()])
  const registered = runner.ok ? runner.value.runner : null
  const connected = registered?.connected === true && registered.machineId === base.machineId
  const connectionError = connected ? undefined
    : registered?.connected ? 'runner_elsewhere'
      : !runner.ok ? runner.code ?? 'unreachable'
        : registrationFailure()
  const connection = { connected, connectionError }
  if (readSession()?.subject !== subject) return { ...base, signedIn: false }
  if (!folders.ok) return { ...base, account, ...connection, ...failure(folders) }
  if (!workspaces.ok) return { ...base, account, ...connection, ...failure(workspaces) }
  const lists = await Promise.all(workspaces.value.map((ws) => all<Project>(`/v1/projects?workspace=${encodeURIComponent(ws.id)}`)))
  const failed = lists.find((list) => !list.ok)
  if (failed && !failed.ok) return { ...base, account, ...connection, ...failure(failed) }
  if (readSession()?.subject !== subject) return { ...base, signedIn: false }
  const projects = lists.flatMap((list) => list.ok ? list.value : [])
  const projectUrl = (project: Project | undefined, workspace: Workspace | undefined, id: string) => {
    const wsSlug = project?.workspace_slug ?? workspace?.slug
    if (wsSlug && project?.slug) {
      return `${WEB_URL()}/projects/${encodeURIComponent(wsSlug)}/${encodeURIComponent(project.slug)}`
    }
    const workspaceId = workspace?.id ?? project?.workspace
    return `${WEB_URL()}/projects/${encodeURIComponent(id)}${workspaceId ? `?workspace=${encodeURIComponent(workspaceId)}` : ''}`
  }
  const metadata = (id: string) => {
    const project = projects.find((p) => p.id === id)
    const workspace = workspaces.value.find((w) => w.id === project?.workspace)
    const workspaceId = workspace?.id ?? project?.workspace
    return { workspace: workspaceId, workspace_name: workspace?.name, general: Boolean(project?.general), url: projectUrl(project, workspace, id) }
  }
  return { ...base, account, ...connection,
    workspaces: workspaces.value,
    projects: folders.value.folders.map((f) => ({ ...f, ...metadata(f.project), busy: keptForProject(f.path, f.project), missing: !f.managed && !fs.existsSync(f.path) })),
    elsewhere: projects.filter((p) => !p.general && !folders.value.folders.some((f) => f.project === p.id)).map((p) => ({ project: p.id, name: p.name, ...metadata(p.id) })),
    ...(context.project && !projects.some((p) => p.id === context.project) ? { error: 'not_found' } : {}),
  }
}

/** 文件夹只存在服务端上下文中，浏览器提交的路径不能成为授权。 */
const selected = new WeakMap<SettingsContext, { path: string; subject: string; creation?: { key: string; name: string; workspace: string; project?: string } }>()
export async function settingsAction(action: string, body: Record<string, unknown>, context: SettingsContext): Promise<unknown> {
  if (action === 'state') {
    const retry = body.retry === true
    if (retry) requestRunnerReconnect()
    return settingsState(context, retry)
  }
  if (action === 'updates') {
    if (typeof body.acceptAlphaUpdates !== 'boolean') return { error: 'bad_request' }
    const previous = acceptAlphaUpdates()
    try { saveAlphaUpdates(body.acceptAlphaUpdates) }
    catch { return { error: 'preferences_write', acceptAlphaUpdates: acceptAlphaUpdates() } }
    if (previous !== body.acceptAlphaUpdates) requestRunnerReconnect()
    return { acceptAlphaUpdates: acceptAlphaUpdates() }
  }
  if (action === 'orcaDispatch') {
    if (body.orcaDispatch !== 'auto' && body.orcaDispatch !== 'off') return { error: 'bad_request' }
    try { saveOrcaDispatch(body.orcaDispatch) }
    catch { return { error: 'preferences_write', orcaDispatch: orcaDispatch() } }
    return { orcaDispatch: orcaDispatch() }
  }
  if (action === 'signIn') { startSignIn(); return { signing } }
  if (action === 'cancelSignIn') { cancelSignIn(); return { signing } }
  if (action === 'signOut') return signOut()
  if (action === 'connections') return connections(body.name, body.retry === true)
  if (!readSession()) return { error: 'signed_out' }
  if (action === 'pick') {
    const subject = readSession()!.subject
    let dir: string | null | undefined
    try {
      dir = body.current === true ? context.path : await pickFolder()
      if (readSession()?.subject !== subject) return { error: 'signed_out' }
    } catch { return { error: 'picker_unavailable' } }
    if (!dir) return { cancelled: true }
    const why = refusal(dir)
    if (why) return { error: why }
    const real = fs.realpathSync(dir)
    const occupied = await inspectOccupied(real)
    if (readSession()?.subject !== subject) return { error: 'signed_out' }
    if (!occupied.ok) return failure(occupied)
    selected.set(context, { path: real, subject })
    return { path: real, name: path.basename(real), occupied: occupied.value }
  }
  if (action === 'cancel') { selected.delete(context); return { cancelled: true } }
  if (action === 'remove') return typeof body.project === 'string' ? removeFolder(body.project) : { error: 'bad_request' }
  if (action === 'bind') {
    const choice = selected.get(context)
    if (!choice) return { error: 'missing' }
    if (choice.subject !== readSession()?.subject) return { error: 'signed_out' }
    const dir = choice.path
    const why = refusal(dir)
    if (why) return { error: why }
    let project = typeof body.project === 'string' && body.project ? body.project : undefined
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const workspace = typeof body.workspace === 'string' ? body.workspace : ''
    if (!project && (!name || !workspace)) return { error: 'bad_request' }

    const akb = inspectAkb(dir)
    const needsReset = Boolean(akb.project && (!project || akb.project !== project))
    const confirmDirty = body.confirmDirty === true
    if (needsReset) {
      if (akb.busy) return { error: 'busy' }
      if (body.reset !== true) {
        const occupied = await inspectOccupied(dir)
        if (choice.subject !== readSession()?.subject) return { error: 'signed_out' }
        if (!occupied.ok) return failure(occupied)
        return { error: 'folder_occupied', occupied: occupied.value }
      }
      if (akb.dirty && !confirmDirty) return { error: 'dirty_confirmation_required', dirty: true, busy: false }
    }

    if (!project) {
      const spaces = await all<Workspace>('/v1/workspaces')
      if (!spaces.ok) return failure(spaces)
      if (!spaces.value.some((ws) => ws.id === workspace && ws.scope !== 'project' && ws.role != null && ws.role !== 'viewer')) return { error: 'forbidden' }
      const found = await folderOf(dir)
      if ('error' in found) return found
      if (found.folder) return { error: 'folder_taken' }
      if (choice.subject !== readSession()?.subject) return { error: 'signed_out' }
      if (!choice.creation || choice.creation.name !== name || choice.creation.workspace !== workspace) choice.creation = { key: crypto.randomUUID(), name, workspace }
      const created = choice.creation.project ? { ok: true as const, value: { id: choice.creation.project } } : await api.createProject(name, workspace, choice.creation.key)
      if (!created.ok) return failure(created)
      project = created.value.id
      choice.creation.project = project
      // 授权保存失败或网络失败时，重试绑定同一项目。
      body.project = project
      context.project = project
    }
    const added = await addFolder(dir, project, { reset: needsReset, confirmDirty })
    if (!('error' in added)) selected.delete(context)
    return { ...added, project }
  }
  return { error: 'bad_request' }
}
