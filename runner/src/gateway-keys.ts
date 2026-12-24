// Local cache of Cloud's Ed25519 public keys for zero-roundtrip Gateway Grant verification.

import fs from 'node:fs'
import path from 'node:path'
import { runnerHome } from './home'

const keysFile = () => path.join(runnerHome(), 'gateway-keys.json')

let memoryKeys: Record<string, string> | null = null

function validKeyMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [kid, pub] of Object.entries(value)) {
    if (/^[A-Za-z0-9_-]{1,32}$/.test(kid) && typeof pub === 'string' && /^[A-Za-z0-9_-]{42,64}$/.test(pub)) {
      out[kid] = pub
    }
  }
  return out
}

export function updateGatewayKeys(keys: unknown): Record<string, string> {
  const clean = validKeyMap(keys)
  if (!Object.keys(clean).length) return getGatewayKeys()
  memoryKeys = clean
  try {
    const file = keysFile()
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(clean)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch {
    // Keep in-memory keys even if disk persistence fails.
  }
  return clean
}

export function getGatewayKeys(): Record<string, string> {
  if (memoryKeys && Object.keys(memoryKeys).length) return memoryKeys
  try {
    const loaded = validKeyMap(JSON.parse(fs.readFileSync(keysFile(), 'utf8')))
    if (Object.keys(loaded).length) {
      memoryKeys = loaded
      return loaded
    }
  } catch {
    // Not synced yet.
  }
  return {}
}

export function clearGatewayKeys(): void {
  memoryKeys = null
  try {
    fs.rmSync(keysFile(), { force: true })
  } catch {
    // Already removed.
  }
}
