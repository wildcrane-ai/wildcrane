import settleBackground from '../../../../guide/settle-background.md'
import type { CleanupItem } from '../shared/cleanup'

export const CODEX_SETTLE_MS = { turn: 60_000, verify: 10_000 }

export interface ManagedWork extends CleanupItem {
  kind: 'terminal' | 'agent'
  agentPath?: string
  itemId?: string
  osPid?: number
  command?: string
  result: string
  exitCode?: number
  intentionalStop?: boolean
}

export function summary(text: string, bytes = 1800): string {
  if (Buffer.byteLength(text) <= bytes) return text
  return Buffer.from(text).subarray(0, bytes).toString('utf8') + ' [truncated; see the original thread item in the run log]'
}

/** Keep identifiers whole; split only between entries. */
export function batch(work: ManagedWork[]): ManagedWork[] {
  const result: ManagedWork[] = []
  let bytes = 0
  for (const entry of work) {
    const size = Buffer.byteLength(JSON.stringify(entry))
    if (size > 15_000) throw Error('A Codex background identifier exceeds the snapshot limit.')
    if (bytes + size > 15_000) break
    result.push(entry)
    bytes += size
  }
  return result
}

export function settlementPrompt(work: ManagedWork[], execution: string, canKeep: boolean): string {
  return [
    settleBackground.trim(),
    `Service retention: ${canKeep ? 'the existing shared host can retain verified services' : 'unavailable on this connection'}. Execution: ${execution}.`,
    'Managed work (current batch):\n' + JSON.stringify(work),
  ].join('\n\n')
}
