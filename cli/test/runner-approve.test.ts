import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, beforeEach, describe, it } from 'node:test'

import { RUN_ENV } from '../src/lib/agent/env.ts'
import { writeSession } from '../src/lib/cloud/session.ts'
import { readRuns } from '../src/lib/agent/store.ts'
import { restoreMachineHome, run } from './helpers/board.ts'

const SUPABASE = 'https://project.supabase.co'
const API = 'https://api.example.test'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-runner-approve-'))
const board = path.join(root, '.akb', 'kanban')
const realFetch = globalThis.fetch

let home = ''
let sent: { route: string; method: string; body: Record<string, unknown> | null }[] = []

function serve(): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).startsWith(API)) return Response.json({})
    const route = String(url).slice(API.length)
    const body = init?.body ? JSON.parse(String(init.body)) : null
    sent.push({ route, method: init?.method ?? 'GET', body })
    if (route === '/v1/projects/prj_1') return Response.json({ id: 'prj_1', prefix: 'WC' })
    throw new Error(`unexpected ${init?.method ?? 'GET'} ${route}`)
  }) as typeof fetch
}

beforeEach(() => {
  delete process.env[RUN_ENV]
  delete process.env.AI4KANBAN_TASK
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-runner-approve-home-'))
  process.env.AI4KANBAN_HOME = home
  process.env.AI4KANBAN_SUPABASE_URL = SUPABASE
  process.env.AI4KANBAN_CLOUD_URL = API
  writeSession({
    version: 1,
    supabaseUrl: SUPABASE,
    accessToken: 'token-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 60 * 60 * 1000,
    subject: '11111111-1111-4111-8111-111111111111',
  })
  fs.rmSync(path.join(root, '.akb'), { recursive: true, force: true })
  fs.mkdirSync(path.join(board, 'todo'), { recursive: true })
  fs.writeFileSync(path.join(board, 'config.md'), '# Config\n')
  fs.writeFileSync(path.join(board, 'todo', '3-pricing.md'), '---\ntitle: Pricing\nstatus: in-review\nquestions: []\n---\n\nPlan.\n')
  fs.writeFileSync(path.join(root, '.akb', 'base.json'), JSON.stringify({ layout: 'workspace', head_seq: 1, files: { 'projects/prj_1/todo/3-pricing.md': { seq: 1, content: '' } } }))
  sent = []
  serve()
})

afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.AI4KANBAN_TASK
  delete process.env.AI4KANBAN_SUPABASE_URL
  delete process.env.AI4KANBAN_CLOUD_URL
  fs.rmSync(home, { recursive: true, force: true })
  restoreMachineHome()
})

after(() => fs.rmSync(root, { recursive: true, force: true }))

describe('card approve on a Runner board', () => {
  it('refuses retired approval and starts no run', async () => {
    await assert.rejects(() => run(root, ['raw', 'card', 'approve', '3', '--board', board]), /Preview approval has been retired/)
    assert.equal(sent.some(s => s.method === 'POST'), false)
    assert.equal(readRuns().length, 0)
  })
})
