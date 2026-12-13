import { execFile, spawn } from 'node:child_process'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

export const sampleRate = 48_000
export const samplesPerMs = sampleRate / 1000
const exec = promisify(execFile)
const kinds = new Set(['filler', 'retake', 'silence', 'stumble'])
const audioResample = 'asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0'

export async function cli(usage, required, optional, run) {
  try {
    const args = process.argv.slice(2)
    if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
      console.log(usage)
      return
    }
    const options = Object.create(null)
    for (let i = 0; i < args.length; i++) {
      const name = args[i].slice(2)
      const boolean = optional[name] === 'boolean'
      if (!args[i].startsWith('--') || !([...required, ...Object.keys(optional)].includes(name))
        || Object.hasOwn(options, name)) {
        throw new Error('Unexpected or repeated option: ' + args[i])
      }
      if (!boolean && (!args[i + 1] || args[i + 1].startsWith('--'))) {
        throw new Error('Missing value for --' + name)
      }
      options[name] = boolean ? true : args[++i]
    }
    for (const name of required) {
      if (!options[name]) throw new Error('Missing --' + name + '\n' + usage)
    }
    await run(options)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

async function command(file, args) {
  try {
    return await exec(file, args, { maxBuffer: 16 * 1024 * 1024 })
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Install ' + file + ' and make it available on PATH.')
    throw new Error(file + ': ' + (error.stderr?.trim() || error.message))
  }
}

export function ffmpeg(args, log = 'error') {
  return command('ffmpeg', ['-hide_banner', '-nostdin', '-xerror', '-loglevel', log, ...args])
}

export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    throw new Error(file + ': ' + error.message)
  }
}

export function writeJson(file, data) {
  return writeFile(file, JSON.stringify(data, null, 2) + '\n')
}

export async function mediaPath(file, base = process.cwd()) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('A source.media path is required.')
  const absolute = await realpath(path.resolve(base, file))
  if (!(await stat(absolute)).isFile()) throw new Error('Choose a local media file: ' + absolute)
  return absolute
}

export async function sameFile(first, second) {
  if (first === second) return true
  const [a, b] = await Promise.all([stat(first, { bigint: true }), stat(second, { bigint: true })])
  return a.dev === b.dev && a.ino === b.ino
}

function ticksToSamples(ticks, timeBase) {
  const [numerator, denominator] = timeBase.split('/').map(Number)
  return Math.round(Number(ticks) * numerator * sampleRate / denominator)
}

// Some containers omit per-stream durations. Use packet timestamps for the missing bounds.
async function packetBounds(source, tracks) {
  const bounds = new Map(tracks.map(track => [track.index, { start: Infinity, end: -Infinity }]))
  const probe = spawn('ffprobe', ['-v', 'error', '-show_packets', '-show_entries',
    'packet=stream_index,pts,duration', '-of', 'compact=p=0', source])
  let diagnostic = ''
  probe.stderr.setEncoding('utf8').on('data', chunk => { diagnostic += chunk })
  const done = new Promise(resolve => {
    probe.on('error', error => resolve(error.message))
    probe.on('close', code => resolve(code === 0 ? '' : diagnostic.trim() || 'Could not read packet timestamps.'))
  })
  for await (const line of createInterface({ input: probe.stdout })) {
    const fields = Object.fromEntries(line.split('|').map(field => field.split('=')))
    const bound = bounds.get(Number(fields.stream_index))
    const pts = Number(fields.pts)
    if (!bound || !Number.isSafeInteger(pts)) continue
    bound.start = Math.min(bound.start, pts)
    const length = Number(fields.duration)
    bound.end = Math.max(bound.end, pts + (length > 0 ? length : 0))
  }
  const error = await done
  if (error) throw new Error('ffprobe: ' + error)
  return bounds
}

export async function probeMedia(source) {
  const { stdout } = await command('ffprobe', ['-v', 'error', '-show_entries',
    'stream=index,codec_type,time_base,start_pts,start_time,duration_ts,duration,channels:stream_disposition=attached_pic',
    '-of', 'json', source])
  const { streams } = JSON.parse(stdout)
  const audio = streams.find(stream => stream.codec_type === 'audio')
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
  if (!audio || !(audio.channels > 0)) throw new Error('The source must contain an audio stream.')
  const tracks = [audio, video].filter(Boolean)
  const missing = tracks.filter(track =>
    !Number.isFinite(Number(track.start_pts ?? track.start_time))
    || (track === video && !(Number(track.duration_ts) > 0 || Number(track.duration) > 0)))
  const bounds = missing.length ? await packetBounds(source, missing) : new Map()
  for (const track of tracks) {
    const packet = bounds.get(track.index)
    if (Number.isFinite(Number(track.start_pts))) {
      track.start = ticksToSamples(track.start_pts, track.time_base)
    } else if (Number.isFinite(Number(track.start_time))) {
      track.start = Math.round(Number(track.start_time) * sampleRate)
    } else {
      track.start = Number.isFinite(packet?.start) ? ticksToSamples(packet.start, track.time_base) : 0
    }
    if (Number(track.duration_ts) > 0) {
      const startTicks = Number(track.start_pts)
      track.end = Number.isFinite(startTicks)
        ? ticksToSamples(startTicks + Number(track.duration_ts), track.time_base)
        : track.start + ticksToSamples(track.duration_ts, track.time_base)
    } else if (Number(track.duration) > 0) {
      track.end = track.start + Math.round(Number(track.duration) * sampleRate)
    } else if (track === audio) {
      // Packet lengths can be rounded to container ticks, even for lossless audio.
      const { stdout: progress } = await ffmpeg(['-nostats', '-progress', 'pipe:1', '-i', source,
        '-map', '0:' + track.index, '-af', audioResample + ',asetpts=N/SR/TB', '-f', 'null', '-'])
      const time = [...progress.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1]
      track.end = track.start + Math.round(Number(time) * sampleRate / 1_000_000)
    } else {
      track.end = ticksToSamples(packet.end, track.time_base)
    }
    if (!Number.isSafeInteger(track.start) || !Number.isSafeInteger(track.end) || track.end <= track.start) {
      throw new Error('Could not determine the start and end of the ' + track.codec_type + ' stream.')
    }
  }

  const origin = Math.min(...tracks.map(track => track.start))
  const duration = Math.max(...tracks.map(track => track.end)) - origin
  for (const track of tracks) {
    track.length = track.end - track.start
    track.start -= origin
    track.end -= origin
  }
  return { audio, video, duration }
}

export function audioClock(audio) {
  return audioResample + ',' +
    'apad=whole_len=' + audio.length + ',atrim=end_sample=' + audio.length + ',asetpts=N/SR/TB'
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function range(item, endLimitMs) {
  return record(item) && Number.isSafeInteger(item.start_ms) && Number.isSafeInteger(item.end_ms)
    && item.start_ms >= 0 && item.end_ms > item.start_ms && item.end_ms <= endLimitMs
}

export function overlaps(a, b) {
  return a.start < b.end && b.start < a.end
}

export function contains(outer, inner) {
  return outer.start <= inner.start && inner.end <= outer.end
}

export async function readTranscript(file) {
  const transcript = await readJson(file)
  if (!record(transcript) || (transcript.language !== null && typeof transcript.language !== 'string')
      || !Array.isArray(transcript.segments)) {
    throw new Error('Expected an AKB transcript with language, source.media and segments.')
  }
  return { transcript, source: await mediaPath(transcript.source?.media) }
}

export function timedSegments(transcript, audio) {
  const ids = new Set()
  const endLimitMs = Math.ceil(audio.length / samplesPerMs)
  const convert = item => ({
    text: item.text,
    start: Math.min(item.start_ms * samplesPerMs, audio.length) + audio.start,
    end: Math.min(item.end_ms * samplesPerMs, audio.length) + audio.start,
  })
  return transcript.segments.map((segment, i) => {
    if (!range(segment, endLimitMs) || typeof segment.text !== 'string' || !segment.text.trim()
        || typeof segment.id !== 'string' || !segment.id.trim() || ids.has(segment.id)) {
      throw new Error('Invalid or duplicate transcript segment at index ' + i + '.')
    }
    ids.add(segment.id)
    if (segment.words !== undefined && !Array.isArray(segment.words)) {
      throw new Error('Expected an array of words in segment ' + segment.id + '.')
    }
    let lastEnd = segment.start_ms
    const words = (segment.words ?? []).map(word => {
      if (!range(word, segment.end_ms) || word.start_ms < lastEnd
          || typeof word.text !== 'string' || !word.text.trim()) {
        throw new Error('Invalid word timing or text in segment ' + segment.id + '.')
      }
      lastEnd = word.end_ms
      return convert(word)
    })
    return { ...convert(segment), id: segment.id, words }
  }).sort((a, b) => a.start - b.start)
}

function timeMap(duration, cuts) {
  const spans = []
  let source = 0
  let edited = 0
  for (const cut of [...cuts, { start: duration, end: duration }]) {
    if (source < cut.start) {
      const end = edited + cut.start - source
      spans.push({ source: [source, cut.start], edited: [edited, end] })
      edited = end
    }
    source = cut.end
  }
  if (!edited) throw new Error('The plan removes the entire source.')
  return { version: 1, sample_rate_hz: sampleRate, source_duration_samples: duration,
    edited_duration_samples: edited, spans }
}

export function projected(range, spans) {
  let start
  let end
  for (const span of spans) {
    if (span.source[1] <= range.start) continue
    if (span.source[0] >= range.end) break
    const offset = span.edited[0] - span.source[0]
    start ??= Math.max(range.start, span.source[0]) + offset
    end = Math.min(range.end, span.source[1]) + offset
  }
  return start === undefined ? null : { start, end }
}

export async function loadPlan(planFile, transcriptFile) {
  const plan = await readJson(planFile)
  if (plan?.version !== 1 || !Array.isArray(plan.decisions)) {
    throw new Error('Expected a version 1 rough-cut plan with a decisions array.')
  }
  const source = await mediaPath(plan.source?.media, path.dirname(path.resolve(planFile)))
  const { transcript, source: transcriptSource } = await readTranscript(transcriptFile)
  if (!await sameFile(source, transcriptSource)) throw new Error('Plan and transcript refer to different media.')
  const media = await probeMedia(source)
  if (plan.source.duration_samples !== media.duration) throw new Error('Plan and source durations differ.')
  const segments = timedSegments(transcript, media.audio)
  const segmentText = plan.segment_text === undefined ? Object.create(null) : plan.segment_text
  if (!record(segmentText)) throw new Error('segment_text must be an object keyed by segment ID.')
  const ids = new Set(segments.map(segment => segment.id))
  for (const [id, replacement] of Object.entries(segmentText)) {
    if (!ids.has(id) || typeof replacement !== 'string') throw new Error('Invalid segment_text entry for ' + id + '.')
  }

  const cuts = []
  const unalignedEdits = new Map()
  let previousEnd = 0
  let firstSegment = 0
  for (const [index, decision] of plan.decisions.entries()) {
    const label = 'Decision ' + (index + 1) + ': '
    if (!range(decision, Math.floor(media.duration / samplesPerMs)) || decision.start_ms < previousEnd) {
      throw new Error(label + 'use sorted, non-overlapping integer millisecond ranges within the source.')
    }
    previousEnd = decision.end_ms
    if (!kinds.has(decision.kind) || !['keep', 'remove'].includes(decision.action)
        || typeof decision.reason !== 'string' || !decision.reason.trim()
        || (Object.hasOwn(decision, 'needs_listen') && decision.needs_listen !== true)) {
      throw new Error(label + 'invalid kind, action, reason or needs_listen.')
    }
    if (decision.action === 'keep') continue
    if (decision.needs_listen) throw new Error(label + 'keep this range until listening confirms the cut.')

    const cut = { start: decision.start_ms * samplesPerMs, end: decision.end_ms * samplesPerMs }
    while (segments[firstSegment]?.end <= cut.start) firstSegment++
    for (let i = firstSegment; i < segments.length && segments[i].start < cut.end; i++) {
      const segment = segments[i]
      if (!overlaps(cut, segment)) continue
      if (segment.words.some(word => overlaps(cut, word) && !contains(cut, word))) {
        throw new Error(label + 'cut would split a timed word in segment ' + segment.id + '.')
      }
      if (decision.kind !== 'silence' && !segment.words.length && !Object.hasOwn(segmentText, segment.id)) {
        if (!unalignedEdits.has(segment)) unalignedEdits.set(segment, label)
      }
    }
    cuts.push(cut)
  }

  const map = timeMap(media.duration, cuts)
  for (const [segment, label] of unalignedEdits) {
    if (projected(segment, map.spans)) {
      throw new Error(label + 'listen and supply the remaining text for segment ' + segment.id + '.')
    }
  }
  return { source, media, transcript, segments, segmentText, cuts, map }
}
