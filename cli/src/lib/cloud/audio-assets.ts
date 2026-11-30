import { open, readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { assetFileHash } from './task-assets-upload'
import { BoardError } from '../io'
import { requireResponse } from './response'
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
  const label = kind === 'transcribe' ? 'Transcription' : 'Stem separation'
  const extension = contentType === 'audio/wav' ? 'wav' : 'mp3'
  const artifact = requireResponse(await audioCloudCall(() => call<{ id: string }>('POST',
    `/v1/tasks/${encodeURIComponent(task)}/artifacts`, { type: 'asset', name: `${label} ${key}.${extension}` }, `${kind}-artifact-${key}`), 3),
  'an audio artifact id', value => /^art_[0-9a-z_]+$/.test(value.id))
  const routes = `/v1/artifacts/${artifact.id}`
  const sha256 = await assetFileHash(file)
  const upload = requireResponse(await audioCloudCall(() => call<{ id: string; reused?: boolean; parts?: { count: number; size: number } }>('POST',
    `${routes}/uploads`, { content_type: contentType, size, sha256 }), 5),
  'an audio upload id', value => /^upl_[0-9a-z_]+$/.test(value.id))
  const uploadRoute = `/v1/uploads/${upload.id}`
  if (!upload.reused && upload.parts) {
    const { count, size: partSize } = upload.parts
    if (!Number.isSafeInteger(partSize) || partSize < 1 || count !== Math.ceil(size / partSize)) {
      throw fail('Cloud did not return valid audio upload parts.')
    }
    const input = await open(file, 'r')
    try {
      for (let part = 1; part <= count; part++) {
        const offset = (part - 1) * partSize
        const bytes = Buffer.allocUnsafe(Math.min(partSize, size - offset))
        let read = 0
        while (read < bytes.length) {
          const { bytesRead } = await input.read(bytes, read, bytes.length - read, offset + read)
          if (!bytesRead) throw fail('The audio file ended before the upload was complete.')
          read += bytesRead
        }
        const body = new Blob([bytes], { type: contentType })
        await audioCloudCall(() => call('PUT', `${uploadRoute}/parts/${part}`, body), 3)
      }
    } finally {
      await input.close()
    }
    await audioCloudCall(() => call('POST', `${uploadRoute}/complete`))
  } else if (!upload.reused) {
    const body = new Blob([await readFile(file)], { type: contentType })
    await audioCloudCall(() => call('PUT', uploadRoute, body))
  }
  const version = requireResponse(await audioCloudCall(() => call<{ version: number }>('POST', `${routes}/versions`,
    { asset: { layout: 'file', entry: { source: { content_type: contentType, size, sha256 }, variants: { original: { upload: upload.id } } } } }, `${kind}-version-${key}`), 3),
  'an audio artifact version', value => Number.isSafeInteger(value.version) && value.version > 0)
  return { artifact: artifact.id, version: version.version }
}
