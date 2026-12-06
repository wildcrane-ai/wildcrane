import { createHash } from 'node:crypto'
import path from 'node:path'

import { cloudEndpoints } from '../cloud/config'
import { hasText, isRecord, cloudError, requireResponse, temporaryCloudFailure } from '../cloud/response'
import { readSession } from '../cloud/session'
import { call, runnerWorkspace, type CloudCall } from '../cloud/tasks'
import { machineHome } from '../machine/home'
import { materializeReadOnlyCache } from '../machine/read-only-cache'
import { studioName } from '../shared/board-files'
import { listedWorkspace } from './cloud-studios'

type StudioRule = { id: string; rule: string; revision: number }

export function rulesDirectory(workspace: string | undefined): string | undefined {
  const account = workspace && readSession()?.subject
  if (!account) return undefined
  const key = createHash('sha256').update(JSON.stringify([cloudEndpoints().api, account, workspace])).digest('hex')
  return path.resolve(machineHome(), 'studio-rules', key)
}

export function boardRulesDirectory(board: string | null, project: string | null): string | undefined {
  if (board && project) return rulesDirectory(runnerWorkspace(board, project) ?? listedWorkspace(project))
}

export const isRuleRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export async function readWorkspaceStudioRules(workspace: string): Promise<CloudCall<{ studios: StudioRule[] }>> {
  const result = await call<{ studios: StudioRule[] }>('GET', `/v1/workspaces/${encodeURIComponent(workspace)}/studio-rules`)
  if (!result.ok) return result
  const names = new Set<string>()
  const held = requireResponse(result.value, 'the workspace’s Studio rules and revisions', value =>
    Array.isArray(value.studios) && value.studios.every(row => {
      if (!isRecord(row) || !hasText(row.id) || !/^wf_[\w-]+$/.test(row.id)
        || typeof row.rule !== 'string' || !isRuleRevision(row.revision)) return false
      const name = studioName(row.id)
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || names.has(name)) return false
      names.add(name)
      return true
    }))
  return { ok: true, value: held }
}

export async function refreshStudioRules(workspace: string): Promise<string> {
  const dir = rulesDirectory(workspace)
  if (!dir) throw cloudError({ code: 'unauthenticated', message: 'Sign in to refresh Studio configuration.', retryable: false })
  const held = await readWorkspaceStudioRules(workspace)
  if (!held.ok) throw cloudError({ code: held.code ?? 'unreachable', message: held.error, status: held.status,
    retryable: held.retryable ?? temporaryCloudFailure(held) })
  if (rulesDirectory(workspace) !== dir) {
    throw cloudError({ code: 'unauthenticated', message: 'Account changed while reading Studio configuration.', retryable: false })
  }
  const files = new Map(held.value.studios.map(({ id, rule, revision }) =>
    [`${studioName(id)}.json`, Buffer.from(JSON.stringify({ rule, revision }, null, 2) + '\n')]))
  return materializeReadOnlyCache(dir, files, true)
}
