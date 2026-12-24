#!/usr/bin/env node
// Analyze raw capture (video + optional events.jsonl, webcam, captions, voiceover, music, logo, preset)
// and generate demo/project.yaml.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { readYamlFile, writeYamlFile } from './yaml.mjs'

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
  if (res.status !== 0) {
    throw new Error(`ffprobe failed for ${file}:\n${res.stderr}`)
  }
  const data = JSON.parse(res.stdout)
  const v = (data.streams || []).find((s) => s.codec_type === 'video')
  if (!v) throw new Error(`No video stream found in ${file}`)
  const a = (data.streams || []).find((s) => s.codec_type === 'audio')
  let fps = 60
  if (v.r_frame_rate && v.r_frame_rate.includes('/')) {
    const [n, d] = v.r_frame_rate.split('/').map(Number)
    if (n > 0 && d > 0) fps = Math.round(n / d)
  }
  return {
    width: Number(v.width),
    height: Number(v.height),
    duration: Number(Number(data.format?.duration || 0).toFixed(3)),
    fps: Math.max(15, Math.min(120, fps)),
    hasAudio: Boolean(a)
  }
}

function parseEvents(file) {
  if (!file || !fs.existsSync(file)) return []
  const events = []
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    try {
      const ev = JSON.parse(line)
      if (typeof ev.t === 'number') events.push(ev)
    } catch {}
  }
  events.sort((a, b) => a.t - b.t)
  return events
}

function formatKeystroke(ev) {
  if (ev.label) return ev.label
  const sym = { Meta: '⌘', Shift: '⇧', Alt: '⌥', Control: '⌃' }
  const keyMap = { Enter: '↵', Escape: 'Esc', Tab: 'Tab', Backspace: '⌫', ' ': 'Space' }
  const mods = (ev.modifiers || []).map((m) => sym[m] || m)
  const k = keyMap[ev.key] || (String(ev.key || '').length === 1 ? String(ev.key).toUpperCase() : ev.key)
  return [...mods, k].filter(Boolean).join(' ')
}

function detectAutoZooms(events, markers, duration, defaultScale = 1.75) {
  const triggers = []
  for (const m of markers || []) {
    triggers.push({ t: m.t, x: m.x ?? 0.5, y: m.y ?? 0.5, scale: m.scale ?? defaultScale, label: m.label || 'Highlight' })
  }
  for (const ev of events) {
    if (ev.type === 'down' || ev.type === 'click') {
      const rect = ev.targetRect
      const x = rect ? rect.x + rect.w * 0.5 : ev.x
      const y = rect ? rect.y + rect.h * 0.5 : ev.y
      if (typeof x === 'number' && typeof y === 'number') {
        triggers.push({ t: ev.t, x, y, scale: defaultScale, label: ev.label || 'Click focus' })
      }
    }
  }
  triggers.sort((a, b) => a.t - b.t)

  const clusters = []
  for (const tr of triggers) {
    const prev = clusters[clusters.length - 1]
    if (prev && tr.t - prev.endRaw <= 2.3 && Math.hypot(tr.x - prev.x, tr.y - prev.y) < 0.36) {
      prev.endRaw = tr.t
      prev.count++
      prev.x = (prev.x * (prev.count - 1) + tr.x) / prev.count
      prev.y = (prev.y * (prev.count - 1) + tr.y) / prev.count
      if (tr.label && tr.label !== 'Click focus') prev.label = tr.label
    } else {
      clusters.push({
        startRaw: tr.t,
        endRaw: tr.t,
        x: tr.x,
        y: tr.y,
        scale: tr.scale,
        label: tr.label,
        count: 1
      })
    }
  }

  const defaultIntro = 0.48
  const defaultOutro = 0.56
  const zooms = []
  for (const c of clusters) {
    const start = Math.max(0, Number((c.startRaw - 0.45).toFixed(3)))
    const end = Math.min(duration, Number((c.endRaw + 1.45).toFixed(3)))
    if (end - start < 0.9) continue
    const prev = zooms[zooms.length - 1]
    if (prev && start < prev.end + prev.outro + defaultIntro + 0.1) {
      prev.end = Math.max(prev.end, end)
      prev.x = Number(((prev.x + c.x) * 0.5).toFixed(4))
      prev.y = Number(((prev.y + c.y) * 0.5).toFixed(4))
      continue
    }
    zooms.push({
      start,
      end,
      scale: Number(c.scale.toFixed(2)),
      x: Number(Math.max(0.05, Math.min(0.95, c.x)).toFixed(4)),
      y: Number(Math.max(0.05, Math.min(0.95, c.y)).toFixed(4)),
      intro: defaultIntro,
      outro: defaultOutro,
      followCursor: true,
      label: c.label
    })
  }
  return zooms
}

function detectSpeedSegments(events, duration, hasAudio) {
  if (hasAudio || events.length < 4) return []
  const activeTimes = events
    .filter((e) => e.type === 'down' || e.type === 'key' || e.type === 'char')
    .map((e) => e.t)

  const segments = []
  const chars = events.filter((e) => e.type === 'char')
  let runStart = null
  let runEnd = null
  for (const ch of chars) {
    if (runStart == null) {
      runStart = ch.t
      runEnd = ch.t
    } else if (ch.t - runEnd <= 0.35) {
      runEnd = ch.t
    } else {
      if (runEnd - runStart >= 2.2) {
        segments.push({
          start: Number((runStart + 0.2).toFixed(3)),
          end: Number((runEnd - 0.1).toFixed(3)),
          rate: 2.0,
          label: 'Typing'
        })
      }
      runStart = ch.t
      runEnd = ch.t
    }
  }
  if (runStart != null && runEnd - runStart >= 2.2) {
    segments.push({
      start: Number((runStart + 0.2).toFixed(3)),
      end: Number((runEnd - 0.1).toFixed(3)),
      rate: 2.0,
      label: 'Typing'
    })
  }

  const anchors = [0, ...activeTimes, duration]
  for (let i = 0; i < anchors.length - 1; i++) {
    const gap = anchors[i + 1] - anchors[i]
    if (gap >= 3.2) {
      const s = Number((anchors[i] + 0.7).toFixed(3))
      const e = Number((anchors[i + 1] - 0.7).toFixed(3))
      if (e - s >= 1.6 && !segments.some((seg) => !(e <= seg.start || s >= seg.end))) {
        segments.push({ start: s, end: e, rate: 2.2, label: 'Idle' })
      }
    }
  }
  segments.sort((a, b) => a.start - b.start)
  return segments
}

function extractKeystrokes(events) {
  const out = []
  for (const ev of events) {
    if (ev.type !== 'key') continue
    const label = formatKeystroke(ev)
    if (!label) continue
    const prev = out[out.length - 1]
    if (prev && ev.t - prev.t < 0.35 && prev.label === label) continue
    out.push({
      t: Number(ev.t.toFixed(3)),
      duration: 1.35,
      label
    })
  }
  return out
}

function findFirstVideo(rawDir) {
  const preferred = path.join(rawDir, 'screen.mp4')
  if (fs.existsSync(preferred)) return preferred
  for (const name of fs.readdirSync(rawDir)) {
    if (/^(screen|recording|demo).*\.(mp4|mov|webm)$/i.test(name)) return path.join(rawDir, name)
  }
  for (const name of fs.readdirSync(rawDir)) {
    if (/\.(mp4|mov|webm)$/i.test(name) && !/^webcam/i.test(name)) return path.join(rawDir, name)
  }
  throw new Error(`No screen recording video found in ${rawDir}`)
}

function copyMediaIfExists(srcPath, mediaDir, baseName) {
  if (!srcPath || !fs.existsSync(srcPath)) return null
  const ext = path.extname(srcPath).toLowerCase()
  const destName = `${baseName}${ext}`
  fs.copyFileSync(srcPath, path.join(mediaDir, destName))
  return `media/${destName}`
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.raw || !args.out) {
    process.stderr.write(
      'Usage: node scripts/analyze.mjs --raw <raw-dir> --out <demo-dir> [--aspect 16:9] [--preset mesh] [--preset-file preset.yaml] [--zoom 1.75] [--device none|macos|browser|iphone] [--inset 0] [--voiceover path] [--music path] [--logo path] [--title "..."]\n'
    )
    process.exit(1)
  }

  const rawDir = path.resolve(args.raw)
  const outDir = path.resolve(args.out)
  const mediaDir = path.join(outDir, 'media')
  fs.mkdirSync(mediaDir, { recursive: true })

  const presetOverrides = args['preset-file'] ? readYamlFile(path.resolve(args['preset-file'])) || {} : {}

  const captureJsonPath = path.join(rawDir, 'capture.json')
  const captureMeta = fs.existsSync(captureJsonPath) ? JSON.parse(fs.readFileSync(captureJsonPath, 'utf8')) : {}

  const srcVideoAbs = captureMeta.video ? path.join(rawDir, captureMeta.video) : findFirstVideo(rawDir)
  const info = probeMedia(srcVideoAbs)
  const screenRel = copyMediaIfExists(srcVideoAbs, mediaDir, 'screen')

  const eventsSrc = captureMeta.events ? path.join(rawDir, captureMeta.events) : path.join(rawDir, 'events.jsonl')
  let eventsRel = null
  let events = []
  if (fs.existsSync(eventsSrc)) {
    fs.copyFileSync(eventsSrc, path.join(mediaDir, 'events.jsonl'))
    eventsRel = 'media/events.jsonl'
    events = parseEvents(eventsSrc)
  }

  let webcamCfg = null
  const webcamSrc = captureMeta.webcam ? path.join(rawDir, captureMeta.webcam) : path.join(rawDir, 'webcam.mp4')
  const webcamRel = copyMediaIfExists(webcamSrc, mediaDir, 'webcam')
  if (webcamRel) {
    webcamCfg = {
      video: webcamRel,
      layout: 'pip',
      corner: 'bottom-right',
      shape: 'circle',
      size: 0.19,
      shrinkOnZoom: 0.78,
      avoidCursor: true,
      splitRatio: 0.34,
      cameraSide: 'right',
      mirror: false,
      colorPreset: 'none',
      hideRanges: [],
      ...(presetOverrides.webcam || {})
    }
  }

  let captionsCfg = null
  const captionsSrc = args.captions ? path.resolve(args.captions) : path.join(rawDir, 'captions.vtt')
  if (fs.existsSync(captionsSrc)) {
    fs.copyFileSync(captionsSrc, path.join(mediaDir, 'captions.vtt'))
    captionsCfg = {
      vtt: 'media/captions.vtt',
      position: 'bottom',
      fontSize: 32,
      highlightActiveWord: false,
      ...(presetOverrides.captions || {})
    }
  }

  const voiceoverRel = args.voiceover ? copyMediaIfExists(path.resolve(args.voiceover), mediaDir, 'voiceover') : null
  const musicRel = args.music ? copyMediaIfExists(path.resolve(args.music), mediaDir, 'music') : null
  const logoRel = args.logo ? copyMediaIfExists(path.resolve(args.logo), mediaDir, 'logo') : null

  const defaultZoom = Number(args.zoom || 1.75)
  const zooms = detectAutoZooms(events, captureMeta.markers || [], info.duration, defaultZoom)
  const speedSegments = detectSpeedSegments(events, info.duration, info.hasAudio || Boolean(voiceoverRel))
  const keystrokes = extractKeystrokes(events)
  const blurRegions = (captureMeta.blurRegions || []).map((b) => ({
    x: Number(b.x),
    y: Number(b.y),
    w: Number(b.w),
    h: Number(b.h),
    start: b.start ?? 0,
    end: b.end ?? info.duration,
    radius: Number(b.radius ?? 16)
  }))
  const spotlights = (captureMeta.spotlights || []).map((s) => ({
    x: Number(s.x),
    y: Number(s.y),
    w: Number(s.w),
    h: Number(s.h),
    start: Number(s.start),
    end: Math.min(info.duration, Number(s.end)),
    dim: Number(s.dim ?? 0.55)
  }))
  const loupes = (captureMeta.loupes || []).map((l) => ({
    x: Number(l.x),
    y: Number(l.y),
    start: Number(l.start),
    end: Math.min(info.duration, Number(l.end)),
    radius: Number(l.radius ?? 0.14),
    scale: Number(l.scale ?? 2.2),
    followCursor: Boolean(l.followCursor),
    label: l.label || 'Detail'
  }))

  const isMobile = Boolean(captureMeta.mobile)
  const defaultDevice = args.device || presetOverrides.frame?.device || (isMobile ? 'iphone' : 'none')

  const project = {
    version: 2,
    title: args.title || captureMeta.url || 'Product Demo',
    aspect: args.aspect || presetOverrides.aspect || '16:9',
    fps: Math.min(60, info.fps || 60),
    source: {
      video: screenRel,
      width: info.width,
      height: info.height,
      duration: info.duration,
      hasAudio: info.hasAudio,
      events: eventsRel
    },
    crop: {
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      ...(presetOverrides.crop || {})
    },
    trim: { start: 0, end: info.duration },
    cuts: [],
    holds: [],
    speedSegments,
    background: {
      preset: args.preset || presetOverrides.background?.preset || 'mesh',
      padding: 0.08,
      image: null,
      ...(presetOverrides.background || {})
    },
    frame: {
      radius: 22,
      shadow: 0.42,
      border: true,
      device: defaultDevice,
      inset: Number(args.inset ?? presetOverrides.frame?.inset ?? 0),
      insetColor: 'rgba(255, 255, 255, 0.12)',
      url: captureMeta.url || '',
      title: '',
      ...(presetOverrides.frame || {}),
      ...(args.device ? { device: args.device } : {})
    },
    motionBlur: {
      enabled: true,
      cursor: 0.35,
      zoom: 0.25,
      ...(presetOverrides.motionBlur || {})
    },
    cursor: {
      enabled: Boolean(eventsRel) && captureMeta.hideNativeCursor !== false,
      style: isMobile ? 'touch' : 'macos',
      scale: 1.35,
      smooth: 0.14,
      rotateOnMove: !isMobile,
      clickRipple: true,
      hideIdleSeconds: 3.5,
      ...(presetOverrides.cursor || {})
    },
    zooms,
    loupes,
    spotlights,
    annotations: [],
    titleCards: [],
    layoutSegments: [],
    keystrokes,
    blurRegions,
    webcam: webcamCfg,
    watermark: logoRel
      ? { image: logoRel, text: '', corner: 'top-right', size: 0.048, opacity: 0.85, ...(presetOverrides.watermark || {}) }
      : presetOverrides.watermark || null,
    audio: {
      clickSound: Boolean(eventsRel),
      clickVolume: 0.35,
      enhanceVoice: false,
      voiceover: voiceoverRel,
      music: musicRel,
      musicVolume: 0.18,
      musicDucking: true,
      muteSource: false,
      ...(presetOverrides.audio || {})
    },
    captions: captionsCfg
  }

  const outProjectPath = path.join(outDir, 'project.yaml')
  writeYamlFile(outProjectPath, project)

  process.stdout.write(
    `Generated ${outProjectPath} (${info.width}x${info.height}, ${info.duration}s, ${zooms.length} zooms, ${loupes.length} loupes, ${spotlights.length} spotlights, ${speedSegments.length} speed-ups, ${keystrokes.length} keystrokes)\n`
  )
}

main()
