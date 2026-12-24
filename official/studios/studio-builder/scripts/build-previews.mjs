#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const IMAGE_LIMIT_BYTES = 1024 * 1024
const IMAGE_MAX_SIDE = 4096
const IMAGE_FORMATS = {
  png: { format: 'png', mime: 'image/png' },
  jpg: { format: 'jpeg', mime: 'image/jpeg' },
  jpeg: { format: 'jpeg', mime: 'image/jpeg' },
  webp: { format: 'webp', mime: 'image/webp' },
}
const TEMPLATE_PLACEHOLDER = '__STUDIO_PREVIEW_DATA__'
const STUDIO_BUNDLE_TARGET = 'studio-review/studio'

function fail(message) {
  process.stderr.write(`studio-builder buildPreviews: ${message}\n`)
  process.exit(1)
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function canonicalLocale(tag) {
  if (typeof tag !== 'string' || !tag.trim()) return undefined
  try {
    return Intl.getCanonicalLocales(tag.trim())[0]
  } catch {
    return undefined
  }
}

// --- Minimal standalone YAML parser for STUDIO.md frontmatter ---

function stripInlineComment(text) {
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
    } else if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i++; continue }
        quote = null
      }
    } else {
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
        return text.slice(0, i).trimEnd()
      }
    }
  }
  return text.trimEnd()
}

function parseKey(raw) {
  if (raw.startsWith('"') && raw.endsWith('"')) return JSON.parse(raw)
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'")
  return raw
}

function splitKeyValue(text) {
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
    } else if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i++; continue }
        quote = null
      }
    } else {
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === ':' && (i === text.length - 1 || text[i + 1] === ' ' || text[i + 1] === '\t')) {
        const rawKey = text.slice(0, i).trim()
        if (!rawKey) return null
        return [parseKey(rawKey), text.slice(i + 1).trim()]
      }
    }
  }
  return null
}

function parseFlowSequence(raw, lineNo) {
  const inner = raw.slice(1, -1).trim()
  if (!inner) return []
  const items = []
  let buf = ''
  let quote = null
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote === '"') {
      buf += ch
      if (ch === '\\' && i + 1 < inner.length) buf += inner[++i]
      else if (ch === '"') quote = null
    } else if (quote === "'") {
      buf += ch
      if (ch === "'") {
        if (inner[i + 1] === "'") buf += inner[++i]
        else quote = null
      }
    } else {
      if (ch === '"' || ch === "'") { quote = ch; buf += ch }
      else if (ch === '[' || ch === '{') { depth++; buf += ch }
      else if (ch === ']' || ch === '}') { depth--; buf += ch }
      else if (ch === ',' && depth === 0) {
        items.push(parseScalar(buf.trim(), lineNo))
        buf = ''
      } else {
        buf += ch
      }
    }
  }
  if (quote || depth !== 0) throw new Error(`line ${lineNo}: unterminated flow sequence`)
  if (buf.trim()) items.push(parseScalar(buf.trim(), lineNo))
  return items
}

function parseFlowMapping(raw, lineNo) {
  const inner = raw.slice(1, -1).trim()
  if (!inner) return {}
  const out = {}
  let buf = ''
  let quote = null
  let depth = 0
  const flush = () => {
    const part = buf.trim()
    if (!part) return
    const kv = splitKeyValue(part)
    if (!kv) throw new Error(`line ${lineNo}: invalid flow mapping entry "${part}"`)
    out[kv[0]] = parseScalar(kv[1], lineNo)
  }
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote === '"') {
      buf += ch
      if (ch === '\\' && i + 1 < inner.length) buf += inner[++i]
      else if (ch === '"') quote = null
    } else if (quote === "'") {
      buf += ch
      if (ch === "'") {
        if (inner[i + 1] === "'") buf += inner[++i]
        else quote = null
      }
    } else {
      if (ch === '"' || ch === "'") { quote = ch; buf += ch }
      else if (ch === '[' || ch === '{') { depth++; buf += ch }
      else if (ch === ']' || ch === '}') { depth--; buf += ch }
      else if (ch === ',' && depth === 0) { flush(); buf = '' }
      else { buf += ch }
    }
  }
  if (quote || depth !== 0) throw new Error(`line ${lineNo}: unterminated flow mapping`)
  flush()
  return out
}

function parseScalar(raw, lineNo) {
  const s = stripInlineComment(raw).trim()
  if (!s || s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error(`line ${lineNo}: unterminated double-quoted string`)
    return JSON.parse(s)
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error(`line ${lineNo}: unterminated single-quoted string`)
    return s.slice(1, -1).replaceAll("''", "'")
  }
  if (s.startsWith('[') && s.endsWith(']')) return parseFlowSequence(s, lineNo)
  if (s.startsWith('{') && s.endsWith('}')) return parseFlowMapping(s, lineNo)
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s)
  return s
}

function parseYaml(source) {
  const rawLines = source.split('\n')
  let idx = 0

  function lineInfo(i) {
    const raw = rawLines[i]
    let indent = 0
    while (indent < raw.length && raw[indent] === ' ') indent++
    if (raw[indent] === '\t') throw new Error(`line ${i + 1}: tabs are not allowed for indentation`)
    return { indent, raw, trimmed: raw.slice(indent), lineNo: i + 1 }
  }

  function skipIgnored() {
    while (idx < rawLines.length) {
      const info = lineInfo(idx)
      if (!info.trimmed || info.trimmed.startsWith('#')) { idx++; continue }
      break
    }
  }

  function parseBlockScalar(parentIndent, header) {
    const style = header[0]
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip'
    const explicitIndent = Number(header.replace(/[|>+-]/g, '')) || 0
    const collected = []
    let blockIndent = explicitIndent ? parentIndent + explicitIndent : null
    while (idx < rawLines.length) {
      const raw = rawLines[idx]
      if (!raw.trim()) {
        collected.push('')
        idx++
        continue
      }
      let ind = 0
      while (ind < raw.length && raw[ind] === ' ') ind++
      if (blockIndent === null) {
        if (ind <= parentIndent) break
        blockIndent = ind
      }
      if (ind < blockIndent) break
      collected.push(raw.slice(blockIndent))
      idx++
    }
    let trailing = 0
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop()
      trailing++
    }
    let body
    if (style === '|') {
      body = collected.join('\n')
    } else {
      body = ''
      for (let i = 0; i < collected.length; i++) {
        const cur = collected[i]
        if (i === 0) body += cur
        else if (cur === '' || collected[i - 1] === '') body += '\n' + cur
        else body += ' ' + cur
      }
    }
    if (chomp === 'strip') return body
    if (chomp === 'keep') return body + '\n'.repeat(1 + trailing)
    return body ? body + '\n' : ''
  }

  function parseValueAfterKey(keyIndent, rest, lineNo) {
    const cleanRest = stripInlineComment(rest).trim()
    if (/^[|>][1-9]?[+-]?$|^[|>][+-]?[1-9]?$/.test(cleanRest)) {
      return parseBlockScalar(keyIndent, cleanRest)
    }
    if (cleanRest) {
      const first = parseScalar(cleanRest, lineNo)
      if (typeof first === 'string' && !cleanRest.startsWith('"') && !cleanRest.startsWith("'")) {
        const parts = [first]
        while (idx < rawLines.length) {
          const next = lineInfo(idx)
          if (!next.trimmed) break
          if (next.indent <= keyIndent) break
          if (next.trimmed.startsWith('#') || next.trimmed === '-' || next.trimmed.startsWith('- ') || splitKeyValue(next.trimmed)) break
          parts.push(stripInlineComment(next.trimmed).trim())
          idx++
        }
        return parts.join(' ')
      }
      return first
    }
    skipIgnored()
    if (idx >= rawLines.length) return null
    const next = lineInfo(idx)
    const isSeq = next.trimmed === '-' || next.trimmed.startsWith('- ')
    if (isSeq && next.indent >= keyIndent) return parseSequence(next.indent)
    if (next.indent > keyIndent) return parseNode(next.indent)
    return null
  }

  function parseMapping(expectedIndent, firstEntry) {
    const obj = {}
    if (firstEntry) {
      const [k, rest, lineNo, keyIndent] = firstEntry
      obj[k] = parseValueAfterKey(keyIndent, rest, lineNo)
    }
    while (true) {
      skipIgnored()
      if (idx >= rawLines.length) break
      const info = lineInfo(idx)
      if (info.indent < expectedIndent) break
      if (info.indent > expectedIndent) throw new Error(`line ${info.lineNo}: unexpected indentation`)
      if (info.trimmed === '-' || info.trimmed.startsWith('- ')) break
      const kv = splitKeyValue(info.trimmed)
      if (!kv) throw new Error(`line ${info.lineNo}: expected "key: value"`)
      idx++
      obj[kv[0]] = parseValueAfterKey(info.indent, kv[1], info.lineNo)
    }
    return obj
  }

  function parseSequence(expectedIndent) {
    const arr = []
    while (true) {
      skipIgnored()
      if (idx >= rawLines.length) break
      const info = lineInfo(idx)
      if (info.indent < expectedIndent) break
      if (info.indent > expectedIndent) throw new Error(`line ${info.lineNo}: unexpected indentation`)
      if (info.trimmed !== '-' && !info.trimmed.startsWith('- ')) break
      const afterDash = info.trimmed.slice(1)
      const leadSpaces = afterDash.length - afterDash.trimStart().length
      const content = afterDash.trim()
      const cleanContent = stripInlineComment(content).trim()
      idx++
      if (!cleanContent) {
        skipIgnored()
        if (idx >= rawLines.length) { arr.push(null); continue }
        const next = lineInfo(idx)
        arr.push(next.indent > expectedIndent ? parseNode(next.indent) : null)
      } else if (/^[|>][1-9]?[+-]?$|^[|>][+-]?[1-9]?$/.test(cleanContent)) {
        arr.push(parseBlockScalar(expectedIndent, cleanContent))
      } else {
        const kv = splitKeyValue(content)
        if (kv) {
          const itemIndent = expectedIndent + 1 + leadSpaces
          arr.push(parseMapping(itemIndent, [kv[0], kv[1], info.lineNo, itemIndent]))
        } else {
          arr.push(parseScalar(content, info.lineNo))
        }
      }
    }
    return arr
  }

  function parseNode(expectedIndent) {
    skipIgnored()
    if (idx >= rawLines.length) return null
    const info = lineInfo(idx)
    if (info.trimmed === '-' || info.trimmed.startsWith('- ')) return parseSequence(info.indent)
    if (splitKeyValue(info.trimmed)) return parseMapping(info.indent)
    idx++
    return parseScalar(info.trimmed, info.lineNo)
  }

  skipIgnored()
  if (idx >= rawLines.length) return null
  const result = parseNode(lineInfo(idx).indent)
  skipIgnored()
  if (idx < rawLines.length) throw new Error(`line ${idx + 1}: unexpected trailing content`)
  return result
}

// --- Markdown & STUDIO.md parsing ---

function fenceMatch(line) {
  const m = /^\s*(`{3,}|~{3,})/.exec(line)
  return m ? { char: m[1][0], len: m[1].length } : null
}

function isClosingFence(line, fence) {
  const re = fence.char === '`'
    ? new RegExp(`^\\s*\`{${fence.len},}\\s*$`)
    : new RegExp(`^\\s*~{${fence.len},}\\s*$`)
  return re.test(line)
}

function splitFrontmatter(source) {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines[0] !== '---') {
    fail('STUDIO.md must start with a YAML frontmatter block delimited by "---".')
  }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i
      break
    }
  }
  if (end === -1) {
    fail('STUDIO.md has an unterminated YAML frontmatter block (missing closing "---").')
  }
  const yamlText = lines.slice(1, end).join('\n')
  const body = lines.slice(end + 1).join('\n')
  let meta
  try {
    meta = parseYaml(yamlText)
  } catch (error) {
    fail(`invalid YAML frontmatter in STUDIO.md: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    fail('STUDIO.md frontmatter must be a YAML mapping.')
  }
  return { meta, body, normalized }
}

function parseMarkdownSections(body) {
  const lines = body.split('\n')
  const introLines = []
  const sections = []
  let current = null
  let fence = null

  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence)) fence = null
      ;(current ? current.lines : introLines).push(line)
      continue
    }
    const opened = fenceMatch(line)
    if (opened) {
      fence = opened
      ;(current ? current.lines : introLines).push(line)
      continue
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line)
    if (h2) {
      current = { key: h2[1], lines: [] }
      sections.push(current)
      continue
    }
    ;(current ? current.lines : introLines).push(line)
  }

  return {
    intro: introLines.join('\n').trim(),
    sections: sections.map(s => ({ key: s.key, content: s.lines.join('\n').trim() })),
  }
}

function parsePreviewsSection(content) {
  const lines = content.split('\n')
  const introLines = []
  const guides = new Map()
  const order = []
  let currentId = null
  let currentLines = []
  let fence = null

  const flush = () => {
    if (currentId !== null) {
      guides.set(currentId, currentLines.join('\n').trim())
    }
  }

  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence)) fence = null
      ;(currentId !== null ? currentLines : introLines).push(line)
      continue
    }
    const opened = fenceMatch(line)
    if (opened) {
      fence = opened
      ;(currentId !== null ? currentLines : introLines).push(line)
      continue
    }
    const h3 = /^###\s+(.+?)\s*$/.exec(line)
    if (h3) {
      flush()
      currentId = h3[1].trim()
      if (!guides.has(currentId)) order.push(currentId)
      currentLines = []
      continue
    }
    ;(currentId !== null ? currentLines : introLines).push(line)
  }
  flush()

  return {
    intro: introLines.join('\n').trim(),
    guides,
    order,
  }
}

// --- Image validation & encoding (PNG / JPEG / WebP, <= 1 MiB, <= 4096px) ---

function pngDimensions(view) {
  if (view.byteLength < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null
  let imageData = 0
  for (let at = 33; at + 12 <= view.byteLength;) {
    const size = view.getUint32(at)
    const chunk = view.getUint32(at + 4)
    at += size + 12
    if (at > view.byteLength) return null
    if (chunk === 0x49444154) imageData += size
    if (chunk === 0x49454e44 && size === 0 && imageData && at === view.byteLength) {
      return { width: view.getUint32(16), height: view.getUint32(20) }
    }
  }
  return null
}

function jpegDimensions(view) {
  if (view.byteLength < 16 || view.getUint16(0) !== 0xffd8) return null
  let dimensions = null
  for (let at = 2; at + 4 <= view.byteLength;) {
    if (view.getUint8(at++) !== 0xff) return null
    while (at < view.byteLength && view.getUint8(at) === 0xff) at++
    if (at + 3 > view.byteLength) return null
    const marker = view.getUint8(at++)
    const size = view.getUint16(at)
    if (size < 2 || at + size > view.byteLength) return null
    if (marker === 0xda) {
      if (!dimensions || size < 8) return null
      for (let end = at + size; end + 1 < view.byteLength; end++) {
        if (view.getUint16(end) === 0xffd9) return dimensions
      }
      return null
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size < 11 || size !== 8 + 3 * view.getUint8(at + 7)) return null
      dimensions = { width: view.getUint16(at + 5), height: view.getUint16(at + 3) }
    }
    at += size
  }
  return null
}

function webpDimensions(view) {
  if (view.byteLength < 26 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250 ||
      view.getUint32(4, true) + 8 !== view.byteLength) return null
  let canvas = null
  let image = null
  let animation = false
  let frame = false
  const uint24 = (at) => view.getUint16(at, true) + (view.getUint8(at + 2) << 16)
  const bitstream = (chunk, data, size) => {
    if (chunk === 0x5650384c && size > 5 && view.getUint8(data) === 0x2f) {
      const bits = view.getUint32(data + 1, true)
      if (!(bits >>> 29)) return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (chunk === 0x56503820 && size > 10 && uint24(data + 3) === 0x2a019d && !(view.getUint8(data) & 1)) {
      return { width: view.getUint16(data + 6, true) & 0x3fff, height: view.getUint16(data + 8, true) & 0x3fff }
    }
    return null
  }
  for (let at = 12; at + 8 <= view.byteLength;) {
    const chunk = view.getUint32(at)
    const size = view.getUint32(at + 4, true)
    const data = at + 8
    const end = data + size + (size % 2)
    if (end > view.byteLength) return null
    if (chunk === 0x56503858 && at === 12 && size === 10) {
      canvas = { width: uint24(data + 4) + 1, height: uint24(data + 7) + 1 }
      animation = Boolean(view.getUint8(data) & 2)
    } else if (chunk === 0x414e4d46 && animation && canvas && size > 24) {
      const x = uint24(data) * 2
      const y = uint24(data + 3) * 2
      const width = uint24(data + 6) + 1
      const height = uint24(data + 9) + 1
      if (x + width > canvas.width || y + height > canvas.height) return null
      let inner = data + 16
      if (view.getUint32(inner) === 0x414c5048) {
        const alpha = view.getUint32(inner + 4, true)
        inner += 8 + alpha + (alpha % 2)
      }
      if (inner + 8 > data + size) return null
      const frameSize = view.getUint32(inner + 4, true)
      if (inner + 8 + frameSize > data + size) return null
      const bitmap = bitstream(view.getUint32(inner), inner + 8, frameSize)
      if (!bitmap || bitmap.width !== width || bitmap.height !== height) return null
      frame = true
    } else {
      image = bitstream(chunk, data, size) ?? image
    }
    if (end === view.byteLength) {
      if (animation) return frame && !image ? canvas : null
      if (image && (!canvas || (canvas.width === image.width && canvas.height === image.height))) return image
    }
    at = end
  }
  return null
}

function validateRelativeImagePath(relPath, fieldPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    fail(`${fieldPath}: expected a relative PNG, JPEG, or WebP file path inside the draft folder.`)
  }
  if (relPath.includes('\0') || relPath.startsWith('/') || relPath.startsWith('\\') || /^[a-zA-Z]:/.test(relPath) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relPath)) {
    fail(`${fieldPath} (${relPath}): must be a relative path inside the draft folder.`)
  }
  const parts = relPath.split('/')
  if (parts.some(seg => !seg || seg === '.' || seg === '..' || seg.includes('\\'))) {
    fail(`${fieldPath} (${relPath}): invalid path segments; use a clean relative path like "art/cover.webp".`)
  }
  const ext = path.posix.extname(relPath).slice(1).toLowerCase()
  const info = IMAGE_FORMATS[ext]
  if (!info) {
    fail(`${fieldPath} (${relPath}): unsupported image format; expected PNG, JPEG, or WebP.`)
  }
  return info
}

function readDeclaredImage(draftDir, draftRealDir, relPath, fieldPath) {
  const { format, mime } = validateRelativeImagePath(relPath, fieldPath)
  const resolved = path.resolve(draftDir, relPath)
  if (!resolved.startsWith(draftDir + path.sep)) {
    fail(`${fieldPath} (${relPath}): path resolves outside the draft folder.`)
  }
  if (!fs.existsSync(resolved)) {
    fail(`${fieldPath} (${relPath}): declared image file is missing at ${resolved}.`)
  }
  const stat = fs.statSync(resolved)
  if (!stat.isFile()) {
    fail(`${fieldPath} (${relPath}): expected a file, not a directory.`)
  }
  const realFile = fs.realpathSync(resolved)
  if (!realFile.startsWith(draftRealDir + path.sep)) {
    fail(`${fieldPath} (${relPath}): symlink target escapes the draft folder.`)
  }
  if (stat.size === 0 || stat.size > IMAGE_LIMIT_BYTES) {
    fail(`${fieldPath} (${relPath}): image must be between 1 byte and 1 MiB.`)
  }
  const buf = fs.readFileSync(resolved)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const dims = format === 'png' ? pngDimensions(view)
    : format === 'jpeg' ? jpegDimensions(view)
    : webpDimensions(view)
  if (!dims || !dims.width || !dims.height) {
    fail(`${fieldPath} (${relPath}): file content is not a valid ${format.toUpperCase()} image.`)
  }
  if (dims.width > IMAGE_MAX_SIDE || dims.height > IMAGE_MAX_SIDE) {
    fail(`${fieldPath} (${relPath}): image dimensions (${dims.width}x${dims.height}) exceed ${IMAGE_MAX_SIDE}px per side.`)
  }
  return `data:${mime};base64,${buf.toString('base64')}`
}

function readDraftImages(draftDir) {
  const pkgPath = path.join(draftDir, 'package.json')
  if (!fs.existsSync(pkgPath)) return {}
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (error) {
    fail(`package.json: invalid JSON (${error instanceof Error ? error.message : String(error)}).`)
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    fail('package.json: expected a JSON object.')
  }
  if (pkg.wildcrane === undefined) return {}
  if (!pkg.wildcrane || typeof pkg.wildcrane !== 'object' || Array.isArray(pkg.wildcrane)) {
    fail('package.json: "wildcrane" must be a JSON object.')
  }

  const draftRealDir = fs.realpathSync(draftDir)
  const result = {}
  for (const field of ['cover', 'ogImage']) {
    const value = pkg.wildcrane[field]
    if (value === undefined) continue
    const fieldPath = `wildcrane.${field}`
    if (typeof value === 'string') {
      result[field] = { default: readDeclaredImage(draftDir, draftRealDir, value, fieldPath) }
      continue
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0) {
      fail(`${fieldPath}: expected a relative image path or a non-empty map of BCP 47 language tags to paths.`)
    }
    const localized = Object.create(null)
    const seen = new Set()
    for (const [locale, relPath] of Object.entries(value)) {
      const tag = canonicalLocale(locale)
      if (!tag || seen.has(tag)) {
        fail(`${fieldPath}.${locale}: expected a unique BCP 47 language tag.`)
      }
      seen.add(tag)
      localized[tag] = readDeclaredImage(draftDir, draftRealDir, relPath, `${fieldPath}.${locale}`)
    }
    const tags = Object.keys(localized)
    const englishVariant = tags.filter(t => t.startsWith('en-')).sort()[0]
    const defaultImg = localized.en ?? localized[englishVariant ?? tags[0]]
    result[field] = { default: defaultImg, localized }
  }
  return result
}

// --- Draft compilation ---

function collectStringMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && v.trim()) {
      const tag = canonicalLocale(k) ?? k
      out[tag] = v.trim()
    }
  }
  return Object.keys(out).length ? out : undefined
}

function collectLocales(studio, previews) {
  const list = []
  const seen = new Set()
  const add = (raw) => {
    const tag = canonicalLocale(raw)
    if (!tag) return
    const key = tag.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    list.push(tag)
  }

  add('zh')
  add('en')

  const addKeys = (obj) => {
    if (!obj || typeof obj !== 'object') return
    for (const k of Object.keys(obj)) add(k)
  }

  addKeys(studio.names)
  addKeys(studio.descriptions)
  addKeys(studio.cover?.localized)
  addKeys(studio.ogImage?.localized)
  for (const pv of previews) {
    if (pv.title && typeof pv.title === 'object') addKeys(pv.title)
    if (pv.description && typeof pv.description === 'object') addKeys(pv.description)
  }

  return list
}

function compileDraft(draftDir, outDir, studioDir) {
  const resolvedDraft = path.resolve(draftDir)
  if (!fs.existsSync(resolvedDraft) || !fs.statSync(resolvedDraft).isDirectory()) {
    fail(`draft folder not found: ${resolvedDraft}`)
  }
  if (fs.existsSync(path.join(resolvedDraft, 'version.json'))) {
    fail(`${resolvedDraft} contains version.json (existing Studio). Use "akb studio preview <card> --folder <draft> --base <baseline>" instead of the new-Studio Preview Frame.`)
  }
  const studioMdPath = path.join(resolvedDraft, 'STUDIO.md')
  if (!fs.existsSync(studioMdPath) || !fs.statSync(studioMdPath).isFile()) {
    fail(`STUDIO.md not found in draft folder: ${resolvedDraft}`)
  }

  const rawSource = fs.readFileSync(studioMdPath, 'utf8')
  const { meta, body, normalized } = splitFrontmatter(rawSource)
  if (typeof meta.name !== 'string' || !meta.name.trim()) {
    fail('STUDIO.md frontmatter requires a non-empty "name" string.')
  }

  const { intro, sections: allSections } = parseMarkdownSections(body)
  let previewsIntro = ''
  let previewGuides = new Map()
  let previewGuideOrder = []
  const sections = []

  for (const sec of allSections) {
    if (sec.key.toLowerCase() === 'previews') {
      const parsed = parsePreviewsSection(sec.content)
      if (parsed.order.length > 0 || (meta.previews && typeof meta.previews === 'object' && !Array.isArray(meta.previews) && Object.keys(meta.previews).length > 0)) {
        previewsIntro = parsed.intro
        previewGuides = parsed.guides
        previewGuideOrder = parsed.order
      } else if (sec.content) {
        sections.push(sec)
      }
    } else {
      sections.push(sec)
    }
  }

  const previews = []
  const seenPreviewIds = new Set()
  if (meta.previews && typeof meta.previews === 'object' && !Array.isArray(meta.previews)) {
    for (const [id, entry] of Object.entries(meta.previews)) {
      seenPreviewIds.add(id)
      const obj = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}
      const title = typeof obj.title === 'string'
        ? obj.title.trim()
        : collectStringMap(obj.title) ?? id
      const description = typeof obj.description === 'string'
        ? obj.description.trim()
        : collectStringMap(obj.description) ?? ''
      const guide = previewGuides.get(id) ?? ''
      previews.push({ id, title, description, guide })
    }
  }
  for (const id of previewGuideOrder) {
    if (seenPreviewIds.has(id)) continue
    previews.push({ id, title: id, description: '', guide: previewGuides.get(id) ?? '' })
  }

  const descriptions = collectStringMap(meta.description)
  const description = typeof meta.description === 'string'
    ? meta.description.trim()
    : descriptions
      ? (descriptions.en ?? Object.values(descriptions)[0] ?? '')
      : ''

  const images = readDraftImages(resolvedDraft)
  const studio = {
    name: meta.name.trim(),
    ...(collectStringMap(meta.names) ? { names: collectStringMap(meta.names) } : {}),
    description,
    ...(descriptions ? { descriptions } : {}),
    ...(typeof meta.category === 'string' && meta.category.trim() ? { category: meta.category.trim() } : {}),
    ...(typeof meta.maturity === 'string' && meta.maturity.trim() ? { maturity: meta.maturity.trim() } : {}),
    ...(images.cover ? { cover: images.cover } : {}),
    ...(images.ogImage ? { ogImage: images.ogImage } : {}),
    ...(previewsIntro ? { previewsIntro } : {}),
  }

  const data = {
    locales: collectLocales(studio, previews),
    source: normalized,
    intro,
    studio,
    previews,
    sections,
  }

  const templatePath = path.join(studioDir, 'frames', 'studio-preview', 'index.html')
  if (!fs.existsSync(templatePath)) {
    fail(`preview frame template missing: ${templatePath}`)
  }
  const template = fs.readFileSync(templatePath, 'utf8')
  if (!template.includes(TEMPLATE_PLACEHOLDER)) {
    fail(`preview frame template is missing placeholder ${TEMPLATE_PLACEHOLDER}`)
  }
  const html = template.replace(TEMPLATE_PLACEHOLDER, () => safeJsonForScript(data))

  const resolvedOut = path.resolve(outDir)
  fs.mkdirSync(resolvedOut, { recursive: true })
  const outFile = path.join(resolvedOut, 'index.html')
  const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null
  if (existing !== html) {
    fs.writeFileSync(outFile, html, 'utf8')
  }
  return outFile
}

// --- Card inspection & draft discovery ---

function cardRequestsNewStudioBundle(cardText) {
  const publicPart = cardText.split(/^<!--\s*agent\s*-->$/m)[0] ?? cardText
  const lines = publicPart.replace(/\r\n/g, '\n').split('\n')
  let fence = null
  let inStudioPreview = false
  const studioLines = []

  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence)) fence = null
      continue
    }
    const opened = fenceMatch(line)
    if (opened) {
      fence = opened
      continue
    }
    if (!inStudioPreview) {
      if (/<Preview\b[^>]*\bid\s*=\s*["']studio["'][^>]*>/i.test(line)) {
        inStudioPreview = true
        const afterOpen = line.replace(/^.*?<Preview\b[^>]*>/i, '')
        if (/<\/Preview>/i.test(afterOpen)) {
          studioLines.push(afterOpen.replace(/<\/Preview>.*$/i, ''))
          inStudioPreview = false
        } else if (afterOpen) {
          studioLines.push(afterOpen)
        }
      }
      continue
    }
    if (/<\/Preview>/i.test(line)) {
      studioLines.push(line.replace(/<\/Preview>.*$/i, ''))
      inStudioPreview = false
      continue
    }
    studioLines.push(line)
  }

  const previewBody = studioLines.join('\n')
  const assetRegex = /<Asset\b([\s\S]*?)\/?>/g
  let match
  while ((match = assetRegex.exec(previewBody)) !== null) {
    const attrs = match[1]
    const bundleMatch = /\bbundle\s*=\s*["']asset:([^"']+?)["']/.exec(attrs)
    if (!bundleMatch) continue
    const normalized = bundleMatch[1].replace(/\/+$/, '')
    if (normalized === STUDIO_BUNDLE_TARGET) return true
  }
  return false
}

function discoverDraftDir(assetDir) {
  const defaultDraft = path.join(assetDir, 'draft')
  if (fs.existsSync(defaultDraft)) {
    if (!fs.statSync(defaultDraft).isDirectory()) {
      fail(`${defaultDraft} exists but is not a directory.`)
    }
    return defaultDraft
  }

  if (!fs.existsSync(assetDir)) {
    fail(`task asset folder not found: ${assetDir}. Save the new Studio draft in ${defaultDraft}/ before running akb task validate.`)
  }

  const candidates = []
  const versioned = []
  for (const entry of fs.readdirSync(assetDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.') || entry.name === 'studio-review' || entry.name === 'trial') continue
    const dir = path.join(assetDir, entry.name)
    if (!fs.existsSync(path.join(dir, 'STUDIO.md'))) continue
    if (fs.existsSync(path.join(dir, 'version.json'))) {
      versioned.push(entry.name)
    } else {
      candidates.push(dir)
    }
  }

  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) {
    const names = candidates.map(c => path.basename(c)).join(', ')
    fail(`multiple new Studio draft folders found (${names}). Place the draft in ${defaultDraft}/ so buildPreviews knows which one to compile.`)
  }
  if (versioned.length > 0) {
    fail(`found Studio folder(s) with version.json (${versioned.join(', ')}). Existing Studios should use "akb studio preview <card> --folder <draft> --base <baseline>" instead of bundle="asset:studio-review/studio/".`)
  }
  fail(`card <Preview id="studio"> references bundle="asset:studio-review/studio/", but no draft folder with STUDIO.md (and without version.json) was found under ${assetDir}. Save the draft in ${defaultDraft}/.`)
}

function runMockupCheckIfPresent(studioDir) {
  const checkScript = path.join(studioDir, 'skills', 'ui-mockup', 'scripts', 'check-mockup.mjs')
  if (!fs.existsSync(checkScript)) return
  const result = spawnSync(process.execPath, [checkScript, '--studio', 'check'], {
    cwd: studioDir,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error) {
    fail(`failed to run check-mockup.mjs: ${result.error.message}`)
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const studioDir = process.env.AKB_STUDIO_DIR
    ? path.resolve(process.env.AKB_STUDIO_DIR)
    : path.resolve(scriptDir, '..')

  const args = process.argv.slice(2)
  const draftIdx = args.indexOf('--draft')
  if (draftIdx !== -1) {
    const draftArg = args[draftIdx + 1]
    if (!draftArg) fail('missing path after --draft')
    const outIdx = args.indexOf('--out')
    const outArg = outIdx !== -1 ? args[outIdx + 1] : undefined
    if (outIdx !== -1 && !outArg) fail('missing path after --out')
    const outDir = outArg
      ? path.resolve(outArg)
      : path.resolve(draftArg, '..', STUDIO_BUNDLE_TARGET)
    const outFile = compileDraft(draftArg, outDir, studioDir)
    process.stdout.write(`Built ${outFile}\n`)
    return
  }

  const assetDir = process.env.AKB_ASSET_DIR ? path.resolve(process.env.AKB_ASSET_DIR) : ''
  const cardFile = process.env.AKB_CARD_FILE ? path.resolve(process.env.AKB_CARD_FILE) : ''

  if (cardFile && fs.existsSync(cardFile)) {
    const cardText = fs.readFileSync(cardFile, 'utf8')
    if (cardRequestsNewStudioBundle(cardText)) {
      if (!assetDir) {
        fail('AKB_ASSET_DIR is required when card <Preview id="studio"> references bundle="asset:studio-review/studio/".')
      }
      const draftDir = discoverDraftDir(assetDir)
      compileDraft(draftDir, path.join(assetDir, STUDIO_BUNDLE_TARGET), studioDir)
    }
  }

  runMockupCheckIfPresent(studioDir)
}

main()
