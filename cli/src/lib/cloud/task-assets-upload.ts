import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { AssetEntryInput, AssetInput } from '../../../../artifact-sdk/src/internal/asset-store'
import { isHyperframe } from '../../../../artifact-sdk/src/internal/asset-formats'
import { explicitBundle, implicitBundle } from './asset-bundle'
import type { AssetPlan } from './asset-plugin'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { collectSources, MissingAssetFile, problemText } from '../../../../artifact-sdk/src/internal/collect'
import { officeExtension, OFFICE_TYPES } from '../../../../artifact-sdk/src/internal/document'
import { bodyReferences, kindOf, TYPES, type Kind } from '../../../../artifact-sdk/src/internal/references'
import { fileManifest, splitFileReference } from '../../../../artifact-sdk/src/internal/file-references'
import { mapReferences } from '../../../../artifact-sdk/src/internal/manifest'
import { assetRef, isAssetRef, isLegacyAssetRef, isTaskAssetRef, taskAssetPath } from '../../../../artifact-sdk/src/internal/task-assets'
import { resolveBoardAsset } from '../machine/asset-path'
import { projectStateDir, realPathOf } from '../machine/project'
import { referenceText } from '../draw-mockup'
import { renderError } from '../preview-validation'
import { ASSET_FILE_LIMIT } from '../shared/file-limits'
import { parsePreviewBlocks, sourcePosition } from '../shared/preview-blocks'
import { makeFailure, type ExecutionFailure } from '../agent/retry'

export type Assets = Record<string, { artifact: string; version?: number; dependencies?: string[]; error?: string }>
type AssetProblem = { ok: false; error: string; code?: string; status?: number; failure?: ExecutionFailure }
type AssetCall<T> = { ok: true; value: T } | AssetProblem

export interface AssetRecord {
  assets: Record<string, { artifact: string; version: number; hash: string; localHash?: string; managed?: boolean; kind?: Kind; dependencies?: string[] }>
  pendingAssets?: Record<string, { artifact: string; hash: string; asset: AssetInput; key: string }>
}

export interface AssetApi {
  readArtifact(artifact: string): Promise<AssetCall<{ latest_version: number | null; type: Kind }>>
  createArtifact(task: string, name: string, type: string, key: string): Promise<AssetCall<{ id: string }>>
  createUpload(artifact: string, type: string, size: number, sha256: string, derivation?: { id: string; lease: string }): Promise<AssetCall<{ id: string; reused?: boolean; url?: string; parts?: { count: number; size: number; url: string } }>>
  upload(url: string, bytes: Uint8Array, type: string): Promise<AssetCall<unknown>>
  completeUpload(url: string): Promise<AssetCall<unknown>>
  publishAsset(artifact: string, asset: AssetInput, key: string): Promise<AssetCall<{ version: number }>>
  readVersion(artifact: string, version: number): Promise<AssetCall<{ file?: { url: string } | null; asset?: unknown }>>
}

interface AssetHooks {
  plan?: (input: { path: string; size: number; content_type: string }) => Promise<AssetPlan | null>
  local?: (file: string, sha256: string, size: number) => Promise<string>

  save?(): void
  failed?(stage: 'create_artifact' | 'create_upload' | 'upload' | 'complete_upload' | 'commit_version', error: AssetProblem): void
  optionalAssetMissing?(error: string): void
}

const hashOf = (bytes: Uint8Array | string) => crypto.createHash('sha256').update(bytes).digest('hex')
export const bundleDigest = (entrypoint: string, entries: [string, string, string][]) =>
  hashOf(JSON.stringify([entrypoint, entries.sort(([a], [b]) => a.localeCompare(b))]))
export async function assetFileHash(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function assetsOf(text: string | null | undefined): Assets {
  try {
    const held = JSON.parse(text ?? '{}') as unknown
    return held && typeof held === 'object' && !Array.isArray(held) ? (held as Assets) : {}
  } catch {
    return {}
  }
}

export const assetsText = (assets: Assets) => `${JSON.stringify(Object.fromEntries(Object.entries(assets).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)), null, 2)}\n`

interface Sent {
  bytes?: Uint8Array
  file?: string
  type: string
  kind: Kind
}

/** What goes up for a file: a mockup as the page it draws, anything else as it is. */
function sentOf(file: string, kind: Kind, data: unknown): Sent {
  if (kind === 'html' && typeof data === 'string') return { bytes: Buffer.from(data), type: 'text/html', kind }
  return { file, type: contentType(file, kind), kind }
}

function contentType(file: string, kind = kindOf(path.extname(file).toLowerCase())) {
  const ext = path.extname(file).toLowerCase()
  const office = officeExtension(file)
  const type = office ? OFFICE_TYPES[office] : kind === 'tiled' && ext === '.tsx' ? 'application/xml' : TYPES[ext]
  return type ?? ({ '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.vtt': 'text/vtt' } as Record<string,string>)[ext] ?? 'application/octet-stream'
}

/** Why a preview cannot be drawn, with its paths as the card names them. */
function undrawn(ws: { board: string; number: number | null }, reason: string): string {
  for (const [root, prefix] of [[path.join(projectStateDir(ws.board), 'assets', String(ws.number)), 'asset:'], [ws.board, '']]) {
    reason = reason.split(`file://${root}${path.sep}`).join(prefix).split(`${root}${path.sep}`).join(prefix)
  }
  return reason.replace(/ \(at [^)]*file:\/\/[^)]*\)$/, '').slice(0, 500)
}

export async function uploadAsset(api: AssetApi, artifact: string, sent: Pick<Sent, 'bytes' | 'file' | 'type'>,
  failed?: AssetHooks['failed'], digest?: string, derivation?: { id: string; lease: string }): Promise<AssetCall<string>> {
  const { bytes, file, type } = sent
  const size = bytes?.length ?? fs.statSync(file!).size
  const hash = digest ?? (bytes ? hashOf(bytes) : await assetFileHash(file!))
  let upload = await api.createUpload(artifact, type, size, hash, derivation)
  for (let tries = 0; !upload.ok && upload.code === 'upload_pending' && tries < 5; tries++) {
    await new Promise(resolve => setTimeout(resolve, 2000))
    upload = await api.createUpload(artifact, type, size, hash, derivation)
  }
  if (!upload.ok) { failed?.('create_upload', upload); return upload }
  const { id, url, parts, reused } = upload.value
  if (reused) return { ok: true, value: id }
  const handle = file ? await fs.promises.open(file, 'r') : null
  try {
    const slice = async (offset: number, length: number) => {
      if (bytes) return bytes.subarray(offset, offset + length)
      const data = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle!.read({ buffer: data, position: offset })
      if (bytesRead !== length) throw new Error('The asset changed during upload.')
      return data
    }
    if (parts) {
      for (let part = 1; part <= parts.count; part++) {
        const offset = (part - 1) * parts.size
        const put = await api.upload(parts.url.replace('{part}', String(part)), await slice(offset, Math.min(parts.size, size - offset)), type)
        if (!put.ok) { failed?.('upload', put); return put }
      }
      const done = await api.completeUpload(url ?? `/v1/uploads/${encodeURIComponent(id)}/complete`)
      if (!done.ok) { failed?.('complete_upload', done); return done }
    } else {
      const put = await api.upload(url ?? `/v1/uploads/${encodeURIComponent(id)}`, await slice(0, size), type)
      if (!put.ok) { failed?.('upload', put); return put }
    }
    return { ok: true, value: id }
  } finally { await handle?.close() }
}

type EntryPlan = {
  sent: Pick<Sent,'bytes'|'file'|'type'>;
  hash: string;
  size: number;
  plan: AssetPlan | null | undefined;
}

async function entryPlan(sent: EntryPlan['sent'], hooks: AssetHooks, digest?: string, prepared?: AssetPlan | null): Promise<EntryPlan> {
  const size = sent.bytes?.length ?? fs.statSync(sent.file!).size
  const plan = prepared !== undefined ? prepared : sent.file ? await hooks.plan?.({ path: sent.file, size, content_type: sent.type }) : null
  if (size > ASSET_FILE_LIMIT && plan?.upload_original !== false) throw new Error('This asset is over 100 MiB.')
  return { sent, size, hash: digest ?? (sent.bytes ? hashOf(sent.bytes) : await assetFileHash(sent.file!)), plan }
}

async function entryInput(api: AssetApi, artifact: string, item: EntryPlan, hooks: AssetHooks): Promise<AssetCall<AssetEntryInput>> {
  const { sent, size, hash, plan } = item
  const source: AssetEntryInput['source'] = { sha256: hash, size, content_type: sent.type, meta: plan?.source_meta }
  const variants: AssetEntryInput['variants'] = {}
  if (plan?.upload_original !== false) {
    const original = await uploadAsset(api, artifact, sent, hooks.failed, hash)
    if (!original.ok) return original
    variants.original = { upload: original.value }
  } else if (sent.file && hooks.local) source.local_handle = await hooks.local(sent.file, hash, size)
  for (const [name, variant] of Object.entries(plan?.variants ?? {})) {
    if ('profile' in variant) variants[name] = { derivation: { profile: variant.profile, params: variant.params }, content_type: variant.content_type }
    else {
      const output = await variant.produce()
      const uploaded = await uploadAsset(api, artifact, { file: output.path, type: output.content_type }, hooks.failed)
      if (!uploaded.ok) return uploaded
      variants[name] = { upload: uploaded.value, content_type: output.content_type, meta: output.meta }
    }
  }
  return { ok: true, value: { source, default_variant: plan?.default_variant, variants } }
}

export const artifactKey = (task: string, file: string, kind: Kind, previous?: string) =>
  'runner-artifact-' + hashOf(JSON.stringify([task, file, kind, previous]))

export async function uploadTaskAssets(
  ws: { board: string; number: number | null; cloudTask: string | null }, file: string, body: string,
  record: AssetRecord, before: Assets, api: AssetApi, hooks: AssetHooks = {},
): Promise<AssetCall<{ refs: Assets }>> {
  const failed = (stage: 'create_artifact', error: AssetProblem) => {
    hooks.failed?.(stage, error)
    return error
  }
  const refs: Assets = {}
  const sources = bodyReferences(body)
  const bundleBySource = new Map(sources.flatMap(r => r.bundle ? [[r.src, r.bundle] as const] : []))
  // Keep the existing index of cards that still use only legacy task references.
  const legacy = !sources.some(ref => isAssetRef(ref.src))
    && (sources.some(ref => isLegacyAssetRef(ref.src)) || Object.keys(before).some(isLegacyAssetRef))
  const folder = ws.number === null ? null : realPathOf(path.join(projectStateDir(ws.board), 'assets', String(ws.number)))
  const canonical = (target: string) => {
    const real = realPathOf(target)
    if (folder && real.startsWith(folder + path.sep)) {
      const local = path.relative(folder, real).split(path.sep).join('/')
      return legacy ? `.assets/${ws.number}/${local}` : assetRef(local)
    }
    return path.relative(realPathOf(path.dirname(file)), real).split(path.sep).join('/')
  }
  const equivalent = new Map<string, string[]>()
  for (const source of new Set([...Object.keys(before), ...Object.keys(record.assets)])) {
    const name = taskAssetPath(source, ws.number ?? undefined)
    if (name !== null) equivalent.set(name, [...(equivalent.get(name) ?? []), source])
  }
  const keysOf = (source: string) => [source, ...(equivalent.get(taskAssetPath(source, ws.number ?? undefined) ?? '') ?? [])]
  const required = new Map<string, number>()
  const previewLinks = new Set<string>()
  for (const block of parsePreviewBlocks(body).blocks) {
    const contentStart = body.indexOf('>', block.start) + 1
    const content = body.slice(contentStart, body.lastIndexOf('</Preview', block.end - 1))
    const start = sourcePosition(body, contentStart).line
    const locations = new Map<string, number>()
    for (const ref of bodyReferences(content, (src, line) => {
      if (!locations.has(src)) locations.set(src, start + line - 1)
    })) {
      if (ref.types.length || isTaskAssetRef(ref.src) || /^file:/i.test(ref.src) || path.win32.isAbsolute(ref.src)) required.set(ref.src, locations.get(ref.src)!)
      else if (ref.link) previewLinks.add(ref.src)
    }
  }
  const rootSources = new Set(sources.map(ref => ref.src))
  for (const ref of sources) if (!ref.link) previewLinks.delete(ref.src)
  try {
    let recoveredReferences = false
    const explicit = new Map<string, ReturnType<typeof explicitBundle>>()
    const graph = await collectSources(sources, file, {
      nativeBundle: (src, target) => explicit.has(src) && !isHyperframe(target),
      resolve: (src, owner) => {
        const bundle = owner === file ? bundleBySource.get(src) : undefined
        if (bundle && folder) {
          const entry = src === bundle ? null : resolveBoardAsset(ws.board, projectStateDir(ws.board), ws.number, src, owner)
          if (src !== bundle && !entry) throw new Error('The bundle entrypoint must be a task Asset.')
          const manifest = explicitBundle(folder, bundle, entry)
          explicit.set(src, manifest)
          const target = manifest.files.get(manifest.entrypoint)!
          return { key: canonical(target), file: target }
        }
        // 已有 artifact ID 只允许来自本任务清单。
        const id = Object.entries(before).find(([, ref]) => ref.artifact === src)
        if (id) return { key: id[0], file: null }
        const target = resolveBoardAsset(ws.board, projectStateDir(ws.board), ws.number, src, owner, owner !== file)
        if (!target) return null
        const key = canonical(target)
        if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
          const saved = (owner === file ? [src, ...keysOf(key)] : keysOf(key)).find(name => before[name]?.artifact)
          if (saved) return { key: saved, file: null }
          throw new MissingAssetFile(`file not found: ${target}`)
        }
        return { key, file: target }
      },
      read: (target, kind) => {
        if (fs.statSync(target).size > ASSET_FILE_LIMIT) throw new Error('This asset is over 100 MiB.')
        return referenceText(target, kind)
      },
      retained: (key, types) => {
        let dependencies = record.assets[key]?.dependencies ?? before[key]?.dependencies
        if (!dependencies && types.length === 1 && types[0] === 'studio' && before[key] && !recoveredReferences) {
          recoveredReferences = true
          dependencies = Object.keys(before).filter(src => src !== key)
        }
        return (dependencies ?? []).map(src => {
          const kind = record.assets[src]?.kind
          return { src, types: kind ? [kind] : [] }
        })
      },
    })
    const byKey = new Map(graph.map(node => [node.key, node]))
    const taskBundle = (node: typeof graph[number], plan?: AssetPlan | null) => {
      const specified = [...node.aliases].map(alias => explicit.get(alias)).find(Boolean)
      if (specified) return specified
      if (!node.file) return
      const root = folder && node.file.startsWith(folder + path.sep) ? folder : realPathOf(ws.board)
      if (plan?.bundle_files) {
        return implicitBundle(root, node.file, plan.bundle_files.map(file => path.resolve(path.dirname(node.file!), file)))
      }
      if (node.kind !== 'html') return
      const files = new Set<string>()
      const visit = (key: string) => {
        const dependency = byKey.get(key)
        if (!dependency?.file || files.has(dependency.file)) return
        files.add(dependency.file)
        for (const child of dependency.dependencies.values()) visit(child)
      }
      for (const [src, child] of node.dependencies) {
        if (!node.optionalDependencies.has(src)) visit(child)
      }
      return implicitBundle(root, node.file, files)
    }
    for (const node of graph) {
      const aliases = [...node.aliases]
      let previous = [...aliases, ...keysOf(node.key)].map(key => record.assets[key]).find(Boolean)
      let old = [...aliases, ...keysOf(node.key)].map(key => before[key]).find(Boolean)
      if (previous?.version && (!previous.managed || previous.artifact !== old?.artifact || previous.version !== old?.version)) {
        const version = await api.readVersion(previous.artifact, previous.version)
        if (!version.ok && version.code !== 'not_found' && version.status !== 404) return version
        if (!version.ok || version.value.file && !version.value.asset) {
          if (old?.artifact === previous.artifact && old.version === previous.version) old = undefined
          previous = { ...previous, version: 0, hash: '' }
        } else if (version.value.asset && !previous.managed) {
          previous = { ...previous, managed: true }
        }
      }
      const kind = node.kind as Kind
      let out: Sent | undefined
      const partialStudio = node.kind === 'studio' && (node.data as { version?: number })?.version === 2
      for (const problem of node.problems) {
        if (problem.optional) hooks.optionalAssetMissing?.(undrawn(ws, problemText(problem)))
      }
      let why = node.error ?? (partialStudio ? undefined : [...node.dependencies]
        .filter(([src]) => !node.optionalDependencies.has(src)).map(([, key]) => refs[key]?.error).find(Boolean))
      if (!why && node.file) {
        try {
          out = sentOf(node.file, kind, node.data)
        }
        catch (error) { why = renderError(error) }
      }
      if (!why && !node.file && old?.error && !old.version) why = old.error
      if (why) {
        const key = [...node.aliases].find(alias => required.has(alias))
        if (key) {
          const error = `${path.relative(ws.board, file)}:${required.get(key)} — ${key}: ${undrawn(ws, why)}`
          return { ok: false, code: 'bad_request', error, failure: makeFailure('validation', error, { code: 'preview_attachment', detail: error }) }
        }
        if (aliases.some(alias => previewLinks.has(alias))
          && aliases.every(alias => !rootSources.has(alias) || previewLinks.has(alias))) continue
        let pin: Assets[string] | null = old ? { ...old }
          : previous?.version ? { artifact: previous.artifact, version: previous.version, ...(previous.dependencies ? { dependencies: previous.dependencies } : {}) } : null
        if (!pin) {
          if (!ws.cloudTask) continue
          let artifact = previous?.artifact
          if (!artifact) {
            const made = await api.createArtifact(ws.cloudTask, node.key.slice(0, 200), kind, artifactKey(ws.cloudTask, node.key, kind))
            if (!made.ok) return { ...failed('create_artifact', made), error: `${node.key}: ${made.error}` }
            artifact = made.value.id
            for (const alias of node.aliases) record.assets[alias] = { artifact, kind, version: 0, hash: '' }
            hooks.save?.()
          }
          pin = { artifact }
        }
        for (const alias of node.aliases) refs[alias] = { ...pin, error: undrawn(ws, why) }
        continue
      }
      if (!node.file || !out) {
        if (old?.error && !old.version) for (const alias of node.aliases) refs[alias] = old
        else if (old) {
          let version = old.version ?? (previous?.artifact === old.artifact ? previous.version : undefined)
          if (version === undefined) {
            const art = await api.readArtifact(old.artifact)
            if (!art.ok) return art
            version = art.value.latest_version ?? 0
          }
          if (!version) continue
          if (previous?.artifact !== old.artifact || previous.version !== version) {
            const current = await api.readVersion(old.artifact, version)
            if (!current.ok) {
              if (current.code === 'not_found' || current.status === 404) continue
              return current
            }
          }
          for (const alias of node.aliases) refs[alias] = { artifact: old.artifact, version, ...(old.dependencies ? { dependencies: old.dependencies } : {}) }

        }
        continue
      }
      if (previous && previous.kind !== kind) {
        const artifact = await api.readArtifact(previous.artifact)
        if (!artifact.ok) return artifact
        if (!artifact.value.type) return { ok: false, code: 'bad_request', error: `${node.key}: The artifact type is missing.` }
        previous.kind = artifact.value.type
      }
      const manifest = fileManifest(kind, node.file)
      const json = !!manifest?.references && node.data !== undefined && typeof node.data !== 'string'
      const pluginPlan = out.file ? await hooks.plan?.({ path:out.file,size:fs.statSync(out.file).size,content_type:out.type }) : null
      const bundle = taskBundle(node, pluginPlan)
      if (!bundle && manifest?.references && node.data !== undefined && (json || kind !== 'html' && manifest.name !== 'css')) {
        const map = (src: string) => {
          const key = node.dependencies.get(src)
          const artifact = key && refs[key]?.artifact
          return artifact ? artifact + (json ? '' : splitFileReference(src)[1]) : src
        }
        out = json
          ? { kind, type: 'application/json', bytes: Buffer.from(JSON.stringify(mapReferences(manifest, node.data, map))) }
          : { kind, type: out.type, bytes: Buffer.from(mapReferences(manifest, node.data, map) as string) }
      }
      const localHash = await assetFileHash(node.file)
      const items = bundle ? new Map<string, EntryPlan>() : undefined
      if (bundle) for (const [relative, file] of [...bundle.files].sort(([a], [b]) => a.localeCompare(b))) {
        const input: EntryPlan['sent'] = file === node.file && out.bytes && !/\.html?$/i.test(file) ? out : { file, type: contentType(file) }
        items!.set(relative, await entryPlan(input, hooks, file === node.file && !input.bytes ? localHash : undefined))
      }
      const planned = items ? undefined : await entryPlan(out, hooks, out.file ? localHash : undefined, pluginPlan ?? null)
      const hash = items ? bundleDigest(bundle!.entrypoint, [...items].map(([name,value]) =>
        [name,value.hash,value.sent.type])) : planned!.hash
      let entry = previous
      const restored = (!bundle || items?.size === 1 && !aliases.some(alias => explicit.has(alias))) && !planned?.plan
        && (json || typeof node.data === 'string' && previous?.hash === localHash)
      const unchanged = restored && previous && (previous.kind ?? out.kind) === out.kind
        && localHash === (previous.localHash ?? previous.hash)
        && [...node.dependencies.values()].every(key => refs[key]?.artifact === before[key]?.artifact)
      if (!entry?.version || (!unchanged && entry.hash !== hash) || (entry.kind && entry.kind !== out.kind) || (planned?.plan && !entry.managed)) {
        if (!ws.cloudTask) continue
        let artifact = previous && (previous.kind ?? kindOf(path.extname(node.file).toLowerCase())) === out.kind ? previous.artifact : undefined
        if (!artifact) {
          const made = await api.createArtifact(ws.cloudTask, node.key.slice(0, 200), out.kind, artifactKey(ws.cloudTask, node.key, out.kind, previous?.artifact))
          if (!made.ok) return { ...failed('create_artifact', made), error: `${node.key}: ${made.error}` }
          artifact = made.value.id
          for (const alias of node.aliases) record.assets[alias] = { artifact, kind: out.kind, version: 0, hash: '' }
          hooks.save?.()
        }
        record.pendingAssets ??= {}
        let pending = record.pendingAssets[node.key]
        if (!pending || pending.artifact !== artifact || pending.hash !== hash) {
          let asset: AssetInput
          if (!items) {
            const input = await entryInput(api, artifact, planned!, hooks)
            if (!input.ok) return { ...input, error: `${node.key}: ${input.error}` }
            asset = { layout: 'file', entry: input.value }
          } else {
            const entries: Record<string, AssetEntryInput> = Object.create(null)
            for (const [name, item] of items) {
              const input = await entryInput(api, artifact, item, hooks)
              if (!input.ok) return { ...input, error: `${name}: ${input.error}` }
              entries[name] = input.value
            }
            asset = { layout: 'manifest', entrypoint: bundle!.entrypoint, entries }
          }
          pending = record.pendingAssets[node.key] = { artifact, hash, asset, key: 'runner-asset-' + crypto.randomUUID() }
          hooks.save?.()
        }
        const version = await api.publishAsset(artifact, pending.asset, pending.key)
        if (!version.ok) {
          hooks.failed?.('commit_version', version)
          if (version.code === 'conflict' && version.error === 'That upload is unfinished, or already used.') {
            delete record.pendingAssets[node.key]
            hooks.save?.()
          }
          return { ...version, error: `${node.key}: ${version.error}` }
        }
        delete record.pendingAssets[node.key]
        entry = { artifact, version: version.value.version, hash, kind: out.kind, managed: true }
      }
      entry = { ...entry, localHash, dependencies: [...node.dependencies.values()] }
      let changed = false
      for (const alias of node.aliases) {
        if (!isDeepStrictEqual(record.assets[alias], entry)) {
          record.assets[alias] = entry
          changed = true
        }
        refs[alias] = { artifact: entry.artifact, version: entry.version, ...(entry.dependencies?.length || /\.(html?|css|json|tsx|tmx|tmj|tsj)$/i.test(alias) ? { dependencies: entry.dependencies ?? [] } : {}) }
      }
      if (changed) hooks.save?.()
    }
  } catch (error) {
    return { ok: false, code: 'bad_request', error: error instanceof Error ? error.message : String(error) }
  }
  return { ok: true, value: { refs } }
}
