import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const browserEnvironment = new URL('../../cli/scripts/mockup-environment/', import.meta.url)
const burn = fileURLToPath(new URL('../../shared/skills/video-overlay-burn-in/scripts/burn-in.mjs', import.meta.url))
const has = (tool: string) => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status === 0

test('burn-in preserves the source frames when an overlay changes after the last frame', (t) => {
  if (!has('ffmpeg') || !has('ffprobe')) return t.skip('needs ffmpeg and ffprobe')
  try {
    createRequire(browserEnvironment).resolve('playwright')
  } catch {
    return t.skip('needs the CLI mockup environment')
  }

  const work = mkdtempSync(join(tmpdir(), 'overlay-burn-in-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const source = join(work, 'source.mp4')
  const overlay = join(work, 'overlay.html')
  const output = join(work, 'output.mp4')
  execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=64x64:r=5:d=2',
    '-c:v', 'libx264', source,
  ])
  writeFileSync(overlay, '<div data-overlay-start="0.2" data-overlay-end="1.9" style="background:red">Caption</div>')
  const result = spawnSync(process.execPath, [burn, '--video', source, '--overlay', overlay, '--output', output], {
    cwd: fileURLToPath(browserEnvironment), encoding: 'utf8', timeout: 30_000,
  })
  if (result.status !== 0 && result.stderr?.includes("Executable doesn't exist")) {
    return t.skip('needs Playwright Chromium')
  }
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)

  const timeline = (video: string) => {
    const { frames } = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time,duration_time', '-of', 'json', video,
    ], { encoding: 'utf8' }))
    return frames.map(({ pts_time, duration_time }: { pts_time: string, duration_time: string }) => [pts_time, duration_time])
  }
  assert.deepEqual(timeline(output), timeline(source))
})
