// Local ECDSA P-256 private key, PKCS#10 CSR generation, and direct HTTPS certificate storage (#2138).
// Private key never leaves the Runner machine; only the PKCS#10 CSR is sent to Cloud.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { runnerHome } from './home'

export const DIRECT_CERT_RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000

const directTlsDir = (home = runnerHome()) => path.join(home, 'direct-tls')

export interface DirectTlsMeta {
  account: string
  machine: string
  slug: string
  domain: string
  domains: string[]
  notAfter: string
}

export interface StoredDirectTls {
  keyPem: string
  certPem: string
  meta: DirectTlsMeta
}

// --- Minimal ASN.1 DER encoder for PKCS#10 CSR with ECDSA P-256 + SANs -------

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  if (parts.length < 2) throw new Error(`Invalid OID: ${oid}`)
  const out: number[] = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!
    const enc = [v & 0x7f]
    v >>>= 7
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80)
      v >>>= 7
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]))
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'))
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes)
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`
}

/** Generate a fresh ECDSA P-256 keypair in PKCS#8 PEM format. */
export function generateDirectKeyPem(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
}

/** Build a signed PKCS#10 CSR (ECDSA-with-SHA256) with DNS SANs for the given domains. */
export function createDirectCsrPem(keyPem: string, domains: readonly string[]): string {
  const cleanDomains = [...new Set(domains.map(d => d.trim().toLowerCase()).filter(Boolean))]
  if (cleanDomains.length === 0) throw new Error('At least one domain is required for CSR.')

  const privateKey = crypto.createPrivateKey(keyPem)
  const publicKey = crypto.createPublicKey(privateKey)
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer

  // Version 0
  const version = Buffer.from([0x02, 0x01, 0x00])
  // Subject: CN = first domain (matches first SAN)
  const cnRdn = derSet([derSequence([derOid('2.5.4.3'), derUtf8String(cleanDomains[0]!)])])
  const subject = derSequence([cnRdn])

  // Attributes [0] IMPLICIT: extensionRequest -> subjectAltName -> dNSName list
  const sanEntries = cleanDomains.map(dns => derTag(0x82, Buffer.from(dns, 'ascii')))
  const sanExtValue = derOctetString(derSequence(sanEntries))
  const sanExt = derSequence([derOid('2.5.29.17'), sanExtValue])
  const extReqAttr = derSequence([
    derOid('1.2.840.113549.1.9.14'),
    derSet([derSequence([sanExt])]),
  ])
  const attributes = derTag(0xa0, extReqAttr)

  const certReqInfo = derSequence([version, subject, spkiDer, attributes])
  const signatureDer = crypto.sign('sha256', certReqInfo, privateKey)
  const sigAlg = derSequence([derOid('1.2.840.10045.4.3.2')])
  const csrDer = derSequence([certReqInfo, sigAlg, derBitString(signatureDer)])
  return toPem('CERTIFICATE REQUEST', csrDer)
}

function parseSanDnsNames(x509: crypto.X509Certificate): Set<string> {
  const out = new Set<string>()
  const raw = x509.subjectAltName ?? ''
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed.startsWith('DNS:')) {
      out.add(trimmed.slice(4).trim().toLowerCase())
    }
  }
  return out
}

/** Check whether a key+cert pair is valid, matches the expected domains, and has > renewBeforeMs left. */
export function isDirectCertUsable(
  keyPem: string,
  certPem: string,
  expectedDomains: readonly string[],
  nowMs = Date.now(),
  renewBeforeMs = DIRECT_CERT_RENEW_BEFORE_MS,
): { usable: boolean; needsRenewal: boolean; notAfter: string | null } {
  try {
    const x509 = new crypto.X509Certificate(certPem)
    const privateKey = crypto.createPrivateKey(keyPem)
    if (!x509.checkPrivateKey(privateKey)) {
      return { usable: false, needsRenewal: true, notAfter: null }
    }
    const validFromMs = Date.parse(x509.validFrom)
    const validToMs = Date.parse(x509.validTo)
    if (!Number.isFinite(validToMs) || nowMs >= validToMs || (Number.isFinite(validFromMs) && nowMs + 60_000 < validFromMs)) {
      return { usable: false, needsRenewal: true, notAfter: null }
    }
    const sans = parseSanDnsNames(x509)
    for (const domain of expectedDomains) {
      if (!sans.has(domain.trim().toLowerCase())) {
        return { usable: false, needsRenewal: true, notAfter: new Date(validToMs).toISOString() }
      }
    }
    const needsRenewal = validToMs - nowMs <= renewBeforeMs
    return { usable: true, needsRenewal, notAfter: new Date(validToMs).toISOString() }
  } catch {
    return { usable: false, needsRenewal: true, notAfter: null }
  }
}

function writeAtomic(file: string, content: string): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function loadOrCreateDirectKeyPem(home = runnerHome()): string {
  const keyFile = path.join(directTlsDir(home), 'key.pem')
  try {
    const existing = fs.readFileSync(keyFile, 'utf8')
    crypto.createPrivateKey(existing)
    return existing
  } catch {
    const fresh = generateDirectKeyPem()
    try {
      writeAtomic(keyFile, fresh)
    } catch {
      // Keep generated key in memory if disk is read-only.
    }
    return fresh
  }
}

export function loadStoredDirectTls(
  expected: { account: string; machine: string; slug: string; domain: string; domains: readonly string[] },
  home = runnerHome(),
): StoredDirectTls | null {
  const dir = directTlsDir(home)
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as Partial<DirectTlsMeta>
    if (
      meta.account !== expected.account
      || meta.machine?.toLowerCase() !== expected.machine.toLowerCase()
      || meta.slug !== expected.slug
      || meta.domain !== expected.domain
    ) {
      return null
    }
    const keyPem = fs.readFileSync(path.join(dir, 'key.pem'), 'utf8')
    const certPem = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8')
    const check = isDirectCertUsable(keyPem, certPem, expected.domains)
    if (!check.usable || !check.notAfter) return null
    return {
      keyPem,
      certPem,
      meta: {
        account: expected.account,
        machine: expected.machine.toLowerCase(),
        slug: expected.slug,
        domain: expected.domain,
        domains: [...expected.domains],
        notAfter: check.notAfter,
      },
    }
  } catch {
    return null
  }
}

export function saveStoredDirectTls(data: StoredDirectTls, home = runnerHome()): void {
  const dir = directTlsDir(home)
  try {
    writeAtomic(path.join(dir, 'key.pem'), data.keyPem)
    writeAtomic(path.join(dir, 'cert.pem'), data.certPem)
    writeAtomic(path.join(dir, 'meta.json'), `${JSON.stringify(data.meta, null, 2)}\n`)
  } catch {
    // Non-fatal: Runner can still serve with in-memory cert/key.
  }
}

export function clearDirectTls(home = runnerHome()): void {
  try {
    fs.rmSync(directTlsDir(home), { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors.
  }
}
