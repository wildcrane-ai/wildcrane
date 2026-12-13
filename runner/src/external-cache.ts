import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { cacheEnv, cacheKeys } from '../../cli/src/lib/agent/cache-env'
import { DISCUSSION_ENV } from '../../cli/src/lib/agent/env'
import { spawnable } from '../../cli/src/lib/agent/spawnable'
import { runnerHome } from '../../cli/src/lib/machine/runner'

const run = promisify(execFile)

export async function externalCacheEnv(cwd: string | undefined) {
  const paths = cacheEnv({})
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, AI4KANBAN_RUNNER_RECEIPT: '1' }
    for (const key of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CURSOR_CONVERSATION_ID', 'KIMI_SESSION_ID',
      DISCUSSION_ENV, 'AI4KANBAN_CONTEXT_HISTORY_FILE']) delete env[key]

    const akb = path.resolve(runnerHome(), 'bin', 'cli', process.platform === 'win32' ? 'akb.cmd' : 'akb')
    const start = spawnable(akb, ['goal', 'context'], { cwd, env })
    const { stdout } = await run(start.command, start.args, { ...start.options, timeout: 3000, killSignal: 'SIGKILL' })
    const result = JSON.parse(stdout)
    if (result?.ok === true) {
      for (const key of cacheKeys) {
        const value = result.env?.[key]
        if (typeof value === 'string' && path.isAbsolute(value)) paths[key] = value
      }
    }
  } catch { /* A host can still use the paths printed in the context. */ }
  return paths
}
