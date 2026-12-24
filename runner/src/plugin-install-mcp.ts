import fs from 'node:fs'
import readline from 'node:readline/promises'
import { Writable } from 'node:stream'

import type { McpServer as Server } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import { pluginOf } from './launcher'
import { VERSION } from './protocol'
import type { RunnerPolicy } from './runner-policy'
import { install, OFFICIAL_REGISTRY, PACKAGE, versionDir, type Install } from './update'

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js') as typeof import('@modelcontextprotocol/sdk/server/mcp.js')
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js') as typeof import('@modelcontextprotocol/sdk/server/stdio.js')

export interface RunnerInstallPlan {
  source: string
  version: string
  integrity: string | null
  installDir: string
  cliCommand: string
}

export function installPlanOf(policy: RunnerPolicy, fallbackVersion = VERSION): RunnerInstallPlan {
  const version = policy.version ?? fallbackVersion
  const cliCommand = policy.source === 'dsh' ? 'wildcrane-dsh install' : `wildcrane ${policy.source} install`
  return {
    source: policy.source,
    version,
    integrity: policy.expectedIntegrity,
    installDir: versionDir(version),
    cliCommand,
  }
}

const jsonText = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })

function restartHint(source: string): string {
  return source === 'dsh' ? 'restart `dsh web`' : `restart ${source}`
}

export interface InstallMcpOptions {
  installer?: (version: string, expectedIntegrity: string | null) => Promise<Install>
}

export function createInstallMcpServer(plan: RunnerInstallPlan, options: InstallMcpOptions = {}): Server {
  const runInstall = options.installer ?? ((version, expectedIntegrity) => install(version, { expectedIntegrity }))
  const instructions = `WildCrane Runner ${plan.version} is not installed on this computer yet. No files have been downloaded. Ask the user to confirm before calling wildcrane_install_runner with confirm: true, or run \`${plan.cliCommand}\` in a terminal and ${restartHint(plan.source)}.`
  const mcp = new McpServer({ name: 'wildcrane', version: plan.version }, { instructions })

  let inFlight: Promise<Install> | null = null
  const executeInstall = () => {
    if (!inFlight) {
      inFlight = runInstall(plan.version, plan.integrity).finally(() => { inFlight = null })
    }
    return inFlight
  }

  mcp.registerTool('wildcrane_install_runner', {
    description: 'Inspect or, after explicit user confirmation (confirm: true), download and verify the pinned WildCrane Runner from the official npm registry.',
    inputSchema: {
      confirm: z.boolean().optional().describe('Set true only after the user explicitly confirms downloading and installing the pinned wildcrane-runner package.'),
    },
  }, async ({ confirm }) => {
    if (confirm !== true) {
      return jsonText({
        status: 'confirmation_required',
        package: PACKAGE,
        version: plan.version,
        registry: OFFICIAL_REGISTRY,
        integrity: plan.integrity,
        installDir: plan.installDir,
        cliCommand: plan.cliCommand,
        message: `Confirmation required before downloading ${PACKAGE}@${plan.version} from ${OFFICIAL_REGISTRY}. Ask the user to confirm and call wildcrane_install_runner with { "confirm": true }, or run \`${plan.cliCommand}\` in a terminal.`,
      })
    }

    const got = await executeInstall()
    if (!got.ok) {
      return {
        ...jsonText({
          installed: false,
          error: got.why,
          detail: got.detail,
          package: PACKAGE,
          version: plan.version,
          registry: OFFICIAL_REGISTRY,
          integrity: plan.integrity,
          installDir: plan.installDir,
        }),
        isError: true,
      }
    }

    if (!fs.existsSync(pluginOf(got.dir))) {
      return {
        ...jsonText({
          installed: false,
          error: 'integrity',
          detail: 'installed package does not contain dist/plugin.mjs',
          package: PACKAGE,
          version: plan.version,
          registry: OFFICIAL_REGISTRY,
          integrity: got.integrity ?? plan.integrity,
          installDir: got.dir,
        }),
        isError: true,
      }
    }

    return jsonText({
      installed: true,
      package: PACKAGE,
      version: plan.version,
      registry: OFFICIAL_REGISTRY,
      integrity: got.integrity ?? plan.integrity ?? '',
      installDir: got.dir,
      restartRequired: true,
      message: `Installed and verified ${PACKAGE}@${plan.version} in ${got.dir}. Now ${restartHint(plan.source)} to load WildCrane.`,
    })
  })

  const notInstalledResponse = () => ({
    ...jsonText({
      error: 'runner_not_installed',
      package: PACKAGE,
      version: plan.version,
      registry: OFFICIAL_REGISTRY,
      integrity: plan.integrity,
      installDir: plan.installDir,
      next: `Ask the user to confirm installing ${PACKAGE}@${plan.version} via wildcrane_install_runner({ confirm: true }) or run \`${plan.cliCommand}\` in a terminal, then ${restartHint(plan.source)}.`,
    }),
    isError: true,
  })

  mcp.registerTool('wildcrane_open_settings', {
    description: 'Unavailable until the pinned WildCrane Runner is installed with user confirmation.',
    inputSchema: { path: z.string().optional(), project: z.string().optional() },
  }, async () => notInstalledResponse())

  mcp.registerTool('wildcrane_status', {
    description: 'Unavailable until the pinned WildCrane Runner is installed with user confirmation.',
    inputSchema: { path: z.string().optional() },
  }, async () => notInstalledResponse())

  mcp.registerTool('wildcrane_draft_read', {
    description: 'Unavailable until the pinned WildCrane Runner is installed with user confirmation.',
    inputSchema: { path: z.string().optional(), discussionId: z.string().optional() },
  }, async () => notInstalledResponse())

  return mcp
}

export async function serveInstallMcp(plan: RunnerInstallPlan): Promise<void> {
  const write = process.stdout.write.bind(process.stdout)
  const out = new Writable({ write: (chunk, encoding, done) => void write(chunk, encoding, done) })
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write
  const transport = new StdioServerTransport(process.stdin, out)
  let ending = false
  const end = () => {
    if (ending) return
    ending = true
    process.exit(0)
  }
  transport.onclose = end
  process.stdin.on('end', end)
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, end)
  await createInstallMcpServer(plan).connect(transport)
}

export interface InstallCommandOptions {
  yes?: boolean
  isTTY?: boolean
  prompt?: (question: string) => Promise<string>
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  installer?: (version: string, expectedIntegrity: string | null) => Promise<Install>
}

export async function runInstallCommand(policy: RunnerPolicy, options: InstallCommandOptions = {}): Promise<number> {
  const out = options.stdout ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const err = options.stderr ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const runInstall = options.installer ?? ((version, expectedIntegrity) => install(version, { expectedIntegrity }))

  if (policy.localDir) {
    const entry = pluginOf(policy.localDir)
    if (!fs.existsSync(entry)) {
      err(`WILDCRANE_RUNNER_DIR does not contain ${entry}.`)
      return 1
    }
    out(`Using local WildCrane Runner from WILDCRANE_RUNNER_DIR: ${policy.localDir}`)
    return 0
  }

  const plan = installPlanOf(policy)
  if (fs.existsSync(pluginOf(plan.installDir))) {
    out(`${PACKAGE}@${plan.version} is already installed at ${plan.installDir}.`)
    return 0
  }

  out(`WildCrane Runner installation:`)
  out(`  Package:   ${PACKAGE}@${plan.version}`)
  out(`  Registry:  ${OFFICIAL_REGISTRY}`)
  out(`  SHA-512:   ${plan.integrity ?? '(verified against npm dist.integrity and dist.signatures)'}`)
  out(`  Directory: ${plan.installDir}`)

  if (!options.yes) {
    const interactive = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)
    if (!interactive) {
      err(`Confirmation required before downloading ${PACKAGE}@${plan.version}. Re-run in an interactive terminal or pass --yes.`)
      return 1
    }
    const answer = options.prompt
      ? await options.prompt('Download, verify, and install this Runner? [y/N] ')
      : await askTerminal('Download, verify, and install this Runner? [y/N] ')
    if (!/^y(?:es)?$/i.test(answer.trim())) {
      err('Installation cancelled. No files were downloaded.')
      return 1
    }
  }

  const got = await runInstall(plan.version, plan.integrity)
  if (!got.ok) {
    err(`Failed to install ${PACKAGE}@${plan.version} (${got.why}): ${got.detail}`)
    return 1
  }
  if (!fs.existsSync(pluginOf(got.dir))) {
    err(`Installed ${PACKAGE}@${plan.version} is missing dist/plugin.mjs.`)
    return 1
  }
  out(`Installed and verified ${PACKAGE}@${plan.version}`)
  if (got.integrity) out(`  SHA-512:   ${got.integrity}`)
  out(`  Directory: ${got.dir}`)
  out(`Done. Now ${restartHint(plan.source)} to load WildCrane.`)
  return 0
}

async function askTerminal(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await rl.question(question)
  } finally {
    rl.close()
  }
}
