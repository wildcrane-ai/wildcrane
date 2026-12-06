import fs from 'node:fs'
import path from 'node:path'
import { KANBAN, REPO_ROOT } from '../paths'
import type { DeliveryStart } from '../agent/commit-mode'
import { connectionStopped } from '../agent/connection-process'
import { checkoutAt, commonGitDir, containsCommit, PROJECT_CHECKOUT, verifiedWorkspace } from '../agent/delivery-workspace'
import { readStore } from '../agent/store'
import { isCodingStudio } from '../shared/board-files'
import { hasLiveCodexExecution } from '../agent/harnesses/codex/verify'
import { processesStopped, runMark } from '../agent/stop'
import type { DeliveryRecord, RunRefusal } from '../agent/types'
import { currentBranch, git, headCommit } from '../agent/worktree'

const managedWorkspace = (id: string) => path.join('.akb', 'worktrees', id, 'work')

export function prepareCodingWorkspace(start: DeliveryStart, isolated: boolean): { start: DeliveryStart } | RunRefusal {
  const worktree = managedWorkspace(start.deliveryId)
  const work = path.join(REPO_ROOT, worktree)
  if (checkoutAt(REPO_ROOT)) {
    const base = headCommit() ?? undefined
    const targetBranch = currentBranch()
    if (!targetBranch) return { error: 'Check out the target branch before starting implementation.' }
    if (!base || !isolated) return { start: { ...start, worktree: PROJECT_CHECKOUT, branch: targetBranch, targetBranch, base } }
    const branch = `akb/${start.deliveryId}`
    fs.mkdirSync(path.dirname(work), { recursive: true })
    if (git(['worktree', 'add', '-b', branch, work, base]) === null) {
      return { error: `Could not create the implementation worktree at ${work}.` }
    }
    return { start: { ...start, worktree, branch, targetBranch, base } }
  }

  const ignored = new Set(['.akb', '.git', 'node_modules', '.venv', 'dist', 'build'])
  const options: fs.CopySyncOptions = { recursive: true, verbatimSymlinks: true,
    filter: source => source !== KANBAN && !ignored.has(path.basename(source)) }
  const baseline = path.join(path.dirname(work), 'base')
  fs.mkdirSync(baseline, { recursive: true })
  for (const name of fs.readdirSync(REPO_ROOT).filter(name => !ignored.has(name))) {
    fs.cpSync(path.join(REPO_ROOT, name), path.join(baseline, name), options)
  }
  fs.cpSync(baseline, work, options)
  return { start: { ...start, worktree } }
}

const entryAt = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })
const inside = (dir: string, file: string) => file === dir || file.startsWith(dir + path.sep)

function requireCleanup(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}

function directory(dir: string): boolean {
  const stat = entryAt(dir)
  if (!stat) return false
  requireCleanup(stat.isDirectory() && fs.realpathSync(dir) === dir, `The directory is not at its recorded path: ${dir}.`)
  return true
}

function removeEmpty(dir: string): void {
  if (!directory(dir)) return
  try { fs.rmdirSync(dir) }
  catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

function gitOutput(args: string[], cwd: string): string {
  const result = git(args, cwd)
  requireCleanup(result !== null, `Git ${args[0]} failed.`)
  return result
}

function gitRefs(cwd: string) {
  return new Map(gitOutput(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads/'], cwd)
    .trimEnd().split('\n').filter(Boolean).map(line => {
      const [ref, commit, alias] = line.split('\0')
      return [ref!, { commit: commit!, alias }]
    }))
}

function gitWorktrees(cwd: string) {
  return gitOutput(['worktree', 'list', '--porcelain', '-z'], cwd).split('\0\0').filter(Boolean).map(block => {
    const [tree, head, branch] = block.split('\0')
    return {
      dir: tree?.startsWith('worktree ') ? path.resolve(tree.slice('worktree '.length)) : undefined,
      commit: head?.startsWith('HEAD ') ? head.slice(5) : undefined,
      branch: branch?.startsWith('branch ') ? branch.slice(7) : undefined,
    }
  })
}

function gitCleanup(cwd: string, delivery: DeliveryRecord): void {
  const source = `refs/heads/${delivery.branch}`
  const target = `refs/heads/${delivery.targetBranch}`
  const commit = delivery.landing?.commit
  const work = path.join(cwd, delivery.worktree!)
  requireCleanup(delivery.branch === `akb/${delivery.deliveryId}` && delivery.base && delivery.targetBranch &&
    source !== target && delivery.landing?.status === 'landed' && commit && checkoutAt(cwd),
  'The recorded Git delivery or landing could not be verified.')

  const refs = () => {
    const names = gitRefs(cwd)
    const tip = names.get(source)
    const landed = names.get(target)
    requireCleanup(!tip?.alias && landed && !landed.alias && containsCommit(cwd, commit, landed.commit) &&
      (!tip || containsCommit(cwd, delivery.base!, tip.commit) && containsCommit(cwd, tip.commit, landed.commit)), 'The target branch does not contain the landing and task branch tip.')
    return { tip, landed }
  }

  const { tip, landed } = refs()
  const trees = gitWorktrees(cwd)
  const registered = trees.find(tree => tree.dir === work)
  if (directory(work)) {
    const common = commonGitDir(cwd)
    requireCleanup(registered && common && common === commonGitDir(work) &&
      (verifiedWorkspace(cwd, delivery) === work || !tip && !registered.branch && checkoutAt(work) &&
        registered.commit && containsCommit(cwd, registered.commit, landed.commit)),
    'The delivery worktree could not be verified.')
  } else if (registered) {
    requireCleanup(registered.branch === source || !tip && !registered.branch && registered.commit &&
      containsCommit(cwd, registered.commit, landed.commit), 'The missing worktree has a different Git registration.')
  }
  if (registered) {
    refs()
    requireCleanup(git(['worktree', 'remove', '--', work], cwd) !== null, 'Git could not remove the worktree. It may be locked or have local changes.')
  }

  const current = refs()
  const remaining = gitWorktrees(cwd)
  requireCleanup(!directory(work) && !remaining.some(tree => tree.dir === work || tree.branch === source),
    'A worktree still holds the delivery workspace or task branch.')
  if (current.tip) {
    const updates = `verify ${target} ${current.landed.commit}\ndelete ${source} ${current.tip.commit}\n`
    requireCleanup(git(['update-ref', '--no-deref', '--stdin'], cwd, updates) !== null, 'Git could not delete the task branch at its verified tip.')
  }
}

// Called by Land with the project lock held, after its archive has been confirmed.
export function cleanupCodingWorkspace(deliveryId: string, card: number): string | undefined {
  const store = readStore()
  const delivery = store.deliveries.find(row => row.deliveryId === deliveryId && row.cardId === card)
  const land = store.runs.slice().reverse().find(run => run.deliveryId === deliveryId && run.deliveryPhase === 'land')
  if (!delivery || !isCodingStudio(delivery.studio?.id ?? land?.studioPin?.studio ?? land?.studio) || delivery.status !== 'finished' || !delivery.endedAt ||
      !delivery.worktree || delivery.worktree === PROJECT_CHECKOUT) return
  if (!/^[a-z0-9]{8}$/.test(deliveryId) || path.normalize(delivery.worktree) !== managedWorkspace(deliveryId)) {
    return `Delivery ${deliveryId} has an unverified workspace path: ${delivery.worktree}.`
  }
  const cwd = fs.realpathSync(REPO_ROOT)
  const work = path.join(cwd, managedWorkspace(deliveryId))
  const dir = path.dirname(work)
  const root = path.dirname(dir)
  try {
    requireCleanup(fs.realpathSync(process.cwd()) === cwd, 'Cleanup must run from the project root.')
    requireCleanup(!store.deliveries.some(other => other.deliveryId !== deliveryId && other.worktree &&
      inside(dir, path.resolve(cwd, other.worktree))), 'Another delivery holds this workspace.')
    for (const run of store.runs) {
      if (run.deliveryId !== deliveryId && (!run.cwd || !inside(dir, path.resolve(run.cwd)))) continue
      const since = run.agentStartedAt ?? run.startedAt
      const agent = run.agentPid ? { pid: run.agentPid, since, identity: run.agentIdentity } : undefined
      const session = run.resumeId ?? (run.continues?.fork ? undefined : run.continues?.resumeId)
      requireCleanup(run.status !== 'running' && !run.pendingWrites && !run.cleanup?.kept?.length &&
        !(session && run.harness === 'codex' && hasLiveCodexExecution(session)) &&
        (!agent || (run.managedProcess ? connectionStopped(agent) : processesStopped(runMark(run.sessionId, since), agent))),
      'A delivery process could not be confirmed stopped.')
    }
    directory(root)
    directory(dir)
    if (delivery.branch || delivery.targetBranch || delivery.base) gitCleanup(cwd, delivery)
    else {
      requireCleanup(!entryAt(path.join(cwd, '.git')) && !checkoutAt(cwd), 'The project is now a Git checkout.')
      const copies = [work, path.join(dir, 'base')].filter(directory)
      for (const copy of copies) requireCleanup(!entryAt(path.join(copy, '.git')), `A delivery copy contains a Git checkout: ${copy}.`)
      for (const copy of copies) fs.rmSync(copy, { recursive: true })
    }
    removeEmpty(dir)
    requireCleanup(!directory(dir), 'The delivery directory contains other files.')
    removeEmpty(root)
  } catch (error) {
    const branch = delivery.branch ? ` (task branch ${delivery.branch})` : ''
    return `Archive confirmed. Cleanup incomplete at ${dir}${branch}: ${error instanceof Error ? error.message : String(error)}`
  }
}
