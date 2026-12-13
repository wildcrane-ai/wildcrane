import { isAssetRef } from '../../../preview-components/src/internal/task-assets'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { locate, locateArchived } from '../lib/cards'
import { parseFrontmatter } from '../lib/frontmatter'
import { say } from '../lib/io'
import { ASSETS, BOARD_STATE, REPO_ROOT, die, rel } from '../lib/paths'
import { executionOf, WRONG_TASK } from '../lib/cloud/execution'
import { bodySources } from '../../../preview-components/src/internal/references'
import { taskBuild } from '../lib/agent/deliveries'
import { DELIVERY_ID_ENV } from '../lib/agent/env'
import { verifiedDeliveryWorkspace } from '../lib/agent/delivery-workspace'
import { readRuns } from '../lib/agent/store'

interface PreviewHistory {
  currentStageId: string | null
  stages: { id: string; status: string; version: number | null }[]
  displayedArtifact: {stageId: string; version: number; body: string; assets: Record<string, unknown>} | null
}

export function cmdInspect(id: number) {
  const findings: { source: string; message: string }[] = []
  const unavailable: string[] = []
  function read<T>(source: string, file: string, empty: T): T {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty
      findings.push({ source, message: String(error) }); unavailable.push(source)
      return empty
    }
  }
  function fact<T>(source: string, get: () => T, empty: T): T {
    try { return get() } catch (error) { findings.push({ source, message: String(error) }); unavailable.push(source); return empty }
  }
  const found = locate(id) ?? locateArchived(id)
  if (!found) return die(`no task with id ${id}`, { kind: 'card-not-found', id })
  const file = found.kind === 'group' ? path.join(found.target, 'root.md') : found.target
  let card = null
  try {
    const { meta, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'))
    if (!meta) throw Error('The card frontmatter could not be parsed.')
    card = { path: rel(file), questions: meta.questions, todos: [...body.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/gm)].map((m) => ({ text: m[2]!, done: m[1] !== ' ' })) }
  } catch (error) { findings.push({ source: 'card', message: String(error) }); unavailable.push('card') }
  const progress = read<Record<string, PreviewHistory>>('previews', path.join(BOARD_STATE, 'previews', `${id}.json`), {})
  const runs = fact('runs', () => readRuns().filter((run) => run.cardId === id).slice(-10).reverse().map((run) => ({ id: run.sessionId, status: run.status, sessionRecorded: run.harness ? !!(run.resumeId || run.continues?.resumeId) : null })), [])
  const execution = executionOf()
  if (execution?.card !== undefined && execution.card !== id) return die(WRONG_TASK, 'run-refused')
  const bound = process.env[DELIVERY_ID_ENV]
  const held = fact('build', () => taskBuild(id, bound), undefined)
  if (bound && !held || execution && held?.cloudExecution && execution.machine !== held.cloudExecution.machine) {
    return die('The saved build does not match this task and board.', 'run-refused')
  }
  const job = execution?.job
  const checkpoint = job ? read<{ pending?: string[]; submitted?: boolean } | null>('recovery', path.join(process.env.WILDCRANE_HOME || os.homedir() + '/.wildcrane', 'checkpoints', `${encodeURIComponent(job)}.json`), null) : null
  const delivery = fact('build', () => {
    if (!held) return null
    const directory = verifiedDeliveryWorkspace(REPO_ROOT, held)
    if (!directory && held.status === 'active') throw new Error('The saved workspace could not be verified.')
    return { status: held.status, directory: directory ?? null,
      completedSteps: [...new Set([
        ...(held.implementation ? ['Implement'] : []),
        ...(held.completions ?? []).map(receipt =>
          receipt.commit && !receipt.finished ? 'Implement' : held.steps[receipt.step - 1]?.step ?? String(receipt.step)),
        ...(held.status === 'finished' ? ['Archive'] : []),
      ])],
      branch: held.branch, targetBranch: held.targetBranch, base: held.base }
  }, null)
  const recovery = fact('recovery', () => checkpoint ? { pendingOperations: checkpoint.pending ?? [], submitted: checkpoint.submitted ?? null } : null, null)
  const result = { id, card, asset_folder: path.join(ASSETS, String(id)), previews: fact('previews', () => Object.entries(progress).map(([agent, p]) => ({ agent, currentStageId: p.currentStageId,
    stages: p.stages.map(({ id, status, version }) => ({ id, status, version })), artifact: p.displayedArtifact ? { stageId: p.displayedArtifact.stageId, version: p.displayedArtifact.version, section: null, files: [...new Set([...Object.keys(p.displayedArtifact.assets).filter((key) => key !== 'folder'), ...bodySources(p.displayedArtifact.body)])].filter((file) => isAssetRef(file) || (!path.isAbsolute(file) && !/^[a-z][\w+.-]*:/i.test(file))) } : null })), []),
    delivery, runs, recovery,
    findings, unavailable: [...new Set(unavailable)] }
  say(`Task #${id}\nCard file: ${rel(file)}\nAsset folder: ${result.asset_folder}`)
  if (card?.questions.length) {
    say('Questions:')
    for (const [i, question] of card.questions.entries()) {
      say(`- ${i + 1}. ${question.text}`)
      for (const [j, option] of (question.options ?? []).entries()) {
        say(`  - ${option}${question.recommend?.includes(j + 1) ? ' (recommended)' : ''}`)
      }
    }
  }
  if (card?.todos.length) {
    say('Todo:')
    for (const todo of card.todos) say(`- [${todo.done ? 'x' : ' '}] ${todo.text}`)
  }
  if (result.previews.length) say('Previews:')
  for (const preview of result.previews) {
    say(`- ${preview.agent}${preview.currentStageId ? ` · current stage ${preview.currentStageId}` : ''}`)
    for (const stage of preview.stages) say(`  - ${stage.id} · ${stage.status}${stage.version != null ? ` · version ${stage.version}` : ''}`)
    if (preview.artifact) {
      say(`  - Artifact: ${preview.artifact.stageId} · version ${preview.artifact.version}`)
      for (const file of preview.artifact.files) say(`    - ${file}`)
    }
  }
  if (runs.length) say('Runs:')
  for (const run of runs) say(`- ${run.id} · ${run.status}${run.sessionRecorded == null ? '' : ` · session recorded: ${run.sessionRecorded ? 'yes' : 'no'}`}`)
  if (delivery) {
    say(`Build: ${delivery.status}\nDirectory: ${delivery.directory ?? 'unavailable'}`)
    if (delivery.branch) say(`Work branch: ${delivery.branch}`)
    if (delivery.targetBranch) say(`Target branch: ${delivery.targetBranch}`)
    if (delivery.base) say(`Base commit: ${delivery.base}`)
    if (delivery.completedSteps.length) say(`Completed steps: ${delivery.completedSteps.join(', ')}`)
  }
  if (recovery) {
    say(`Runner recovery: submission ${recovery.submitted === null ? 'unknown' : recovery.submitted ? 'recorded' : 'pending'}`)
    if (recovery.pendingOperations.length) say(`Pending operations: ${recovery.pendingOperations.join(', ')}`)
  }
  if (result.unavailable.length) say(`Unavailable: ${result.unavailable.join(', ')}`)
  say('Findings:')
  if (!findings.length) say('- None')
  for (const { source, message } of findings) say(`- ${source}: ${message}`)
  return result
}
