import { nextCadenceAt, type Cadence } from '../../cli/src/lib/cadence'

const MAX_DELAY_MS = 2 ** 31 - 1
const FALLBACK_MS = 10 * 60_000
const RETRY_WINDOW_MS = 10 * 60_000
const LATE_RETRY_MS = 120_000
const RETRY_MS = [5_000, 30_000, LATE_RETRY_MS]

export interface ScheduleCheck {
  budgetResetAt: number
  queued: boolean
  retry: boolean
}

export interface ScheduleDeadline {
  at: number
  cadence: Cadence
}

export interface ScheduleDeadlines {
  agents: Map<string, ScheduleDeadline[]>
  reviews: ScheduleDeadline[]
}

function nextOccurrence({ at, cadence }: ScheduleDeadline, now: number): number {
  if (at > now) return at
  if (cadence.unit === 'd') {
    do { at = +nextCadenceAt(new Date(at), cadence) } while (at <= now)
    return at || Infinity
  }
  const interval = cadence.n * (cadence.unit === 'm' ? 60_000 : 3_600_000)
  return at + (Math.floor((now - at) / interval) + 1) * interval
}

export function watchSchedules(check: (deadlines: ScheduleDeadlines) => Promise<ScheduleCheck | undefined>) {
  const deadlines: ScheduleDeadlines = { agents: new Map(), reviews: [] }
  let timer: ReturnType<typeof setTimeout> | undefined
  let online: boolean | undefined
  let nextAt = Infinity
  let budgetResetAt = Infinity
  let fallbackAt = Infinity
  let retryAt = Infinity
  let firstFailureAt = Infinity
  let failures = 0
  let pending = false
  let running = false
  let stopped = false

  const arm = () => {
    clearTimeout(timer)
    if (stopped || running) return
    const at = pending ? 0 : Math.min(nextAt, retryAt, fallbackAt)
    if (!Number.isFinite(at)) return
    timer = setTimeout(() => {
      const now = Date.now()
      if (now >= firstFailureAt + RETRY_WINDOW_MS) retryAt = Infinity
      if (pending || Math.min(nextAt, retryAt, fallbackAt) <= now) void refresh(now)
      else arm()
    }, Math.min(MAX_DELAY_MS, Math.max(0, at - Date.now()))).unref()
  }

  const refresh = async (startedAt: number) => {
    running = true
    pending = false
    if (startedAt >= nextAt) {
      firstFailureAt = Infinity
      failures = 0
    }
    if (startedAt >= budgetResetAt) budgetResetAt = Infinity
    let retry = false
    try {
      const result = await check(deadlines)
      retry = result?.retry ?? false
      budgetResetAt = Math.min(retry ? budgetResetAt : Infinity, result?.budgetResetAt ?? Infinity)
      if (!result) {
        deadlines.agents.clear()
        deadlines.reviews = []
      }
    } catch (error) {
      console.error('runner: scheduled runs could not be checked', error)
      retry = true
    } finally {
      const now = Date.now()
      nextAt = budgetResetAt
      for (const entries of [...deadlines.agents.values(), deadlines.reviews]) {
        for (const deadline of entries) nextAt = Math.min(nextAt, nextOccurrence(deadline, startedAt))
      }
      retryAt = Infinity
      if (retry) {
        firstFailureAt = Math.min(firstFailureAt, now)
        const delay = RETRY_MS[failures++] ?? (online === true ? LATE_RETRY_MS : Infinity)
        const candidate = now + delay
        if (candidate < Math.min(nextAt, firstFailureAt + RETRY_WINDOW_MS)) retryAt = candidate
      } else {
        firstFailureAt = Infinity
        failures = 0
      }
      fallbackAt = online === false ? now + FALLBACK_MS : Infinity
      running = false
      arm()
    }
  }

  const wake = () => {
    pending = true
    arm()
  }

  return {
    wake,
    realtime(joined: boolean) {
      if (online === joined) return
      const first = online === undefined
      online = joined
      fallbackAt = joined ? Infinity : Date.now() + FALLBACK_MS
      if (!joined && failures > RETRY_MS.length) retryAt = Infinity
      if (joined || first) wake()
      else arm()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
