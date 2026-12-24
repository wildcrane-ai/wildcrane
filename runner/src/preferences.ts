import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { runnerHome } from './home'

export type OrcaDispatch = 'auto' | 'off'

export interface RunnerPreferences {
  acceptAlphaUpdates?: boolean
  orcaDispatch?: OrcaDispatch
}

const file = () => path.join(runnerHome(), 'preferences.json')
function read(): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch { return {} }
}

function write(patch: Partial<RunnerPreferences>): void {
  const target = file(), temporary = `${target}.${crypto.randomUUID()}.tmp`
  fs.mkdirSync(runnerHome(), { recursive: true, mode: 0o700 })
  try {
    fs.writeFileSync(temporary, JSON.stringify({ ...read(), ...patch }) + '\n', { mode: 0o600 })
    fs.renameSync(temporary, target)
  } finally { fs.rmSync(temporary, { force: true }) }
}

export const acceptAlphaUpdates = () => read().acceptAlphaUpdates === true
export const saveAlphaUpdates = (value: boolean): void => write({ acceptAlphaUpdates: value })

export const orcaDispatch = (): OrcaDispatch => (read().orcaDispatch === 'off' ? 'off' : 'auto')
export const saveOrcaDispatch = (value: OrcaDispatch): void => write({ orcaDispatch: value })
