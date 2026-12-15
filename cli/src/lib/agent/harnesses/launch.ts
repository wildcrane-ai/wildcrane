import { StringDecoder } from 'node:string_decoder'
import { attachmentPaths } from '../pictures'
import { ownCost } from '../own-cost'
import { makeFailure } from '../retry'
import { createStderrFilter } from './shared/stream'
import { executionFailure } from './shared/failures'
import { harnessByName } from './index'
import type { HarnessName } from './names'
import { openCodeInitialized } from './opencode-startup'
import type { HarnessTurnInput, HarnessTurnResult } from './transport'
import { imageDelivery, planHarness, type HarnessPlan, type HarnessPlanRequest, type ImageDelivery } from './shared/planning'

export { commandOf, installedCommand, pinnedBy, sessionArgs, startableBinary, type HarnessPlan, type HarnessPlanRequest, type ImageDelivery } from './shared/planning'

export function resolveImageDelivery(harness: HarnessName, files: readonly string[]): ImageDelivery {
  return imageDelivery(harnessByName(harness)!, files)
}

export function resolveForkStrategy(harness: string, resumeId?: string | null): 'native' | 'transcript_fallback' {
  return resumeId && harnessByName(harness)?.capabilities.forks ? 'native' : 'transcript_fallback'
}

export const usesProtocolFork = (harness: string): boolean =>
  !!harnessByName(harness)?.protocolFork

export function planHarnessTurn(req: HarnessPlanRequest): HarnessPlan {
  return planHarness(harnessByName(req.harness)!, req)
}

const imagePrompt = (plan: HarnessPlan, prompt: string) =>
  plan.images.mode === 'path' ? prompt + attachmentPaths(plan.images.files) : prompt

export function promptInput(plan: HarnessPlan, prompt: string, writePrompt?: (prompt: string) => string) {
  const { command, args, transport } = plan
  const text = imagePrompt(plan, prompt)
  if (transport.promptInput !== 'argument') return { command, args }
  const overLimit = process.platform === 'win32'
    ? [command, ...args, text].join(' ').replace(/["\\]/g, '\\$&').length > 7_000
    : Buffer.byteLength(text) > 96 * 1024
  return { command, args: [...args, writePrompt && overLimit ? writePrompt(text) : text] }
}

export async function executeHarnessTurn(
  plan: HarnessPlan,
  input: HarnessTurnInput,
  options?: { previousSessionCostUsd?: number | null },
): Promise<HarnessTurnResult> {
  const resumeId = input.resumeId ?? plan.resumeId ?? undefined
  let sessionId: string | undefined
  let model: string | undefined
  let context: HarnessTurnResult['context']
  const harness = harnessByName(plan.harness)!
  const { costAccounting, costSources } = harness.capabilities
  const cumulative = costAccounting === 'session_cumulative'
  const firstSource = costSources?.[0]?.source
  const singleSource = costSources?.every(({ source }) => source === firstSource) ? firstSource : undefined
  const normalize = (result: HarnessTurnResult): HarnessTurnResult => {
    const costUsd = cumulative ? ownCost(result.costUsd, options?.previousSessionCostUsd) : result.costUsd
    return {
      ...result,
      sessionId: sessionId ?? result.sessionId ?? resumeId,
      model: model ?? result.model,
      context: harness.contextFromResult ? result.context : result.context ?? context,
      ...(cumulative ? { sessionCostUsd: result.costUsd } : {}),
      costUsd,
      costSource: costUsd === undefined ? undefined : result.costSource ?? singleSource,
    }
  }
  const { child } = input
  let stderrTail = ''
  const stderr = createStderrFilter(plan.quietStderr)
  const decoder = new StringDecoder()
  const emitStderr = (chunk: string) => {
    const text = stderr.push(chunk)
    if (text) {
      stderrTail = (stderrTail + text).slice(-4_000)
      input.onStderr?.(text)
    }
  }
  const readError = (chunk: Buffer) => emitStderr(decoder.write(chunk))
  child.stderr?.on('data', readError)
  let end: HarnessTurnResult
  try {
    end = await plan.transport.run({
      ...input,
      resumeId,
      prompt: imagePrompt(plan, input.prompt),
      restartPrompt: input.restartPrompt === undefined ? undefined : imagePrompt(plan, input.restartPrompt),
      imageFiles: plan.images.mode === 'protocol' || plan.transport.promptInput !== 'protocol' ? plan.images.files : undefined,
      onSession(id, restarted) {
        if (sessionId === id && !restarted) return
        if (!sessionId || restarted) sessionId = id
        input.onSession?.(id, restarted)
      },
      onModel(name) {
        if (model === name) return
        model = name
        input.onModel?.(name)
      },
      onContext(reading) {
        context = reading
        input.onContext?.(reading)
      },
      onEvent(event) {
        if (plan.harness === 'opencode' && event.kind === 'phase' && event.data.phase === 'initialized') openCodeInitialized(child)
        input.onEvent?.(event)
      },
      onSnapshot: input.onSnapshot && (result => input.onSnapshot!(normalize(result))),
    })
  } catch (error) {
    const failure = executionFailure(error)
    end = { ok: false, error: failure.summary, failure }
  } finally {
    child.stderr?.off('data', readError)
    emitStderr(decoder.end())
    const rest = stderr.flush()
    if (rest) {
      stderrTail = (stderrTail + rest).slice(-4_000)
      input.onStderr?.(rest)
    }
  }
  const error = end.error?.startsWith('Agent exited with code ') ? stderrTail.trim() || end.error : end.error
  const failure = end.failure ?? (!end.ok && error && !input.signal?.aborted ? makeFailure('runtime', error, { code: 'execution_failed' }) : undefined)
  return normalize({ ...end, error, failure })
}
