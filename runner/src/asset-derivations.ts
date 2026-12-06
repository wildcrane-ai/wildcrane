import { copyFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { DerivationClaim } from '../../preview-components/src/internal/asset-store'
import { transferTaskBlobs } from '../../cli/src/lib/cloud/path-assets-transfer'
import { assetFileHash, uploadAsset } from '../../cli/src/lib/cloud/task-assets-upload'
import { availableAssetProfiles, deriveAsset, inAssetScratch } from './asset-plugins'
import * as api from './api'
import { localAssetSource } from './local-assets'
import { logRunner } from './runner-log'

const POLL_MS = 60_000
const PROBE_MS = 60_000
const CLAIM_RETRY_SECONDS = [1, 5, 30]

async function perform(machine: string, profiles: string[], claim: DerivationClaim, controller: AbortController) {
  const { id, lease, source, target } = claim
  const fail = async (error_code: string, retryable: boolean) => {
    const finished = await api.finishAssetDerivation(id, { lease, error_code, retryable })
    return finished.ok ? finished.value : null
  }
  let renew = Promise.resolve()
  const timer = setInterval(() => {
    renew = renew.then(async () => {
      if (controller.signal.aborted) return
      const result = await api.claimAssetDerivation(machine, profiles, lease)
      if (result.ok && !result.value) controller.abort()
    })
  }, 40_000).unref()
  try {
    return await inAssetScratch(async folder => {
      const local = source.handle ? await localAssetSource(source.handle,source.sha256) : null
      const file = path.join(folder, 'source' + (local ? path.extname(local) : ''))
      if (local) await copyFile(local,file)
      else if (source.url) await api.downloadAssetSource(source.url,file,controller.signal)
      else throw new Error('The source is unavailable.')
      if (await assetFileHash(file) !== source.sha256) throw new Error('The source bytes no longer match.')
      const result = await deriveAsset(claim.profile,file,source.content_type,claim.params,controller.signal)
      controller.signal.throwIfAborted()
      const { size } = await stat(result.path)
      if (!size) throw new Error('The derived file is empty.')
      const sent = 'task' in target
        ? await (async () => {
            const digest = await assetFileHash(result.path)
            const project = claim.project!
            const scope = await api.readTaskAssetManifest(target.task)
            if (!scope.ok) return scope
            const transfer = await transferTaskBlobs(api.pathAssetTransfers, target.task, project, scope.value.transferScope ?? project,
              [{ file: result.path, sha256: digest, size }], { signal: controller.signal, derivation: { id, lease } })
            return transfer.ok ? { ok: true as const, value: transfer.value.get(digest)! } : transfer
          })()
        : await uploadAsset(api,target.artifact,{ file:result.path,type:result.content_type },undefined,undefined,{ id,lease })
      if (!sent.ok) return fail(sent.code ?? 'upload_failed', !sent.status || sent.status >= 500 || sent.status === 409)
      const finished = await api.finishAssetDerivation(id,{ lease,upload:sent.value,content_type:result.content_type,meta:result.meta })
      if (!finished.ok) throw new Error(finished.error)
      return null
    })
  } catch {
    if (!controller.signal.aborted) {
      logRunner('preview','failed',{ stage:'derivation',code:'derivation_failed' })
      return await fail('derivation_failed', true)
    }
    return null
  } finally { clearInterval(timer); await renew }
}

export function startAssetDerivations(machine: string) {
  let running = false
  let pending = false
  let claimFailures = 0
  let profiles: Promise<string[]> | undefined
  let nextProbe = -Infinity
  let active: AbortController | undefined
  let stopped = false
  let fallback: ReturnType<typeof setInterval> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  const retries = new Set<number>()

  const currentProfiles = () => {
    if (!profiles || Date.now() >= nextProbe) {
      nextProbe = Infinity
      profiles = availableAssetProfiles().finally(() => { nextProbe = Date.now() + PROBE_MS })
    }
    return profiles
  }

  const scheduleRetries = () => {
    clearTimeout(retryTimer)
    if (stopped || !retries.size) return
    const next = Math.min(...retries)
    retryTimer = setTimeout(() => {
      const now = Date.now()
      for (const at of retries) if (at <= now) retries.delete(at)
      scheduleRetries()
      if (now >= next) wake()
    }, Math.max(0, next - Date.now())).unref()
  }

  const retryAfter = (seconds: number) => {
    if (stopped) return
    retries.add(Date.now() + seconds * 1000)
    scheduleRetries()
  }

  const retryClaim = () => {
    const delay = CLAIM_RETRY_SECONDS[claimFailures++]
    if (delay) retryAfter(delay)
  }

  const drain = async () => {
    if (running || stopped) return
    running = true
    try {
      while (pending && !stopped) {
        pending = false
        const supported = await currentProfiles()
        if (stopped || !supported.length) continue
        const claimed = await api.claimAssetDerivation(machine, supported)
        if (!claimed.ok) {
          if (api.temporaryCloudFailure(claimed)) retryClaim()
          continue
        }
        claimFailures = 0
        if (stopped || !claimed.value) continue
        active = new AbortController()
        const delay = await perform(machine, supported, claimed.value, active)
        active = undefined
        if (delay) retryAfter(delay)
        pending = true
      }
    } catch {
      retryClaim()
    } finally { running = false; active = undefined }
  }

  const wake = () => {
    pending = true
    void drain()
  }
  const realtime = (online: boolean) => {
    if (stopped) return
    if (online) {
      clearInterval(fallback)
      fallback = undefined
    } else {
      fallback ??= setInterval(wake, POLL_MS).unref()
    }
  }

  realtime(false)
  wake()
  return {
    wake,
    realtime,
    currentProfiles,
    stop() {
      stopped = true
      clearInterval(fallback)
      clearTimeout(retryTimer)
      active?.abort()
    },
  }
}
