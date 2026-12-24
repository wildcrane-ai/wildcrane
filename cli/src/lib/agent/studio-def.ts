import { Ajv } from 'ajv'
import { isMap, isScalar, parseDocument } from 'yaml'
import { ICON_COLORS, ICON_NAMES } from '../agents/icon.ts'
import { extractPreviewBlocks, sourcePosition, withoutCode, PREVIEW_ID, type SourceProblem } from '../shared/preview-blocks.ts'
import { studioDescriptionFor, studioLocale, type StudioLocalizedText } from '../shared/studio-description.ts'

export interface StudioPreview {
  id: string
  title?: Record<string, string>
  description?: Record<string, string>
}

export type StudioPreviewResponse = StudioPreview & { instructions?: string }
const STUDIO_CATEGORIES = ['writing', 'audio-video', 'software-web', 'games-interactive', 'platform-tools'] as const
const STUDIO_MATURITIES = ['experimental', 'stable'] as const

export type StudioCategory = typeof STUDIO_CATEGORIES[number]
export type StudioMaturity = typeof STUDIO_MATURITIES[number]
export interface StudioPrompt {
  label: StudioLocalizedText
  text: StudioLocalizedText
}

export interface StudioCatalogFields {
  category?: StudioCategory
  maturity?: StudioMaturity
  featuredPreviews?: string[]
  prompts?: StudioPrompt[]
}

export interface StudioDef extends StudioCatalogFields {
  id: string
  name: string
  names?: Record<string, string>
  description: string
  descriptions?: Record<string, string>
  entrypoints?: string[]
  needsArtifact: boolean
  buildPreviews?: string
  allowedFollowUps?: string
  previews: StudioPreview[]
  rules: string
}
export const STUDIO_ID = PREVIEW_ID

export function editStudioMetadata(source: string, edit: (document: ReturnType<typeof parseDocument>) => boolean): string {
  return source.replace(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/, (front, yaml: string) => {
    const document = parseDocument(yaml)
    return edit(document) ? `---\n${document.toString({ lineWidth: 0 })}---\n` : front
  })
}
const titles = { type: 'object', minProperties: 1, propertyNames: { pattern: '^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$' }, additionalProperties: { type: 'string', minLength: 1, pattern: '\\S' } }
const icon = { anyOf: [
  { type: 'string', enum: ICON_NAMES },
  { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', required: ['d'], additionalProperties: false, properties: {
    d: { type: 'string', minLength: 1, pattern: '^[MmLlHhVvCcSsQqTtAaZz0-9.,\\s-]+$' },
    f: { enum: ICON_COLORS }, o: { const: true }, s: { enum: ICON_COLORS }, w: { type: 'number', exclusiveMinimum: 0, maximum: 3 },
  } } },
] }
export const STUDIO_SCHEMA = {
  type: 'object', required: ['name'], additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, pattern: '\\S' }, names: titles,
    description: { type: ['string', 'object'] }, summaries: titles,
    category: { type: 'string', enum: STUDIO_CATEGORIES },
    maturity: { type: 'string', enum: STUDIO_MATURITIES },
    featuredPreviews: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'string', pattern: PREVIEW_ID.source } },
    prompts: {
      type: 'array', minItems: 1, maxItems: 5, items: {
        type: 'object', required: ['label', 'text'], additionalProperties: false,
        properties: {
          label: { type: ['string', 'object'] },
          text: { type: ['string', 'object'] },
        },
      },
    },
    entrypoints: { type: 'array', minItems: 1, maxItems: 10, uniqueItems: true, items: { type: 'string', pattern: PREVIEW_ID.source } },
    needsArtifact: { type: 'boolean' }, icon,
    buildPreviews: { type: 'string', pattern: '\\S' },
    previews: { type: 'object', propertyNames: { pattern: PREVIEW_ID.source }, additionalProperties: {
      type: 'object', additionalProperties: false, properties: { title: titles, description: titles, icon },
    } },
  },
} as const
const validate = new Ajv({ allErrors: true, allowUnionTypes: true, meta: false, validateSchema: false }).compile(STUDIO_SCHEMA)

const comments = /<!--[^]*?(?:-->|$)/g
const blank = (text: string) => text.replace(/[^\r\n]/g, ' ')
const descriptionHint = 'Add a description in the user’s language, or provide translations keyed by language tag.'

function studioSections(body: string) {
  let visible = withoutCode(body).replace(comments, blank)
  for (const { start, end } of extractPreviewBlocks(visible).reverse()) {
    visible = visible.slice(0, start) + blank(visible.slice(start, end)) + visible.slice(end)
  }
  const headings = [...visible.matchAll(/^ {0,3}#{1,2}(?=[ \t\r\n]|$)[^\r\n]*/gm)]
  return headings.map((heading, index) => {
    const start = heading.index + heading[0].indexOf('#')
    const content = heading.index + heading[0].length
    const name = /^##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(body.slice(start, content))?.[1]
    return { name, lineStart: heading.index, start, content, end: headings[index + 1]?.index ?? body.length }
  })
}

function sectionText(body: string, name: string): string {
  const section = studioSections(body).find(heading => heading.name === name)
  return section ? body.slice(section.content, section.end).trim() : ''
}

export function rewriteStudioSections(source: string, map: Partial<Record<string, string>>): string {
  const front = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  const bodyOffset = front ? front[0].length : 0
  let body = source.slice(bodyOffset)
  let changed = false
  for (const section of studioSections(body).reverse()) {
    const next = section.name ? map[section.name] : undefined
    if (!next || next === section.name) continue
    const heading = body.slice(section.start, section.content)
    const match = /^(##[ \t]+)(.+?)((?:[ \t]+#+)?[ \t]*)$/.exec(heading)
    if (!match) continue
    body = body.slice(0, section.start) + match[1] + next + match[3] + body.slice(section.content)
    changed = true
  }
  return changed ? source.slice(0, bodyOffset) + body : source
}

export function studioSectionNames(source: string): string[] {
  const front = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  const body = source.slice(front ? front[0].length : 0)
  return studioSections(body).flatMap(section => section.name ? [section.name] : [])
}

export function studioSetup(body: string): string {
  const text = sectionText(body, 'Setup')
  return text.replace(comments, '').trim() ? text : ''
}

export const studioFollowUp = (body: string): string => sectionText(body, 'Follow-up').replace(comments, '').trim()

const legacyStudioRules = (body: string) => studioSections(body).length ? '' : body
export const studioWorkflow = (rules: string): string => (sectionText(rules, 'Workflow') || sectionText(rules, 'Work') || legacyStudioRules(rules)).replace(comments, '').trim()
export const studioDelivery = (rules: string): string => (sectionText(rules, 'Delivery') || sectionText(rules, 'Land') || legacyStudioRules(rules)).replace(comments, '').trim()

export function studioTaskRules(rules: string): string {
  let text = rules
  for (const { name, lineStart, end } of studioSections(rules).reverse()) {
    if (name === 'Follow-up') text = text.slice(0, lineStart) + text.slice(end)
  }
  return text.trim()
}

function checkStudioSections(body: string, requireSections: boolean, rejectLegacySections: boolean, fail: (offset: number, path: string, code: string, message: string, hint: string) => void) {
  const sections = studioSections(body)
  const specs = requireSections
    ? [
        { name: 'Delivery', legacy: 'Land', required: true, instruction: 'Describe delivery, checks and what to record.' },
        { name: 'Workflow', legacy: 'Work', required: true, instruction: 'Describe the workflow and tools.' },
        { name: 'Follow-up', required: false, instruction: 'Describe which follow-ups qualify, or omit the section.' },
      ]
    : [{ name: 'Follow-up', required: false, instruction: 'Describe which follow-ups qualify, or omit the section.' }]
  for (const { name, legacy, required, instruction } of specs) {
    const matching = sections.filter(section => section.name === name || (legacy !== undefined && section.name === legacy))
    const code = `studio-${name.toLowerCase()}`
    if (!matching.length && required) fail(0, name, `${code}-missing`, `Missing ## ${name} section`, `Add ## ${name} to the Studio body. ${instruction}`)
    for (const [index, section] of matching.entries()) {
      if (index) {
        const mixed = matching[0]!.name !== section.name
        fail(section.start, name, `${code}-duplicate`,
          mixed ? `Cannot mix ## ${name} and legacy ## ${legacy} sections` : `Repeated ## ${section.name} section`,
          `Combine its contents under one ## ${name} heading.`)
      } else if (rejectLegacySections && legacy && section.name === legacy) {
        fail(section.start, name, `${code}-legacy`, `Legacy ## ${legacy} section`, `Rename ## ${legacy} to ## ${name}.`)
      }
      if (!body.slice(section.content, section.end).replace(comments, '').trim()) {
        fail(section.start, name, `${code}-empty`, `The ## ${section.name} section is empty`, instruction)
      }
    }
  }
}

export function parseStudioFile(id: string, source: string, from: string, { requirePreviewCopy = false, requireSections = false, rejectLegacySections = false, requireDescription = false, rejectLegacyIcons = false } = {}): { def: StudioDef } | { problem: string; problems: SourceProblem[] } {
  const problems: SourceProblem[] = []
  const fail = (offset: number, path: string, code: string, message: string, hint: string) => problems.push({ file: from, ...sourcePosition(source, offset), path, code, message, hint })
  const result = () => ({ problem: problems.map(p => `${p.file}:${p.line}:${p.column} ${p.path}: ${p.code} — ${p.message}. ${p.hint}`).join('\n'), problems })
  if (!STUDIO_ID.test(id)) fail(0, 'id', 'studio-schema', `Invalid Studio ID ${id}`, 'Use lowercase letters, digits and dashes.')
  const front = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  if (!front) { fail(0, '', 'yaml-syntax', 'Missing YAML frontmatter', 'Enclose metadata between --- lines.'); return result() }
  const metaOffset = source.indexOf('\n') + 1, bodyOffset = front[0].length
  const document = parseDocument(front[1]!, { uniqueKeys: true, strict: true })
  for (const error of document.errors) fail(metaOffset + (error.pos[0] ?? 0), '', error.code === 'DUPLICATE_KEY' ? 'yaml-duplicate-key' : 'yaml-syntax', error.message.split('\n')[0]!, 'Correct the indicated YAML location.')
  if (problems.length) return result()
  let raw: Record<string, unknown>
  try { raw = document.toJS({ maxAliasCount: 0 }) } catch { fail(metaOffset, '', 'yaml-syntax', 'YAML aliases are not supported', 'Write metadata explicitly.'); return result() }
  if (rejectLegacyIcons) {
    const rejectIcon = (parts: string[]) => {
      const node = document.getIn(parts, true) as { range?: number[] } | undefined
      fail(metaOffset + (node?.range?.[0] ?? 0), parts.join('.'), 'studio-schema', 'Legacy icon declaration',
        'Remove the icon field from STUDIO.md.')
    }
    if (document.has('icon')) rejectIcon(['icon'])
    const previews = document.get('previews', true)
    if (isMap(previews)) for (const { key, value } of previews.items) {
      if (isScalar(key) && isMap(value) && value.has('icon')) {
        rejectIcon(['previews', String(key.value), 'icon'])
      }
    }
    if (problems.length) return result()
  }
  if (!validate(raw)) {
    for (const error of validate.errors ?? []) {
      const parts = error.instancePath.split('/').slice(1)
      const key = error.params.additionalProperty ?? error.params.missingProperty ?? error.propertyName
      if (key) parts.push(String(key))
      const node = parts.length ? document.getIn(parts, true) as { range?: number[] } | undefined : document.contents
      const path = parts.join('.')
      const hint = path === 'description' ? descriptionHint : 'Use only Studio metadata and previews: {id: {title?, description?}} with the declared field types.'
      fail(metaOffset + (node?.range?.[0] ?? 0), path, 'studio-schema', `${path || 'metadata'} ${error.message}`, hint)
    }
  }
  if (problems.length) return result()
  const description = raw.description
  const metadataProblem = (parts: (string | number)[], message: string, hint: string) => {
    const node = document.getIn(parts, true) as { range?: number[] } | undefined
    fail(metaOffset + (node?.range?.[0] ?? 0), parts.join('.'), 'studio-schema', message, hint)
  }
  const checkLocalizedText = (
    value: unknown,
    parts: (string | number)[],
    label: string,
    required: boolean,
    hint: string,
  ): StudioLocalizedText | undefined => {
    const isMapValue = value !== null && typeof value === 'object' && !Array.isArray(value)
    if (isMapValue) {
      const entries = Object.entries(value)
      const tags = new Set<string>()
      if (!entries.length) metadataProblem(parts, `${label} has no translations`, `Add at least one language for ${label.toLowerCase()}.`)
      const normalized: Record<string, string> = {}
      for (const [tag, text] of entries) {
        const canonical = studioLocale(tag)
        if (!canonical || tags.has(canonical)) metadataProblem([...parts, tag], `Invalid or duplicate language tag ${tag}`, 'Use a unique language tag such as en, es or zh-Hant.')
        if (canonical) tags.add(canonical)
        if (typeof text !== 'string' || !text.trim()) metadataProblem([...parts, tag], `${label} must be non-blank text`, `Enter non-blank text for this language.`)
        else normalized[tag] = text.trim()
      }
      return normalized
    }
    if (typeof value === 'string') {
      if (!value.trim()) {
        if (required) metadataProblem(parts, `${label} must be non-blank text or a map of translations`, hint)
        return undefined
      }
      return value.trim()
    }
    if (required) metadataProblem(parts, `${label} must be non-blank text or a map of translations`, hint)
    return undefined
  }
  const hasMap = description !== null && typeof description === 'object' && !Array.isArray(description)
  if (requireDescription && raw.summaries !== undefined) {
    metadataProblem(['summaries'], 'Unknown metadata field summaries', 'Put translations under description.')
  }
  checkLocalizedText(description, ['description'], 'Description', requireDescription, descriptionHint)
  let prompts: StudioPrompt[] | undefined
  if (Array.isArray(raw.prompts)) {
    const promptHint = 'Use non-blank text or a map of translations keyed by unique language tags.'
    prompts = raw.prompts.map((entry, index) => {
      const item = entry as { label?: unknown; text?: unknown }
      const label = checkLocalizedText(item.label, ['prompts', index, 'label'], 'Prompt label', true, promptHint) ?? ''
      const text = checkLocalizedText(item.text, ['prompts', index, 'text'], 'Prompt text', true, promptHint) ?? ''
      return { label, text }
    })
  }
  const body = source.slice(bodyOffset)
  const map = (raw.previews ?? {}) as Record<string, Omit<StudioPreview, 'id'> & { icon?: unknown }>
  const previewNode = document.get('previews', true)
  const previews: StudioPreview[] = []
  const seen = new Set<string>()
  // YAML order also applies to numeric IDs, which JavaScript object keys reorder.
  for (const { key } of isMap(previewNode) ? previewNode.items : []) {
    if (!isScalar(key)) continue
    const id = String(key.value)
    if (seen.has(id)) {
      fail(metaOffset + (key.range?.[0] ?? 0), `previews.${id}`, 'yaml-duplicate-key', `Repeated Preview ID ${id}`, 'Use a unique key for each Preview.')
      continue
    }
    seen.add(id)
    const { icon: _legacyIcon, ...entry } = map[id] ?? {}
    const preview: StudioPreview = { id, ...entry }
    previews.push(preview)
    if (!requirePreviewCopy) continue
    for (const field of ['title', 'description'] as const) for (const lang of ['en', 'zh']) {
      if (preview[field]?.[lang]) continue
      fail(metaOffset + (key.range?.[0] ?? 0), `previews.${id}.${field}.${lang}`, 'preview-display-missing',
        `Preview ${id} needs a ${lang} ${field}`, 'Add non-blank en and zh display text in the Preview metadata.')
    }
  }
  const { category, maturity, featuredPreviews } = raw as StudioCatalogFields
  for (const [index, preview] of (featuredPreviews ?? []).entries()) {
    if (Object.hasOwn(map, preview)) continue
    const node = document.getIn(['featuredPreviews', index], true) as { range?: number[] } | undefined
    fail(metaOffset + (node?.range?.[0] ?? 0), `featuredPreviews.${index}`, 'studio-schema',
      `Unknown Preview ${preview}`, 'Use a defined Preview ID.')
  }
  checkStudioSections(body, requireSections, rejectLegacySections, (offset, ...problem) => fail(bodyOffset + offset, ...problem))
  if (problems.length) return result()
  const allowedFollowUps = studioFollowUp(body)
  const descriptions = (hasMap ? description : raw.summaries) as Record<string, string> | undefined
  const defaultText = hasMap ? Object.values(descriptions!)[0]! : (description as string | undefined) ?? ''
  return { def: {
    id, name: (raw.name as string).trim(), ...(raw.names ? { names: raw.names as Record<string, string> } : {}),
    description: studioDescriptionFor(defaultText, descriptions, 'en'), needsArtifact: raw.needsArtifact as boolean ?? false,
    ...(typeof raw.buildPreviews === 'string' ? { buildPreviews: raw.buildPreviews.trim() } : {}),
    ...(allowedFollowUps ? { allowedFollowUps } : {}),
    ...(descriptions ? { descriptions } : {}),
    ...(category ? { category } : {}),
    ...(maturity ? { maturity } : {}),
    ...(featuredPreviews ? { featuredPreviews } : {}),
    ...(prompts?.length ? { prompts } : {}),
    ...(raw.entrypoints ? { entrypoints: raw.entrypoints as string[] } : {}),
    previews, rules: body.trim(),
  } }
}
