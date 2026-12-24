#!/usr/bin/env node
// Scripted browser capture: drives real web UI via CDP with natural cursor motion,
// records synchronized 60 Hz events.jsonl, and encodes a crisp Retina 60 fps raw/screen.mp4.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchBrowser } from './cdp.mjs'
import { readYamlFile } from './yaml.mjs'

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)))
}

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
}

function modifierBitmask(mods = []) {
  let mask = 0
  for (const m of mods) {
    const k = String(m).toLowerCase()
    if (k === 'alt' || k === 'option') mask |= 1
    else if (k === 'control' || k === 'ctrl') mask |= 2
    else if (k === 'meta' || k === 'command' || k === 'cmd') mask |= 4
    else if (k === 'shift') mask |= 8
  }
  return mask
}

function formatKeyLabel(key, modifiers = []) {
  const sym = {
    meta: '⌘',
    command: '⌘',
    cmd: '⌘',
    shift: '⇧',
    alt: '⌥',
    option: '⌥',
    control: '⌃',
    ctrl: '⌃'
  }
  const keyMap = {
    Enter: '↵',
    Escape: 'Esc',
    Tab: 'Tab',
    Backspace: '⌫',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    ' ': 'Space'
  }
  const parts = modifiers.map((m) => sym[String(m).toLowerCase()] || m)
  const k = keyMap[key] || (key.length === 1 ? key.toUpperCase() : key)
  parts.push(k)
  return parts.join(' ')
}

function keyCodeFor(key) {
  const map = {
    Enter: { code: 'Enter', windowsVirtualKeyCode: 13 },
    Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
    Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
    Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
    ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    ' ': { code: 'Space', windowsVirtualKeyCode: 32 }
  }
  if (map[key]) return map[key]
  if (key.length === 1) {
    const upper = key.toUpperCase()
    return { code: /[A-Z]/.test(upper) ? `Key${upper}` : `Digit${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) }
  }
  return { code: key, windowsVirtualKeyCode: 0 }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.script || !args.out) {
    process.stderr.write('Usage: node scripts/record-web.mjs --script <script.yaml> --out <raw-dir>\n')
    process.exit(1)
  }

  const scriptPath = path.resolve(args.script)
  const outDir = path.resolve(args.out)
  const spec = readYamlFile(scriptPath)
  if (!spec || !spec.url) throw new Error('script.yaml requires a top-level "url".')

  fs.mkdirSync(outDir, { recursive: true })
  const framesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-demo-frames-'))

  const vpW = Number(spec.viewport?.width || 1280)
  const vpH = Number(spec.viewport?.height || 800)
  const dpr = Number(spec.viewport?.deviceScaleFactor || 2)
  const isMobile = Boolean(spec.viewport?.mobile)
  const fps = Number(spec.fps || 60)
  const captureFormat = spec.captureFormat === 'png' ? 'png' : 'jpeg'
  const captureQuality = Number(spec.captureQuality ?? 96)
  const hideNativeCursor = spec.hideNativeCursor !== false

  const browser = await launchBrowser({ width: vpW, height: vpH })
  const events = []
  const markers = []
  const blurRegions = []
  const spotlights = []
  const loupes = []
  const frames = []

  let t0 = 0
  const nowSec = () => (performance.now() - t0) / 1000
  let curX = vpW * 0.5
  let curY = vpH * 0.5
  let curCursor = 'default'

  function logEvent(ev) {
    events.push({ t: Number(nowSec().toFixed(4)), ...ev })
  }

  try {
    await browser.send('Page.enable')
    await browser.send('Runtime.enable')
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: vpW,
      height: vpH,
      deviceScaleFactor: dpr,
      mobile: isMobile
    })

    if (hideNativeCursor) {
      await browser.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            const style = document.createElement('style');
            style.textContent = '* { cursor: none !important; }';
            (document.head || document.documentElement).appendChild(style);
          })();
        `
      })
    }

    const loadDone = new Promise((resolve) => {
      const off = browser.on('Page.loadEventFired', () => {
        off()
        resolve()
      })
      setTimeout(resolve, 12000)
    })
    await browser.send('Page.navigate', { url: spec.url })
    await loadDone
    await sleep(Number(spec.initialWaitMs ?? 500))

    // Start CDP screencast with async disk writes so high-DPI frames never stall input pacing
    let frameIndex = 0
    const pendingWrites = []
    const ext = captureFormat === 'png' ? 'png' : 'jpg'
    browser.on('Page.screencastFrame', (params) => {
      const ts = nowSec()
      browser.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
      if (t0 === 0 || ts < 0) return
      const file = path.join(framesDir, `f_${String(frameIndex++).padStart(6, '0')}.${ext}`)
      frames.push({ file, t: ts })
      pendingWrites.push(fs.promises.writeFile(file, Buffer.from(params.data, 'base64')))
    })

    t0 = performance.now()
    // Capture guaranteed initial frame at t=0
    const initialShot = await browser.send('Page.captureScreenshot', {
      format: captureFormat,
      ...(captureFormat === 'jpeg' ? { quality: captureQuality } : {})
    })
    const f0 = path.join(framesDir, `f_${String(frameIndex++).padStart(6, '0')}.${ext}`)
    fs.writeFileSync(f0, Buffer.from(initialShot.data, 'base64'))
    frames.push({ file: f0, t: 0 })

    await browser.send('Page.startScreencast', {
      format: captureFormat,
      ...(captureFormat === 'jpeg' ? { quality: captureQuality } : {}),
      maxWidth: Math.round(vpW * dpr),
      maxHeight: Math.round(vpH * dpr),
      everyNthFrame: 1
    })

    logEvent({ type: 'move', x: curX / vpW, y: curY / vpH, cursor: curCursor })

    async function resolveTarget(step) {
      if (step.selector) {
        const box = await browser.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return null;
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          let kind = 'default';
          if (el.matches('a, button, [role="button"], summary, select, label') || style.cursor === 'pointer') kind = 'pointer';
          else if (el.matches('input, textarea, [contenteditable="true"]') || style.cursor === 'text') kind = 'text';
          return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5, left: r.left, top: r.top, width: r.width, height: r.height, kind };
        })()`)
        if (!box) throw new Error(`Selector not found: ${step.selector}`)
        return box
      }
      const tx = typeof step.x === 'number' ? (step.x <= 1 ? step.x * vpW : step.x) : curX
      const ty = typeof step.y === 'number' ? (step.y <= 1 ? step.y * vpH : step.y) : curY
      return { x: tx, y: ty, left: tx - 24, top: ty - 16, width: 48, height: 32, kind: step.cursor || 'default' }
    }

    async function moveSmooth(targetX, targetY, durationMs = 420, endCursor = 'default') {
      const startX = curX
      const startY = curY
      const dist = Math.hypot(targetX - startX, targetY - startY)
      const dur = Math.max(120, durationMs || Math.min(680, Math.max(220, dist * 0.75)))
      const stepsCount = Math.max(8, Math.round((dur / 1000) * 60))
      // Subtle human arc perpendicular to travel vector
      const midX = (startX + targetX) * 0.5 + (targetY - startY) * 0.06
      const midY = (startY + targetY) * 0.5 - (targetX - startX) * 0.06

      const moveStart = performance.now()
      for (let i = 1; i <= stepsCount; i++) {
        const u = easeInOut(i / stepsCount)
        const inv = 1 - u
        const nx = inv * inv * startX + 2 * inv * u * midX + u * u * targetX
        const ny = inv * inv * startY + 2 * inv * u * midY + u * u * targetY
        curX = nx
        curY = ny
        curCursor = i > stepsCount * 0.7 ? endCursor : 'default'
        await browser.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: nx,
          y: ny,
          button: 'none',
          buttons: 0
        })
        logEvent({ type: 'move', x: nx / vpW, y: ny / vpH, cursor: curCursor })
        const targetMs = (dur * i) / stepsCount
        const remain = targetMs - (performance.now() - moveStart)
        if (remain > 1) await sleep(remain)
      }
    }

    for (const step of spec.steps || []) {
      const action = step.action
      if (action === 'wait') {
        await sleep(Number(step.ms ?? 600))
      } else if (action === 'goto') {
        await browser.send('Page.navigate', { url: step.url })
        await sleep(Number(step.waitMs ?? 800))
      } else if (action === 'waitForSelector') {
        const timeoutMs = Number(step.timeoutMs ?? 8000)
        const startWait = Date.now()
        while (Date.now() - startWait < timeoutMs) {
          const found = await browser.evaluate(`Boolean(document.querySelector(${JSON.stringify(step.selector)}))`)
          if (found) break
          await sleep(120)
        }
      } else if (action === 'move' || action === 'hover') {
        const box = await resolveTarget(step)
        await moveSmooth(box.x, box.y, step.durationMs, box.kind)
        if (step.waitMs) await sleep(Number(step.waitMs))
      } else if (action === 'click' || action === 'dblclick') {
        const box = await resolveTarget(step)
        await moveSmooth(box.x, box.y, step.durationMs, box.kind)
        const count = action === 'dblclick' ? 2 : 1
        for (let c = 1; c <= count; c++) {
          await browser.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: box.x,
            y: box.y,
            button: 'left',
            buttons: 1,
            clickCount: c
          })
          logEvent({
            type: 'down',
            x: box.x / vpW,
            y: box.y / vpH,
            cursor: box.kind,
            label: step.label || '',
            targetRect: {
              x: box.left / vpW,
              y: box.top / vpH,
              w: box.width / vpW,
              h: box.height / vpH
            }
          })
          await sleep(75)
          await browser.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: box.x,
            y: box.y,
            button: 'left',
            buttons: 0,
            clickCount: c
          })
          logEvent({ type: 'up', x: box.x / vpW, y: box.y / vpH, cursor: box.kind })
          if (c < count) await sleep(80)
        }
        if (step.waitMs) await sleep(Number(step.waitMs))
      } else if (action === 'type') {
        if (step.selector) {
          const box = await resolveTarget(step)
          await moveSmooth(box.x, box.y, step.durationMs, 'text')
          await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 })
          logEvent({ type: 'down', x: box.x / vpW, y: box.y / vpH, cursor: 'text', label: step.label || 'Focus input' })
          await sleep(60)
          await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1 })
          logEvent({ type: 'up', x: box.x / vpW, y: box.y / vpH, cursor: 'text' })
          await sleep(90)
        }
        const text = String(step.text || '')
        const delayMs = Number(step.delayMs ?? 52)
        for (const ch of text) {
          await browser.send('Input.insertText', { text: ch })
          logEvent({ type: 'char', key: ch, x: curX / vpW, y: curY / vpH })
          await sleep(delayMs)
        }
        if (step.waitMs) await sleep(Number(step.waitMs))
      } else if (action === 'press') {
        const key = String(step.key || 'Enter')
        const modifiers = Array.isArray(step.modifiers) ? step.modifiers : []
        const bitmask = modifierBitmask(modifiers)
        const { code, windowsVirtualKeyCode } = keyCodeFor(key)
        await browser.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code,
          windowsVirtualKeyCode,
          modifiers: bitmask,
          text: key.length === 1 && bitmask === 0 ? key : ''
        })
        logEvent({
          type: 'key',
          key,
          modifiers,
          label: step.label || formatKeyLabel(key, modifiers),
          x: curX / vpW,
          y: curY / vpH
        })
        await sleep(65)
        await browser.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code,
          windowsVirtualKeyCode,
          modifiers: bitmask
        })
        if (step.waitMs) await sleep(Number(step.waitMs))
      } else if (action === 'scroll') {
        const dx = Number(step.deltaX || 0)
        const dy = Number(step.deltaY || 360)
        const dur = Math.max(120, Number(step.durationMs || 650))
        const slices = Math.max(12, Math.round((dur / 1000) * 60))
        const scrollStart = performance.now()
        let prevEase = 0
        for (let i = 1; i <= slices; i++) {
          const curEase = easeInOut(i / slices)
          const frac = curEase - prevEase
          prevEase = curEase
          await browser.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: curX,
            y: curY,
            deltaX: dx * frac,
            deltaY: dy * frac
          })
          const targetMs = (dur * i) / slices
          const remain = targetMs - (performance.now() - scrollStart)
          if (remain > 1) await sleep(remain)
        }
        if (step.waitMs) await sleep(Number(step.waitMs))
      } else if (action === 'blurSelector') {
        const rect = await browser.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left / ${vpW}, y: r.top / ${vpH}, w: r.width / ${vpW}, h: r.height / ${vpH} };
        })()`)
        if (rect) {
          blurRegions.push({
            ...rect,
            start: step.start ?? 0,
            end: step.end ?? null,
            radius: Number(step.radius ?? 16)
          })
        }
      } else if (action === 'spotlightSelector') {
        const rect = await browser.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return null;
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.left / ${vpW}, y: r.top / ${vpH}, w: r.width / ${vpW}, h: r.height / ${vpH} };
        })()`)
        if (rect) {
          const tNow = Number(nowSec().toFixed(3))
          spotlights.push({
            ...rect,
            start: tNow,
            end: Number((tNow + Number(step.duration ?? 2.2)).toFixed(3)),
            dim: Number(step.dim ?? 0.55)
          })
        }
        if (step.waitMs) await sleep(Number(step.waitMs))
      } else if (action === 'loupeSelector') {
        const rect = await browser.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return null;
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: (r.left + r.width * 0.5) / ${vpW}, y: (r.top + r.height * 0.5) / ${vpH} };
        })()`)
        if (rect) {
          const tNow = Number(nowSec().toFixed(3))
          loupes.push({
            x: Number(rect.x.toFixed(4)),
            y: Number(rect.y.toFixed(4)),
            start: tNow,
            end: Number((tNow + Number(step.duration ?? 2.4)).toFixed(3)),
            radius: Number(step.radius ?? 0.14),
            scale: Number(step.scale ?? 2.2),
            label: step.label || 'Detail'
          })
        }
        if (step.waitMs) await sleep(Number(step.waitMs))
      } else if (action === 'marker') {
        markers.push({
          t: Number(nowSec().toFixed(3)),
          label: step.label || 'Highlight',
          scale: Number(step.scale || 1.75),
          x: curX / vpW,
          y: curY / vpH
        })
      } else if (action === 'eval') {
        await browser.evaluate(String(step.expression || ''))
      }
    }

    // Hold tail frame briefly so ending settles cleanly
    await sleep(Number(spec.tailWaitMs ?? 450))
    const finalShot = await browser.send('Page.captureScreenshot', {
      format: captureFormat,
      ...(captureFormat === 'jpeg' ? { quality: captureQuality } : {})
    })
    const endT = nowSec()
    const fEnd = path.join(framesDir, `f_${String(frameIndex++).padStart(6, '0')}.${ext}`)
    fs.writeFileSync(fEnd, Buffer.from(finalShot.data, 'base64'))
    frames.push({ file: fEnd, t: endT })

    await browser.send('Page.stopScreencast')
    await Promise.all(pendingWrites)

    // Encode variable-timestamp screencast frames into a constant-FPS Retina MP4 with short GOP for crisp scrubbing
    frames.sort((a, b) => a.t - b.t)
    const concatPath = path.join(framesDir, 'frames.ffconcat')
    const lines = ['ffconcat version 1.0']
    for (let i = 0; i < frames.length; i++) {
      const cur = frames[i]
      const nextT = i + 1 < frames.length ? frames[i + 1].t : endT + 1 / fps
      const dur = Math.max(1 / (fps * 2), nextT - cur.t)
      lines.push(`file '${cur.file.replaceAll("'", "'\\''")}'`)
      lines.push(`duration ${dur.toFixed(6)}`)
    }
    lines.push(`file '${frames[frames.length - 1].file.replaceAll("'", "'\\''")}'`)
    fs.writeFileSync(concatPath, lines.join('\n') + '\n')

    const screenOut = path.join(outDir, 'screen.mp4')
    const gop = String(Math.max(15, Math.round(fps / 2)))
    const ff = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatPath,
        '-vf',
        `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2`,
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '16',
        '-g',
        gop,
        '-keyint_min',
        gop,
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        screenOut
      ],
      { encoding: 'utf8' }
    )
    if (ff.status !== 0) {
      throw new Error(`ffmpeg failed encoding screen.mp4:\n${ff.stderr}`)
    }

    const eventsOut = path.join(outDir, 'events.jsonl')
    fs.writeFileSync(eventsOut, events.map((e) => JSON.stringify(e)).join('\n') + '\n')

    const captureMeta = {
      source: 'web',
      url: spec.url,
      video: 'screen.mp4',
      events: 'events.jsonl',
      width: Math.round(vpW * dpr),
      height: Math.round(vpH * dpr),
      viewport: { width: vpW, height: vpH, deviceScaleFactor: dpr, mobile: isMobile },
      mobile: isMobile,
      fps,
      duration: Number(endT.toFixed(3)),
      hideNativeCursor,
      hasAudio: false,
      markers,
      blurRegions,
      spotlights,
      loupes
    }
    fs.writeFileSync(path.join(outDir, 'capture.json'), JSON.stringify(captureMeta, null, 2) + '\n')

    process.stdout.write(
      `Captured ${captureMeta.width}x${captureMeta.height} @ ${fps}fps (${captureMeta.duration}s, ${events.length} events, ${frames.length} raw frames) -> ${outDir}\n`
    )
  } finally {
    await browser.close()
    fs.rmSync(framesDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  process.stderr.write(`record-web error: ${err.message}\n`)
  process.exit(1)
})
