import { execFile } from 'node:child_process'
import { mkdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { BoardError } from '../io'

const exec = promisify(execFile)

const badAudio = (message: string) => new BoardError(message, { code: 'bad_request', kind: 'bad_request' })

async function mediaCommand(program: string, args: string[]): Promise<string> {
  try {
    return (await exec(program, args, { timeout: 120_000 })).stdout
  } catch (error) {
    const cause = error as { code?: string; stderr?: string }
    if (cause.code === 'ENOENT') throw badAudio('Install FFmpeg and make ffmpeg and ffprobe available on PATH.')
    throw badAudio(cause.stderr?.trim() || `${program} could not read the audio.`)
  }
}

export async function prepareAudio(
  input: string, scratch: string, { maxBytes, minSeconds, maxSeconds }: { maxBytes: number; minSeconds: number; maxSeconds: number },
) {
  const source = await stat(input)
  if (!source.isFile()) throw badAudio('Choose a local media file.')
  const sizeLimit = () => badAudio(`Use an audio file of at most ${maxBytes / (1024 * 1024)} MiB.`)
  const durationLimit = () => badAudio(minSeconds
    ? `Use a reference of ${minSeconds} to ${maxSeconds} seconds.`
    : `Use audio of at most ${maxSeconds / 60} minutes.`)
  const probe = async (file: string) => {
    const output = await mediaCommand('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'format=format_name,duration:stream=duration,channels', '-of', 'json', file])
    const result = JSON.parse(output) as {
      streams?: { duration?: string; channels?: number }[]
      format?: { format_name?: string; duration?: string }
    }
    const stream = result.streams?.[0]
    if (!stream) throw badAudio('The media contains no audio streams.')
    const type = result.format?.format_name
    const seconds = Number(stream.duration ?? (type === 'wav' || type === 'mp3' ? result.format?.duration : undefined))
    if (Number.isFinite(seconds) && (seconds < minSeconds || seconds > maxSeconds + (type === 'mp3' ? 0.05 : 0))) throw durationLimit()
    return { type, channels: stream.channels, seconds }
  }

  const info = await probe(input)
  if (info.type === 'wav' || info.type === 'mp3') {
    if (source.size > maxBytes) throw sizeLimit()
    return { file: input, size: source.size, contentType: info.type === 'wav' ? 'audio/wav' : 'audio/mpeg' }
  }
  if ((info.channels ?? 0) > 2) throw badAudio('Provide a WAV file to preserve more than two channels.')
  const file = path.join(scratch, 'audio.mp3')
  await encodeMp3(['-i', input, '-map', '0:a:0', '-t', String(maxSeconds + 1)], file)
  const output = await probe(file)
  if (!output.seconds) throw durationLimit()
  const { size } = await stat(file)
  if (size > maxBytes) throw sizeLimit()
  return { file, size, contentType: 'audio/mpeg' }
}

export async function encodeMp3(args: string[], out: string): Promise<void> {
  await mediaCommand('ffmpeg', ['-nostdin', '-v', 'error', ...args, '-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3', out])
}

export async function audioOutputPath(cwd: string, target: string): Promise<string> {
  const absolute = path.resolve(cwd, target)
  await mkdir(path.dirname(absolute), { recursive: true })
  const resolved = path.join(await realpath(path.dirname(absolute)), path.basename(absolute))
  const existing = await stat(resolved).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (existing?.isDirectory()) throw badAudio(`The output path is a directory: ${target}`)
  return resolved
}
