import fs from 'node:fs'
import path from 'node:path'

import type { Job, ReplyContext, ReplyHistoryMessage } from './api'
import { applyPromptBlocks, contextFingerprint, type PromptBlock, type SentContext } from '../../cli/src/lib/agent/runtime-context'

const empty = contextFingerprint('')

export function replyPrompt(input: NonNullable<Job['replyInput']>, turn: {
  initialize: boolean
  blocks: PromptBlock[]
  task?: { previous?: SentContext }
  discussion?: { previous?: SentContext }
  diagnostics: string[]
  textFiles: string
  continuation?: string
}): { prompt: string; context?: ReplyContext; sent?: SentContext } {
  const parts = [...turn.diagnostics]
  if (turn.continuation && !turn.discussion) {
    const prompt = [...parts, turn.textFiles, turn.continuation].filter(Boolean).join('\n\n')
    return { prompt }
  }

  const { task, discussion } = turn
  const mode = turn.initialize ? 'initialize' : 'updates-only'
  let sent: SentContext | undefined
  let context: ReplyContext | undefined
  if (task) {
    const prior = input.previousContext
    const previous = task.previous ?? (!turn.initialize && prior ? {
      review: prior.review === empty ? '' : prior.review,
      config: prior.setup === empty ? '' : prior.setup,
    } : undefined)
    const update = applyPromptBlocks(turn.blocks, previous, mode)
    parts.push(...update.parts)
    sent = update.sent
    context = { review: sent.review || empty, setup: sent.config || empty }
  } else if (discussion) {
    const update = applyPromptBlocks(turn.blocks, discussion.previous, mode)
    parts.push(...update.parts)
    sent = update.sent
  } else {
    parts.push(...turn.blocks.filter(block => turn.initialize || block.key === 'cache-paths').map(block => block.text))
  }
  return {
    prompt: [...parts, turn.textFiles, turn.continuation ?? input.body].filter(Boolean).join('\n\n'),
    sent,
    context,
  }
}

export function writeReplyHistory(dir: string, messages: ReplyHistoryMessage[] | string): string | undefined {
  const history = typeof messages === 'string' ? messages : messages.map(({ role, body, image_names }) => {
    const pictures = image_names?.length ? `[Pictures: ${image_names.join(', ')}]` : ''
    return `${role === 'user' ? 'User' : 'Agent'}: ${[body, pictures].filter(Boolean).join('\n\n')}`
  }).join('\n\n')
  return history ? writeContextFile(dir, 'history.md', history + '\n') : undefined
}

export function writeReplyPrompt(dir: string, prompt: string) {
  const file = writeContextFile(dir, 'prompt.txt', prompt)
  return `Read the complete conversation turn at "${file}" and answer the user's message in it.`
}

function writeContextFile(dir: string, name: string, text: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(fs.mkdtempSync(path.join(dir, 'context-')), name)
  fs.writeFileSync(file, text, { mode: 0o400, flag: 'wx' })
  return file
}
