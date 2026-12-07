import { isAuto, nextCadenceAt, parseCadence } from '../../cli/src/lib/cadence'
import * as api from './api'
import type { PeriodicAgent } from './api'
import type { ScheduleCheck, ScheduleDeadline } from './schedules'

export function scheduleFailure(check: ScheduleCheck, failure: { code?: string; status?: number }): boolean {
  if (failure.code === 'daily_write_budget_reached') {
    const reset = new Date()
    reset.setUTCHours(24, 0, 0, 0)
    check.budgetResetAt = Math.min(check.budgetResetAt, +reset)
  } else if (api.temporaryCloudFailure(failure) || failure.code === 'machine_offline') {
    check.retry = true
    return true
  }
  return false
}

export function agentSchedule(agent: PeriodicAgent): ScheduleDeadline | undefined {
  if (!agent.newWork || agent.attempts.some(a => a.status === 'running')) return
  const cadence = parseCadence(isAuto(agent.cadence) ? agent.fallback : agent.cadence)
  if (!cadence) return
  const last = Math.max(0, ...[agent.since, agent.lastSuccess, ...agent.attempts.map(a => a.startedAt)].map(at => Date.parse(at ?? '') || 0))
  const at = last ? +nextCadenceAt(new Date(last), cadence) : 0
  if (Number.isFinite(at)) return { at, cadence }
}

/** Queue due agents and find the next deadline among projects with a folder here. */
export async function askDueAgents(machineId: string, active: () => boolean, deadlines: Map<string, ScheduleDeadline[]>): Promise<ScheduleCheck> {
  const check = { budgetResetAt: Infinity, queued: false, retry: false }
  const folders = await api.listFolders(machineId)
  if (!folders.ok) {
    if (!scheduleFailure(check, folders)) deadlines.clear()
    return check
  }
  const projects = new Set(folders.value.folders.map(folder => folder.project))
  for (const project of deadlines.keys()) {
    if (!projects.has(project)) deadlines.delete(project)
  }
  for (const { project } of folders.value.folders) {
    if (!active()) break
    const read = await api.readAgents(machineId, project)
    if (!read.ok) {
      if (!scheduleFailure(check, read)) deadlines.delete(project)
      continue
    }
    const next: ScheduleDeadline[] = []
    for (const agent of read.value.agents) {
      if (!active()) break
      if (agent.studio) continue
      const deadline = agentSchedule(agent)
      if (!deadline) continue
      if (deadline.at > Date.now()) {
        next.push(deadline)
        continue
      }
      const asked = await api.requestAgent(machineId, project, agent.name, agent.lastSuccess, agent.expected)
      if (!asked.ok) {
        console.error(`runner: ${agent.name} was not started on ${project}: ${asked.error}`)
        if (!scheduleFailure(check, asked)) continue
      } else if (asked.value.job) {
        check.queued = true
        continue
      }
      check.retry = true
      if (deadline.at) next.push(deadline)
    }
    deadlines.set(project, next)
  }
  return check
}
