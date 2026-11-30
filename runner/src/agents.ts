import { isAuto, nextCadenceAt, parseCadence } from '../../cli/src/lib/cadence'
import * as api from './api'
import type { PeriodicAgent } from './api'

export function nextMinute(now = Date.now()): number {
  return (Math.floor(now / 60_000) + 1) * 60_000
}

export function agentDue(agent: PeriodicAgent, now = Date.now()): boolean {
  if (!agent.newWork || agent.attempts.some(a => a.status === 'running')) return false
  const cadence = parseCadence(isAuto(agent.cadence) ? agent.fallback : agent.cadence)
  if (!cadence) return false
  const last = Math.max(0, ...[agent.since, agent.lastSuccess, ...agent.attempts.map(a => a.startedAt)].map(at => Date.parse(at ?? '') || 0))
  return !last || +nextCadenceAt(new Date(last), cadence) <= now
}

/** Ask Cloud to queue due agents for projects with a folder here. */
export async function askDueAgents(machineId: string, now = Date.now()): Promise<boolean> {
  const folders = await api.listFolders(machineId)
  if (!folders.ok) return false
  let started = false
  for (const { project } of folders.value.folders) {
    const read = await api.readAgents(machineId, project)
    if (!read.ok) continue
    for (const agent of read.value.agents.filter((a) => !a.studio && agentDue(a, now))) {
      const asked = await api.requestAgent(machineId, project, agent.name, agent.lastSuccess, agent.expected)
      if (!asked.ok) console.error(`runner: ${agent.name} was not started on ${project}: ${asked.error}`)
      else if (asked.value.job) started = true
    }
  }
  return started
}
