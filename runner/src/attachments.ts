import fs from 'node:fs'
import path from 'node:path'

import { temporaryCloudFailure, type downloadJobAttachment, type Job } from './api'
import { runnerHome } from './home'

export const attachmentsOf = (job: Pick<Job, 'id'>) => path.join(runnerHome(), 'attachments', job.id)

export const jobImagePath = (job: Pick<Job, 'id'>, name: string, index: number) =>
  path.join(attachmentsOf(job), `${index + 1}-${path.basename(name)}`)

export async function downloadJobImages(job: Job, machine: string, download: typeof downloadJobAttachment, signal: AbortSignal) {
  fs.mkdirSync(attachmentsOf(job), { recursive: true, mode: 0o700 })
  for (const [index, image] of job.attachments.entries()) {
    if (image.content !== undefined) continue
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted()
      const result = await download(machine, job.id, index, image.bytes, signal)
      if (result.ok) {
        signal.throwIfAborted()
        fs.writeFileSync(jobImagePath(job, image.name, index), result.value, { mode: 0o600 })
        break
      }
      if (attempt === 3 || !temporaryCloudFailure(result)) {
        throw new Error(`Could not download image ${index + 1}: ${result.error}`)
      }
    }
  }
}

export function writeJobImages(job: Pick<Job, 'id' | 'attachments'>): string[] {
  if (!job.attachments.length) return []
  const dir = attachmentsOf(job)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return job.attachments.map((attachment, index) => {
    const file = jobImagePath(job, attachment.name, index)
    if (attachment.content === undefined) fs.accessSync(file, fs.constants.R_OK)
    else fs.writeFileSync(file, Buffer.from(attachment.content, 'base64'), { mode: 0o600 })
    return file
  })
}
