#!/usr/bin/env node
// macOS desktop screen + 60 Hz mouse/keyboard capture helper.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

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

function listDevices() {
  const res = spawnSync('ffmpeg', ['-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { encoding: 'utf8' })
  process.stdout.write(res.stderr || res.stdout || '')
}

function ensureSwiftHelper() {
  const src = path.join(__dirname, 'mac-capture.swift')
  const bin = path.join(os.tmpdir(), 'screen-demo-mac-capture')
  const srcMtime = fs.statSync(src).mtimeMs
  if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < srcMtime) {
    const build = spawnSync('swiftc', [src, '-o', bin], { encoding: 'utf8' })
    if (build.status !== 0) {
      throw new Error(`Failed to compile mac-capture.swift (install Xcode CLI tools):\n${build.stderr}`)
    }
  }
  return bin
}

function probeMedia(file) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', file],
    { encoding: 'utf8' }
  )
  if (res.status !== 0) return { width: 1920, height: 1080, duration: 0, hasAudio: false }
  const data = JSON.parse(res.stdout)
  const v = (data.streams || []).find((s) => s.codec_type === 'video') || {}
  const a = (data.streams || []).find((s) => s.codec_type === 'audio')
  return {
    width: Number(v.width || 1920),
    height: Number(v.height || 1080),
    duration: Number(Number(data.format?.duration || 0).toFixed(3)),
    hasAudio: Boolean(a)
  }
}

async function main() {
  if (process.platform !== 'darwin') {
    throw new Error('record-mac.mjs only runs on macOS. Use record-web.mjs or import an existing recording.')
  }
  const args = parseArgs(process.argv.slice(2))
  if (args['list-devices']) {
    listDevices()
    return
  }
  if (!args.out) {
    process.stderr.write(
      'Usage: node scripts/record-mac.mjs --out <raw-dir> [--screen <idx>] [--audio <idx>] [--webcam <idx>] [--fps 60] [--duration <sec>]\n'
    )
    process.exit(1)
  }

  const outDir = path.resolve(args.out)
  fs.mkdirSync(outDir, { recursive: true })
  const helperBin = ensureSwiftHelper()

  const screenIdx = args.screen ?? '1'
  const audioIdx = args.audio ?? 'none'
  const fps = String(args.fps || 60)
  const screenOut = path.join(outDir, 'screen.mp4')
  const eventsOut = path.join(outDir, 'events.jsonl')
  const webcamOut = args.webcam != null ? path.join(outDir, 'webcam.mp4') : null

  const ffArgs = [
    '-y',
    '-f',
    'avfoundation',
    '-framerate',
    fps,
    '-capture_cursor',
    '0',
    '-i',
    `${screenIdx}:${audioIdx}`
  ]
  const gop = String(Math.max(15, Math.round(Number(fps) / 2)))
  if (args.duration) ffArgs.push('-t', String(args.duration))
  ffArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-g', gop, '-keyint_min', gop, '-pix_fmt', 'yuv420p')
  if (audioIdx !== 'none') ffArgs.push('-c:a', 'aac', '-b:a', '160k')
  ffArgs.push('-movflags', '+faststart', screenOut)

  process.stdout.write(
    `Recording macOS screen ${screenIdx} (audio: ${audioIdx}) at ${fps} fps. Press Ctrl+C to stop...\n`
  )
  const logger = spawn(helperBin, [eventsOut], { stdio: 'inherit' })
  const recorder = spawn('ffmpeg', ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] })

  let webcamProc = null
  if (webcamOut) {
    const camArgs = ['-y', '-f', 'avfoundation', '-framerate', '30', '-i', `${args.webcam}:none`]
    if (args.duration) camArgs.push('-t', String(args.duration))
    camArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p', webcamOut)
    webcamProc = spawn('ffmpeg', camArgs, { stdio: ['pipe', 'ignore', 'ignore'] })
  }

  let ffErr = ''
  recorder.stderr.on('data', (d) => {
    ffErr += d.toString('utf8')
  })

  const stopAll = () => {
    try {
      recorder.stdin.write('q\n')
    } catch {
      recorder.kill('SIGINT')
    }
    if (webcamProc) {
      try {
        webcamProc.stdin.write('q\n')
      } catch {
        webcamProc.kill('SIGINT')
      }
    }
    logger.kill('SIGTERM')
  }

  process.once('SIGINT', stopAll)
  process.once('SIGTERM', stopAll)

  const exitCode = await new Promise((resolve) => recorder.once('exit', resolve))
  logger.kill('SIGTERM')
  if (webcamProc) await new Promise((resolve) => webcamProc.once('exit', resolve))

  if (exitCode !== 0 && !fs.existsSync(screenOut)) {
    throw new Error(
      `ffmpeg capture failed (ensure Screen Recording permission is granted in System Settings):\n${ffErr.slice(-1200)}`
    )
  }

  const info = probeMedia(screenOut)
  const meta = {
    source: 'macos',
    video: 'screen.mp4',
    events: fs.existsSync(eventsOut) ? 'events.jsonl' : null,
    webcam: webcamOut && fs.existsSync(webcamOut) ? 'webcam.mp4' : null,
    width: info.width,
    height: info.height,
    fps: Number(fps),
    duration: info.duration,
    hideNativeCursor: true,
    hasAudio: info.hasAudio,
    markers: [],
    blurRegions: []
  }
  fs.writeFileSync(path.join(outDir, 'capture.json'), JSON.stringify(meta, null, 2) + '\n')
  process.stdout.write(`Saved macOS capture (${info.width}x${info.height}, ${info.duration}s) -> ${outDir}\n`)
}

main().catch((err) => {
  process.stderr.write(`record-mac error: ${err.message}\n`)
  process.exit(1)
})
