import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import {
  clearMediaHlsCaches,
  openHlsSegment,
  setMediaHlsTestOverrides,
  type MediaProbeResult,
} from '../src/media-hls'

interface FakeChild extends EventEmitter {
  stderr: PassThrough
  killed: boolean
  kill: () => boolean
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stderr = new PassThrough()
  child.killed = false
  child.kill = () => {
    child.killed = true
    return true
  }
  return child
}

const FAKE_PROBE: MediaProbeResult = {
  kind: 'video',
  duration: 120,
  size: 1024 * 1024,
  bitrate: 2_000_000,
  width: 1920,
  height: 1080,
  codec: { video: 'hevc', audio: 'aac' },
  pixFmt: 'yuv420p',
  formatNames: ['mov', 'mp4'],
  nativeCompatible: false,
  uncompressedAudio: false,
}

function workDirFromArgs(args: string[]): string {
  const idx = args.indexOf('-hls_segment_filename')
  assert.ok(idx >= 0 && args[idx + 1], 'expected -hls_segment_filename in ffmpeg args')
  return path.dirname(args[idx + 1]!)
}

test('media-hls atomically claims cold-start slicer, returns retryable 503 on seek/eviction, and prevents hardware-to-software fallback reentry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wildcrane-hls-race-'))
  const cacheDir = path.join(root, 'hls-cache')
  const mediaFile = path.join(root, 'video.mov')
  fs.writeFileSync(mediaFile, 'fake-media')

  try {
    // 1. Cold-start concurrent requests for seg-0 and seg-1 must spawn only ONE ffmpeg process.
    clearMediaHlsCaches()
    let encoderRelease!: () => void
    const encoderGate = new Promise<void>(resolve => { encoderRelease = resolve })
    let encoderCalled!: () => void
    const encoderStarted = new Promise<void>(resolve => { encoderCalled = resolve })
    let probeCalls = 0
    let bothProbed!: () => void
    const bothProbedReady = new Promise<void>(resolve => { bothProbed = resolve })
    const spawns: Array<{ args: string[]; child: FakeChild }> = []

    setMediaHlsTestOverrides({
      ffmpegAvailable: true,
      cacheDir,
      probe: async () => {
        probeCalls++
        if (probeCalls === 2) bothProbed()
        return FAKE_PROBE
      },
      detectHardwareEncoder: async () => {
        encoderCalled()
        await encoderGate
        return null
      },
      spawnFfmpeg: (args) => {
        const child = makeFakeChild()
        spawns.push({ args, child })
        const workDir = workDirFromArgs(args)
        setTimeout(() => {
          fs.writeFileSync(path.join(workDir, 'seg-0.ts'), Buffer.from('SEG0'))
          fs.writeFileSync(path.join(workDir, 'seg-1.ts'), Buffer.from('SEG1'))
          child.emit('close', 0)
        }, 10)
        return child as unknown as ChildProcess
      },
    })

    const digest1 = 'a'.repeat(64)
    const req0 = openHlsSegment({ realFile: mediaFile, fingerprint: 'fp1', size: 1024, contentType: 'video/quicktime', digest: digest1, segIndex: 0 })
    const req1 = openHlsSegment({ realFile: mediaFile, fingerprint: 'fp1', size: 1024, contentType: 'video/quicktime', digest: digest1, segIndex: 1 })
    await Promise.all([bothProbedReady, encoderStarted])
    // Allow req1 to finish its post-probe cache check and register its waiter before releasing ffmpeg.
    await new Promise(resolve => setTimeout(resolve, 20))
    encoderRelease()

    const [res0, res1] = await Promise.all([req0, req1])
    assert.equal(spawns.length, 1, 'concurrent cold-start requests must not spawn orphan ffmpeg processes')
    assert.equal(res0.ok, true, JSON.stringify(res0))
    assert.equal(res1.ok, true, JSON.stringify(res1))
    if (res0.ok) await res0.file.close()
    if (res1.ok) await res1.file.close()

    // 2. Seek outside window aborts the previous slicer with retryable 503 (never fatal 422).
    clearMediaHlsCaches()
    spawns.length = 0
    let firstSpawned!: () => void
    const firstSpawnedReady = new Promise<void>(resolve => { firstSpawned = resolve })
    setMediaHlsTestOverrides({
      ffmpegAvailable: true,
      cacheDir,
      probe: async () => FAKE_PROBE,
      detectHardwareEncoder: async () => null,
      spawnFfmpeg: (args) => {
        const child = makeFakeChild()
        spawns.push({ args, child })
        const startIdx = Number(args[args.indexOf('-start_number') + 1])
        if (startIdx === 0) firstSpawned()
        if (startIdx === 20) {
          const workDir = workDirFromArgs(args)
          setTimeout(() => {
            fs.writeFileSync(path.join(workDir, 'seg-20.ts'), Buffer.from('SEG20'))
            child.emit('close', 0)
          }, 10)
        }
        return child as unknown as ChildProcess
      },
    })

    const digest2 = 'b'.repeat(64)
    const waitingBeforeSeek = openHlsSegment({ realFile: mediaFile, fingerprint: 'fp2', size: 1024, contentType: 'video/quicktime', digest: digest2, segIndex: 0 })
    await firstSpawnedReady
    const seekReq = openHlsSegment({ realFile: mediaFile, fingerprint: 'fp2', size: 1024, contentType: 'video/quicktime', digest: digest2, segIndex: 20 })

    const [abortedBySeek, seekRes] = await Promise.all([waitingBeforeSeek, seekReq])
    assert.equal(abortedBySeek.ok, false)
    if (!abortedBySeek.ok) {
      assert.equal(abortedBySeek.status, 503)
      assert.equal(abortedBySeek.code, 'asset_preparing')
      assert.ok((abortedBySeek.retryAfter ?? 0) >= 1)
    }
    assert.equal(seekRes.ok, true, JSON.stringify(seekRes))
    if (seekRes.ok) await seekRes.file.close()

    // 3. Eviction by concurrent playback (3rd video exceeds MAX_CONCURRENT_SLICERS=2) returns retryable 503.
    clearMediaHlsCaches()
    spawns.length = 0
    let spawnedV1!: () => void
    const v1Ready = new Promise<void>(resolve => { spawnedV1 = resolve })
    let spawnedV2!: () => void
    const v2Ready = new Promise<void>(resolve => { spawnedV2 = resolve })
    setMediaHlsTestOverrides({
      ffmpegAvailable: true,
      cacheDir,
      probe: async () => FAKE_PROBE,
      detectHardwareEncoder: async () => null,
      spawnFfmpeg: (args) => {
        const child = makeFakeChild()
        spawns.push({ args, child })
        const workDir = workDirFromArgs(args)
        if (workDir.includes('c'.repeat(64))) spawnedV1()
        if (workDir.includes('d'.repeat(64))) spawnedV2()
        if (workDir.includes('e'.repeat(64))) {
          setTimeout(() => {
            fs.writeFileSync(path.join(workDir, 'seg-0.ts'), Buffer.from('SEGE'))
            child.emit('close', 0)
          }, 10)
        }
        return child as unknown as ChildProcess
      },
    })

    const v1 = openHlsSegment({ realFile: mediaFile, fingerprint: 'fp-c', size: 1024, contentType: 'video/quicktime', digest: 'c'.repeat(64), segIndex: 0 })
    await v1Ready
    await new Promise(resolve => setTimeout(resolve, 5))
    const ac2 = new AbortController()
    const v2 = openHlsSegment({ realFile: mediaFile, fingerprint: 'fp-d', size: 1024, contentType: 'video/quicktime', digest: 'd'.repeat(64), segIndex: 0, signal: ac2.signal })
    await v2Ready
    const v3 = openHlsSegment({ realFile: mediaFile, fingerprint: 'fp-e', size: 1024, contentType: 'video/quicktime', digest: 'e'.repeat(64), segIndex: 0 })

    const [evicted, third] = await Promise.all([v1, v3])
    ac2.abort()
    await v2
    assert.equal(evicted.ok, false)
    if (!evicted.ok) {
      assert.equal(evicted.status, 503)
      assert.equal(evicted.code, 'asset_preparing')
    }
    assert.equal(third.ok, true, JSON.stringify(third))
    if (third.ok) await third.file.close()

    // 4. Hardware encoder firing BOTH error and close must fall back to software exactly once without killing fallback.
    clearMediaHlsCaches()
    spawns.length = 0
    setMediaHlsTestOverrides({
      ffmpegAvailable: true,
      cacheDir,
      probe: async () => FAKE_PROBE,
      detectHardwareEncoder: async () => 'h264_videotoolbox',
      spawnFfmpeg: (args) => {
        const child = makeFakeChild()
        spawns.push({ args, child })
        const encoder = args[args.indexOf('-c:v') + 1]
        if (encoder === 'h264_videotoolbox') {
          setTimeout(() => {
            child.emit('error', new Error('videotoolbox failed'))
            child.emit('close', 1)
          }, 10)
        } else {
          const workDir = workDirFromArgs(args)
          setTimeout(() => {
            fs.writeFileSync(path.join(workDir, 'seg-0.ts'), Buffer.from('SW-SEG0'))
            child.emit('close', 0)
          }, 15)
        }
        return child as unknown as ChildProcess
      },
    })

    const fallbackRes = await openHlsSegment({ realFile: mediaFile, fingerprint: 'fp-f', size: 1024, contentType: 'video/quicktime', digest: 'f'.repeat(64), segIndex: 0 })
    assert.equal(spawns.length, 2, 'must spawn hardware encoder once and software fallback once')
    assert.equal(spawns[0]!.args[spawns[0]!.args.indexOf('-c:v') + 1], 'h264_videotoolbox')
    assert.equal(spawns[1]!.args[spawns[1]!.args.indexOf('-c:v') + 1], 'libx264')
    assert.equal(fallbackRes.ok, true, JSON.stringify(fallbackRes))
    if (fallbackRes.ok) {
      const content = await fallbackRes.file.readFile('utf8')
      await fallbackRes.file.close()
      assert.equal(content, 'SW-SEG0')
    }
  } finally {
    setMediaHlsTestOverrides(null)
    clearMediaHlsCaches()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
