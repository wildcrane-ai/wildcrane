import { bounded, CONVERSATION_MS } from '../../../shared/conversation'
import { makeFailure } from '../../retry'
import { advertisedFork, createAcpClient, FORK_UNAVAILABLE, hasSessionCapability, missingSessionService } from '../shared/acp'
import { ExecutionError } from '../shared/failures'
import { obj, str } from '../shared/json'
import type { Rpc } from '../shared/rpc'
import { ownUsage, ZERO_USAGE } from '../shared/usage'
import { readKimiRunFacts } from './session'

async function kimiHasForkSource(rpc: Rpc, cwd: string, source: string, until: number): Promise<boolean> {
  let cursor: string | undefined
  do {
    const page = await bounded(rpc.call('session/list', { cwd, ...(cursor ? { cursor } : {}) }),
      until - Date.now(), 'ACP session/list timed out.')
    if (Array.isArray(page.sessions) && page.sessions.some(raw => {
      const session = obj(raw)
      return session.sessionId === source && session.cwd === cwd
    })) return true
    const next = str(page.nextCursor)
    if (!next || next === cursor) return false
    cursor = next
  } while (Date.now() < until)
  return false
}

const forkKimi = advertisedFork('Kimi', {
  isMissingSource: missingSessionService,
  async checkSource({ rpc, cwd, until }, source) {
    // Kimi inherits the source directory even when the request supplies another cwd.
    if (!await kimiHasForkSource(rpc, cwd, source, until)) {
      throw new ExecutionError(makeFailure('runtime', 'The Kimi source session is unavailable in the task directory.', { code: FORK_UNAVAILABLE }))
    }
  },
})

export function kimiAcpClient(model?: string, forkSource?: string) {
  const client = createAcpClient({
    costKey: 'kimi', model, config: { mode: 'auto' }, fallbackOnSetupFailure: true,
    fork: forkSource ? { source: forkSource, open: forkKimi } : undefined,
    extend: () => ({
      close({ rpc, capabilities }, sessionId) {
        // Kimi can return from session/prompt before its conversation is flushed to disk.
        if (hasSessionCapability(capabilities, 'close')) {
          return bounded(rpc.call('session/close', { sessionId }), CONVERSATION_MS.stop, 'ACP session/close timed out.').then(() => {}, () => {})
        }
      },
    }),
  })
  return {
    ...client,
    async turn(io: Parameters<typeof client.turn>[0]) {
      let session = io.resumeId
      let before = session ? readKimiRunFacts(session)?.usage : ZERO_USAGE
      const end = await client.turn({
        ...io,
        gotResumeId(id, restarted) {
          if (restarted || !session) {
            session = id
            before = readKimiRunFacts(id)?.usage ?? ZERO_USAGE
          }
          io.gotResumeId(id, restarted)
        },
      })
      if (!session || end.canFallback) return end
      const facts = readKimiRunFacts(session)
      return { ...end, usage: end.usage ?? ownUsage(facts?.usage, before), context: end.context ?? facts?.context }
    },
  }
}
