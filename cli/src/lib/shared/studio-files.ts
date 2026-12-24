import { isMap, parseDocument, Scalar } from 'yaml'
import { editStudioMetadata, parseStudioFile, rewriteStudioSections, studioSectionNames, type StudioCatalogFields, type StudioDef } from '../agent/studio-def.ts'
import { withoutCode, sourcePosition, type SourceProblem } from './preview-blocks.ts'
import { previewComponentNames } from '../../../../preview-components/src/internal/references.ts'
import { DOC_TOPICS, GUIDE_TOPICS } from './guide-topics.ts'
import { studioLocale } from './studio-description.ts'
import { isStudioScreenshot } from './studio-screenshots.ts'
import { readStudioImages, studioBase64Bytes } from './studio-images.ts'

export type StudioFiles = Record<string, string>

export const STUDIO_FILE = 'STUDIO.md'
export const MCP_FILE = 'mcp.json'
export const CARD_TEMPLATE_FILE = 'CARD.md'
export const RULES_FILE = 'shared/RULES.md'
/** Which studio and version a fetched folder came from (#564): written on every read, never stored. */
export const VERSION_FILE = 'version.json'
export const PUBLICATION_FILE = '.publication.json'
export const STUDIO_CATALOG_FILE = 'catalog.json'
export const versionText = (id: string, version: number) => `${JSON.stringify({ id, version })}\n`

const catalogFields = ['category', 'maturity', 'featuredPreviews', 'prompts'] as const

const sectionAliases = [
  { canonical: 'Workflow', legacy: 'Work' },
  { canonical: 'Delivery', legacy: 'Land' },
] as const

export type StudioPackageCatalog = StudioCatalogFields & {
  description?: Record<string, string>
  summaries?: Record<string, string>
  entrypoints?: string[]
  sections?: Partial<Record<'Work' | 'Land', 'Workflow' | 'Delivery'>>
}

export function studioPackageCatalog(files: StudioFiles): StudioPackageCatalog {
  try { return JSON.parse(files[STUDIO_CATALOG_FILE] ?? '{}') ?? {} } catch { return {} }
}

export const studioSource = (files: StudioFiles): string => files[STUDIO_FILE] ?? ''

export function studioDefinitionSource(files: StudioFiles): string {
  let source = studioSource(files)
  const catalog = studioPackageCatalog(files)
  const { description, summaries, sections } = catalog
  const fields = catalogFields.filter(key => catalog[key] !== undefined)
  if (description || summaries || fields.length) {
    source = editStudioMetadata(source, document => {
      if (description) document.set('description', description)
      else if (summaries) document.set('summaries', summaries)
      for (const key of fields) document.set(key, catalog[key])
      return true
    })
  }
  if (sections && typeof sections === 'object' && !Array.isArray(sections)) {
    const restore: Partial<Record<string, string>> = {}
    for (const { canonical, legacy } of sectionAliases) {
      if (sections[legacy] === canonical) restore[legacy] = canonical
    }
    if (Object.keys(restore).length) source = rewriteStudioSections(source, restore)
  }
  return source
}

export function studioDefinitionFiles(files: StudioFiles): StudioFiles {
  const { [STUDIO_CATALOG_FILE]: _catalog, ...definition } = files
  if (definition[STUDIO_FILE]) definition[STUDIO_FILE] = studioDefinitionSource(files)
  return definition
}

/** Keep published Studio files readable by older Runners. */
export function studioPublicationFiles(files: StudioFiles, def: StudioDef): StudioFiles {
  const original = files[STUDIO_FILE]
  if (!original) return files
  const catalog = studioPackageCatalog(files)
  let source = original
  if (def.descriptions || catalogFields.some(key => def[key] !== undefined)) {
    source = editStudioMetadata(source, document => {
      const localized = isMap(document.get('description', true))
      if (localized) {
        document.set('description', def.description)
        catalog.description = def.descriptions
      }
      const moved = catalogFields.filter(key => document.delete(key))
      for (const key of moved) Object.assign(catalog, { [key]: def[key] })
      return localized || moved.length > 0
    })
  }
  const existing = new Set(studioSectionNames(source))
  const rewrite: Partial<Record<string, string>> = {}
  const mapped: Partial<Record<'Work' | 'Land', 'Workflow' | 'Delivery'>> = {}
  for (const { canonical, legacy } of sectionAliases) {
    if (existing.has(canonical) && !existing.has(legacy)) {
      rewrite[canonical] = legacy
      mapped[legacy] = canonical
    }
  }
  if (Object.keys(rewrite).length) {
    source = rewriteStudioSections(source, rewrite)
    catalog.sections = { ...catalog.sections, ...mapped }
  }
  return source === original ? files : { ...files, [STUDIO_FILE]: source,
    [STUDIO_CATALOG_FILE]: JSON.stringify(catalog),
  }
}

const KB = 1024
export const FILE_LIMITS = { file: 2 * KB * KB, total: 10 * KB * KB, count: 500, path: 512 }

/** A marketplace studio's id: `wf_builtin_<folder>`, `-` as `_`. */
export const officialId = (folder: string) => `wf_builtin_${folder.replace(/-/g, '_')}`

/** What is hashed to tell one version of a studio's files from another. */
export const hashInput = (files: StudioFiles) => JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))

export type Checked =
  | { ok: true; def: StudioDef; files: StudioFiles }
  | ({ ok: false; problems: FilesProblem[] } & FilesProblem)

/** What Cloud's approval reads of a studio: whether a card's last approval lands it or archives
 *  it. How many approvals there are is the card's own `stages` (#2154). */
export const landsOf = (_def: StudioDef) => ({ lands: true })

const encoder = new TextEncoder()
export const safeStudioPath = (file: string) =>
  encoder.encode(file).length <= FILE_LIMITS.path && !/[<>:"\\|?*\x00-\x1f\x7f]/.test(file) && file.split('/').every(part =>
    !!part && encoder.encode(part).length <= 255 && !/[. ]$/.test(part) && !/^(?:\.git$|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i.test(part))

const guides = new Set(GUIDE_TOPICS.map(topic => `${topic}.md`))
const docs = new Set([...DOC_TOPICS.map(topic => `${topic}.md`), 'components/index.md',
  ...previewComponentNames.map(name => `components/${name}.md`)])
const cacheReference = /\$(?:\{(WILDCRANE_[A-Z0-9_]+_DIR)\}|(WILDCRANE_[A-Z0-9_]+_DIR)\b)([\\/][^\s`"'<>()[\]{}]*)?/g
const legacyFileRead = /\bakb[ \t]+(?:--(?:board|dir)(?:[ \t]+|=)(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)[ \t]+)*(?:guide|docs|components|studio[ \t]+(?:file|skills)|raw[ \t]+(?:file|components))\b(?!-)/g

function cacheReferenceProblem(prefix: string, suffix: string, files: Record<string, unknown>): string | undefined {
  if (!['WILDCRANE_STUDIO_DIR', 'WILDCRANE_GUIDES_DIR', 'WILDCRANE_DOCS_DIR', 'WILDCRANE_STUDIO_RULES_DIR'].includes(prefix)) {
    return `Unknown cache directory $${prefix}`
  }
  if (!suffix || suffix === '/') return undefined
  let target: string
  try { target = decodeURIComponent(suffix.slice(1)) } catch { return 'Invalid cached resource path' }
  const directory = target.endsWith('/')
  if (directory) target = target.slice(0, -1)
  if (!suffix.startsWith('/') || !safeStudioPath(target)) return 'Unsafe cached resource path'
  const known = prefix === 'WILDCRANE_STUDIO_DIR' ? (!directory && Object.hasOwn(files, target)) || Object.keys(files).some(file => file.startsWith(target + '/'))
    : prefix === 'WILDCRANE_GUIDES_DIR' ? !directory && guides.has(target)
    : prefix === 'WILDCRANE_DOCS_DIR' ? target === 'components' || !directory && docs.has(target)
    : !directory && /^[a-z0-9][a-z0-9-]*\.json$/.test(target)
  if (!known) return `Missing cached resource ${target}`
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const skillFile = (name: string) => 'skills/' + name + '/SKILL.md'
export type StudioSkill = { name: string; description: string }

function skillMetadata(source: string, directory: string): StudioSkill | string {
  const front = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)^---[^\S\r\n]*(?:\r?\n|$)/m.exec(source)
  if (!front || front.index !== 0) return 'Start SKILL.md with YAML frontmatter'
  const doc = parseDocument(front[1]!)
  if (doc.errors.length || !isMap(doc.contents)) return 'Use valid YAML frontmatter with unique keys'
  let data: Record<string, unknown>
  try {
    data = doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown>
  } catch {
    return 'Use literal YAML metadata'
  }
  const { name, description, license, compatibility, metadata, 'allowed-tools': allowedTools, ...extra } = data
  if (name !== directory || !SKILL_NAME.test(directory) || directory.length > 64) return 'Set name to match the containing skill directory (1–64 lowercase letters, digits and single hyphens)'
  if (typeof description !== 'string' || !description.trim() || [...description].length > 1024) return 'Set description to 1–1024 characters'
  if (license !== undefined && typeof license !== 'string') return 'Set license to a string'
  if (compatibility !== undefined && (typeof compatibility !== 'string' || !compatibility.trim() || [...compatibility].length > 500)) return 'Set compatibility to 1–500 characters'
  if (metadata !== undefined && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) || Object.values(metadata).some(value => typeof value !== 'string'))) return 'Set metadata to a map of strings'
  if (allowedTools !== undefined && typeof allowedTools !== 'string') return 'Set allowed-tools to a string'
  if (Object.keys(extra).length) return 'Use standard Agent Skills fields and put custom fields under metadata'
  return { name: directory, description: description.trim().replace(/\s+/g, ' ') }
}

export function studioSkills(files: StudioFiles): StudioSkill[] {
  return Object.keys(files).sort().flatMap(file => {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(file)
    if (!match) return []
    const skill = skillMetadata(files[file]!, match[1]!)
    return typeof skill === 'string' ? [] : [skill]
  })
}

export const isStudioGuide = (file: string) => /^(?:README|ABOUT)(?:\.[a-zA-Z0-9-]+)?\.md$/.test(file)

export const isAboutFile = (file: string) =>
  /^ABOUT(\.[a-z]{2})?\.md$/.test(file) || isStudioScreenshot(file)

/** Its `ABOUT` in `lang`, else English: the Markdown, with each `![caption](screenshots/…)`
 *  line taken out as a screenshot. */
export function aboutFrom(files: StudioFiles, lang: string | null) {
  const text = (lang && files[`ABOUT.${lang}.md`]) || files['ABOUT.md'] || ''
  const screenshots: { url: string; caption: string }[] = []
  const about = text.split('\n').filter((line) => {
    const shot = /^!\[([^\]]*)\]\((screenshots\/[^)\s]+)\)\s*$/.exec(line.trim())
    const url = shot && files[shot[2] as string]
    if (url) screenshots.push({ url, caption: shot[1] as string })
    return !url
  }).join('\n').trim()
  return { about, screenshots }
}

export const studioScreenshotPrefix = (path: string) =>
  'data:' + (path.endsWith('.png') ? 'image/png' : /\.jpe?g$/.test(path) ? 'image/jpeg' : 'image/webp') + ';base64,'

export function studioFileBody(path: string, text: string): { bytes: Uint8Array<ArrayBuffer>; binary: boolean } {
  if (isStudioScreenshot(path)) {
    const prefix = studioScreenshotPrefix(path)
    if (text.startsWith(prefix)) {
      const bytes = studioBase64Bytes(text.slice(prefix.length))
      if (bytes) return { bytes, binary: true }
    }
  }
  const bytes = encoder.encode(text)
  if (new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) !== text) throw Error('Invalid UTF-8.')
  return { bytes, binary: false }
}

export function studioSizeProblem(file: string, size: number, total: number): FilesProblem | undefined {
  if (size > FILE_LIMITS.file) return { file, reason: 'is larger than 2 MiB', tooLarge: true }
  if (total > FILE_LIMITS.total) return { file: 'files', reason: 'are larger than 10 MiB together', tooLarge: true }
}

/** `{ mcpServers: { <name>: { command, args? } } }`: local servers that need no credentials. */
function mcpProblem(text: string): string | null {
  let read: unknown
  try {
    read = JSON.parse(text)
  } catch {
    return 'is not JSON'
  }
  const servers = (read as { mcpServers?: unknown } | null)?.mcpServers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return 'must hold `mcpServers`, an object of name → server'
  for (const [name, server] of Object.entries(servers)) {
    const { command, args, ...rest } = (server ?? {}) as Record<string, unknown>
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return `names a server \`${name}\`; use lowercase letters, digits and dashes`
    if (typeof command !== 'string' || !command) return `server \`${name}\` needs a \`command\``
    if (args !== undefined && !(Array.isArray(args) && args.every((a) => typeof a === 'string'))) return `server \`${name}\`: \`args\` must be a list of strings`
    if (Object.keys(rest).length) return `server \`${name}\` takes only \`command\` and \`args\``
  }
  return null
}

export type FilesProblem = Partial<SourceProblem> & { file: string; reason: string; tooLarge?: boolean }

type StudioFileChecks = { allowLegacyPreviewCopy?: boolean; allowLegacySections?: boolean; allowLegacyDescription?: boolean; allowLegacyIcons?: boolean }

export function formatStudioProblem({ file, line, column, reason, hint }: FilesProblem) {
  const location = line === undefined ? file : `${file}:${line}:${column ?? 1}`
  return `${location}: ${reason}${hint ? `. ${hint}` : ''}`
}

/** `official` allows MCP servers. */
export function checkStudioFiles(value: unknown, official = false, checks: StudioFileChecks = {}): Checked {
  const read = inspect(value, official, checks)
  const first = read.problems[0]
  return first ? { ok: false, ...first, problems: read.problems } : { ok: true, def: read.def!, files: read.files! }
}

/** Every problem `checkStudioFiles` would refuse the files for. */
export const studioFilesProblems = (value: unknown, official = false): FilesProblem[] => inspect(value, official).problems

function inspect(value: unknown, official: boolean, { allowLegacyPreviewCopy, allowLegacySections, allowLegacyDescription, allowLegacyIcons }: StudioFileChecks = {}): { problems: FilesProblem[]; def?: StudioDef; files?: StudioFiles } {
  const problems: FilesProblem[] = []
  const fail = (file: string, reason: string, tooLarge = false) => {
    problems.push({ file, reason, ...(tooLarge ? { tooLarge } : {}) })
    return { problems }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('files', 'must be an object of path → text')
  const files: Record<string, unknown> = Object.assign(Object.create(null), Object.fromEntries(Object.entries(value).filter(([file]) => file !== VERSION_FILE && file !== PUBLICATION_FILE)))
  const entries = Object.entries(files)
  if (entries.length > FILE_LIMITS.count) return fail('files', `holds at most ${FILE_LIMITS.count} files`, true)

  let total = 0
  const skills = new Set<string>()
  const paths = new Map<string, { path: string; file: boolean }>([VERSION_FILE, PUBLICATION_FILE].map(file => [file, { path: file, file: true }]))
  const pathProblem = (file: string, reason: string) =>
    problems.push({ file, reason, code: 'studio-path', hint: 'Use a safe relative file path unique within the Studio.' })
  for (const [file, text] of entries) {
    if (typeof text !== 'string' || text.includes('\u0000')) {
      fail(file, 'is not a text file')
      continue
    }
    let size: number
    try { size = studioFileBody(file, text).bytes.length } catch { fail(file, 'is not valid UTF-8'); continue }
    total += size
    const limit = studioSizeProblem(file, size, total)
    if (limit) return fail(limit.file, limit.reason, true)
    if (!safeStudioPath(file)) {
      pathProblem(file, 'Unsafe Studio path')
      continue
    }
    const parts = file.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const at = parts.slice(0, i).join('/')
      const key = at.normalize('NFC').toLowerCase()
      const prior = paths.get(key)
      if (prior && (prior.path !== at || prior.file || i === parts.length)) {
        pathProblem(file, 'Path conflicts with ' + prior.path)
        break
      }
      paths.set(key, { path: at, file: i === parts.length })
    }
    if (parts[0]!.toLowerCase() === STUDIO_CATALOG_FILE && (!official || file !== STUDIO_CATALOG_FILE || !allowLegacyDescription)) {
      pathProblem(file, 'The root catalog.json is reserved for published Studio metadata')
    }
    if (file === MCP_FILE) {
      const problem = official ? mcpProblem(text) : 'MCP servers are available to official Studios'
      if (problem) fail(file, problem)
    }
    if (parts[0] === 'skills') {
      const name = parts[1]
      if (parts.length < 3 || !name || !SKILL_NAME.test(name) || name.length > 64) {
        pathProblem(file, 'Expected skills/<name>/<path> with a valid Agent Skills name')
      } else skills.add(name)
    }
  }

  for (const name of skills) {
    const file = skillFile(name)
    const text = files[file]
    const problem = text === undefined ? 'SKILL.md is missing' : typeof text === 'string' ? skillMetadata(text, name) : null
    if (typeof problem === 'string') problems.push({
      file, line: 1, column: 1, code: 'studio-skill', message: problem, reason: problem,
      hint: 'Follow the Agent Skills specification at https://agentskills.io/specification.',
    })
  }

  const source = files[STUDIO_FILE]
  const read = typeof source === 'string' ? parseStudioFile('studio', source, STUDIO_FILE, { requirePreviewCopy: !official && !allowLegacyPreviewCopy, requireSections: !allowLegacySections, rejectLegacySections: official && !allowLegacySections, requireDescription: !allowLegacyDescription, rejectLegacyIcons: !allowLegacyIcons }) : null
  if (!read) fail(STUDIO_FILE, 'is missing')
  else if ('problem' in read) for (const problem of read.problems) problems.push({ ...problem, reason: problem.message })
  if (!read || 'problem' in read) return { problems }
  const def = read.def
  problems.push(...readStudioImages(files, safeStudioPath).problems)
  if (!problems.length && !allowLegacyDescription) {
    const packed = studioPublicationFiles(files as StudioFiles, def)
    if (Object.keys(packed).length > FILE_LIMITS.count) return fail('files', `holds at most ${FILE_LIMITS.count} files including generated metadata`, true)
    const runtimeBytes = encoder.encode(packed[STUDIO_FILE]!).length
    const catalogBytes = encoder.encode(packed[STUDIO_CATALOG_FILE] ?? '').length
    const limit = studioSizeProblem(STUDIO_FILE, runtimeBytes, total - encoder.encode(source as string).length + runtimeBytes + catalogBytes)
      ?? studioSizeProblem(STUDIO_CATALOG_FILE, catalogBytes, 0)
    if (limit) return fail(limit.file, limit.reason, true)
  }
  for (const [file, text] of Object.entries(files)) {
    if (typeof text !== 'string' || !/\.(?:md|[cm]?[jt]sx?|sh|ps1|py)$/.test(file)) continue
    const reference = (offset: number, link: string, message: string,
      hint = 'Use an existing Studio resource or a path to a bundled guide, product document, or Preview Component.') =>
      problems.push({ file, ...sourcePosition(text, offset), path: link, code: 'studio-reference', message, reason: message, hint })
    for (const match of text.matchAll(legacyFileRead)) {
      reference(match.index!, match[0], `Legacy file-read command: ${match[0]}`,
        'Read guides from $WILDCRANE_GUIDES_DIR, Studio files from $WILDCRANE_STUDIO_DIR, and product docs or Preview Components from $WILDCRANE_DOCS_DIR.')
    }
    // Cache paths are often written as inline code or as commands in script comments.
    for (const match of text.matchAll(cacheReference)) {
      let suffix = match[3] ?? ''
      const opening = text[match.index! - 1]
      const quote = opening === '<' ? '>' : opening
      if (suffix && (quote === '>' || quote === '"' || quote === "'" || quote === '`')) {
        const tail = text.slice(match.index! + match[0].length).split(/\r?\n/, 1)[0]!
        const end = tail.indexOf(quote)
        if (end > 0 && /^[ \t]/.test(tail)) suffix += tail.slice(0, end)
      }
      const target = suffix.split('#')[0]!
      const problem = cacheReferenceProblem((match[1] ?? match[2])!, target, files)
      if (problem) reference(match.index!, match[0] + suffix.slice(match[3]?.length ?? 0), problem)
    }
    if (!file.endsWith('.md')) continue
    for (const match of withoutCode(text).matchAll(/!?\[[^\]]*\]\((<[^>\r\n]+>|[^\s)]+)(?:\s+[^)]*)?\)/g)) {
      const link = match[1]!.replace(/^<|>$/g, '')
      if (/^(?:https?:|mailto:|#)/i.test(link) || /^\$\{?WILDCRANE_[A-Z0-9_]+_DIR\b/.test(link)) continue
      let decoded: string
      try { decoded = decodeURIComponent(link.split(/[?#]/)[0]!) } catch { reference(match.index!, link, 'Invalid resource URL'); continue }
      if (/^(?:[a-z][\w+.-]*:|[/\\])|\\/i.test(decoded) || decoded.split('/').includes('..')) { reference(match.index!, link, 'Unsafe resource path'); continue }
      const target = [...file.split('/').slice(0, -1), ...decoded.split('/').filter(p => p !== '.')].join('/')
      const guideScreenshot = match[0].startsWith('!') && isStudioGuide(file) && isStudioScreenshot(target)
      if (!Object.hasOwn(files, target) && !guideScreenshot) reference(match.index!, link, `Missing resource ${target}`)
    }
  }
  return { problems, def, files: files as StudioFiles }
}

/** Copy reusable files into a new workspace Studio with a new name. */
export function cloneFiles(files: StudioFiles, name?: string): { files: StudioFiles } | { refused: string } {
  if (Object.hasOwn(files, MCP_FILE)) return { refused: MCP_FILE }
  const kept = Object.fromEntries(Object.entries(files).filter(([file]) => file !== VERSION_FILE))
  const source = kept[STUDIO_FILE] ?? ''
  const read = parseStudioFile('studio', source, STUDIO_FILE)
  if ('problem' in read) return { files: kept }
  kept[STUDIO_FILE] = source.replace(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/, (_front, yaml: string) => {
    const document = parseDocument(yaml)
    const quoted = (value: string) => Object.assign(new Scalar(value), { type: Scalar.QUOTE_DOUBLE })
    document.set('name', quoted(name ?? `${read.def.name} (copy)`))
    if (name) document.delete('names')
    else if (read.def.names) {
      for (const [lang, text] of Object.entries(read.def.names)) {
        document.setIn(['names', lang], quoted(lang === 'zh' ? `${text}（副本）` : `${text} (copy)`))
      }
    }
    if (document.delete('summaries')) {
      const translations = new Map<string, string>()
      for (const [tag, text] of Object.entries(read.def.descriptions ?? {})) {
        const locale = studioLocale(tag)
        if (locale) translations.set(locale, text)
      }
      if (translations.size) {
        const fallback = document.get('description')
        const entries = typeof fallback === 'string' && fallback.trim() ? [['und', fallback] as const] : []
        document.set('description', Object.fromEntries([...entries, ...translations]))
      }
    }
    if (!document.get('description') || (typeof document.get('description') === 'string' && !read.def.description.trim())) {
      document.set('description', quoted(read.def.name))
    }
    document.delete('icon')
    const previewNode = document.get('previews', true)
    if (isMap(previewNode)) for (const { value } of previewNode.items) {
      if (isMap(value)) value.delete('icon')
    }
    return `---\n${document.toString({ lineWidth: 0 })}---\n`
  })
  return { files: kept }
}

export function previewCatalog(files: StudioFiles) {
  const read = parseStudioFile('studio', studioDefinitionSource(files), STUDIO_FILE)
  if ('problem' in read) throw new Error(read.problem)
  return read.def.previews
}
