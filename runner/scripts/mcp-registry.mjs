#!/usr/bin/env node
// Validate plugin manifests and MCP Registry server.json, check wildcrane.ai DNS TXT auth,
// and publish server.json to registry.modelcontextprotocol.io via mcp-publisher.
//
//   node runner/scripts/mcp-registry.mjs [validate | check-dns | publish]

import { spawnSync } from 'node:child_process'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const DOMAIN = 'wildcrane.ai'
const SERVER_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
const HOMEPAGE = 'https://wildcrane.ai/'
const REPO_URL = 'https://github.com/wildcrane-ai/wildcrane'
const REPO_GIT = 'git+https://github.com/wildcrane-ai/wildcrane.git'
const CJK = /[\u3400-\u9fff]/

const PLUGINS = [
  { name: 'claude-code', file: 'plugins/claude-code/.claude-plugin/plugin.json', npm: false, icon: 'plugins/claude-code/.claude-plugin/icon.png' },
  { name: 'codex', file: 'plugins/codex/plugin.json', npm: false, icon: 'plugins/codex/assets/logo-mark-white.png' },
  { name: 'cursor', file: 'plugins/cursor/.cursor-plugin/plugin.json', npm: false, icon: 'plugins/cursor/assets/logo-mark-white.png' },
  { name: 'grok', file: 'plugins/grok/plugin.json', npm: false },
  { name: 'antigravity', file: 'plugins/antigravity/plugin.json', npm: false, icon: 'plugins/antigravity/assets/logo.png' },
  { name: 'kimi-code', file: 'plugins/kimi-code/kimi.plugin.json', npm: false, icon: 'plugins/kimi-code/assets/logo-mark-white.png' },
  { name: 'dsh', file: 'plugins/dsh/package.json', npm: true },
  { name: 'opencode', file: 'plugins/opencode/package.json', npm: true },
]

const MARKETPLACES = [
  '.claude-plugin/marketplace.json',
  'plugins/.agents/plugins/marketplace.json',
]

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))

function checkCommonMetadata(errors, label, obj, { npm = false } = {}) {
  if (typeof obj.description !== 'string' || !obj.description.trim()) errors.push(`${label}: missing description`)
  else if (CJK.test(obj.description)) errors.push(`${label}: description must be English`)
  if (obj.homepage !== HOMEPAGE) errors.push(`${label}: homepage must be ${HOMEPAGE}`)
  if (obj.license !== 'Apache-2.0') errors.push(`${label}: license must be Apache-2.0`)
  if (!Array.isArray(obj.keywords) || obj.keywords.length === 0 || obj.keywords.some((k) => typeof k !== 'string' || !k.trim())) {
    errors.push(`${label}: keywords must be a non-empty string array`)
  }
  if (npm) {
    if (!obj.repository || obj.repository.type !== 'git' || obj.repository.url !== REPO_GIT || typeof obj.repository.directory !== 'string') {
      errors.push(`${label}: repository must be git object pointing to ${REPO_GIT}`)
    }
  } else if (obj.repository !== REPO_URL) {
    errors.push(`${label}: repository must be ${REPO_URL}`)
  }
}

export function validateManifests() {
  const errors = []
  const versions = new Map()

  for (const plugin of PLUGINS) {
    const data = readJson(plugin.file)
    versions.set(plugin.file, data.version)
    if (typeof data.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(data.version)) {
      errors.push(`${plugin.file}: invalid semver version`)
    }
    checkCommonMetadata(errors, plugin.file, data, { npm: plugin.npm })
    if (plugin.icon && !fs.existsSync(path.join(ROOT, plugin.icon))) {
      errors.push(`${plugin.file}: missing icon file ${plugin.icon}`)
    }
    if (plugin.name === 'codex') {
      const shortDesc = data.extensions?.['com.openai']?.interface?.shortDescription
      if (typeof shortDesc !== 'string' || shortDesc.length === 0 || shortDesc.length > 30) {
        errors.push(`${plugin.file}: extensions.com.openai.interface.shortDescription must be 1..30 chars`)
      }
    }
    if (plugin.name === 'dsh') {
      if (data.bin?.['wildcrane-dsh'] !== 'server/bin/wildcrane') {
        errors.push(`${plugin.file}: bin.wildcrane-dsh must be "server/bin/wildcrane" (no leading ./)`)
      }
      const pinned = data.wildcrane?.runner
      if (typeof pinned?.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pinned.version)) {
        errors.push(`${plugin.file}: wildcrane.runner.version must be an exact semver`)
      }
      if (typeof pinned?.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+=*$/.test(pinned.integrity)) {
        errors.push(`${plugin.file}: wildcrane.runner.integrity must be a sha512 SRI digest`)
      }
    }
    if (plugin.name === 'opencode') {
      if (data.bin?.['wildcrane-opencode'] !== 'dist/manage.mjs') {
        errors.push(`${plugin.file}: bin.wildcrane-opencode must be "dist/manage.mjs" (no leading ./)`)
      }
      if (fs.existsSync(path.join(ROOT, 'plugins/opencode/README.zh-CN.md'))) {
        errors.push('plugins/opencode/README.zh-CN.md must live under docs/ so npm displays README.md')
      }
    }
  }

  for (const rel of MARKETPLACES) {
    const data = readJson(rel)
    if (!Array.isArray(data.plugins) || data.plugins.length === 0) {
      errors.push(`${rel}: missing plugins array`)
      continue
    }
    for (const entry of data.plugins) checkCommonMetadata(errors, `${rel}[${entry.name}]`, entry)
  }

  const server = readJson('server.json')
  versions.set('server.json', server.version)
  validateServerJson(errors, server)

  const uniqueVersions = new Set(versions.values())
  if (uniqueVersions.size !== 1) {
    const summary = [...versions.entries()].map(([file, v]) => `${file}=${v}`).join(', ')
    errors.push(`version mismatch across manifests: ${summary}`)
  }

  return errors
}

export function validateServerJson(errors, server) {
  const bytes = Buffer.byteLength(JSON.stringify(server), 'utf8')
  if (bytes > 131_072) errors.push(`server.json: compact JSON exceeds 128 KiB (${bytes} bytes)`)
  if (server.$schema !== SERVER_SCHEMA) errors.push(`server.json: $schema must be ${SERVER_SCHEMA}`)
  if (typeof server.name !== 'string' || !/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(server.name) || server.name.length < 3 || server.name.length > 200) {
    errors.push('server.json: invalid reverse-DNS name')
  }
  if (!server.name?.startsWith('ai.wildcrane/')) errors.push('server.json: name must use ai.wildcrane/ namespace')
  if (typeof server.title !== 'string' || server.title.length < 1 || server.title.length > 100) {
    errors.push('server.json: title must be 1..100 chars')
  }
  if (typeof server.description !== 'string' || server.description.length < 1 || server.description.length > 100) {
    errors.push('server.json: description must be 1..100 chars')
  } else if (CJK.test(server.description)) {
    errors.push('server.json: description must be English')
  }
  if (typeof server.version !== 'string' || !server.version || server.version === 'latest') {
    errors.push('server.json: version must be a specific non-latest version')
  }
  const hasInstall = Boolean(server.packages?.length || server.remotes?.length || server.websiteUrl?.startsWith('https://'))
  if (!hasInstall) errors.push('server.json: requires packages, remotes, or an HTTPS websiteUrl')
  if (server.websiteUrl !== HOMEPAGE) errors.push(`server.json: websiteUrl must be ${HOMEPAGE}`)
  if (!server.repository || server.repository.url !== REPO_URL || server.repository.source !== 'github') {
    errors.push(`server.json: repository must point to ${REPO_URL} with source "github"`)
  }
  if (server.icons !== undefined) {
    if (!Array.isArray(server.icons)) errors.push('server.json: icons must be an array')
    else {
      const mimes = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml', 'image/webp'])
      for (const icon of server.icons) {
        if (typeof icon.src !== 'string' || !icon.src.startsWith('https://') || icon.src.length > 255) {
          errors.push(`server.json: invalid icon src ${icon.src}`)
        }
        if (icon.mimeType && !mimes.has(icon.mimeType)) errors.push(`server.json: unsupported icon mimeType ${icon.mimeType}`)
        if (icon.sizes && (!Array.isArray(icon.sizes) || icon.sizes.some((s) => !/^(\d+x\d+|any)$/.test(s)))) {
          errors.push('server.json: invalid icon sizes')
        }
      }
    }
  }
  const pubMeta = server._meta?.['io.modelcontextprotocol.registry/publisher-provided']
  if (pubMeta !== undefined && Buffer.byteLength(JSON.stringify(pubMeta), 'utf8') > 4096) {
    errors.push('server.json: publisher-provided _meta exceeds 4096 bytes')
  }
}

async function resolveTxt(host) {
  try {
    return (await dns.resolveTxt(host)).map((chunks) => chunks.join(''))
  } catch {
    return []
  }
}

async function checkDns() {
  const records = await resolveTxt(DOMAIN)
  const mcpRecords = records.filter((r) => r.includes('v=MCPv1;'))
  if (mcpRecords.length > 0) {
    console.log(`DNS TXT OK at ${DOMAIN}:`)
    for (const r of mcpRecords) console.log(`  ${r}`)
    return true
  }
  console.error(`No MCPv1 TXT record found at apex ${DOMAIN}.`)
  for (const wrong of [`_mcp-auth.${DOMAIN}`, `_mcp-registry.${DOMAIN}`]) {
    const found = (await resolveTxt(wrong)).filter((r) => r.includes('v=MCPv1;'))
    if (found.length > 0) console.error(`Found misplaced record at ${wrong}; move it to apex ${DOMAIN}.`)
  }
  console.error('See plugins/MCP_REGISTRY.md for DNS TXT setup steps.')
  return false
}

function hasMcpPublisher() {
  return spawnSync('mcp-publisher', ['--version'], { stdio: 'ignore' }).status === 0
}

function runCommand(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' })
  if (res.status !== 0) process.exit(res.status ?? 1)
}

async function main() {
  const action = process.argv[2] ?? 'validate'
  if (action === 'validate') {
    const errors = validateManifests()
    if (errors.length > 0) {
      for (const err of errors) console.error(`ERROR: ${err}`)
      process.exit(1)
    }
    if (hasMcpPublisher()) runCommand('mcp-publisher', ['validate'])
    console.log('Manifest and server.json validation passed.')
    return
  }
  if (action === 'check-dns') {
    const ok = await checkDns()
    if (!ok) process.exit(1)
    return
  }
  if (action === 'publish') {
    const errors = validateManifests()
    if (errors.length > 0) {
      for (const err of errors) console.error(`ERROR: ${err}`)
      process.exit(1)
    }
    if (!hasMcpPublisher()) {
      console.error('mcp-publisher is not installed. See plugins/MCP_REGISTRY.md.')
      process.exit(1)
    }
    if (!(await checkDns())) process.exit(1)
    runCommand('mcp-publisher', ['validate'])
    runCommand('mcp-publisher', ['publish'])
    return
  }
  console.error('Usage: node runner/scripts/mcp-registry.mjs [validate | check-dns | publish]')
  process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main()
}
