#!/usr/bin/env node
// Minimal zero-dependency Chrome DevTools Protocol (CDP) launcher using Node 22+ native WebSocket.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function findChromeBinary() {
  const envCandidates = [process.env.CHROME_PATH, process.env.CHROMIUM_PATH].filter(Boolean)
  const platformCandidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser'
          ]

  for (const candidate of [...envCandidates, ...platformCandidates]) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }

  // Fallback: check Playwright browser cache if installed locally
  const pwCache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
  const linuxPwCache = path.join(os.homedir(), '.cache', 'ms-playwright')
  for (const base of [pwCache, linuxPwCache]) {
    if (!fs.existsSync(base)) continue
    const dirs = fs.readdirSync(base).filter((d) => d.startsWith('chromium')).sort().reverse()
    for (const d of dirs) {
      const macBin = path.join(base, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
      const macArmBin = path.join(base, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
      const linuxBin = path.join(base, d, 'chrome-linux', 'chrome')
      for (const b of [macArmBin, macBin, linuxBin]) {
        if (fs.existsSync(b)) return b
      }
    }
  }

  throw new Error('Chrome/Chromium binary not found. Install Chrome or set CHROME_PATH.')
}

export async function launchBrowser({ width = 1280, height = 800, extraArgs = [] } = {}) {
  const chromeBin = findChromeBinary()
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-demo-chrome-'))
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=Translate,BackForwardCache',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    ...extraArgs,
    'about:blank'
  ]

  const child = spawn(chromeBin, args, { stdio: ['ignore', 'ignore', 'pipe'] })

  const wsBrowserUrl = await new Promise((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`Timed out starting Chrome. stderr:\n${stderr}`)), 15000)
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) {
        clearTimeout(timer)
        resolve(m[1])
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited early (${code}). stderr:\n${stderr}`))
    })
  })

  const httpBase = wsBrowserUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '')
  const pagesRes = await fetch(`${httpBase}/json/list`)
  const targets = await pagesRes.json()
  let pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!pageTarget) {
    const created = await fetch(`${httpBase}/json/new?about:blank`, { method: 'PUT' })
    pageTarget = await created.json()
  }
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('Unable to acquire a CDP page target from Chrome.')
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', (err) => reject(new Error(`CDP WebSocket error: ${err.message || err}`)), { once: true })
  })

  let nextId = 1
  const pending = new Map()
  const listeners = new Map()

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(`CDP ${msg.error.message || JSON.stringify(msg.error)}`))
      else resolve(msg.result)
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) {
        try {
          fn(msg.params)
        } catch {
          // Ignore listener errors
        }
      }
    }
  })

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  function on(method, fn) {
    if (!listeners.has(method)) listeners.set(method, new Set())
    listeners.get(method).add(fn)
    return () => listeners.get(method)?.delete(fn)
  }

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS evaluation failed')
    }
    return res.result?.value
  }

  async function close() {
    try {
      ws.close()
    } catch {
      // Ignore
    }
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore
    }
    await new Promise((r) => setTimeout(r, 120))
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true })
    } catch {
      // Ignore
    }
  }

  return { send, on, evaluate, close }
}
