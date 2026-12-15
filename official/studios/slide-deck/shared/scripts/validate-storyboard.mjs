#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { parseDocument, stringify } from 'yaml'

const VERSION = 1
const ROOT_FIELDS = ['version', 'size', 'slides']
const SLIDE_FIELDS = ['id', 'title', 'copy', 'notes', 'layout', 'assets', 'preview']
const FRAME_FIELDS = ['src', 'alt']
const FRAME_TYPES = ['png', 'jpg', 'jpeg', 'webp', 'gif']
const PAGE_TYPES = ['html', 'tsx']
const MAX_FRAME_WIDTH = 1280
const SLIDE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/

function assetRoot(dir) {
  for (let folder = dir; path.dirname(folder) !== folder; folder = path.dirname(folder)) {
    if (/^[1-9]\d*$/.test(path.basename(folder)) && path.basename(path.dirname(folder)) === 'assets') return folder
  }
  return dir
}

function assetFile(src, dir, root) {
  let name
  try { name = decodeURIComponent(src) } catch { return null }
  if (!name || name.startsWith('/') || /[:\\\x00-\x1f]/.test(name)) return null
  const file = path.resolve(dir, name)
  return file.startsWith(root + path.sep) ? file : null
}

/** Width in pixels read from a PNG, GIF, JPEG or WebP header — null when it is none of them. */
function imageWidth(b) {
  const u16be = (i) => (b[i] << 8) | b[i + 1]
  const u16le = (i) => b[i] | (b[i + 1] << 8)
  const ascii = (i, n) => String.fromCharCode(...b.subarray(i, i + n))
  if (b.length >= 24 && b[0] === 0x89 && ascii(1, 3) === 'PNG') return ((b[16] << 24) >>> 0) + (b[17] << 16) + (b[18] << 8) + b[19]
  if (b.length >= 10 && ascii(0, 4) === 'GIF8') return u16le(6)
  if (b.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const chunk = ascii(12, 4)
    if (chunk === 'VP8 ') return u16le(26) & 0x3fff
    if (chunk === 'VP8L') return 1 + (((b[22] & 0x3f) << 8) | b[21])
    if (chunk === 'VP8X') return 1 + (b[24] | (b[25] << 8) | (b[26] << 16))
    return null
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null
      const marker = b[i + 1]
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return u16be(i + 7)
      i += 2 + u16be(i + 2)
    }
  }
  return null
}

function describe(value) {
  if (value === undefined) return 'no value'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'string') return value.trim() ? `the string ${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)}` : 'a blank string'
  if (typeof value === 'object') return 'an object'
  return `${typeof value} ${JSON.stringify(value)}`
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v) => typeof v === 'string' && v.trim() !== ''

/** A file inside `dir`, symlinks resolved — null when absent or when it leads out. */
function inside(dir, name) {
  try {
    const root = fs.realpathSync(dir)
    const real = fs.realpathSync(name)
    return real.startsWith(root + path.sep) && fs.statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

function validate(file, receive) {
  const diagnostics = []
  const add = (code, pointer, expected, actual) => diagnostics.push({ file, code, pointer, expected, actual })
  if (!/\.ya?ml$/i.test(file)) {
    add('extension', '', 'a .yaml or .yml deck source', path.extname(file))
    return diagnostics
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    add('file-missing', '', 'the YAML deck source', 'no such file')
    return diagnostics
  }
  const dir = path.dirname(path.resolve(file))
  const root = assetRoot(dir)
  const source = fs.readFileSync(file, 'utf8')
  const document = parseDocument(source, { prettyErrors: false })
  let data
  try {
    if (document.errors.length) throw document.errors[0]
    data = document.toJS()
  } catch (error) {
    const before = source.slice(0, error.pos?.[0] ?? 0).split('\n')
    diagnostics.push({ file, code: 'syntax', pointer: '', expected: 'valid YAML', actual: error.message, line: before.length, column: before.at(-1).length + 1 })
    return diagnostics
  }

  const fields = (value, pointer, allowed) => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) add('unknown-field', `${pointer}/${key}`, `only ${allowed.join(', ')}`, `an unknown field ${JSON.stringify(key)}`)
    }
  }
  const required = (value, pointer, key, expected, ok) => {
    const v = value[key]
    if (ok(v)) return true
    add(v === undefined ? 'missing-field' : 'invalid-value', `${pointer}/${key}`, expected, describe(v))
    return false
  }
  const nonblank = 'a non-blank string'

  if (!isObject(data)) {
    add('invalid-value', '', 'an object with version and slides', describe(data))
    return diagnostics
  }
  fields(data, '', ROOT_FIELDS)
  if (typeof data.version === 'number' && data.version !== VERSION) add('unsupported-version', '/version', `version ${VERSION}`, describe(data.version))
  else required(data, '', 'version', `the number ${VERSION}`, (v) => v === VERSION)
  if (data.size !== undefined && required(data, '', 'size', 'an object with width and height', isObject)) {
    fields(data.size, '/size', ['width', 'height'])
    const pixels = (v) => Number.isInteger(v) && v > 0
    required(data.size, '/size', 'width', 'a whole number of pixels above 0', pixels)
    required(data.size, '/size', 'height', 'a whole number of pixels above 0', pixels)
  }
  if (!required(data, '', 'slides', 'an array of slides in page order', Array.isArray)) return diagnostics
  if (!data.slides.length) add('no-slides', '/slides', 'at least one slide', 'an empty array')

  const frameAt = (frame, at) => {
    if (!isObject(frame)) { add('invalid-value', at, 'an object with src and alt', describe(frame)); return }
    fields(frame, at, FRAME_FIELDS)
    required(frame, at, 'alt', `${nonblank} describing the picture`, text)
    if (!required(frame, at, 'src', `${nonblank}: the page or image path`, text)) return
    const target = assetFile(frame.src, dir, root)
    const ext = path.extname(frame.src).slice(1).toLowerCase()
    if (!target || ![...FRAME_TYPES, ...PAGE_TYPES].includes(ext)) {
      add('frame-path', `${at}/src`, 'a supported file relative to this deck within the task asset folder', JSON.stringify(frame.src))
      return
    }
    const real = inside(root, target)
    if (PAGE_TYPES.includes(ext)) {
      if (!real) add('frame-missing', `${at}/src`, "a page in this task's asset folder", 'no such file')
      return
    }
    const expected = `a readable image at most ${MAX_FRAME_WIDTH}px wide`
    if (!real) { add('frame-missing', `${at}/src`, expected, 'no such file'); return }
    const width = imageWidth(fs.readFileSync(real))
    if (width === null || width <= 0) add('frame-unreadable', `${at}/src`, expected, 'not a PNG, JPEG, WebP or GIF image')
    else if (width > MAX_FRAME_WIDTH) add('frame-too-wide', `${at}/src`, expected, `${width}px wide`)
  }

  const strings = (value, at, key, expected) => {
    if (required(value, at, key, expected, Array.isArray)) {
      value[key].forEach((c, k) => { if (!text(c)) add('invalid-value', `${at}/${key}/${k}`, nonblank, describe(c)) })
    }
  }

  const ids = new Map()
  data.slides.forEach((slide, i) => {
    const at = `/slides/${i}`
    if (!isObject(slide)) { add('invalid-value', at, 'a slide object', describe(slide)); return }
    fields(slide, at, SLIDE_FIELDS)
    if (required(slide, at, 'id', 'a stable lowercase slide ID such as "cover"', (v) => typeof v === 'string' && SLIDE_ID.test(v))) {
      if (ids.has(slide.id)) add('duplicate-id', `${at}/id`, 'an ID no other slide uses', `${JSON.stringify(slide.id)}, already used at /slides/${ids.get(slide.id)}/id`)
      else ids.set(slide.id, i)
    }
    required(slide, at, 'title', nonblank, text)
    if (slide.copy !== undefined) strings(slide, at, 'copy', 'an array of non-blank strings, or leave the field out')
    if (slide.notes !== undefined) required(slide, at, 'notes', 'the speaker notes, or leave the field out', (v) => typeof v === 'string')
    required(slide, at, 'layout', `${nonblank}: the recipe layout this slide uses`, text)
    strings(slide, at, 'assets', 'an array of the images, charts and files the slide uses, or [] for none')
    if (Array.isArray(slide.assets)) slide.assets.forEach((source, index) => {
      if (!text(source)) return
      const target = assetFile(source, dir, root)
      const pointer = `${at}/assets/${index}`
      if (!target) add('asset-path', pointer, 'a file relative to this deck within the task asset folder', JSON.stringify(source))
      else if (!inside(root, target)) add('asset-missing', pointer, 'a file in the task asset folder', 'no such file')
    })
    if (required(slide, at, 'preview', 'an object with src and alt', isObject)) frameAt(slide.preview, `${at}/preview`)
  })
  if (!diagnostics.length) receive(data)
  return diagnostics
}

function formatDiagnostic(d) {
  const where = d.line ? `line ${d.line}, column ${d.column}` : d.pointer || '(file)'
  return `${d.file}: ${where} [${d.code}]: found ${d.actual}; expected ${d.expected}.`
}

const args = process.argv.slice(2)
const files = args.filter(arg => !arg.startsWith('--'))
if (files.length !== 1 || args.some(arg => arg.startsWith('--') && !['--json', '--write-preview'].includes(arg))) {
  process.stderr.write('usage: node validate-storyboard.mjs <deck.yaml|deck.yml> [--write-preview] [--json]\n')
  process.exit(2)
}
const [file] = files
let deck
const diagnostics = validate(file, data => { deck = data })
if (deck && args.includes('--write-preview')) {
  const dir = fs.realpathSync(path.dirname(path.resolve(file)))
  const list = path.join(dir, 'storyboard.yaml')
  const notes = path.join(dir, 'notes.md')
  try {
    if ([list, notes].some(output => fs.lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink()) ||
        fs.realpathSync(file) === list) {
      throw new Error('Preview outputs must be regular files separate from the deck source.')
    }
    const speakerNotes = deck.slides.flatMap((slide, index) => slide.notes?.trim()
      ? [`## ${index + 1}. ${slide.title.replace(/\s+/g, ' ')}\n\n${slide.notes.trim()}`] : [])
    fs.writeFileSync(list, stringify(deck.slides.map(({ title, preview }) => ({ src: preview.src, label: title, alt: preview.alt }))))
    if (speakerNotes.length) fs.writeFileSync(notes, speakerNotes.join('\n\n') + '\n')
    else fs.rmSync(notes, { force: true })
  } catch (error) {
    diagnostics.push({ file, code: 'preview-output', pointer: '', expected: 'writable preview files', actual: error.message })
  }
}
if (args.includes('--json')) process.stdout.write(`${JSON.stringify(diagnostics, null, 2)}\n`)
else if (diagnostics.length) process.stderr.write(diagnostics.map(formatDiagnostic).join('\n') + '\n')
else process.stdout.write(`${file}: valid\n`)
process.exitCode = diagnostics.length ? 1 : 0
