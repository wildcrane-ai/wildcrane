import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { call, workspaceTask } from '../lib/cloud/tasks'
import { audioCloudCall, uploadAudio } from '../lib/cloud/audio-assets'
import { requireResponse } from '../lib/cloud/response'
import { BoardError, say } from '../lib/io'
import { TRANSCRIPTION_TIMEOUT_MS, transcriptionLanguage, type Transcript, type TranscriptionJob } from '../lib/shared/transcription'

const exec = promisify(execFile)

interface Options {
  language?: string
  out: string
  vtt: string
}

const fail = (message: string, code?: string) => new BoardError(message, { code, kind: code })

async function extractAudio(input: string, wav: string): Promise<void> {
  try {
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-i', input, '-map', '0:a:0', '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le', '-f', 'wav', wav])
  } catch (error) {
    const cause = error as { code?: string; stderr?: string }
    if (cause.code === 'ENOENT') throw fail('Install ffmpeg and make it available on PATH.')
    const stderr = cause.stderr?.trim() ?? ''
    if (/Stream map '(?:0:a:0)?' matches no streams\b/.test(stderr)) throw fail('The media contains no audio streams.')
    throw fail(stderr || 'ffmpeg could not read the media.')
  }
}

async function poll(id: string): Promise<Transcript> {
  const deadline = Date.now() + TRANSCRIPTION_TIMEOUT_MS + 10 * 60_000
  let interval = 1_000
  do {
    const answer = await call<TranscriptionJob>('GET', `/v1/transcriptions/${id}`, undefined, undefined, { allowResultError: true })
    if (answer.ok) {
      const pending = answer.value
      if (pending.status === 'done' && pending.result && Array.isArray(pending.result.segments)) return pending.result
      if (pending.status === 'failed') throw fail(pending.error?.message || 'The audio could not be transcribed.', 'transcription_failed')
      if (pending.status !== 'running' && pending.status !== 'queued') throw fail('Cloud did not return a valid transcription job.')
    } else if (!answer.retryable) {
      throw fail(answer.error, answer.code)
    }
    const cap = answer.ok ? 5_000 : 30_000
    await delay(Math.max(0, Math.min(interval, cap, deadline - Date.now())))
    interval = Math.min(interval * 2, cap)
  } while (Date.now() < deadline)
  throw fail(`Transcription ${id} did not finish in time.`)
}

function timestamp(ms: number): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`
}

function webvtt(transcript: Transcript): string {
  return 'WEBVTT\n\n' + transcript.segments.map(({ id, text, start_ms, end_ms }) =>
    `${id}\n${timestamp(start_ms)} --> ${timestamp(end_ms)}\n${text.replace(/\s*\r?\n\s*/g, ' ')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}\n\n`).join('')
}

async function outputPath(cwd: string, file: string): Promise<string> {
  const absolute = path.resolve(cwd, file)
  await mkdir(path.dirname(absolute), { recursive: true })
  return path.join(await realpath(path.dirname(absolute)), path.basename(absolute))
}

export async function cmdTranscribe(media: string, options: Options, cwd: string) {
  const task = workspaceTask()
  if (!task) throw fail('Run akb tool transcribe inside a WildCrane Runner task.')
  const language = options.language ?? 'auto'
  if (!transcriptionLanguage(language)) throw fail('Use auto or a supported language code.')

  try {
    const input = await realpath(path.resolve(cwd, media))
    if (!(await stat(input)).isFile()) throw fail('Choose a local media file.')
    const [out, vtt] = await Promise.all([outputPath(cwd, options.out), outputPath(cwd, options.vtt)])
    if (out === vtt || out === input || vtt === input) throw fail('Use distinct paths for the media, JSON and WebVTT files.')
    for (const target of [out, vtt]) {
      if ((await stat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
      }))?.isDirectory()) throw fail(`The output path is a directory: ${target}`)
    }

    const scratch = await mkdtemp(path.join(tmpdir(), 'akb-transcribe-'))
    const key = randomUUID()
    const outTemp = `${out}.${key}.tmp`
    const vttTemp = `${vtt}.${key}.tmp`
    try {
      const wav = path.join(scratch, 'audio.wav')
      await extractAudio(input, wav)
      const { size } = await stat(wav)
      const uploadId = await uploadAudio(task, wav, size, 'transcription', 'audio/wav')
      const { id } = requireResponse(await audioCloudCall(() => call<{ id: string }>('POST', '/v1/transcriptions',
        { task, upload_id: uploadId, language }, `transcribe-${key}`), 3),
      'a transcription job id', value => /^trn_[0-9a-z_]+$/.test(value.id))
      const transcript = await poll(id)
      const file = { language: transcript.language, segments: transcript.segments, source: { media } }
      await writeFile(outTemp, JSON.stringify(file, null, 2) + '\n')
      await writeFile(vttTemp, webvtt(transcript))
      await rename(outTemp, out)
      await rename(vttTemp, vtt)
      say(`Transcription job: ${id}\nJSON: ${out}\nWebVTT: ${vtt}`)
      return { id, out, vtt }
    } finally {
      await Promise.allSettled([rm(scratch, { recursive: true, force: true }), rm(outTemp, { force: true }), rm(vttTemp, { force: true })])
    }
  } catch (error) {
    if (error instanceof BoardError) throw error
    throw fail(error instanceof Error ? error.message : String(error))
  }
}
