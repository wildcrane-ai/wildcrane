#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif'])
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov'])
const PROJECT_PREFIX = 'project:'
const BLOCKED_PROJECT_SEGMENTS = new Set(['.git', '.akb', '.ssh', '.aws', '.npmrc', '.netrc'])

function fail(message) {
  process.stderr.write(`build-previews: ${message}\n`)
  process.exit(1)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function isBlockedProjectRelPath(relPath) {
  for (const seg of relPath.split('/')) {
    const lower = seg.toLowerCase()
    if (BLOCKED_PROJECT_SEGMENTS.has(lower)) return true
    if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) return true
    if (lower.endsWith('.pem') || lower.endsWith('.key')) return true
  }
  return false
}

function decodeFilePath(source) {
  try { return decodeURIComponent(source) } catch { return source }
}

function projectAssetPath(source) {
  if (!source.startsWith(PROJECT_PREFIX)) return null
  const file = decodeFilePath(source.slice(PROJECT_PREFIX.length))
  if (!file || file.length > 1024 || file.startsWith('/') || file.endsWith('/') || /[\\:\u0000-\u001f\u007f]/.test(file)) return null
  if (file.split('/').some(part => !part || part === '.' || part === '..')) return null
  if (isBlockedProjectRelPath(file)) return null
  return file
}

function encodeRelativePath(relPath) {
  return relPath.split('/').map(encodeURIComponent).join('/')
}

function encodeProjectRef(relPath) {
  return PROJECT_PREFIX + encodeRelativePath(relPath)
}

function assertProjectRef(ref, projectDir, label) {
  const relPath = projectAssetPath(ref)
  if (relPath === null) {
    fail(`${label} (${ref}) is not a valid project:<rel-path> reference or points to a restricted project path.`)
  }
  if (!projectDir) {
    fail(`${label} (${ref}) requires AKB_PROJECT_DIR (or --project-dir <path>) to resolve project: references.`)
  }
  const resolvedRoot = path.resolve(projectDir)
  if (!fs.existsSync(resolvedRoot)) {
    fail(`${label} (${ref}) project directory not found: ${resolvedRoot}.`)
  }
  const realRoot = fs.realpathSync(resolvedRoot)
  const resolved = path.resolve(realRoot, relPath)
  if (!resolved.startsWith(realRoot + path.sep)) {
    fail(`${label} (${ref}) resolves outside project root.`)
  }
  const lstat = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (!lstat) {
    fail(`${label} (${ref}) not found at ${resolved}.`)
  }
  if (lstat.isSymbolicLink()) {
    fail(`${label} (${ref}) cannot use symbolic links.`)
  }
  const realFile = fs.realpathSync(resolved)
  if (realFile !== resolved || !realFile.startsWith(realRoot + path.sep)) {
    fail(`${label} (${ref}) cannot use symbolic links.`)
  }
  if (!lstat.isFile()) {
    fail(`${label} (${ref}) is not a file at ${resolved}.`)
  }
  return { src: encodeProjectRef(relPath), relPath }
}

function assertLocalRelative(relPath, baseDir, label) {
  if (typeof relPath !== 'string' || !relPath.trim()) fail(`${label} must be a non-empty relative path.`)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    fail(`${label} (${relPath}) must be a local relative path inside ${path.basename(baseDir)}/ or project:<rel-path>.`)
  }
  const normalized = path.posix.normalize(relPath.replaceAll('\\', '/'))
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    fail(`${label} (${relPath}) cannot traverse outside ${path.basename(baseDir)}/.`)
  }
  const resolved = path.resolve(baseDir, normalized)
  const root = path.resolve(baseDir)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    fail(`${label} (${relPath}) resolves outside ${path.basename(baseDir)}/.`)
  }
  const lstat = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (!lstat) {
    fail(`${label} (${relPath}) not found at ${resolved}.`)
  }
  if (lstat.isSymbolicLink()) {
    fail(`${label} (${relPath}) cannot use symbolic links.`)
  }
  const realRoot = fs.realpathSync(root)
  const realResolved = fs.realpathSync(resolved)
  if (realResolved !== realRoot && !realResolved.startsWith(realRoot + path.sep)) {
    fail(`${label} (${relPath}) resolves outside ${path.basename(baseDir)}/.`)
  }
  if (!lstat.isFile()) {
    fail(`${label} (${relPath}) not found at ${resolved}.`)
  }
  return normalized
}

function assertMediaRef(value, baseDir, projectDir, label) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must be a non-empty path.`)
  if (value.startsWith(PROJECT_PREFIX)) return assertProjectRef(value, projectDir, label)
  const normalized = assertLocalRelative(value, baseDir, label)
  return { src: encodeRelativePath(normalized), relPath: normalized }
}

function formatTime(seconds) {
  const tenths = Math.round(Math.max(0, Number(seconds) || 0) * 10)
  const mins = Math.floor(tenths / 600)
  const remTenths = tenths - mins * 600
  const whole = Math.floor(remTenths / 10)
  const tenth = remTenths % 10
  return `${mins}:${String(whole).padStart(2, '0')}.${tenth}`
}

function formatDuration(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  return `${s.toFixed(1)}s`
}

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
        const rest = text.slice(i + 1).trim()
        return [parseKey(rawKey), rest]
      }
    }
  }
  return null
}

function parseKey(raw) {
  if (raw.startsWith('"') && raw.endsWith('"')) return JSON.parse(raw)
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'")
  return raw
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
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s)
  return s
}

function parseYaml(source) {
  const clean = source.startsWith('\uFEFF') ? source.slice(1) : source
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

function validateAndNormalize(shotsFile, projectDir) {
  const dir = path.dirname(shotsFile)
  let raw
  try {
    raw = parseYaml(fs.readFileSync(shotsFile, 'utf8'))
  } catch (error) {
    fail(`invalid YAML in ${shotsFile}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`${shotsFile} must be a YAML mapping (object).`)
  }
  if (!Array.isArray(raw.shots) || raw.shots.length === 0) {
    fail(`${shotsFile} must contain a non-empty "shots" list.`)
  }

  const language = raw.language === 'en' ? 'en' : raw.language === 'zh' ? 'zh' : 'auto'
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  const hasAudio = typeof raw.audio === 'string' && raw.audio.trim() !== ''
  const audio = hasAudio ? assertMediaRef(raw.audio, dir, projectDir, 'audio').src : null

  const seenIds = new Set()
  let prevEnd = 0
  const shots = raw.shots.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail(`shots[${idx}] must be an object.`)
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id) fail(`shots[${idx}] is missing a non-empty string "id".`)
    if (seenIds.has(id)) fail(`duplicate shot id "${id}" in ${shotsFile}.`)
    seenIds.add(id)

    const start = Number(item.start)
    const end = Number(item.end)
    if (!Number.isFinite(start) || start < 0) fail(`shot "${id}" has invalid start (${item.start}).`)
    if (!Number.isFinite(end) || end <= start) fail(`shot "${id}" must have end > start (${start}..${end}).`)
    if (idx > 0 && start < prevEnd - 0.02) {
      fail(`shot "${id}" overlaps previous shot (start ${start} < previous end ${prevEnd}).`)
    }
    prevEnd = end

    const name = typeof item.name === 'string'
      ? item.name.trim()
      : typeof item.title === 'string' ? item.title.trim() : ''
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    const notes = typeof item.notes === 'string' ? item.notes.trim() : ''

    const rawMedia = item.media === undefined || item.media === null ? [] : item.media
    if (!Array.isArray(rawMedia)) fail(`shot "${id}" field "media" must be an array.`)
    const media = rawMedia.map((m, mIdx) => {
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        fail(`shot "${id}" media[${mIdx}] must be an object.`)
      }
      const resolved = assertMediaRef(m.src, dir, projectDir, `shot "${id}" media[${mIdx}].src`)
      const ext = path.posix.extname(resolved.relPath).toLowerCase()
      let kind
      if (IMAGE_EXTS.has(ext)) kind = 'image'
      else if (VIDEO_EXTS.has(ext)) kind = 'video'
      else fail(`shot "${id}" media[${mIdx}].src (${m.src}) has unsupported media extension "${ext}".`)

      const fallbackName = path.posix.basename(resolved.relPath)
      const label = typeof m.label === 'string' ? m.label.trim() : ''
      const alt = typeof m.alt === 'string' ? m.alt.trim() : label || fallbackName
      return { src: resolved.src, kind, label: label || fallbackName, alt }
    })

    return { id, name, start, end, text, notes, media }
  })

  return { title, language, audio, shots }
}

function renderMediaItem(item, shotId) {
  const safeSrc = escapeHtml(item.src)
  const safeLabel = escapeHtml(item.label)
  const safeAlt = escapeHtml(item.alt)
  const zoom = `title="${safeLabel}" data-zoom-kind="${item.kind}" data-zoom-label="${safeLabel}" data-zoom-alt="${safeAlt}" data-zoom-shot="${escapeHtml(shotId)}"`
  if (item.kind === 'video') {
    return `<figure class="media-card is-video">
      <div class="media-stage">
        <video src="${safeSrc}" controls muted playsinline preload="metadata"></video>
        <button type="button" class="zoom-trigger video-zoom" ${zoom}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4" />
          </svg>
        </button>
      </div>
      <figcaption class="media-cap" title="${safeLabel}">${safeLabel}</figcaption>
    </figure>`
  }
  return `<button type="button" class="media-stage zoom-trigger" ${zoom}>
    <img src="${safeSrc}" alt="${safeAlt}" loading="lazy" />
  </button>`
}

function renderHtml(data) {
  const htmlLang = data.language === 'en' ? 'en' : 'zh-CN'
  const docTitle = data.title || (data.language === 'en' ? 'Shot Media' : '逐镜素材')

  const rowsHtml = data.shots.map((shot) => {
    const hasMedia = shot.media.length > 0
    const timeRange = `${formatTime(shot.start)} – ${formatTime(shot.end)}`
    const nameHtml = shot.name
      ? `<span class="shot-name">${escapeHtml(shot.name)}</span>`
      : ''
    const durationControl = data.audio
      ? `<button type="button" class="play-btn" data-play-shot="${escapeHtml(shot.id)}" data-start="${shot.start}" data-end="${shot.end}">
          <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="currentColor">
            <path d="M4 3.6a1 1 0 0 1 1.5-.86l7.4 4.4a1 1 0 0 1 0 1.72l-7.4 4.4A1 1 0 0 1 4 12.4Z"/>
            <rect x="3.2" y="3.2" width="9.6" height="9.6" rx="1.5"/>
          </svg>
          ${formatDuration(shot.end - shot.start)}
        </button>`
      : `<span class="shot-duration">${formatDuration(shot.end - shot.start)}</span>`
    const textHtml = shot.text
      ? `<p class="shot-text">${escapeHtml(shot.text)}</p>`
      : data.audio
        ? `<p class="shot-text is-empty" data-i18n="noSpeech"></p>`
        : ''
    const notesHtml = shot.notes
      ? `<div class="shot-note">${escapeHtml(shot.notes)}</div>`
      : ''

    const mediaHtml = hasMedia
      ? `<div class="media-grid">${shot.media.map(m => renderMediaItem(m, shot.id)).join('')}</div>`
      : ''

    return `<article class="shot-row" data-shot-id="${escapeHtml(shot.id)}">
      <div class="shot-script">
        <div class="shot-meta">
          <span class="shot-id">${escapeHtml(shot.id)}</span>
          ${nameHtml}
          <span class="shot-time">${escapeHtml(timeRange)}</span>
          ${durationControl}
        </div>
        ${textHtml}
        ${notesHtml}
      </div>
      ${mediaHtml}
    </article>`
  }).join('\n')

  const payload = {
    language: data.language,
  }

  return `<!doctype html>
<html lang="${htmlLang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(docTitle)}</title>
  <style>
    :root {
      --bg: #ffffff;
      --stage: #f5f5f5;
      --rule: #e9e8e7;
      --ink: #1e1d1c;
      --ink-soft: #686766;
      --accent: #b83e13;
      --accent-soft: #fff1e9;
      --note-bg: #fef7ec;
      --note-border: #f2d3a2;
      --note-ink: #8a4b08;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--ink);
      font-family: system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 14px;
      line-height: 1.5;
      overflow-wrap: anywhere;
      -webkit-font-smoothing: antialiased;
    }
    button { font: inherit; cursor: pointer; touch-action: manipulation; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    #app {
      max-width: 800px;
      margin: auto;
      padding-inline: clamp(14px, 3vw, 22px);
    }
    .shot-row {
      padding-block: 10px 12px;
    }
    .shot-row + .shot-row { border-top: 1px solid var(--rule); }
    .shot-script {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .shot-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px 10px;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      color: var(--ink-soft);
    }
    .shot-id {
      font-weight: 650;
      font-size: 13px;
      color: #323235;
    }
    .shot-name {
      font-weight: 550;
      color: var(--ink);
    }
    .shot-duration {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-left: auto;
      height: 24px;
      padding-inline: 10px;
      border-radius: 999px;
      background: var(--stage);
      color: var(--ink-soft);
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      line-height: 1;
      white-space: nowrap;
    }
    .play-btn {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-left: auto;
      gap: 4px;
      min-width: 64px;
      height: 26px;
      padding-inline: 9px 11px;
      border-radius: 999px;
      border: 0;
      background: var(--stage);
      color: #454442;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      line-height: 1;
      white-space: nowrap;
    }
    .play-btn::after {
      content: "";
      position: absolute;
      inset: -9px -3px;
    }
    .play-btn rect, .is-playing .play-btn path { display: none; }
    .is-playing .play-btn rect { display: block; }
    @media (hover: hover) {
      .play-btn:hover { color: var(--accent); background: var(--accent-soft); }
    }
    .is-playing .play-btn {
      color: var(--accent);
      background: linear-gradient(to right, #ffd7c4 var(--progress, 0%), var(--accent-soft) 0);
    }
    .is-playing .shot-text { color: var(--accent); }
    .shot-text {
      font-size: 15px;
      line-height: 1.55;
      text-wrap: balance;
    }
    .shot-text.is-empty {
      color: var(--ink-soft);
      font-style: italic;
      font-size: 13px;
    }
    .shot-note {
      margin-top: 2px;
      padding: 6px 10px;
      border-radius: 6px;
      background: var(--note-bg);
      border: 1px solid var(--note-border);
      color: var(--note-ink);
      font-size: 12.5px;
      line-height: 1.45;
    }
    .media-grid {
      --thumb: 112px;
      display: grid;
      grid-template-columns: repeat(auto-fill, min(100%, var(--tile, var(--thumb))));
      place-items: start;
      margin-top: 9px;
      gap: 10px;
    }
    @media (max-width: 480px) {
      .media-grid { --thumb: clamp(96px, 50vw - 19px, 128px); }
    }
    .media-grid:has(video) { --tile: 132px; }
    .media-card {
      max-width: 100%;
    }
    .media-stage {
      position: relative;
      display: block;
      max-width: 100%;
      border: 0;
      border-radius: 8px;
      background: transparent;
      overflow: hidden;
    }
    .media-stage :is(img, video) {
      display: block;
      max-width: 100%;
      max-height: var(--thumb);
      object-fit: contain;
    }
    .media-stage video {
      min-width: min(100%, var(--tile));
      max-height: 240px;
      background: #161616;
    }
    .zoom-trigger {
      position: relative;
      cursor: zoom-in;
    }
    .zoom-trigger::after {
      content: "";
      position: absolute;
      inset: 0;
      border-radius: inherit;
      border: 1px solid rgb(0 0 0 / 7%);
    }
    @media (hover: hover) {
      .zoom-trigger:hover::after { border-color: var(--accent); }
    }
    .video-zoom {
      position: absolute;
      top: 4px;
      right: 4px;
      display: grid;
      place-items: center;
      width: 36px;
      height: 36px;
      border: 0;
      border-radius: 6px;
      color: white;
      background: rgb(0 0 0 / 72%);
    }
    .media-cap {
      margin-top: 5px;
      font-size: 12px;
      line-height: 1.4;
      color: var(--ink-soft);
      max-width: 100%;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    html:has(.lightbox[open]) { overflow: hidden; }
    .lightbox {
      width: 100%;
      height: 100%;
      max-width: none;
      max-height: none;
      border: 0;
      padding: 8px 12px 16px;
      background: #191919;
      color: white;
    }
    .lightbox[open] {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr);
      gap: 8px;
    }
    .lightbox-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-left: 4px;
      font-size: 13px;
    }
    #lightbox-caption {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .lightbox-x {
      flex: none;
      width: 44px;
      height: 44px;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: inherit;
    }
    .lightbox-x:is(:hover, :focus-visible) { background: rgb(255 255 255 / 15%); }
    .lightbox :is(img, video) {
      place-self: center;
      max-width: 100%;
      max-height: 100%;
      background: var(--bg);
      border-radius: 6px;
    }
  </style>
</head>
<body>
  <main id="app">
    <section class="shots" id="shots-list">
      ${rowsHtml}
    </section>
  </main>
  ${data.audio ? `<audio id="narration-audio" src="${escapeHtml(data.audio)}" preload="metadata"></audio>` : ''}
  <dialog class="lightbox" id="lightbox" aria-labelledby="lightbox-caption">
    <div class="lightbox-bar">
      <span id="lightbox-caption"></span>
      <button type="button" class="lightbox-x" id="lightbox-x" autofocus>
        <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M6 6L18 18M6 18L18 6"/>
        </svg>
      </button>
    </div>
    <img id="lightbox-img" alt="" hidden />
    <video id="lightbox-video" controls muted playsinline hidden></video>
  </dialog>
  <script>
    (() => {
      const META = ${safeJsonForScript(payload)};
      const sdk = window.wildcranePreview;
      const app = document.getElementById('app');
      const audio = document.getElementById('narration-audio');
      const lightbox = document.getElementById('lightbox');
      const lightboxImg = document.getElementById('lightbox-img');
      const lightboxVideo = document.getElementById('lightbox-video');
      const lightboxCaption = document.getElementById('lightbox-caption');
      const lightboxX = document.getElementById('lightbox-x');

      const COPY = {
        zh: {
          noSpeech: '无口播',
          play: '试听', stop: '停止', zoom: '放大', close: '关闭',
        },
        en: {
          noSpeech: 'No speech',
          play: 'Play', stop: 'Stop', zoom: 'Enlarge', close: 'Close',
        },
      };

      let locale = META.language !== 'auto'
        ? META.language
        : (sdk && sdk.context && sdk.context.locale === 'en' ? 'en' : 'zh');
      let activeShot = null;
      let rafId = 0;

      function copy() {
        return COPY[locale === 'en' ? 'en' : 'zh'];
      }

      const MAX_INLINE_HEIGHT = 620;

      function reportHeight() {
        if (!sdk || !sdk.resize) return;
        if (sdk.context && sdk.context.mode === 'fullscreen') return;
        const natural = Math.ceil(app.getBoundingClientRect().height);
        sdk.resize(lightbox.open ? MAX_INLINE_HEIGHT : Math.min(natural, MAX_INLINE_HEIGHT));
      }

      function applyText() {
        const c = copy();
        for (const el of document.querySelectorAll('[data-i18n="noSpeech"]')) el.textContent = c.noSpeech;
        document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
        for (const btn of document.querySelectorAll('[data-play-shot]')) labelPlayer(btn);
        for (const btn of document.querySelectorAll('.zoom-trigger')) {
          btn.setAttribute('aria-label', c.zoom + ' ' + btn.dataset.zoomAlt);
        }
        lightboxX.setAttribute('aria-label', c.close);
      }

      if (sdk) {
        sdk.onContext((ctx) => {
          if (META.language === 'auto' && ctx && ctx.locale) {
            const nextLocale = ctx.locale === 'en' ? 'en' : 'zh';
            if (nextLocale !== locale) {
              locale = nextLocale;
              applyText();
            }
          }
          requestAnimationFrame(reportHeight);
        });
      }

      // Per-shot audio preview
      function labelPlayer(btn) {
        const action = activeShot?.btn === btn ? copy().stop : copy().play;
        btn.setAttribute('aria-label', action + ' ' + btn.dataset.playShot + ' · ' + btn.textContent.trim());
      }

      function stopAudio() {
        if (!activeShot) return;
        const { row, btn } = activeShot;
        activeShot = null;
        cancelAnimationFrame(rafId);
        audio.pause();
        row.classList.remove('is-playing');
        btn.style.removeProperty('--progress');
        labelPlayer(btn);
      }

      function watchAudio() {
        if (!activeShot) return;
        const { start, end, btn } = activeShot;
        if (audio.paused || audio.currentTime >= end - 0.02) return stopAudio();
        const progress = Math.max(0, (audio.currentTime - start) / (end - start));
        btn.style.setProperty('--progress', (progress * 100).toFixed(1) + '%');
        rafId = requestAnimationFrame(watchAudio);
      }

      if (audio) {
        app.addEventListener('click', (e) => {
          const btn = e.target.closest('button[data-play-shot]');
          if (!btn) return;
          if (activeShot?.btn === btn) return stopAudio();
          stopAudio();
          const row = btn.closest('.shot-row');
          const start = Number(btn.dataset.start);
          const shot = { row, btn, start, end: Number(btn.dataset.end) };
          activeShot = shot;
          row.classList.add('is-playing');
          labelPlayer(btn);
          audio.currentTime = start;
          audio.play().then(() => {
            if (activeShot === shot) watchAudio();
          }).catch(() => {
            if (activeShot === shot) stopAudio();
          });
        });
        audio.addEventListener('ended', stopAudio);
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) stopAudio();
        });
      }

      app.addEventListener('click', (e) => {
        const trigger = e.target.closest('.zoom-trigger');
        if (!trigger) return;
        const { zoomAlt, zoomShot, zoomLabel, zoomKind } = trigger.dataset;
        const isVideo = zoomKind === 'video';
        const mediaEl = isVideo ? trigger.previousElementSibling : trigger.querySelector('img');
        const zoomSrc = mediaEl ? mediaEl.getAttribute('src') : '';
        if (!zoomSrc) return;
        lightboxImg.hidden = isVideo;
        lightboxVideo.hidden = !isVideo;
        if (isVideo) {
          mediaEl.pause();
          lightboxVideo.src = zoomSrc;
        } else {
          lightboxImg.src = zoomSrc;
          lightboxImg.alt = zoomAlt;
        }
        lightboxCaption.textContent = zoomShot + ' · ' + zoomLabel;
        lightbox.showModal();
        reportHeight();
      });
      lightbox.addEventListener('close', () => {
        if (!lightboxVideo.hidden) {
          lightboxVideo.pause();
          lightboxVideo.removeAttribute('src');
          lightboxVideo.load();
        }
        reportHeight();
      });
      lightboxX.addEventListener('click', () => lightbox.close());
      lightbox.addEventListener('click', (e) => {
        if (e.target === lightbox) lightbox.close();
      });

      applyText();
      requestAnimationFrame(reportHeight);
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(reportHeight).observe(app);
      }
      window.addEventListener('load', reportHeight);
    })();
  </script>
</body>
</html>
`
}

function buildOne(shotsFile, projectDir) {
  const data = validateAndNormalize(shotsFile, projectDir)
  const outFile = path.join(path.dirname(shotsFile), 'index.html')
  fs.writeFileSync(outFile, renderHtml(data), 'utf8')
  return outFile
}

function parseArgValue(args, flag) {
  const idx = args.indexOf(flag)
  if (idx === -1) return null
  const value = args[idx + 1]
  if (!value || value.startsWith('--')) fail(`missing path after ${flag}`)
  return value
}

function inferProjectDir(explicitDir, ...hints) {
  if (explicitDir) return path.resolve(explicitDir)
  if (process.env.AKB_PROJECT_DIR && process.env.AKB_PROJECT_DIR.trim()) {
    return path.resolve(process.env.AKB_PROJECT_DIR.trim())
  }
  for (const hint of hints) {
    if (!hint) continue
    let cur = path.resolve(hint)
    while (true) {
      if (path.basename(cur) === '.akb') return path.dirname(cur)
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return null
}

function findCardBundles(cardText) {
  const dirs = new Set()
  let inFence = false
  for (const rawLine of cardText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (/^(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence || !line.startsWith('<Asset ')) continue
    const match = /\bbundle\s*=\s*["']asset:([^"']+?)\/?["']/.exec(line)
    if (match) {
      const dir = match[1].replace(/\/+$/, '')
      if (dir) dirs.add(dir)
    }
  }
  return [...dirs]
}

function main() {
  const args = process.argv.slice(2)
  const explicitProjectDir = parseArgValue(args, '--project-dir')
  const shotsTarget = parseArgValue(args, '--shots')
  if (shotsTarget) {
    const resolved = path.resolve(shotsTarget)
    if (!fs.existsSync(resolved)) fail(`shots file not found: ${resolved}`)
    const projectDir = inferProjectDir(explicitProjectDir, process.env.AKB_ASSET_DIR, path.dirname(resolved))
    const out = buildOne(resolved, projectDir)
    process.stdout.write(`Built ${out}\n`)
    return
  }

  const assetDir = process.env.AKB_ASSET_DIR
  const cardFile = process.env.AKB_CARD_FILE
  if (!assetDir) fail('set AKB_ASSET_DIR (via akb task validate) or pass --shots <path/to/shots.yaml>.')

  const projectDir = inferProjectDir(explicitProjectDir, assetDir)
  const targets = new Set()
  const cardText = cardFile && fs.existsSync(cardFile) ? fs.readFileSync(cardFile, 'utf8') : ''
  const bundleDirs = findCardBundles(cardText)

  for (const relDir of bundleDirs) {
    const candidate = path.resolve(assetDir, relDir, 'shots.yaml')
    if (fs.existsSync(candidate)) {
      targets.add(candidate)
    } else if (relDir === 'media' || relDir.endsWith('/media')) {
      fail(`card references bundle="asset:${relDir}/" but ${candidate} is missing.`)
    }
  }

  const defaultShots = path.resolve(assetDir, 'media', 'shots.yaml')
  if (fs.existsSync(defaultShots)) targets.add(defaultShots)

  if (targets.size === 0) return

  for (const shotsFile of targets) {
    buildOne(shotsFile, projectDir)
  }
}

main()
