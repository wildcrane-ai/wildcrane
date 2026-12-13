#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

function validateMp4(file) {
  if (path.extname(file).toLowerCase() !== '.mp4') throw new Error('expected an MP4 video')

  const probe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'V:0', '-count_frames',
    '-show_entries', 'stream=duration,nb_read_frames:format=duration,format_name:format_tags=major_brand',
    '-of', 'json', path.resolve(file),
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (probe.error) throw probe.error
  const diagnostic = probe.stderr.trim()
  if (probe.status !== 0 || diagnostic) throw new Error(diagnostic || 'ffprobe failed')

  const { streams, format } = JSON.parse(probe.stdout)
  if (!format?.format_name?.split(',').includes('mp4') || format.tags?.major_brand?.trim() === 'qt') {
    throw new Error('expected an MP4 video')
  }
  const stream = streams?.[0]
  const duration = Number(stream?.duration) || Number(format?.duration)
  if (!(Number(stream?.nb_read_frames) > 0) || !Number.isFinite(duration) || duration <= 0) {
    throw new Error('expected a readable video stream with a positive duration')
  }
}

function orderedRanges(items, parent) {
  const label = parent?.label ?? 'shots'
  if (!Array.isArray(items) || items.length === 0) throw new Error(`${label}: expected a nonempty timeline`)
  let previousEnd = parent?.start ?? 0
  return items.map((item, index) => {
    const { start, end, id, name, beats, narration } = item ?? {}
    const rangeLabel = parent ? `${label}, beat ${index + 1}` : `shot ${index + 1}`
    const title = id || name
    const entryLabel = title ? `${rangeLabel} (${title})` : rangeLabel
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < previousEnd || end <= start || end > (parent?.end ?? Infinity)) {
      throw new Error(`${entryLabel}: expected ordered, nonoverlapping start/end seconds within the timeline`)
    }
    if (!parent && narration !== undefined && (typeof narration !== 'string' || !narration.trim())) {
      throw new Error(`${entryLabel}: narration must be a nonempty segment ID`)
    }
    previousEnd = end
    return { start, end, label: entryLabel, beats, narration }
  })
}

async function readShots(file) {
  const content = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  if (path.extname(file).toLowerCase() === '.json') return JSON.parse(content)
  const { parse } = await import('yaml').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    throw new Error('Run npm install in the folder containing the validation script and its package.json for YAML support.')
  })
  return parse(content)
}

function milliseconds(timestamp) {
  const [clock, fraction] = timestamp.split('.')
  const seconds = clock.split(':').reduce((total, part) => total * 60 + Number(part), 0)
  return seconds * 1000 + Number(fraction)
}

function vttSegments(source) {
  const [header, ...blocks] = source.replace(/\r\n?/g, '\n').trimEnd().split(/\n(?:[ \t]*\n)+/)
  if (!/^WEBVTT(?:\s|$)/.test(header)) throw new Error('expected a WebVTT header')
  const timestamp = '(?:[0-9]{2,}:)?[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}'
  const timing = new RegExp(`^(${timestamp})[ \\t]+-->[ \\t]+(${timestamp})(?:[ \\t].*)?$`)
  return blocks.filter(block => !/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block)).map((block, index) => {
    const lines = block.split('\n')
    const id = lines[0].includes('-->') ? undefined : lines.shift()
    const match = timing.exec(lines.shift()?.trim() ?? '')
    if (!match) throw new Error(`cue ${id || index + 1}: invalid timing line`)
    return { id, start_ms: milliseconds(match[1]), end_ms: milliseconds(match[2]), text: lines.join(' ').trim() }
  })
}

function readNarration(file) {
  const source = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const extension = path.extname(file).toLowerCase()
  if (extension !== '.json' && extension !== '.vtt') throw new Error('expected a narration JSON or WebVTT file')
  const segments = extension === '.vtt' ? vttSegments(source) : JSON.parse(source)?.segments
  if (!Array.isArray(segments) || segments.length === 0) throw new Error('expected at least one narration segment or cue')
  return segments.map((item, index) => {
    const { start_ms, end_ms, id, text } = item ?? {}
    const label = `narration ${id || index + 1}`
    if (!Number.isSafeInteger(start_ms) || !Number.isSafeInteger(end_ms) || start_ms < 0 || end_ms <= start_ms) {
      throw new Error(`${label}: invalid start/end milliseconds`)
    }
    const excerpt = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ').slice(0, 80) : ''
    return { start: start_ms, end: end_ms, label: excerpt ? `${label} (${excerpt})` : label }
  })
}

function narrationSpans(shots) {
  const spans = []
  for (const shot of shots) {
    const beats = shot.beats === undefined ? [] : orderedRanges(shot.beats, shot)
    const boundaries = beats.flatMap(beat => [beat.start, beat.end]
      .filter(time => shot.start < time && time < shot.end)
      .map(time => ({ time, label: beat.label })))
    const previous = spans.at(-1)
    if (shot.narration && previous?.narration === shot.narration && previous.end === shot.start) {
      previous.end = shot.end
      previous.endLabel = shot.label
      previous.boundaries.push(...boundaries)
    } else {
      spans.push({ start: shot.start, end: shot.end, endLabel: shot.label, narration: shot.narration, boundaries })
    }
  }
  return spans
}

const captionMs = seconds => Math.round(seconds * 1000)

async function validateAlignment(shotsFile, narrationFile) {
  const spans = narrationSpans(orderedRanges(await readShots(shotsFile)))
  if (!narrationFile) return
  const narration = readNarration(narrationFile)
  const errors = []
  for (const { start, end, label } of narration) {
    const interval = `${label} [${start / 1000}–${end / 1000} s]`
    const span = spans.find(span => captionMs(span.start) <= start && start < captionMs(span.end))
    if (!span) errors.push(`${interval} starts outside all shots`)
    else if (end > captionMs(span.end)) errors.push(`${interval} crosses the end of ${span.endLabel} at ${span.end} s`)
    else {
      const boundary = span.boundaries.find(({ time }) => start < captionMs(time) && captionMs(time) < end)
      if (boundary) errors.push(`${interval} crosses ${boundary.label} boundary at ${boundary.time} s`)
    }
  }
  if (errors.length) throw new Error(errors.join('\n'))
}

const [kind, file, ...args] = process.argv.slice(2)
const [narration] = args
const video = kind === 'video' && file && args.length === 0
const alignment = kind === 'alignment' && file && args.length <= 1
if (!video && !alignment) {
  console.error('Usage: node validate-assets.mjs video <recreation.mp4>\n       node validate-assets.mjs alignment <shots.yaml> [<transcript.json|captions.vtt>]')
  process.exit(2)
}

const label = narration ? `${file} / ${narration}` : file
try {
  if (video) validateMp4(file)
  else await validateAlignment(file, narration)
  console.log(`${label}: valid`)
} catch (error) {
  console.error(`${label}: ${error.message}`)
  process.exitCode = 1
}
