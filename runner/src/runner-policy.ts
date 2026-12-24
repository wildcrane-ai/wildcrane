import fs from 'node:fs'
import path from 'node:path'

import { isSha512Integrity } from './update'

export const isRunnerVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.trim())

export interface ManifestRunnerPin {
  version: string | null
  integrity: string | null
}

export interface RunnerPolicy {
  source: string
  localDir: string | null
  pinned: boolean
  version: string | null
  expectedIntegrity: string | null
  autoUpdate: boolean
  requireConfirm: boolean
}

function parseBoolEnv(value: string | undefined): boolean | null {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return null
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false
  return null
}

export function readManifestRunnerPin(manifestRoot?: string): ManifestRunnerPin {
  if (!manifestRoot) return { version: null, integrity: null }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(manifestRoot, 'package.json'), 'utf8')) as {
      wildcrane?: { runner?: { version?: unknown; integrity?: unknown } }
    }
    const runner = raw.wildcrane?.runner
    const version = isRunnerVersion(runner?.version) ? runner.version.trim() : null
    const integrity = isSha512Integrity(runner?.integrity) ? runner.integrity.trim() : null
    return { version, integrity: version ? integrity : null }
  } catch {
    return { version: null, integrity: null }
  }
}

export function isPinnedRunnerMode(env: NodeJS.ProcessEnv = process.env, source?: string): boolean {
  if (env.WILDCRANE_RUNNER_DIR?.trim()) return true
  if (isRunnerVersion(env.WILDCRANE_RUNNER_PIN)) return true
  const autoUpdate = parseBoolEnv(env.WILDCRANE_RUNNER_AUTO_UPDATE)
  if (autoUpdate !== null) return !autoUpdate
  const host = source ?? env.WILDCRANE_RUNNER_KIND
  return host === 'dsh'
}

export function resolveRunnerPolicy(
  source: string | undefined,
  bundled?: string,
  options: { manifestRoot?: string; env?: NodeJS.ProcessEnv } = {},
): RunnerPolicy {
  const env = options.env ?? process.env
  const host = source ?? env.WILDCRANE_RUNNER_KIND ?? 'claude-code'
  const localDir = env.WILDCRANE_RUNNER_DIR?.trim() || null
  const envPin = isRunnerVersion(env.WILDCRANE_RUNNER_PIN) ? env.WILDCRANE_RUNNER_PIN.trim() : null
  const envSha = env.WILDCRANE_RUNNER_SHA512?.trim() || null
  const autoUpdateEnv = parseBoolEnv(env.WILDCRANE_RUNNER_AUTO_UPDATE)
  const confirmEnv = parseBoolEnv(env.WILDCRANE_RUNNER_REQUIRE_CONFIRM)
  const manifest = host === 'dsh' ? readManifestRunnerPin(options.manifestRoot) : { version: null, integrity: null }

  const autoUpdate = envPin ? false : (autoUpdateEnv ?? host !== 'dsh')
  const pinned = Boolean(localDir || envPin || !autoUpdate)
  const fallbackVersion = isRunnerVersion(bundled) ? bundled.trim() : null
  const version = envPin ?? (pinned ? (manifest.version ?? fallbackVersion) : fallbackVersion)
  const manifestIntegrity = version && manifest.version === version ? manifest.integrity : null
  const expectedIntegrity = envSha ?? manifestIntegrity
  const requireConfirm = localDir ? false : (confirmEnv ?? host === 'dsh')

  return {
    source: host,
    localDir,
    pinned,
    version,
    expectedIntegrity,
    autoUpdate,
    requireConfirm,
  }
}
