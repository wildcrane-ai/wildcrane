import { copyFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { DerivationClaim } from '../../artifact-sdk/src/internal/asset-store'
import { assetFileHash, uploadAsset } from '../../cli/src/lib/cloud/task-assets-upload'
import { availableAssetProfiles, deriveAsset, inAssetScratch } from './asset-plugins'
import * as api from './api'
import { localAssetSource } from './local-assets'
import { logRunner } from './runner-log'

async function perform(machine: string, profiles: string[], claim: DerivationClaim, controller: AbortController) {
  const { id, lease, source, target } = claim
  let renew = Promise.resolve()
  const timer = setInterval(() => {
    renew = renew.then(async () => {
      const result = await api.claimAssetDerivation(machine, profiles, lease)
      if (result.ok && !result.value) controller.abort()
    })
  }, 40_000).unref()
  try {
    await inAssetScratch(async folder => {
      const local = source.handle ? await localAssetSource(source.handle,source.sha256) : null
      const file = path.join(folder, 'source' + (local ? path.extname(local) : ''))
      if (local) await copyFile(local,file)
      else if (source.url) await api.downloadAssetSource(source.url,file,controller.signal)
      else throw new Error('The source is unavailable.')
      if (await assetFileHash(file) !== source.sha256) throw new Error('The source bytes no longer match.')
      const result = await deriveAsset(claim.profile,file,source.content_type,claim.params,controller.signal)
      controller.signal.throwIfAborted()
      if (!(await stat(result.path)).size) throw new Error('The derived file is empty.')
      const sent = await uploadAsset(api,target.artifact,{ file:result.path,type:result.content_type },undefined,undefined,{ id,lease })
      if (!sent.ok) {
        await api.finishAssetDerivation(id,{ lease,error_code:sent.code ?? 'upload_failed',retryable:!sent.status || sent.status >= 500 || sent.status === 409 })
        return
      }
      const finished = await api.finishAssetDerivation(id,{ lease,upload:sent.value,content_type:result.content_type,meta:result.meta })
      if (!finished.ok) throw new Error(finished.error)
    })
  } catch {
    if (!controller.signal.aborted) {
      logRunner('preview','failed',{ stage:'derivation',code:'derivation_failed' })
      await api.finishAssetDerivation(id,{ lease,error_code:'derivation_failed',retryable:true })
    }
  } finally { clearInterval(timer); await renew }
}

export function startAssetDerivations(machine: string) {
  let running = false
  let profiles: string[] = []
  let nextProbe = 0
  let active: AbortController | undefined
  let stopped = false
  const poll = async () => {
    if (running || stopped) return
    running = true
    try {
      if (Date.now() >= nextProbe) {
        profiles = await availableAssetProfiles()
        nextProbe = Date.now()+60_000
      }
      if (!profiles.length) return
      const claimed = await api.claimAssetDerivation(machine,profiles)
      if (stopped || !claimed.ok || !claimed.value) return
      active = new AbortController()
      await perform(machine,profiles,claimed.value,active)
    } finally { running = false; active = undefined }
  }
  const timer = setInterval(() => void poll().catch(() => {}),5000).unref()
  return () => { stopped = true; clearInterval(timer); active?.abort() }
}
