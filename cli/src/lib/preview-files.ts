import { frameDeclarations } from '../../../preview-components/src/internal/frame-declarations'
import { shotDeclarations } from '../../../preview-components/src/internal/shot-declarations'
import { parse as parseYaml } from 'yaml'
import path from 'node:path'
import { explicitBundle } from './cloud/asset-bundle'
// 卡片预览引用的文件：与 Runner 上传共用 SDK 的依赖收集，在会话结束前报出缺失、越界和不符合声明的内容。

import fs from 'node:fs'
import { collectSources, MissingAssetFile, type CollectorHost } from '../../../preview-components/src/internal/collect'
import { splitFileReference } from '../../../preview-components/src/internal/file-references'
import { isLegacyAssetRef, isTaskAssetRef } from '../../../preview-components/src/internal/task-assets'
import { bodyReferences } from '../../../preview-components/src/internal/references'
import { referenceText } from './draw-mockup'
import { resolveBoardAsset } from './machine/asset-path'
import { compileMotionPreview, motionPreviewError } from './motion-preview'
import { InvalidBoardStatePath } from './machine/project'
import { BOARD_STATE, KANBAN, rel } from './paths'
import type { ContractError } from './spec-contract'

/** Validate local paths and the files reached by previews. */
export async function validatePreviewFiles(card: string, id: number, text: string, warn?: (message: string) => void): Promise<ContractError[]> {
  const errors: ContractError[] = []
  const lines = new Map<string, Set<number>>()
  const sources = bodyReferences(text, (src, line) => {
    const [file] = splitFileReference(src)
    if (!lines.has(file)) lines.set(file, new Set())
    lines.get(file)!.add(line)
  })
  const bundles = new Map(sources.flatMap(source => source.bundle ? [[source.src, source.bundle] as const] : []))
  const warnings = new Set<string>()
  const fileLines = new Map<string, string[]>()
  const lineOf = (file: string, source: string) => {
    let content = fileLines.get(file)
    if (!content) {
      content = fs.readFileSync(file, 'utf8').split('\n')
      fileLines.set(file, content)
    }
    return Math.max(1, content.findIndex(line => line.includes(source)) + 1)
  }
  const host: CollectorHost = {
    isolate: true,
    nativeBundle: src => bundles.has(src),
    resolve: (src, owner) => {
      const dependency = owner !== card
      try {
        const bundle = !dependency ? bundles.get(src) : undefined
        const resolved = src === bundle ? null : resolveBoardAsset(KANBAN, BOARD_STATE, id, src, owner, dependency)
        const file = bundle ? (() => {
          const root = fs.realpathSync(path.join(BOARD_STATE,'assets',String(id)))
          if (src !== bundle && !resolved) throw Error('The bundle entrypoint must be a task Asset')
          const manifest = explicitBundle(root,bundle,resolved)
          return manifest.files.get(manifest.entrypoint)!
        })() : resolved
        if (!file) return null
        if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new MissingAssetFile('no such file')
        if (warn && isLegacyAssetRef(src)) {
          const locations = dependency
            ? [lineOf(owner, src)]
            : lines.get(src) ?? []
          const replacement = dependency ? 'a path relative to this file' : 'asset:<path>'
          for (const line of locations) warnings.add(`${rel(owner)}:${line} [legacy-asset-reference] ${src} is deprecated. Use ${replacement}.`)
        }
        return { key: fs.realpathSync(file), file }
      } catch (error) {
        if (dependency) {
          if (error instanceof Error && /^(?:link )?outside the board:/.test(error.message)) {
            throw new Error("outside this card's files")
          }
          throw error
        }
        const rule = error instanceof InvalidBoardStatePath ? error.kind : 'asset-reference'
        const message = error instanceof Error ? error.message : String(error)
        if (rule !== 'asset-reference' || isTaskAssetRef(src) || /^absolute path:/.test(message)) {
          for (const line of lines.get(src) ?? []) errors.push({ file: rel(card), line, rule, message: `${src}: ${message}. Fix the reference or add the file.` })
          lines.delete(src)
        }
        return null
      }
    },
    read: referenceText,
    retained: () => [],
  }
  const graph = await collectSources(sources, card, host)
  for (const { line, message } of shotDeclarations(text, graph, file => fs.readFileSync(file, 'utf8'), parseYaml)) {
    errors.push({ file: rel(card), line, rule: 'preview-shots', message })
  }
  const frames = frameDeclarations(text, graph)
  for (const problem of frames.problems) {
    const line = problem.file ? lineOf(problem.file, JSON.stringify(problem.at.split('/').at(-1))) : problem.line ?? 1
    errors.push({ file: rel(problem.file ?? card), line, rule: 'preview-frame', message: `${problem.at}: ${problem.message}` })
  }
  const kinds = new Map(graph.map((n) => [n.key, n.kind]))
  for (const node of graph) {
    const file = rel(node.file ?? card)
    if (node.file && frames.motionFiles.has(node.key)) {
      try {
        await compileMotionPreview(node.file)
      } catch (error) {
        const problem = motionPreviewError(error, node.file)
        errors.push({ file: rel(problem.file), line: problem.line, rule: 'motion-preview', message: problem.message })
        continue
      }
    }
    for (const p of node.problems) {
      const line = p.line ?? (p.at && node.file ? lineOf(node.file, JSON.stringify(p.src)) : 1)
      if (p.optional) warn?.(`${file}:${line} [preview-file] ${p.src}: ${p.message}. The overlay audio segment will be skipped.`)
      else errors.push({ file, line, rule: 'preview-file', message: `${p.at ? `${p.at}: ` : ''}${p.src}: ${p.message}. Fix the reference or add the file.` })
    }
    // A storyboard or compare holds files, never another compare, nor a storyboard in a storyboard (#526).
    if (node.kind !== 'storyboard' && node.kind !== 'compare') continue
    for (const [src, key] of node.dependencies) {
      const kind = kinds.get(key)
      if (kind === 'compare' || (node.kind === 'storyboard' && kind === 'storyboard')) {
        errors.push({ file, line: 1, rule: 'preview-nesting', message: `${src} is a ${kind}, which cannot go inside a ${node.kind}. Name its files directly.` })
      }
    }
  }
  for (const message of warnings) warn?.(message)
  return errors
}
