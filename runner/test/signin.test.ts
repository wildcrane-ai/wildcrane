import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, type TestContext } from 'node:test'

import { readSession } from '../../cli/src/lib/cloud/session'
import { signIn } from '../src/signin'

const SITE = 'https://app.wildcrane.example'
const API = 'https://api.wildcrane.example'
const ATTEMPT = 'c46b1de3-3941-487e-b71f-7dcc7fed1384'
const TOKEN = { access_token: 'access', refresh_token: 'refresh', expires_at: 2_000_000_000, user: { id: 'test-user' } }
type Request = { action: string; computer?: string; attempt?: string; challenge?: string; verifier?: string }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function setup(t: TestContext, poll: (request: Request) => Response | Promise<Response>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-signin-'))
  const env = process.env
  process.env = { ...env, WILDCRANE_HOME: home, AI4KANBAN_HOME: home, AI4KANBAN_CLOUD_URL: API, WILDCRANE_WEB_URL: SITE }
  t.after(() => { process.env = env; fs.rmSync(home, { recursive: true, force: true }) })

  const requests: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, `${API}/auth/computer`)
    assert.equal(init.method, 'POST')
    const request = JSON.parse(init.body as string) as Request
    requests.push(request)
    if (request.action === 'start') {
      assert.ok(request.computer)
      assert.ok(request.challenge)
      assert.equal(request.verifier, undefined)
      return Response.json({ attempt: ATTEMPT }, { status: 201 })
    }
    assert.equal(request.attempt, ATTEMPT)
    assert.equal(createHash('sha256').update(request.verifier!).digest('base64url'), requests[0]!.challenge)
    return request.action === 'cancel' ? Response.json({ status: 'cancelled' }) : poll(request)
  })

  const controller = new AbortController()
  const url = deferred<string>()
  const done = signIn({ noBrowser: true, signal: controller.signal, onUrl: url.resolve })
  return { url: url.promise, done, requests, controller, home }
}

describe('website computer sign-in', () => {
  it('opens the website and waits for confirmation before writing the session', async (t) => {
    let polls = 0
    const { url, done, requests } = setup(t, () => {
      assert.equal(readSession(), null)
      return Response.json(++polls === 1 ? { status: 'pending' } : { status: 'connected', session: TOKEN })
    })
    assert.equal(await url, `${SITE}/connect-computer?attempt=${ATTEMPT}`)
    assert.equal(await done, null)
    assert.deepEqual(requests.map(r => r.action), ['start', 'poll', 'poll'])
    assert.equal(readSession()?.subject, TOKEN.user.id)
    assert.equal(readSession()?.refreshToken, TOKEN.refresh_token)
  })

  for (const [answer, failure] of [['cancelled', 'cancelled'], ['expired', 'timeout']] as const) {
    it(`leaves the machine signed out when the website reports ${answer}`, async (t) => {
      const { done } = setup(t, () => Response.json({ status: answer }))
      assert.equal((await done)?.why, failure)
      assert.equal(readSession(), null)
    })
  }

  it('ignores a session arriving after local cancellation', async (t) => {
    const polling = deferred<void>()
    const release = deferred<Response>()
    const { done, requests, controller } = setup(t, () => { polling.resolve(); return release.promise })
    await polling.promise
    controller.abort()
    release.resolve(Response.json({ status: 'connected', session: TOKEN }))
    assert.equal((await done)?.why, 'cancelled')
    assert.equal(readSession(), null)
    assert.deepEqual(requests.map(r => r.action), ['start', 'poll', 'cancel'])
  })
})
