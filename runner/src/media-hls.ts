// On-demand media probing (ffprobe), routing decision, and windowed MPEG-TS HLS slicing (#2092).
// Reuses system ffmpeg/ffprobe (zero bundled binaries), prefers hardware H.264 with libx264 fallback,
// enforces strict protocol/format whitelists, caps concurrent slicers at 2, and manages LRU cache quota.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat, utimes, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import type { GatewayScope, GatewayTransport } from '../../shared/gateway-protocol'
import { runnerHome } from './home'

const execFileAsync = promisify(execFile)

export const HLS_SEGMENT_DURATION = 4
const HLS_VIDEO_TAIL_MERGE_SECONDS = 0.5
const HLS_AUDIO_TAIL_MERGE_SECONDS = 0.05
const HLS_WINDOW_SEGMENTS = 12
const HLS_IDLE_TIMEOUT_MS = 20_000
const HLS_WAIT_TIMEOUT_MS = 18_000
const HLS_CACHE_IDLE_TTL_MS = 30 * 60 * 1000
const HW_ENCODER_COOLDOWN_MS = 10 * 60 * 1000
const DEFAULT_HLS_CACHE_MB = 512
const MAX_CONCURRENT_SLICERS = 2
const TUNNEL_DIRECT_SIZE_LIMIT = 20 * 1024 * 1024
const TUNNEL_DIRECT_BITRATE_LIMIT = 2_500_000
const TUNNEL_DIRECT_MAX_EDGE = 1280
const MAX_PROBE_CACHE = 256

const MEDIA_FORMAT_WHITELIST =
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,wav,ogg,flac,aac,aiff,avi,mpeg,mpegts,asf,flv,mxf'
const MEDIA_INPUT_WHITELIST = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', MEDIA_FORMAT_WHITELIST]

const UNCOMPRESSED_AUDIO_CODECS = new Set([
  'pcm_s16le', 'pcm_s16be', 'pcm_s24le', 'pcm_s24be', 'pcm_s32le', 'pcm_s32be',
  'pcm_f32le', 'pcm_f32be', 'pcm_u8', 'flac', 'alac',
])
const UNCOMPRESSED_AUDIO_TYPES = new Set(['audio/wav', 'audio/x-wav', 'audio/aiff', 'audio/x-aiff', 'audio/flac'])

export interface MediaProbeResult {
  kind: 'video' | 'audio'
  duration: number
  size: number
  bitrate: number
  width: number
  height: number
  codec: { video: string | null; audio: string | null }
  pixFmt: string | null
  formatNames: string[]
  nativeCompatible: boolean
  uncompressedAudio: boolean
}

export interface MediaInfoResponse {
  mode: 'range' | 'hls'
  fallback: 'ffmpeg_missing' | null
  kind: 'video' | 'audio'
  duration: number
  size: number
  bitrate: number
  width: number
  height: number
  codec: { video: string | null; audio: string | null }
  native_compatible: boolean
  hls: {
    playlist_url: string
    segment_duration: number
    segment_count: number
    profile: string
  } | null
}

export class HlsSlicerError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code: string = retryable ? 'asset_preparing' : 'media_unsupported',
    readonly retryAfter?: number,
  ) {
    super(message)
  }
}

interface ActiveSlicer {
  digest: string
  startIndex: number
  windowEndIndex: number
  highestProduced: number
  lastRequestedAt: number
  workDir: string
  child: ChildProcess | null
  pollTimer: ReturnType<typeof setInterval> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  waiters: Map<number, Set<{ resolve: (file: string) => void; reject: (err: Error) => void }>>
  harvestChain: Promise<void>
  closed: boolean
  failed: Error | null
  usedSoftwareFallback: boolean
}

const probeCache = new Map<string, MediaProbeResult>()
const activeSlicers = new Map<string, ActiveSlicer>()
const disabledHardwareEncoders = new Map<string, number>()
let toolCheckCache: { at: number; ffmpeg: boolean; ffprobe: boolean } | null = null
let preferredEncoderPromise: Promise<string | null> | null = null
let lastEvictionAt = 0

export interface MediaHlsTestOverrides {
  ffmpegAvailable?: boolean
  cacheDir?: string
  detectHardwareEncoder?: () => Promise<string | null>
  probe?: (realFile: string, fingerprint: string, size: number, contentType: string) => Promise<MediaProbeResult>
  spawnFfmpeg?: (args: string[], options: { stdio: ['ignore', 'ignore', 'pipe']; windowsHide: boolean }) => ChildProcess
  waitTimeoutMs?: number
}

let testOverrides: MediaHlsTestOverrides | null = null

export function setMediaHlsTestOverrides(overrides: MediaHlsTestOverrides | null): void {
  testOverrides = overrides
  toolCheckCache = null
  preferredEncoderPromise = null
  disabledHardwareEncoders.clear()
}

function isHardwareEncoderDisabled(encoder: string): boolean {
  const until = disabledHardwareEncoders.get(encoder)
  if (until === undefined) return false
  if (until > Date.now()) return true
  disabledHardwareEncoders.delete(encoder)
  return false
}

function disableHardwareEncoder(encoder: string): void {
  disabledHardwareEncoders.set(encoder, Date.now() + HW_ENCODER_COOLDOWN_MS)
}

export function hlsSegmentCount(probe: Pick<MediaProbeResult, 'kind' | 'duration'>): number {
  if (probe.duration <= 0) return 0
  const whole = Math.floor(probe.duration / HLS_SEGMENT_DURATION)
  if (whole <= 0) return 1
  const remainder = probe.duration - whole * HLS_SEGMENT_DURATION
  const mergeThreshold = probe.kind === 'video' ? HLS_VIDEO_TAIL_MERGE_SECONDS : HLS_AUDIO_TAIL_MERGE_SECONDS
  return remainder <= mergeThreshold ? whole : whole + 1
}

function hlsCacheRoot(): string {
  return testOverrides?.cacheDir ?? path.join(runnerHome(), 'cache', 'hls')
}

function hlsCacheLimitBytes(): number {
  const raw = Number(process.env.WILDCRANE_HLS_CACHE_MB)
  const mb = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HLS_CACHE_MB
  return Math.floor(mb * 1024 * 1024)
}

export async function checkMediaTools(): Promise<{ ffmpeg: boolean; ffprobe: boolean }> {
  if (testOverrides?.ffmpegAvailable !== undefined) {
    return { ffmpeg: testOverrides.ffmpegAvailable, ffprobe: testOverrides.ffmpegAvailable }
  }
  const now = Date.now()
  if (toolCheckCache && now - toolCheckCache.at < 60_000) {
    return { ffmpeg: toolCheckCache.ffmpeg, ffprobe: toolCheckCache.ffprobe }
  }
  const [ffmpeg, ffprobe] = await Promise.all([
    execFileAsync('ffmpeg', ['-version'], { timeout: 5_000 }).then(() => true, () => false),
    execFileAsync('ffprobe', ['-version'], { timeout: 5_000 }).then(() => true, () => false),
  ])
  toolCheckCache = { at: now, ffmpeg, ffprobe }
  return { ffmpeg, ffprobe }
}

async function detectHardwareH264Encoder(): Promise<string | null> {
  const pick = async (): Promise<string | null> => {
    if (testOverrides?.detectHardwareEncoder) return testOverrides.detectHardwareEncoder()
    if (!preferredEncoderPromise) {
      preferredEncoderPromise = (async () => {
        try {
          const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 5_000 })
          const candidates = process.platform === 'darwin'
            ? ['h264_videotoolbox']
            : process.platform === 'win32'
              ? ['h264_nvenc', 'h264_qsv']
              : ['h264_nvenc', 'h264_qsv', 'h264_vaapi']
          for (const enc of candidates) {
            if (new RegExp(`\\b${enc}\\b`).test(stdout)) return enc
          }
        } catch { /* fall back to software */ }
        return null
      })()
    }
    return preferredEncoderPromise
  }
  const encoder = await pick()
  return encoder && !isHardwareEncoderDisabled(encoder) ? encoder : null
}

function isNativeCompatible(
  kind: 'video' | 'audio',
  contentType: string,
  formatNames: string[],
  videoCodec: string | null,
  pixFmt: string | null,
  audioCodec: string | null,
): boolean {
  const mime = contentType.split(';')[0]!.trim().toLowerCase()
  const isMp4 = mime === 'video/mp4' || mime === 'audio/mp4' || formatNames.includes('mp4')
  const isWebm = mime === 'video/webm' || mime === 'audio/webm' || formatNames.includes('webm')
  if (kind === 'video') {
    if (isMp4 && mime === 'video/mp4') {
      const videoOk = videoCodec === 'h264' && pixFmt === 'yuv420p'
      const audioOk = !audioCodec || audioCodec === 'aac' || audioCodec === 'mp3'
      return videoOk && audioOk
    }
    if (isWebm && mime === 'video/webm') {
      const videoOk = videoCodec === 'vp8' || videoCodec === 'vp9' || videoCodec === 'av1'
      const audioOk = !audioCodec || audioCodec === 'opus' || audioCodec === 'vorbis'
      return videoOk && audioOk
    }
    return false
  }
  if (mime === 'audio/mpeg' && audioCodec === 'mp3') return true
  if ((mime === 'audio/mp4' || mime === 'audio/aac') && audioCodec === 'aac') return true
  if ((mime === 'audio/ogg' || mime === 'audio/webm') && (audioCodec === 'opus' || audioCodec === 'vorbis')) return true
  if ((mime === 'audio/wav' || mime === 'audio/x-wav') && !!audioCodec?.startsWith('pcm_')) return true
  return false
}

export async function probeMediaFile(
  realFile: string,
  fingerprint: string,
  size: number,
  contentType: string,
): Promise<MediaProbeResult> {
  if (testOverrides?.probe) return testOverrides.probe(realFile, fingerprint, size, contentType)
  const key = `${realFile}:${fingerprint}`
  const cached = probeCache.get(key)
  if (cached) {
    probeCache.delete(key)
    probeCache.set(key, cached)
    return cached
  }

  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    ...MEDIA_INPUT_WHITELIST,
    '-show_entries',
    'format=duration,bit_rate,size,format_name:stream=codec_type,codec_name,pix_fmt,width,height,bit_rate,duration:stream_disposition=attached_pic',
    '-of', 'json',
    realFile,
  ], { timeout: 8_000, maxBuffer: 2 * 1024 * 1024 })

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; bit_rate?: string; format_name?: string }
    streams?: Array<{
      codec_type?: string
      codec_name?: string
      pix_fmt?: string
      width?: number
      height?: number
      bit_rate?: string
      duration?: string
      disposition?: { attached_pic?: number }
    }>
  }

  const streams = parsed.streams ?? []
  const videoStream = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
  const audioStream = streams.find(s => s.codec_type === 'audio')
  if (!videoStream && !audioStream) {
    throw new Error('No playable video or audio stream found.')
  }

  const kind: 'video' | 'audio' = videoStream ? 'video' : 'audio'
  const rawFormatDuration = Number(parsed.format?.duration ?? 0)
  const formatDuration = Number.isFinite(rawFormatDuration) && rawFormatDuration > 0 ? rawFormatDuration : 0
  const rawVideoDuration = Number(videoStream?.duration ?? 0)
  const videoDuration = Number.isFinite(rawVideoDuration) && rawVideoDuration > 0 ? rawVideoDuration : 0
  const duration = kind === 'video' && videoDuration > 0
    ? (formatDuration > 0 ? Math.min(formatDuration, videoDuration) : videoDuration)
    : formatDuration
  const rawBitrate = Number(parsed.format?.bit_rate ?? 0)
  const bitrate = Number.isFinite(rawBitrate) && rawBitrate > 0
    ? Math.round(rawBitrate)
    : duration > 0 ? Math.round((size * 8) / duration) : 0
  const width = Number.isSafeInteger(videoStream?.width) ? videoStream!.width! : 0
  const height = Number.isSafeInteger(videoStream?.height) ? videoStream!.height! : 0
  const videoCodec = videoStream?.codec_name ?? null
  const audioCodec = audioStream?.codec_name ?? null
  const pixFmt = videoStream?.pix_fmt ?? null
  const formatNames = (parsed.format?.format_name ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  const mime = contentType.split(';')[0]!.trim().toLowerCase()
  const uncompressedAudio = kind === 'audio' && (
    UNCOMPRESSED_AUDIO_TYPES.has(mime) || (audioCodec !== null && UNCOMPRESSED_AUDIO_CODECS.has(audioCodec))
  )
  const nativeCompatible = isNativeCompatible(kind, contentType, formatNames, videoCodec, pixFmt, audioCodec)

  const result: MediaProbeResult = {
    kind,
    duration,
    size,
    bitrate,
    width,
    height,
    codec: { video: videoCodec, audio: audioCodec },
    pixFmt,
    formatNames,
    nativeCompatible,
    uncompressedAudio,
  }
  if (probeCache.size >= MAX_PROBE_CACHE) probeCache.delete(probeCache.keys().next().value!)
  probeCache.set(key, result)
  return result
}

export function decideMediaMode(
  probe: MediaProbeResult,
  transport: GatewayTransport,
  ffmpegReady: boolean,
): { mode: 'range' | 'hls'; fallback: 'ffmpeg_missing' | null } {
  let wantHls: boolean
  if (transport === 'local') {
    wantHls = !probe.nativeCompatible
  } else if (probe.kind === 'audio') {
    if (probe.uncompressedAudio && probe.size > TUNNEL_DIRECT_SIZE_LIMIT) wantHls = true
    else wantHls = !probe.nativeCompatible
  } else {
    const smallOrLowBitrate = probe.size <= TUNNEL_DIRECT_SIZE_LIMIT
      || (probe.bitrate > 0 && probe.bitrate <= TUNNEL_DIRECT_BITRATE_LIMIT && Math.max(probe.width, probe.height) <= TUNNEL_DIRECT_MAX_EDGE)
    wantHls = !(probe.nativeCompatible && smallOrLowBitrate)
  }

  if (!wantHls) return { mode: 'range', fallback: null }
  if (!ffmpegReady || probe.duration <= 0) return { mode: 'range', fallback: ffmpegReady ? null : 'ffmpeg_missing' }
  return { mode: 'hls', fallback: null }
}

export function buildMediaInfo(options: {
  probe: MediaProbeResult
  task: string
  scope: GatewayScope
  relPath: string
  digest: string
  rev?: number | null
  transport: GatewayTransport
  ffmpegReady: boolean
}): MediaInfoResponse {
  const { probe, task, scope, relPath, digest, rev, transport, ffmpegReady } = options
  const { mode, fallback } = decideMediaMode(probe, transport, ffmpegReady)
  const encodedPath = relPath.split('/').map(encodeURIComponent).join('/')
  const query = new URLSearchParams({ v: digest })
  if (rev !== undefined && rev !== null) query.set('rev', String(rev))
  const segmentCount = hlsSegmentCount(probe)
  const profile = probe.kind === 'audio' ? 'aac96k-ts' : 'h264-720p-1800k-aac96k-ts'
  return {
    mode,
    fallback,
    kind: probe.kind,
    duration: Number(probe.duration.toFixed(3)),
    size: probe.size,
    bitrate: probe.bitrate,
    width: probe.width,
    height: probe.height,
    codec: probe.codec,
    native_compatible: probe.nativeCompatible,
    hls: ffmpegReady && segmentCount > 0
      ? {
          playlist_url: `/v1/tasks/${encodeURIComponent(task)}/gateway-hls/${scope}/${encodedPath}/index.m3u8?${query}`,
          segment_duration: HLS_SEGMENT_DURATION,
          segment_count: segmentCount,
          profile,
        }
      : null,
  }
}

export function buildHlsPlaylist(probe: MediaProbeResult, digest: string, rev?: number | null): { body: string; sha256: string; segmentCount: number } {
  const segmentCount = Math.max(1, hlsSegmentCount(probe))
  const suffix = rev !== undefined && rev !== null ? `?v=${digest}&rev=${rev}` : `?v=${digest}`
  const lastDur = Math.max(0.1, probe.duration - (segmentCount - 1) * HLS_SEGMENT_DURATION)
  const targetDuration = Math.max(HLS_SEGMENT_DURATION, Math.ceil(lastDur))
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ]
  for (let i = 0; i < segmentCount; i++) {
    const dur = i === segmentCount - 1 ? lastDur : HLS_SEGMENT_DURATION
    lines.push(`#EXTINF:${dur.toFixed(3)},`)
    lines.push(`seg-${i}.ts${suffix}`)
  }
  lines.push('#EXT-X-ENDLIST', '')
  const body = lines.join('\n')
  const sha256 = createHash('sha256').update(body).digest('hex')
  return { body, sha256, segmentCount }
}

function killSlicer(slicer: ActiveSlicer, reason?: Error): void {
  if (slicer.closed) return
  slicer.closed = true
  if (activeSlicers.get(slicer.digest) === slicer) activeSlicers.delete(slicer.digest)
  if (slicer.pollTimer) clearInterval(slicer.pollTimer)
  if (slicer.idleTimer) clearTimeout(slicer.idleTimer)
  if (slicer.child) {
    try { slicer.child.kill('SIGKILL') } catch { /* already exited */ }
    slicer.child = null
  }
  const err = reason ?? slicer.failed ?? new HlsSlicerError('HLS slicer was stopped.', true, 'asset_preparing', 1)
  for (const set of slicer.waiters.values()) {
    for (const waiter of set) waiter.reject(err)
  }
  slicer.waiters.clear()
  void rm(slicer.workDir, { recursive: true, force: true }).catch(() => {})
}

function resetSlicerIdleTimer(slicer: ActiveSlicer): void {
  if (slicer.idleTimer) clearTimeout(slicer.idleTimer)
  slicer.idleTimer = setTimeout(() => killSlicer(slicer), HLS_IDLE_TIMEOUT_MS)
  slicer.idleTimer.unref?.()
}

export async function transcodeVideoToMp4(
  realFile: string,
  outputFile: string,
  probe: MediaProbeResult,
  signal?: AbortSignal,
): Promise<void> {
  if (probe.kind !== 'video') {
    throw new Error('Cannot transcode an audio-only media file as video.')
  }
  const hwEncoder = await detectHardwareH264Encoder()
  const run = (encoder: string | null) => new Promise<void>((resolve, reject) => {
    const vf = 'scale=if(gte(iw\\,ih)\\,min(1280\\,iw)\\,-2):if(gte(iw\\,ih)\\,-2\\,min(1280\\,ih)),scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=min(30\\,source_fps)'
    const args: string[] = [
      '-nostdin', '-v', 'error', '-y',
      ...MEDIA_INPUT_WHITELIST,
      '-i', realFile,
      '-map', '0:V:0', '-map', '0:a:0?',
      '-vf', vf,
      '-pix_fmt', 'yuv420p',
    ]
    if (encoder && encoder !== 'libx264') {
      args.push('-c:v', encoder, '-b:v', '1800k', '-maxrate', '2200k', '-bufsize', '3600k')
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '1800k', '-maxrate', '2200k', '-bufsize', '3600k')
    }
    if (probe.codec.audio) {
      args.push('-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000')
    } else {
      args.push('-an')
    }
    args.push('-movflags', '+faststart', '-f', 'mp4', outputFile)

    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8')
    })
    const onAbort = () => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        reject(new Error('Transcoding cancelled.'))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`))
    })
  })

  if (hwEncoder) {
    try {
      await run(hwEncoder)
      return
    } catch (error) {
      if (signal?.aborted) throw error
      disableHardwareEncoder(hwEncoder)
      await rm(outputFile, { force: true }).catch(() => {})
    }
  }
  await run(null)
}

function buildFfmpegArgs(
  realFile: string,
  probe: MediaProbeResult,
  startIndex: number,
  windowSegments: number,
  isFinalWindow: boolean,
  workDir: string,
  encoder: string | null,
): string[] {
  const startTime = startIndex * HLS_SEGMENT_DURATION
  const windowDuration = windowSegments * HLS_SEGMENT_DURATION
  const args: string[] = [
    '-nostdin', '-v', 'error', '-y',
    ...MEDIA_INPUT_WHITELIST,
    '-ss', String(startTime),
  ]
  if (!isFinalWindow) {
    args.push('-t', String(windowDuration))
  }
  args.push('-i', realFile)

  if (probe.kind === 'audio') {
    args.push('-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000')
  } else {
    const vf = 'scale=if(gte(iw\\,ih)\\,min(1280\\,iw)\\,-2):if(gte(iw\\,ih)\\,-2\\,min(1280\\,ih)),scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=min(30\\,source_fps)'
    args.push('-map', '0:V:0', '-map', '0:a:0?', '-vf', vf, '-pix_fmt', 'yuv420p')
    if (encoder && encoder !== 'libx264') {
      args.push('-c:v', encoder, '-g', '300', '-b:v', '1800k', '-maxrate', '2200k', '-bufsize', '3600k')
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-g', '300', '-b:v', '1800k', '-maxrate', '2200k', '-bufsize', '3600k', '-sc_threshold', '0')
    }
    const keyframeExpr = isFinalWindow
      ? `expr:if(lt(n_forced,${windowSegments}),gte(t,n_forced*${HLS_SEGMENT_DURATION}),0)`
      : `expr:gte(t,n_forced*${HLS_SEGMENT_DURATION})`
    args.push('-force_key_frames', keyframeExpr)
    if (probe.codec.audio) {
      args.push('-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000')
    } else {
      args.push('-an')
    }
  }

  args.push(
    '-f', 'hls',
    '-hls_time', String(HLS_SEGMENT_DURATION),
    '-hls_list_size', '0',
    '-hls_flags', 'temp_file',
    '-hls_segment_type', 'mpegts',
    '-start_number', String(startIndex),
    '-hls_segment_options', `output_ts_offset=${startTime}`,
    '-hls_segment_filename', path.join(workDir, 'seg-%d.ts'),
    path.join(workDir, 'out.m3u8'),
  )
  return args
}

async function harvestSegmentsOnce(slicer: ActiveSlicer, cacheDir: string): Promise<void> {
  if (slicer.closed) return
  let entries: string[]
  try {
    entries = await readdir(slicer.workDir)
  } catch {
    return
  }
  for (const name of entries) {
    const match = /^seg-(\d+)\.ts$/.exec(name)
    if (!match) continue
    const idx = Number(match[1]!)
    const src = path.join(slicer.workDir, name)
    const dst = path.join(cacheDir, name)
    try {
      await rename(src, dst)
    } catch {
      continue
    }
    if (idx > slicer.highestProduced) slicer.highestProduced = idx
    const waiters = slicer.waiters.get(idx)
    if (waiters) {
      slicer.waiters.delete(idx)
      for (const waiter of waiters) waiter.resolve(dst)
    }
  }
}

function harvestSegments(slicer: ActiveSlicer, cacheDir: string): Promise<void> {
  const run = slicer.harvestChain.then(() => harvestSegmentsOnce(slicer, cacheDir))
  slicer.harvestChain = run.catch(() => {})
  return run
}

function startSlicer(
  realFile: string,
  probe: MediaProbeResult,
  digest: string,
  startIndex: number,
  segmentCount: number,
  forceSoftware = false,
): ActiveSlicer {
  const existing = activeSlicers.get(digest)
  if (existing) {
    killSlicer(existing, new HlsSlicerError('HLS slicer restarted for another segment.', true, 'asset_preparing', 1))
  }

  if (activeSlicers.size >= MAX_CONCURRENT_SLICERS) {
    let oldest: ActiveSlicer | null = null
    for (const candidate of activeSlicers.values()) {
      if (!oldest || candidate.lastRequestedAt < oldest.lastRequestedAt) oldest = candidate
    }
    if (oldest) {
      killSlicer(oldest, new HlsSlicerError('HLS slicer evicted by concurrent playback.', true, 'asset_preparing', 1))
    }
  }

  const cacheDir = path.join(hlsCacheRoot(), digest)
  const workDir = path.join(cacheDir, `.work-${startIndex}-${randomUUID().slice(0, 8)}`)
  const windowSegments = Math.min(HLS_WINDOW_SEGMENTS, Math.max(1, segmentCount - startIndex))
  const isFinalWindow = startIndex + windowSegments >= segmentCount

  // Claim the activeSlicers slot synchronously before any await so concurrent cold-start
  // segment requests attach to this slicer instead of spawning orphan ffmpeg processes.
  const slicer: ActiveSlicer = {
    digest,
    startIndex,
    windowEndIndex: startIndex + windowSegments - 1,
    highestProduced: startIndex - 1,
    lastRequestedAt: Date.now(),
    workDir,
    child: null,
    pollTimer: null,
    idleTimer: null,
    waiters: new Map(),
    harvestChain: Promise.resolve(),
    closed: false,
    failed: null,
    usedSoftwareFallback: forceSoftware || probe.kind === 'audio',
  }
  activeSlicers.set(digest, slicer)
  resetSlicerIdleTimer(slicer)

  const spawnEncoder = (cmdArgs: string[], hwEncoderUsed: string | null) => {
    if (slicer.closed) return
    const spawnOpts = { stdio: ['ignore', 'ignore', 'pipe'] as ['ignore', 'ignore', 'pipe'], windowsHide: true }
    const child = testOverrides?.spawnFfmpeg
      ? testOverrides.spawnFfmpeg(cmdArgs, spawnOpts)
      : spawn('ffmpeg', cmdArgs, spawnOpts)
    slicer.child = child
    let stderr = ''
    let finalized = false
    child.stderr?.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })

    const finalize = async (code: number | null, err?: Error) => {
      if (finalized || slicer.closed || slicer.child !== child) return
      finalized = true
      const failed = Boolean(err || (code !== null && code !== 0))
      const shouldFallback = failed && Boolean(hwEncoderUsed) && !slicer.usedSoftwareFallback
      if (shouldFallback && hwEncoderUsed) {
        slicer.usedSoftwareFallback = true
        disableHardwareEncoder(hwEncoderUsed)
      }
      await harvestSegments(slicer, cacheDir)
      if (slicer.closed || slicer.child !== child) return
      if (shouldFallback) {
        const swArgs = buildFfmpegArgs(realFile, probe, startIndex, windowSegments, isFinalWindow, workDir, null)
        spawnEncoder(swArgs, null)
        return
      }
      if (slicer.pollTimer) { clearInterval(slicer.pollTimer); slicer.pollTimer = null }
      slicer.child = null
      if (failed) {
        const message = err?.message || stderr.trim() || `ffmpeg exited with status ${code}`
        const failure = new HlsSlicerError(message, false, 'media_unsupported')
        slicer.failed = failure
        killSlicer(slicer, failure)
        return
      }
      // Window completed cleanly; reject any waiter past the produced range and clean up workDir.
      if (slicer.waiters.size > 0) {
        const missingErr = new HlsSlicerError('Requested HLS segment was not produced.', false, 'media_unsupported')
        for (const set of slicer.waiters.values()) {
          for (const waiter of set) waiter.reject(missingErr)
        }
        slicer.waiters.clear()
      }
      killSlicer(slicer)
    }

    child.once('error', (error) => { void finalize(null, error) })
    child.once('close', (code) => { void finalize(code) })
  }

  void (async () => {
    try {
      await mkdir(workDir, { recursive: true })
      if (slicer.closed) {
        void rm(workDir, { recursive: true, force: true }).catch(() => {})
        return
      }
      const hwEncoder = forceSoftware || probe.kind === 'audio' ? null : await detectHardwareH264Encoder()
      if (slicer.closed) return
      slicer.usedSoftwareFallback = forceSoftware || !hwEncoder
      const args = buildFfmpegArgs(realFile, probe, startIndex, windowSegments, isFinalWindow, workDir, hwEncoder)
      spawnEncoder(args, hwEncoder)
      if (!slicer.closed) {
        slicer.pollTimer = setInterval(() => { void harvestSegments(slicer, cacheDir) }, 60)
        slicer.pollTimer.unref?.()
      }
    } catch (error) {
      if (slicer.closed) return
      const msg = error instanceof Error ? error.message : 'Failed to start HLS slicer.'
      const failure = new HlsSlicerError(msg, false, 'media_unsupported')
      slicer.failed = failure
      killSlicer(slicer, failure)
    }
  })()

  return slicer
}

async function evictHlsCacheIfNeeded(): Promise<void> {
  const now = Date.now()
  if (now - lastEvictionAt < 30_000) return
  lastEvictionAt = now
  const root = hlsCacheRoot()
  let dirs: fs.Dirent[]
  try {
    dirs = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  const files: Array<{ file: string; size: number; mtimeMs: number; dir: string }> = []
  let totalBytes = 0
  for (const dirEntry of dirs) {
    if (!dirEntry.isDirectory()) continue
    const dirPath = path.join(root, dirEntry.name)
    let items: fs.Dirent[]
    try { items = await readdir(dirPath, { withFileTypes: true }) } catch { continue }
    let kept = 0
    for (const item of items) {
      if (item.name.startsWith('.work-')) {
        if (!activeSlicers.has(dirEntry.name)) {
          void rm(path.join(dirPath, item.name), { recursive: true, force: true }).catch(() => {})
        }
        continue
      }
      if (!item.isFile()) continue
      const full = path.join(dirPath, item.name)
      try {
        const info = await stat(full)
        if (now - info.mtimeMs > HLS_CACHE_IDLE_TTL_MS && !activeSlicers.has(dirEntry.name)) {
          await rm(full, { force: true }).catch(() => {})
          continue
        }
        kept++
        totalBytes += info.size
        files.push({ file: full, size: info.size, mtimeMs: info.mtimeMs, dir: dirPath })
      } catch { /* ignore */ }
    }
    if (kept === 0 && !activeSlicers.has(dirEntry.name)) {
      void rm(dirPath, { recursive: true, force: true }).catch(() => {})
    }
  }
  const limit = hlsCacheLimitBytes()
  if (totalBytes <= limit) return
  files.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const entry of files) {
    if (totalBytes <= limit) break
    await rm(entry.file, { force: true }).catch(() => {})
    totalBytes -= entry.size
  }
}

export type HlsSegmentResult =
  | { ok: true; file: FileHandle; size: number; mtimeMs: number }
  | { ok: false; status: number; code: string; message: string; retryAfter?: number }

export async function openHlsSegment(options: {
  realFile: string
  fingerprint: string
  size: number
  contentType: string
  digest: string
  segIndex: number
  signal?: AbortSignal
}): Promise<HlsSegmentResult> {
  const startedAt = Date.now()
  const { realFile, fingerprint, size, contentType, digest, segIndex, signal } = options
  if (!Number.isSafeInteger(segIndex) || segIndex < 0) {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'Invalid HLS segment index.' }
  }
  const tools = await checkMediaTools()
  if (!tools.ffmpeg || !tools.ffprobe) {
    return { ok: false, status: 422, code: 'media_unsupported', message: 'ffmpeg/ffprobe is not installed on this Runner.' }
  }
  let probe: MediaProbeResult
  try {
    probe = await probeMediaFile(realFile, fingerprint, size, contentType)
  } catch {
    return { ok: false, status: 422, code: 'media_unsupported', message: 'Media file cannot be decoded.' }
  }
  if (probe.duration <= 0) {
    return { ok: false, status: 422, code: 'media_unsupported', message: 'Media duration could not be determined.' }
  }
  const segmentCount = hlsSegmentCount(probe)
  if (segIndex >= segmentCount) {
    return { ok: false, status: 404, code: 'asset_not_found', message: 'HLS segment index out of range.' }
  }

  const cacheDir = path.join(hlsCacheRoot(), digest)
  const segPath = path.join(cacheDir, `seg-${segIndex}.ts`)

  const tryOpenCached = async (): Promise<HlsSegmentResult | null> => {
    let handle: FileHandle | null = null
    try {
      handle = await open(segPath, fs.constants.O_RDONLY)
      const info = await handle.stat()
      if (!info.isFile() || info.size === 0) {
        await handle.close().catch(() => {})
        return null
      }
      const now = new Date()
      void utimes(segPath, now, now).catch(() => {})
      return { ok: true, file: handle, size: info.size, mtimeMs: info.mtimeMs }
    } catch {
      if (handle) await handle.close().catch(() => {})
      return null
    }
  }

  const hit = await tryOpenCached()
  if (hit) return hit

  if (signal?.aborted) {
    return { ok: false, status: 503, code: 'runner_offline', message: 'Request cancelled.' }
  }

  // Decide whether to attach to an existing slicer window or start a fresh seeked slicer.
  let slicer = activeSlicers.get(digest)
  const inWindow = slicer && !slicer.closed
    && segIndex >= slicer.startIndex
    && segIndex <= slicer.windowEndIndex
    && segIndex <= Math.max(slicer.startIndex, slicer.highestProduced + 2) + 2
  if (!inWindow) {
    slicer = startSlicer(realFile, probe, digest, segIndex, segmentCount)
  } else if (slicer) {
    slicer.lastRequestedAt = Date.now()
    resetSlicerIdleTimer(slicer)
  }

  // Re-check cache right after attaching/starting in case the segment just landed.
  const quickHit = await tryOpenCached()
  if (quickHit) return quickHit

  const waitTimeoutMs = testOverrides?.waitTimeoutMs !== undefined
    ? testOverrides.waitTimeoutMs
    : Math.max(1_000, HLS_WAIT_TIMEOUT_MS - (Date.now() - startedAt))
  try {
    await new Promise<string>((resolve, reject) => {
      const targetSlicer = slicer!
      if (targetSlicer.closed) {
        reject(targetSlicer.failed ?? new HlsSlicerError('HLS slicer closed.', true, 'asset_preparing', 1))
        return
      }
      const waiter = { resolve: (p: string) => { cleanup(); resolve(p) }, reject: (e: Error) => { cleanup(); reject(e) } }
      let set = targetSlicer.waiters.get(segIndex)
      if (!set) targetSlicer.waiters.set(segIndex, (set = new Set()))
      set.add(waiter)

      const timer = setTimeout(() => {
        waiter.reject(new HlsSlicerError('Timed out waiting for HLS segment.', true, 'asset_preparing', 1))
      }, waitTimeoutMs)
      timer.unref?.()

      const onAbort = () => {
        waiter.reject(new Error('Request cancelled.'))
      }
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const bucket = targetSlicer.waiters.get(segIndex)
        if (bucket) {
          bucket.delete(waiter)
          if (!bucket.size) targetSlicer.waiters.delete(segIndex)
        }
      }
      if (signal) {
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  } catch (error) {
    if (signal?.aborted) {
      return { ok: false, status: 503, code: 'runner_offline', message: 'Request cancelled.' }
    }
    const racedHit = await tryOpenCached()
    if (racedHit) return racedHit
    if (error instanceof HlsSlicerError && error.retryable) {
      return {
        ok: false,
        status: 503,
        code: error.code,
        message: error.message,
        retryAfter: error.retryAfter ?? 1,
      }
    }
    const msg = error instanceof Error ? error.message : 'Failed to slice HLS segment.'
    if (/timed out/i.test(msg)) {
      return { ok: false, status: 503, code: 'asset_preparing', message: msg, retryAfter: 1 }
    }
    return { ok: false, status: 422, code: 'media_unsupported', message: msg }
  }

  const ready = await tryOpenCached()
  void evictHlsCacheIfNeeded()
  if (ready) return ready
  return { ok: false, status: 503, code: 'asset_preparing', message: 'HLS segment is not ready yet.', retryAfter: 1 }
}

export function clearMediaHlsCaches(): void {
  probeCache.clear()
  for (const slicer of [...activeSlicers.values()]) killSlicer(slicer)
  activeSlicers.clear()
  disabledHardwareEncoders.clear()
  toolCheckCache = null
  preferredEncoderPromise = null
}
