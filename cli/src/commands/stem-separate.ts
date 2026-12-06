import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isTaskAssetPath } from '../../../preview-components/src/internal/task-assets'
import { readTaskAssetManifest, taskAssetRoute } from '../lib/cloud/path-assets-api'
import { audioCloudCall, uploadAudio } from '../lib/cloud/audio-assets'
import { audioOutputPath, encodeMp3, prepareAudio } from '../lib/cloud/audio-file'
import { invalidResponse, requireResponse } from '../lib/cloud/response'
import { call, workspaceTask } from '../lib/cloud/tasks'
import { BoardError, say } from '../lib/io'
import { STEM_MAX_BYTES, STEM_MAX_SECONDS, type AudioFile, type StemSeparationJob } from '../lib/shared/stem-separation'

type Options = { job?: string; vocals: string; background: string }

const jobId = /^stem_[0-9a-z_]{1,64}$/
const route = '/v1/stem-separations'
const fail = (message: string, code = 'bad_request', retryable?: boolean) =>
  new BoardError(message, { code, kind: code, retryable })
const isAudioFile = (value: AudioFile | undefined) =>
  !!value && ('task' in value ? /^task_[0-9a-z_]{1,64}$/.test(value.task) && isTaskAssetPath(value.path) && /^[0-9a-f]{64}$/.test(value.sha256)
    : /^art_[0-9a-z_]{1,64}$/.test(value.artifact) && Number.isSafeInteger(value.version) && value.version > 0)

async function poll(id: string): Promise<Extract<StemSeparationJob, { status: 'done' }>> {
  const deadline = Date.now() + 35 * 60_000
  let interval = 1_000
  while (Date.now() < deadline) {
    const answer = await call<StemSeparationJob>('GET', `${route}/${id}`, undefined, undefined, { allowResultError: true })
    if (answer.ok) {
      const job = answer.value
      if (job.id === id && job.status === 'failed' && job.error?.message) {
        const { code, message, retryable } = job.error
        throw new BoardError(message, { id, code, kind: code, retryable })
      }
      if (job.id === id && job.status === 'done' && isAudioFile(job.result?.vocals)
        && Number.isSafeInteger(job.result.duration_ms) && job.result.duration_ms > 0
        && job.result.duration_ms <= STEM_MAX_SECONDS * 1000
        && typeof job.usage?.apiCharge?.amountUsd === 'string'
        && (job.result.background !== undefined ? isAudioFile(job.result.background) : (Array.isArray(job.result.background_stems)
          && job.result.background_stems.length > 0 && job.result.background_stems.length <= 3
          && job.result.background_stems.every(isAudioFile)))) return job
      if (job.id !== id || (job.status !== 'queued' && job.status !== 'running')) {
        throw fail(invalidResponse('a valid stem separation job').message, 'invalid_response', true)
      }
    } else if (!answer.retryable) {
      throw fail(answer.error, answer.code, answer.retryable)
    }
    await delay(Math.min(interval, Math.max(0, deadline - Date.now())))
    interval = Math.min(5_000, interval * 2)
  }
  throw fail('Stem separation did not finish in time.', 'stem_separation_timeout', true)
}

async function download(audio: AudioFile, target: string): Promise<void> {
  const url = 'task' in audio ? await (async () => {
    const manifest = await audioCloudCall(() => readTaskAssetManifest(audio.task))
    const query = new URLSearchParams({ path: audio.path, rev: String(manifest.revision), variant: 'original', sha256: audio.sha256 })
    return taskAssetRoute(audio.task) + '/file?' + query
  })() : `/v1/artifacts/${audio.artifact}/versions/${audio.version}/file`
  const bytes = await audioCloudCall(() => call<Uint8Array>('GET', url, undefined, undefined, { maxDownloadBytes: STEM_MAX_BYTES }))
  if ('sha256' in audio && createHash('sha256').update(bytes).digest('hex') !== audio.sha256) throw fail('The separated audio changed.', 'invalid_response')
  await writeFile(target, bytes)
}

export async function cmdStemSeparate(media: string | undefined, options: Options, cwd: string) {
  const task = workspaceTask()
  if (!task) throw fail('Run akb tool stem-separate inside a WildCrane Runner task.')
  if (Boolean(media) === Boolean(options.job)) throw fail('Give a media file or --job <id>.')
  if (options.job && !jobId.test(options.job)) throw fail('Give a valid stem separation job id.')
  if (![options.vocals, options.background].every(file => /\.mp3$/i.test(file))) throw fail('Use .mp3 paths for --vocals and --background.')

  let id = options.job
  try {
    const input = media && await realpath(path.resolve(cwd, media))
    const vocalsPath = await audioOutputPath(cwd, options.vocals)
    const backgroundPath = await audioOutputPath(cwd, options.background)
    if (vocalsPath === backgroundPath || vocalsPath === input || backgroundPath === input) {
      throw fail('Use distinct paths for the media, vocals and background.')
    }
    const scratch = await mkdtemp(path.join(tmpdir(), 'akb-stems-'))
    const key = randomUUID()
    const vocalsTemp = `${vocalsPath}.${key}.tmp`
    const backgroundTemp = `${backgroundPath}.${key}.tmp`
    try {
      if (input) {
        const { file, size, contentType } = await prepareAudio(input, scratch, {
          maxBytes: STEM_MAX_BYTES, minSeconds: 0, maxSeconds: STEM_MAX_SECONDS,
        })
        const audio = await uploadAudio(task, file, size, 'stem-separate', key, contentType)
        const job = requireResponse(await audioCloudCall(() =>
          call<{ id: string }>('POST', route, { audio }, `stem-separate-${key}`), 3),
        'a stem separation job id', value => jobId.test(value.id))
        id = job.id
      }
      console.error(`Stem separation job ${id}.`)
      const { result, usage } = await poll(id!)
      await download(result.vocals, vocalsTemp)
      if (result.background) {
        await download(result.background, backgroundTemp)
      } else {
        const args: string[] = []
        for (const [index, stem] of result.background_stems!.entries()) {
          const file = path.join(scratch, `stem-${index}.mp3`)
          await download(stem, file)
          args.push('-i', file)
        }
        await encodeMp3([...args, '-filter_complex', `amix=inputs=${args.length / 2}:normalize=0,apad`,
          '-t', String(result.duration_ms / 1000)], backgroundTemp)
      }
      await rename(vocalsTemp, vocalsPath)
      await rename(backgroundTemp, backgroundPath)
      say(`Vocals: ${vocalsPath}\nBackground: ${backgroundPath} (WildCrane API $${usage.apiCharge.amountUsd})`)
      return { id, duration_ms: result.duration_ms, vocals: { ...result.vocals, ...( 'path' in result.vocals ? { assetPath: result.vocals.path } : {}), path: vocalsPath },
        background: { ...result.background, ...(result.background && 'path' in result.background ? { assetPath: result.background.path } : {}), path: backgroundPath } }
    } finally {
      await Promise.allSettled([rm(scratch, { recursive: true, force: true }), rm(vocalsTemp, { force: true }), rm(backgroundTemp, { force: true })])
    }
  } catch (error) {
    const problem = error instanceof BoardError ? error : fail(error instanceof Error ? error.message : String(error), 'local_audio_failed')
    if (!id || problem.details.id === id) throw problem
    throw new BoardError(`${problem.message} Resume with akb tool stem-separate --job ${id}.`,
      { ...problem.details, kind: problem.kind, id })
  }
}
