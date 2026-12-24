// Fixed loopback link (127.0.0.1:47821) that opens local settings and redirects there.
// Enforces Host whitelist against DNS rebinding and retries bounded backoff on transient EADDRINUSE.

import http from 'node:http'

export const SETTINGS_LINK_PORT = 47821
const DEFAULT_RETRY_DELAYS_MS = [100, 200, 400, 800, 1500, 3000] as const

export interface SettingsLinkHandle {
  readonly server: http.Server
  close(): Promise<void>
}

export function serveSettingsLink(
  open: () => Promise<{ url: string }>,
  port = SETTINGS_LINK_PORT,
  retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
): SettingsLinkHandle {
  let closed = false
  let attempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let closing: Promise<void> | null = null

  const server = http.createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    const address = server.address()
    const host = `127.0.0.1:${typeof address === 'object' && address ? address.port : port}`
    if (req.headers.host !== host) return void res.writeHead(403).end()
    const rawUrl = req.url ?? ''
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) {
      return void res.writeHead(400).end()
    }
    let parsed: URL
    try {
      parsed = new URL(rawUrl, `http://${host}`)
    } catch {
      return void res.writeHead(400).end()
    }
    if (parsed.host !== host) return void res.writeHead(400).end()
    if (req.method !== 'GET' || parsed.pathname !== '/settings') return void res.writeHead(404).end()
    try {
      res.writeHead(302, { location: (await open()).url }).end()
    } catch {
      res.writeHead(503).end()
    }
  })

  const bind = () => {
    if (closed) return
    server.listen(port, '127.0.0.1')
    server.unref()
  }

  server.on('listening', () => {
    if (closed) {
      server.closeAllConnections()
      server.close()
      return
    }
    attempt = 0
  })

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (closed) return
    if (error.code === 'EADDRINUSE' && !server.listening && attempt < retryDelaysMs.length) {
      const delay = retryDelaysMs[attempt++]!
      retryTimer = setTimeout(() => {
        retryTimer = null
        bind()
      }, delay)
      retryTimer.unref()
      return
    }
    console.error(`runner: settings link failed to bind 127.0.0.1:${port} (${error.code ?? error.message}); giving up`)
    if (server.listening) server.close()
  })

  bind()

  return {
    server,
    close(): Promise<void> {
      if (closing) return closing
      closed = true
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      server.closeAllConnections()
      if (!server.listening) {
        closing = Promise.resolve()
        return closing
      }
      closing = new Promise<void>((resolve) => server.close(() => resolve()))
      return closing
    },
  }
}
