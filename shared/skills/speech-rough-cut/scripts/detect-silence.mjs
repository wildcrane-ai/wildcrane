import { mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { audioClock, cli, ffmpeg, mediaPath, overlaps, probeMedia, readTranscript, sameFile,
  sampleRate, samplesPerMs, timedSegments, writeJson } from './rough-cut.mjs'

const presets = {
  natural: { db: -40, minimum: 700, before: 160, after: 180 },
  tight: { db: -35, minimum: 300, before: 80, after: 100 },
}

function margin(value, fallback, name) {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value) * samplesPerMs)) {
    throw new Error('--' + name + ' must be a non-negative integer in milliseconds.')
  }
  return Number(value)
}

function quietRanges(log, audio) {
  const ranges = []
  let start
  for (const [, edge, time] of log.matchAll(/silence_(start|end):\s*(-?[\d.eE+-]+)/g)) {
    const point = Math.max(0, Math.min(audio.length, Math.round(Number(time) * sampleRate))) + audio.start
    if (edge === 'start') {
      start = point
    } else if (start !== undefined) {
      ranges.push({ start, end: point })
      start = undefined
    }
  }
  if (start !== undefined) ranges.push({ start, end: audio.end })
  return ranges
}

function wordGaps(quiet, words) {
  const gaps = []
  let start = quiet.start
  for (const word of words) {
    if (word.end <= start) continue
    if (word.start >= quiet.end) break
    if (word.start > start) gaps.push({ start, end: word.start })
    start = Math.max(start, word.end)
  }
  if (start < quiet.end) gaps.push({ start, end: quiet.end })
  return gaps
}

function padded(quiet, before, after) {
  return {
    start: Math.ceil(quiet.start / samplesPerMs) + before,
    end: Math.floor(quiet.end / samplesPerMs) - after,
  }
}

async function quietEdge(pcm, audio, proposed, direction, db) {
  const edge = direction === 1 ? proposed.start : proposed.end
  const width = Math.min(5, proposed.end - proposed.start)
  const length = Math.min(50 + width, proposed.end - proposed.start)
  const from = (direction === 1 ? edge : edge - length) * samplesPerMs - audio.start
  const bytesPerMs = 4 * audio.channels * samplesPerMs
  const buffer = Buffer.alloc(length * bytesPerMs)
  const { bytesRead } = await pcm.read(buffer, 0, buffer.length, from * 4 * audio.channels)
  const peakLimit = 10 ** (db / 20)
  const rmsLimit = 10 ** ((db - 3) / 20)
  for (let inward = 0; inward + width <= length; inward++) {
    const start = (direction === 1 ? inward : length - inward - width) * bytesPerMs
    const end = start + width * bytesPerMs
    if (end > bytesRead) continue
    let energy = 0
    let peak = 0
    for (let i = start; i < end; i += 4) {
      const value = buffer.readFloatLE(i)
      peak = Math.max(peak, Math.abs(value))
      energy += value * value
    }
    if (peak <= peakLimit && Math.sqrt(energy / (width * samplesPerMs * audio.channels)) <= rmsLimit) {
      return edge + direction * inward
    }
  }
  return null
}

function decision(proposed, reason, needsListen = false) {
  return {
    start_ms: proposed.start,
    end_ms: proposed.end,
    kind: 'silence',
    action: needsListen ? 'keep' : 'remove',
    reason,
    ...(needsListen ? { needs_listen: true } : {}),
  }
}

async function suggest(pcm, media, ranges, segments, preset, before, after) {
  const words = segments.flatMap(segment => segment.words).sort((a, b) => a.start - b.start)
  const untimed = segments.filter(segment => !segment.words.length)
  const decisions = []
  for (const quiet of ranges) {
    const original = padded(quiet, before, after)
    if (original.start >= original.end) continue
    const gaps = wordGaps(quiet, words).filter(gap =>
      gap.end - gap.start >= preset.minimum * samplesPerMs && padded(gap, before, after).start < padded(gap, before, after).end)
    if (!gaps.length) {
      decisions.push(decision(original, 'Timed speech overlaps the quiet candidate.', true))
      continue
    }
    for (const gap of gaps) {
      const proposed = padded(gap, before, after)
      const start = await quietEdge(pcm, media.audio, proposed, 1, preset.db)
      const end = await quietEdge(pcm, media.audio, proposed, -1, preset.db)
      if (start === null || end === null || start >= end) {
        decisions.push(decision(proposed, 'Local energy did not confirm both cut edges.', true))
        continue
      }
      const cut = { start: start * samplesPerMs, end: end * samplesPerMs }
      if (untimed.some(segment => overlaps(segment, cut))) {
        decisions.push(decision({ start, end }, 'Quiet range overlaps speech without word timings.', true))
      } else if (cut.start === 0 && cut.end === media.duration) {
        decisions.push(decision({ start, end }, 'Removing this range would empty the source.', true))
      } else {
        decisions.push(decision({ start, end }, 'Quiet range with energy-checked edges and retained margins.'))
      }
    }
  }
  return decisions
}

await cli('node scripts/detect-silence.mjs --source <media> --transcript <akb.json> --out <rough-cut.json>\n' +
  '  [--preset natural|tight] [--keep-before-ms <ms>] [--keep-after-ms <ms>]',
['source', 'transcript', 'out'], { preset: 'value', 'keep-before-ms': 'value', 'keep-after-ms': 'value' }, async options => {
  const presetName = options.preset ?? 'natural'
  if (!Object.hasOwn(presets, presetName)) throw new Error('Use --preset natural or tight.')
  const preset = presets[presetName]
  const before = margin(options['keep-before-ms'], preset.before, 'keep-before-ms')
  const after = margin(options['keep-after-ms'], preset.after, 'keep-after-ms')
  const source = await mediaPath(options.source)
  const { transcript, source: transcriptSource } = await readTranscript(options.transcript)
  if (!await sameFile(source, transcriptSource)) throw new Error('Source and transcript refer to different media.')

  const output = path.resolve(options.out)
  for (const input of [source, path.resolve(options.transcript)]) {
    const conflict = await sameFile(output, input).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return false
    })
    if (conflict) throw new Error('Choose an output path separate from the source and transcript.')
  }

  const media = await probeMedia(source)
  const segments = timedSegments(transcript, media.audio)
  const directory = path.dirname(output)
  await mkdir(directory, { recursive: true })
  const scratch = await mkdtemp(path.join(directory, '.detect-silence-'))
  try {
    const raw = path.join(scratch, 'audio.f32')
    const filter = audioClock(media.audio) + ',silencedetect=n=' + preset.db + 'dB:d=' + preset.minimum / 1000
    const { stderr } = await ffmpeg(['-i', source, '-map', '0:' + media.audio.index, '-af', filter,
      '-c:a', 'pcm_f32le', '-f', 'f32le', raw], 'info')
    const pcm = await open(raw)
    const decisions = await suggest(pcm, media, quietRanges(stderr, media.audio), segments, preset, before, after)
      .finally(() => pcm.close())
    const plan = path.join(scratch, 'plan.json')
    await writeJson(plan, {
      version: 1,
      source: { media: path.relative(directory, source), duration_samples: media.duration },
      decisions,
    })
    await rename(plan, output)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
