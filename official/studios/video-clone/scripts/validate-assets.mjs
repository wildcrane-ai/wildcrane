#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

function requireValue(ok, at, expected) {
  if (!ok) throw new Error(`${at}: expected ${expected}`)
}

function probeVideo(file) {
  const output = execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'V:0',
    '-show_entries', 'stream=duration:format=duration,format_name',
    '-of', 'json', path.resolve(file),
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const { streams, format } = JSON.parse(output)
  const stream = streams?.[0]
  const duration = Number(stream?.duration) || Number(format?.duration)
  requireValue(stream && Number.isFinite(duration) && duration > 0, file, 'a video stream with a positive duration')
  return { duration, formats: format?.format_name?.split(',') ?? [] }
}

async function validateFormat(file, reference) {
  const { parse } = await import('yaml')
  const shots = parse(fs.readFileSync(file, 'utf8'))
  requireValue(Array.isArray(shots) && shots.length > 0, file, 'a nonempty YAML shot list')
  const ids = new Set()
  let previousEnd = 0
  for (const [index, shot] of shots.entries()) {
    const at = `${file} shot ${index + 1}`
    requireValue(shot && typeof shot === 'object' && !Array.isArray(shot), at, 'a shot object')
    for (const field of ['id', 'name', 'notes']) {
      requireValue(typeof shot[field] === 'string' && shot[field].trim(), `${at}.${field}`, 'a nonblank string')
    }
    requireValue(!ids.has(shot.id), `${at}.id`, 'a unique ID')
    ids.add(shot.id)
    requireValue(Number.isFinite(shot.start) && Number.isFinite(shot.end) && shot.end > shot.start, at, 'finite seconds with start < end')
    requireValue(shot.start === previousEnd, at, `a start time of ${previousEnd}s`)
    previousEnd = shot.end
  }
  const { duration } = probeVideo(reference)
  requireValue(previousEnd <= duration, file, `every cut within the ${duration}s reference video`)
}

const [kind, file, reference, ...rest] = process.argv.slice(2)
if (rest.length || !file || !(kind === 'format' && reference || kind === 'video' && !reference)) {
  console.error('Usage: node validate-assets.mjs format <format.yaml> <reference-video>')
  console.error('       node validate-assets.mjs video <recreation.mp4>')
  process.exit(2)
}

try {
  if (kind === 'format') {
    await validateFormat(file, reference)
  } else {
    const { formats } = probeVideo(file)
    requireValue(/\.mp4$/i.test(file) && formats.includes('mp4'), file, 'an MP4 video')
  }
  console.log(`${file}: valid`)
} catch (error) {
  console.error(`${file}: ${error.stderr?.trim() || error.message}`)
  process.exitCode = 1
}
