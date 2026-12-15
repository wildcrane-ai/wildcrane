import { copyFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { assetSlug, type DerivationClaim } from '../../preview-components/src/internal/asset-store'
import { transferTaskBlobs, type AssetTransferApi } from '../../cli/src/lib/cloud/path-assets-transfer'
import { assetFileHash } from '../../cli/src/lib/cloud/task-assets-upload'
import { availableAssetProfiles, deriveAsset, inAssetScratch } from './asset-plugins'
import * as api from './api'
import { localAssetSource } from './local-assets'
import { logRunner } from './runner-log'

const POLL_MS = 60_000
const PROBE_MS = 60_000
const CLAIM_RETRY_SECONDS = [1, 5, 30]
const UPLOAD_RETRY_MS = [1000, 2000]

type Problem = Extract<api.Call<never>, { ok: false }>

function retryableUpload({ code, status }: Pick<Problem, 'code' | 'status'>) {
  if (status && [400, 401, 402, 403, 404, 410, 413, 422].includes(status)) return false
  if (status === 429) return code !== 'daily_write_budget_reached' && code !== 'quota_exceeded'
  return code === 'timeout' || api.temporaryCloudFailure({ code, status })
}

async function perform(machine: string, profiles: string[], claim: DerivationClaim, controller: AbortController) {
  const { id, lease, source, target } = claim
  const { signal } = controller
  let stage = 'derivation'
  const logFailure = (code: string, status?: number) => logRunner('preview', 'failed', { derivation: id, stage, code, status })
  const codeOf = ({ code, status }: Pick<Problem, 'code' | 'status'>) =>
    code && assetSlug.test(code) ? code : status ? 'upload_failed' : 'unreachable'
  const step = async <T>(name: string, stepSignal: AbortSignal, request: () => Promise<api.Call<T>>) => {
    stage = name
    for (let attempt = 0; ; attempt++) {
      stepSignal.throwIfAborted()
      const answer = await request()
      stepSignal.throwIfAborted()
      const delay = UPLOAD_RETRY_MS[attempt]
      if (answer.ok || !delay || !retryableUpload(answer)) return answer
      logFailure(codeOf(answer), answer.status)
      await pause(delay, undefined, { signal: stepSignal })
    }
  }
  const fail = async (error_code: string, retryable: boolean, status?: number) => {
    if (signal.aborted) return null
    logFailure(error_code, status)
    const finished = await step('report_derivation', signal, () => api.finishAssetDerivation(id, { lease, error_code, retryable }, signal))
    if (!finished.ok) logFailure(codeOf(finished), finished.status)
    return finished.ok ? finished.value : null
  }
  let deadline: ReturnType<typeof setTimeout> | undefined
  const trackLease = (expires: string) => {
    clearTimeout(deadline)
    deadline = setTimeout(() => controller.abort(), Math.max(0, Date.parse(expires) - Date.now())).unref()
  }
  trackLease(claim.expires_at)
  let renew = Promise.resolve()
  const timer = setInterval(() => {
    renew = renew.then(async () => {
      if (signal.aborted) return
      const result = await api.claimAssetDerivation(machine, profiles, lease, signal)
      if (result.ok && result.value) {
        if (!signal.aborted) trackLease(result.value.expires_at)
      }
      else if (result.ok || !retryableUpload(result)) controller.abort()
    })
  }, 40_000).unref()
  try {
    return await inAssetScratch(async folder => {
      const local = source.handle ? await localAssetSource(source.handle,source.sha256) : null
      const file = path.join(folder, 'source' + (local ? path.extname(local) : ''))
      if (local) await copyFile(local,file)
      else if (source.url) await api.downloadAssetSource(source.url,file,signal)
      else throw new Error('The source is unavailable.')
      if (await assetFileHash(file) !== source.sha256) return fail('integrity', false)
      signal.throwIfAborted()
      const result = await deriveAsset(claim.profile,file,source.content_type,claim.params,signal)
      signal.throwIfAborted()
      const { size } = await stat(result.path)
      if (!size) return fail('integrity', false)
      if (!('task' in target)) return fail('legacy_derivation_retired', false)
      const digest = await assetFileHash(result.path)
      const project = claim.project!
      const scope = await step('asset_manifest', signal, () => api.readTaskAssetManifest(target.task, signal))
      if (!scope.ok) return fail(codeOf(scope), retryableUpload(scope), scope.status)
      const uploads = api.pathAssetTransfers
      const retrying: AssetTransferApi = {
        check: (task, blobs, stop, derivation) => step('create_upload', stop, () => uploads.check(task, blobs, stop, derivation)),
        claim: (url, stop) => step('claim_upload', stop, () => uploads.claim(url, stop)),
        put: (url, bytes, stop) => step(url.includes('/parts/') ? 'upload_part' : 'upload', stop, () => uploads.put(url, bytes, stop)),
        complete: (url, stop) => step('complete_upload', stop, () => uploads.complete(url, stop)),
      }
      const sent = await transferTaskBlobs(retrying, target.task, project, scope.value.transferScope ?? project,
        [{ file: result.path, sha256: digest, size }], { signal, derivation: { id, lease } })
      if (!sent.ok) return fail(codeOf(sent), retryableUpload(sent), sent.status)
      const body = { lease, upload: sent.value.get(digest)!, content_type: result.content_type, meta: result.meta }
      const finished = await step('finish_derivation', signal, () => api.finishAssetDerivation(id, body, signal))
      if (!finished.ok) return fail(codeOf(finished), retryableUpload(finished), finished.status)
      return null
    })
  } catch {
    return await fail('derivation_failed', true).catch(() => null)
  } finally {
    clearInterval(timer)
    await renew
    clearTimeout(deadline)
  }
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
