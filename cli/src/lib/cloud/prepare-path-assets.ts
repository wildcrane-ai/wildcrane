import { parseDocument } from 'yaml'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { collectSources, MissingAssetFile, problemText } from '../../../../preview-components/src/internal/collect'
import { bodyReferences, kindOf } from '../../../../preview-components/src/internal/references'
import { encodeFileReferencePath } from '../../../../preview-components/src/internal/file-references'
import { hyperframeSize } from '../../../../preview-components/src/internal/hyperframe-document'
import { previewCanvasSize } from '../../../../preview-components/src/internal/preview-canvas'
import {
  assetRef, cardAssetPath, isPathAssetManifest, isTaskAssetPath, type PathAssetEntry, type PathEntryInfo, type PathEntryInput, type TaskAssetManifest, type TaskAssetWrite,
} from '../../../../preview-components/src/internal/task-assets'
import { resolveBoardAsset } from '../machine/asset-path'
import { assertBoardStatePath, projectStateDir, realPathOf } from '../machine/project'
import { compileMotionPreview, motionPreviewError } from '../motion-preview'
import { drawMockup, referenceText } from '../draw-mockup'
import { scopedMockup } from '../dress-page'
import { frameDeclarations } from '../../../../preview-components/src/internal/frame-declarations'
import { taskOfAssets } from '../shared/board-files'
import { ASSET_FILE_LIMIT } from '../shared/file-limits'
import { renderError } from '../preview-validation'
import { resolveAssetBundle } from './asset-bundle'
import type { AssetPlan } from './asset-plugin'
import { assetFileHash, contentType, undrawn } from './task-assets-upload'
import { transferTaskBlobs, type AssetTransferApi, type PlannedBlob, type TransferResult } from './path-assets-transfer'

type Folder = { board: string; number: number | null }
type Hooks = {
  plan?: (input: { path: string; size: number; content_type: string }) => Promise<AssetPlan | null>
  local?: (file: string, sha256: string, size: number) => Promise<string>
  optionalAssetMissing?: (error: string) => void
}
type FileSnapshot = { file: string; size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number }
type FileFingerprint = FileSnapshot & { hash: string }
class AssetChanged extends Error {}
const localChanged = { ok: false, code: 'local_changed', error: 'An asset changed during transfer.' } as const

export function readPathAssetManifest(text: string | null | undefined): TaskAssetManifest | null {
  if (!text) return null
  try {
    const body = JSON.parse(text)
    return isPathAssetManifest(body) ? body : null
  } catch {
    return null
  }
}

export function localPathOfAsset(ws: Folder, name: string) {
  if (!isTaskAssetPath(name)) return null
  const i = name.indexOf('/')
  if (name.startsWith('tools/')) return null
  const state = projectStateDir(ws.board)
  const root = name.startsWith('files/')
    ? path.join(realPathOf(state), 'assets', String(ws.number))
    : realPathOf(ws.board)
  if (name.startsWith('files/') && ws.number === null) return null
  const relative = name.slice(i + 1)
  if (name.startsWith('board/') && (relative.split('/').some(part => ['.git', '.akb', '.sync'].includes(part)) || taskOfAssets(relative))) {
    throw new Error('Asset paths cannot use board state files.')
  }
  const file = path.join(root, relative)
  assertBoardStatePath(file, state, ws.number)
  if (realPathOf(file) !== file) throw new Error('Asset paths cannot follow symbolic links.')
  return file
}

function matches(snapshot: FileSnapshot) {
  const current = fs.statSync(snapshot.file, { throwIfNoEntry: false })
  return current && realPathOf(snapshot.file) === snapshot.file && current.isFile()
    && current.size === snapshot.size && current.ino === snapshot.ino && current.dev === snapshot.dev
    && current.ctimeMs === snapshot.ctimeMs && current.mtimeMs === snapshot.mtimeMs
}

function snapshotOf(file: string): FileSnapshot {
  const stat = fs.statSync(file)
  return { file, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, dev: stat.dev }
}

function assertUnchanged(snapshot: FileSnapshot) {
  if (!matches(snapshot)) throw new AssetChanged(localChanged.error)
}

function retainedAsset(entry: PathEntryInfo | undefined): PathAssetEntry | undefined {
  if (!entry?.source || entry.source.local_available) return
  const variants = Object.fromEntries(Object.entries(entry.variants).flatMap(([key, v]) =>
    v.state === 'ready' && v.sha256 ? [[key, { sha256: v.sha256, content_type: v.content_type, meta: v.meta }]] : []))
  if (!Object.hasOwn(variants, entry.default_variant ?? 'original')) return
  const { local_available: _local, ...source } = entry.source
  return { ...entry, source, variants }
}

export async function preparePathAssets(
  ws: Folder & { task: string; project: string }, card: string, body: string, prior: TaskAssetManifest,
  api: AssetTransferApi, accountKey: string, hooks: Hooks = {}, signal?: AbortSignal,
): Promise<TransferResult<{ write: TaskAssetWrite; matches: () => boolean }>> {
  const state = projectStateDir(ws.board)
  const folder = path.join(realPathOf(state), 'assets', String(ws.number))
  const board = realPathOf(ws.board)
  const entries: Record<string, PathEntryInput> = Object.create(null)
  const local = new Map<string, FileFingerprint>()
  const htmlSnapshots = new Map<string, FileSnapshot>()
  const blobs = new Map<string, PlannedBlob>()
  const canonical = (file: string) => {
    if (realPathOf(file) !== file) throw new Error('Asset paths cannot follow symbolic links.')
    const root = file.startsWith(folder + path.sep) ? folder : board
    const key = (root === folder ? 'files/' : 'board/') + path.relative(root, file).split(path.sep).join('/')
    if (localPathOfAsset(ws, key) !== file) throw new Error('Invalid task asset path.')
    return key
  }
  const fingerprint = async (file: string, before?: FileSnapshot): Promise<FileFingerprint> => {
    if (local.has(file)) return local.get(file)!
    const snapshot = before ?? snapshotOf(file)
    const hash = await assetFileHash(file).finally(() => assertUnchanged(snapshot))
    const item = { ...snapshot, hash }
    local.set(file, item)
    return item
  }
  const need = (item: FileFingerprint) => {
    blobs.set(item.hash, { sha256: item.hash, size: item.size, file: item.file })
    return item.hash
  }
  const add = async (name: string, file: string, kind: string, usePlugin: boolean, snapshot = snapshotOf(file)) => {
    const type = contentType(file)
    const plan = usePlugin && hooks.plan
      ? await hooks.plan({ path: file, size: snapshot.size, content_type: type }).finally(() => assertUnchanged(snapshot))
      : null
    if (plan?.upload_original !== false && snapshot.size > ASSET_FILE_LIMIT) throw new Error('This asset is over 100 MiB.')
    const item = await fingerprint(file, snapshot)
    const entry: PathAssetEntry = {
      kind, source: { sha256: item.hash, size: item.size, content_type: type, meta: plan?.source_meta },
      variants: {}, default_variant: plan?.default_variant,
    }
    if (plan?.upload_original !== false) entry.variants.original = { sha256: need(item) }
    else if (hooks.local) entry.source.local_handle = await hooks.local(file, item.hash, item.size)
    for (const [variant, config] of Object.entries(plan?.variants ?? {})) {
      if ('profile' in config) entry.variants[variant] = {
        derivation: { profile: config.profile, params: config.params }, content_type: config.content_type,
      }
      else {
        const output = await config.produce()
        const produced = await fingerprint(output.path)
        if (produced.size > ASSET_FILE_LIMIT) throw new Error('A preview variant is over 100 MiB.')
        entry.variants[variant] = { sha256: need(produced), content_type: output.content_type, meta: output.meta }
      }
    }
    entries[name] = entry
    return entry
  }

  try {
    const sources = bodyReferences(body)
    const explicit = new Map<string, { prefix: string; files: Map<string, string> }>()
    const graph = await collectSources(sources, card, {
      isolate: true,
      nativeBundle: (_source, target) => explicit.has(canonical(target)),
      readYaml: parseDocument,
      resolve: (source, owner, bundle) => {
        let target = source === bundle ? null : resolveBoardAsset(ws.board, state, ws.number, source, owner, owner !== card)
        if (bundle) {
          if (source !== bundle && !target) throw new Error('The bundle entrypoint must be a task Asset')
          const found = resolveAssetBundle(folder, bundle, target, owner === card ? undefined : owner)
          target = found.files.get(found.entrypoint)!
          const pathKey = canonical(target)
          const prefix = pathKey.slice(0, -(found.entrypoint.length + 1))
          explicit.set(pathKey, { prefix, files: found.files })
        }
        if (!target) return null
        const key = canonical(target)
        if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return { key, file: target }
        if (prior.entries[key]) return { key, file: null }
        if (owner === card) return { key, file: null }
        throw new MissingAssetFile(`file not found: ${target}`)
      },
      read: (file, kind) => {
        const snapshot = snapshotOf(file)
        if (snapshot.size > ASSET_FILE_LIMIT) throw new Error('This asset is over 100 MiB.')
        htmlSnapshots.set(file, snapshot)
        if (kind !== 'html') return referenceText(file, kind)
        return drawMockup(file, dependency => {
          if (fs.statSync(dependency, { throwIfNoEntry: false })?.isFile() && !htmlSnapshots.has(dependency)) {
            htmlSnapshots.set(dependency, snapshotOf(dependency))
          }
        })
      },
      retained: key => {
        const entry = prior.entries[key]
        if (!entry?.source) return []
        return (entry.dependencies ?? []).flatMap(dependency => {
          const file = localPathOfAsset(ws, dependency)
          if (!file) return []
          const src = dependency.startsWith('files/') ? assetRef(dependency.slice('files/'.length))
            : encodeFileReferencePath(path.relative(path.dirname(card), file).split(path.sep))
          return [{ src, types: [] }]
        })
      },
    })
    const byPath = new Map(graph.map(node => [node.key, node]))
    const { files: framed, motionFiles } = frameDeclarations(body, graph)
    const rootRefs = new Set(sources.map(ref => ref.src))
    const keepNodes = new Set<string>()
    const markKeep = (node: (typeof graph)[number] | undefined) => {
      if (!node || keepNodes.has(node.key)) return
      keepNodes.add(node.key)
      if (motionFiles.has(node.key)) return
      for (const dep of node.dependencies.values()) markKeep(byPath.get(dep))
    }
    for (const node of graph) {
      if ([...node.aliases].some(alias => rootRefs.has(alias))) markKeep(node)
    }
    const unchangedSources = new Set<string>()
    for (const node of graph) {
      if (!keepNodes.has(node.key)) continue
      if (!isTaskAssetPath(node.key)) {
        const fallback = cardAssetPath(node.key, path.relative(ws.board, card).split(path.sep).join('/'), ws.number ?? undefined)
        if (fallback && node.error) entries[fallback] = { error: undrawn(ws, node.error) }
        continue
      }
      try {
        for (const problem of node.problems) if (problem.optional) hooks.optionalAssetMissing?.(undrawn(ws, problemText(problem)))
        const previous = prior.entries[node.key]
        if (!node.file) {
          if (node.error) throw new Error(node.error)
          const retained = retainedAsset(previous)
          if (retained) {
            entries[node.key] = retained
            if (retained.variants.preview && 'meta' in retained.variants.preview && retained.variants.preview.meta?.motion_preview === true) {
              for (const key of retained.preview_scope?.paths ?? []) {
                const member = retainedAsset(prior.entries[key])
                if (member && !entries[key]) entries[key] = member
              }
            }
            continue
          }
          throw new Error(previous?.error ?? 'The local file is unavailable.')
        }
        const snapshot = htmlSnapshots.get(node.file)
        if (snapshot) assertUnchanged(snapshot)
        const motion = motionFiles.has(node.key) ? await compileMotionPreview(node.file, {
          assetRoot: folder,
          observe: file => {
            canonical(file)
            const before = htmlSnapshots.get(file)
            if (before) assertUnchanged(before)
            else htmlSnapshots.set(file, snapshotOf(file))
          },
        }).catch(error => {
          if (error instanceof AssetChanged) throw error
          const problem = motionPreviewError(error, node.file!)
          throw new Error(`${problem.file}:${problem.line}: ${problem.message}`)
        }) : undefined
        if (node.error && !motion) throw new Error(node.error)
        const entry = await add(node.key, node.file, node.kind, !motion, snapshot)
        const dependencies = motion ? motion.dependencies.map(canonical)
          : [...new Set(node.dependencies.values())].filter(key => isTaskAssetPath(key)
            && (entries[key]?.source || prior.entries[key]?.source))
        if (dependencies.length) entry.dependencies = dependencies
        const unchangedSource = previous?.source && previous.source.sha256 === entry.source.sha256
          && [...(previous.dependencies ?? [])].sort().join('\0') === [...dependencies].sort().join('\0')
          && dependencies.every(key => unchangedSources.has(key))
        if (unchangedSource) unchangedSources.add(node.key)
        const oldPreview = previous?.source && previous.variants.preview
        const retainPreview = unchangedSource && !framed.has(node.key) && !explicit.has(node.key)
          && previous.default_variant === 'preview' && previous.preview_scope?.paths.length === 1
          && oldPreview?.state === 'ready' && oldPreview.sha256 && !oldPreview.meta?.rendered_page
          // Old snapshots recorded runtime dependencies only. A TSX import can change the compiled page.
          && (!/\.tsx$/i.test(node.file) || !/['"]\.\.?(?:\/)/.test(fs.readFileSync(node.file, 'utf8')))
        if (node.kind === 'html' && typeof node.data === 'string') {
          const size = previewCanvasSize(node.data)
          if (retainPreview && oldPreview?.sha256) {
            entry.variants.preview = { sha256: oldPreview.sha256, content_type: oldPreview.content_type, meta: oldPreview.meta }
            entry.default_variant = 'preview'
          } else if (motion || /\.tsx$/i.test(node.file)) {
            const bytes = Buffer.from(motion?.html ?? scopedMockup(node.data))
            if (bytes.byteLength > ASSET_FILE_LIMIT) throw new Error('A preview variant is over 100 MiB.')
            const sha256 = createHash('sha256').update(bytes).digest('hex')
            blobs.set(sha256, { sha256, size: bytes.byteLength, bytes })
            const preview = entry.variants.preview
            const meta = preview && 'meta' in preview ? preview.meta : undefined
            const motionSize = motion ? hyperframeSize(motion.html) ?? hyperframeSize(node.data) : undefined
            entry.variants.preview = { sha256, content_type: 'text/html', meta: {
              ...meta, rendered_page: true, ...(motion && { motion_preview: true }), ...(motionSize && { motion_size: motionSize }), ...(size && { canvas_size: size }),
            } }
            entry.default_variant = 'preview'
          } else if (size) {
            entry.source.meta = { ...entry.source.meta, canvas_size: size }
          }
        }
        const bundle = explicit.get(node.key)
        if (bundle || motion) {
          const prefix = bundle?.prefix ?? node.key.slice(0, node.key.lastIndexOf('/'))
          const files = motion?.scope ?? bundle!.files.values()
          const members = [...files].map(file => [canonical(file), file] as const)
          for (const [key, file] of members) {
            const before = htmlSnapshots.get(file)
            if (before) assertUnchanged(before)
            if (key !== node.key && !entries[key]?.source) {
              await add(key, file, kindOf(path.extname(file).toLowerCase()), !!motion && byPath.has(key), before)
            }
          }
          entry.preview_scope = { prefix, paths: members.map(([key]) => key).sort() }
        }
        if (bundle) {
          entry.source.meta = { ...entry.source.meta, native_bundle: true }
        } else if (!motion && node.kind === 'html') {
          const prefix = node.key.slice(0, node.key.lastIndexOf('/'))
          const paths = new Set([node.key])
          const visit = (key: string) => {
            for (const dep of byPath.get(key)?.dependencies.values() ?? []) {
              if (paths.has(dep) || !dep.startsWith(prefix + '/') || !entries[dep]?.source) continue
              paths.add(dep)
              visit(dep)
            }
          }
          if (!retainPreview) visit(node.key)
          entry.preview_scope = { prefix, paths: [...paths].sort() }
        }
      } catch (error) {
        if (error instanceof AssetChanged) return localChanged
        entries[node.key] = { error: undrawn(ws, renderError(error)) || 'This attachment is unavailable.' }
      }
    }
    const required = new Set(Object.values(entries).flatMap(e => e.source ? Object.values(e.variants)
      .flatMap(v => 'sha256' in v ? [v.sha256] : []) : []))
    for (const entry of Object.values(prior.entries)) {
      if (!entry.source) continue
      for (const variant of Object.values(entry.variants)) {
        if (variant.state === 'ready' && variant.sha256) required.delete(variant.sha256)
      }
    }
    const pushed = await transferTaskBlobs(api, ws.task, ws.project, accountKey,
      [...blobs.values()].filter(blob => required.has(blob.sha256)), { signal })
    const unchanged = () => [...local.values(), ...htmlSnapshots.values()].every(matches)
    if (!pushed.ok) {
      const readOrChecksumFailed = pushed.code === 'asset_transfer_failed' ||
        (pushed.code === 'bad_request' && /^The uploaded bytes do not match sha256(?: and size)?\.$/.test(pushed.error))
      return readOrChecksumFailed && !unchanged() ? localChanged : pushed
    }
    if (!unchanged()) return localChanged
    return { ok: true, value: { write: { base_revision: prior.revision, entries }, matches: unchanged } }
  } catch (error) {
    return { ok: false, code: 'bad_request', error: undrawn(ws, renderError(error)) }
  }
}
