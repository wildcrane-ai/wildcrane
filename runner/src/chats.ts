// Chats this computer answered, their review marks, and per-project review scheduling.

import fs from 'node:fs'
import path from 'node:path'

import { CHAT_KEEP_DAYS } from '../../cli/src/lib/shared/chats.ts'
import { readTaskChat, taskChatFile, taskChatsDir, type TaskChatLine } from '../../cli/src/lib/agent/task-chats'
import * as api from './api'
import { agentSchedule, scheduleFailure } from './agents'
import type { Job } from './api'
import { runnerHome } from './home'
import { clearCheckpoint, reviewCheckpoints } from './recovery'
import type { ScheduleCheck, ScheduleDeadline, ScheduleDeadlines } from './schedules'

const DAY_MS = 24 * 60 * 60_000
/** The scan interval on Cloud versions without project schedules. */
export const REVIEW_EVERY_MS = 6 * 60 * 60_000
const KEEP_MS = CHAT_KEEP_DAYS * DAY_MS

/** What a review of a task read: the archiving it followed and the chat's last message, if any. */
export interface ReviewMark {
  archivedAt: string
  message?: string
}

/** What was reviewed of each task, and when the review was last asked for. */
interface Reviewed {
  checkedAt: number
  tasks: { [task: string]: ReviewMark }
}

const home = () => runnerHome()
const reviewedFile = () => path.join(taskChatsDir(home()), 'reviewed.json')

function readReviewed(): Reviewed {
  try {
    const held = JSON.parse(fs.readFileSync(reviewedFile(), 'utf8')) as Partial<Reviewed>
    return { checkedAt: Number(held.checkedAt) || 0, tasks: held.tasks ?? {} }
  } catch {
    return { checkedAt: 0, tasks: {} }
  }
}

function writeReviewed(reviewed: Reviewed): void {
  const file = reviewedFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(reviewed, null, 2)}\n`)
  fs.renameSync(`${file}.tmp`, file)
}

/** A chat's reply, kept beside the message it answers. */
export function keepChat(job: Job, reply: string | undefined, at = Date.now()): boolean {
  if (!job.task || !job.chat || !reply?.trim()) return false
  const lines: TaskChatLine[] = [
    { id: job.chat.message, role: 'user', text: job.chat.body, at },
    { id: job.id, role: 'agent', text: reply, at, runtime: job.runtime, model: job.model ?? null },
  ]
  const file = taskChatFile(job.task, home())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
  return true
}

/** A chat as Cloud keeps it, over what this computer kept: another may have answered part of it. */
export function keepCloudChat(task: string, messages: { id: string; role: 'user' | 'agent'; body: string; created_at: string }[]): void {
  const file = taskChatFile(task, home())
  if (!messages.length) return fs.rmSync(file, { force: true })
  const lines: TaskChatLine[] = messages.map((m) => ({ id: m.id, role: m.role, text: m.body, at: Date.parse(m.created_at) || Date.now() }))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
}

/** Keep review comments with the conversation; unread pages leave the review retryable. */
export async function keepDecisions(task: string, read: typeof api.readDecisions): Promise<boolean> {
  const comments: TaskChatLine[] = []
  let after: string | null = null
  do {
    const page = await read(task, after)
    if (!page.ok) return false
    for (const d of page.value.data) {
      if (d.comment.trim()) comments.push({ id: d.id, role: 'user', text: d.comment, at: Date.parse(d.created_at) || Date.now() })
    }
    after = page.value.next
  } while (after)
  if (!comments.length) return true
  const ids = new Set(comments.map((c) => c.id))
  const lines = [...readTaskChat(task, home()).filter((l) => !ids.has(l.id)), ...comments].sort((a, b) => a.at - b.at)
  const file = taskChatFile(task, home())
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
  return true
}

const tasksKept = (): string[] => {
  try {
    return fs.readdirSync(taskChatsDir(home())).map((n) => /^([\w-]{1,100})\.jsonl$/.exec(n)?.[1]).filter((t): t is string => !!t)
  } catch {
    return []
  }
}

/** Drop what is past the days kept. */
export function pruneChats(now = Date.now()): void {
  for (const task of tasksKept()) {
    const lines = readTaskChat(task, home())
    const kept = lines.filter((l) => now - l.at < KEEP_MS)
    if (kept.length === lines.length) continue
    const file = taskChatFile(task, home())
    if (kept.length) fs.writeFileSync(file, kept.map((l) => `${JSON.stringify(l)}\n`).join(''))
    else fs.rmSync(file, { force: true })
  }
}

const lastOf = (task: string) => readTaskChat(task, home()).at(-1)

/** Each task's mark now: what a review that passes writes. */
export const reviewMarks = (tasks: { task: string; archivedAt: string }[]): { [task: string]: ReviewMark } =>
  Object.fromEntries(tasks.map(({ task, archivedAt }) => {
    const last = lastOf(task)
    return [task, last ? { archivedAt, message: last.id } : { archivedAt }]
  }))

export function markReviewed(marks: { [task: string]: ReviewMark }): void {
  const reviewed = readReviewed()
  writeReviewed({ ...reviewed, tasks: { ...reviewed.tasks, ...marks } })
}

async function reconcileReviews(chats: { task: string; archivedAt: string }[], check: ScheduleCheck): Promise<Set<string>> {
  const checked = await Promise.all(reviewCheckpoints().map(async saved => ({ ...saved, status: await api.readJob(saved.id) })))
  const archives = new Map(chats.map(({ task, archivedAt }) => [task, archivedAt]))
  const deferred = new Set<string>()
  for (const { id, marks, status } of checked) {
    const finished = status.ok && status.value.job.id === id && status.value.job.state === 'finished'
    if (finished && status.value.job.outcome !== 'done') {
      clearCheckpoint(id)
      continue
    }
    const matching = Object.entries(marks).filter(([task, mark]) =>
      archives.get(task) === mark.archivedAt && lastOf(task)?.id === mark.message)
    if (!finished) {
      for (const [task] of matching) deferred.add(task)
      if (matching.length && !status.ok) scheduleFailure(check, status)
      continue
    }
    if (matching.length) markReviewed(Object.fromEntries(matching))
    clearCheckpoint(id)
  }
  return deferred
}

/** Queue ready review batches and find the next deadline for unreviewed chats. */
export async function reviewChats(machineId: string, runtimes: api.RuntimeReport[], active: () => boolean, deadlines: ScheduleDeadlines): Promise<ScheduleCheck> {
  const check = { budgetResetAt: Infinity, queued: false, retry: false }
  const owned = await api.listChats(machineId)
  if (!owned.ok) {
    if (!scheduleFailure(check, owned)) deadlines.reviews = []
    return check
  }
  if (!active()) return check
  const settings = owned.value.projects
  const now = Date.now()
  const checkedAt = readReviewed().checkedAt
  const swept = now - checkedAt >= REVIEW_EVERY_MS
  if (swept) pruneChats(now)
  const deferred = await reconcileReviews(owned.value.chats, check)
  if (!active()) return check
  const reviewed = readReviewed()
  const byProject = new Map<string, string[]>()
  const unresolved = new Set<string>()
  for (const { task, project, archivedAt } of owned.value.chats) {
    if (deferred.has(task)) {
      unresolved.add(project)
      continue
    }
    const mark = reviewed.tasks[task]
    const last = lastOf(task)
    if (mark?.archivedAt === archivedAt && (!last || last.id === mark.message)) continue
    const tasks = byProject.get(project) ?? []
    if (tasks.length < 100) tasks.push(task)
    byProject.set(project, tasks)
  }
  const signedIn = runtimes.find((r) => r.installed && r.loggedIn !== false)?.name
  const legacyDeadline: ScheduleDeadline = { at: checkedAt + REVIEW_EVERY_MS, cadence: { n: REVIEW_EVERY_MS / 3_600_000, unit: 'h', at: '' } }
  const candidates = settings
    ? settings.map(s => ({ ...s, deadline: !s.manual && s.on && byProject.has(s.project) ? agentSchedule(s) : undefined }))
    : [...byProject.keys()].map(project => ({ project, manual: false, expected: undefined, deadline: legacyDeadline }))
  const next: ScheduleDeadline[] = []
  for (const { project, manual, expected, deadline } of candidates) {
    if (!active()) return check
    if (!manual && !deadline) continue
    if (deadline && deadline.at > Date.now()) {
      next.push(deadline)
      continue
    }
    const tasks = byProject.get(project) ?? []
    if (!tasks.length && (!manual || unresolved.has(project))) continue
    // On what replied last, and with no reply on this computer's first.
    const replied = tasks.flatMap((t) => readTaskChat(t, home())).filter((l) => l.runtime).sort((a, b) => a.at - b.at).at(-1)
    const runtime = (replied?.runtime ?? signedIn ?? 'claude-code') as Job['runtime']
    const sent = await api.dispatchReview(machineId, project, tasks, runtime, replied?.model ?? null, expected)
    if (!sent.ok) {
      console.error(`runner: the chats of ${project} were not sent for review: ${sent.error}`)
      if (!scheduleFailure(check, sent)) continue
    } else if (sent.value.job) {
      check.queued = true
      continue
    } else if (!tasks.length) continue
    check.retry = true
    if (deadline?.at) next.push(deadline)
  }
  deadlines.reviews = !settings && swept && byProject.size ? [{ ...legacyDeadline, at: now + REVIEW_EVERY_MS }] : next
  // Cloud no longer lists a task once it is past the days kept; what was reviewed of it goes then.
  const listed = new Set(owned.value.chats.map((c) => c.task))
  const held = readReviewed()
  const kept = Object.entries(held.tasks).filter(([t]) => listed.has(t))
  if (swept || kept.length !== Object.keys(held.tasks).length) {
    writeReviewed({ checkedAt: swept ? now : held.checkedAt, tasks: Object.fromEntries(kept) })
  }
  return check
}
