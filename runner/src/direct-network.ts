// Local LAN (RFC1918) and Tailscale (100.64.0.0/10) IPv4 interface enumeration (#2138).

import os, { type NetworkInterfaceInfo } from 'node:os'

import { isRfc1918Ipv4, isTailscaleIpv4 } from '../../shared/gateway-protocol'

const VIRTUAL_LAN_IFACE_RE = /^(?:lo\d*|docker\d*|br-[0-9a-f]+|veth|virbr|vmnet|vboxnet|utun\d*|tun\d*|tap\d*|wg\d*|tailscale\d*|awdl\d*|llw\d*|bridge\d*|anpi\d*|ap\d*|zt|ham|nordlynx|cni|flannel|kube)/i
const PREFERRED_LAN_IFACE_RE = /^(?:en\d+|eth\d+|wlan\d+|wlp|enp|wi-fi|wifi|ethernet)/i
const PREFERRED_TAILSCALE_IFACE_RE = /^(?:tailscale\d*|utun\d*)/i

export interface DetectedDirectNetworks {
  lanIp: string | null
  tailscaleIp: string | null
}

function lanScore(name: string, ip: string): number {
  let score = 0
  if (VIRTUAL_LAN_IFACE_RE.test(name)) score -= 100
  if (PREFERRED_LAN_IFACE_RE.test(name)) score += 30
  if (ip.startsWith('192.168.')) score += 10
  else if (ip.startsWith('10.')) score += 5
  return score
}

function tailscaleScore(name: string): number {
  if (/^tailscale/i.test(name)) return 100
  if (PREFERRED_TAILSCALE_IFACE_RE.test(name)) return 50
  return 0
}

/** Detect the best local RFC1918 LAN IPv4 and Tailscale CGNAT IPv4 from `os.networkInterfaces()`. */
export function detectDirectNetworks(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = os.networkInterfaces(),
): DetectedDirectNetworks {
  let bestLan: { ip: string; score: number } | null = null
  let bestTs: { ip: string; score: number } | null = null

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue
    for (const info of addrs) {
      if (!info || info.internal) continue
      const family = String(info.family)
      if (family !== 'IPv4' && family !== '4') continue
      const addr = info.address?.trim()
      if (!addr) continue

      if (isRfc1918Ipv4(addr)) {
        const score = lanScore(name, addr)
        if (!bestLan || score > bestLan.score) bestLan = { ip: addr, score }
      } else if (isTailscaleIpv4(addr)) {
        const score = tailscaleScore(name)
        if (!bestTs || score > bestTs.score) bestTs = { ip: addr, score }
      }
    }
  }

  return {
    lanIp: bestLan?.ip ?? null,
    tailscaleIp: bestTs?.ip ?? null,
  }
}
