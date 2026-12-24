// Zero-dependency YAML parser & serializer shared by all Screen Demo scripts.
import fs from 'node:fs'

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
  let depth = 0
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
      else if (ch === '[' || ch === '{') depth++
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
      else if (depth === 0 && ch === ':' && (i === text.length - 1 || text[i + 1] === ' ' || text[i + 1] === '\t')) {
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
      } else buf += ch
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
      else buf += ch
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
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) return Number(s)
  return s
}

export function parseYaml(source) {
  const clean = source.startsWith('\uFEFF') ? source.slice(1) : source
  const trimmedStart = clean.trimStart()
  if (trimmedStart.startsWith('{') || trimmedStart.startsWith('[')) {
    try {
      return JSON.parse(clean)
    } catch {
      // Fall through to full YAML parser
    }
  }

  const rawLines = clean.split(/\r?\n/)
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
      if (info.indent === 0 && (info.trimmed === '---' || info.trimmed === '...')) { idx++; continue }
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
    if (cleanRest) return parseScalar(cleanRest, lineNo)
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

function formatScalar(val) {
  if (val === null || val === undefined) return 'null'
  if (typeof val === 'boolean') return val ? 'true' : 'false'
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'null'
  const s = String(val)
  if (
    s === '' ||
    s === 'true' ||
    s === 'false' ||
    s === 'null' ||
    s === '~' ||
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s) ||
    /^\s|\s$/.test(s) ||
    /[:#\[\]{},&*!|>'"%@`\\\n\r\t]/.test(s) ||
    s.startsWith('- ') ||
    s.startsWith('? ')
  ) {
    return JSON.stringify(s)
  }
  return s
}

function formatKey(key) {
  return /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key) ? key : JSON.stringify(key)
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

export function stringifyYaml(value, indent = 0) {
  const pad = ' '.repeat(indent)

  if (value === null || value === undefined || typeof value !== 'object') {
    return formatScalar(value)
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const lines = []
    for (const item of value) {
      if (isPlainObject(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined)
        if (entries.length === 0) {
          lines.push(`${pad}- {}`)
          continue
        }
        entries.forEach(([k, v], idx) => {
          const prefix = idx === 0 ? `${pad}- ` : `${pad}  `
          const keyStr = formatKey(k)
          if (v === null || typeof v !== 'object' || (Array.isArray(v) && v.length === 0) || (isPlainObject(v) && Object.keys(v).length === 0)) {
            lines.push(`${prefix}${keyStr}: ${stringifyYaml(v, indent + 4)}`)
          } else {
            lines.push(`${prefix}${keyStr}:`)
            lines.push(stringifyYaml(v, indent + 4))
          }
        })
      } else if (Array.isArray(item) && item.length > 0) {
        lines.push(`${pad}-`)
        lines.push(stringifyYaml(item, indent + 2))
      } else {
        lines.push(`${pad}- ${stringifyYaml(item, indent + 2)}`)
      }
    }
    return lines.join('\n')
  }

  const entries = Object.entries(value).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return '{}'
  const lines = []
  for (const [k, v] of entries) {
    const keyStr = formatKey(k)
    if (v === null || typeof v !== 'object' || (Array.isArray(v) && v.length === 0) || (isPlainObject(v) && Object.keys(v).length === 0)) {
      lines.push(`${pad}${keyStr}: ${stringifyYaml(v, indent + 2)}`)
    } else {
      lines.push(`${pad}${keyStr}:`)
      lines.push(stringifyYaml(v, indent + 2))
    }
  }
  return lines.join('\n')
}

export function readYamlFile(filePath) {
  return parseYaml(fs.readFileSync(filePath, 'utf8'))
}

export function writeYamlFile(filePath, value) {
  fs.writeFileSync(filePath, stringifyYaml(value) + '\n')
}
