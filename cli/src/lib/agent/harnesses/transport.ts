import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

import { makeFailure } from '../retry'
import type { ContextWindow } from '../types'
import { streamFinished } from './shared/background'
import { type RunClient, type TurnEnd } from './shared/client'
import { type RunEvent } from './shared/events'
import { type StreamRenderer } from './shared/stream'
import { executionFailure } from './shared/failures'

export interface HarnessTurnInput {
  child: ChildProcess
  prompt: string
  cwd: string
  resumeId?: string
  restartPrompt?: string
  imageFiles?: readonly string[]
  signal?: AbortSignal
  /** Aborted with the attempt's idle timeout failure. */
  idleSignal?: AbortSignal
  prepareUntil?: number
  completed?(): boolean
  onEvent?(event: RunEvent): void
  onLog?(text: string): void
  onStderr?(text: string): void
  onSession?(id: string, restarted?: boolean): void
  onModel?(model: string): void
  onContext?(context: ContextWindow): void
  onActivity?(): void
  onTerminalFailure?(): void
  onSnapshot?(result: HarnessTurnResult): void
}

export interface HarnessTurnResult extends TurnEnd {
  sessionId?: string
  model?: string
  code?: number | null
  /** The raw total when the shared turn runner normalizes session-cumulative cost. */
  sessionCostUsd?: number
  backgroundActive?: boolean
}

export interface HarnessTransport {
  readonly argv: string[]
  readonly structured: boolean
  readonly managedProcess?: boolean
  readonly idleRecovery?: boolean
  readonly cancelOnAbort?: boolean
  readonly promptInput: 'argument' | 'stdin' | 'protocol'
  readonly note?: string
  readonly useImagePaths?: boolean
  prepareEnv?(env: NodeJS.ProcessEnv, cwd: string, log: (line: string) => void, signal?: AbortSignal): Promise<NodeJS.ProcessEnv>
  encodePrompt?(prompt: string): string
  fallback?(): HarnessTransport
  run(input: HarnessTurnInput): Promise<HarnessTurnResult>
  background?(): number | undefined
  activeCommand?(): boolean
}

export function protocolTransport(argv: string[], client: RunClient): HarnessTransport {
  return {
    argv,
    structured: !!client.structured,
    managedProcess: client.managedProcess,
    idleRecovery: client.idleRecovery,
    cancelOnAbort: client.cancelOnAbort,
    promptInput: 'protocol',
    background: client.background,
    activeCommand: client.activeCommand,
    async run(input) {
      const { child } = input
      if (!child.stdout || !child.stdin) throw new Error('The agent connection has no input or output pipe.')
      return client.turn({
        ...input, stdout: child.stdout, stdin: child.stdin,
        log: text => input.onLog?.(text),
        gotResumeId: (id, restarted) => input.onSession?.(id, restarted),
        gotModel: model => input.onModel?.(model),
        gotContext: input.onContext,
        event: input.onEvent,
        activity: input.onActivity,
      })
    },
  }
}

export function streamTransport(argv: string[], renderer: StreamRenderer, encodePrompt?: (prompt: string) => string): HarnessTransport {
  return {
    argv,
    structured: !!renderer.events,
    promptInput: encodePrompt ? 'stdin' : 'argument',
    encodePrompt,
    background: renderer.background,
    run(input) {
      const { child, signal } = input
      renderer.setRequiredImages?.([...(input.imageFiles ?? [])])
      const stdout = new StringDecoder()
      const stderr = new StringDecoder()
      let activity = 0
      let turns = 0
      const reading = (): HarnessTurnResult => ({
        ok: false,
        sessionId: renderer.resumeId?.(),
        model: renderer.model?.(),
        context: renderer.context?.(),
        result: renderer.result(),
        replyParts: renderer.replyParts?.(),
        costUsd: renderer.costUsd?.(),
        costIncomplete: renderer.costIncomplete?.(),
        usage: renderer.usage?.(),
        backgroundActive: !!renderer.background?.(),
      })
      const publish = (log: string) => {
        const version = renderer.activity?.() ?? 0
        if (version !== activity) { activity = version; input.onActivity?.() }
        const session = renderer.resumeId?.()
        if (session) input.onSession?.(session)
        const model = renderer.model?.()
        if (model) input.onModel?.(model)
        const context = renderer.context?.()
        if (context) input.onContext?.(context)
        if (log) input.onLog?.(log)
        for (const event of renderer.events?.() ?? []) input.onEvent?.(event)
        if (input.onSnapshot) input.onSnapshot(reading())
      }
      return new Promise(resolve => {
        const finish = (code: number | null, spawned?: Error) => {
          child.stdout?.off('data', fromOutput)
          child.stderr?.off('data', fromError)
          child.off('close', finish)
          child.off('error', onError)
          signal?.removeEventListener('abort', abort)
          const tail = stdout.end()
          if (tail) publish(renderer.push(tail))
          const errorTail = stderr.end()
          if (errorTail) fromErrorText(errorTail)
          publish(renderer.flush())
          const result = reading()
          const backgroundActive = !!result.backgroundActive && !input.completed?.()
          const failure = spawned ? executionFailure(spawned) : renderer.executionFailure?.()
            ?? (backgroundActive ? makeFailure('runtime', 'The agent exited with unfinished background tasks.', { code: 'background_unfinished' }) : undefined)
          const error = failure?.summary ?? renderer.failure?.()
            ?? (code === 0 ? undefined : `Agent exited with code ${code}.`)
          resolve({ ...result, ok: code === 0 && !error, code, error, failure, backgroundActive })
        }
        const fromOutput = (chunk: Buffer) => {
          publish(renderer.push(stdout.write(chunk)))
          if (renderer.terminalFailure?.()) input.onTerminalFailure?.()
          const count = renderer.turns?.().length ?? 0
          if (count !== turns && input.completed?.()) return finish(0)
          turns = count
          if (encodePrompt && streamFinished(renderer) && !child.stdin?.writableEnded) child.stdin?.end()
        }
        const fromErrorText = (text: string) => {
          renderer.stderr?.(text)
        }
        const fromError = (chunk: Buffer) => fromErrorText(stderr.write(chunk))
        const onError = (error: Error) => finish(null, error)
        const abort = () => finish(null)
        child.stdout?.on('data', fromOutput)
        child.stderr?.on('data', fromError)
        child.once('close', finish)
        child.once('error', onError)
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) return abort()
        child.stdin?.on('error', () => {})
        if (encodePrompt) child.stdin?.write(encodePrompt(input.prompt))
        else child.stdin?.end()
      })
    },
  }
}
