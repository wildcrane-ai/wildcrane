// Lifecycle manager for Runner's private LAN / Tailscale HTTPS direct gateway (#2138).
// Fetches Cloud direct config, provisions/renews local ECDSA P-256 cert via CSR, serves HTTPS on 47823,
// and reports private RFC1918 & Tailscale IP changes to Cloud.

import type https from 'node:https'

import { readSession } from '../../cli/src/lib/cloud/session'
import { GATEWAY_DIRECT_PORT } from '../../shared/gateway-protocol'
import * as api from './api'
import {
  createDirectCsrPem,
  isDirectCertUsable,
  loadOrCreateDirectKeyPem,
  loadStoredDirectTls,
  saveStoredDirectTls,
} from './direct-cert'
import { detectDirectNetworks } from './direct-network'
import { serveDirectHttpsGateway, updateDirectHttpsGatewayCert } from './file-gateway'

const NETWORK_POLL_MS = 15_000
const CERT_CHECK_MS = 6 * 60 * 60 * 1000
const REPORT_HEARTBEAT_MS = 5 * 60 * 1000
const INIT_RETRY_MS = 5 * 60 * 1000
const RECONNECT_REPORT_DEBOUNCE_MS = 150

export interface DirectGatewayHandle {
  notifyTunnelConnected(): void
  close(): void
}

function closeHttpsServer(target: https.Server | null): void {
  if (!target) return
  try {
    target.closeAllConnections?.()
  } catch {
    // ignore
  }
  try {
    target.close()
  } catch {
    // ignore
  }
}

export function startDirectGateway(machineId: string): DirectGatewayHandle {
  let closed = false
  let server: https.Server | null = null
  let serverPending = false
  let serverPort = GATEWAY_DIRECT_PORT
  let config: { slug: string; domain: string; domains: string[]; port: number } | null = null
  let activeKeyPem: string | null = null
  let activeCertPem: string | null = null
  let lastReportedKey = ''
  let lastReportedAt = 0
  let syncing = false
  let reportAgain = false
  let reportAgainForce = false
  let certInFlight = false
  let initTimer: ReturnType<typeof setTimeout> | null = null
  let networkTimer: ReturnType<typeof setInterval> | null = null
  let certTimer: ReturnType<typeof setInterval> | null = null
  let reconnectReportTimer: ReturnType<typeof setTimeout> | null = null

  const configuredPort = () => {
    const envPort = Number(process.env.WILDCRANE_DIRECT_PORT)
    if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) return envPort
    return config?.port ?? GATEWAY_DIRECT_PORT
  }

  const ensureServer = (keyPem: string, certPem: string): boolean => {
    if (closed || !config) return false
    const port = configuredPort()
    if (server && server.listening) {
      try {
        updateDirectHttpsGatewayCert(server, keyPem, certPem)
        return true
      } catch {
        closeHttpsServer(server)
        server = null
        serverPending = false
      }
    } else if (server && serverPending) {
      return true
    } else if (server) {
      closeHttpsServer(server)
      server = null
      serverPending = false
    }
    try {
      serverPort = port
      serverPending = true
      const next = serveDirectHttpsGateway({
        port,
        slug: config.slug,
        directDomain: config.domain,
        keyPem,
        certPem,
        onFatalError: () => {
          if (server === next) {
            server = null
            serverPending = false
            void reportNetworks(false)
          }
        },
      })
      next.once('listening', () => {
        if (server !== next) return
        serverPending = false
        void reportNetworks(true)
      })
      next.once('close', () => {
        if (server === next) {
          server = null
          serverPending = false
        }
      })
      server = next
      return true
    } catch {
      serverPending = false
      return false
    }
  }

  const reportNetworks = async (force = false): Promise<void> => {
    if (closed || !config) return
    if (syncing) {
      reportAgain = true
      if (force) reportAgainForce = true
      return
    }
    syncing = true
    try {
      const detected = detectDirectNetworks()
      const tlsReady = Boolean(server?.listening && activeKeyPem && activeCertPem)
      const port = serverPort || configuredPort()
      const key = `${detected.lanIp ?? ''}|${detected.tailscaleIp ?? ''}|${tlsReady ? '1' : '0'}|${port}`
      const now = Date.now()
      if (!force && key === lastReportedKey && now - lastReportedAt < REPORT_HEARTBEAT_MS) return
      const res = await api.reportDirectNetwork({
        machineId,
        lanIp: detected.lanIp,
        tailscaleIp: detected.tailscaleIp,
        tlsReady,
        port,
      })
      if (res.ok && res.value.synced) {
        lastReportedKey = key
        lastReportedAt = now
      }
    } catch {
      // Retry on next network poll.
    } finally {
      syncing = false
      if (reportAgain && !closed) {
        const nextForce = reportAgainForce
        reportAgain = false
        reportAgainForce = false
        void reportNetworks(nextForce)
      }
    }
  }

  const notifyTunnelConnected = (): void => {
    if (closed) return
    if (reconnectReportTimer) clearTimeout(reconnectReportTimer)
    reconnectReportTimer = setTimeout(() => {
      reconnectReportTimer = null
      if (closed || !config) return
      void reportNetworks(true)
    }, RECONNECT_REPORT_DEBOUNCE_MS)
    reconnectReportTimer.unref?.()
  }

  const ensureCertificate = async (): Promise<boolean> => {
    if (closed || !config || certInFlight) return Boolean(activeKeyPem && activeCertPem)
    const account = readSession()?.subject
    if (!account) return false
    certInFlight = true
    try {
      const stored = loadStoredDirectTls({
        account,
        machine: machineId,
        slug: config.slug,
        domain: config.domain,
        domains: config.domains,
      })
      if (stored) {
        const check = isDirectCertUsable(stored.keyPem, stored.certPem, config.domains)
        if (check.usable) {
          activeKeyPem = stored.keyPem
          activeCertPem = stored.certPem
          ensureServer(stored.keyPem, stored.certPem)
          if (!check.needsRenewal) return true
        }
      }

      // Only request a cert when the machine actually has a private LAN or Tailscale IP.
      const detected = detectDirectNetworks()
      if (!detected.lanIp && !detected.tailscaleIp) {
        return Boolean(activeKeyPem && activeCertPem)
      }

      const keyPem = activeKeyPem ?? loadOrCreateDirectKeyPem()
      const csrPem = createDirectCsrPem(keyPem, config.domains)
      const issued = await api.requestDirectCert(machineId, csrPem)
      if (!issued.ok || closed) return Boolean(activeKeyPem && activeCertPem)

      const check = isDirectCertUsable(keyPem, issued.value.certPem, config.domains)
      if (!check.usable || !check.notAfter) return Boolean(activeKeyPem && activeCertPem)

      activeKeyPem = keyPem
      activeCertPem = issued.value.certPem
      saveStoredDirectTls({
        keyPem,
        certPem: issued.value.certPem,
        meta: {
          account,
          machine: machineId.toLowerCase(),
          slug: config.slug,
          domain: config.domain,
          domains: [...config.domains],
          notAfter: check.notAfter,
        },
      })
      ensureServer(keyPem, issued.value.certPem)
      await reportNetworks(true)
      return true
    } catch {
      return Boolean(activeKeyPem && activeCertPem)
    } finally {
      certInFlight = false
    }
  }

  const startLoop = async (): Promise<void> => {
    if (closed) return
    const res = await api.readDirectConfig(machineId)
    if (closed) return
    if (!res.ok) {
      // Cloud unreachable or older Cloud without /v1/runner/direct: retry lazily unless 404.
      if (res.code !== 'not_found') {
        initTimer = setTimeout(() => { void startLoop() }, INIT_RETRY_MS)
        initTimer.unref?.()
      }
      return
    }
    if (!res.value.enabled || !res.value.slug || !res.value.domain || !res.value.domains?.length) {
      // Feature not configured on Cloud: remain completely idle with zero overhead.
      return
    }
    config = {
      slug: res.value.slug,
      domain: res.value.domain,
      domains: res.value.domains,
      port: res.value.port ?? GATEWAY_DIRECT_PORT,
    }
    await ensureCertificate()
    await reportNetworks(true)

    if (closed) return
    networkTimer = setInterval(() => {
      if (!activeCertPem || !activeKeyPem) {
        void ensureCertificate()
      } else if (!server || (!server.listening && !serverPending)) {
        ensureServer(activeKeyPem, activeCertPem)
      }
      void reportNetworks(false)
    }, NETWORK_POLL_MS)
    networkTimer.unref?.()

    certTimer = setInterval(() => {
      void ensureCertificate()
    }, CERT_CHECK_MS)
    certTimer.unref?.()
  }

  void startLoop()

  return {
    notifyTunnelConnected,
    close: () => {
      closed = true
      if (initTimer) clearTimeout(initTimer)
      if (networkTimer) clearInterval(networkTimer)
      if (certTimer) clearInterval(certTimer)
      if (reconnectReportTimer) clearTimeout(reconnectReportTimer)
      serverPending = false
      closeHttpsServer(server)
      server = null
    },
  }
}
