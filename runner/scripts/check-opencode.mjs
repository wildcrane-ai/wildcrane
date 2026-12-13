// Real host + packed releases, isolated HOME and registry; no user configuration or Cloud writes.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  opencode: { type: 'string' }, package: { type: 'string' }, previous: { type: 'string' },
} })
if (!values.opencode || !values.package || !values.previous) {
  throw new Error('Usage: check-opencode.mjs --opencode <executable> --package <current.tgz> --previous <previous.tgz>')
}
const executable = path.resolve(values.opencode)
const pkg = path.resolve(values.package)
const previous = path.resolve(values.previous)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-opencode-'))
const command = (exe, args, env, cwd) => new Promise((resolve, reject) => {
  const child = spawn(exe, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', (x) => { stdout += x })
  child.stderr.on('data', (x) => { stderr += x })
  const timer = setTimeout(() => child.kill('SIGKILL'), 180_000)
  child.on('error', reject)
  child.on('exit', (code) => { clearTimeout(timer); code === 0 ? resolve(stdout.trim()) : reject(new Error(`${args.join(' ')}: ${stderr}`)) })
})
const packInfo = async (file) => JSON.parse(await command('tar', ['-xOf', file, 'package/package.json'], process.env, root))
const old = await packInfo(previous), next = await packInfo(pkg)
assert.notEqual(old.version, next.version)
await command('tar', ['-xf', pkg], process.env, root)
const manager = path.join(root, 'package', 'dist', 'manage.mjs')
let latest = old.version
const registry = http.createServer((req, res) => {
  if (req.url === '/wildcrane-opencode') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ name: next.name, 'dist-tags': { latest }, versions: Object.fromEntries([old, next].map((p) => [p.version, { ...p, dist: { tarball: `http://127.0.0.1:${registry.address().port}/${p.version}.tgz` } }])) }))
  } else if (req.url === `/${old.version}.tgz` || req.url === `/${next.version}.tgz`) {
    fs.createReadStream(req.url === `/${old.version}.tgz` ? previous : pkg).pipe(res)
  } else { res.statusCode = 404; res.end('not found') }
})
await new Promise((r) => registry.listen(0, '127.0.0.1', r))
const home = path.join(root, 'home'), dir = path.join(root, 'project'), configDir = path.join(root, 'config/opencode')
const bin = process.platform === 'win32' ? path.dirname(executable) : path.join(root, 'bin')
for (const p of [home, dir, configDir, bin]) fs.mkdirSync(p, { recursive: true })
if (process.platform !== 'win32') fs.symlinkSync(executable, path.join(bin, 'opencode'))
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AI4KANBAN_|KANBAN_|WILDCRANE_)/.test(key)))
const env = { ...inherited, HOME: home, XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
  XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'state'), WILDCRANE_HOME: path.join(root, 'wildcrane'),
  WILDCRANE_RUNNER_DIR: fileURLToPath(new URL('../', import.meta.url)), OPENCODE_SERVER_PASSWORD: 'disposable-test',
  npm_config_registry: `http://127.0.0.1:${registry.address().port}`, npm_config_cache: path.join(root, 'npm'),
  PATH: `${bin}${path.delimiter}${process.env.PATH}` }
for (const key of ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR']) delete env[key]
const other = path.join(root, 'other')
fs.mkdirSync(other)
fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: 'other-plugin', type: 'module', exports: './index.js' }))
fs.writeFileSync(path.join(other, 'index.js'), 'export default {id:"other-plugin",setup(){}}')
const configFile = path.join(configDir, 'opencode.jsonc')
const before = { instructions: ['Keep this instruction'], permissions: { wildcrane_status: 'ask' }, plugins: [pathToFileURL(other).href] }
fs.writeFileSync(configFile, '// Keep this comment\n' + JSON.stringify(before))
const userFiles = new Map()
const addUserSkill = (name, file) => {
  const text = `---\nname: ${name}\ndescription: User skill\n---\nPreserve this user skill.\n`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  userFiles.set(file, text)
}
addUserSkill('personal', path.join(home, '.agents/skills/personal/SKILL.md'))
addUserSkill('wildcrane-card-chat', path.join(dir, '.opencode/skills/wildcrane-card-chat/SKILL.md'))
const read = () => JSON.parse(fs.readFileSync(configFile, 'utf8').replace('// Keep this comment\n', ''))
const keep = () => {
  const text = fs.readFileSync(configFile, 'utf8')
  assert.match(text, /Keep this comment/)
  const config = read()
  assert.deepEqual(config.instructions, before.instructions)
  assert.deepEqual(config.permissions, before.permissions)
  assert.equal(config.plugins[0], before.plugins[0])
  for (const [file, expected] of userFiles) assert.equal(fs.readFileSync(file, 'utf8'), expected)
}
const manage = async (...args) => {
  const result = await command(process.execPath, [manager, ...args], env, dir)
  keep()
  console.log(`${args.join(' ')}: ${result}`)
  return result
}
let child
const stopHost = async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exit = new Promise((r) => child.on('exit', r))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await exit
    clearTimeout(timer)
  }
}
const nativeSkills = async () => {
  const socket = net.createServer()
  await new Promise((r) => socket.listen(0, '127.0.0.1', r))
  const port = socket.address().port
  await new Promise((r) => socket.close(r))
  child = spawn(executable, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stdout.on('data', (x) => { logs += x })
  child.stderr.on('data', (x) => { logs += x })
  const get = async (endpoint) => {
    const url = new URL(`http://127.0.0.1:${port}${endpoint}`)
    url.searchParams.set('location[directory]', dir)
    const response = await fetch(url, { headers: { authorization: `Basic ${Buffer.from('opencode:disposable-test').toString('base64')}` }, signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    return response.json()
  }
  let active = false
  for (let i = 0; i < 180; i++) {
    try { active = (await get('/api/plugin')).data.some((p) => p.id === 'wildcrane' && p.state.status === 'active') } catch {}
    if (active || child.exitCode !== null) break
    await new Promise((r) => setTimeout(r, 500))
  }
  assert.ok(active, `Plugin activation failed: ${logs}`)
  return (await get('/api/skill')).data
}
try {
  console.log(`Host: ${await command(executable, ['--version'], env, dir)}; packages: ${old.version} → ${next.version}`)
  await manage('install')
  assert.match(read().plugins[1], new RegExp(`/latest/${old.version}/`))
  assert.match(await manage('update'), /up to date/)
  latest = next.version
  await manage('update')
  assert.match(read().plugins[1], new RegExp(`/latest/${next.version}/`))
  await manage('install', old.version)
  assert.match(await manage('update'), /pinned/)
  assert.match(read().plugins[1], new RegExp(`/pinned/${old.version}/`))
  await manage('install', next.version)
  await manage('install')
  const beforeFailure = fs.readFileSync(configFile, 'utf8')
  await assert.rejects(manage('install', '9.9.9'), /npm install failed/)
  assert.equal(fs.readFileSync(configFile, 'utf8'), beforeFailure)
  keep()
  console.log('Download failure: npm cause reported; configured package retained')
  const skills = await nativeSkills()
  for (const name of ['wildcrane', 'wildcrane-discuss-goal']) assert.ok(skills.some((s) => s.name === name), `Missing ${name}`)
  const task = skills.filter((s) => s.name === 'wildcrane-task')
  assert.equal(task.length, 1)
  assert.match(task[0].content, /akb task context <task> --action <action>/)
  assert.ok(!skills.some((s) => s.name === 'wildcrane-tasks'), 'Legacy WildCrane skill still registered')
  const cardChat = skills.filter((s) => s.name === 'wildcrane-card-chat')
  assert.equal(cardChat.length, 1)
  assert.match(cardChat[0].content, /Preserve this user skill/)
  await stopHost()
  addUserSkill('wildcrane-task', path.join(dir, '.opencode/skills/wildcrane-task/SKILL.md'))
  const overrides = await nativeSkills()
  const userTask = overrides.filter((s) => s.name === 'wildcrane-task')
  assert.equal(userTask.length, 1)
  assert.match(userTask[0].content, /Preserve this user skill/)
  console.log('Native activation and project skill precedence: passed')
  await manage('remove')
  assert.deepEqual(read(), before)
  console.log('Configuration and user skills preserved at every step; no Cloud writes.')
} finally {
  await stopHost()
  await command(executable, ['service', 'stop'], env, dir).catch(() => {})
  await new Promise((r) => registry.close(r))
  fs.rmSync(root, { recursive: true, force: true })
}
