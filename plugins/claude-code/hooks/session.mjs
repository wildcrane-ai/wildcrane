// Tells the model this session's id, which discuss-goal keeps its goals under, and puts the plugin's
// `akb` first on the PATH of a session started by hand. ZCode runs this plugin too, with no
// CLAUDE_ENV_FILE: there the model passes the id and finds `akb` itself, as in Cursor.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`
const akbDir = path.resolve(process.env.WILDCRANE_HOME || path.join(os.homedir(), '.wildcrane'), 'bin', 'cli')
const akb = path.join(akbDir, process.platform === 'win32' ? 'akb.cmd' : 'akb')

let input = ''
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', async () => {
  if (process.env.WILDCRANE_JOB) return
  const file = process.env.CLAUDE_ENV_FILE
  const { cwd, session_id: session } = JSON.parse(input || '{}')
  if (file) {
    // The name the flows print: the running copy's own path otherwise, and "no `akb` on this machine".
    let env = `export PATH=${quote(akbDir)}:"$PATH"\nexport AI4KANBAN_COMMAND=akb\n`
    if (session) env += `export CLAUDE_CODE_SESSION_ID=${quote(session)}\n`
    try {
      const { externalCacheEnv } = await import('../server/dist/cache-paths.mjs')
      for (const [key, value] of Object.entries(await externalCacheEnv(cwd))) {
        env += value === undefined ? `unset ${key}\n` : `export ${key}=${quote(value)}\n`
      }
    } catch {}
    try { fs.appendFileSync(file, env) } catch {}
  }
  if (!session) return
  const additionalContext = process.env.ZCODE_PLUGIN_ROOT && !file
    ? `WildCrane: run the executable at \`${akb}\` for \`akb\` commands (quote the path), and set \`CLAUDE_CODE_SESSION_ID=${session}\` for discuss-goal.`
    : `WildCrane: this Claude Code session's id is ${session}. Use akb for WildCrane commands.`
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }))
})
