#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import * as esbuild from 'esbuild'

import { REQUIRE_SHIM } from './shim.mjs'
import { selectTests } from './test-options.mjs'

const pkg = fileURLToPath(new URL('../', import.meta.url))
const testDir = path.join(pkg, 'test')
const files = fs.readdirSync(testDir).filter(file => file.endsWith('.test.ts'))
const { tests, nodeArgs } = selectTests(files, process.argv.slice(2))
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-test-'))

try {
  await esbuild.build({
    entryPoints: tests.map(file => path.join(testDir, file)),
    outdir: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    outExtension: { '.js': '.mjs' },
    loader: { '.md': 'text', '.tsx': 'text', '.json': 'text' },
    legalComments: 'none',
    banner: { js: REQUIRE_SHIM },
  })
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AI4KANBAN_|KANBAN_|WILDCRANE_)/.test(key)))
  const run = spawnSync(process.execPath, ['--test', ...nodeArgs, ...tests.map(file => path.join(output, file.replace(/\.ts$/, '.mjs')))], {
    cwd: pkg,
    stdio: 'inherit',
    env: { ...inherited, AI4KANBAN_HOME: path.join(output, 'home'), AI4KANBAN_STUDIOS: path.join(pkg, '..', 'official'), AI4KANBAN_PATH_ONLY: '1', DO_NOT_TRACK: '1' },
  })
  if (run.error) throw run.error
  process.exitCode = run.status ?? 1
} finally {
  fs.rmSync(output, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
