import './startup'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { useRunnerHome } from './home'
import { launch } from './launcher'
import { terminalSettings } from './settings-terminal'
import { VERSION } from './protocol'
import { captureRunnerOutput } from './runner-log'

const dir = path.dirname(fileURLToPath(import.meta.url))
const mcpIndex = process.argv.indexOf('--mcp')
if (mcpIndex !== -1) {
  const next = process.argv[mcpIndex + 1]
  const host = next && !next.startsWith('-') ? next : undefined
  process.argv = host ? [process.argv[0]!, process.argv[1]!, host] : [process.argv[0]!, process.argv[1]!]
  import(pathToFileURL(path.join(dir, 'plugin.mjs')).href).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exit(1)
  })
} else {
  useRunnerHome()
  // The Runner this package ships sits beside this file in dist/.
  const entry = path.join(dir, 'runner.mjs')
  const settings = process.argv.includes('--settings')
  captureRunnerOutput('launcher', { source: 'terminal' }, settings)
  if (settings) {
    terminalSettings(entry).catch(() => { process.stderr.write('无法打开本机设置，请重试。\n'); process.exitCode = 1 })
  } else launch({ version: VERSION, entry }).then((code) => process.exit(code))
}
