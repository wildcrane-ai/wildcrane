#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import * as esbuild from 'esbuild'

import { REQUIRE_SHIM } from '../../cli/scripts/shim.mjs'
import { selectTests } from '../../cli/scripts/test-options.mjs'
import { packageJsonPlugin } from './package-json.mjs'
import { settingsClientPlugin } from './settings-client.mjs'

const pkg = fileURLToPath(new URL('../', import.meta.url))
const testDir = path.join(pkg, 'test')
const args = process.argv.slice(2)
const files = fs.readdirSync(testDir).filter(file => file.endsWith('.test.ts'))
const selected = files.filter(file => file !== 'update-service.test.ts' || (args.length > 0 && process.env.TEST_PG_SOCKET))
const { tests, nodeArgs } = selectTests(selected, args)
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-test-'))

try {
  await esbuild.build({
    entryPoints: tests.map(file => path.join(testDir, file)),
    outdir: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outExtension: { '.js': '.mjs' },
    loader: { '.html': 'text', '.txt': 'text', '.md': 'text', '.svg': 'text', '.tsx': 'text', '.json': 'text' },
    define: { __RUNNER_VERSION__: '"0.0.0-test"', __AKB_VERSION__: '"0.0.0-test"', __AKB_CONTRACT__: '1' },
    legalComments: 'none',
    banner: { js: REQUIRE_SHIM },
    plugins: [packageJsonPlugin, settingsClientPlugin],
  })

  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AI4KANBAN_|KANBAN_|WILDCRANE_)/.test(key)))
  const home = path.join(output, 'home')
  const run = spawnSync(process.execPath, ['--test', ...nodeArgs, ...tests.map(file => path.join(output, file.replace(/\.ts$/, '.mjs')))], {
    cwd: pkg,
    stdio: 'inherit',
    env: { ...inherited, WILDCRANE_HOME: home, AI4KANBAN_HOME: home, AI4KANBAN_PATH_ONLY: '1', DO_NOT_TRACK: '1' },
  })
  if (run.error) throw run.error
  process.exitCode = run.status ?? 1
} finally {
  fs.rmSync(output, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
