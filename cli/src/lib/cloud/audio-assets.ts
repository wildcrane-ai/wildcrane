import fs from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileSha256 } from './asset-files'
import { BoardError } from '../io'
import { requireResponse } from './response'
import { call, type CloudCall } from './tasks'

const fail = (message: string, code?: string, retryable?: boolean) => new BoardError(message, { code, kind: code, retryable })

type ToolUploadPurpose = 'transcription' | 'stem_separation'

interface ToolUploadReservation {
  id: string
  expires_at: string
  upload:
    | { method: 'PUT'; url: string }
    | {
      method: 'POST'
      url: string
      parts: { count: number; size: number; url: string }
    }
}

export async function audioCloudCall<T>(send: () => Promise<CloudCall<T>>, retries = 0): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const answer = await send()
    if (answer.ok) return answer.value
    if (!answer.retryable || attempt >= retries) throw fail(answer.error, answer.code, answer.retryable)
    await delay(answer.code === 'idempotency_in_progress' ? 5_000 : 1_000 * (attempt + 1))
  }
}

async function readSlice(file: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const buffer = Buffer.allocUnsafe(length)
  const handle = await fs.open(file, 'r')
  try {
    const { bytesRead } = await handle.read({ buffer, position: offset })
    if (bytesRead !== length) throw fail('The audio file changed during upload.')
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) as Uint8Array<ArrayBuffer>
  } finally {
    await handle.close()
  }
}

export async function uploadAudio(
  task: string, file: string, size: number, purpose: ToolUploadPurpose, contentType: string,
): Promise<string> {
  const sha256 = await fileSha256(file)
  const reservation = requireResponse(
    await audioCloudCall(() => call<ToolUploadReservation>('POST', '/v1/tool-uploads', {
      task, purpose, content_type: contentType, size, sha256,
    }), 2),
    'a tool upload reservation',
    value => /^tup_[0-9a-z_]+$/.test(value.id) && !!value.upload && typeof value.upload.url === 'string',
  )
  const { id, upload } = reservation
  if (upload.method === 'PUT') {
    const bytes = await readSlice(file, 0, size)
    await audioCloudCall(() => call('PUT', upload.url, new Blob([bytes], { type: contentType })), 2)
  } else {
    const { parts } = upload
    for (let part = 1; part <= parts.count; part++) {
      const offset = (part - 1) * parts.size
      const partBytes = await readSlice(file, offset, Math.min(parts.size, size - offset))
      const partUrl = parts.url.replace('{part}', String(part))
      await audioCloudCall(() => call('PUT', partUrl, new Blob([partBytes], { type: 'application/octet-stream' })), 2)
    }
    await audioCloudCall(() => call('POST', upload.url, undefined, undefined, { timeoutMs: 5 * 60_000 }), 2)
  }
  return id
}
