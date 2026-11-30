import { specAgentCatalog } from './catalog'

const projectAgents = () => specAgentCatalog().agents.filter((agent) => !agent.builtIn && agent.dir)

/** Whether a run's agent is one the project added rather than one the board ships. */
export const isCustomAgent = (name: string | undefined): boolean =>
  !!name && projectAgents().some((agent) => agent.name === name)

/** The project's own agents that are on: on means some studio runs it. */
export function customAgentsOn(): string[] {
  return []
}
