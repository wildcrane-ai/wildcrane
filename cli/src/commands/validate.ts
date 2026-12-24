import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { activeStudioPin, boardProject, isStudioFiles, isStudioVersion, materializeStudio, missingStudioVersion, readPin, readVersion, type HeldVersion } from '../lib/agent/cloud-studios'
import { listedStudioVersion } from '../lib/agent/studio-shared'
import { parseStudioFile } from '../lib/agent/studio-def'
import { call, workspaceTask } from '../lib/cloud/tasks'
import { hasText, isRecord } from '../lib/cloud/response'
import { parseFrontmatter } from '../lib/frontmatter'
import { studioName } from '../lib/shared/board-files'
import type { CardStudioContext } from '../lib/shared/card-structure'
import { previewCatalog, studioDefinitionSource } from '../lib/shared/studio-files'
import { makeFailure } from '../lib/agent/retry'
import { insideRun } from '../lib/agent/env'
import { patch } from '../lib/agent/sessions'
import { say, warn } from '../lib/io'
import { realPathOf, runnerBoardRoot, stateRootOf } from '../lib/machine/project'
import { BOARD_STATE, die, KANBAN, rel } from '../lib/paths'
import { formatContractErrors, snapshotSpecs, validateSpec, type ContractError } from '../lib/spec-contract'
import type { MoveResult } from '../lib/types'

function linkedTasks(ids: Set<number>): [number, string][] {
  if (!boardProject()) return []
  const dir = path.join(KANBAN, '.sync')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).flatMap(file => {
    if (!/^task_[0-9a-f]+\.json$/.test(file)) return []
    try {
      const { number, task } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
      return ids.has(number) && task + '.json' === file ? [[number, task] as [number, string]] : []
    } catch { return [] }
  })
}

type ValidationStudio = { context?: CardStudioContext; held?: HeldVersion; problem?: string }

async function readCardStudio(task: string): Promise<ValidationStudio> {
  const active = task === workspaceTask() ? activeStudioPin(task) : null
  const pin = active ?? readPin(task)
  const held = pin ? readVersion(pin.studio, pin.version) ?? undefined : undefined
  const found = await call<{
    studio?: string; deleted?: boolean; previews?: CardStudioContext['previews']; historicalPreviews?: Record<string, unknown>
    version?: number; name?: string; files?: unknown
  }>('GET', `/v1/tasks/${encodeURIComponent(task)}/studio`)
  if (found.ok && isRecord(found.value)) {
    const { studio, deleted, version, name, files, previews, historicalPreviews } = found.value
    const context = {
      studio: hasText(studio) && !deleted ? studioName(studio) : undefined,
      previews: Array.isArray(previews) ? previews : undefined,
      historicalPreviews: Object.keys(historicalPreviews ?? {}),
    }
    if (active) return held ? { context, held } : { problem: missingStudioVersion(active) }
    if (deleted || !hasText(studio)) return { context }
    if (isStudioVersion(version) && isStudioFiles(files)) return { context, held: { id: studio, version, files, name: name ?? studio } }
    return { problem: `Cloud did not return the files for Studio ${studioName(studio)}.` }
  }
  if (!held) return { problem: pin ? missingStudioVersion(pin) : found.ok ? 'Cloud did not return the task Studio.' : found.error }
  return { held, context: {
    studio: studioName(held.id), previews: previewCatalog(held.files), historicalPreviews: Object.keys(pin?.historicalPreviews ?? {}),
  } }
}

function buildPreviews(held: HeldVersion, file: string, id: number): string | undefined {
  const def = parseStudioFile(studioName(held.id), studioDefinitionSource(held.files), 'STUDIO.md')
  if ('problem' in def) throw new Error(def.problem)
  const command = def.def.buildPreviews
  if (!command) return
  const cwd = materializeStudio(held)
  const projectDir = realPathOf(runnerBoardRoot(KANBAN) ?? stateRootOf(KANBAN))
  const result = spawnSync(command, {
    cwd, shell: true, encoding: 'utf8',
    env: { ...process.env, AKB_TASK_ID: String(id), AKB_CARD_FILE: path.resolve(file),
      AKB_ASSET_DIR: path.resolve(BOARD_STATE, 'assets', String(id)), AKB_PROJECT_DIR: projectDir, AKB_STUDIO_DIR: cwd },
  })
  if (result.status === 0) return fs.readFileSync(file, 'utf8')
  const exit = result.error?.message ?? (result.signal ? `signal ${result.signal}` : `exit ${result.status}`)
  const output = (result.stderr?.trim() || result.stdout?.trim())?.slice(-4000)
  throw new Error(`${command} (${exit})${output ? `\n${output}` : ''}`)
}

export async function cmdValidate(id?: number): Promise<MoveResult> {
  const cards = [...snapshotSpecs(id)]
  if (id !== undefined && !cards.length) die(`no task with id ${id}`, { kind: 'card-not-found', id })
  const tasks = linkedTasks(new Set(cards.map(([, card]) => card.id)))
  const contexts = new Map<number, ValidationStudio>()
  for (let i = 0; i < tasks.length; i += 8) {
    const batch = await Promise.all(tasks.slice(i, i + 8).map(async ([number, task]) => [number, await readCardStudio(task)] as const))
    for (const [number, context] of batch) contexts.set(number, context)
  }
  const errors: ContractError[] = []
  for (const [file, card] of cards) {
    const binding = contexts.get(card.id)
    let source = card.text
    try {
      if (binding?.problem) throw new Error(binding.problem)
      const held = binding?.held ?? (!binding && process.env.AI4KANBAN_STUDIOS?.trim()
        ? listedStudioVersion(parseFrontmatter(card.text).meta?.studio) : undefined)
      if (held) source = buildPreviews(held, file, card.id) ?? source
    } catch (error) {
      errors.push({ file: rel(file), line: 1, rule: 'preview-build', message: error instanceof Error ? error.message : String(error) })
      break
    }
    errors.push(...await validateSpec(file, source, card.id, binding?.context, warn))
  }
  const reason = errors.length ? formatContractErrors(errors) : undefined
  const session = insideRun()
  if (session) patch(session, run => {
    run.validationFailure = reason ? makeFailure('validation', reason, { code: 'validation_failed', detail: reason }) : undefined
  })
  if (reason) die(reason, { kind: 'spec-contract', errors })
  say(`Spec format valid (${cards.length} card${cards.length === 1 ? '' : 's'}).`)
  return { valid: true, checked: cards.length, errors: [] }
}
