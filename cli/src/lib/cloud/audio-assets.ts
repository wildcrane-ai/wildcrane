import { setTimeout as delay } from 'node:timers/promises'
import { assetFileHash } from './task-assets-upload'
import { BoardError } from '../io'
import { pathAssetTransfers, readTaskAssetManifest, taskAssetRoute } from './path-assets-api'
import { transferTaskBlobs } from './path-assets-transfer'
import { call, type CloudCall } from './tasks'

const fail = (message: string, code?: string, retryable?: boolean) => new BoardError(message, { code, kind: code, retryable })

export async function audioCloudCall<T>(send: () => Promise<CloudCall<T>>, retries = 0): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const answer = await send()
    if (answer.ok) return answer.value
    if (!answer.retryable || attempt >= retries) throw fail(answer.error, answer.code, answer.retryable)
    await delay(answer.code === 'idempotency_in_progress' ? 5_000 : 1_000 * (attempt + 1))
  }
}

export async function uploadAudio(task: string, file: string, size: number, kind: string, key: string, contentType: string) {
  const extension = contentType === 'audio/wav' ? 'wav' : 'mp3'
  const path = `tools/${kind}/${key}/source.${extension}`
  const sha256 = await assetFileHash(file)
  const { project } = await audioCloudCall(() => call<{ project: string }>('GET', `/v1/tasks/${encodeURIComponent(task)}`))
  const sent = await transferTaskBlobs(pathAssetTransfers, task, project, project, [{ file, sha256, size }])
  if (!sent.ok) throw fail(sent.error, sent.code)
  for (let attempt = 0; ; attempt++) {
    const manifest = await audioCloudCall(() => readTaskAssetManifest(task), 2)
    const published = await call('PATCH', taskAssetRoute(task) + '/manifest', {
      base_revision: manifest.revision, upsert: {
        [path]: { kind: 'asset', source: { sha256, size, content_type: contentType }, variants: { original: { sha256 } } },
      },
    })
    if (published.ok) return { task, path, sha256 }
    if (published.code !== 'version_conflict' || attempt === 2) throw fail(published.error, published.code, published.retryable)
  }
}
