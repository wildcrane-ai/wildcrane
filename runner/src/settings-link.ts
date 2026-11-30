import { serveLocalAsset } from './local-assets'
// The web app's "Install locally" link: a fixed loopback port that opens this computer's local
// settings and redirects there. Only its own Host is answered, so a rebound DNS name can't reach
// it; when the port is taken nothing listens and the link stays dead.

import http from 'node:http'

export const SETTINGS_LINK_PORT = 47821
export function serveSettingsLink(open: () => Promise<{ url: string }>, port = SETTINGS_LINK_PORT): http.Server {
  const server = http.createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    const address = server.address()
    const host = `127.0.0.1:${typeof address === 'object' && address ? address.port : port}`
    if (req.headers.host !== host) return void res.writeHead(403).end()
    let url: URL
    try { url = new URL(req.url ?? '/', `http://${host}`) }
    catch { return void res.writeHead(400).end() }
    const asset = /^\/v1\/task-assets\/([a-f0-9]{48})$/.exec(url.pathname)
    const ticket = url.searchParams.get('ticket')
    if (asset && ticket) {
      try { await serveLocalAsset(req,res,asset[1]!,ticket) }
      catch { if (res.headersSent) res.destroy(); else res.writeHead(503).end() }
      return
    }
    if (req.method !== 'GET' || req.url !== '/settings') return void res.writeHead(404).end()
    try {
      res.writeHead(302, { location: (await open()).url }).end()
    } catch {
      res.writeHead(503).end()
    }
  })
  server.on('error', () => server.close())
  server.listen(port, '127.0.0.1')
  server.unref()
  return server
}
