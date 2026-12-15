import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { copyEnv } from '../locate'
import { spawnPrepared } from '../spawnable'
import { arr, obj, reasoningChoices, str, type ModelCatalog } from './models'
import { openCodeInitialized, spawnOpenCode } from './opencode-startup'

export async function discoverOpenCodeV2(binary: string, signal: AbortSignal): Promise<ModelCatalog> {
  const password = randomBytes(32).toString('base64url')
  const cwd = process.cwd()
  const env = { ...copyEnv(binary), OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password }
  const child = await spawnOpenCode(
    () => spawnPrepared(binary, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd, env, stdio: ['pipe', 'pipe', 'ignore'],
    }), env, cwd, signal,
  )
  child.stdin?.on('error', () => {})
  const lines = createInterface({ input: child.stdout! })
  const exited = new AbortController()
  child.once('exit', () => exited.abort())
  const probe = AbortSignal.any([signal, exited.signal])
  const close = () => lines.close()
  probe.addEventListener('abort', close, { once: true })
  try {
    if (probe.aborted) return { models: [] }
    for await (const line of lines) {
      let url: URL
      try { url = new URL(str(obj(JSON.parse(line)).url)) } catch { continue }
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) continue
      openCodeInitialized(child)
      const endpoint = new URL('/api/model', url)
      endpoint.searchParams.set('location[directory]', cwd)
      const headers = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` }
      // Earlier v2 servers can return an empty snapshot during activation; newer ones return 503.
      const emptyUntil = Date.now() + 2_000
      while (!probe.aborted) {
        const response = await fetch(endpoint, { headers, signal: probe, redirect: 'error' })
        if (response.ok) {
          const models = arr(obj(await response.json()).data).map(obj).flatMap(model => {
            const provider = str(model.providerID)
            const id = str(model.id)
            if (!provider || !id) return []
            const reasoning = reasoningChoices(arr(model.variants).map(item => str(obj(item).id)).filter(value => value !== 'default'))
            return [{ id: `${provider}/${id}`, name: str(model.name) || id, ...(reasoning.length ? { reasoning } : {}) }]
          })
          if (models.length || Date.now() >= emptyUntil) return { models }
        } else {
          await response.body?.cancel()
          if (response.status !== 503) break
        }
        await delay(200, undefined, { signal: probe })
      }
      break
    }
    return { models: [] }
  } finally {
    probe.removeEventListener('abort', close)
    close()
    child.stdin?.end()
    if (!exited.signal.aborted) {
      const stop = setTimeout(() => child.kill('SIGKILL'), 1000)
      stop.unref()
      child.once('exit', () => clearTimeout(stop))
    }
  }
}
