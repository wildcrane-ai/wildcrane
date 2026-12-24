// Explicit offline R2 snapshot builder & publisher for external task share links (#2094).
// Only invoked when a task has an active share link; unshared tasks never touch R2.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { parseDocument } from 'yaml'

import { resolveAssetBundle } from '../../cli/src/lib/cloud/asset-bundle'
import { contentType, fileSha256, localPathOfAsset } from '../../cli/src/lib/cloud/asset-files'
import { isHtmlFile, scopedMockup } from '../../cli/src/lib/dress-page'
import { drawMockup, referenceText } from '../../cli/src/lib/draw-mockup'
import { parseFrontmatter } from '../../cli/src/lib/frontmatter'
import { resolveBoardAsset } from '../../cli/src/lib/machine/asset-path'
import { projectStateDir, realPathOf } from '../../cli/src/lib/machine/project'
import { compileMotionPreview, motionPreviewError } from '../../cli/src/lib/motion-preview'
import { numberOfCard } from '../../cli/src/lib/shared/board-files'
import { TEXT_BUFFER_LIMIT } from '../../cli/src/lib/shared/file-limits'
import { collectSources, MissingAssetFile } from '../../preview-components/src/internal/collect'
import { officeExtension, PDF, type OfficeExtension } from '../../preview-components/src/internal/document'
import { splitFileReference } from '../../preview-components/src/internal/file-references'
import { frameDeclarations } from '../../preview-components/src/internal/frame-declarations'
import { hyperframeSize } from '../../preview-components/src/internal/hyperframe-document'
import { previewCanvasSize } from '../../preview-components/src/internal/preview-canvas'
import { bodyReferences, kindOf } from '../../preview-components/src/internal/references'
import { decodeFilePath, isBlockedProjectRelPath, isTaskAssetPath, projectAssetPath } from '../../preview-components/src/internal/task-assets'
import * as api from './api'
import { localProject } from './cache'
import { installedOffice, renderOfficePdf } from './document-preview'
import { allowedProjects, existingManagedProjects, isAuthorizedProjectPath, managedProjectDir } from './folders'
import { rememberProjectDir } from './gateway-fs'
import { checkMediaTools, probeMediaFile, transcodeVideoToMp4, type MediaProbeResult } from './media-hls'
import { extractRelativeLocalRefs, rewriteProjectRefsInCss, rewriteProjectRefsInHtml, shareProjectAssetUrl } from './project-refs'
import { logRunner } from './runner-log'

export const SHARE_FILE_MAX_BYTES = 100 * 1024 * 1024
export const SHARE_TOTAL_MAX_BYTES = 500 * 1024 * 1024
const VIDEO_TRANSCODE_SIZE_THRESHOLD = 20 * 1024 * 1024
const VIDEO_TRANSCODE_BITRATE_THRESHOLD = 2_500_000
const VIDEO_TRANSCODE_MAX_EDGE = 1280
const POLL_MS = 60_000
const CLAIM_RETRY_SECONDS = [2, 5, 30]
const UPLOAD_RETRY_MS = [1000, 2000]

export class SnapshotBuildError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SnapshotBuildError'
    this.code = code
  }
}

export interface SnapshotBlobPayload {
  sha256: string
  size: number
  content_type: string
  file?: string
  bytes?: Buffer
}

export interface BuiltShareSnapshot {
  card_body: string
  preview_names: Record<string, Record<string, string>>
  manifest: Record<string, Record<string, unknown>>
  blobs: SnapshotBlobPayload[]
  total_bytes: number
}

export interface SnapshotBuildDeps {
  checkMediaTools?: typeof checkMediaTools
  probeMediaFile?: typeof probeMediaFile
  transcodeVideoToMp4?: typeof transcodeVideoToMp4
  renderOfficePdf?: (bytes: Uint8Array, ext: OfficeExtension) => Promise<Uint8Array>
  officeAvailable?: () => Promise<boolean>
}

function findCardFile(boardDir: string, taskNumber: number, preferredPath?: string | null): string | null {
  const realBoard = realPathOf(boardDir)
  if (preferredPath && !preferredPath.startsWith('/') && !preferredPath.includes('..')) {
    const candidate = path.resolve(realBoard, preferredPath)
    if (candidate.startsWith(realBoard + path.sep) && fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      return candidate
    }
  }
  if (!Number.isSafeInteger(taskNumber) || taskNumber <= 0) return null
  const roots = [path.join(realBoard, 'todo'), path.join(realBoard, '.archive')]
  const walk = (dir: string): string | null => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const hit = walk(full)
        if (hit) return hit
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = path.relative(realBoard, full).split(path.sep).join('/')
        if (numberOfCard(rel) === taskNumber) return full
      }
    }
    return null
  }
  for (const root of roots) {
    const hit = walk(root)
    if (hit) return hit
  }
  return null
}

function shouldTranscodeVideo(probe: MediaProbeResult, size: number): boolean {
  if (!probe.nativeCompatible) return true
  if (size > VIDEO_TRANSCODE_SIZE_THRESHOLD) return true
  if (Math.max(probe.width, probe.height) > VIDEO_TRANSCODE_MAX_EDGE) return true
  if (probe.bitrate > VIDEO_TRANSCODE_BITRATE_THRESHOLD) return true
  return false
}

async function defaultOfficeAvailable(): Promise<boolean> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  return execFileAsync(installedOffice(), ['--version'], { timeout: 5_000 }).then(() => true, () => false)
}

export async function buildShareSnapshot(options: {
  projectDir: string
  taskNumber: number
  cardPath?: string | null
  scratchDir: string
  signal?: AbortSignal
  deps?: SnapshotBuildDeps
}): Promise<BuiltShareSnapshot> {
  const { projectDir, taskNumber, cardPath, scratchDir, signal } = options
  const deps = options.deps ?? {}
  const realProject = realPathOf(projectDir)
  const akbDir = path.join(realProject, '.akb')
  const boardDir = path.join(akbDir, 'kanban')
  const stateDir = projectStateDir(boardDir, realProject)
  const realState = realPathOf(stateDir)
  const assetFolder = path.join(realState, 'assets', String(taskNumber))
  const realBoard = realPathOf(boardDir)
  const insideDir = (candidate: string, dir: string) => candidate === dir || candidate.startsWith(dir + path.sep)

  const cardFile = findCardFile(boardDir, taskNumber, cardPath)
  if (!cardFile) {
    throw new SnapshotBuildError('card_missing', 'Task card file was not found on this computer.')
  }

  const rawCard = await readFile(cardFile, 'utf8')
  const parsed = parseFrontmatter(rawCard)
  const cardBody = parsed.body

  const ws = { board: realBoard, number: taskNumber }
  const blobs = new Map<string, SnapshotBlobPayload>()
  const manifest: Record<string, Record<string, unknown>> = Object.create(null)
  let totalBytes = 0

  const registerBlob = (blob: SnapshotBlobPayload): string => {
    if (blob.size < 0) {
      throw new SnapshotBuildError('invalid_asset', 'An asset file has an invalid size.')
    }
    if (blob.size > SHARE_FILE_MAX_BYTES) {
      throw new SnapshotBuildError('share_too_large', 'Files exceed the share limit (100 MB per file / 500 MB total).')
    }
    if (!blobs.has(blob.sha256)) {
      totalBytes += blob.size
      if (totalBytes > SHARE_TOTAL_MAX_BYTES) {
        throw new SnapshotBuildError('share_too_large', 'Files exceed the share limit (100 MB per file / 500 MB total).')
      }
      blobs.set(blob.sha256, blob)
    }
    return blob.sha256
  }

  const canonical = (file: string): string => {
    const resolved = realPathOf(file)
    if (resolved !== file) throw new Error('Asset paths cannot follow symbolic links.')
    let key: string
    if (file.startsWith(assetFolder + path.sep)) {
      key = 'files/' + path.relative(assetFolder, file).split(path.sep).join('/')
    } else if (file.startsWith(realBoard + path.sep)) {
      key = 'board/' + path.relative(realBoard, file).split(path.sep).join('/')
    } else if (file.startsWith(realProject + path.sep)) {
      key = 'project/' + path.relative(realProject, file).split(path.sep).join('/')
    } else {
      throw new Error('Invalid task asset path.')
    }
    if (localPathOfAsset(ws, key) !== file) throw new Error('Invalid task asset path.')
    return key
  }

  let derivedCounter = 0
  const checkTools = deps.checkMediaTools ?? checkMediaTools
  const probeMedia = deps.probeMediaFile ?? probeMediaFile
  const transcodeMp4 = deps.transcodeVideoToMp4 ?? transcodeVideoToMp4
  const convertOffice = deps.renderOfficePdf ?? ((bytes: Uint8Array, ext: OfficeExtension) => renderOfficePdf(bytes, ext))
  const isOfficeReady = deps.officeAvailable ?? defaultOfficeAvailable

  const projectRefsByKey = new Map<string, Set<string>>()
  const buildingKeys = new Set<string>()

  const recordProjectRefs = (ownerKey: string, keys: Iterable<string>) => {
    let set = projectRefsByKey.get(ownerKey)
    if (!set) {
      set = new Set()
      projectRefsByKey.set(ownerKey, set)
    }
    for (const k of keys) set.add(k)
  }

  const resolveProjectRef = (rawSrc: string): { key: string; file: string; url: string } => {
    const [base, suffix] = splitFileReference(rawSrc)
    const rel = projectAssetPath(base)
    if (!rel) {
      throw new SnapshotBuildError('invalid_project_asset', `Invalid or restricted project asset reference: ${rawSrc}`)
    }
    const target = path.resolve(realProject, rel)
    if (!target.startsWith(realProject + path.sep)) {
      throw new SnapshotBuildError('invalid_project_asset', `Project asset escapes the project directory: ${rawSrc}`)
    }
    const linfo = fs.lstatSync(target, { throwIfNoEntry: false })
    if (linfo?.isSymbolicLink()) {
      throw new SnapshotBuildError('invalid_project_asset', `Symbolic links are not allowed in shared snapshots: ${rawSrc}`)
    }
    if (!linfo) {
      throw new SnapshotBuildError('missing_project_asset', `Referenced project file was not found: ${rawSrc}`)
    }
    const resolved = realPathOf(target)
    if (resolved !== target || !resolved.startsWith(realProject + path.sep)) {
      throw new SnapshotBuildError('invalid_project_asset', `Symbolic links are not allowed in shared snapshots: ${rawSrc}`)
    }
    if (!linfo.isFile()) {
      throw new SnapshotBuildError('missing_project_asset', `Referenced project path is not a file: ${rawSrc}`)
    }
    return { key: canonical(target), file: target, url: shareProjectAssetUrl(rel, suffix) }
  }

  const collectProjectScopePaths = (seedKeys: Iterable<string>): string[] => {
    const seen = new Set<string>()
    const out = new Set<string>()
    const walk = (key: string) => {
      if (seen.has(key)) return
      seen.add(key)
      for (const projKey of projectRefsByKey.get(key) ?? []) {
        if (manifest[projKey]?.source) {
          out.add(projKey)
          walk(projKey)
        }
      }
    }
    for (const key of seedKeys) walk(key)
    return [...out]
  }

  const rewriteAndCollectProjectRefs = async (
    ownerKey: string,
    text: string,
    format: 'html' | 'css',
  ): Promise<{ text: string; changed: boolean }> => {
    const found = new Map<string, string>()
    const rewrite = (rawSrc: string) => {
      const resolved = resolveProjectRef(rawSrc)
      found.set(resolved.key, resolved.file)
      return resolved.url
    }
    const rewritten = format === 'html'
      ? rewriteProjectRefsInHtml(text, rewrite)
      : rewriteProjectRefsInCss(text, rewrite)
    if (found.size) {
      recordProjectRefs(ownerKey, found.keys())
      for (const [projKey, projFile] of found) {
        if (!manifest[projKey] && !buildingKeys.has(projKey)) {
          await addFileEntry(projKey, projFile, kindOf(path.extname(projFile).toLowerCase()))
        }
      }
    }
    return { text: rewritten, changed: rewritten !== text }
  }

  const resolveRelativeProjectRef = (ownerFile: string, rawSrc: string): { key: string; file: string } | null => {
    const [base] = splitFileReference(rawSrc.trim())
    const decoded = decodeFilePath(base)
    if (!decoded || decoded.startsWith('/') || /[\\:\u0000-\u001f\u007f]/.test(decoded)) return null
    const target = path.resolve(path.dirname(ownerFile), decoded)
    if (!target.startsWith(realProject + path.sep)) return null
    if (insideDir(target, akbDir) || insideDir(target, realBoard) || insideDir(target, realState)) return null
    const rel = path.relative(realProject, target).split(path.sep).join('/')
    if (!rel || rel.length > 1024 || isBlockedProjectRelPath(rel)) return null
    const linfo = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!linfo || linfo.isSymbolicLink() || !linfo.isFile()) return null
    const resolved = realPathOf(target)
    if (resolved !== target || !resolved.startsWith(realProject + path.sep)) return null
    if (insideDir(resolved, akbDir) || insideDir(resolved, realBoard) || insideDir(resolved, realState)) return null
    let key: string
    try {
      key = canonical(resolved)
    } catch {
      return null
    }
    if (!key.startsWith('project/') || !isTaskAssetPath(key)) return null
    return { key, file: resolved }
  }

  const collectRelativeProjectRefs = async (
    ownerKey: string,
    ownerFile: string,
    text: string,
    format: 'html' | 'css',
  ): Promise<void> => {
    const found = new Map<string, string>()
    for (const rawSrc of extractRelativeLocalRefs(text, format)) {
      const resolved = resolveRelativeProjectRef(ownerFile, rawSrc)
      if (resolved) found.set(resolved.key, resolved.file)
    }
    if (!found.size) return
    recordProjectRefs(ownerKey, found.keys())
    for (const [projKey, projFile] of found) {
      if (!manifest[projKey] && !buildingKeys.has(projKey)) {
        await addFileEntry(projKey, projFile, kindOf(path.extname(projFile).toLowerCase()))
      }
    }
  }

  const addFileEntry = async (key: string, file: string, kind: string): Promise<Record<string, unknown>> => {
    signal?.throwIfAborted()
    if (manifest[key]) return manifest[key]
    buildingKeys.add(key)
    try {
      const info = await stat(file)
      const mime = contentType(file)
      const ext = officeExtension(file)

      // Office documents (.docx / .pptx) are exported synchronously to PDF.
      if (ext) {
        if (info.size < 1) {
          throw new SnapshotBuildError('empty_asset', 'An empty asset file cannot be shared.')
        }
        if (info.size > SHARE_FILE_MAX_BYTES) {
          throw new SnapshotBuildError('share_too_large', 'Files exceed the share limit (100 MB per file / 500 MB total).')
        }
        if (!await isOfficeReady()) {
          throw new SnapshotBuildError('media_tool_missing', 'LibreOffice is required to share Office documents.')
        }
        const rawBytes = await readFile(file)
        const pdfBytes = Buffer.from(await convertOffice(rawBytes, ext))
        const pdfHash = createHash('sha256').update(pdfBytes).digest('hex')
        registerBlob({ sha256: pdfHash, size: pdfBytes.byteLength, content_type: PDF, bytes: pdfBytes })
        const sourceHash = createHash('sha256').update(rawBytes).digest('hex')
        const variants: Record<string, unknown> = {
          pdf: { state: 'ready', sha256: pdfHash, size: pdfBytes.byteLength, content_type: PDF },
        }
        // Also retain original when it fits well inside the remaining budget.
        if (info.size > 0 && info.size <= SHARE_FILE_MAX_BYTES && totalBytes + info.size <= SHARE_TOTAL_MAX_BYTES) {
          registerBlob({ sha256: sourceHash, size: info.size, content_type: mime, file })
          variants.original = { state: 'ready', sha256: sourceHash, size: info.size, content_type: mime }
        }
        const entry = {
          kind,
          source: { sha256: sourceHash, size: info.size, content_type: mime, local_available: false },
          variants,
          default_variant: 'pdf',
        }
        manifest[key] = entry
        return entry
      }

      // Video files: transcode large or non-browser-compatible sources to 720p H.264 MP4.
      if (mime.startsWith('video/')) {
        const tools = await checkTools()
        let probe: MediaProbeResult | null = null
        if (tools.ffprobe) {
          try {
            probe = await probeMedia(file, `${info.size}:${info.mtimeMs}`, info.size, mime)
          } catch {
            probe = null
          }
        }
        const needsTranscode = probe
          ? (probe.kind === 'video' && shouldTranscodeVideo(probe, info.size))
          : (mime !== 'video/mp4' && mime !== 'video/webm') || info.size > VIDEO_TRANSCODE_SIZE_THRESHOLD
        if (needsTranscode) {
          if (!tools.ffmpeg || !probe) {
            if (info.size > SHARE_FILE_MAX_BYTES) {
              throw new SnapshotBuildError('share_too_large', 'Files exceed the share limit (100 MB per file / 500 MB total).')
            }
            throw new SnapshotBuildError('media_tool_missing', 'ffmpeg is required to transcode this video for sharing.')
          }
          const outFile = path.join(scratchDir, `video-${++derivedCounter}.mp4`)
          await transcodeMp4(file, outFile, probe, signal)
          const outStat = await stat(outFile)
          const outHash = await fileSha256(outFile)
          registerBlob({ sha256: outHash, size: outStat.size, content_type: 'video/mp4', file: outFile })
          const entry = {
            kind,
            source: { sha256: outHash, size: outStat.size, content_type: 'video/mp4', local_available: false },
            variants: {
              preview: { state: 'ready', sha256: outHash, size: outStat.size, content_type: 'video/mp4' },
            },
            default_variant: 'preview',
          }
          manifest[key] = entry
          return entry
        }
      }

      const fileExt = path.extname(file).toLowerCase()
      if (isHtmlFile(file) || fileExt === '.css') {
        if (info.size > TEXT_BUFFER_LIMIT) {
          throw new Error('This text preview exceeds the 32 MiB limit.')
        }
        const rawText = await readFile(file, 'utf8')
        const format = isHtmlFile(file) ? 'html' : 'css'
        if (key.startsWith('project/')) {
          await collectRelativeProjectRefs(key, file, rawText, format)
        }
        if (rawText.includes('project:')) {
          const { text: rewritten, changed } = await rewriteAndCollectProjectRefs(
            key,
            rawText,
            format,
          )
          if (changed) {
            const bytes = Buffer.from(rewritten, 'utf8')
            const sha256 = createHash('sha256').update(bytes).digest('hex')
            registerBlob({ sha256, size: bytes.byteLength, content_type: mime, bytes })
            const entry = {
              kind,
              source: { sha256, size: bytes.byteLength, content_type: mime, local_available: false },
              variants: {
                original: { state: 'ready', sha256, size: bytes.byteLength, content_type: mime },
              },
              default_variant: 'original',
            }
            manifest[key] = entry
            return entry
          }
        }
      }

      if (info.size > SHARE_FILE_MAX_BYTES) {
        throw new SnapshotBuildError('share_too_large', 'Files exceed the share limit (100 MB per file / 500 MB total).')
      }
      const sha256 = await fileSha256(file)
      registerBlob({ sha256, size: info.size, content_type: mime, file })
      const entry = {
        kind,
        source: { sha256, size: info.size, content_type: mime, local_available: false },
        variants: {
          original: { state: 'ready', sha256, size: info.size, content_type: mime },
        },
        default_variant: 'original',
      }
      manifest[key] = entry
      return entry
    } finally {
      buildingKeys.delete(key)
    }
  }

  const relCardPath = path.relative(realBoard, cardFile).split(path.sep).join('/')
  const activeCardOwner = relCardPath.startsWith('.archive/')
    ? path.join(realBoard, relCardPath.replace(/^\.archive\//, 'todo/'))
    : cardFile

  const sources = bodyReferences(cardBody)
  if (sources.length > 0) {
    const explicit = new Map<string, { dir: string; prefix: string; files: Map<string, string> }>()
    const graph = await collectSources(sources, cardFile, {
      isolate: true,
      nativeBundle: (_source, target) => explicit.has(canonical(target)),
      readYaml: parseDocument,
      resolve: (source, owner, bundle) => {
        let target: string | null = null
        if (source !== bundle) {
          if (owner === cardFile && activeCardOwner !== cardFile) {
            const preferred = resolveBoardAsset(realBoard, stateDir, taskNumber, source, activeCardOwner, false)
            if (preferred && fs.statSync(preferred, { throwIfNoEntry: false })?.isFile()) {
              target = preferred
            } else {
              const actual = resolveBoardAsset(realBoard, stateDir, taskNumber, source, cardFile, false)
              target = actual && fs.statSync(actual, { throwIfNoEntry: false })?.isFile() ? actual : preferred
            }
          } else {
            target = resolveBoardAsset(realBoard, stateDir, taskNumber, source, owner, owner !== cardFile)
          }
        }
        if (bundle) {
          if (source !== bundle && !target) throw new Error('The bundle entrypoint must be a task Asset')
          const found = resolveAssetBundle(assetFolder, bundle, target, owner === cardFile ? undefined : owner)
          target = found.files.get(found.entrypoint)!
          const pathKey = canonical(target)
          const prefix = pathKey.slice(0, -(found.entrypoint.length + 1))
          explicit.set(pathKey, { dir: found.dir, prefix, files: found.files })
        }
        if (!target) return null
        const key = canonical(target)
        if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return { key, file: target }
        if (owner === cardFile) return { key, file: null }
        throw new MissingAssetFile(`file not found: ${target}`)
      },
      read: (file, kind) => {
        const info = fs.statSync(file)
        if (info.size > TEXT_BUFFER_LIMIT) throw new Error('This text preview exceeds the 32 MiB limit.')
        if (kind !== 'html') return referenceText(file, kind)
        return drawMockup(file)
      },
      retained: () => [],
    })

    const byPath = new Map(graph.map(node => [node.key, node]))
    const { motionFiles } = frameDeclarations(cardBody, graph)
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

    for (const node of graph) {
      if (!keepNodes.has(node.key) || !isTaskAssetPath(node.key)) continue
      if (!node.file) {
        if (node.error) manifest[node.key] = { error: node.error }
        continue
      }

      const bundle = explicit.get(node.key)
      const motion = motionFiles.has(node.key) ? await compileMotionPreview(node.file, {
        assetRoot: assetFolder,
        bundleRoot: bundle?.dir,
        projectRoot: realProject,
        rewriteProjectRef: (rel, suffix) => shareProjectAssetUrl(rel, suffix),
      }).catch(error => {
        const problem = motionPreviewError(error, node.file!)
        throw new Error(`${problem.file}:${problem.line}: ${problem.message}`)
      }) : undefined

      const entry = await addFileEntry(node.key, node.file, node.kind)

      if (motion?.projectDependencies.length) {
        const motionProjectKeys: string[] = []
        for (const projFile of motion.projectDependencies) {
          const projKey = canonical(projFile)
          motionProjectKeys.push(projKey)
          if (!manifest[projKey]) {
            await addFileEntry(projKey, projFile, kindOf(path.extname(projFile).toLowerCase()))
          }
        }
        recordProjectRefs(node.key, motionProjectKeys)
      }

      if (node.kind === 'html' && typeof node.data === 'string') {
        const size = previewCanvasSize(node.data)
        if (motion || /\.tsx$/i.test(node.file)) {
          const rawCompiled = motion ? motion.html : scopedMockup(node.data)
          const compiledHtml = !motion && rawCompiled.includes('project:')
            ? (await rewriteAndCollectProjectRefs(node.key, rawCompiled, 'html')).text
            : rawCompiled
          const compiled = Buffer.from(compiledHtml)
          const compiledHash = createHash('sha256').update(compiled).digest('hex')
          registerBlob({ sha256: compiledHash, size: compiled.byteLength, content_type: 'text/html', bytes: compiled })
          const motionSize = motion ? hyperframeSize(motion.html) ?? hyperframeSize(node.data) : undefined
          const variants = entry.variants as Record<string, unknown>
          variants.preview = {
            state: 'ready',
            sha256: compiledHash,
            size: compiled.byteLength,
            content_type: 'text/html',
            meta: {
              rendered_page: true,
              ...(motion ? { motion_preview: true } : {}),
              ...(motionSize ? { motion_size: motionSize } : {}),
              ...(size ? { canvas_size: size } : {}),
            },
          }
          entry.default_variant = 'preview'
        } else if (size) {
          const src = entry.source as Record<string, unknown>
          src.meta = { ...(src.meta as Record<string, unknown> | undefined), canvas_size: size }
        }
      }

      let scopeProjectDeps: string[] = []
      if (bundle || motion) {
        const prefix = bundle?.prefix ?? node.key.slice(0, node.key.lastIndexOf('/'))
        const files = motion?.scope ?? bundle!.files.values()
        const members = [...files].map(file => [canonical(file), file] as const)
        for (const [key, file] of members) {
          if (key !== node.key && !manifest[key]) {
            await addFileEntry(key, file, kindOf(path.extname(file).toLowerCase()))
          }
        }
        const memberKeys = members.map(([key]) => key)
        scopeProjectDeps = collectProjectScopePaths([node.key, ...memberKeys])
        entry.preview_scope = { prefix, paths: [...new Set([node.key, ...memberKeys, ...scopeProjectDeps])].sort() }
      }

      if (bundle) {
        const src = entry.source as Record<string, unknown>
        src.meta = { ...(src.meta as Record<string, unknown> | undefined), native_bundle: true }
      } else if (!motion && node.kind === 'html') {
        const prefix = node.key.slice(0, node.key.lastIndexOf('/'))
        const paths = new Set([node.key])
        const visit = (key: string) => {
          for (const dep of byPath.get(key)?.dependencies.values() ?? []) {
            if (paths.has(dep) || !manifest[dep]?.source) continue
            if (dep.startsWith(prefix + '/') || dep.startsWith('project/')) {
              paths.add(dep)
              visit(dep)
            }
          }
        }
        visit(node.key)
        scopeProjectDeps = collectProjectScopePaths(paths)
        for (const projKey of scopeProjectDeps) paths.add(projKey)
        entry.preview_scope = { prefix, paths: [...paths].sort() }
      }

      const dependencies = motion
        ? [...new Set([...motion.dependencies.map(canonical), ...scopeProjectDeps])]
        : [...new Set([...node.dependencies.values(), ...scopeProjectDeps])].filter(key => isTaskAssetPath(key) && manifest[key]?.source)
      if (dependencies.length) entry.dependencies = dependencies
    }
  }

  return {
    card_body: cardBody,
    preview_names: {},
    manifest,
    blobs: [...blobs.values()],
    total_bytes: totalBytes,
  }
}

async function readBlobSlice(blob: SnapshotBlobPayload, start: number, end: number): Promise<Uint8Array> {
  if (end <= start) return new Uint8Array(0)
  if (blob.bytes) return blob.bytes.subarray(start, end)
  const fh = await open(blob.file!, 'r')
  try {
    const length = end - start
    const buf = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset)
      if (bytesRead <= 0) throw new Error('Unexpected EOF reading snapshot blob.')
      offset += bytesRead
    }
    return buf
  } finally {
    await fh.close()
  }
}

async function findProjectDirForSnapshot(machineId: string, projectId: string): Promise<string | null> {
  for (const dir of [...allowedProjects(), ...existingManagedProjects()]) {
    const real = realPathOf(dir)
    if (localProject(real) === projectId) return real
  }
  const managed = managedProjectDir(projectId)
  if (managed && isAuthorizedProjectPath(managed, projectId)) return realPathOf(managed)
  const listed = await api.listFolders(machineId)
  if (listed.ok) {
    for (const f of listed.value.folders) {
      rememberProjectDir(f.project, f.path)
      if (f.project === projectId) return isAuthorizedProjectPath(f.path, projectId)
    }
  }
  return null
}

function retryableCall(res: Extract<api.Call<never>, { ok: false }>): boolean {
  if (res.status === 429) return res.code !== 'daily_write_budget_reached' && res.code !== 'quota_exceeded'
  if (res.status && res.status >= 400 && res.status < 500 && res.status !== 408) return false
  return res.code === 'timeout' || api.temporaryCloudFailure(res)
}

export interface PerformSnapshotDeps {
  findProjectDir?: (machineId: string, projectId: string) => Promise<string | null>
  buildSnapshot?: typeof buildShareSnapshot
  renewShareSnapshot?: typeof api.renewShareSnapshot
  checkShareSnapshotBlobs?: typeof api.checkShareSnapshotBlobs
  putShareSnapshotBlob?: typeof api.putShareSnapshotBlob
  completeShareSnapshotBlob?: typeof api.completeShareSnapshotBlob
  commitShareSnapshot?: typeof api.commitShareSnapshot
  retryDelaysMs?: readonly number[]
}

export async function performSnapshot(
  machineId: string,
  claim: api.ShareSnapshotClaim,
  controller: AbortController,
  deps: PerformSnapshotDeps = {},
): Promise<void> {
  const findProjectDir = deps.findProjectDir ?? findProjectDirForSnapshot
  const buildSnapshot = deps.buildSnapshot ?? buildShareSnapshot
  const renew = deps.renewShareSnapshot ?? api.renewShareSnapshot
  const checkBlobs = deps.checkShareSnapshotBlobs ?? api.checkShareSnapshotBlobs
  const putBlob = deps.putShareSnapshotBlob ?? api.putShareSnapshotBlob
  const completeBlob = deps.completeShareSnapshotBlob ?? api.completeShareSnapshotBlob
  const commit = deps.commitShareSnapshot ?? api.commitShareSnapshot
  const retryDelays = deps.retryDelaysMs ?? UPLOAD_RETRY_MS
  const { signal } = controller
  const step = async <T>(work: () => Promise<api.Call<T>>): Promise<api.Call<T>> => {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      const res = await work()
      signal.throwIfAborted()
      const delay = retryDelays[attempt]
      if (res.ok || delay === undefined || !retryableCall(res)) return res
      if (delay > 0) await pause(delay, undefined, { signal })
    }
  }

  let deadline: ReturnType<typeof setTimeout> | undefined
  const trackLease = (expires: string) => {
    clearTimeout(deadline)
    deadline = setTimeout(() => controller.abort(), Math.max(0, Date.parse(expires) - Date.now())).unref()
  }
  trackLease(claim.lease_expires_at)
  let renewing = Promise.resolve()
  const renewTimer = setInterval(() => {
    renewing = renewing.then(async () => {
      if (signal.aborted) return
      const res = await renew(claim.id, machineId, signal)
      if (res.ok) {
        if (!signal.aborted) trackLease(res.value.lease_expires_at)
      } else if (!retryableCall(res)) {
        controller.abort()
      }
    })
  }, 40_000).unref()

  const commitError = async (code: string, message: string) => {
    if (signal.aborted) return
    logRunner('preview', 'failed', { task: claim.task_id, stage: 'upload', code })
    await step(() => commit(claim.id, { error: { code, message } }, signal)).catch(() => {})
  }

  const handleCallFailure = async (
    stage: string,
    res: Extract<api.Call<never>, { ok: false }>,
    fallbackCode: string,
  ): Promise<void> => {
    logRunner('preview', 'failed', { task: claim.task_id, stage, code: res.code, status: res.status })
    if (!retryableCall(res) && ![401, 403, 404, 410].includes(res.status ?? 0)) {
      await commitError(res.code || fallbackCode, res.error)
    }
  }

  const uploadBlobItem = async (
    item: api.ShareSnapshotBlobCheckResult,
    blob: SnapshotBlobPayload,
    allowResetRetry: boolean,
  ): Promise<boolean> => {
    if (item.state === 'ready') return true
    if (item.upload.method === 'PUT') {
      const data = await readBlobSlice(blob, 0, blob.size)
      const uploaded = await step(() => putBlob(item.upload.url, data, blob.content_type, signal))
      if (!uploaded.ok) {
        await handleCallFailure('upload_blob', uploaded, 'upload_failed')
        return false
      }
      return true
    }
    if (!item.upload.parts) return true

    const retryAfterReset = async (): Promise<boolean> => {
      const rechecked = await step(() => checkBlobs(
        claim.id,
        [{ sha256: blob.sha256, size: blob.size, content_type: blob.content_type }],
        signal,
      ))
      if (!rechecked.ok) {
        await handleCallFailure('check_blobs', rechecked, 'upload_failed')
        return false
      }
      const nextItem = rechecked.value.results.find(r => r.sha256 === blob.sha256)
      if (!nextItem) {
        await commitError('upload_failed', 'Missing blob upload state after reset.')
        return false
      }
      return uploadBlobItem(nextItem, blob, false)
    }

    const { count, size: partSize, url: partTemplate } = item.upload.parts
    for (let part = 1; part <= count; part++) {
      const start = (part - 1) * partSize
      const end = Math.min(blob.size, start + partSize)
      const chunk = await readBlobSlice(blob, start, end)
      const partUrl = partTemplate.replace('{part}', String(part))
      const uploaded = await step(() => putBlob(partUrl, chunk, 'application/octet-stream', signal))
      if (!uploaded.ok) {
        if (uploaded.status === 409 && allowResetRetry) {
          return retryAfterReset()
        }
        await handleCallFailure('upload_blob_part', uploaded, 'upload_failed')
        return false
      }
      if (uploaded.value?.state === 'ready') return true
    }

    const completed = await step(() => completeBlob(item.upload.url, signal))
    if (!completed.ok) {
      if (completed.status === 409 && allowResetRetry) {
        return retryAfterReset()
      }
      await handleCallFailure('complete_blob', completed, 'upload_failed')
      return false
    }
    return true
  }

  const scratchDir = await mkdtemp(path.join(tmpdir(), 'wildcrane-share-snapshot-'))
  try {
    const projectDir = await findProjectDir(machineId, claim.project_id)
    if (!projectDir) {
      await commitError('folder_missing', 'Project folder was not found on this computer.')
      return
    }

    const built = await buildSnapshot({
      projectDir,
      taskNumber: claim.task_number,
      cardPath: claim.card_path,
      scratchDir,
      signal,
    })

    if (built.blobs.length > 0) {
      const checked = await step(() => checkBlobs(
        claim.id,
        built.blobs.map(b => ({ sha256: b.sha256, size: b.size, content_type: b.content_type })),
        signal,
      ))
      if (!checked.ok) {
        await handleCallFailure('check_blobs', checked, 'upload_failed')
        return
      }
      const byHash = new Map(built.blobs.map(b => [b.sha256, b]))
      for (const item of checked.value.results) {
        if (item.state === 'ready') continue
        const blob = byHash.get(item.sha256)
        if (!blob) continue
        if (!await uploadBlobItem(item, blob, true)) return
      }
    }

    const committed = await step(() => commit(claim.id, {
      card_body: built.card_body,
      preview_names: Object.keys(built.preview_names).length > 0 ? built.preview_names : (claim.preview_names ?? {}),
      manifest: built.manifest,
      total_bytes: built.total_bytes,
    }, signal))
    if (!committed.ok) {
      await handleCallFailure('commit_version', committed, 'snapshot_failed')
    }
  } catch (error) {
    if (signal.aborted) return
    if (error instanceof SnapshotBuildError) {
      await commitError(error.code, error.message)
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    await commitError('snapshot_failed', message)
  } finally {
    clearInterval(renewTimer)
    await renewing
    clearTimeout(deadline)
    await rm(scratchDir, { recursive: true, force: true }).catch(() => {})
  }
}

export function startShareSnapshots(machineId: string) {
  let running = false
  let pending = false
  let stopped = false
  let claimFailures = 0
  let active: AbortController | undefined
  let fallback: ReturnType<typeof setInterval> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const scheduleRetry = () => {
    const delay = CLAIM_RETRY_SECONDS[claimFailures++]
    if (!delay || stopped) return
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => wake(), delay * 1000).unref()
  }

  const drain = async () => {
    if (running || stopped) return
    running = true
    try {
      while (pending && !stopped) {
        pending = false
        const claimed = await api.claimShareSnapshot(machineId)
        if (!claimed.ok) {
          if (api.temporaryCloudFailure(claimed)) scheduleRetry()
          continue
        }
        claimFailures = 0
        if (stopped || !claimed.value.snapshot) continue
        active = new AbortController()
        await performSnapshot(machineId, claimed.value.snapshot, active)
        active = undefined
        pending = true
      }
    } catch {
      scheduleRetry()
    } finally {
      running = false
      active = undefined
    }
  }

  const wake = () => {
    if (stopped) return
    pending = true
    void drain()
  }

  const realtime = (online: boolean) => {
    if (stopped) return
    if (online) {
      clearInterval(fallback)
      fallback = undefined
    } else {
      fallback ??= setInterval(wake, POLL_MS).unref()
    }
  }

  realtime(false)
  wake()
  return {
    wake,
    realtime,
    stop() {
      stopped = true
      clearInterval(fallback)
      clearTimeout(retryTimer)
      active?.abort()
    },
  }
}
