import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

import { answerOf, runAkb, type Akb, type Ran } from '../src/akb'

// Bundled-CLI wire contract: streamed results, usage, refusals and deliveries.
// Breaking this boundary requires compatibility repair or an akbContract bump (docs/deploy.md).

/** Stands in for Claude Code. Its version beats any other copy, and the PATH below has no other. */
const AGENT = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('999.0.0 (Claude Code)'); process.exit(0) }
if (process.env.COMPAT_IMPLEMENT === '1') {
  const { execFileSync } = require('node:child_process')
  require('node:fs').writeFileSync('managed.txt', 'Saved implementation')
  execFileSync('git', ['add', '--', 'managed.txt'])
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'Implement', '--only', '--', 'managed.txt'])
}
const at = process.argv.indexOf('--session-id')
const session_id = at < 0 ? 's1' : process.argv[at + 1]
const say = (line) => console.log(JSON.stringify(line))
say({ type: 'system', subtype: 'init', session_id })
say({ type: 'assistant', session_id, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })
say({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.01 })
`

describe('the akb the Runner carries (#171)', () => {
  const akb: Akb = {
    command: process.execPath,
    args: [path.join(process.env.RUNNER_DIST ?? '', 'akb', 'bin', 'ai4kanban.mjs')],
    version: '0.0.0-test',
    shim: '',
  }
  const held = process.env.PATH
  const execution = JSON.stringify({
    job: 'a0000000-0000-4000-8000-000000000001', machine: 'a0000000-0000-4000-8000-000000000002',
  })
  let project = ''
  let board = ''

  const raw = (args: string[]) => runAkb(akb, args, { cwd: project, board })
  const onBoard = (args: string[]) => {
    const at = args.includes('--') ? args.indexOf('--') : args.length
    return raw([...args.slice(0, at), '--board', board, ...args.slice(at)])
  }
  const ok = (ran: Ran) => assert.equal(ran.code, 0, ran.last)
  /** Refused for what it was asked, not for how: the words and the `error` the Runner reads. */
  const refused = (ran: Ran, words: RegExp) => {
    assert.notEqual(ran.code, 0)
    const answer = answerOf<{ ok?: boolean; error?: { message?: string; kind?: string } }>(ran)
    assert.equal(answer?.ok, false, ran.last)
    assert.equal(typeof answer?.error?.kind, 'string')
    assert.match(answer?.error?.message ?? '', words)
  }
  const follow = ['--follow', '--events', '--json']
  /** An agent's run, followed: the events it passes on and the fields of its ending. */
  const finishes = (ran: Ran) => {
    ok(ran)
    const answer = answerOf<{ ok?: boolean; result?: string; sessionId?: string; agentSession?: string }>(ran)
    assert.equal(answer?.ok, true, ran.last)
    assert.equal(answer?.result, 'Done.')
    assert.match(ran.out, /^\{"kind":"message","data":\{"text":"Done\."\}\}$/m)
    return answer!
  }

  before(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compat-')))
    board = path.join(project, '.akb', 'kanban')
    akb.shim = path.join(project, 'shim')
    fs.mkdirSync(board, { recursive: true })
    const bin = path.join(project, 'agent-bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'claude'), AGENT, { mode: 0o755 })
    process.env.PATH = [bin, '/usr/bin', '/bin'].join(path.delimiter)
    spawnSync('git', ['init', '-q', project])
    spawnSync('git', ['-C', project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
  })

  after(() => {
    process.env.PATH = held
    fs.rmSync(project, { recursive: true, force: true })
  })

  it('sets a board up as a job does', async () => {
    ok(await onBoard(['raw', 'init']))
    assert.ok(fs.existsSync(path.join(board, 'config.md')))
    ok(await onBoard(['raw', 'agent', 'use', 'claude-code']))
    ok(await onBoard(['raw', 'agent', 'set', 'model', 'opus']))
    ok(await onBoard(['raw', 'agent', 'set', 'model']))
    ok(await onBoard(['raw', 'agent', 'set', 'args', '--', '--verbose']))
    ok(await onBoard(['raw', 'agent', 'set', 'args']))
  })

  it('makes a card with the task’s number, keeps a retry to that card, and names what it refuses', async () => {
    const body = path.join(project, 'request.md')
    fs.writeFileSync(body, 'Two tiers.\n\n## Worth noting\n- Monthly leads.\n\n<!-- agent -->\n\n## Scope\n- Pricing.\n\n## Todo\n- [ ] Build it\n\n## Decided by the agent\n- Two.\n')
    const create = ['raw', 'create', '--title', 'Pricing', '--studio', 'coding', '--body-file', body, '--id', '2', '--json']
    for (let i = 0; i < 2; i++) {
      const made = await onBoard(create)
      ok(made)
      assert.equal(answerOf<{ id?: number }>(made)?.id, 2)
    }
    assert.ok(fs.existsSync(path.join(board, 'todo', '2-pricing.md')))
    refused(await onBoard([...create.slice(0, 8), '--id', '3', '--modules', 'nowhere', '--json']), /nowhere/)
  })

  it('creates a card with the preview choices sent by Runner', async () => {
    const create = ['raw', 'create', '--title', 'Article', '--studio', 'blog-post', '--json']
    ok(await onBoard([...create, '--id', '9', '--previews', 'article,article-outline']))
    assert.match(fs.readFileSync(path.join(board, 'todo', '9-article.md'), 'utf8'), /previews: \[article-outline, article\]/)
    ok(await onBoard([...create, '--id', '10', '--previews', '']))
    assert.match(fs.readFileSync(path.join(board, 'todo', '10-article.md'), 'utf8'), /previews: \[\]/)
    refused(await onBoard([...create, '--id', '11', '--previews', 'missing-agent']), /missing-agent/)
  })

  it('runs an agent through the bundled CLI and lists the result and usage', async () => {
    const started = Date.now()
    assert.equal(typeof finishes(await onBoard(['task', 'refine', '2', ...follow])).agentSession, 'string')

    const listed = answerOf<{ runs?: { sessionId: string; status?: string; startedAt?: number; result?: string; usage?: { input: number; cacheCreation: number; cacheRead: number; output: number }; costUsd?: number }[] }>(
      await onBoard(['run', 'list', '--card', '2', '--all', '--json']))
    const run = listed?.runs?.at(-1)
    assert.ok(run, 'no run was listed')
    assert.equal(typeof run.sessionId, 'string')
    assert.equal(run.status, 'done')
    assert.ok((run.startedAt ?? 0) >= started)
    assert.equal(run.result, 'Done.')
    assert.equal(run.usage?.output, 1)
    assert.ok(run.costUsd === undefined || typeof run.costUsd === 'number')
    ok(await onBoard(['run', 'list', '--all', '--json']))
    assert.notEqual((await onBoard(['run', 'stop', 'nobody'])).code, 0)
  })

  it('builds a card on its picked runtime, and leaves the delivery the Runner reads', async () => {
    const builder = { id: 'rt_builder', name: 'Task runtime', harness: 'claude-code', settings: { model: 'opus' } }
    ok(await onBoard(['raw', 'agent', 'picks', JSON.stringify({ builder })]))
    const ran = await runAkb(akb, ['task', 'implement', '2', '--board', board, ...follow], {
      cwd: project, board, env: { AI4KANBAN_EXECUTION: execution, AI4KANBAN_DELIVERY_PHASE: 'implement', COMPAT_IMPLEMENT: '1' },
    })
    ok(ran)
    const answer = answerOf<{ delivery?: { id?: string } }>(ran)
    const id = answer?.delivery?.id
    assert.equal(typeof id, 'string')
    const held = JSON.parse(fs.readFileSync(path.join(board, 'deliveries', `${id}.json`), 'utf8')) as { deliveryId?: string; cardId?: number; status?: string; steps?: { step?: string }[] }
    assert.equal(held.deliveryId, id)
    assert.equal(held.cardId, 2)
    assert.equal(typeof held.status, 'string')
    assert.ok(held.steps?.every((s) => typeof s.step === 'string'))
    const runs = await onBoard(['run', 'list', '--card', '2', '--all', '--json'])
    ok(runs)
    assert.ok(answerOf<{ runs: { runtime?: string; result?: string }[] }>(runs)?.runs.some(
      (run) => run.runtime !== builder.id && run.result === 'Done.',
    ))
  })

  it('implements on a task branch and archives the landed commit through the bundled CLI', async () => {
    if (!fs.existsSync(path.join(board, 'config.md'))) {
      ok(await onBoard(['raw', 'init']))
      ok(await onBoard(['raw', 'agent', 'use', 'claude-code']))
    }
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trim()
    }
    const base = git(project, 'rev-parse', 'HEAD')
    const branch = git(project, 'symbolic-ref', '--short', 'HEAD')
    ok(await onBoard(['raw', 'create', '--title', 'Managed build', '--studio', 'coding', '--id', '12', '--json']))
    const ran = await runAkb(akb, ['task', 'implement', '12', '--board', board, ...follow], {
      cwd: project, board, env: { AI4KANBAN_EXECUTION: execution, AI4KANBAN_DELIVERY_PHASE: 'implement', COMPAT_IMPLEMENT: '1' },
    })
    ok(ran)
    const id = answerOf<{ delivery?: { id: string } }>(ran)?.delivery?.id
    assert.ok(id)
    const deliveryFile = path.join(board, 'deliveries', `${id}.json`)
    const saved = JSON.parse(fs.readFileSync(deliveryFile, 'utf8'))
    assert.equal(saved.worktree, path.join('.akb', 'worktrees', id, 'work'))
    assert.equal(saved.base, base)
    assert.equal(saved.branch, `akb/${id}`)
    assert.equal(saved.targetBranch, branch)
    const work = path.join(project, saved.worktree)
    const commit = git(work, 'rev-parse', 'HEAD')
    assert.notEqual(commit, base)
    assert.equal(git(project, 'rev-parse', 'HEAD'), base)
    assert.equal(fs.readFileSync(path.join(work, 'managed.txt'), 'utf8'), 'Saved implementation')
    const landEnv = { cwd: project, board, env: { AI4KANBAN_DELIVERY_PHASE: 'land' } }
    const verified = await runAkb(akb, ['delivery', 'reconcile', '12', '--board', board, '--json'], landEnv)
    ok(verified)
    assert.equal(answerOf<{ kind: string }>(verified)?.kind, 'resumable')
    git(project, 'merge', '--ff-only', saved.branch)
    ok(await runAkb(akb, ['task', 'archive', '12', '--board', board, '--json'], landEnv))
    const landed = JSON.parse(fs.readFileSync(deliveryFile, 'utf8'))
    assert.equal(landed.landing.commit, commit)
    assert.equal(landed.targetBranch, branch)
  })

  it('takes every other verb a job sends', async () => {
    refused(await runAkb(akb, ['raw', 'delivery', 'resume', 'gone', '--json'], { cwd: project, board }), /no delivery/)
    refused(await onBoard(['raw', 'delivery', 'cancel', 'gone', '--json']), /no delivery/)
    refused(await onBoard(['raw', 'agent', 'run', 'coding', 'nobody', ...follow]), /Studio roles no longer run on their own/)
  })
})
