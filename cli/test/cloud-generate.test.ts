// `akb image` and `akb tts` (#1119): the messages and exit codes the scripts they
// replaced answered with — 1 for a refusal an agent relays to the user, 2 for a usage error.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { runAgent } from '../src/lib/agent-cli.ts'
import { writeSession } from '../src/lib/cloud/session.ts'
import { setLanguage } from '../src/lib/machine/settings.ts'
import { restoreMachineHome } from './helpers/board.ts'

const SUPABASE = 'https://project.supabase.co'
const API = 'https://api.example.test'

const imageBytes = Buffer.from('89504e470d0a1a0a0011223344556677', 'hex')
const wavBytes = Buffer.from('RIFF\x04\x00\x00\x00WAVE')
const mp3Bytes = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00')

let home = ''
const realFetch = globalThis.fetch
let sent: { url: string; body: unknown }[] = []

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-generate-'))
  process.env.AI4KANBAN_HOME = home
  process.env.AI4KANBAN_SUPABASE_URL = SUPABASE
  process.env.AI4KANBAN_CLOUD_URL = API
  sent = []
})

afterEach(() => {
  globalThis.fetch = realFetch
  fs.rmSync(home, { recursive: true, force: true })
  restoreMachineHome()
  delete process.env.AI4KANBAN_SUPABASE_URL
  delete process.env.AI4KANBAN_CLOUD_URL
})

function signIn(): void {
  writeSession({
    version: 1,
    supabaseUrl: SUPABASE,
    accessToken: 'token-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 60 * 60 * 1000,
    subject: '11111111-1111-4111-8111-111111111111',
  })
}

function answer(res: () => Response): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null })
    return res()
  }) as typeof fetch
}

const refusal = (status: number, code: string, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify({ error: { code, message: code } }), { status, headers })

/** Run it, holding stdout and stderr aside. */
async function akb(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const [log, error] = [console.log, console.error]
  const write = process.stdout.write
  console.log = (line: unknown) => void out.push(String(line))
  console.error = (line: unknown) => void err.push(String(line))
  if (argv.includes('--json')) process.stdout.write = ((chunk: string) => { out.push(chunk); return true }) as typeof write
  try {
    const code = await runAgent(argv, { program: 'akb', cwd: home })
    return { code, out: out.join('\n'), err: err.join('\n') }
  } finally {
    console.log = log
    console.error = error
    process.stdout.write = write
  }
}

describe('akb image / tts / music', () => {
  it('exits 2 with the usage line when an option or the prompt is missing', async () => {
    for (const [argv, problem] of [
      [['image', '--out', 'a.png', 'a cat'], 'Missing --aspect.'],
      [['image', '--aspect', '16:9', 'a cat'], 'Missing --out.'],
      [['image', '--aspect', '16:9', '--out', 'a.png'], 'Missing the prompt.'],
      [['tts', '--out', 'a.wav', 'hi'], 'Missing --voice.'],
      [['tts', '--voice', 'Ava', '--out', 'a.wav'], 'Missing the text to speak.'],
      [['music', '--out', 'a.wav', 'calm piano'], 'Missing --seconds.'],
      [['music', '--seconds', 'soon', '--out', 'a.wav', 'calm piano'], '--seconds soon: give a number of seconds.'],
      [['music', '--seconds', '30', '--out', 'a.wav'], 'Missing the prompt.'],
    ] as const) {
      const { code, err } = await akb([...argv])
      assert.equal(code, 2, argv.join(' '))
      assert.match(err, new RegExp(`^${problem}\\nusage: akb ${argv[0]} `))
    }
  })

  it('exits 2 for a reference that is not an image', async () => {
    const { code, err } = await akb(['image', '--aspect', '1:1', '--ref', 'x.gif', '--out', 'a.png', 'cat'])
    assert.equal(code, 2)
    assert.match(err, /--ref x\.gif: use a PNG, JPEG or WebP file\./)
  })

  it('exits 1 when signed out and points to sign-in', async () => {
    answer(() => assert.fail('nothing is sent while signed out'))
    const { code, err } = await akb(['tts', '--voice', 'Ava', '--out', 'a.wav', 'hi'])
    assert.equal(code, 1)
    assert.match(err, /^Not signed in to WildCrane Cloud\. Open WildCrane Local Settings and sign in[^\n]+$/)
  })

  it('reports the same single Pro refusal under either language and preserves the error fields', async () => {
    signIn()
    answer(() => Response.json({ error: { code: 'pro_required', message: 'This needs Pro.' } }, { status: 403 }))
    for (const language of ['en', 'zh'] as const) {
      setLanguage(language)
      for (const [args, message] of [
        [['image', '--aspect', '16:9', '--out', 'a.png', 'a cat'], 'Image generation requires Pro.'],
        [['tts', '--voice', 'Ava', '--out', 'a.wav', 'hi'], 'Hosted voices require Pro.'],
        [['music', '--seconds', '30', '--out', 'a.wav', 'calm piano'], 'Music generation requires Pro.'],
      ] as const) {
        assert.deepEqual(await akb([...args]), { code: 1, out: '', err: `${message} [pro_required]` })
        const json = await akb([...args, '--json'])
        assert.equal(json.code, 1)
        assert.deepEqual(JSON.parse(json.out), {
          ok: false, error: { kind: 'pro_required', code: 'pro_required', status: 403, retryable: false, message },
        })
      }
    }
  })

  it('exits 1 when the credits are used up, and 2 when Cloud refuses the request', async () => {
    signIn()
    answer(refusal(429, 'credits_used_up', { 'retry-after': '3600' }))
    const spent = await akb(['tts', '--voice', 'Ava', '--out', 'a.wav', 'hi'])
    assert.equal(spent.code, 1)
    assert.equal(spent.err, 'AI credits are used up. See Settings → Usage or wait for the next reset. [credits_used_up]')
    answer(refusal(429, 'credits_used_up'))
    const trial = await akb(['tts', '--voice', 'Ava', '--out', 'a.wav', 'hi'])
    assert.equal(trial.code, 1)
    assert.equal(trial.err, 'Trial AI credits are used up. Add API balance in Settings → Usage. [credits_used_up]')
    answer(refusal(400, 'Unknown voice.'))
    const bad = await akb(['tts', '--voice', 'Nobody', '--out', 'a.wav', 'hi'])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /^Unknown voice\.\nusage: akb tts /)
  })

  it('writes the file and reports the tier without the provider model', async () => {
    signIn()
    const ref = path.join(home, 'shot.png')
    fs.writeFileSync(ref, 'png')
    answer(() => new Response(imageBytes, { headers: { 'content-type': 'image/png', 'x-model': 'model-x', 'x-tier': 'premium' } }))
    const out = path.join(home, 'covers', 'a.png')
    const { code, out: said } = await akb(['image', '--aspect', '16:9', '--tier', 'premium', '--ref', ref, '--out', out, 'a', 'cat'])
    assert.equal(code, 0)
    assert.deepEqual(fs.readFileSync(out), imageBytes)
    assert.equal(said, `${out} (premium)`)
    assert.deepEqual(sent, [
      {
        url: `${API}/v1/image`,
        body: { prompt: 'a cat', aspect: '16:9', tier: 'premium', references: [`data:image/png;base64,${Buffer.from('png').toString('base64')}`] },
      },
    ])
  })

  it('asks for standard by default, and refuses an unknown tier with exit 2 (#77)', async () => {
    signIn()
    answer(() => new Response(imageBytes, { headers: { 'content-type': 'image/png', 'x-model': 'model-x' } }))
    const out = path.join(home, 'b.png')
    const { code, out: said } = await akb(['image', '--aspect', '1:1', '--out', out, 'a cat'])
    assert.equal(code, 0)
    assert.equal(said, `${out} (standard)`)
    assert.equal((sent[0].body as { tier: string }).tier, 'standard')

    const bad = await akb(['image', '--aspect', '1:1', '--tier', 'ultra', '--out', out, 'a cat'])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /^--tier ultra: pick one of economy, standard, premium\.\nusage: akb image /)
    assert.equal(sent.length, 1)
  })

  it('asks for the tier given, naming the voice and tier it got (#87)', async () => {
    signIn()
    answer(() => new Response(wavBytes, { headers: { 'content-type': 'audio/wav', 'x-voice': 'Kore', 'x-tier': 'premium' } }))
    const out = path.join(home, 'line.wav')
    const { code, out: said } = await akb(['tts', '--voice', 'kore', '--tier', 'premium', '--out', out, 'hi'])
    assert.equal(code, 0)
    assert.equal(said, `${out} (Kore, premium)`)
    assert.deepEqual(sent, [{ url: `${API}/v1/speech`, body: { voice: 'kore', text: 'hi', tier: 'premium' } }])

    const bad = await akb(['tts', '--voice', 'Kore', '--tier', 'economy', '--out', out, 'hi'])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /^--tier economy: pick one of standard, premium\.\nusage: akb tts /)
  })

  it('writes an mp3 answer beside the .wav asked for', async () => {
    signIn()
    answer(() => new Response(mp3Bytes, { headers: { 'content-type': 'audio/mpeg', 'x-voice': 'Yunzhou', 'x-tier': 'standard' } }))
    const { code, out: said } = await akb(['tts', '--voice', 'Yunzhou', '--out', path.join(home, 'line.wav'), '你好'])
    assert.equal(code, 0)
    assert.equal(said, `${path.join(home, 'line.mp3')} (Yunzhou, standard)`)
    assert.deepEqual(fs.readFileSync(path.join(home, 'line.mp3')), mp3Bytes)
    assert.equal(fs.existsSync(path.join(home, 'line.wav')), false)
    assert.equal((sent[0].body as { text: string }).text, '你好')
  })

  it('writes the track and asks for the length given', async () => {
    signIn()
    answer(() => new Response(wavBytes, { headers: { 'content-type': 'audio/wav' } }))
    const out = path.join(home, 'music', 'score.wav')
    const { code, out: said } = await akb(['music', '--seconds', '42.5', '--out', out, '平静的', '钢琴曲'])
    assert.equal(code, 0)
    assert.deepEqual(fs.readFileSync(out), wavBytes)
    assert.equal(said, `${out} (42.5s)`)
    assert.deepEqual(sent, [{ url: `${API}/v1/music`, body: { prompt: '平静的 钢琴曲', seconds: 42.5 } }])
  })
})

it('refuses empty, partial or mislabeled media before writing the output', async () => {
  signIn()
  const out = path.join(home, 'new', 'result.wav')
  const commands = [
    ['image', '--aspect', '1:1', '--out', out, 'cat'],
    ['tts', '--voice', 'Kore', '--out', out, 'hello'],
    ['music', '--seconds', '20', '--out', out, 'piano'],
  ]
  for (const [index, args] of commands.entries()) {
    const fallback = ['Use an existing image or screenshot.', 'Run `npx hyperframes tts --list` to find a local voice.', 'Use your own audio track.'][index]
    const failure = ['Could not generate the image.', 'Could not generate narration.', 'Could not generate music.'][index]
    answer(() => new Response(null, { status: 502 }))
    assert.equal((await akb(args)).err, `${failure}\n${fallback} [service_unavailable]`)
    const medium = ['image', 'narration', 'music'][index]
    answer(() => Response.json({ error: { code: 'provider_failed', message: `The ${medium} could not be generated. Try again shortly.` } }, { status: 502 }))
    assert.equal((await akb(args)).err, `${failure}\n${fallback} [provider_failed]`)
    answer(() => Response.json({ error: { code: 'provider_failed', message: '服务暂时不可用。' } }))
    assert.equal((await akb(args)).err, `服务暂时不可用。\n${fallback} [provider_failed]`)
    const type = args[0] === 'image' ? 'image/png' : 'audio/wav'
    answer(() => new Response(null, { headers: { 'content-type': type } }))
    assert.equal((await akb(args)).code, 1)
    answer(() => new Response('short', { headers: { 'content-type': type, 'content-length': '12' } }))
    assert.equal((await akb(args)).code, 1)
    answer(() => new Response('not media', { headers: { 'content-type': type } }))
    assert.match((await akb(args)).err, /invalid_response/)
    assert.equal(fs.existsSync(path.dirname(out)), false)
  }
})

it('distinguishes a verified account, a cached account and sign-out', async () => {
  setLanguage('zh')
  signIn()
  answer(() => Response.json({ session: { admitted: true, handle: 'verified' } }))
  const active = await akb(['account'])
  assert.equal(active.code, 0)
  assert.match(active.out, /^Signed in to Cloud as @verified\./)

  const file = path.join(home, 'session.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), handle: 'cached' }))
  answer(() => { throw new Error('网络中断') })
  const offline = await akb(['account'])
  assert.equal(offline.code, 1)
  assert.equal(offline.out, 'Cached account: @cached')
  assert.match(offline.err, /Could not reach WildCrane Cloud\. Check your connection and try again\. 网络中断$/)

  answer(() => Response.json({ error: { code: 'unauthenticated', message: '登录已过期。' } }, { status: 401 }))
  const expired = JSON.parse((await akb(['account', '--json'])).out)
  assert.equal(expired.error.cloud.state, 'expired')
  assert.equal(expired.error.cached, true)
  assert.match(expired.error.message, /^Your WildCrane Cloud sign-in has expired\..+登录已过期。$/)
  assert.deepEqual(await akb(['account', 'sign-out']), { code: 0, out: 'Signed out of WildCrane Cloud on this machine.', err: '' })
})
