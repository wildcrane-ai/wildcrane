#!/usr/bin/env node

import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'

const exec = promisify(execFile)
const SAMPLE_RATE = 48000

const USAGE = `Usage: node scripts/enhance-voice.mjs --input <edited.wav|edited.mp4> --out <out.wav|out.mp4>
  [--time-map <time-map.json>] [--m4a <preview.m4a>] [--stream <audio-index>]
  [--no-denoise] [--noise-floor <-42>] [--noise-reduction <10>] [--target-lufs <-16>]`

async function run(bin, args) {
  return exec(bin, args, { maxBuffer: 16 * 1024 * 1024 })
}

function parseNumberOption(raw, name, min, max) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`)
  }
  return value
}

async function probe(file, streamChoice = null) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=index,codec_type,sample_rate,duration,duration_ts,nb_samples:format=duration',
    '-of', 'json',
    file,
  ])
  const parsed = JSON.parse(stdout)
  const streams = parsed.streams ?? []
  const audioStreams = streams.filter(s => s.codec_type === 'audio')
  if (!audioStreams.length) throw new Error(`No audio stream found in ${file}`)

  let audio = audioStreams[0]
  if (streamChoice !== null) {
    audio = audioStreams.find(s => s.index === streamChoice) ?? audioStreams[streamChoice]
    if (!audio) throw new Error(`Audio stream ${streamChoice} not found in ${file}`)
  }

  const hasVideo = streams.some(s => s.codec_type === 'video')
  const duration = Number(audio.duration) || Number(parsed.format?.duration)
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Could not determine audio duration for ${file}`)
  }
  const nbSamples = Number(audio.nb_samples)
  return {
    audio,
    hasVideo,
    duration,
    nbSamples: Number.isSafeInteger(nbSamples) && nbSamples > 0 ? nbSamples : null,
  }
}

async function targetSamples(info, timeMapPath) {
  if (timeMapPath) {
    const raw = JSON.parse(await readFile(timeMapPath, 'utf8'))
    if (Number.isSafeInteger(raw.edited_duration_samples) && raw.edited_duration_samples > 0) {
      const sr = Number(raw.sample_rate_hz) || SAMPLE_RATE
      return Math.round(raw.edited_duration_samples * (SAMPLE_RATE / sr))
    }
    throw new Error(`Invalid edited_duration_samples in ${timeMapPath}`)
  }
  if (Number(info.audio.sample_rate) === SAMPLE_RATE && info.nbSamples) return info.nbSamples
  return Math.max(1, Math.round(info.duration * SAMPLE_RATE))
}

function parseLoudnormStats(stderr) {
  const start = stderr.lastIndexOf('{')
  const end = stderr.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(stderr.slice(start, end + 1))
  } catch {
    return null
  }
}

function hasFiniteLoudnormStats(stats) {
  return Boolean(
    stats &&
    ['input_i', 'input_tp', 'input_lra', 'input_thresh'].every(key => Number.isFinite(Number(stats[key])))
  )
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: 'string' },
      out: { type: 'string' },
      'time-map': { type: 'string' },
      m4a: { type: 'string' },
      stream: { type: 'string' },
      'no-denoise': { type: 'boolean', default: false },
      'noise-floor': { type: 'string', default: '-42' },
      'noise-reduction': { type: 'string', default: '10' },
      'target-lufs': { type: 'string', default: '-16' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help || !values.input || !values.out) {
    console.error(USAGE)
    process.exit(values.help ? 0 : 1)
  }

  const input = path.resolve(values.input)
  const out = path.resolve(values.out)
  const m4a = values.m4a ? path.resolve(values.m4a) : null
  if (input === out || (m4a && (input === m4a || out === m4a))) {
    throw new Error('Output paths (--out, --m4a) must differ from --input and from each other')
  }

  const denoise = !values['no-denoise']
  const noiseFloor = parseNumberOption(values['noise-floor'], '--noise-floor', -80, -20)
  const noiseReduction = parseNumberOption(values['noise-reduction'], '--noise-reduction', 0.01, 40)
  const targetLufs = parseNumberOption(values['target-lufs'], '--target-lufs', -24, -10)
  const streamChoice = values.stream !== undefined
    ? Math.trunc(parseNumberOption(values.stream, '--stream', 0, 128))
    : null

  const info = await probe(input, streamChoice)
  const samples = await targetSamples(info, values['time-map'])
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'faceless-voice-'))

  try {
    const cleaned = path.join(scratch, 'cleaned.wav')
    const normalized = path.join(scratch, 'normalized.wav')
    const clockLock = `aresample=${SAMPLE_RATE},apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=N/SR/TB`

    const stage1 = [
      `aresample=${SAMPLE_RATE}`,
      'highpass=f=80',
      ...(denoise ? [`afftdn=nr=${noiseReduction}:nf=${noiseFloor}:tn=1`] : []),
      'acompressor=threshold=0.125:ratio=2:attack=10:release=100',
      clockLock,
    ].join(',')

    await run('ffmpeg', [
      '-v', 'error', '-y', '-i', input,
      '-map', `0:${info.audio.index}`, '-vn', '-af', stage1,
      '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s24le', '-rf64', 'auto',
      cleaned,
    ])

    const baseLoudnorm = `loudnorm=I=${targetLufs}:TP=-1.5:LRA=11`
    const measure = await run('ffmpeg', [
      '-v', 'info', '-i', cleaned,
      '-af', `${baseLoudnorm}:print_format=json`,
      '-f', 'null', '-',
    ])
    const pass1 = parseLoudnormStats(measure.stderr)
    let master = cleaned
    let loudnormApplied = false
    let pass2 = null

    if (hasFiniteLoudnormStats(pass1)) {
      const measured = [
        baseLoudnorm,
        `measured_I=${pass1.input_i}`,
        `measured_TP=${pass1.input_tp}`,
        `measured_LRA=${pass1.input_lra}`,
        `measured_thresh=${pass1.input_thresh}`,
        ...(Number.isFinite(Number(pass1.target_offset)) ? [`offset=${pass1.target_offset}`] : []),
        'linear=true',
        'print_format=json',
      ].join(':')
      const normRun = await run('ffmpeg', [
        '-v', 'info', '-y', '-i', cleaned,
        '-af', `${measured},${clockLock}`,
        '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s24le', '-rf64', 'auto',
        normalized,
      ])
      pass2 = parseLoudnormStats(normRun.stderr)
      master = normalized
      loudnormApplied = true
    }

    const masterInfo = await probe(master)
    if (masterInfo.nbSamples !== null && masterInfo.nbSamples !== samples) {
      throw new Error(`Sample lock mismatch: expected ${samples}, got ${masterInfo.nbSamples}`)
    }

    await mkdir(path.dirname(out), { recursive: true })
    const outExt = path.extname(out).toLowerCase()
    if (['.mp4', '.mov', '.m4v'].includes(outExt) && info.hasVideo) {
      await run('ffmpeg', [
        '-v', 'error', '-y',
        '-i', input, '-i', master,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart',
        out,
      ])
    } else if (outExt === '.wav') {
      await copyFile(master, out)
    } else {
      await run('ffmpeg', [
        '-v', 'error', '-y', '-i', master,
        '-c:a', outExt === '.mp3' ? 'libmp3lame' : 'aac',
        '-b:a', '192k',
        ...(outExt === '.m4a' || outExt === '.mp4' ? ['-movflags', '+faststart'] : []),
        out,
      ])
    }

    if (m4a) {
      await mkdir(path.dirname(m4a), { recursive: true })
      await run('ffmpeg', [
        '-v', 'error', '-y', '-i', master,
        '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart',
        m4a,
      ])
    }

    const outInfo = await probe(out)
    const targetDuration = samples / SAMPLE_RATE
    const masterDriftMs = Number(((masterInfo.duration - targetDuration) * 1000).toFixed(3))
    console.log(JSON.stringify({
      input,
      out,
      ...(m4a ? { m4a } : {}),
      target_samples: samples,
      master_samples: masterInfo.nbSamples ?? samples,
      target_duration_s: Number(targetDuration.toFixed(6)),
      out_duration_s: Number(outInfo.duration.toFixed(6)),
      master_drift_ms: masterDriftMs,
      denoise,
      loudnorm_applied: loudnormApplied,
      ...(pass1 && Number.isFinite(Number(pass1.input_i)) ? { input_lufs: Number(pass1.input_i) } : {}),
      ...(pass2 && Number.isFinite(Number(pass2.output_i)) ? { output_lufs: Number(pass2.output_i) } : {}),
      ...(pass2 && Number.isFinite(Number(pass2.output_tp)) ? { output_tp_db: Number(pass2.output_tp) } : {}),
    }, null, 2))
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
