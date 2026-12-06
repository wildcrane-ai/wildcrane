import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { cardAssetPath, isPathAssetManifest, isTaskAssetPath, assetRef, decodeFilePath, isAssetRef, isTaskAssetRef, relativeAssetRef, taskAssetPath } from '../../preview-components/src/internal/task-assets'
import { fileManifest, fileNameOf, relativeFileReference, splitFileReference } from '../../preview-components/src/internal/file-references'
import { mapReferences, referencesOf, typeOf } from '../../preview-components/src/internal/manifest'
import { bodyReferences, isObject, kindOf } from '../../preview-components/src/internal/references'
import { parsePreviewBlocks } from '../../cli/src/lib/shared/preview-blocks'
import { makeFailure } from '../../cli/src/lib/agent/retry'
import { isFlatReviewPlan, type SavedPreviewInputs, type TaskReview } from '../../cli/src/lib/shared/review-plan'
import type { Assets, Call } from './api'
import { syncStopped } from './sync-retry'
import { download } from './api'
import { localPathOfAsset } from '../../cli/src/lib/cloud/prepare-path-assets'
import { cardAssetsDir, cardFile, localMaterials, pullMaterials, readAsset, type TaskFolder } from './task-folder'

const remote = /^(?:[a-z][\w+.-]*:|\/|#)/i
const artifactId = /^art_[a-z0-9]+$/i
const object = (value: unknown) => isObject(value) ? value : {}
const own = (record: Record<string, unknown>, key: string) => Object.hasOwn(record, key) ? record[key] : undefined

function sourceOf(pins: Record<string, unknown>, source: string, id: number | undefined, owner?: string): string {
  const [ref] = splitFileReference(source)
  if (artifactId.test(ref)) {
    const pin = object(own(pins, ref))
    const names = Object.keys(pins).filter(key => {
      const alias = object(pins[key])
      return !artifactId.test(key) && alias.artifact === ref && (pin.version === undefined || alias.version === pin.version)
    })
    const first = names[0]
    return first && names.every(key => object(pins[key]).version === object(pins[first]).version) ? first : ref
  }
  const name = decodeFilePath(ref)
  const local = !owner || isTaskAssetRef(ref) ? ref : isTaskAssetRef(owner) ? relativeAssetRef(ref, owner) ?? '' : relativeFileReference(name, owner)
  const taskFile = taskAssetPath(local, id)
  const alias = taskFile === null ? undefined : Object.keys(pins).find(key => taskAssetPath(key, id) === taskFile)
  return [local, path.posix.normalize(local), source].find(key => Object.hasOwn(pins, key)) ?? alias ?? local
}

export async function stageSavedPreviews(
  directory: string, ws: TaskFolder, review: TaskReview, inputs: SavedPreviewInputs | undefined, stopped: () => boolean,
): Promise<Call<string | undefined>> {
  const sections: { title: string; body: string; pins: Record<string, unknown>; sources: unknown }[] = []
  const contexts = new Set<string>()
  const manifest = isPathAssetManifest(inputs?.assets) ? inputs.assets : null
  const pins = inputs?.assets && !isPathAssetManifest(inputs.assets) ? inputs.assets : {}
  const owner = path.relative(ws.board, cardFile(ws)).split(path.sep).join('/')
  const invalid = (name: string) => {
    const error = `Missing or invalid saved review evidence: ${name}`
    return { ok: false as const, code: 'bad_request', error, failure: makeFailure('validation', error) }
  }

  function add(title: string, body: string, pins: Record<string, unknown>, sources: unknown) {
    sections.push({ title, body, pins, sources })
  }

  async function stageSection({ title, body, pins, sources }: typeof sections[number], index: number) {
    const files = new Map<string, { file?: string; note: string }>()
    const folder = path.join(directory, String(index + 1))
    if (manifest) {
      const staged = new Map<string, string>()
      async function save(key: string): Promise<Call<void>> {
        if (stopped()) return syncStopped
        if (!isTaskAssetPath(key) || staged.has(key)) return { ok: true, value: undefined }
        const entry = manifest!.entries[key]
        if (!entry?.source) {
          staged.set(key, entry?.error ?? 'The attachment is unavailable.')
          return { ok: true, value: undefined }
        }
        const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
        const source = entry.source
        const local = localPathOfAsset(ws, key)
        let bytes = local && fs.statSync(local, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(local) : null
        if (bytes && digest(bytes) !== source.sha256) bytes = null
        let expected = source.sha256
        if (!bytes) {
          const variant = entry.variants.original?.state === 'ready' ? 'original' : entry.default_variant
          const selected = variant ? entry.variants[variant] : undefined
          if (!variant || !selected?.sha256) {
            staged.set(key, entry.error ?? 'The original is available on its source computer.')
            return { ok: true, value: undefined }
          }
          expected = selected.sha256
          const query = new URLSearchParams({ path: key, rev: String(manifest!.revision), variant, sha256: expected })
          const fetched = await download(`/v1/tasks/${encodeURIComponent(ws.task)}/assets/file?${query}`)
          if (!fetched.ok) return fetched
          bytes = Buffer.from(fetched.value)
        }
        if (digest(bytes) !== expected) return { ok: false, code: 'invalid_response', error: 'Saved attachment bytes changed.' }
        const file = path.join(folder, key)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, bytes)
        staged.set(key, file)
        const dependencies = new Set([...(entry.dependencies ?? []), ...(entry.preview_scope?.paths ?? [])])
        for (const child of dependencies) {
          const saved = await save(child)
          if (!saved.ok) return saved
        }
        return { ok: true, value: undefined }
      }
      const roots = bodyReferences(body).map(({ src, bundle }) => bundle === src && src.endsWith('/') ? src + 'index.html' : src)
      for (const src of [...new Set([...roots, ...(Array.isArray(sources) ? sources.filter((src): src is string => typeof src === 'string') : [])])]) {
        const key = cardAssetPath(src, owner, ws.number ?? undefined)
        if (!key || !Object.hasOwn(manifest.entries, key)) continue
        const saved = await save(key)
        if (!saved.ok) return saved
        files.set(src, { note: staged.get(key) ?? '' })
      }
      const attachments = [...files].map(([source, { note }]) => `- ${JSON.stringify(source)} · ${note}`)
      return { ok: true as const, value: `## ${title}\n\n${body}${attachments.length ? '\n\nAttachments:\n' + attachments.join('\n') : ''}` }
    }

    async function stage(source: string, types: string[] = []): Promise<Call<string | undefined>> {
      if (stopped()) return syncStopped
      const known = files.get(source)
      if (known) return { ok: true, value: known.file }
      const { artifact, version, error, dependencies } = object(own(pins, source))
      const local = material(source)
      const versionLabel = typeof version === 'number' ? `version ${version}` : ''
      const saved = (reason: string): Call<string | undefined> => {
        const file = local?.file
        files.set(source, { file, note: [file ? `local file: ${JSON.stringify(file)}` : 'unavailable', versionLabel, reason].filter(Boolean).join(' · ') })
        return { ok: true, value: file }
      }
      if (typeof artifact !== 'string' || !artifactId.test(artifact)
        || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
        return saved(typeof error === 'string' ? error : artifact ? 'Missing approved asset version.' : 'Missing asset record.')
      }

      const extension = path.posix.extname(splitFileReference(source)[0]).toLowerCase()
      const localPin = local?.pin?.artifact === artifact ? local.pin : undefined
      let kind: string = (extension ? undefined : localPin?.kind) ?? kindOf(extension)
      const matches = local && localPin?.version === version
      const issue = ws.materialIssues?.[source]
      let bytes: Call<Uint8Array>
      try {
        bytes = matches ? { ok: true, value: fs.readFileSync(local.file) }
          : issue ? { ok: false, error: issue }
          : await readAsset(artifact, version, kind === 'html' ? 'html' : undefined)
      } catch {
        return saved('The local attachment could not be read.')
      }
      if (!bytes.ok) {
        return saved(bytes.error)
      }
      const basename = fileNameOf(source).replace(/[^\w. -]/g, '_')
      const name = extension ? basename : basename + (({ html: '.html', storyboard: '.json', studio: '.json' } as Record<string, string>)[kind] ?? '')
      const copy = path.join(folder, `${files.size + 1}-${name.replace(/\.tsx$/i, '.html')}`)
      const entry = { file: matches ? local.file : copy, note: '' }
      files.set(source, entry)
      let content: Uint8Array = bytes.value
      const knownManifest = fileManifest(kind, source)
      let data: unknown = knownManifest?.references || extension === '.json' || !extension && types.length
        ? Buffer.from(content).toString() : undefined
      if (extension === '.json' || !extension && types.length) {
        try {
          const parsed: unknown = JSON.parse(data as string)
          const type = typeOf(parsed, types.filter(type => type !== 'asset')).type
          if (type) { kind = type; data = parsed }
        } catch { /* Plain attachments keep their bytes. */ }
      }
      const manifest = kind === 'asset' ? knownManifest : fileManifest(kind, source)
      const refs = referencesOf(manifest, data).filter(({ src }) => !remote.test(src))
      const children = new Map(refs.map(({ src, types }) => [src, { source: sourceOf(pins, src, ws.number ?? undefined, source), types }]))
      if (Array.isArray(dependencies)) for (const dep of dependencies) {
        if (typeof dep === 'string' && !children.has(dep)) children.set(dep, { source: sourceOf(pins, dep, ws.number ?? undefined), types: [] })
      }
      const targets = new Map<string, string>()
      for (const [ref, child] of children) {
        const result = await stage(child.source, child.types)
        if (!result.ok) return result
        if (result.value) targets.set(ref, result.value)
      }
      const relative = (from: string, to: string) => path.relative(path.dirname(from), to).split(path.sep).join('/')
      const changed = refs.some(({ src }) => {
        const file = targets.get(src)
        if (!file) return false
        const [name] = splitFileReference(src)
        try { return decodeURIComponent(name) !== relative(entry.file, file) } catch { return name !== relative(entry.file, file) }
      })
      if (!matches || changed) {
        entry.file = copy
        if (manifest && targets.size) {
          const restored = mapReferences(manifest, data, src => {
            const target = targets.get(src)
            if (!target) return src
            const local = relative(copy, target)
            const url = kind === 'html' || manifest.name === 'css'
              ? local.split('/').map(part => encodeURIComponent(part).replace(/'/g, '%27')).join('/') : local
            return url + splitFileReference(src)[1]
          })
          content = Buffer.from(typeof restored === 'string' ? restored : JSON.stringify(restored))
        }
        try {
          fs.mkdirSync(folder, { recursive: true })
          fs.writeFileSync(copy, content)
        } catch {
          return saved('The attachment could not be saved for this run.')
        }
      }
      entry.note = `${artifact}, version ${version} · ${matches && !changed ? 'local file: ' : ''}${JSON.stringify(entry.file)}${typeof error === 'string' ? ' · ' + error : ''}`
      return { ok: true, value: entry.file }
    }

    const refs = bodyReferences(body)
    for (const source of Array.isArray(sources) ? sources : []) {
      if (typeof source === 'string' && !refs.some(ref => ref.src === source)) refs.push({ src: source, types: [] })
    }
    for (const { src, types, link } of refs) {
      if (remote.test(src) && !isAssetRef(src)) continue
      const source = sourceOf(pins, src, ws.number ?? undefined)
      const pin = object(own(pins, source))
      if (link && !isTaskAssetRef(src) && !artifactId.test(src) && pin.error && !pin.version) continue
      if (!types.length && !isTaskAssetRef(src) && !artifactId.test(src)
        && !Object.hasOwn(pins, source)) continue
      const result = await stage(source, types)
      if (!result.ok) return result
    }
    const attachments = [...files].map(([source, { note }]) => `- ${JSON.stringify(source)} · ${note}`)
    return { ok: true as const, value: `## ${title}\n\n${body}${attachments.length ? '\n\nAttachments:\n' + attachments.join('\n') : ''}` }
  }

  const flat = isFlatReviewPlan(review.plan)
  const plan = Array.isArray(review.plan) ? review.plan : []
  const nodes = flat ? review.stages.flatMap(stage => stage.status === 'approved' && (stage.previews || stage.preview)
    ? [{ id: stage.id, previews: stage.previews ?? [stage.preview!] }] : []) : plan
  if (nodes.length) {
    const stages = new Map(review.stages.map(stage => [stage.id, stage]))
    for (const node of nodes) {
      const stage = stages.get(node.id)
      if (!stage || !['approved', 'done'].includes(stage.status)) return invalid(node.id)
      const snapshot = stage.snapshot
      if (!snapshot && !node.previews.length) continue
      const evidence = object(snapshot?.evidence)
      const content = object(evidence.content)
      if (typeof evidence.context === 'string' && evidence.context.trim()) contexts.add(evidence.context.trim())
      const body = typeof snapshot?.body === 'string' ? snapshot.body : ''
      const blocks = parsePreviewBlocks(body).blocks
      const title = `${node.id} · ${stage.status}`
      if (!node.previews.length) {
        const saved = typeof evidence.content === 'string' ? evidence.content : body
        if (saved) add(title, saved, pins, [])
      }
      for (const id of node.previews) {
        const section = object(own(content, id))
        const saved = typeof section.body === 'string' ? section.body : blocks.find(block => block.id === id)?.instructions
        if (saved === undefined) {
          if (flat) continue
          return invalid(`${title} · ${id}`)
        }
        add(`${title} · ${id}`, inputs?.sections[id]?.body ?? saved, pins, inputs?.sections[id]?.sources ?? section.sources)
      }
    }
  }
  if ((!nodes.length || flat) && inputs) {
    if (inputs.body) {
      const body = parsePreviewBlocks(inputs.body).blocks.reduceRight((text, block) =>
        text.slice(0, block.start) + text.slice(block.end), inputs.body).trim()
      if (body) add('Task', body, pins, [])
    }
    for (const [id, section] of Object.entries(inputs.sections)) {
      add(flat && nodes.some(node => node.previews.includes(id)) ? `${id} · current draft` : id, section.body, pins, section.sources)
    }
  }
  if (!manifest) {
    const pulled = await pullMaterials(ws, pins as Assets, stopped)
    if (!pulled.ok) return pulled
  }
  const material = localMaterials(ws)
  const output = [...contexts]
  for (const [index, section] of sections.entries()) {
    const result = await stageSection(section, index)
    if (!result.ok) return result
    output.push(result.value)
  }

  const sources = new Set(Object.keys(pins))
  const local = ws.number && cardAssetsDir(ws, ws.number)
  if (local && fs.existsSync(local)) {
    for (const file of fs.readdirSync(local, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) {
        const key = path.relative(local, path.join(file.parentPath, file.name)).split(path.sep).join('/')
        if (!manifest?.entries['files/' + key]) sources.add(assetRef(key))
      }
    }
  }
  const supplemental = [...sources].filter(source => !Object.hasOwn(pins, source)).flatMap(source => {
    const local = material(source)
    const problem = ws.materialIssues?.[source]
    return local || problem ? [`- ${JSON.stringify(source)} · ${local ? `local file: ${JSON.stringify(local.file)}` : 'unavailable'}${problem ? ` · ${problem}` : ''}`] : []
  })
  if (supplemental.length) output.push('## Local materials\n\n' + supplemental.join('\n'))
  if (!output.length) return { ok: true, value: undefined }
  const list = path.join(directory, 'previews.md')
  fs.writeFileSync(list, output.join('\n\n') + '\n')
  return { ok: true, value: list }
}
