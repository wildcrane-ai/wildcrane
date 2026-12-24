import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'

import { readVersion, saveVersion } from '../../cli/src/lib/agent/cloud-studios'
import { readTaskChat, taskChatFile } from '../../cli/src/lib/agent/task-chats'
import { cloudEndpoints } from '../../cli/src/lib/cloud/config'
import { confirmRunnerBinding } from '../../cli/src/lib/cloud/runner-binding'
import { clearSession, writeSession } from '../../cli/src/lib/cloud/session'
import { linkedProject } from '../../cli/src/lib/cloud/tasks'
import { readRunnerGrants, readRunnerMachineId } from '../../cli/src/lib/machine/runner'
import { watchBoards } from '../src/board-watch'
import {
  cacheDir,
  cleanAkbForSignOut,
  clearAkbForProject,
  keptForProject,
  localProject,
  markUnsent,
  sweepCache,
  unsent,
  writeProjectMarker,
} from '../src/cache'
import { adoptLegacy, allow, allowedProjects } from '../src/folders'
import { machineId } from '../src/home'
import { keepSecrets, secretsOf } from '../src/secrets'
import { addFolder, removeFolder, settingsAction } from '../src/settings'
import { accountGeneration, stopExecutors } from '../src/settings-control'
import { closeSettings, openSidebarEntry, startSettingsServer } from '../src/settings-server'
import { acquireMachine } from '../src/lock'
import { isOrcaOnlineFor, resetOrcaBridgeForTests } from '../src/orca-bridge'
import { openTaskFolder, pushBoard } from '../src/task-folder'
import net from 'node:net'
import { createInterface } from 'node:readline'

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111'
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222'
const LEGACY_MACHINE = '99999999-9999-4999-8999-999999999999'

function signInAs(subject: string) {
  writeSession({
    version: 1,
    supabaseUrl: cloudEndpoints().supabaseUrl,
    subject,
    accessToken: `token-${subject}`,
    refreshToken: `refresh-${subject}`,
    expiresAt: Date.now() + 3_600_000,
  })
}

function setupEnv(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.wildcrane-acct-iso-')))
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-acct-iso-home-')))
  const env = { ...process.env }
  t.after(() => {
    process.env = env
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  })
  process.env.WILDCRANE_HOME = home
  process.env.AI4KANBAN_HOME = home
  process.env.AI4KANBAN_CLOUD_URL = 'http://127.0.0.1:1'
  return { root, home }
}

it('isolates per-account machine state, respects legacyOwner adoption, and keeps grants separate', (t) => {
  const { root, home } = setupEnv(t)
  const dirA = path.join(root, 'repo-a')
  const dirB = path.join(root, 'repo-b')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirB, { recursive: true })

  // Seed legacy root-level state with legacyOwner already assigned to Account A.
  fs.writeFileSync(path.join(home, 'machine.json'), JSON.stringify({ id: LEGACY_MACHINE }))
  fs.writeFileSync(path.join(home, 'secrets.json'), JSON.stringify({ rt_a: { apiKey: 'secret-a' } }))
  fs.mkdirSync(path.join(home, 'cache', 'prj_a'), { recursive: true })
  fs.writeFileSync(path.join(home, 'cache', 'prj_a', 'note.txt'), 'a-cache')
  fs.mkdirSync(path.join(home, 'chats'), { recursive: true })
  fs.writeFileSync(path.join(home, 'chats', 'task_a.jsonl'), `${JSON.stringify({ id: 'm1', role: 'user', text: 'hi a', at: 1 })}\n`)
  fs.mkdirSync(path.join(home, 'studios', 'versions'), { recursive: true })
  fs.writeFileSync(path.join(home, 'studios', 'versions', 'wf_a@1.json'), JSON.stringify({
    id: 'wf_a', version: 1, name: 'Studio A', files: { 'STUDIO.md': '# A' },
  }))
  fs.mkdirSync(path.join(home, 'plugin'), { recursive: true })
  fs.writeFileSync(path.join(home, 'plugin', 'chats.json'), JSON.stringify({ chats: [{ session: 's1', discussion: 'd1', project: 'prj_a', dir: dirA, at: 'now' }] }))
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ projects: [dirA], legacyOwner: ACCOUNT_A }))

  // Account B signs in first: must NOT adopt Account A's legacy machine id, secrets, caches, studios, or grants.
  signInAs(ACCOUNT_B)
  adoptLegacy()
  const machineB = machineId()
  assert.notEqual(machineB, LEGACY_MACHINE)
  assert.deepEqual(secretsOf('rt_a'), {})
  assert.deepEqual(readTaskChat('task_a'), [])
  assert.equal(readVersion('wf_a', 1), null)
  assert.equal(fs.existsSync(path.join(cacheDir('prj_a'), 'note.txt')), false)
  assert.deepEqual(allowedProjects(), [])

  // Account B writes its own secrets, studio version, chat, and project grant.
  keepSecrets('rt_b', { apiKey: 'secret-b' })
  saveVersion({ id: 'wf_b', version: 1, name: 'Studio B', files: { 'STUDIO.md': '# B' } })
  fs.mkdirSync(path.dirname(taskChatFile('task_b')), { recursive: true })
  fs.writeFileSync(taskChatFile('task_b'), `${JSON.stringify({ id: 'm2', role: 'user', text: 'hi b', at: 2 })}\n`)
  allow(dirB)
  assert.deepEqual(allowedProjects(), [dirB])

  // projects.json must preserve Account A's grants and not leak Account B into top-level projects.
  const grantsAfterB = readRunnerGrants(home)
  assert.deepEqual(grantsAfterB.accounts?.[ACCOUNT_A], [dirA])
  assert.deepEqual(grantsAfterB.accounts?.[ACCOUNT_B], [dirB])
  assert.deepEqual(grantsAfterB.projects, [])

  // Account A signs in: adopts legacy files once and stays isolated from Account B.
  signInAs(ACCOUNT_A)
  adoptLegacy()
  assert.equal(machineId(), LEGACY_MACHINE)
  assert.deepEqual(secretsOf('rt_a'), { apiKey: 'secret-a' })
  assert.deepEqual(secretsOf('rt_b'), {})
  assert.equal(readTaskChat('task_a').length, 1)
  assert.deepEqual(readTaskChat('task_b'), [])
  assert.equal(readVersion('wf_a', 1)?.name, 'Studio A')
  assert.equal(readVersion('wf_b', 1), null)
  assert.equal(fs.existsSync(path.join(cacheDir('prj_a'), 'note.txt')), true)
  assert.equal(fs.existsSync(path.join(home, 'accounts', ACCOUNT_A, 'plugin', 'chats.json')), true)
  assert.deepEqual(allowedProjects(), [dirA])
  assert.equal(fs.existsSync(path.join(home, 'machine.json')), false)

  // Signed out: neither account's private state or machine id is exposed.
  clearSession()
  assert.equal(readRunnerMachineId(home), undefined)
  assert.deepEqual(secretsOf('rt_a'), {})
  assert.deepEqual(secretsOf('rt_b'), {})
  assert.deepEqual(allowedProjects(), [])
})

it('performs layered sign-out cleanup, prevents cross-project unbind deadlock, and guards binding and sync', async (t) => {
  const { root } = setupEnv(t)
  const dir = path.join(root, 'shared-repo')
  const akb = path.join(dir, '.akb')
  fs.mkdirSync(path.join(akb, 'kanban', 'todo'), { recursive: true })
  fs.mkdirSync(path.join(akb, 'state', 'assets'), { recursive: true })
  fs.mkdirSync(path.join(akb, 'worktrees', 'wt1'), { recursive: true })
  fs.mkdirSync(path.join(akb, 'handoffs'), { recursive: true })
  fs.writeFileSync(path.join(akb, 'kanban', 'todo', '1-secret.md'), '# Secret card\n')
  fs.writeFileSync(path.join(akb, 'state', 'assets', 'a.txt'), 'secret asset')
  fs.writeFileSync(path.join(akb, 'worktrees', 'wt1', 'code.ts'), 'export const kept = 1\n')
  fs.writeFileSync(path.join(akb, 'handoffs', 'h1.json'), '{}')
  fs.writeFileSync(path.join(akb, 'base.json'), JSON.stringify({
    layout: 'workspace', project: 'prj_1', workspace: 'ws_1', head_seq: 5,
    files: { 'projects/prj_1/todo/1-secret.md': { seq: 5, content: '# Secret card\n' } },
  }))

  // Clean sign-out removes sensitive caches, writes minimal `.akb/project.json`, and keeps worktrees + handoffs.
  assert.equal(cleanAkbForSignOut(dir), true)
  assert.equal(fs.existsSync(path.join(akb, 'base.json')), false)
  assert.equal(fs.existsSync(path.join(akb, 'kanban')), false)
  assert.equal(fs.existsSync(path.join(akb, 'state')), false)
  assert.equal(fs.existsSync(path.join(akb, 'worktrees', 'wt1', 'code.ts')), true)
  assert.equal(fs.existsSync(path.join(akb, 'handoffs', 'h1.json')), true)
  const marker = JSON.parse(fs.readFileSync(path.join(akb, 'project.json'), 'utf8'))
  assert.deepEqual(marker, { project: 'prj_1' })
  assert.equal(localProject(dir), 'prj_1')
  assert.deepEqual(linkedProject(dir), { ok: true, value: 'prj_1' })

  // Unsent changes prevent sign-out from deleting local caches.
  fs.mkdirSync(path.join(akb, 'kanban', 'todo'), { recursive: true })
  fs.writeFileSync(path.join(akb, 'kanban', 'todo', '2-draft.md'), '# Unsent\n')
  markUnsent(dir, true)
  assert.equal(cleanAkbForSignOut(dir), false)
  assert.equal(fs.existsSync(path.join(akb, 'kanban', 'todo', '2-draft.md')), true)

  // Residue from prj_1 (unsent) must NOT deadlock unbinding prj_2 and must NOT delete prj_1's `.akb/`.
  assert.equal(keptForProject(dir, 'prj_1'), true)
  assert.equal(keptForProject(dir, 'prj_2'), false)
  assert.equal(clearAkbForProject(dir, 'prj_2'), false)
  assert.equal(fs.existsSync(path.join(akb, 'kanban', 'todo', '2-draft.md')), true)

  // Mock Cloud for binding / unbinding / sweepCache / board-watch checks.
  signInAs(ACCOUNT_B)
  const machineB = machineId()
  let cloudFolders: Array<{ project: string; name: string; path: string; notify: boolean }> = [
    { project: 'prj_2', name: 'Project 2', path: dir, notify: true },
  ]
  let addFolderCalls = 0
  let commitCalls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const parsed = new URL(url)
    if (parsed.pathname === '/v1/runner/folders' && (init?.method ?? 'GET') === 'GET') {
      if (parsed.searchParams.get('elsewhere') === '1') return Response.json({ projects: [] })
      return Response.json({ folders: cloudFolders })
    }
    if (parsed.pathname === '/v1/runner/folders' && init?.method === 'POST') {
      addFolderCalls++
      const body = JSON.parse(String(init.body)) as { project?: string; path: string; name: string }
      const project = body.project ?? 'prj_new'
      const folder = { project, name: body.name, path: body.path, notify: true }
      cloudFolders = [...cloudFolders.filter((f) => f.project !== project), folder]
      return Response.json({ folder })
    }
    if (parsed.pathname.startsWith('/v1/runner/folders/') && parsed.pathname.endsWith('/remove') && init?.method === 'POST') {
      const project = decodeURIComponent(parsed.pathname.split('/')[4]!)
      cloudFolders = cloudFolders.filter((f) => f.project !== project)
      return Response.json({ removed: true })
    }
    if (parsed.pathname.endsWith('/commits')) {
      commitCalls++
      return Response.json({ error: 'forbidden' }, { status: 403 })
    }
    return Response.json({ error: 'not_found' }, { status: 404 })
  })

  // Unbinding prj_2 succeeds despite prj_1's unsent residue, and preserves prj_1's `.akb/`.
  allow(dir)
  assert.deepEqual(await removeFolder('prj_2'), { removed: true })
  assert.equal(fs.existsSync(path.join(akb, 'kanban', 'todo', '2-draft.md')), true)
  assert.equal(localProject(dir), 'prj_1')

  // Cross-project addFolder without reset is refused before touching Cloud.
  assert.deepEqual(await addFolder(dir, 'prj_2'), { error: 'folder_occupied', project: 'prj_1' })
  assert.equal(addFolderCalls, 0)

  // Cross-project addFolder with reset requires confirmDirty because dir has unsent + worktrees.
  assert.deepEqual(await addFolder(dir, 'prj_2', { reset: true }), { error: 'dirty_confirmation_required', dirty: true, busy: false })
  assert.equal(addFolderCalls, 0)

  // Same-project addFolder passes and preserves `.akb/`.
  assert.deepEqual(await addFolder(dir, 'prj_1'), { added: true, project: 'prj_1' })
  assert.equal(addFolderCalls, 1)
  assert.equal(fs.existsSync(path.join(akb, 'kanban', 'todo', '2-draft.md')), true)

  // Mismatched pushBoard refuses without writing false `.akb/unsent`.
  markUnsent(dir, false)
  fs.writeFileSync(path.join(akb, 'base.json'), JSON.stringify({
    layout: 'workspace', project: 'prj_1', workspace: 'ws_1', head_seq: 5, files: {},
  }))
  writeProjectMarker(dir, 'prj_1')
  const mismatchedWs = openTaskFolder({ project: 'prj_2', task: 'task_mismatch', number: 1 }, dir)
  const pushed = await pushBoard(mismatchedWs, machineB)
  assert.equal(pushed.ok, false)
  assert.equal(pushed.code, 'binding_mismatch')
  assert.equal(unsent(dir), false)
  assert.equal(commitCalls, 0)

  // board-watch skips mismatched cloud binding and never writes `.akb/unsent`.
  cloudFolders = [{ project: 'prj_2', name: 'Project 2', path: dir, notify: true }]
  const watcher = watchBoards(machineB, 200, 60_000)
  await new Promise((resolve) => setTimeout(resolve, 100))
  watcher.close()
  assert.equal(unsent(dir), false)
  assert.equal(commitCalls, 0)

  // sweepCache does not clear `.akb/` belonging to prj_1 when Account B is bound to prj_2.
  const swept = await sweepCache(machineB, Date.now() + 30 * 24 * 60 * 60_000)
  assert.equal(swept.includes(dir), false)
  assert.equal(localProject(dir), 'prj_1')

  // CLI binding verification recognizes `.akb/project.json` even after `.akb/base.json` was removed on sign-out.
  fs.rmSync(path.join(akb, 'base.json'), { force: true })
  clearSession()
  await assert.rejects(() => confirmRunnerBinding(path.join(akb, 'kanban')), (err: unknown) => {
    const code = (err as { details?: { code?: string } })?.details?.code
    return code === 'runner-offline' || code === 'runner-signed-out'
  })
})

function loopbackRequest(port: number, method: string, target: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

it('isolates sidebar auth proxy sessions and Orca bridge connections across account switches', async (t) => {
  const { root } = setupEnv(t)
  const dir = path.join(root, 'repo-orca')
  fs.mkdirSync(dir, { recursive: true })

  const cloudAuth: string[] = []
  const cloud = http.createServer((req, res) => {
    cloudAuth.push(String(req.headers.authorization ?? ''))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.url?.startsWith('/v1/runner/folders')
      ? { folders: [{ project: 'prj_a', slug: 'repo-orca', workspace_slug: 'ws-a', name: 'repo-orca', path: dir, notify: true }] }
      : { ok: true }))
  })
  await new Promise<void>((resolve) => cloud.listen(0, '127.0.0.1', resolve))
  const cloudPort = (cloud.address() as { port: number }).port
  process.env.AI4KANBAN_CLOUD_URL = `http://127.0.0.1:${cloudPort}`

  signInAs(ACCOUNT_A)
  const releaseLock = await acquireMachine('orca')
  t.after(async () => {
    resetOrcaBridgeForTests()
    await closeSettings()
    await releaseLock()
    cloud.close()
  })

  // Sidebar session for Account A injects Account A's Bearer token, blocks non-/v1/ routes,
  // and is invalidated immediately on account switch.
  const entry = await openSidebarEntry(settingsAction, { projectDir: dir, host: 'orca' })
  const url = new URL(entry.sidebarUrl)
  const ticket = new URLSearchParams(url.hash.slice(1)).get('ticket')
  const exchanged = await fetch(`${url.origin}/embed/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url.origin },
    body: JSON.stringify({ ticket, projectDir: dir }),
  })
  assert.equal(exchanged.status, 200)
  const { token } = await exchanged.json() as { token: string }
  assert.notEqual(token, `token-${ACCOUNT_A}`)

  assert.equal((await fetch(`${url.origin}/proxy/api/v1/session`, { headers: { 'x-wildcrane-sidebar': token } })).status, 200)
  assert.equal(cloudAuth.at(-1), `Bearer token-${ACCOUNT_A}`)
  assert.equal((await fetch(`${url.origin}/proxy/api/auth/v1/logout`, { method: 'POST', headers: { 'x-wildcrane-sidebar': token, origin: url.origin } })).status, 403)

  // Orca bridge rejects mismatched subject/generation and drops access after account switch.
  const connectOrca = async (subject: string, generation: string) => {
    const sock = net.connect(path.join(process.env.WILDCRANE_HOME!, 'runner.sock'))
    const lines = createInterface({ input: sock })
    await new Promise<void>((resolve) => lines.once('line', () => resolve()))
    sock.write(`${JSON.stringify({ type: 'orca.register', subject, generation, projectDirs: [dir], sessions: {} })}\n`)
    return { sock, lines }
  }
  const wrong = await connectOrca(ACCOUNT_B, accountGeneration())
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(isOrcaOnlineFor(dir), false)
  wrong.lines.close()
  wrong.sock.destroy()

  const valid = await connectOrca(ACCOUNT_A, accountGeneration())
  t.after(() => { valid.lines.close(); valid.sock.destroy() })
  for (let i = 0; i < 30 && !isOrcaOnlineFor(dir); i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(isOrcaOnlineFor(dir), true)

  // Switch to Account B: both Account A's sidebar proxy token and Account A's Orca bridge are immediately rejected.
  signInAs(ACCOUNT_B)
  await stopExecutors()
  assert.equal((await fetch(`${url.origin}/proxy/api/v1/session`, { headers: { 'x-wildcrane-sidebar': token } })).status, 401)
  assert.equal(isOrcaOnlineFor(dir), false)
})

it('allows cross-site top-level navigation only for GET / on settings-server while blocking subresources and POST endpoints', async (t) => {
  setupEnv(t)
  const srv = await startSettingsServer(async () => ({ ok: true }))
  t.after(() => srv.close())

  // Allowed read-only top-level document navigations on GET /.
  for (const fetchSite of ['cross-site', 'same-site'] as const) {
    const res = await loopbackRequest(srv.port, 'GET', '/', {
      'sec-fetch-site': fetchSite,
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    })
    assert.equal(res.status, 200)
    assert.match(String(res.headers['content-type']), /^text\/html/)
  }
  assert.equal((await loopbackRequest(srv.port, 'GET', '/', { 'sec-fetch-site': 'none' })).status, 200)
  assert.equal((await loopbackRequest(srv.port, 'GET', '/', { 'sec-fetch-site': 'same-origin' })).status, 200)

  // Blocked GET / variants: subresource fetch, iframe embed, or any Origin header present.
  assert.equal((await loopbackRequest(srv.port, 'GET', '/', {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'GET', '/', {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'iframe',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'GET', '/', {
    origin: 'https://app.wildcrane.ai',
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'GET', '/', {
    origin: srv.origin,
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  })).status, 403)

  // /settings-client.js remains strictly same-origin / none.
  assert.equal((await loopbackRequest(srv.port, 'GET', '/settings-client.js', {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'GET', '/settings-client.js', {
    'sec-fetch-site': 'same-site',
    'sec-fetch-mode': 'no-cors',
    'sec-fetch-dest': 'script',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'GET', '/settings-client.js', {
    'sec-fetch-site': 'same-origin',
  })).status, 200)

  // All POST endpoints remain blocked for cross-site/same-site or missing Origin.
  assert.equal((await loopbackRequest(srv.port, 'POST', '/session', {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'POST', '/api/status', {
    origin: srv.origin,
    'sec-fetch-site': 'same-site',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'POST', '/control/ping', {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  })).status, 403)
  assert.equal((await loopbackRequest(srv.port, 'POST', '/session', {
    'sec-fetch-site': 'same-origin',
  })).status, 403)
})
