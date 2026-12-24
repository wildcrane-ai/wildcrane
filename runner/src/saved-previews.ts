import fs from 'node:fs'
import path from 'node:path'

import { makeFailure } from '../../cli/src/lib/agent/retry'
import { bundleFiles } from '../../cli/src/lib/cloud/asset-bundle'
import { localPathOfAsset } from '../../cli/src/lib/cloud/asset-files'
import { projectStateDir } from '../../cli/src/lib/machine/project'
import { FAST_HASH_THRESHOLD } from '../../cli/src/lib/shared/file-limits'
import { parsePreviewBlocks } from '../../cli/src/lib/shared/preview-blocks'
import { isFlatReviewPlan, type SavedPreviewInputs, type TaskReview } from '../../cli/src/lib/shared/review-plan'
import { bodyReferences, isObject } from '../../preview-components/src/internal/references'
import { assetRef, cardAssetPath, isTaskAssetPath } from '../../preview-components/src/internal/task-assets'
import type { Call } from './api'
import { zeroCopyStageFile } from './review-snapshots'
import { syncStopped } from './sync-retry'
import { cardAssetsDir, cardFile, type TaskFolder } from './task-folder'

const object = (value: unknown) => isObject(value) ? value : {}
const own = (record: Record<string, unknown>, key: string) => Object.hasOwn(record, key) ? record[key] : undefined

export async function stageSavedPreviews(
  directory: string, ws: TaskFolder, review: TaskReview, inputs: SavedPreviewInputs | undefined, stopped: () => boolean,
): Promise<Call<string | undefined>> {
  const sections: { title: string; body: string; sources: unknown }[] = []
  const contexts = new Set<string>()
  const owner = path.relative(ws.board, cardFile(ws)).split(path.sep).join('/')
  const invalid = (name: string) => {
    const error = `Missing or invalid saved review evidence: ${name}`
    return { ok: false as const, code: 'bad_request', error, failure: makeFailure('validation', error) }
  }

  function add(title: string, body: string, sources: unknown) {
    sections.push({ title, body, sources })
  }

  const stagedKeys = new Set<string>()

  async function stageSection({ title, body, sources }: typeof sections[number], index: number) {
    const files = new Map<string, { note: string }>()
    const folder = path.join(directory, String(index + 1))
    const staged = new Map<string, string>()

    function save(key: string): Call<void> {
      if (stopped()) return syncStopped
      if (!isTaskAssetPath(key) || staged.has(key)) return { ok: true, value: undefined }
      let local: string | null = null
      try { local = localPathOfAsset(ws, key) } catch { local = null }
      const stat = local ? fs.statSync(local, { throwIfNoEntry: false }) : null
      if (!local || !stat?.isFile()) {
        staged.set(key, 'The local attachment is unavailable.')
        return { ok: true, value: undefined }
      }
      const dest = path.join(folder, key)
      const isProject = key.startsWith('project/')
      const mode = zeroCopyStageFile(local, dest, {
        allowHardlink: false,
        maxCopyBytes: isProject ? 0 : FAST_HASH_THRESHOLD,
      })
      staged.set(key, mode === 'pointer' ? `local file: ${JSON.stringify(local)}` : dest)
      stagedKeys.add(key)

      const ext = path.extname(local).toLowerCase()
      if ((ext === '.html' || ext === '.htm') && ws.number) {
        const assetRoot = key.startsWith('files/')
          ? path.join(projectStateDir(ws.board, ws.cwd), 'assets', String(ws.number))
          : key.startsWith('board/') ? ws.board : ws.cwd
        const bundleDir = path.dirname(local)
        if (bundleDir !== assetRoot && bundleDir.startsWith(assetRoot + path.sep)) {
          try {
            const members = bundleFiles(bundleDir, true)
            const prefix = key.slice(0, key.indexOf('/') + 1)
            for (const member of members.values()) {
              if (member === local) continue
              const rel = path.relative(assetRoot, member).split(path.sep).join('/')
              const childKey = prefix + rel
              if (isTaskAssetPath(childKey)) {
                const saved = save(childKey)
                if (!saved.ok) return saved
              }
            }
          } catch {
            // Best-effort bundle staging.
          }
        }
      }
      return { ok: true, value: undefined }
    }

    const roots = bodyReferences(body).map(({ src, bundle }) => bundle === src && src.endsWith('/') ? src + 'index.html' : src)
    for (const src of [...new Set([...roots, ...(Array.isArray(sources) ? sources.filter((s): s is string => typeof s === 'string') : [])])]) {
      const key = cardAssetPath(src, owner, ws.number ?? undefined)
      if (!key) continue
      const saved = save(key)
      if (!saved.ok) return saved
      files.set(src, { note: staged.get(key) ?? '' })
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
        if (saved) add(title, saved, [])
      }
      for (const id of node.previews) {
        const section = object(own(content, id))
        const saved = typeof section.body === 'string' ? section.body : blocks.find(block => block.id === id)?.instructions
        if (saved === undefined) {
          if (flat) continue
          return invalid(`${title} · ${id}`)
        }
        add(`${title} · ${id}`, inputs?.sections[id]?.body ?? saved, inputs?.sections[id]?.sources ?? section.sources)
      }
    }
  }
  if ((!nodes.length || flat) && inputs) {
    if (inputs.body) {
      const body = parsePreviewBlocks(inputs.body).blocks.reduceRight((text, block) =>
        text.slice(0, block.start) + text.slice(block.end), inputs.body).trim()
      if (body) add('Task', body, [])
    }
    for (const [id, section] of Object.entries(inputs.sections)) {
      add(flat && nodes.some(node => node.previews.includes(id)) ? `${id} · current draft` : id, section.body, section.sources)
    }
  }

  const output = [...contexts]
  for (const [index, section] of sections.entries()) {
    const result = await stageSection(section, index)
    if (!result.ok) return result
    output.push(result.value)
  }

  const supplemental: string[] = []
  const local = ws.number && cardAssetsDir(ws, ws.number)
  if (local && fs.existsSync(local)) {
    for (const file of fs.readdirSync(local, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue
      const rel = path.relative(local, path.join(file.parentPath, file.name)).split(path.sep).join('/')
      if (!stagedKeys.has('files/' + rel)) {
        supplemental.push(`- ${JSON.stringify(assetRef(rel))} · local file: ${JSON.stringify(path.join(file.parentPath, file.name))}`)
      }
    }
  }
  if (supplemental.length) output.push('## Local materials\n\n' + supplemental.join('\n'))
  if (!output.length) return { ok: true, value: undefined }
  const list = path.join(directory, 'previews.md')
  fs.writeFileSync(list, output.join('\n\n') + '\n')
  return { ok: true, value: list }
}
