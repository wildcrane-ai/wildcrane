import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'

const exec = promisify(execFile)
const sampleRate = 48_000
const samplesPerMs = sampleRate / 1000
const silenceThreshold = 10 ** (-50 / 20)
const loudnorm = 'loudnorm=I=-16:TP=-1.5:LRA=11'
const usage = 'node scripts/assemble.mjs --manifest <file> --out-dir <dir>'
const audioOutputs = ['narration.wav', 'shots.yaml']
const transcriptOutputs = ['transcript.json', 'captions.vtt']

async function command(file, args) {
  try {
    return await exec(file, args)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Install ${file} and make it available on PATH.`)
    throw new Error(`${file}: ${error.stderr?.trim() || error.message}`)
  }
}

function ffmpeg(args, level = 'error') {
  return command('ffmpeg', ['-hide_banner', '-nostdin', '-xerror', '-loglevel', level, ...args])
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file}: ${error.message}`)
  }
}

async function loadManifest(file) {
  const entries = await readJson(file)
  if (!Array.isArray(entries) || !entries.length) throw new Error('Expected a nonempty segment array.')
  const ids = new Set()
  const base = path.dirname(file)

  const inputPath = (value, field) => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be a file path.`)
    return path.resolve(base, value)
  }
  const pause = (value, field) => {
    if (value === undefined) return 0
    const samples = typeof value === 'number' && Math.round(value * sampleRate)
    if (!Number.isSafeInteger(samples) || value < 0) {
      throw new Error(`${field} must be a nonnegative number of seconds.`)
    }
    return samples
  }

  return entries.map((entry, index) => {
    const id = entry?.id
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) {
      throw new Error(`Expected a unique, nonempty id at index ${index}.`)
    }
    ids.add(id)
    try {
      const { audio, lead, tail, transcript, name, notes } = entry
      if ([name, notes].some(value => value !== undefined && typeof value !== 'string')) {
        throw new Error('name and notes must be strings.')
      }
      return { id, name, notes, audio: inputPath(audio, 'audio'),
        transcript: transcript === undefined ? undefined : inputPath(transcript, 'transcript'),
        lead: pause(lead, 'lead'), tail: pause(tail, 'tail') }
    } catch (error) {
      throw new Error(`Segment ${id}: ${error.message}`)
    }
  })
}

async function edgeSample(pcm, length, reverse) {
  const buffer = Buffer.alloc(4096 * 4)
  for (let checked = 0; checked < length;) {
    const count = Math.min(buffer.length / 4, length - checked)
    const offset = reverse ? length - checked - count : checked
    let read = 0
    while (read < count * 4) {
      const { bytesRead } = await pcm.read(buffer, read, count * 4 - read, offset * 4 + read)
      if (!bytesRead) throw new Error('Decoded audio ended unexpectedly.')
      read += bytesRead
    }
    for (let i = 0; i < count; i++) {
      const sample = reverse ? count - 1 - i : i
      if (Math.abs(buffer.readFloatLE(sample * 4)) > silenceThreshold) return offset + sample
    }
    checked += count
  }
  return -1
}

async function normalizedFilter(input, trim) {
  const { stderr } = await ffmpeg([...input, '-af', `${trim},${loudnorm}:print_format=json`,
    '-f', 'null', '-'], 'info')
  const stats = JSON.parse(stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1))
  // Very short clips can have a measurable peak but no integrated loudness.
  if (!Number.isFinite(Number(stats.input_i))) {
    const gain = Math.min(0, -1.5 - Number(stats.input_tp))
    return `volume=${gain}dB`
  }
  const measured = `:measured_I=${stats.input_i}:measured_TP=${stats.input_tp}`
    + `:measured_LRA=${stats.input_lra}:measured_thresh=${stats.input_thresh}`
  const offset = Number.isFinite(Number(stats.target_offset)) ? `:offset=${stats.target_offset}` : ''
  return loudnorm + measured + offset
}

async function prepareClip(segment, raw, output) {
  if (!(await stat(segment.audio)).isFile()) throw new Error(`Expected an audio file: ${segment.audio}`)
  await ffmpeg(['-y', '-i', segment.audio, '-map', '0:a:0', '-ac', '1', '-ar', String(sampleRate),
    '-c:a', 'pcm_f32le', '-f', 'f32le', raw])
  const pcm = await open(raw)
  let start, end
  try {
    const length = (await pcm.stat()).size / 4
    start = await edgeSample(pcm, length, false)
    if (start < 0) throw new Error('The clip contains only silence. Use lead or tail for pauses.')
    end = (await edgeSample(pcm, length, true)) + 1
  } finally {
    await pcm.close()
  }

  const length = end - start
  const input = ['-f', 'f32le', '-ar', String(sampleRate), '-ac', '1', '-i', raw]
  const trim = `atrim=start_sample=${start}:end_sample=${end},asetpts=N/SR/TB`
  const normalize = await normalizedFilter(input, trim)
  const filters = [trim, normalize, `aresample=${sampleRate}`, `apad=whole_len=${length}`,
    `atrim=end_sample=${length}`, 'asetpts=N/SR/TB']
  const fade = Math.min(240, Math.floor((length - 1) / 2))
  if (fade) filters.push(`afade=t=in:ns=${fade}`, `afade=t=out:ss=${length - 1 - fade}:ns=${fade}`)
  if (segment.lead) filters.push(`adelay=${segment.lead}S`)
  if (segment.tail) filters.push(`apad=pad_len=${segment.tail}`)
  await ffmpeg([...input, '-af', filters.join(','), '-c:a', 'pcm_s24le', '-rf64', 'auto', output])
  return { start, end }
}

function shiftTiming(item, trim, offset) {
  const { start_ms: start, end_ms: end, text } = item ?? {}
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start
    || typeof text !== 'string' || !text.trim()) throw new Error('Invalid AKB transcript timing or text.')
  const startMs = Math.round((Math.max(start * samplesPerMs, trim.start) + offset) / samplesPerMs)
  const endMs = Math.round((Math.min(end * samplesPerMs, trim.end) + offset) / samplesPerMs)
  if (endMs <= startMs) return null
  return { text, start_ms: startMs, end_ms: endMs }
}

async function shiftTranscript(file, trim, speechStart) {
  const { language, segments } = await readJson(file) ?? {}
  if (!Array.isArray(segments) || !(language === null || language === undefined || typeof language === 'string')) {
    throw new Error(`Expected an AKB transcript in ${file}.`)
  }
  const offset = speechStart - trim.start
  const cues = []
  for (const segment of segments) {
    const cue = shiftTiming(segment, trim, offset)
    if (!cue) continue
    if (segment.words !== undefined) {
      if (!Array.isArray(segment.words)) throw new Error(`Expected a words array in ${file}.`)
      cue.words = segment.words.map(word => shiftTiming(word, trim, offset)).filter(Boolean)
    }
    cues.push(cue)
  }
  return { language: language ?? null, cues }
}

function vttTime(ms) {
  const pad = (number, width = 2) => String(number).padStart(width, '0')
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}`
    + `:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`
}

async function writeCaptions(stage, transcripts) {
  const languages = new Set(transcripts.map(transcript => transcript.language))
  const language = languages.size === 1 ? transcripts[0].language : null
  const segments = transcripts.flatMap(transcript => transcript.cues)
    .sort((a, b) => a.start_ms - b.start_ms)
    .map((cue, index) => ({ id: `S${index + 1}`, ...cue }))
  const vtt = 'WEBVTT\n\n' + segments.map(cue => {
    const text = cue.text.replace(/\s*[\r\n]+\s*/g, ' ')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    return `${cue.id}\n${vttTime(cue.start_ms)} --> ${vttTime(cue.end_ms)}\n${text}\n\n`
  }).join('')
  await writeFile(path.join(stage, 'transcript.json'), JSON.stringify({ language,
    source: { media: 'narration.wav' }, segments }, null, 2) + '\n')
  await writeFile(path.join(stage, 'captions.vtt'), vtt)
}

function shotYaml(shots) {
  return shots.map(shot => Object.entries(shot).filter(([, value]) => value !== undefined)
    .map(([key, value], index) => `${index === 0 ? '- ' : '  '}${key}: ${JSON.stringify(value)}`)
    .join('\n')).join('\n') + '\n'
}

async function publish(stage, output, inputs, hasTranscript) {
  const lock = path.join(output, '.segmented-tts-lock')
  await mkdir(lock).catch(error => {
    if (error.code === 'EEXIST') throw new Error(`Assembly output is locked: ${output}`)
    throw error
  })
  try {
    const sources = new Set(await Promise.all(inputs.map(file => realpath(file))))
    for (const name of [...audioOutputs, ...transcriptOutputs]) {
      const target = path.join(output, name)
      if (sources.has(target)) throw new Error(`Choose an output directory that preserves input ${target}.`)
      const existing = await lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (existing && !existing.isFile()) throw new Error(`Expected a regular output file: ${target}`)
    }
    for (const name of audioOutputs) await rename(path.join(stage, name), path.join(output, name))
    for (const name of transcriptOutputs) {
      if (hasTranscript) await rename(path.join(stage, name), path.join(output, name))
      else await rm(path.join(output, name), { force: true })
    }
  } finally {
    await rmdir(lock)
  }
}

async function assemble(manifest, directory) {
  const segments = await loadManifest(manifest)
  await mkdir(directory, { recursive: true })
  const output = await realpath(directory)
  const stage = await mkdtemp(path.join(output, '.segmented-tts-'))
  try {
    const raw = path.join(stage, 'decoded.pcm')
    const clips = []
    const shots = []
    const transcripts = []
    let cursor = 0
    for (const [index, segment] of segments.entries()) {
      const clip = `clip-${index}.wav`
      try {
        const trim = await prepareClip(segment, raw, path.join(stage, clip))
        const speechStart = cursor + segment.lead
        const end = speechStart + trim.end - trim.start + segment.tail
        if (!Number.isSafeInteger(end)) throw new Error('The assembled duration is too long.')
        if (segment.transcript) transcripts.push(await shiftTranscript(segment.transcript, trim, speechStart))
        shots.push({ id: segment.id, start: cursor / sampleRate, end: end / sampleRate,
          name: segment.name, notes: segment.notes })
        cursor = end
        clips.push(`file ${clip}\n`)
      } catch (error) {
        throw new Error(`Segment ${segment.id}: ${error.message}`)
      }
    }

    const list = path.join(stage, 'clips.txt')
    const narration = path.join(stage, 'narration.wav')
    await writeFile(list, clips.join(''))
    await ffmpeg(['-f', 'concat', '-i', list, '-map', '0:a:0', '-c:a', 'copy', '-rf64', 'auto', narration])
    const { stdout } = await command('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
      'stream=duration_ts,time_base', '-of', 'json', narration])
    const clock = JSON.parse(stdout).streams[0]
    if (clock?.time_base !== `1/${sampleRate}` || clock.duration_ts !== cursor) {
      throw new Error('The assembled audio length does not match the shot timeline.')
    }
    await writeFile(path.join(stage, 'shots.yaml'), shotYaml(shots))
    if (transcripts.length) await writeCaptions(stage, transcripts)
    const inputs = [manifest, ...segments.flatMap(({ audio, transcript }) => transcript ? [audio, transcript] : [audio])]
    await publish(stage, output, inputs, transcripts.length > 0)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

try {
  const { values } = parseArgs({ options: { manifest: { type: 'string' },
    'out-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) console.log(usage)
  else {
    if (!values.manifest || !values['out-dir']) throw new Error(usage)
    await assemble(path.resolve(values.manifest), path.resolve(values['out-dir']))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
