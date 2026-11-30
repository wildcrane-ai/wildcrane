import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { runAgent } from '../src/lib/agent-cli.ts'
import { writeSession } from '../src/lib/cloud/session.ts'
import { restoreMachineHome } from './helpers/board.ts'

const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0

it('lists hosted tools in their group and keeps the top-level aliases usable', async t => {
  const lines: string[] = []
  t.mock.method(console, 'log', (line: string) => { lines.push(line) })
  const help = async (...args: string[]) => {
    lines.length = 0
    assert.equal(await runAgent([...args, '--help']), 0)
    return lines.join('\n')
  }
  assert.doesNotMatch(await help(), /^\s{2}(image|tts|music|transcribe)\s/m)
  const names = await help('tool')
  for (const name of ['image', 'tts', 'music', 'transcribe', 'stem-separate']) {
    assert.match(names, new RegExp(`^\\s{2}${name} `, 'm'))
    if (name !== 'stem-separate') assert.match(await help(name), /^Usage:/)
  }
})

it('reuses a lost submission, resumes downloads by job ID, and retries cloned speech with the same key', { skip: !ffmpeg }, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-hosted-tools-'))
  const api = 'https://audio.test'
  const vars = { AI4KANBAN_HOME: cwd, AI4KANBAN_TASK: 'task_test', AI4KANBAN_CLOUD_URL: api, AI4KANBAN_SUPABASE_URL: api }
  const before = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]))
  const previousFetch = globalThis.fetch
  const previousError = console.error
  const progress: string[] = []
  console.error = line => { progress.push(String(line)) }
  Object.assign(process.env, vars)
  t.after(() => {
    globalThis.fetch = previousFetch
    console.error = previousError
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreMachineHome()
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  writeSession({ version: 1, supabaseUrl: api, accessToken: 'token', refreshToken: 'refresh',
    expiresAt: Date.now() + 3_600_000, subject: 'user' })

  const build = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=900:duration=5.2',
    '-af', 'adelay=400:all=1,apad=pad_dur=0.4', '-ac', '2', '-c:a', 'libmp3lame', 'source.mp3',
  ], { cwd, encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr)
  const video = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=16x16:d=6',
    '-i', 'source.mp3', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=6',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-disposition:a:0', '0', '-disposition:a:1', 'default',
    '-c:v', 'mpeg4', '-c:a', 'aac', 'source.mp4',
  ], { cwd, encoding: 'utf8' })
  assert.equal(video.status, 0, video.stderr)
  const input = fs.readFileSync(path.join(cwd, 'source.mp3'))
  fs.writeFileSync(path.join(cwd, 'segment.txt'), 'Texto de prueba.')
  const splits = ['art_drums', 'art_bass', 'art_other'].map(artifact => ({ artifact, version: 1 }))
  const vocals = { artifact: 'art_vocals', version: 1 }
  const submits: { key: string | null; body: unknown }[] = []
  const syntheses: { key: string | null; body: unknown }[] = []
  let interrupt = true
  globalThis.fetch = async (url, init) => {
    const route = new URL(String(url)).pathname
    const headers = new Headers(init?.headers)
    if (route.endsWith('/file')) {
      if (interrupt && route.includes('art_drums')) throw new Error('Download interrupted')
      return new Response(input, { headers: { 'content-type': 'audio/mpeg', 'content-length': String(input.length) } })
    }
    switch (route) {
      case '/v1/tasks/task_test/artifacts': return Response.json({ id: 'art_source' })
      case '/v1/artifacts/art_source/uploads': return Response.json({ id: 'upl_source' })
      case '/v1/uploads/upl_source': {
        assert.ok(init?.body instanceof Blob)
        assert.equal(init.body.type, 'audio/mpeg')
        fs.writeFileSync(path.join(cwd, 'upload.mp3'), Buffer.from(await init.body.arrayBuffer()))
        assert.match(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=channels', '-of', 'csv=p=0', 'upload.mp3'],
          { cwd, encoding: 'utf8' }).stdout, /^2\s*$/)
        return Response.json({ uploaded: true })
      }
      case '/v1/artifacts/art_source/versions': return Response.json({ version: 1 })
      case '/v1/stem-separations':
        submits.push({ key: headers.get('idempotency-key'), body: JSON.parse(String(init?.body)) })
        if (submits.length === 1) throw new Error('Submit response lost')
        return Response.json({ id: 'stem_1' })
      case '/v1/stem-separations/stem_1': return Response.json({
        id: 'stem_1', status: 'done', result: { vocals, background_stems: splits, duration_ms: 6000 },
        usage: { apiCharge: { amountUsd: '0.0065' } },
      })
      case '/v1/speech':
        assert.equal(headers.get('x-wildcrane-task'), 'task_test')
        syntheses.push({ key: headers.get('idempotency-key'), body: JSON.parse(String(init?.body)) })
        if (syntheses.length === 1) throw new Error('Speech response lost')
        return new Response(input, { headers: {
          'content-type': 'audio/mpeg', 'x-audio-duration-ms': '6000', 'x-wildcrane-api-charge-usd': '0.002',
        } })
      default: throw new Error(`Unexpected request ${route}`)
    }
  }
  let answer: Record<string, unknown> = {}
  const run = async (...args: string[]) => {
    const output: string[] = []
    const write = process.stdout.write.bind(process.stdout)
    const stdout = t.mock.method(process.stdout, 'write', (line: string | Uint8Array) => {
      if (typeof line !== 'string' || !line.startsWith('{"ok":')) return write(line)
      output.push(line)
      return true
    })
    try {
      const code = await runAgent(['tool', ...args, '--json'], { cwd })
      answer = JSON.parse(output.join(''))
      return code
    } finally {
      stdout.mock.restore()
    }
  }
  const output = ['--vocals', 'vocals.mp3', '--background', 'background.mp3']
  assert.equal(await run('stem-separate', 'source.mp4', ...output), 1)
  assert.equal(answer.ok, false)
  assert.equal((answer.error as { id?: string }).id, 'stem_1')
  assert.ok(progress.some(line => line.includes('Stem separation job stem_1.')))
  assert.equal(fs.existsSync(path.join(cwd, 'vocals.mp3')), false)
  assert.ok(submits[0]?.key)
  assert.deepEqual(submits[0], submits[1])

  interrupt = false
  assert.equal(await run('stem-separate', '--job', 'stem_1', ...output), 0)
  assert.equal(submits.length, 2)
  const root = fs.realpathSync(cwd)
  assert.deepEqual(answer.vocals, { path: path.join(root, 'vocals.mp3'), ...vocals })
  assert.deepEqual(answer.background, { path: path.join(root, 'background.mp3') })
  assert.equal(answer.duration_ms, 6000)
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=channels,duration', '-of', 'json', 'background.mp3'], { cwd, encoding: 'utf8' })
  assert.equal(probe.status, 0, probe.stderr)
  const background = JSON.parse(probe.stdout).streams[0]
  assert.equal(background.channels, 2)
  assert.ok(Math.abs(Number(background.duration) - 6) < 0.05)

  const waveform = (file: string) => {
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-ar', '48000', '-ac', '1', '-f', 's16le', 'pipe:1'], { cwd })
    assert.equal(decoded.status, 0, decoded.stderr.toString())
    let first = -1
    let last = 0
    let peak = 0
    for (let i = 0; i < decoded.stdout.length; i += 2) {
      const level = Math.abs(decoded.stdout.readInt16LE(i))
      if (level > 400) {
        if (first < 0) first = i / 2
        last = i / 2
      }
      peak = Math.max(peak, level)
    }
    return { first: first / 48, last: last / 48, peak, duration: decoded.stdout.length / 96 }
  }
  const source = waveform('source.mp3')
  const mixed = waveform('background.mp3')
  assert.ok(Math.abs(mixed.first - source.first) < 50)
  assert.ok(Math.abs(mixed.last - source.last) < 50)
  assert.ok(Math.abs(mixed.duration - source.duration) < 50)
  assert.ok(mixed.peak > 2.5 * source.peak && mixed.peak < 3.5 * source.peak)

  assert.equal(await run('tts', '--ref', 'source.mp3', '--ref-text', 'Reference.', '--language', 'es',
    '--text-file', 'segment.txt', '--out', 'dub.mp3'), 0)
  assert.ok(syntheses[0]?.key)
  assert.deepEqual(syntheses[0], syntheses[1])
  assert.deepEqual(syntheses[0]?.body, { reference: 'data:audio/mpeg;base64,' + input.toString('base64'),
    referenceText: 'Reference.', language: 'es', text: 'Texto de prueba.' })
  assert.equal(answer.duration_ms, 6000)
  assert.equal(answer.charge_usd, '0.002')
  assert.equal(answer.path, path.join(cwd, 'dub.mp3'))
  assert.deepEqual(fs.readFileSync(path.join(cwd, 'dub.mp3')), input)
})
