import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { cloudEndpoints } from '../../cli/src/lib/cloud/config'
import { installSession, readSession, sessionFrom } from '../../cli/src/lib/cloud/session'
import { machineName } from './home'
import { status, t } from './i18n'
import { openBrowser } from './settings-browser'
import { accountGeneration } from './settings-control'
import { WEB_URL } from './urls'

type SignInFailure = { why: 'cancelled' | 'timeout' | 'unreachable' | 'other'; detail: string }
type SignInOptions = { onUrl?: (url: string) => void; signal?: AbortSignal; noBrowser?: boolean }

const WAIT_MS = 10 * 60_000
const POLL_MS = 1500

/** Open the website and wait for it to authorize a separate session for this computer. */
export async function signIn(options: SignInOptions = {}): Promise<SignInFailure | null> {
  const generation = accountGeneration()
  const timeout = AbortSignal.timeout(WAIT_MS)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const endpoint = `${cloudEndpoints().api}/auth/computer`
  let attempt: string | undefined
  const post = (body: unknown, signal: AbortSignal) => fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal, redirect: 'error',
  })
  const current = () => !signal.aborted && accountGeneration() === generation
  const cancelled = { why: 'cancelled', detail: 'cancelled' } as const
  const expired = { why: 'timeout', detail: 'timed out' } as const
  const cancel = () => {
    if (attempt) void post({ action: 'cancel', attempt, verifier }, AbortSignal.timeout(3_000))
      .then(response => response.body?.cancel()).catch(() => {})
  }

  try {
    if (!current()) return cancelled
    if (readSession()) return null
    const started = await post({ action: 'start', challenge, computer: machineName().slice(0, 128) },
      AbortSignal.any([signal, AbortSignal.timeout(5_000)]))
    if (!started.ok) return { why: 'unreachable', detail: `Cloud answered ${started.status}` }
    const answer = await started.json() as { attempt?: string }
    if (typeof answer.attempt !== 'string' || !answer.attempt) return { why: 'other', detail: 'Invalid sign-in response.' }
    attempt = answer.attempt
    if (!current()) return timeout.aborted ? expired : cancelled
    const site = new URL('/connect-computer', WEB_URL())
    site.searchParams.set('attempt', attempt)
    const url = site.toString()
    if (options.onUrl) options.onUrl(url)
    else status(t.signIn(url))
    if (!options.noBrowser) void openBrowser(url).catch(() => {})

    while (current()) {
      if (readSession()) { cancel(); return null }
      await delay(POLL_MS, undefined, { signal })
      let response: Response
      try {
        response = await post({ action: 'poll', attempt, verifier }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
      } catch (error) {
        if (signal.aborted) throw error
        continue
      }
      if (response.status >= 500 || response.status === 429) { await response.body?.cancel(); continue }
      if (!response.ok) return { why: 'other', detail: `Cloud answered ${response.status}` }
      const answer = await response.json() as { status?: string; session?: unknown }
      if (answer.status === 'pending') continue
      if (answer.status === 'cancelled') return cancelled
      if (answer.status === 'expired') return expired
      const session = answer.status === 'connected' ? sessionFrom(answer.session) : null
      if (!session) return { why: 'other', detail: 'Invalid sign-in response.' }
      return await installSession(session, current) ? null : timeout.aborted ? expired : cancelled
    }
    return timeout.aborted ? expired : cancelled
  } catch (error) {
    if (timeout.aborted) return expired
    if (!current()) return cancelled
    return { why: 'unreachable', detail: error instanceof Error ? error.message : String(error) }
  } finally {
    if (!current()) cancel()
  }
}
