// What a plugin runs (#529): loads the matching Runner on this computer, or waits for user
// confirmation before downloading when required (default for dsh).

import './startup'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Windows starts this with whatever node the PATH has (server/bin/wildcrane.cmd).
if (Number(process.versions.node.split('.')[0]) < 24) {
  process.stderr.write('WildCrane needs Node.js 24 or later. Install it from https://nodejs.org, then restart.\n')
  process.exit(1)
}
const { useRunnerHome } = await import('./home')
const { installedPluginEntry, pluginEntry } = await import('./launcher')
const { installPlanOf, runInstallCommand, serveInstallMcp } = await import('./plugin-install-mcp')
const { VERSION } = await import('./protocol')
const { resolveRunnerPolicy } = await import('./runner-policy')
const { errno, logRunner, logRunnerOutput } = await import('./runner-log')

useRunnerHome()
const manifestRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const directInstall = process.argv[2] === 'install'
const source = directInstall ? 'dsh' : (process.argv[2] ?? 'claude-code')
const subcommand = directInstall ? 'install' : process.argv[3]
const extraArgs = directInstall ? process.argv.slice(3) : process.argv.slice(4)
const policy = resolveRunnerPolicy(source, VERSION, { manifestRoot })

if (subcommand === 'install') {
  const yes = extraArgs.includes('--yes') || extraArgs.includes('-y')
  const code = await runInstallCommand(policy, { yes })
  process.exit(code)
}

process.env.WILDCRANE_RUNNER_KIND = source
try {
  const existing = installedPluginEntry(policy, VERSION)
  if (existing) {
    await import(pathToFileURL(existing).href)
  } else if (policy.requireConfirm) {
    await serveInstallMcp(installPlanOf(policy, VERSION))
  } else {
    const entry = await pluginEntry(source, VERSION, { manifestRoot })
    if (entry) await import(pathToFileURL(entry).href)
    else {
      logRunner('launcher', 'startup_failed', { source, stage: 'plugin_entry', code: 'unavailable' })
      const message = 'WildCrane could not download its Runner. Check the network, then restart.\n'
      logRunnerOutput('launcher', 'stderr', message, { source })
      process.stderr.write(message)
      process.exit(1)
    }
  }
} catch (error) {
  logRunner('launcher', 'startup_failed', { source, stage: 'plugin_entry', code: errno(error) })
  logRunnerOutput('launcher', 'stderr', `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`, { source })
  throw error
}
