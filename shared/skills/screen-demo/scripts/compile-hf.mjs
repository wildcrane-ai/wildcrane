#!/usr/bin/env node
// Compile a Screen Demo YAML project (project.yaml + events.jsonl + media) into
// an offline, deterministic HyperFrames composition (standalone or sub-composition)
// plus shots.yaml and a pre-mixed audio track (clicks / source / voiceover / BGM).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readYamlFile, stringifyYaml } from './yaml.mjs'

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

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v))
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeJson(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function parseEventsJsonl(text) {
  if (!text) return []
  const out = []
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try {
      out.push(JSON.parse(s))
    } catch {
      // Ignore malformed trailing line
    }
  }
  out.sort((a, b) => (a.t || 0) - (b.t || 0))
  return out
}

function parseVttTime(s) {
  const parts = s.trim().split(':').map(Number)
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return Number(s) || 0
}

function parseVtt(text) {
  if (!text) return []
  const cues = []
  const blocks = String(text).replace(/\r\n/g, '\n').split(/\n\n+/)
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
    const timeIdx = lines.findIndex((l) => l.includes('-->'))
    if (timeIdx === -1) continue
    const [a, b] = lines[timeIdx].split('-->').map((x) => x.trim().split(/\s+/)[0])
    const start = parseVttTime(a)
    const end = parseVttTime(b)
    const body = lines.slice(timeIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim()
    if (body && end > start) cues.push({ start, end, text: body })
  }
  return cues
}

// --- Timeline builder (source seconds <-> output seconds, supporting cuts, holds, speedSegments) ---

function buildTimeline(project) {
  const srcDuration = Number(project.source?.duration || 0)
  const trimStart = clamp(Number(project.trim?.start ?? 0), 0, srcDuration)
  const trimEnd = clamp(Number(project.trim?.end ?? srcDuration), trimStart, srcDuration)

  const cuts = (project.cuts || [])
    .map((c) => ({ start: clamp(Number(c.start), trimStart, trimEnd), end: clamp(Number(c.end), trimStart, trimEnd) }))
    .filter((c) => c.end > c.start)
    .sort((a, b) => a.start - b.start)

  const mergedCuts = []
  for (const c of cuts) {
    const last = mergedCuts[mergedCuts.length - 1]
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end)
    else mergedCuts.push({ ...c })
  }

  const kept = []
  let cursor = trimStart
  for (const c of mergedCuts) {
    if (c.start > cursor) kept.push({ start: cursor, end: c.start })
    cursor = Math.max(cursor, c.end)
  }
  if (trimEnd > cursor) kept.push({ start: cursor, end: trimEnd })

  const speeds = (project.speedSegments || [])
    .map((s) => ({
      start: Number(s.start),
      end: Number(s.end),
      rate: clamp(Number(s.rate || 1), 0.25, 8)
    }))
    .filter((s) => s.end > s.start && Math.abs(s.rate - 1) > 0.01)
    .sort((a, b) => a.start - b.start)

  const holds = (project.holds || [])
    .map((h) => ({
      t: clamp(Number(h.t), trimStart, trimEnd),
      duration: clamp(Number(h.duration || 1.2), 0.1, 20),
      label: h.label || 'Hold'
    }))
    .filter((h) => h.duration > 0)
    .sort((a, b) => a.t - b.t)

  const segments = []
  let outCursor = 0

  for (const span of kept) {
    const splits = new Set([span.start, span.end])
    for (const sp of speeds) {
      if (sp.start > span.start && sp.start < span.end) splits.add(sp.start)
      if (sp.end > span.start && sp.end < span.end) splits.add(sp.end)
    }
    for (const h of holds) {
      if (h.t >= span.start && h.t <= span.end) splits.add(h.t)
    }
    const pts = [...splits].sort((a, b) => a - b)

    const insertHoldsAt = (t) => {
      for (const h of holds) {
        if (Math.abs(h.t - t) < 0.0005 && !h._placed) {
          h._placed = true
          segments.push({
            type: 'hold',
            srcStart: t,
            srcEnd: t,
            outStart: outCursor,
            outEnd: outCursor + h.duration,
            rate: 0,
            label: h.label
          })
          outCursor += h.duration
        }
      }
    }

    insertHoldsAt(pts[0])
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]
      const b = pts[i + 1]
      if (b - a > 0.0005) {
        const mid = (a + b) / 2
        const sp = speeds.find((s) => mid >= s.start && mid <= s.end)
        const rate = sp ? sp.rate : 1
        const outDur = (b - a) / rate
        segments.push({
          type: 'play',
          srcStart: a,
          srcEnd: b,
          outStart: outCursor,
          outEnd: outCursor + outDur,
          rate
        })
        outCursor += outDur
      }
      insertHoldsAt(b)
    }
  }

  const duration = Math.max(0.1, outCursor)

  function sourceToOutput(srcTime) {
    if (segments.length === 0) return 0
    for (const seg of segments) {
      if (seg.type === 'play' && srcTime >= seg.srcStart && srcTime <= seg.srcEnd) {
        return seg.outStart + (srcTime - seg.srcStart) / seg.rate
      }
      if (seg.type === 'hold' && Math.abs(srcTime - seg.srcStart) < 0.001) {
        return seg.outStart
      }
    }
    let best = 0
    for (const seg of segments) {
      if (srcTime >= seg.srcEnd) best = seg.outEnd
    }
    return best
  }

  return { duration, segments, sourceToOutput }
}

// --- Audio mixing (remapped source audio + click SFX + voiceover + ducked music) ---

function extractRemappedAudio(srcVideo, timeline, outWav) {
  const inputs = []
  const filterParts = []
  const labels = []
  let idx = 0

  for (const seg of timeline.segments) {
    if (seg.type === 'hold') {
      const d = seg.outEnd - seg.outStart
      filterParts.push(`aevalsrc=0:channel_layout=stereo:sample_rate=48000:d=${d.toFixed(4)}[a${idx}]`)
      labels.push(`[a${idx}]`)
      idx++
    } else {
      const rate = seg.rate || 1
      const atempoChain = []
      let r = rate
      while (r > 2) {
        atempoChain.push('atempo=2.0')
        r /= 2
      }
      while (r < 0.5) {
        atempoChain.push('atempo=0.5')
        r *= 2
      }
      if (Math.abs(r - 1) > 0.01) atempoChain.push(`atempo=${r.toFixed(4)}`)
      const tempoStr = atempoChain.length ? ',' + atempoChain.join(',') : ''
      filterParts.push(
        `[0:a]atrim=start=${seg.srcStart.toFixed(4)}:end=${seg.srcEnd.toFixed(4)},asetpts=PTS-STARTPTS${tempoStr},aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${idx}]`
      )
      labels.push(`[a${idx}]`)
      idx++
    }
  }

  if (labels.length === 0) return false
  inputs.push('-i', srcVideo)
  const filter = `${filterParts.join(';')};${labels.join('')}concat=n=${labels.length}:v=0:a=1[out]`
  const res = spawnSync(
    'ffmpeg',
    ['-y', ...inputs, '-filter_complex', filter, '-map', '[out]', '-ar', '48000', '-ac', '2', outWav],
    { encoding: 'utf8' }
  )
  return res.status === 0 && fs.existsSync(outWav)
}

function synthesizeClickWav(events, timeline, duration, volume, outWav) {
  const sampleRate = 48000
  const totalSamples = Math.max(1, Math.ceil(duration * sampleRate))
  const pcm = new Float32Array(totalSamples)
  const clickTimes = []
  for (const ev of events) {
    if (ev.type === 'down' || ev.type === 'click') {
      const ot = timeline.sourceToOutput(ev.t)
      if (Number.isFinite(ot) && ot >= 0 && ot < duration) clickTimes.push(ot)
    }
  }
  if (clickTimes.length === 0) return false

  const vol = clamp(Number(volume ?? 0.35), 0.05, 1) * 0.55
  const clickSamples = Math.floor(sampleRate * 0.028)
  for (const ct of clickTimes) {
    const startIdx = Math.floor(ct * sampleRate)
    for (let i = 0; i < clickSamples && startIdx + i < totalSamples; i++) {
      const t = i / sampleRate
      const env = Math.exp(-t * 175)
      const freq = 1350 * Math.exp(-t * 72) + 210
      const body = Math.sin(2 * Math.PI * freq * t)
      const transient = Math.sin(2 * Math.PI * 3400 * t) * Math.exp(-t * 520) * 0.45
      pcm[startIdx + i] += (body + transient) * env * vol
    }
  }

  const dataBytes = totalSamples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < totalSamples; i++) {
    const c = Math.max(-1, Math.min(1, pcm[i]))
    buf.writeInt16LE(Math.round(c * 32767), 44 + i * 2)
  }
  fs.writeFileSync(outWav, buf)
  return true
}

function buildAudioMix(project, demoDir, screenSrcAbs, events, timeline, tempDir, outM4a) {
  const audioCfg = project.audio || {}
  const dur = timeline.duration
  const inputs = []
  const filterParts = []
  const speechLabels = []
  const mixLabels = []

  if (project.source?.hasAudio && !audioCfg.muteSource) {
    const remappedWav = path.join(tempDir, 'src-audio.wav')
    if (extractRemappedAudio(screenSrcAbs, timeline, remappedWav)) {
      const idx = inputs.length / 2
      inputs.push('-i', remappedWav)
      const enhance = audioCfg.enhanceVoice ? ',highpass=f=80,afftdn=nf=-25,loudnorm=I=-16:TP=-1.5:LRA=11' : ''
      filterParts.push(`[${idx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${enhance}[src_a]`)
      speechLabels.push('[src_a]')
    }
  }

  if (audioCfg.voiceover) {
    const voAbs = path.resolve(demoDir, audioCfg.voiceover)
    if (fs.existsSync(voAbs)) {
      const idx = inputs.length / 2
      inputs.push('-i', voAbs)
      const enhance = audioCfg.enhanceVoice ? ',highpass=f=80,afftdn=nf=-25,loudnorm=I=-16:TP=-1.5:LRA=11' : ''
      filterParts.push(
        `[${idx}:a]atrim=0:${dur.toFixed(4)},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${enhance}[vo_a]`
      )
      speechLabels.push('[vo_a]')
    }
  }

  let hasSpeech = false
  if (speechLabels.length === 1) {
    hasSpeech = true
    filterParts.push(`${speechLabels[0]}asplit=2[speech_mix][speech_sc]`)
    mixLabels.push('[speech_mix]')
  } else if (speechLabels.length > 1) {
    hasSpeech = true
    filterParts.push(`${speechLabels.join('')}amix=inputs=${speechLabels.length}:normalize=0,asplit=2[speech_mix][speech_sc]`)
    mixLabels.push('[speech_mix]')
  }

  if (audioCfg.clickSound && events.length > 0) {
    const clickWav = path.join(tempDir, 'clicks.wav')
    if (synthesizeClickWav(events, timeline, dur, audioCfg.clickVolume ?? 0.35, clickWav)) {
      const idx = inputs.length / 2
      inputs.push('-i', clickWav)
      filterParts.push(`[${idx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[click_a]`)
      mixLabels.push('[click_a]')
    }
  }

  if (audioCfg.music) {
    const musAbs = path.resolve(demoDir, audioCfg.music)
    if (fs.existsSync(musAbs)) {
      const idx = inputs.length / 2
      inputs.push('-stream_loop', '-1', '-i', musAbs)
      const vol = clamp(Number(audioCfg.musicVolume ?? 0.16), 0, 1)
      const fadeOutStart = Math.max(0, dur - 0.8)
      filterParts.push(
        `[${idx}:a]atrim=0:${dur.toFixed(4)},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${vol.toFixed(3)},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.8[mus_raw]`
      )
      if (hasSpeech && audioCfg.musicDucking !== false) {
        filterParts.push(`[mus_raw][speech_sc]sidechaincompress=threshold=0.03:ratio=5:attack=40:release=320[mus_a]`)
      } else {
        filterParts.push(`[mus_raw]anull[mus_a]`)
      }
      mixLabels.push('[mus_a]')
    }
  }

  if (mixLabels.length === 0) return false
  if (mixLabels.length === 1) {
    filterParts.push(`${mixLabels[0]}anull[aout]`)
  } else {
    filterParts.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:normalize=0,alimiter=limit=0.95[aout]`)
  }

  const res = spawnSync(
    'ffmpeg',
    ['-y', ...inputs, '-filter_complex', filterParts.join(';'), '-map', '[aout]', '-t', dur.toFixed(4), '-c:a', 'aac', '-b:a', '192k', outM4a],
    { encoding: 'utf8' }
  )
  return res.status === 0 && fs.existsSync(outM4a)
}

function extractHoldPng(srcVideo, srcTime, outPng) {
  const res = spawnSync(
    'ffmpeg',
    ['-y', '-ss', Number(srcTime).toFixed(4), '-i', srcVideo, '-frames:v', '1', '-q:v', '2', outPng],
    { encoding: 'utf8' }
  )
  if (res.status !== 0 || !fs.existsSync(outPng)) {
    throw new Error(`Failed extracting hold frame at ${srcTime}s:\n${res.stderr}`)
  }
}

function buildShotsList(project, timeline) {
  const total = timeline.duration
  const rawMarkers = []
  for (const tc of project.titleCards || []) {
    rawMarkers.push({ t: Number(tc.start || 0), name: tc.title || 'Title card', notes: tc.subtitle || '' })
  }
  for (const lp of project.loupes || []) {
    rawMarkers.push({
      t: timeline.sourceToOutput(Number(lp.start)),
      name: lp.label || 'Loupe detail',
      notes: `${Number(lp.scale || 2.2).toFixed(2)}× glass loupe`
    })
  }
  for (const z of project.zooms || []) {
    rawMarkers.push({
      t: timeline.sourceToOutput(Number(z.start)),
      name: z.label || 'Zoom focus',
      notes: `${Number(z.scale || 1.75).toFixed(2)}× auto-zoom`
    })
  }
  for (const h of project.holds || []) {
    rawMarkers.push({
      t: timeline.sourceToOutput(Number(h.t)),
      name: h.label || 'Freeze hold',
      notes: `${Number(h.duration || 1).toFixed(1)}s hold`
    })
  }

  rawMarkers.sort((a, b) => a.t - b.t)
  const deduped = []
  for (const m of rawMarkers) {
    const t = clamp(Number(m.t.toFixed(2)), 0, Math.max(0, total - 0.25))
    const prev = deduped[deduped.length - 1]
    if (!prev || t - prev.t >= 0.9) deduped.push({ ...m, t })
  }

  if (deduped.length === 0) {
    return [{ id: 'shot-1', start: 0, end: Number(total.toFixed(2)), name: project.title || 'Screen Demo' }]
  }
  if (deduped[0].t > 0.4) {
    deduped.unshift({ t: 0, name: project.title || 'Overview', notes: 'Opening view' })
  } else {
    deduped[0].t = 0
  }

  return deduped.map((m, i) => {
    const nextT = i + 1 < deduped.length ? deduped[i + 1].t : total
    return {
      id: `shot-${i + 1}`,
      start: Number(m.t.toFixed(2)),
      end: Number(Math.max(m.t + 0.1, nextT).toFixed(2)),
      name: m.name,
      ...(m.notes ? { notes: m.notes } : {})
    }
  })
}

function buildMediaClipsHtml({ segments, videoRel, holdPngRels, trackIndex, idPrefix, clipClass, windowStart = 0, windowEnd = Infinity }) {
  const tags = []
  let k = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const s = Math.max(seg.outStart, windowStart)
    const e = Math.min(seg.outEnd, windowEnd)
    if (e - s <= 0.005) continue
    const startAttr = s.toFixed(4)
    const durAttr = (e - s).toFixed(4)
    if (seg.type === 'hold') {
      const pngRel = holdPngRels.get(i)
      tags.push(
        `<img id="${idPrefix}-hold-${k}" class="clip ${clipClass}" src="${escapeHtml(pngRel)}" alt="" data-start="${startAttr}" data-duration="${durAttr}" data-track-index="${trackIndex}" data-layout-ignore />`
      )
    } else {
      const rate = seg.rate || 1
      const mediaStart = seg.srcStart + (s - seg.outStart) * rate
      const rateAttr = Math.abs(rate - 1) > 0.01 ? ` data-playback-rate="${rate.toFixed(4)}"` : ''
      tags.push(
        `<video id="${idPrefix}-vid-${k}" class="clip ${clipClass}" src="${escapeHtml(videoRel)}" muted playsinline preload="auto" data-start="${startAttr}" data-duration="${durAttr}" data-media-start="${mediaStart.toFixed(4)}"${rateAttr} data-track-index="${trackIndex}" data-layout-ignore></video>`
      )
    }
    k++
  }
  return tags.join('\n          ')
}

const SHARED_CSS = `* { box-sizing: border-box; }
.sd-bg { position: absolute; inset: 0; z-index: 0; background-size: cover; background-position: center; }
.sd-stage { position: absolute; inset: 0; z-index: 1; overflow: hidden; }
.sd-camera { position: absolute; left: 0; top: 0; width: 100%; height: 100%; transform-origin: 0 0; will-change: transform; }
.sd-frame-shell { position: absolute; overflow: hidden; display: flex; flex-direction: column; background: #0f172a; }
.sd-frame-shell.is-iphone { padding: 16px; background: #111318; box-shadow: 0 32px 90px rgba(0, 0, 0, 0.58), inset 0 0 0 2px rgba(255, 255, 255, 0.16); }
.sd-chrome { flex: 0 0 auto; display: flex; align-items: center; gap: 12px; padding: 0 18px; background: linear-gradient(180deg, rgba(30, 34, 46, 0.96), rgba(22, 25, 35, 0.96)); border-bottom: 1px solid rgba(255, 255, 255, 0.08); z-index: 4; }
.sd-chrome-macos { height: 38px; }
.sd-chrome-browser { height: 46px; }
.sd-dots { display: inline-flex; gap: 8px; }
.sd-dots i { width: 12px; height: 12px; border-radius: 50%; display: inline-block; }
.sd-dots .d-r { background: #ff5f57; }
.sd-dots .d-y { background: #febc2e; }
.sd-dots .d-g { background: #28c840; }
.sd-chrome-title { flex: 1; text-align: center; font-size: 14px; font-weight: 500; color: rgba(226, 232, 240, 0.8); padding-right: 52px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sd-url-pill { margin: 0 auto; padding: 6px 22px; min-width: 340px; max-width: 60%; border-radius: 999px; background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.1); color: rgba(226, 232, 240, 0.86); font-size: 13px; font-weight: 500; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sd-iphone-island { position: absolute; top: 26px; left: 50%; width: 112px; height: 30px; margin-left: -56px; border-radius: 999px; background: #050608; z-index: 12; pointer-events: none; }
.sd-iphone-home { position: absolute; bottom: 24px; left: 50%; width: 132px; height: 5px; margin-left: -66px; border-radius: 999px; background: rgba(255, 255, 255, 0.72); z-index: 12; pointer-events: none; }
.sd-viewport { position: relative; flex: 1 1 auto; width: 100%; overflow: hidden; background: #0b1020; }
.sd-media-crop { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
.sd-media { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: fill; display: block; }
.sd-blur-layer, .sd-annot-layer, .sd-cursor-layer { position: absolute; inset: 0; pointer-events: none; }
.sd-blur-layer { z-index: 5; }
.sd-spot { position: absolute; z-index: 6; border-radius: 14px; border: 3px solid rgba(165, 180, 252, 0.88); pointer-events: none; opacity: 0; will-change: opacity; }
.sd-annot-layer { z-index: 7; }
.sd-cursor-layer { z-index: 8; }
.sd-blur-box { position: absolute; backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); background: rgba(15, 23, 42, 0.25); border-radius: 10px; }
.sd-annot-svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.sd-callout-pill { position: absolute; padding: 12px 22px; border-radius: 14px; color: #ffffff; font-size: 28px; font-weight: 700; letter-spacing: -0.01em; white-space: nowrap; box-shadow: 0 14px 36px rgba(0, 0, 0, 0.42), 0 0 0 1px rgba(255, 255, 255, 0.22) inset; transform-origin: center center; will-change: transform, opacity; }
.sd-annot-box { position: absolute; border: 3px solid #818cf8; border-radius: 10px; box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.2); }
.sd-cursor { position: absolute; left: 0; top: 0; width: 36px; height: 36px; transform-origin: 4px 4px; filter: drop-shadow(0 4px 8px rgba(0, 0, 0, 0.45)); will-change: transform, opacity; }
.sd-cursor-touch { position: absolute; left: 0; top: 0; width: 44px; height: 44px; margin-left: -22px; margin-top: -22px; border-radius: 50%; background: rgba(255, 255, 255, 0.42); border: 3px solid rgba(255, 255, 255, 0.92); box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35); will-change: transform, opacity; }
.sd-ripple { position: absolute; left: 0; top: 0; width: 84px; height: 84px; margin-left: -42px; margin-top: -42px; border-radius: 50%; border: 3px solid rgba(129, 140, 248, 0.95); background: rgba(129, 140, 248, 0.16); opacity: 0; }
.sd-loupe-layer { position: absolute; inset: 0; z-index: 15; pointer-events: none; }
.sd-loupe { position: absolute; left: 0; top: 0; opacity: 0; transform-origin: center center; will-change: transform, opacity; }
.sd-loupe-lens { position: relative; width: 100%; height: 100%; border-radius: 50%; overflow: hidden; border: 4px solid rgba(255, 255, 255, 0.88); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.56), 0 0 0 1px rgba(15, 23, 42, 0.45); background: #0f172a; }
.sd-loupe-inner { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.sd-loupe-media { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: fill; }
.sd-loupe-glare { position: absolute; inset: 0; border-radius: 50%; background: radial-gradient(circle at 28% 22%, rgba(255, 255, 255, 0.28), rgba(255, 255, 255, 0) 52%); box-shadow: inset 0 -14px 28px rgba(0, 0, 0, 0.26); pointer-events: none; }
.sd-loupe-label { position: absolute; left: 50%; top: calc(100% + 14px); transform: translateX(-50%); padding: 7px 16px; border-radius: 999px; background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(255, 255, 255, 0.2); color: #f8fafc; font-size: 16px; font-weight: 700; white-space: nowrap; box-shadow: 0 10px 26px rgba(0, 0, 0, 0.45); }
.sd-webcam { position: absolute; z-index: 16; overflow: hidden; background: #090d16; box-shadow: 0 18px 46px rgba(0, 0, 0, 0.48), 0 0 0 3px rgba(255, 255, 255, 0.82); opacity: 0; }
.sd-cam-media { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.sd-hud-layer { position: absolute; inset: 0; z-index: 20; pointer-events: none; }
.sd-keystroke { position: absolute; left: 50%; bottom: 64px; padding: 14px 28px; border-radius: 16px; background: rgba(15, 23, 42, 0.9); border: 1.5px solid rgba(255, 255, 255, 0.22); box-shadow: 0 18px 44px rgba(0, 0, 0, 0.52); color: #f8fafc; font-family: "JetBrains Mono", Inter, monospace; font-size: 30px; font-weight: 700; letter-spacing: 0.04em; white-space: nowrap; opacity: 0; }
.sd-title-card { position: absolute; opacity: 0; padding: 24px 36px; border-radius: 22px; border: 1px solid rgba(255, 255, 255, 0.18); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5); max-width: 78%; }
.sd-title-card.pos-center { left: 50%; top: 50%; text-align: center; }
.sd-title-card.pos-lower-third { left: 64px; bottom: 72px; text-align: left; }
.sd-tc-title { font-size: 46px; font-weight: 800; letter-spacing: -0.025em; line-height: 1.12; color: #ffffff; }
.sd-tc-sub { margin-top: 10px; font-size: 28px; font-weight: 500; color: rgba(226, 232, 240, 0.9); }
.sd-watermark { position: absolute; z-index: 22; display: inline-flex; align-items: center; gap: 10px; padding: 8px 16px; border-radius: 999px; background: rgba(15, 23, 42, 0.56); border: 1px solid rgba(255, 255, 255, 0.16); backdrop-filter: blur(8px); }
.sd-corner-top-right { top: 28px; right: 32px; }
.sd-corner-top-left { top: 28px; left: 32px; }
.sd-corner-bottom-right { bottom: 28px; right: 32px; }
.sd-corner-bottom-left { bottom: 28px; left: 32px; }
.sd-wm-img { height: 26px; width: auto; display: block; }
.sd-wm-text { font-size: 16px; font-weight: 700; letter-spacing: 0.01em; color: #f8fafc; }
.sd-captions { position: absolute; left: 50%; bottom: 54px; max-width: 82%; padding: 12px 24px; border-radius: 14px; background: rgba(10, 14, 24, 0.84); border: 1px solid rgba(255, 255, 255, 0.14); color: #f8fafc; font-weight: 700; text-align: center; line-height: 1.32; opacity: 0; }
.sd-captions .active-word { background: #6366f1; color: #ffffff; padding: 2px 8px; border-radius: 8px; }
.sd-safezone { position: absolute; inset: 0; z-index: 30; pointer-events: none; display: none; }
.sd-safezone.visible { display: block; }
.sd-safezone-box { position: absolute; left: 120px; right: 120px; top: 220px; bottom: 340px; border: 2px dashed rgba(56, 189, 248, 0.85); border-radius: 14px; }
`

const SHARED_RUNTIME_JS = `window.__initScreenDemo = function (CFG) {
  const P = CFG.compId;
  const $ = (s) => document.getElementById(P + '-' + s);

  const PRESETS = {
    mesh: {
      label: 'Mesh Indigo',
      bg: 'radial-gradient(circle at 18% 20%, rgba(129, 140, 248, 0.55), transparent 48%), radial-gradient(circle at 82% 24%, rgba(236, 72, 153, 0.42), transparent 46%), radial-gradient(circle at 52% 84%, rgba(56, 189, 248, 0.42), transparent 52%), linear-gradient(135deg, #0b1026 0%, #17153b 52%, #0f172a 100%)'
    },
    sunset: {
      label: 'Sunset Warm',
      bg: 'radial-gradient(circle at 20% 25%, rgba(251, 146, 60, 0.55), transparent 50%), radial-gradient(circle at 80% 75%, rgba(244, 63, 94, 0.48), transparent 52%), linear-gradient(135deg, #2a1026 0%, #5b1f3b 50%, #1c1028 100%)'
    },
    ocean: {
      label: 'Ocean Slate',
      bg: 'radial-gradient(circle at 22% 18%, rgba(14, 165, 233, 0.5), transparent 48%), radial-gradient(circle at 82% 82%, rgba(99, 102, 241, 0.45), transparent 50%), linear-gradient(135deg, #071321 0%, #0d253f 50%, #0b1326 100%)'
    },
    emerald: {
      label: 'Emerald Mint',
      bg: 'radial-gradient(circle at 24% 24%, rgba(16, 185, 129, 0.48), transparent 48%), radial-gradient(circle at 80% 78%, rgba(56, 189, 248, 0.4), transparent 50%), linear-gradient(135deg, #061b18 0%, #0d2f2b 52%, #091722 100%)'
    },
    obsidian: {
      label: 'Obsidian Dark',
      bg: 'radial-gradient(circle at 50% 10%, rgba(148, 163, 184, 0.16), transparent 55%), linear-gradient(160deg, #090b10 0%, #11141d 60%, #07090e 100%)'
    },
    minimal: {
      label: 'Minimal Light',
      bg: 'radial-gradient(circle at 20% 20%, rgba(199, 210, 254, 0.55), transparent 50%), radial-gradient(circle at 80% 80%, rgba(224, 231, 255, 0.6), transparent 50%), linear-gradient(135deg, #eef2ff 0%, #f8fafc 55%, #e2e8f0 100%)'
    }
  };

  const CAM_FILTERS = {
    none: '',
    warm: 'contrast(1.04) saturate(1.12) sepia(0.08)',
    studio: 'contrast(1.08) brightness(1.04) saturate(1.06)',
    vivid: 'contrast(1.12) saturate(1.25)',
    cool: 'contrast(1.05) saturate(0.95) hue-rotate(-6deg)'
  };

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const easeInOut = (u) => {
    const t = clamp(u, 0, 1);
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  };

  function outputToSource(outT) {
    const segs = CFG.segments;
    if (!segs.length) return 0;
    const t = clamp(outT, 0, CFG.duration);
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (t <= s.outEnd || i === segs.length - 1) {
        if (s.type === 'hold') return s.srcStart;
        return clamp(s.srcStart + (t - s.outStart) * (s.rate || 1), s.srcStart, s.srcEnd);
      }
    }
    return segs[segs.length - 1].srcEnd;
  }

  const moveEvents = CFG.events.filter((e) => typeof e.x === 'number' && typeof e.y === 'number');
  const clicks = CFG.events.filter((e) => e.type === 'down' || e.type === 'click');
  const maxSrcT = CFG.segments.length ? CFG.segments[CFG.segments.length - 1].srcEnd : CFG.duration;
  const sampleHz = 60;
  const trackLen = Math.max(2, Math.ceil(maxSrcT * sampleHz) + 2);
  const trackX = new Float32Array(trackLen);
  const trackY = new Float32Array(trackLen);
  const trackVx = new Float32Array(trackLen);
  const trackVy = new Float32Array(trackLen);
  const trackIdle = new Float32Array(trackLen);

  if (moveEvents.length > 0) {
    let idx = 0;
    let sx = moveEvents[0].x;
    let sy = moveEvents[0].y;
    let lastMoveT = moveEvents[0].t;
    const tau = Math.max(0.01, CFG.cursor.smooth || 0.14);
    const dt = 1 / sampleHz;
    const alpha = 1 - Math.exp(-dt / tau);
    for (let i = 0; i < trackLen; i++) {
      const t = i * dt;
      while (idx + 1 < moveEvents.length && moveEvents[idx + 1].t <= t) idx++;
      let tx = moveEvents[idx].x;
      let ty = moveEvents[idx].y;
      if (idx + 1 < moveEvents.length) {
        const a = moveEvents[idx];
        const b = moveEvents[idx + 1];
        const span = b.t - a.t;
        if (span > 0.0001 && span < 0.35) {
          const u = clamp((t - a.t) / span, 0, 1);
          tx = lerp(a.x, b.x, u);
          ty = lerp(a.y, b.y, u);
        }
      }
      const prevX = sx;
      const prevY = sy;
      sx += (tx - sx) * alpha;
      sy += (ty - sy) * alpha;
      const vx = (sx - prevX) / dt;
      const vy = (sy - prevY) / dt;
      if (Math.hypot(vx, vy) > 0.006) lastMoveT = t;
      trackX[i] = sx;
      trackY[i] = sy;
      trackVx[i] = vx;
      trackVy[i] = vy;
      trackIdle[i] = Math.max(0, t - lastMoveT);
    }
  }

  function sampleCursor(srcT) {
    if (moveEvents.length === 0) return null;
    const f = clamp(srcT * sampleHz, 0, trackLen - 1.001);
    const i = Math.floor(f);
    const u = f - i;
    return {
      x: lerp(trackX[i], trackX[i + 1], u),
      y: lerp(trackY[i], trackY[i + 1], u),
      vx: lerp(trackVx[i], trackVx[i + 1], u),
      vy: lerp(trackVy[i], trackVy[i + 1], u),
      idle: lerp(trackIdle[i], trackIdle[i + 1], u)
    };
  }

  const crop = CFG.crop;
  const visW = Math.max(0.1, 1 - crop.left - crop.right);
  const visH = Math.max(0.1, 1 - crop.top - crop.bottom);
  const mapX = (nx) => (nx - crop.left) / visW;
  const mapY = (ny) => (ny - crop.top) / visH;

  const rootEl = document.querySelector('[data-composition-id="' + P + '"]') || document.getElementById('root');
  const bgEl = $('bg');
  const cameraEl = $('camera');
  const shellEl = $('shell');
  const cropEl = $('crop');
  const blursEl = $('blurs');
  const spotEl = $('spot');
  const annotsEl = $('annots');
  const cursorEl = $('cursor');
  const rippleEls = [$('ripple-0'), $('ripple-1')];
  const keystrokeEl = $('keystroke');
  const titleCardEl = $('titlecard');
  const tcTitleEl = $('tc-title');
  const tcSubEl = $('tc-sub');
  const captionsEl = $('captions');
  const webcamEl = $('webcam');
  const watermarkEl = $('watermark');
  const safezoneEl = $('safezone');

  if (cropEl) {
    cropEl.style.width = (100 / visW) + '%';
    cropEl.style.height = (100 / visH) + '%';
    cropEl.style.left = (-crop.left / visW * 100) + '%';
    cropEl.style.top = (-crop.top / visH * 100) + '%';
  }
  if (shellEl) {
    const rad = CFG.frame.device === 'iphone' ? 46 : CFG.frame.radius;
    shellEl.style.borderRadius = rad + 'px';
    if (CFG.frame.device !== 'iphone') {
      const sh = CFG.frame.shadow;
      const borderCss = CFG.frame.border ? ', 0 0 0 1px rgba(255,255,255,0.16)' : '';
      const insetCss = CFG.frame.inset > 0 ? ', 0 0 0 ' + CFG.frame.inset + 'px ' + CFG.frame.insetColor : '';
      shellEl.style.boxShadow = '0 32px 84px rgba(0,0,0,' + sh + ')' + borderCss + insetCss;
    }
  }
  if (watermarkEl && CFG.watermark) {
    watermarkEl.style.opacity = String(CFG.watermark.opacity);
  }

  const blurNodes = CFG.blurRegions.map((b) => {
    const div = document.createElement('div');
    div.className = 'sd-blur-box';
    div.style.left = (mapX(b.x) * 100) + '%';
    div.style.top = (mapY(b.y) * 100) + '%';
    div.style.width = ((b.w / visW) * 100) + '%';
    div.style.height = ((b.h / visH) * 100) + '%';
    div.style.backdropFilter = 'blur(' + (b.radius || 18) + 'px)';
    div.style.webkitBackdropFilter = 'blur(' + (b.radius || 18) + 'px)';
    div.style.display = 'none';
    blursEl.appendChild(div);
    return { cfg: b, el: div };
  });

  const annotSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  annotSvg.setAttribute('class', 'sd-annot-svg');
  annotSvg.setAttribute('viewBox', '0 0 1000 1000');
  annotSvg.setAttribute('preserveAspectRatio', 'none');
  annotsEl.appendChild(annotSvg);

  const annotNodes = CFG.annotations.map((a) => {
    const node = { cfg: a, el: null, line: null, dot: null, lastAlpha: '' };
    if (a.type === 'box') {
      const box = document.createElement('div');
      box.className = 'sd-annot-box';
      box.style.left = (mapX(a.x) * 100) + '%';
      box.style.top = (mapY(a.y) * 100) + '%';
      box.style.width = ((a.w / visW) * 100) + '%';
      box.style.height = ((a.h / visH) * 100) + '%';
      box.style.borderColor = a.color || '#818cf8';
      box.style.opacity = '0';
      annotsEl.appendChild(box);
      node.el = box;
    } else {
      if (a.toX !== null && a.toY !== null) {
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.setAttribute('x1', String(mapX(a.x) * 1000));
        line.setAttribute('y1', String(mapY(a.y) * 1000));
        line.setAttribute('x2', String(mapX(a.toX) * 1000));
        line.setAttribute('y2', String(mapY(a.toY) * 1000));
        line.setAttribute('stroke', a.color || '#818cf8');
        line.setAttribute('stroke-width', '4');
        line.setAttribute('stroke-linecap', 'round');
        line.setAttribute('opacity', '0');
        annotSvg.appendChild(line);
        node.line = line;

        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        dot.setAttribute('cx', String(mapX(a.toX) * 1000));
        dot.setAttribute('cy', String(mapY(a.toY) * 1000));
        dot.setAttribute('r', '7');
        dot.setAttribute('fill', '#ffffff');
        dot.setAttribute('stroke', a.color || '#818cf8');
        dot.setAttribute('stroke-width', '3');
        dot.setAttribute('opacity', '0');
        annotSvg.appendChild(dot);
        node.dot = dot;
      }
      if (a.text) {
        const pill = document.createElement('div');
        pill.className = 'sd-callout-pill';
        pill.textContent = a.text;
        pill.style.background = a.color || '#818cf8';
        pill.style.left = (mapX(a.x) * 100) + '%';
        pill.style.top = (mapY(a.y) * 100) + '%';
        pill.style.opacity = '0';
        annotsEl.appendChild(pill);
        node.el = pill;
      }
    }
    return node;
  });

  const loupeNodes = CFG.loupes.map((lp) => {
    const el = $('loupe-' + lp.idx);
    return { cfg: lp, el, inner: el ? el.querySelector('.sd-loupe-inner') : null, hidden: true, lastDiam: 0, lastInnerW: 0 };
  });

  let activePreset = CFG.background.preset || 'mesh';
  let showSafeZone = false;
  let lastTime = 0;
  let lastBoxKey = '';
  let cachedBox = null;
  let lastSpotIdx = -1;
  let lastSpotAlpha = '';
  let lastKeyLabel = '';
  let lastKeyAlpha = '';
  let lastTcKey = '';
  let lastTcAlpha = '';
  let lastCameraFilter = '';

  function applyBackground() {
    if (!bgEl) return;
    if (CFG.background.image && activePreset === CFG.background.preset) {
      bgEl.style.backgroundImage = 'url("' + CFG.background.image + '")';
    } else {
      const def = PRESETS[activePreset] || PRESETS.mesh;
      bgEl.style.backgroundImage = def.bg;
    }
  }

  function getStageDims() {
    if (!CFG.isSub) {
      const ar = document.documentElement.dataset.motionAspectRatio;
      if (ar === '9:16') return { W: 1080, H: 1920, isPortrait: true };
      if (ar === '16:9') return { W: 1920, H: 1080, isPortrait: false };
    }
    const w = rootEl ? rootEl.clientWidth || CFG.baseWidth : CFG.baseWidth;
    const h = rootEl ? rootEl.clientHeight || CFG.baseHeight : CFG.baseHeight;
    return { W: w, H: h, isPortrait: h > w };
  }

  function activeLayout(srcT) {
    if (!CFG.webcam) return 'screen';
    for (const seg of CFG.layoutSegments) {
      if (srcT >= seg.start && srcT <= seg.end) return seg.layout || CFG.webcam.layout;
    }
    return CFG.webcam.layout || 'pip';
  }

  function computeFrameBox(W, H, layout) {
    const pad = CFG.background.padding;
    const padX = W * pad;
    const padY = H * pad;
    let areaX = padX;
    let areaY = padY;
    let areaW = W - padX * 2;
    let areaH = H - padY * 2;

    if (CFG.webcam && layout === 'split') {
      const ratio = clamp(CFG.webcam.splitRatio || 0.34, 0.2, 0.5);
      const gap = Math.round(Math.min(W, H) * 0.024);
      if (H > W) {
        const camH = (areaH - gap) * ratio;
        if (CFG.webcam.cameraSide === 'left' || CFG.webcam.cameraSide === 'top') areaY += camH + gap;
        areaH -= camH + gap;
      } else {
        const camW = (areaW - gap) * ratio;
        if (CFG.webcam.cameraSide === 'left') areaX += camW + gap;
        areaW -= camW + gap;
      }
    }

    const chromeH = CFG.frame.device === 'browser' ? 46 : CFG.frame.device === 'macos' ? 38 : 0;
    const srcAspect = (CFG.sourceWidth * visW) / (CFG.sourceHeight * visH);
    let vpW, vpH;

    if (H > W && srcAspect > 1.15 && CFG.frame.device !== 'iphone') {
      vpW = areaW;
      vpH = Math.min(areaH - chromeH, vpW / srcAspect);
    } else {
      const availH = Math.max(120, areaH - chromeH);
      if (areaW / availH > srcAspect) {
        vpH = availH;
        vpW = vpH * srcAspect;
      } else {
        vpW = areaW;
        vpH = vpW / srcAspect;
      }
    }

    const shellW = vpW + (CFG.frame.device === 'iphone' ? 32 : 0);
    const shellH = vpH + chromeH + (CFG.frame.device === 'iphone' ? 32 : 0);
    const shellX = areaX + (areaW - shellW) / 2;
    const shellY = areaY + (areaH - shellH) / 2;
    const vpX = shellX + (CFG.frame.device === 'iphone' ? 16 : 0);
    const vpY = shellY + chromeH + (CFG.frame.device === 'iphone' ? 16 : 0);
    return { shellX, shellY, shellW, shellH, vpX, vpY, vpW, vpH };
  }

  function computeCamera(srcT, cur) {
    let scale = 1;
    let weightSum = 0;
    let sumFx = 0;
    let sumFy = 0;
    let zoomVel = 0;

    for (const z of CFG.zooms) {
      const intro = Math.max(0.05, z.intro || 0.45);
      const outro = Math.max(0.05, z.outro || 0.52);
      const a = z.start - intro;
      const b = z.end + outro;
      if (srcT < a || srcT > b) continue;
      let w = 1;
      if (srcT < z.start) {
        const u = (srcT - a) / intro;
        w = easeInOut(u);
        zoomVel = Math.max(zoomVel, Math.sin(u * Math.PI) * (z.scale - 1));
      } else if (srcT > z.end) {
        const u = (b - srcT) / outro;
        w = easeInOut(u);
        zoomVel = Math.max(zoomVel, Math.sin(u * Math.PI) * (z.scale - 1));
      }
      const zScale = 1 + (z.scale - 1) * w;
      const dz = zScale - 1;
      if (dz > 0.0001) {
        let tx = z.x;
        let ty = z.y;
        if (z.followCursor && cur) {
          tx = lerp(z.x, cur.x, 0.55);
          ty = lerp(z.y, cur.y, 0.55);
        }
        weightSum += dz;
        sumFx += mapX(tx) * dz;
        sumFy += mapY(ty) * dz;
        if (zScale > scale) scale = zScale;
      }
    }
    const fx = weightSum > 0 ? sumFx / weightSum : 0.5;
    const fy = weightSum > 0 ? sumFy / weightSum : 0.5;
    return { scale, fx: clamp(fx, 0, 1), fy: clamp(fy, 0, 1), zoomVel };
  }

  function renderAt(outT) {
    lastTime = outT;
    const srcT = outputToSource(outT);
    const { W, H, isPortrait } = getStageDims();
    const layout = activeLayout(srcT);
    const boxKey = W + ',' + H + ',' + layout;
    if (boxKey !== lastBoxKey || !cachedBox) {
      lastBoxKey = boxKey;
      cachedBox = computeFrameBox(W, H, layout);
      if (shellEl) {
        shellEl.style.left = cachedBox.shellX + 'px';
        shellEl.style.top = cachedBox.shellY + 'px';
        shellEl.style.width = cachedBox.shellW + 'px';
        shellEl.style.height = cachedBox.shellH + 'px';
        shellEl.style.opacity = layout === 'camera' ? '0' : '1';
      }
    }
    const box = cachedBox;
    const cur = sampleCursor(srcT);

    const cam = computeCamera(srcT, cur);
    const focusStageX = box.vpX + cam.fx * box.vpW;
    const focusStageY = box.vpY + cam.fy * box.vpH;
    let tx = W / 2 - focusStageX * cam.scale;
    let ty = H / 2 - focusStageY * cam.scale;
    if (cam.scale <= 1.001) {
      tx = 0;
      ty = 0;
    } else {
      tx = clamp(tx, W - W * cam.scale, 0);
      ty = clamp(ty, H - H * cam.scale, 0);
    }
    if (cameraEl) {
      cameraEl.style.transform = 'translate3d(' + tx.toFixed(2) + 'px,' + ty.toFixed(2) + 'px,0) scale(' + cam.scale.toFixed(4) + ')';
      const allowBlur = CFG.motionBlur.enabled && Boolean(window.__hf && window.__hf.isRendering);
      let nextFilter = '';
      if (allowBlur && cam.zoomVel > 0.12) {
        const blurPx = Math.min(2.2, cam.zoomVel * CFG.motionBlur.zoom * 1.4);
        if (blurPx > 0.15) nextFilter = 'blur(' + blurPx.toFixed(2) + 'px)';
      }
      if (nextFilter !== lastCameraFilter) {
        lastCameraFilter = nextFilter;
        cameraEl.style.filter = nextFilter;
      }
    }

    if (cursorEl) {
      if (!CFG.cursor.enabled || !cur) {
        cursorEl.style.opacity = '0';
      } else {
        const cx = mapX(cur.x) * box.vpW;
        const cy = mapY(cur.y) * box.vpH;
        let pressScale = 1;
        for (const ck of clicks) {
          const dt = srcT - ck.t;
          if (dt >= 0 && dt < 0.16) {
            pressScale = 1 - 0.18 * Math.sin((dt / 0.16) * Math.PI);
            break;
          }
        }
        let op = 1;
        if (CFG.cursor.hideIdleSeconds > 0 && cur.idle > CFG.cursor.hideIdleSeconds) {
          op = clamp(1 - (cur.idle - CFG.cursor.hideIdleSeconds) / 0.45, 0, 1);
        }
        const rot = CFG.cursor.rotateOnMove && CFG.cursor.style !== 'touch' ? clamp(cur.vx * 14, -14, 14) : 0;
        const sc = (CFG.cursor.scale || 1.35) * pressScale;
        cursorEl.style.opacity = op.toFixed(3);
        cursorEl.style.transform = 'translate3d(' + cx.toFixed(2) + 'px,' + cy.toFixed(2) + 'px,0) rotate(' + rot.toFixed(2) + 'deg) scale(' + sc.toFixed(3) + ')';
      }
    }

    if (CFG.cursor.clickRipple) {
      let rIdx = 0;
      for (let i = clicks.length - 1; i >= 0 && rIdx < rippleEls.length; i--) {
        const ck = clicks[i];
        const dt = srcT - ck.t;
        if (dt >= 0 && dt < 0.48) {
          const u = dt / 0.48;
          const rEl = rippleEls[rIdx++];
          const rx = mapX(ck.x ?? (cur ? cur.x : 0.5)) * box.vpW;
          const ry = mapY(ck.y ?? (cur ? cur.y : 0.5)) * box.vpH;
          rEl.style.opacity = ((1 - u) * 0.9).toFixed(3);
          rEl.style.transform = 'translate3d(' + rx.toFixed(2) + 'px,' + ry.toFixed(2) + 'px,0) scale(' + (0.28 + u * 1.15).toFixed(3) + ')';
        }
      }
      while (rIdx < rippleEls.length) rippleEls[rIdx++].style.opacity = '0';
    }

    for (const b of blurNodes) {
      b.el.style.display = srcT >= b.cfg.start && srcT <= b.cfg.end ? 'block' : 'none';
    }

    if (spotEl) {
      let activeSpotIdx = -1;
      let spotAlpha = 0;
      for (let i = 0; i < CFG.spotlights.length; i++) {
        const sp = CFG.spotlights[i];
        if (srcT >= sp.start - 0.25 && srcT <= sp.end + 0.25) {
          let w = 1;
          if (srcT < sp.start) w = easeInOut((srcT - (sp.start - 0.25)) / 0.25);
          else if (srcT > sp.end) w = easeInOut(((sp.end + 0.25) - srcT) / 0.25);
          activeSpotIdx = i;
          spotAlpha = w;
          break;
        }
      }
      if (activeSpotIdx >= 0 && spotAlpha > 0.005) {
        if (activeSpotIdx !== lastSpotIdx) {
          lastSpotIdx = activeSpotIdx;
          const sp = CFG.spotlights[activeSpotIdx];
          spotEl.style.left = (mapX(sp.x) * 100) + '%';
          spotEl.style.top = (mapY(sp.y) * 100) + '%';
          spotEl.style.width = ((sp.w / visW) * 100) + '%';
          spotEl.style.height = ((sp.h / visH) * 100) + '%';
          spotEl.style.boxShadow = '0 0 0 4000px rgba(4, 7, 15, ' + sp.dim + ')';
        }
        const aStr = spotAlpha.toFixed(3);
        if (aStr !== lastSpotAlpha) {
          lastSpotAlpha = aStr;
          spotEl.style.opacity = aStr;
        }
      } else if (lastSpotAlpha !== '0') {
        lastSpotAlpha = '0';
        spotEl.style.opacity = '0';
      }
    }

    for (const n of annotNodes) {
      const a = n.cfg;
      let alpha = 0;
      if (srcT >= a.start - 0.2 && srcT <= a.end + 0.2) {
        if (srcT < a.start) alpha = easeInOut((srcT - (a.start - 0.2)) / 0.2);
        else if (srcT > a.end) alpha = easeInOut(((a.end + 0.2) - srcT) / 0.2);
        else alpha = 1;
      }
      const aStr = alpha > 0.005 ? alpha.toFixed(3) : '0';
      if (aStr === n.lastAlpha) continue;
      n.lastAlpha = aStr;
      if (n.el) {
        n.el.style.opacity = aStr;
        if (a.type !== 'box') {
          n.el.style.transform = 'translate3d(-50%, -50%, 0) scale(' + (0.88 + 0.12 * alpha).toFixed(3) + ')';
        }
      }
      if (n.line) n.line.setAttribute('opacity', aStr);
      if (n.dot) n.dot.setAttribute('opacity', aStr);
    }

    const shortSide = Math.min(W, H);
    for (const ln of loupeNodes) {
      if (!ln.el) continue;
      const lp = ln.cfg;
      const fade = 0.22;
      if (outT < lp.outStart - fade || outT > lp.outEnd + fade) {
        if (!ln.hidden) {
          ln.hidden = true;
          ln.el.style.opacity = '0';
        }
        continue;
      }
      ln.hidden = false;
      let w = 1;
      if (outT < lp.outStart) w = easeInOut((outT - (lp.outStart - fade)) / fade);
      else if (outT > lp.outEnd) w = easeInOut(((lp.outEnd + fade) - outT) / fade);

      const lxNorm = lp.followCursor && cur ? cur.x : lp.x;
      const lyNorm = lp.followCursor && cur ? cur.y : lp.y;
      const sx = box.vpX + mapX(lxNorm) * box.vpW;
      const sy = box.vpY + mapY(lyNorm) * box.vpH;
      const stageX = tx + sx * cam.scale;
      const stageY = ty + sy * cam.scale;
      const diam = Math.round(shortSide * lp.radius * 2);
      const r = diam / 2;

      if (diam !== ln.lastDiam) {
        ln.lastDiam = diam;
        ln.el.style.width = diam + 'px';
        ln.el.style.height = diam + 'px';
      }
      ln.el.style.opacity = w.toFixed(3);
      ln.el.style.transform = 'translate3d(' + (stageX - r).toFixed(2) + 'px,' + (stageY - r).toFixed(2) + 'px,0) scale(' + (0.84 + 0.16 * w).toFixed(3) + ')';

      if (ln.inner) {
        const innerW = (box.vpW / visW) * lp.scale;
        const innerH = (box.vpH / visH) * lp.scale;
        if (Math.abs(innerW - ln.lastInnerW) > 0.2) {
          ln.lastInnerW = innerW;
          ln.inner.style.width = innerW.toFixed(1) + 'px';
          ln.inner.style.height = innerH.toFixed(1) + 'px';
        }
        ln.inner.style.transform = 'translate3d(' + (r - lxNorm * innerW).toFixed(2) + 'px,' + (r - lyNorm * innerH).toFixed(2) + 'px,0)';
      }
    }

    if (keystrokeEl) {
      let activeKey = null;
      let kAlpha = 0;
      for (const k of CFG.keystrokes) {
        const dt = srcT - k.t;
        if (dt >= 0 && dt <= k.duration) {
          activeKey = k;
          kAlpha = easeInOut(Math.min(clamp(dt / 0.14, 0, 1), clamp((k.duration - dt) / 0.22, 0, 1)));
          break;
        }
      }
      if (activeKey && kAlpha > 0.01) {
        const kStr = kAlpha.toFixed(3);
        const kTag = activeKey.label + '|' + (isPortrait ? 1 : 0);
        if (kTag !== lastKeyLabel) {
          lastKeyLabel = kTag;
          keystrokeEl.textContent = activeKey.label;
          keystrokeEl.style.bottom = (isPortrait ? 380 : 64) + 'px';
        }
        if (kStr !== lastKeyAlpha) {
          lastKeyAlpha = kStr;
          keystrokeEl.style.opacity = kStr;
          keystrokeEl.style.transform = 'translate3d(-50%, ' + ((1 - kAlpha) * 14).toFixed(1) + 'px, 0)';
        }
      } else if (lastKeyAlpha !== '0') {
        lastKeyAlpha = '0';
        keystrokeEl.style.opacity = '0';
      }
    }

    if (titleCardEl) {
      let activeTc = null;
      let tcAlpha = 0;
      for (const tc of CFG.titleCards) {
        if (outT >= tc.start && outT <= tc.end) {
          const dur = Math.max(0.2, tc.end - tc.start);
          activeTc = tc;
          tcAlpha = easeInOut(Math.min(clamp((outT - tc.start) / Math.min(0.32, dur * 0.35), 0, 1), clamp((tc.end - outT) / Math.min(0.35, dur * 0.35), 0, 1)));
          break;
        }
      }
      if (activeTc && tcAlpha > 0.01) {
        const tcKey = activeTc.title + '|' + (activeTc.subtitle || '') + '|' + activeTc.position + '|' + activeTc.backdrop + '|' + (isPortrait ? 1 : 0);
        if (tcKey !== lastTcKey) {
          lastTcKey = tcKey;
          tcTitleEl.textContent = activeTc.title;
          tcSubEl.textContent = activeTc.subtitle || '';
          tcSubEl.style.display = activeTc.subtitle ? 'block' : 'none';
          titleCardEl.className = 'sd-title-card ' + (activeTc.position === 'lower-third' ? 'pos-lower-third' : 'pos-center');
          titleCardEl.style.background = 'rgba(11, 16, 32, ' + activeTc.backdrop + ')';
          if (activeTc.position === 'lower-third') {
            titleCardEl.style.bottom = (isPortrait ? 380 : 72) + 'px';
            titleCardEl.style.left = (isPortrait ? 132 : 64) + 'px';
          }
        }
        const aStr = tcAlpha.toFixed(3);
        if (aStr !== lastTcAlpha) {
          lastTcAlpha = aStr;
          titleCardEl.style.opacity = aStr;
          if (activeTc.position === 'lower-third') {
            titleCardEl.style.transform = 'translate3d(0,' + ((1 - tcAlpha) * 18).toFixed(1) + 'px,0)';
          } else {
            titleCardEl.style.transform = 'translate3d(-50%,-50%,0) scale(' + (0.94 + 0.06 * tcAlpha).toFixed(3) + ')';
          }
        }
      } else if (lastTcAlpha !== '0') {
        lastTcAlpha = '0';
        titleCardEl.style.opacity = '0';
      }
    }

    if (captionsEl && CFG.captions && CFG.captions.cues.length) {
      const cue = CFG.captions.cues.find((c) => outT >= c.start && outT <= c.end);
      if (cue) {
        captionsEl.style.opacity = '1';
        captionsEl.style.fontSize = (CFG.captions.fontSize || 32) + 'px';
        captionsEl.style.bottom = (isPortrait ? 370 : 54) + 'px';
        captionsEl.style.transform = 'translateX(-50%)';
        if (CFG.captions.highlightActiveWord) {
          const words = cue.text.split(/\\s+/);
          const prog = clamp((outT - cue.start) / Math.max(0.05, cue.end - cue.start), 0, 0.999);
          const activeIdx = Math.floor(prog * words.length);
          captionsEl.innerHTML = words.map((w, i) => (i === activeIdx ? '<span class="active-word">' + w + '</span>' : w)).join(' ');
        } else {
          captionsEl.textContent = cue.text;
        }
      } else {
        captionsEl.style.opacity = '0';
      }
    }

    if (webcamEl && CFG.webcam) {
      const hidden = (CFG.webcam.hideRanges || []).some((r) => srcT >= r.start && srcT <= r.end);
      if (hidden || layout === 'screen') {
        webcamEl.style.opacity = '0';
      } else {
        webcamEl.style.opacity = '1';
        webcamEl.style.filter = CAM_FILTERS[CFG.webcam.colorPreset] || '';
        const mirrorCss = CFG.webcam.mirror ? 'scaleX(-1)' : '';
        if (layout === 'camera') {
          const pad = Math.round(Math.min(W, H) * CFG.background.padding);
          webcamEl.style.left = pad + 'px';
          webcamEl.style.top = pad + 'px';
          webcamEl.style.width = (W - pad * 2) + 'px';
          webcamEl.style.height = (H - pad * 2) + 'px';
          webcamEl.style.borderRadius = '24px';
          webcamEl.style.transform = mirrorCss;
        } else if (layout === 'split') {
          const padX = W * CFG.background.padding;
          const padY = H * CFG.background.padding;
          const areaW = W - padX * 2;
          const areaH = H - padY * 2;
          const ratio = clamp(CFG.webcam.splitRatio || 0.34, 0.2, 0.5);
          const gap = Math.round(Math.min(W, H) * 0.024);
          if (isPortrait) {
            const ch = (areaH - gap) * ratio;
            const cy = CFG.webcam.cameraSide === 'left' || CFG.webcam.cameraSide === 'top' ? padY : padY + areaH - ch;
            webcamEl.style.left = padX + 'px';
            webcamEl.style.top = cy + 'px';
            webcamEl.style.width = areaW + 'px';
            webcamEl.style.height = ch + 'px';
          } else {
            const cw = (areaW - gap) * ratio;
            const cx = CFG.webcam.cameraSide === 'left' ? padX : padX + areaW - cw;
            webcamEl.style.left = cx + 'px';
            webcamEl.style.top = padY + 'px';
            webcamEl.style.width = cw + 'px';
            webcamEl.style.height = areaH + 'px';
          }
          webcamEl.style.borderRadius = '22px';
          webcamEl.style.transform = mirrorCss;
        } else {
          const baseD = Math.round(Math.min(W, H) * (CFG.webcam.size || 0.19));
          const d = Math.round(baseD * (cam.scale > 1.1 ? (CFG.webcam.shrinkOnZoom || 0.78) : 1));
          const margin = Math.round(Math.min(W, H) * 0.04);
          let corner = CFG.webcam.corner || 'bottom-right';
          if (CFG.webcam.avoidCursor && cur) {
            const onRight = cur.x > 0.65;
            const onBottom = cur.y > 0.65;
            if (corner === 'bottom-right' && onRight && onBottom) corner = 'bottom-left';
            else if (corner === 'bottom-left' && !onRight && onBottom) corner = 'bottom-right';
          }
          webcamEl.style.left = (corner.includes('left') ? margin : W - margin - d) + 'px';
          webcamEl.style.top = (corner.includes('top') ? margin : H - margin - d - (isPortrait ? 260 : 0)) + 'px';
          webcamEl.style.width = d + 'px';
          webcamEl.style.height = d + 'px';
          webcamEl.style.borderRadius = CFG.webcam.shape === 'circle' ? '50%' : '20px';
          webcamEl.style.transform = mirrorCss;
        }
      }
    }

    if (safezoneEl) {
      safezoneEl.classList.toggle('visible', showSafeZone && isPortrait);
    }
  }

  const sdk = !CFG.isSub && window.wildcranePreview ? window.wildcranePreview : null;
  if (sdk) {
    const isZh = sdk.context && sdk.context.locale === 'zh';
    function syncControls() {
      const opts = Object.entries(PRESETS).map(([value, def]) => ({ value, label: def.label }));
      sdk.setControls([
        { type: 'dropdown', id: 'sd-preset', label: isZh ? '背景' : 'Background', options: opts, value: activePreset },
        { type: 'button', id: 'sd-safezone', label: isZh ? '竖屏安全区' : 'Safe zone', icon: 'grid', pressed: showSafeZone }
      ]);
    }
    sdk.onControl((id, value) => {
      if (id === 'sd-preset' && PRESETS[value]) {
        activePreset = value;
        applyBackground();
        syncControls();
      } else if (id === 'sd-safezone') {
        showSafeZone = !showSafeZone;
        renderAt(lastTime);
        syncControls();
      }
    });
    sdk.onContext(() => {
      renderAt(lastTime);
    });
    syncControls();
  }

  applyBackground();
  window.addEventListener('hf-seek', (e) => {
    const t = e && e.detail && typeof e.detail.time === 'number' ? e.detail.time : 0;
    renderAt(t);
  });
  renderAt(0);
};
`

function copyAssetIfPresent(srcAbs, dstAbs) {
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true })
  if (path.resolve(srcAbs) !== path.resolve(dstAbs)) {
    fs.copyFileSync(srcAbs, dstAbs)
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.project || !args.out) {
    process.stderr.write(
      'Usage: node scripts/compile-hf.mjs --project <demo/project.yaml> --out <video-dir> [--subcomposition <id>] [--aspect 16:9|9:16] [--fps 30|60] [--preset mesh]\n'
    )
    process.exit(1)
  }

  const projectPath = path.resolve(args.project)
  const demoDir = path.dirname(projectPath)
  const outDir = path.resolve(args.out)
  const isSub = typeof args.subcomposition === 'string' && args.subcomposition.length > 0
  const compId = isSub ? args.subcomposition.replace(/[^a-zA-Z0-9_-]/g, '-') : 'main'

  const project = readYamlFile(projectPath)
  if (!project?.source?.video) {
    process.stderr.write('project.yaml is missing source.video\n')
    process.exit(1)
  }
  if (args.preset) {
    project.background = { ...(project.background || {}), preset: args.preset }
  }

  const aspect = args.aspect || (project.aspect === '9:16' ? '9:16' : '16:9')
  const width = aspect === '9:16' ? 1080 : 1920
  const height = aspect === '9:16' ? 1920 : 1080
  const fps = Number(args.fps || 30)

  const timeline = buildTimeline(project)
  const eventsText = project.source.events
    ? fs.readFileSync(path.resolve(demoDir, project.source.events), 'utf8')
    : ''
  const events = parseEventsJsonl(eventsText)
  const captionsText = project.captions?.vtt
    ? fs.readFileSync(path.resolve(demoDir, project.captions.vtt), 'utf8')
    : ''
  const captions = parseVtt(captionsText)

  const assetPrefix = isSub ? `assets/${compId}` : 'assets'
  const assetAbsDir = path.join(outDir, assetPrefix)
  fs.mkdirSync(assetAbsDir, { recursive: true })

  const screenSrcAbs = path.resolve(demoDir, project.source.video)
  if (!fs.existsSync(screenSrcAbs)) {
    process.stderr.write(`Source video not found: ${screenSrcAbs}\n`)
    process.exit(1)
  }
  const screenRel = `${assetPrefix}/screen${path.extname(screenSrcAbs) || '.mp4'}`
  copyAssetIfPresent(screenSrcAbs, path.join(outDir, screenRel))

  let webcamRel = null
  let webcamSrcAbs = null
  if (project.webcam?.video) {
    webcamSrcAbs = path.resolve(demoDir, project.webcam.video)
    if (fs.existsSync(webcamSrcAbs)) {
      webcamRel = `${assetPrefix}/webcam${path.extname(webcamSrcAbs) || '.mp4'}`
      copyAssetIfPresent(webcamSrcAbs, path.join(outDir, webcamRel))
    }
  }

  let wallpaperRel = null
  if (project.background?.image) {
    const wpAbs = path.resolve(demoDir, project.background.image)
    if (fs.existsSync(wpAbs)) {
      wallpaperRel = `${assetPrefix}/wallpaper${path.extname(wpAbs) || '.png'}`
      copyAssetIfPresent(wpAbs, path.join(outDir, wallpaperRel))
    }
  }
  let watermarkRel = null
  if (project.watermark?.image) {
    const wmAbs = path.resolve(demoDir, project.watermark.image)
    if (fs.existsSync(wmAbs)) {
      watermarkRel = `${assetPrefix}/watermark${path.extname(wmAbs) || '.png'}`
      copyAssetIfPresent(wmAbs, path.join(outDir, watermarkRel))
    }
  }

  const holdPngRels = new Map()
  const webcamHoldRels = new Map()
  let holdCounter = 0
  for (let i = 0; i < timeline.segments.length; i++) {
    const seg = timeline.segments[i]
    if (seg.type !== 'hold') continue
    const rel = `${assetPrefix}/hold-${holdCounter}.png`
    extractHoldPng(screenSrcAbs, seg.srcStart, path.join(outDir, rel))
    holdPngRels.set(i, rel)
    if (webcamSrcAbs) {
      const camRel = `${assetPrefix}/webcam-hold-${holdCounter}.png`
      extractHoldPng(webcamSrcAbs, seg.srcStart, path.join(outDir, camRel))
      webcamHoldRels.set(i, camRel)
    }
    holdCounter++
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-demo-hf-'))
  let audioMixRel = null
  try {
    const audioOutAbs = path.join(outDir, `${assetPrefix}/audio-mix.m4a`)
    if (buildAudioMix(project, demoDir, screenSrcAbs, events, timeline, tempDir, audioOutAbs)) {
      audioMixRel = `${assetPrefix}/audio-mix.m4a`
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }

  const loupesData = (project.loupes || [])
    .map((lp, idx) => ({
      idx,
      outStart: timeline.sourceToOutput(Number(lp.start)),
      outEnd: timeline.sourceToOutput(Number(lp.end)),
      x: Number(lp.x ?? 0.5),
      y: Number(lp.y ?? 0.5),
      radius: clamp(Number(lp.radius ?? 0.13), 0.06, 0.3),
      scale: clamp(Number(lp.scale ?? 2.2), 1.25, 4.5),
      followCursor: Boolean(lp.followCursor),
      label: lp.label || ''
    }))
    .filter((lp) => lp.outEnd > lp.outStart + 0.05)

  const runtimePayload = {
    compId,
    isSub,
    baseWidth: width,
    baseHeight: height,
    duration: timeline.duration,
    sourceWidth: Number(project.source?.width || 1920),
    sourceHeight: Number(project.source?.height || 1080),
    crop: {
      top: clamp(Number(project.crop?.top || 0), 0, 0.45),
      right: clamp(Number(project.crop?.right || 0), 0, 0.45),
      bottom: clamp(Number(project.crop?.bottom || 0), 0, 0.45),
      left: clamp(Number(project.crop?.left || 0), 0, 0.45)
    },
    background: {
      preset: project.background?.preset || 'mesh',
      padding: clamp(Number(project.background?.padding ?? 0.08), 0, 0.22),
      image: wallpaperRel || null
    },
    frame: {
      radius: Number(project.frame?.radius ?? 22),
      shadow: Number(project.frame?.shadow ?? 0.42),
      border: project.frame?.border !== false,
      device: project.frame?.device || 'none',
      inset: Number(project.frame?.inset ?? 0),
      insetColor: project.frame?.insetColor || 'rgba(255, 255, 255, 0.14)'
    },
    motionBlur: {
      enabled: project.motionBlur?.enabled !== false,
      cursor: Number(project.motionBlur?.cursor ?? 0.35),
      zoom: Number(project.motionBlur?.zoom ?? 0.25)
    },
    cursor: {
      enabled: project.cursor?.enabled !== false,
      style: project.cursor?.style || 'macos',
      scale: Number(project.cursor?.scale ?? 1.35),
      smooth: Number(project.cursor?.smooth ?? 0.14),
      rotateOnMove: project.cursor?.rotateOnMove !== false,
      clickRipple: project.cursor?.clickRipple !== false,
      hideIdleSeconds: Number(project.cursor?.hideIdleSeconds ?? 3.5)
    },
    segments: timeline.segments.map((s) => ({
      type: s.type,
      srcStart: s.srcStart,
      srcEnd: s.srcEnd,
      outStart: s.outStart,
      outEnd: s.outEnd,
      rate: s.rate
    })),
    zooms: (project.zooms || []).map((z) => ({
      start: Number(z.start),
      end: Number(z.end),
      scale: clamp(Number(z.scale ?? 1.75), 1.05, 3.5),
      x: clamp(Number(z.x ?? 0.5), 0, 1),
      y: clamp(Number(z.y ?? 0.5), 0, 1),
      intro: Number(z.intro ?? 0.45),
      outro: Number(z.outro ?? 0.52),
      followCursor: Boolean(z.followCursor)
    })),
    loupes: loupesData,
    spotlights: (project.spotlights || []).map((sp) => ({
      start: Number(sp.start),
      end: Number(sp.end),
      x: Number(sp.x ?? 0.2),
      y: Number(sp.y ?? 0.2),
      w: Number(sp.w ?? 0.3),
      h: Number(sp.h ?? 0.2),
      dim: clamp(Number(sp.dim ?? 0.52), 0.1, 0.85)
    })),
    annotations: (project.annotations || []).map((a) => ({
      start: Number(a.start),
      end: Number(a.end),
      type: a.type || 'callout',
      x: Number(a.x ?? 0.5),
      y: Number(a.y ?? 0.3),
      w: Number(a.w ?? 0.2),
      h: Number(a.h ?? 0.1),
      toX: a.toX !== undefined ? Number(a.toX) : null,
      toY: a.toY !== undefined ? Number(a.toY) : null,
      text: a.text || '',
      color: a.color || '#4f46e5'
    })),
    titleCards: (project.titleCards || []).map((tc) => ({
      start: Number(tc.start ?? 0),
      end: Number(tc.end ?? 1.8),
      title: tc.title || '',
      subtitle: tc.subtitle || '',
      position: tc.position || 'center',
      backdrop: clamp(Number(tc.backdrop ?? 0.65), 0, 0.92)
    })),
    keystrokes: (project.keystrokes || []).map((k) => ({
      t: Number(k.t),
      duration: Number(k.duration ?? 1.35),
      label: k.label || ''
    })),
    blurRegions: (project.blurRegions || []).map((b) => ({
      x: Number(b.x),
      y: Number(b.y),
      w: Number(b.w),
      h: Number(b.h),
      start: Number(b.start ?? 0),
      end: Number(b.end ?? project.source?.duration ?? 999),
      radius: Number(b.radius ?? 18)
    })),
    webcam: webcamRel
      ? {
          layout: project.webcam?.layout || 'pip',
          corner: project.webcam?.corner || 'bottom-right',
          shape: project.webcam?.shape || 'circle',
          size: Number(project.webcam?.size ?? 0.19),
          shrinkOnZoom: Number(project.webcam?.shrinkOnZoom ?? 0.78),
          avoidCursor: project.webcam?.avoidCursor !== false,
          splitRatio: Number(project.webcam?.splitRatio ?? 0.34),
          cameraSide: project.webcam?.cameraSide || 'right',
          mirror: Boolean(project.webcam?.mirror),
          colorPreset: project.webcam?.colorPreset || 'none',
          hideRanges: project.webcam?.hideRanges || []
        }
      : null,
    layoutSegments: project.layoutSegments || [],
    watermark: project.watermark
      ? {
          opacity: clamp(Number(project.watermark.opacity ?? 0.8), 0.1, 1),
          size: clamp(Number(project.watermark.size ?? 0.045), 0.02, 0.12)
        }
      : null,
    captions: project.captions
      ? {
          position: project.captions.position || 'bottom',
          fontSize: Number(project.captions.fontSize ?? 32),
          highlightActiveWord: Boolean(project.captions.highlightActiveWord),
          cues: captions
        }
      : null,
    events: events.map((ev) => {
      const o = { t: Number((ev.t || 0).toFixed(4)), type: ev.type }
      if (typeof ev.x === 'number') o.x = Number(ev.x.toFixed(5))
      if (typeof ev.y === 'number') o.y = Number(ev.y.toFixed(5))
      if (ev.cursor) o.cursor = ev.cursor
      return o
    })
  }

  // Write external CSS, runtime, and config under assets/ so HTML stays concise and easy to inspect
  const cssRel = `${assetPrefix}/screen-demo.css`
  const runtimeRel = `${assetPrefix}/screen-demo-runtime.js`
  const configRel = `${assetPrefix}/screen-demo-config.js`
  fs.writeFileSync(path.join(outDir, cssRel), SHARED_CSS, 'utf8')
  fs.writeFileSync(path.join(outDir, runtimeRel), SHARED_RUNTIME_JS, 'utf8')
  fs.writeFileSync(
    path.join(outDir, configRel),
    `window.__SD_CONFIGS__ = window.__SD_CONFIGS__ || {};\nwindow.__SD_CONFIGS__[${JSON.stringify(compId)}] = ${safeJson(runtimePayload)};\n`,
    'utf8'
  )

  const p = compId
  const screenClipsHtml = buildMediaClipsHtml({
    segments: timeline.segments,
    videoRel: screenRel,
    holdPngRels,
    trackIndex: 1,
    idPrefix: `${p}-scr`,
    clipClass: 'sd-media'
  })

  const webcamClipsHtml = webcamRel
    ? buildMediaClipsHtml({
        segments: timeline.segments,
        videoRel: webcamRel,
        holdPngRels: webcamHoldRels,
        trackIndex: 3,
        idPrefix: `${p}-cam`,
        clipClass: 'sd-cam-media'
      })
    : ''

  const loupesHtml = loupesData
    .map((lp) => {
      const clips = buildMediaClipsHtml({
        segments: timeline.segments,
        videoRel: screenRel,
        holdPngRels,
        trackIndex: 2,
        idPrefix: `${p}-loupe-${lp.idx}`,
        clipClass: 'sd-loupe-media',
        windowStart: Math.max(0, lp.outStart - 0.15),
        windowEnd: Math.min(timeline.duration, lp.outEnd + 0.15)
      })
      const labelHtml = lp.label ? `<div class="sd-loupe-label" data-layout-ignore>${escapeHtml(lp.label)}</div>` : ''
      return `<div id="${p}-loupe-${lp.idx}" class="sd-loupe" data-loupe-idx="${lp.idx}" data-layout-ignore>
        <div class="sd-loupe-lens"><div class="sd-loupe-inner">${clips}</div><div class="sd-loupe-glare"></div></div>
        ${labelHtml}
      </div>`
    })
    .join('\n      ')

  const audioHtml = audioMixRel
    ? `<audio id="${p}-audio-mix" class="clip" src="${escapeHtml(audioMixRel)}" data-start="0" data-duration="${timeline.duration.toFixed(4)}" data-track-index="8"></audio>`
    : ''

  const device = project.frame?.device || 'none'
  let chromeHtml = ''
  if (device === 'macos') {
    chromeHtml = `<div class="sd-chrome sd-chrome-macos" data-layout-ignore><span class="sd-dots"><i class="d-r"></i><i class="d-y"></i><i class="d-g"></i></span><span class="sd-chrome-title">${escapeHtml(project.frame?.title || project.title || '')}</span></div>`
  } else if (device === 'browser') {
    chromeHtml = `<div class="sd-chrome sd-chrome-browser" data-layout-ignore><span class="sd-dots"><i class="d-r"></i><i class="d-y"></i><i class="d-g"></i></span><span class="sd-url-pill">${escapeHtml(project.frame?.url || 'https://app.example.com')}</span></div>`
  } else if (device === 'iphone') {
    chromeHtml = `<div class="sd-iphone-island" data-layout-ignore></div><div class="sd-iphone-home" data-layout-ignore></div>`
  }

  const watermarkHtml = project.watermark
    ? `<div id="${p}-watermark" class="sd-watermark sd-corner-${escapeHtml(project.watermark.corner || 'top-right')}" data-layout-ignore>${watermarkRel ? `<img src="${escapeHtml(watermarkRel)}" alt="" class="sd-wm-img" />` : ''}${project.watermark.text ? `<span class="sd-wm-text">${escapeHtml(project.watermark.text)}</span>` : ''}</div>`
    : ''

  const rootAttrs = isSub
    ? `id="root" data-composition-id="${escapeHtml(p)}" data-width="${width}" data-height="${height}"`
    : `id="root" data-composition-id="${escapeHtml(p)}" data-start="0" data-duration="${timeline.duration.toFixed(4)}" data-width="${width}" data-height="${height}" data-fps="${fps}"`

  const bodyMarkup = `  <div ${rootAttrs} data-no-timeline>
    <div id="${p}-bg" class="sd-bg" data-layout-ignore></div>
    <div id="${p}-stage" class="sd-stage" data-layout-allow-overflow>
      <div id="${p}-camera" class="sd-camera" data-layout-allow-overflow>
        <div id="${p}-shell" class="sd-frame-shell ${device === 'iphone' ? 'is-iphone' : ''}" data-layout-allow-overflow>
          ${chromeHtml}
          <div id="${p}-viewport" class="sd-viewport" data-layout-allow-overflow>
            <div id="${p}-crop" class="sd-media-crop" data-layout-ignore>${screenClipsHtml}</div>
            <div id="${p}-blurs" class="sd-blur-layer" data-layout-ignore></div>
            <div id="${p}-spot" class="sd-spot" data-layout-ignore></div>
            <div id="${p}-annots" class="sd-annot-layer" data-layout-allow-overlap data-layout-allow-overflow></div>
            <div id="${p}-cursor-layer" class="sd-cursor-layer" data-layout-ignore>
              <div id="${p}-ripple-0" class="sd-ripple"></div>
              <div id="${p}-ripple-1" class="sd-ripple"></div>
              ${project.cursor?.style === 'touch' ? `<div id="${p}-cursor" class="sd-cursor-touch"></div>` : `<svg id="${p}-cursor" class="sd-cursor" viewBox="0 0 28 28"><path d="M4 3 L4 23 L10.2 17.5 L14.4 25 L17.6 23.3 L13.4 15.8 L21.4 15.8 Z" fill="#0f172a" stroke="#ffffff" stroke-width="2.1" stroke-linejoin="round" /></svg>`}
            </div>
          </div>
        </div>
      </div>
      <div id="${p}-loupes" class="sd-loupe-layer" data-layout-ignore>${loupesHtml}</div>
      ${webcamRel ? `<div id="${p}-webcam" class="sd-webcam" data-layout-ignore>${webcamClipsHtml}</div>` : ''}
    </div>
    <div id="${p}-hud" class="sd-hud-layer" data-layout-allow-overlap data-layout-allow-caption-zone>
      <div id="${p}-keystroke" class="sd-keystroke" data-layout-ignore></div>
      <div id="${p}-titlecard" class="sd-title-card" data-layout-allow-overlap><div id="${p}-tc-title" class="sd-tc-title"></div><div id="${p}-tc-sub" class="sd-tc-sub"></div></div>
      <div id="${p}-captions" class="sd-captions" data-layout-allow-caption-zone></div>
      ${watermarkHtml}
    </div>
    <div id="${p}-safezone" class="sd-safezone" data-layout-ignore><div class="sd-safezone-box"></div></div>
    ${audioHtml}
  </div>`

  if (isSub) {
    const compDir = path.join(outDir, 'compositions')
    fs.mkdirSync(compDir, { recursive: true })
    const compPath = path.join(compDir, `${compId}.html`)
    const html = `<template>
  <link rel="stylesheet" href="${escapeHtml(cssRel)}" />
  <style>
    #root { position: absolute; inset: 0; overflow: hidden; font-family: Inter, sans-serif; color: #f8fafc; user-select: none; }
  </style>
${bodyMarkup}
  <script src="${escapeHtml(configRel)}"></script>
  <script src="${escapeHtml(runtimeRel)}"></script>
  <script>window.__initScreenDemo(window.__SD_CONFIGS__[${JSON.stringify(compId)}]);</script>
</template>
`
    fs.writeFileSync(compPath, html, 'utf8')
    process.stdout.write(
      `Compiled HyperFrames sub-composition ${compPath} (${width}x${height}, ${timeline.duration.toFixed(2)}s)\n` +
        `Host tag:\n<div id="${compId}" data-composition-id="${compId}" data-composition-src="compositions/${compId}.html" data-start="0" data-duration="${timeline.duration.toFixed(2)}" data-track-index="1" data-track-kind="graphics" data-width="${width}" data-height="${height}"></div>\n`
    )
  } else {
    fs.mkdirSync(outDir, { recursive: true })
    const indexPath = path.join(outDir, 'index.html')
    const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(project.title || 'Screen Demo')}</title>
    <link rel="stylesheet" href="${escapeHtml(cssRel)}" />
    <style>
      html, body { margin: 0; padding: 0; background: #090b12; overflow: hidden; }
      #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; font-family: Inter, sans-serif; color: #f8fafc; user-select: none; }
      html[data-motion-aspect-ratio="9:16"] #root { width: 1080px; height: 1920px; }
      html[data-motion-aspect-ratio="16:9"] #root { width: 1920px; height: 1080px; }
    </style>
  </head>
  <body>
${bodyMarkup}
    <script src="${escapeHtml(configRel)}"></script>
    <script src="${escapeHtml(runtimeRel)}"></script>
    <script>window.__initScreenDemo(window.__SD_CONFIGS__[${JSON.stringify(compId)}]);</script>
  </body>
</html>
`
    fs.writeFileSync(indexPath, html, 'utf8')
    const shots = buildShotsList(project, timeline)
    fs.writeFileSync(path.join(outDir, 'shots.yaml'), stringifyYaml(shots) + '\n', 'utf8')
    process.stdout.write(
      `Compiled HyperFrames project ${indexPath} (${width}x${height} @ ${fps}fps, ${timeline.duration.toFixed(2)}s, ${shots.length} shots${audioMixRel ? ', audio-mix.m4a' : ''})\n`
    )
  }
}

main()
