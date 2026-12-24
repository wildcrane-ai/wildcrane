#!/usr/bin/env node
// Stitch multiple raw capture folders (or standalone videos) into one unified raw/ folder,
// normalizing resolution/fps/audio and offsetting all events, markers, blurs, spotlights, and loupes.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) args[key] = true
      else {
        args[key] = next
        i++
      }
    }
  }
  return args
}

function probeMedia(file) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,r_frame_rate:format=duration', '-of', 'json', file],
    { encoding: 'utf8' }
  )
  if (res.status !== 0) throw new Error(`ffprobe failed for ${file}:\n${res.stderr}`)
  const data = JSON.parse(res.stdout)
  const v = (data.streams || []).find((s) => s.codec_type === 'video')
  if (!v) throw new Error(`No video stream in ${file}`)
  const a = (data.streams || []).find((s) => s.codec_type === 'audio')
  let fps = 60
  if (v.r_frame_rate?.includes('/')) {
    const [n, d] = v.r_frame_rate.split('/').map(Number)
    if (n > 0 && d > 0) fps = Math.round(n / d)
  }
  return {
    width: Number(v.width),
    height: Number(v.height),
    duration: Number(data.format?.duration || 0),
    fps: Math.max(15, Math.min(120, fps)),
    hasAudio: Boolean(a)
  }
}

function resolveClip(inputPath) {
  const abs = path.resolve(inputPath)
  if (!fs.existsSync(abs)) throw new Error(`Clip input not found: ${abs}`)
  const stat = fs.statSync(abs)
  if (stat.isFile()) {
    return { video: abs, events: null, meta: {}, webcam: null }
  }
  const metaPath = path.join(abs, 'capture.json')
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {}
  const video = meta.video ? path.join(abs, meta.video) : path.join(abs, 'screen.mp4')
  if (!fs.existsSync(video)) throw new Error(`Missing screen video in ${abs}`)
  const eventsCandidate = meta.events ? path.join(abs, meta.events) : path.join(abs, 'events.jsonl')
  const webcamCandidate = meta.webcam ? path.join(abs, meta.webcam) : path.join(abs, 'webcam.mp4')
  return {
    video,
    events: fs.existsSync(eventsCandidate) ? eventsCandidate : null,
    meta,
    webcam: fs.existsSync(webcamCandidate) ? webcamCandidate : null
  }
}

function stitchVideos(clips, targetW, targetH, targetFps, anyAudio, transition, fadeSec, outFile, field = 'video') {
  const args = ['-y']
  for (const c of clips) {
    args.push('-i', c[field])
  }

  const filters = []
  clips.forEach((c, i) => {
    filters.push(
      `[${i}:v]fps=${targetFps},scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=#0f172a,setsar=1,format=yuv420p[v${i}]`
    )
    if (anyAudio) {
      if (c.info.hasAudio) {
        filters.push(`[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`)
      } else {
        filters.push(`aevalsrc=0:d=${c.info.duration.toFixed(4)}:s=48000:c=stereo[a${i}]`)
      }
    }
  })

  if (transition === 'fade' && clips.length > 1) {
    let curV = '[v0]'
    let curA = '[a0]'
    let accDur = clips[0].info.duration
    for (let i = 1; i < clips.length; i++) {
      const fd = Math.min(fadeSec, Math.max(0.05, Math.min(accDur, clips[i].info.duration) * 0.35))
      const offset = Math.max(0, accDur - fd)
      const nextV = i === clips.length - 1 ? '[vout]' : `[vx${i}]`
      filters.push(`${curV}[v${i}]xfade=transition=fade:duration=${fd.toFixed(3)}:offset=${offset.toFixed(3)}${nextV}`)
      curV = nextV
      if (anyAudio) {
        const nextA = i === clips.length - 1 ? '[aout]' : `[ax${i}]`
        filters.push(`${curA}[a${i}]acrossfade=d=${fd.toFixed(3)}${nextA}`)
        curA = nextA
      }
      accDur = offset + clips[i].info.duration
    }
  } else {
    const vIn = clips.map((_, i) => `[v${i}]`).join('')
    if (anyAudio) {
      const pairs = clips.map((_, i) => `[v${i}][a${i}]`).join('')
      filters.push(`${pairs}concat=n=${clips.length}:v=1:a=1[vout][aout]`)
    } else {
      filters.push(`${vIn}concat=n=${clips.length}:v=1:a=0[vout]`)
    }
  }

  const gop = String(Math.max(15, Math.round(targetFps / 2)))
  args.push('-filter_complex', filters.join(';'), '-map', '[vout]')
  if (anyAudio) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k')
  args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-g', gop, '-keyint_min', gop, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outFile)

  const res = spawnSync('ffmpeg', args, { encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`ffmpeg concat failed:\n${res.stderr}`)
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.inputs || !args.out) {
    process.stderr.write(
      'Usage: node scripts/concat-clips.mjs --inputs clip1,clip2[,clip3] --out <merged-raw-dir> [--transition cut|fade] [--fade 0.35]\n'
    )
    process.exit(1)
  }

  const inputList = String(args.inputs)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (inputList.length < 2) throw new Error('Provide at least two comma-separated clip paths in --inputs.')

  const transition = args.transition === 'fade' ? 'fade' : 'cut'
  const fadeSec = Math.max(0.05, Math.min(2, Number(args.fade ?? 0.35)))
  const outDir = path.resolve(args.out)
  fs.mkdirSync(outDir, { recursive: true })

  const clips = inputList.map((p) => {
    const c = resolveClip(p)
    return { ...c, info: probeMedia(c.video) }
  })

  const targetW = clips[0].info.width
  const targetH = clips[0].info.height
  const targetFps = Math.min(60, clips[0].info.fps)
  const anyAudio = clips.some((c) => c.info.hasAudio)

  const outScreen = path.join(outDir, 'screen.mp4')
  stitchVideos(clips, targetW, targetH, targetFps, anyAudio, transition, fadeSec, outScreen, 'video')

  let hasWebcam = false
  if (clips.every((c) => Boolean(c.webcam))) {
    const camClips = clips.map((c) => ({ ...c, info: probeMedia(c.webcam) }))
    const camOut = path.join(outDir, 'webcam.mp4')
    stitchVideos(camClips, camClips[0].info.width, camClips[0].info.height, targetFps, false, transition, fadeSec, camOut, 'webcam')
    hasWebcam = true
  }

  const mergedEvents = []
  const mergedMarkers = []
  const mergedBlurs = []
  const mergedSpotlights = []
  const mergedLoupes = []

  let offset = 0
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i]
    const clipStart = offset
    const clipDur = c.info.duration

    if (c.events) {
      for (const raw of fs.readFileSync(c.events, 'utf8').split('\n')) {
        const line = raw.trim()
        if (!line) continue
        try {
          const ev = JSON.parse(line)
          if (typeof ev.t === 'number') {
            mergedEvents.push({ ...ev, t: Number((ev.t + clipStart).toFixed(4)) })
          }
        } catch {}
      }
    }
    for (const m of c.meta.markers || []) {
      mergedMarkers.push({ ...m, t: Number((Number(m.t) + clipStart).toFixed(3)) })
    }
    for (const b of c.meta.blurRegions || []) {
      mergedBlurs.push({
        ...b,
        start: Number(((b.start ?? 0) + clipStart).toFixed(3)),
        end: Number(((b.end ?? clipDur) + clipStart).toFixed(3))
      })
    }
    for (const s of c.meta.spotlights || []) {
      mergedSpotlights.push({
        ...s,
        start: Number((Number(s.start) + clipStart).toFixed(3)),
        end: Number((Number(s.end) + clipStart).toFixed(3))
      })
    }
    for (const l of c.meta.loupes || []) {
      mergedLoupes.push({
        ...l,
        start: Number((Number(l.start) + clipStart).toFixed(3)),
        end: Number((Number(l.end) + clipStart).toFixed(3))
      })
    }

    const overlap = transition === 'fade' && i < clips.length - 1
      ? Math.min(fadeSec, Math.max(0.05, Math.min(clipDur, clips[i + 1].info.duration) * 0.35))
      : 0
    offset += clipDur - overlap
  }

  let eventsFile = null
  if (mergedEvents.length > 0) {
    mergedEvents.sort((a, b) => a.t - b.t)
    fs.writeFileSync(path.join(outDir, 'events.jsonl'), mergedEvents.map((e) => JSON.stringify(e)).join('\n') + '\n')
    eventsFile = 'events.jsonl'
  }

  const finalInfo = probeMedia(outScreen)
  const captureMeta = {
    source: 'concat',
    clipCount: clips.length,
    transition,
    video: 'screen.mp4',
    events: eventsFile,
    webcam: hasWebcam ? 'webcam.mp4' : null,
    width: finalInfo.width,
    height: finalInfo.height,
    fps: targetFps,
    duration: Number(finalInfo.duration.toFixed(3)),
    hideNativeCursor: clips.every((c) => c.meta.hideNativeCursor !== false),
    mobile: clips.every((c) => Boolean(c.meta.mobile)),
    hasAudio: finalInfo.hasAudio,
    markers: mergedMarkers,
    blurRegions: mergedBlurs,
    spotlights: mergedSpotlights,
    loupes: mergedLoupes
  }
  fs.writeFileSync(path.join(outDir, 'capture.json'), JSON.stringify(captureMeta, null, 2) + '\n')

  process.stdout.write(
    `Stitched ${clips.length} clips (${transition}) -> ${outDir} (${finalInfo.width}x${finalInfo.height}, ${captureMeta.duration}s, ${mergedEvents.length} events)\n`
  )
}

main()
