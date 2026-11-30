import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test as it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { tryLock } from '../../cli/src/lib/lock'
import { projectStateDir } from '../../cli/src/lib/machine/project'
import { withSyncLock } from '../../cli/src/lib/shared/board-conflicts'
import { landArchiveMarker, readLandArchiveOwner, writeLandArchiveOwner } from '../../cli/src/lib/shared/land-archives'
import { encodeStudioZip, sha256Bytes, studioFilesSha256 } from '../../cli/src/lib/shared/studio-package'
import type { ArchiveCompletion, ArchiveCompletionReceipt } from '../../cli/src/lib/shared/delivery-evidence'
import { readRemoval, writeRemoval } from '../../cli/src/lib/cloud/task-operation'
import { unsent } from '../src/cache'
import { runnerHome } from '../src/home'
import { keptBoard, openTaskFolder, pull, pullChanges, pushBoard, type Pushed } from '../src/task-folder'
import { FakeCloud, writeFakeSession } from './fake-cloud'

const MACHINE = '44444444-4444-4444-8444-444444444444'
const ACTIVE = 'todo/1-work.md'
const task = (number: number) => `task_${number}`
const archive = (number: number) => `.archive/${number}-done.md`
const manifest = (number: number) => `assets/${task(number)}.json`
const confirmed = (cards: ArchiveCompletion[]): ArchiveCompletionReceipt[] => cards.map(({ task }) => ({ task, status: 'confirmed' }))
const preview = (number: number) => `.assets/${number}/note.txt`
const body = (number: number) => `---\ntitle: Done ${number}\narchived: 2026-11-19\nstudio: coding\n---\n\nDelivered.\n\n## Result\n\n<Asset src="${preview(number)}" />\n`

type Step = 'first' | 'idle' | 'edit'
async function syncInProcess(dir: string, steps: Step[]): Promise<Pushed[]> {
  const ws = keptBoard(dir)!
  const trials: Pushed[] = []
  for (const step of steps) {
    if (step === 'edit') fs.appendFileSync(path.join(ws.board, ACTIVE), '\nActive edit.\n')
    trials.push(await pushBoard(ws, MACHINE, step === 'first' ? undefined : step === 'edit' ? [ACTIVE] : []))
  }
  return trials
}

async function runSync(dir: string, ...steps: Step[]): Promise<Pushed[]> {
  const { stdout } = await promisify(execFile)(process.execPath,
    [fileURLToPath(import.meta.url), '--sync-archives', dir, ...steps], { timeout: 90_000 })
  return JSON.parse(stdout)
}

async function editUnderLockInChild(board: string, relFile: string, content: string): Promise<void> {
  await promisify(execFile)(process.execPath,
    [fileURLToPath(import.meta.url), '--lock-edit', board, relFile, content], { timeout: 15_000 })
}

function within<T>(promise: Promise<T>, label: string, ms = 10_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms).unref()),
  ])
}

async function fixture(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-archive-sync-')))
  const cloud = new FakeCloud()
  t.after(async () => { await cloud.stop(); fs.rmSync(dir, { recursive: true, force: true }) })
  process.env.AI4KANBAN_HOME = process.env.WILDCRANE_HOME = path.join(dir, 'runner-home')
  writeFakeSession(runnerHome())
  await cloud.start()
  cloud.put({ [ACTIVE]: '---\ntitle: Work\n---\n\nIn progress.\n' })
  assert.ok((await pull(openTaskFolder({ task: 'task_1', project: 'prj_1', number: 1 }, dir), MACHINE)).ok)
  const ws = keptBoard(dir)!
  const base = () => JSON.parse(fs.readFileSync(path.join(dir, '.akb', 'base.json'), 'utf8')) as {
    head_seq: number
    archiveReceipts?: Record<string, Omit<ArchiveCompletion, 'task'> & ArchiveCompletionReceipt>
    pendingArchives?: Record<string, string>
  }

  const assetPath = (number: number) => path.join(projectStateDir(ws.board), preview(number).slice(1))
  const seed = async (start: number, count: number) => {
    const files: Record<string, string> = {}
    const bytes = 'Archived attachment'
    const hash = crypto.createHash('sha256').update(bytes).digest('hex')
    const save = (file: string, data: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, data)
    }
    for (let number = start; number < start + count; number++) {
      const artifact = `art_${number}`
      const ref = { artifact, version: 1 }
      const archived = archive(number)
      const content = body(number)
      files[archived] = content
      files[manifest(number)] = JSON.stringify({ [preview(number)]: ref })
      cloud.task.artifacts.set(artifact, [Buffer.from(bytes)])
      save(assetPath(number), bytes)
      save(path.join(ws.board, '.sync', `${task(number)}.json`), JSON.stringify({
        task: task(number), number, assets: { [preview(number)]: { ...ref, hash, kind: 'asset' } },
      }))

    }
    cloud.put(files)
    assert.ok((await pullChanges(ws)).ok)
  }
  const batches: ArchiveCompletion[][] = []
  cloud.completeArchives = ({ cards }) => { batches.push(cards); return { receipts: confirmed(cards) } }
  const acked = () => Object.fromEntries(Object.entries(base().archiveReceipts ?? {}).filter(([, receipt]) => receipt.status === 'confirmed'))
  return { dir, ws, cloud, seed, base, acked, batches, assetPath }
}

if (process.argv[2] === '--sync-archives') {
  const [dir, ...steps] = process.argv.slice(3)
  process.stdout.write(JSON.stringify(await syncInProcess(dir!, steps as Step[])))
} else if (process.argv[2] === '--lock-edit') {
  const [board, relFile, content] = process.argv.slice(3)
  await withSyncLock(board!, async () => {
    const target = path.join(board!, relFile!)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content!)
  })
} else {
  for (const count of [300, 3000]) {
    it(`skips acknowledged archive versions after restarting with ${count} archived cards (#974)`, async (t) => {
      const { dir, cloud, seed, base, acked, batches } = await fixture(t)
      await seed(10, count)
      assert.equal(base().archiveReceipts, undefined)

      const interrupted = count === 300
      if (interrupted) cloud.completeArchives = ({ cards }) => {
        batches.push(cards)
        return batches.length === 1 ? { receipts: [{ task: cards[0].task, status: 'pending', code: 'conflict', message: 'The job is active.' }, ...confirmed(cards.slice(1))] } : null
      }
      const [initial] = await runSync(dir, 'first')
      assert.equal(initial!.ok, !interrupted)
      if (!initial!.ok) assert.equal(initial!.code, 'service_unavailable')
      assert.deepEqual(batches.map(batch => batch.length), Array(interrupted ? 2 : count / 100).fill(100))
      for (const card of batches.flat()) {
        const number = Number(card.task.slice('task_'.length))
        assert.deepEqual(card, { task: task(number), path: archive(number), seq: cloud.head, assets_seq: cloud.head })
      }

      if (interrupted) {
        const checked = Object.keys(acked())
        const pending = Object.keys(base().pendingArchives ?? {})
        assert.equal(checked.length, 99)
        assert.deepEqual(new Set(checked), new Set(batches[0]!.slice(1).map(card => card.task)))
        assert.deepEqual(new Set(pending), new Set(Array.from({ length: count }, (_, i) => task(10 + i)).filter(id => !checked.includes(id))))
        batches.length = 0
        cloud.completeArchives = ({ cards }) => { batches.push(cards); return { receipts: confirmed(cards) } }
        const [resumed] = await runSync(dir, 'first')
        assert.ok(resumed!.ok)
        assert.deepEqual(batches.map(batch => batch.length), [100, 100, 1])
        assert.deepEqual(new Set(batches.flat().map(card => card.task)), new Set(pending))
      }

      assert.equal(Object.keys(acked()).length, count)
      assert.deepEqual(base().pendingArchives, {})
      batches.length = 0
      const restarted = await runSync(dir, 'first', 'idle', 'edit')
      assert.deepEqual(restarted, [false, false, true].map(changed => ({ ok: true, changed })))
      assert.deepEqual(batches, [])
      assert.match(cloud.file(ACTIVE)!, /Active edit/)
    })
  }

  it('advances past a replayed deletion while preserving the stale archive bytes', async (t) => {
    const { dir, ws, cloud, seed, base } = await fixture(t)
    await seed(10, 1)
    const beforeDelete = base().head_seq
    cloud.put({ [archive(10)]: null })
    assert.ok((await pullChanges(ws)).ok)
    const file = path.join(ws.board, archive(10))
    const stale = body(10) + '\nLocal notes.\n'
    fs.writeFileSync(file, stale)
    fs.writeFileSync(path.join(dir, '.akb', 'base.json'), JSON.stringify({ ...base(), head_seq: beforeDelete }))
    cloud.put({ [ACTIVE]: '---\ntitle: Updated\n---\n' })
    assert.ok((await pullChanges(ws)).ok)
    assert.equal(base().head_seq, cloud.head)
    assert.equal(fs.existsSync(file), false)
    const hash = crypto.createHash('sha256').update(stale).digest('hex')
    assert.equal(fs.readFileSync(path.join(ws.board, '.sync', 'retired-archives', String(cloud.head - 1), hash, archive(10)), 'utf8'), stale)
    assert.ok((await pushBoard(ws, MACHINE)).ok)
    assert.equal(cloud.file(archive(10)), null)
  })

  it('lets another process take the board lock while the remote read is pending', async (t) => {
    const { ws, cloud, base } = await fixture(t)
    let requested!: () => void
    let respond!: () => void
    const requestedRead = new Promise<void>(resolve => { requested = resolve })
    const response = new Promise<void>(resolve => { respond = resolve })
    cloud.put({ [ACTIVE]: '---\ntitle: Updated\n---\n' })
    cloud.service = async (method, url) => {
      if (method !== 'GET' || !url.pathname.endsWith('/board')) return
      requested()
      await response
    }
    const pending = pullChanges(ws)
    await requestedRead
    try {
      const unlock = tryLock(path.join(projectStateDir(ws.board), 'board-sync.lock'))
      assert.ok(unlock)
      unlock()
    } finally { respond() }
    assert.ok((await pending).ok)
    assert.equal(base().head_seq, cloud.head)
  })

  it('checks only synced new versions and removes records for restored, deleted and rejected archives (#974)', async (t) => {
    const { dir, ws, cloud, seed, base, acked, batches, assetPath } = await fixture(t)
    await seed(10, 5)
    assert.ok((await runSync(dir, 'first'))[0]!.ok)
    const checked = acked()
    batches.length = 0

    fs.appendFileSync(path.join(ws.board, archive(10)), '\nBody changed.\n')
    fs.writeFileSync(assetPath(11), 'Attachment changed.')
    await seed(15, 1)
    cloud.serviceUnavailableUploads = true
    const [failed] = await runSync(dir, 'first')
    assert.equal(failed!.ok, false)
    assert.deepEqual(batches.flat().map(card => card.task).sort(), [task(10), task(15)])
    assert.deepEqual(acked()[task(11)], checked[task(11)])
    assert.deepEqual(cloud.task.artifacts.get('art_11'), [Buffer.from('Archived attachment')])
    const updated = acked()
    assert.notEqual(updated[task(10)]!.seq, checked[task(10)]!.seq)
    assert.equal(updated[task(10)]!.assets_seq, checked[task(10)]!.assets_seq)

    batches.length = 0
    cloud.serviceUnavailableUploads = false
    const [retried] = await runSync(dir, 'first')
    assert.ok(retried!.ok)
    assert.deepEqual(batches.flat().map(card => card.task), [task(11)])
    const attachment = acked()[task(11)]!
    assert.notEqual(attachment.assets_seq, checked[task(11)]!.assets_seq)
    assert.equal(attachment.seq, checked[task(11)]!.seq)
    assert.equal(cloud.task.artifacts.get('art_11')?.at(-1)?.toString(), 'Attachment changed.')

    cloud.put({ [archive(12)]: null, 'todo/12-done.md': body(12).replace('archived:', 'restored:'),
      [archive(13)]: null, [archive(14)]: body(14).replace('archived:', 'rejected: true\narchived:') })
    assert.ok((await pullChanges(ws)).ok)
    for (const number of [12, 13, 14]) assert.equal(acked()[task(number)], undefined)
    batches.length = 0
    await runSync(dir, 'first')
    assert.deepEqual(batches, [])
  })

  it('retains explicit archive rejections and retries only pending or changed versions', async (t) => {
    const { dir, cloud, seed, base, batches, ws } = await fixture(t)
    await seed(10, 4)
    cloud.completeArchives = ({ cards }) => {
      batches.push(cards)
      return { receipts: [
        { task: task(10), status: 'confirmed' },
        { task: task(11), status: 'rejected', code: 'conflict', message: 'Finish the agreed review plan before archiving.' },
        { task: task(12), status: 'pending', code: 'conflict', message: 'Finish the active job before archiving.' },
      ] }
    }
    const [first] = await runSync(dir, 'first')
    assert.equal(first!.ok, false)
    if (!first!.ok) assert.match(first!.tasks![task(11)]!.error, /agreed review plan/)
    const receipts = base().archiveReceipts!
    assert.deepEqual([10, 11, 12, 13].map(n => receipts[task(n)]!.status), ['confirmed', 'rejected', 'pending', 'pending'])
    const missing = receipts[task(13)]!
    assert.equal(missing.status === 'pending' && missing.code, 'invalid_response')
    batches.length = 0
    cloud.completeArchives = ({ cards }) => { batches.push(cards); return { receipts: confirmed(cards) } }
    fs.appendFileSync(path.join(ws.board, archive(11)), '\nReview completed.\n')
    assert.ok((await runSync(dir, 'first'))[0]!.ok)
    assert.deepEqual(batches.flat().map(card => card.task).sort(), [task(11), task(12), task(13)])
  })

  it('persists queued removals, confirms a lost response once and leaves a refused card in place', async (t) => {
    const { dir, cloud, ws } = await fixture(t)
    const attempted: string[] = []
    const same = { reason: 'Superseded', discard: true }
    writeRemoval(ws.board, task(1), { ...same, status: 'pending' })
    cloud.cancelTask = (id, body) => {
      attempted.push(id)
      assert.deepEqual(body, same)
      if (cloud.taskStatus[id] === 'cancelled' || cloud.taskStatus[id] === 'done') {
        return { status: 409, value: { error: { code: 'conflict', message: 'This task has finished.' } } }
      }
      cloud.taskStatus[id] = 'cancelled'
      cloud.taskCancelReasons[id] = body.reason!
      return { status: 503, value: { error: { code: 'service_unavailable', message: 'The response was interrupted.' } } }
    }
    const [first] = await runSync(dir, 'first')
    assert.equal(first!.ok, false)
    assert.deepEqual(readRemoval(ws.board, task(1)), { ...same, status: 'pending', code: 'service_unavailable', message: 'The response was interrupted.' })
    assert.ok((await runSync(dir, 'first', 'idle')).every(result => result.ok))
    assert.deepEqual(readRemoval(ws.board, task(1)), { ...same, status: 'confirmed' })
    assert.deepEqual(attempted, [task(1), task(1)])

    cloud.taskStatus[task(1)] = 'done'
    writeRemoval(ws.board, task(1), { ...same, status: 'pending' })
    const [rejected, idle] = await runSync(dir, 'first', 'idle')
    assert.equal(rejected!.ok, false)
    assert.equal(idle!.ok, true)
    assert.deepEqual(readRemoval(ws.board, task(1)), { ...same, status: 'rejected', code: 'conflict', message: 'This task has finished.' })
    assert.ok(fs.existsSync(path.join(ws.board, ACTIVE)))
    assert.equal(attempted.length, 3)
  })

  it('keeps the removal pending locally if the project changes during the Cloud request', async (t) => {
    const { dir, cloud, ws } = await fixture(t)
    const pending = { reason: 'Superseded', discard: true, status: 'pending' as const }
    writeRemoval(ws.board, task(1), pending)
    cloud.service = async (method, url) => {
      if (method !== 'POST' || url.pathname !== '/v1/tasks/task_1/cancel') return
      await withSyncLock(ws.board, async () => {
        fs.writeFileSync(path.join(dir, '.akb', 'base.json'), JSON.stringify({ layout: 'workspace', project: 'prj_2', head_seq: 1, files: {} }))
      })
      return { id: task(1), status: 'cancelled' }
    }
    await pushBoard(ws, MACHINE)
    assert.deepEqual(readRemoval(ws.board, task(1)), pending)
  })

  it('keeps a newer Land archive owner when the previous status check returns', async (t) => {
    const { ws, cloud, seed, batches } = await fixture(t)
    await seed(10, 1)
    const marker = landArchiveMarker(ws.board, task(10))
    const newer = { job: 'new-land', number: 10 }
    writeLandArchiveOwner(marker, { job: 'old-land', number: 10 })
    cloud.taskStatus[task(10)] = 'done'
    cloud.service = async (method, url) => {
      if (method === 'GET' && url.pathname === '/v1/tasks/task_10') {
        await withSyncLock(ws.board, async () => writeLandArchiveOwner(marker, newer))
      }
    }
    assert.ok((await pushBoard(ws, MACHINE)).ok)
    assert.deepEqual(readLandArchiveOwner(marker), newer)
    assert.deepEqual(batches, [])
  })

  it('skips 300 confirmed archive receipts alongside an old archive deletion across two pulls', async (t) => {
    const { dir, ws, cloud, base, acked } = await fixture(t)
    const count = 300
    const initial: Record<string, string> = {}
    const bytes = 'Archived attachment'
    const hash = crypto.createHash('sha256').update(bytes).digest('hex')
    for (let number = 10; number < 10 + count; number++) {
      initial[`todo/${number}-done.md`] = `---\ntitle: Done ${number}\nstudio: coding\n---\n\nIn progress.\n`
      const artifact = `art_${number}`
      cloud.task.artifacts.set(artifact, [Buffer.from(bytes)])
      const syncFile = path.join(ws.board, '.sync', `${task(number)}.json`)
      fs.mkdirSync(path.dirname(syncFile), { recursive: true })
      fs.writeFileSync(syncFile, JSON.stringify({
        task: task(number), number, assets: { [preview(number)]: { artifact, version: 1, hash, kind: 'asset' } },
      }))
      const asset = path.join(projectStateDir(ws.board), preview(number).slice(1))
      fs.mkdirSync(path.dirname(asset), { recursive: true })
      fs.writeFileSync(asset, bytes)
    }
    const oldNumber = 10 + count
    initial[archive(oldNumber)] = body(oldNumber)
    cloud.put(initial)
    assert.ok((await pullChanges(ws)).ok)
    const beforeBatch = base().head_seq

    // Archive all 300 cards and delete the old archive card in the same Cloud batch.
    const batch: Record<string, string | null> = { [archive(oldNumber)]: null }
    for (let number = 10; number < 10 + count; number++) {
      batch[`todo/${number}-done.md`] = null
      batch[archive(number)] = body(number)
      batch[manifest(number)] = JSON.stringify({ [preview(number)]: { artifact: `art_${number}`, version: 1 } })
      cloud.taskStatus[task(number)] = 'done'
    }
    cloud.put(batch)
    assert.ok((await pullChanges(ws)).ok)
    assert.equal(Object.keys(acked()).length, count)

    // Leave a stale local copy of the deleted old archive and rewind the cursor to replay the whole batch.
    const stalePath = path.join(ws.board, archive(oldNumber))
    const staleBytes = body(oldNumber) + '\nStale local notes.\n'
    fs.writeFileSync(stalePath, staleBytes)
    fs.writeFileSync(path.join(dir, '.akb', 'base.json'), JSON.stringify({ ...base(), head_seq: beforeBatch }))

    const beforeLog = cloud.log.length
    assert.ok((await pullChanges(ws)).ok)
    assert.equal(base().head_seq, cloud.head)
    assert.equal(fs.existsSync(stalePath), false)
    const staleHash = crypto.createHash('sha256').update(staleBytes).digest('hex')
    assert.equal(fs.readFileSync(path.join(ws.board, '.sync', 'retired-archives', String(cloud.head), staleHash, archive(oldNumber)), 'utf8'), staleBytes)
    assert.equal(cloud.log.slice(beforeLog).filter(line => line.startsWith('GET /v1/tasks/')).length, 0)

    const secondLog = cloud.log.length
    assert.ok((await pullChanges(ws)).ok)
    assert.equal(base().head_seq, cloud.head)
    assert.equal(cloud.log.slice(secondLog).filter(line => line.startsWith('GET /v1/tasks/')).length, 0)
    assert.deepEqual(cloud.log.slice(secondLog), [`GET /v1/projects/prj_1/board`])
  })

  it('retains an unconfirmed pulled archive receipt and retries after cursor advancement', async (t) => {
    const { ws, cloud, base } = await fixture(t)
    const todo = 'todo/20-done.md'
    cloud.put({ [todo]: '---\ntitle: Done 20\nstudio: coding\n---\n\nWorking.\n' })
    assert.ok((await pullChanges(ws)).ok)
    fs.mkdirSync(path.join(ws.board, '.sync'), { recursive: true })
    fs.writeFileSync(path.join(ws.board, '.sync', `${task(20)}.json`), JSON.stringify({ task: task(20), number: 20, assets: {} }))

    cloud.taskStatus[task(20)] = 'down'
    cloud.put({ [todo]: null, [archive(20)]: body(20) })
    assert.ok((await pullChanges(ws)).ok)
    assert.equal(base().head_seq, cloud.head)
    assert.equal(base().pendingArchives?.[task(20)], archive(20))
    assert.equal(base().archiveReceipts?.[task(20)]?.status, 'pending')

    // Cursor already advanced to cloud.head; a subsequent pull still retries and confirms it.
    cloud.taskStatus[task(20)] = 'done'
    const beforeRetry = cloud.log.length
    assert.ok((await pullChanges(ws)).ok)
    assert.equal(cloud.log.slice(beforeRetry).filter(line => line === `GET /v1/tasks/${task(20)}`).length, 1)
    assert.equal(base().archiveReceipts?.[task(20)]?.status, 'confirmed')
    assert.equal(base().pendingArchives?.[task(20)], undefined)

    const afterConfirmed = cloud.log.length
    assert.ok((await pullChanges(ws)).ok)
    assert.equal(cloud.log.slice(afterConfirmed).filter(line => line === `GET /v1/tasks/${task(20)}`).length, 0)
  })

  it('keeps board-sync.lock free during attachment download, studio download and commit while preserving concurrent edits', async (t) => {
    const { dir, ws, cloud, base } = await fixture(t)
    const taskWs = openTaskFolder({ task: 'task_1', project: 'prj_1', number: 1, studio: 'wf_own' }, dir)

    // 1. Slow attachment download during pull
    cloud.types.set('art_hero', 'image')
    cloud.task.artifacts.set('art_hero', [Buffer.from('hero-v1'), Buffer.from('hero-v2')])
    cloud.put({
      [ACTIVE]: '---\ntitle: Work\n---\n\n<Asset src="hero.png" />\n',
      [manifest(1)]: JSON.stringify({ 'hero.png': { artifact: 'art_hero', version: 1 } }),
    })
    assert.ok((await pull(taskWs, MACHINE)).ok)
    assert.equal(fs.readFileSync(path.join(ws.board, 'todo/hero.png'), 'utf8'), 'hero-v1')

    cloud.put({ [manifest(1)]: JSON.stringify({ 'hero.png': { artifact: 'art_hero', version: 2 } }) })
    let hitAsset!: () => void
    let releaseAsset!: () => void
    const assetStarted = new Promise<void>(r => { hitAsset = r })
    const assetGate = new Promise<void>(r => { releaseAsset = r })
    cloud.service = async (method, url) => {
      if (method === 'GET' && url.pathname.includes('/v1/artifacts/art_hero/versions/2')) {
        hitAsset()
        await assetGate
      }
    }
    const pullingAsset = pull(taskWs, MACHINE)
    const earlyAsset = await within(Promise.race([assetStarted.then(() => null), pullingAsset]), 'asset download request')
    assert.equal(earlyAsset, null, `pull finished before asset download: ${JSON.stringify(earlyAsset)} log=${JSON.stringify(cloud.log.slice(-10))}`)
    const cardEditDuringAsset = '---\ntitle: Work\n---\n\nEdited by second process while downloading asset.\n<Asset src="hero.png" />\n'
    try {
      await within(editUnderLockInChild(ws.board, ACTIVE, cardEditDuringAsset), 'child card edit during asset download')
      await within(editUnderLockInChild(ws.board, 'todo/hero.png', 'local-concurrent-hero'), 'child asset edit during asset download')
    } finally { releaseAsset() }
    assert.ok((await within(pullingAsset, 'pullingAsset completion')).ok)
    assert.equal(fs.readFileSync(path.join(ws.board, ACTIVE), 'utf8'), cardEditDuringAsset)
    assert.equal(fs.readFileSync(path.join(ws.board, 'todo/hero.png'), 'utf8'), 'local-concurrent-hero')

    // 2. Slow Studio download during pull
    const studioFiles = { 'STUDIO.md': '---\nname: Coding\n---\n\nFollow rules.\n' }
    const { zip } = encodeStudioZip(studioFiles)
    const studioPkg = {
      version: 2,
      filesSha256: await studioFilesSha256(studioFiles),
      zipSha256: await sha256Bytes(zip),
      zipBytes: zip.length,
      downloadUrl: '/v1/tasks/task_1/studio/versions/2/package',
    }
    let hitStudio!: () => void
    let releaseStudio!: () => void
    const studioStarted = new Promise<void>(r => { hitStudio = r })
    const studioGate = new Promise<void>(r => { releaseStudio = r })
    cloud.service = async (method, url) => {
      if (method === 'GET' && url.pathname === '/v1/tasks/task_1/studio') {
        hitStudio()
        await studioGate
        return { studio: 'wf_own', version: 2, package: studioPkg }
      }
      if (method === 'GET' && url.pathname === studioPkg.downloadUrl) return Buffer.from(zip)
    }
    const studioWs = openTaskFolder({ task: 'task_1', project: 'prj_1', number: 1, studio: 'wf_own' }, dir)
    const pullingStudio = pull(studioWs, MACHINE)
    await within(studioStarted, 'studio download request')
    const cardEditDuringStudio = '---\ntitle: Work\n---\n\nEdited by second process while downloading studio.\n<Asset src="hero.png" />\n'
    try {
      await within(editUnderLockInChild(ws.board, ACTIVE, cardEditDuringStudio), 'child card edit during studio download')
    } finally { releaseStudio() }
    assert.ok((await within(pullingStudio, 'pullingStudio completion')).ok)
    assert.equal(fs.readFileSync(path.join(ws.board, ACTIVE), 'utf8'), cardEditDuringStudio)
    cloud.service = undefined

    // 3. Slow push commit + concurrent local edit + out-of-order base seq protection
    assert.ok((await pushBoard(ws, MACHINE)).ok)
    const firstEdit = '---\ntitle: Work\n---\n\nFirst edit.\n<Asset src="hero.png" />\n'
    const secondEdit = '---\ntitle: Work\n---\n\nSecond edit while commit in flight.\n<Asset src="hero.png" />\n'
    fs.writeFileSync(path.join(ws.board, ACTIVE), firstEdit)
    let hitCommit!: () => void
    let releaseCommit!: () => void
    const commitStarted = new Promise<void>(r => { hitCommit = r })
    const commitGate = new Promise<void>(r => { releaseCommit = r })
    cloud.service = async (method, url) => {
      if (method === 'POST' && url.pathname.endsWith('/board/commits')) {
        hitCommit()
        await commitGate
      }
    }
    const pushing = pushBoard(ws, MACHINE, [ACTIVE])
    await within(commitStarted, 'commit request')
    try {
      await within(editUnderLockInChild(ws.board, ACTIVE, secondEdit), 'child card edit during commit')
    } finally { releaseCommit() }
    const pushed = await within(pushing, 'pushing completion')
    assert.equal(pushed.ok, true)
    assert.equal(fs.readFileSync(path.join(ws.board, ACTIVE), 'utf8'), secondEdit)
    assert.equal(unsent(dir), true)
    cloud.service = undefined
    assert.ok((await pushBoard(ws, MACHINE, [ACTIVE])).ok)
    assert.equal(cloud.file(ACTIVE), secondEdit)

    // Out-of-order commit writeback: a newer base.json seq written before a slow commit returns is preserved.
    const slowEdit = '---\ntitle: Work\n---\n\nSlow commit edit.\n<Asset src="hero.png" />\n'
    fs.writeFileSync(path.join(ws.board, ACTIVE), slowEdit)
    let hitSlowCommit!: () => void
    let releaseSlowCommit!: () => void
    const slowStarted = new Promise<void>(r => { hitSlowCommit = r })
    const slowGate = new Promise<void>(r => { releaseSlowCommit = r })
    cloud.service = async (method, url) => {
      if (method === 'POST' && url.pathname.endsWith('/board/commits')) {
        hitSlowCommit()
        await slowGate
      }
    }
    const slowPush = pushBoard(ws, MACHINE, [ACTIVE])
    await within(slowStarted, 'slow commit request')
    const newerSeq = cloud.head + 5
    const newerContent = '---\ntitle: Work\n---\n\nNewer seq already recorded.\n<Asset src="hero.png" />\n'
    try {
      await withSyncLock(ws.board, async () => {
        const currentBase = JSON.parse(fs.readFileSync(path.join(dir, '.akb', 'base.json'), 'utf8'))
        currentBase.files[`projects/prj_1/${ACTIVE}`] = { seq: newerSeq, content: newerContent }
        fs.writeFileSync(path.join(dir, '.akb', 'base.json'), JSON.stringify(currentBase))
        fs.writeFileSync(path.join(ws.board, ACTIVE), newerContent)
      })
    } finally { releaseSlowCommit() }
    assert.ok((await slowPush).ok)
    const afterBase = JSON.parse(fs.readFileSync(path.join(dir, '.akb', 'base.json'), 'utf8'))
    assert.equal(afterBase.files[`projects/prj_1/${ACTIVE}`].seq, newerSeq)
    assert.equal(afterBase.files[`projects/prj_1/${ACTIVE}`].content, newerContent)
    assert.equal(fs.readFileSync(path.join(ws.board, ACTIVE), 'utf8'), newerContent)
    cloud.service = undefined
  })

  it('keeps board-sync.lock free during orphan lookups and archive completion checks', async (t) => {
    const { dir, ws, cloud, seed, base } = await fixture(t)
    fs.mkdirSync(path.join(ws.board, '.sync'), { recursive: true })
    fs.writeFileSync(path.join(ws.board, '.sync', 'task_999.json'), JSON.stringify({ task: 'task_999', number: 999, assets: {} }))
    cloud.taskStatus.task_999 = 'gone'
    let hitOrphan!: () => void
    let releaseOrphan!: () => void
    const orphanStarted = new Promise<void>(r => { hitOrphan = r })
    const orphanGate = new Promise<void>(r => { releaseOrphan = r })
    cloud.service = async (method, url) => {
      if (method === 'GET' && url.pathname === '/v1/tasks/task_999') {
        hitOrphan()
        await orphanGate
      }
    }
    const pulling = pullChanges(ws)
    await orphanStarted
    try {
      const unlock = tryLock(path.join(projectStateDir(ws.board), 'board-sync.lock'))
      assert.ok(unlock, 'board-sync.lock should not be held during cleanRecords orphan check')
      unlock()
    } finally { releaseOrphan() }
    assert.ok((await pulling).ok)
    cloud.service = undefined

    // Archive completion outside lock: stale receipt is ignored if archive seq advanced concurrently.
    await seed(30, 1)
    let hitArchive!: () => void
    let releaseArchive!: () => void
    const archiveStarted = new Promise<void>(r => { hitArchive = r })
    const archiveGate = new Promise<void>(r => { releaseArchive = r })
    cloud.service = async (method, url) => {
      if (method === 'POST' && url.pathname.endsWith('/archive-completions')) {
        hitArchive()
        await archiveGate
      }
    }
    const pushing = pushBoard(ws, MACHINE)
    await archiveStarted
    const advancedSeq = cloud.head + 3
    try {
      await withSyncLock(ws.board, async () => {
        const currentBase = JSON.parse(fs.readFileSync(path.join(dir, '.akb', 'base.json'), 'utf8'))
        currentBase.files[`projects/prj_1/${archive(30)}`].seq = advancedSeq
        fs.writeFileSync(path.join(dir, '.akb', 'base.json'), JSON.stringify(currentBase))
      })
    } finally { releaseArchive() }
    assert.ok((await pushing).ok)
    assert.equal(base().archiveReceipts?.[task(30)], undefined)
    cloud.service = undefined
  })
}
