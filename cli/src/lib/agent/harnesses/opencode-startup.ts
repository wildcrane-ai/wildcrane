import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { CONVERSATION_MS } from '../../shared/conversation'

const queue = new Map<string, Promise<void>>()
const initializing = new WeakMap<ChildProcess, () => void>()

function dataKey(env: NodeJS.ProcessEnv, cwd: string): string {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  const data = path.resolve(cwd, env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode')
  // The database directory may not exist on the first launch; resolve its existing ancestors.
  let real = data
  for (let dir = data; ; dir = path.dirname(dir)) {
    try { real = path.resolve(realpathSync.native(dir), path.relative(dir, data)); break } catch {}
    if (dir === path.dirname(dir)) break
  }
  return process.platform === 'win32' ? real.toLowerCase() : real
}

export async function spawnOpenCode<T extends ChildProcess>(
  start: () => T, env: NodeJS.ProcessEnv, cwd: string, signal?: AbortSignal,
): Promise<T> {
  const key = dataKey(env, cwd)
  const timeout = AbortSignal.timeout(CONVERSATION_MS.prepare)
  const waiting = signal ? AbortSignal.any([signal, timeout]) : timeout
  waiting.throwIfAborted()
  const previous = queue.get(key)
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  const tail = previous ? previous.then(() => promise) : promise
  queue.set(key, tail)
  void tail.then(() => { if (queue.get(key) === tail) queue.delete(key) })
  try {
    if (previous) {
      let cancel!: () => void
      const aborted = new Promise<never>((_, reject) => { cancel = () => reject(waiting.reason) })
      waiting.addEventListener('abort', cancel, { once: true })
      try { await Promise.race([previous, aborted]) }
      finally { waiting.removeEventListener('abort', cancel) }
    }
    waiting.throwIfAborted()
    const child = start()
    const finish = () => {
      child.off('exit', finish)
      child.off('close', finish)
      initializing.delete(child)
      release()
    }
    initializing.set(child, finish)
    child.once('exit', finish).once('close', finish)
    await once(child, 'spawn')
    return child
  } catch (error) {
    release()
    throw error
  }
}

export function openCodeInitialized(child: ChildProcess): void {
  initializing.get(child)?.()
}
