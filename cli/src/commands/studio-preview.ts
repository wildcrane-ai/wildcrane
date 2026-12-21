import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readStudioFolder } from '../lib/agent/studio-folder'
import { checkStudioFiles, safeStudioPath, STUDIO_FILE, VERSION_FILE, formatStudioProblem, type StudioFiles } from '../lib/shared/studio-files'
import { studioBase64Bytes, studioImageDeclarations } from '../lib/shared/studio-images'
import { locate } from '../lib/cards'
import { ASSETS, die } from '../lib/paths'
import { translating } from '../lib/agent/language'
import { say } from '../lib/io'
import type { MoveResult } from '../lib/types'

const MARKDOWN_EXT = /\.md$/i
const BITMAP_EXT = /\.(png|jpe?g|webp)$/i
const BITMAP_DATA_URL = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/

function decodeStudioBitmap(file: string, content: string): Buffer | null {
  if (!BITMAP_EXT.test(file)) return null
  const match = BITMAP_DATA_URL.exec(content)
  if (!match) return null
  const bytes = studioBase64Bytes(match[2]!)
  return bytes ? Buffer.from(bytes) : null
}

const readVersion = (files: StudioFiles) => {
  if (files[VERSION_FILE] === undefined) return null
  try {
    const v = JSON.parse(files[VERSION_FILE]!)
    if (typeof v.id === 'string' && v.id && Number.isInteger(v.version) && v.version > 0) return { id: v.id as string, version: v.version as number }
  } catch {}
  throw Error('version.json: invalid Studio version')
}
function readFolder(folder: string, baseline = false) {
  const files = readStudioFolder(folder)
  const version = readVersion(files)
  const checked = checkStudioFiles(files, version?.id.startsWith('wf_builtin_') === true, { allowLegacySections: baseline, allowLegacyPreviewCopy: baseline, allowLegacyDescription: baseline, allowLegacyIcons: baseline })
  if (!checked.ok) die(`${folder}/${formatStudioProblem(checked)}`, 'studio-problems')
  delete files[VERSION_FILE]
  return { files, version }
}
function unified(before: string | null, after: string | null, file: string, folder: string): string {
  const a = path.join(folder, 'a'), b = path.join(folder, 'b')
  fs.writeFileSync(a, before ?? ''); fs.writeFileSync(b, after ?? '')
  const result = spawnSync('git', ['diff', '--no-index', '--text', '--no-ext-diff', '--no-color', '--unified=3', before === null ? '/dev/null' : a, after === null ? '/dev/null' : b], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error || (result.status !== 0 && result.status !== 1)) throw Error(`${file}: ${result.error?.message ?? result.stderr}`)
  const lines = result.stdout.split('\n'), start = lines.findIndex(l => l.startsWith('--- '))
  return `--- ${before === null ? '/dev/null' : 'a/' + file}\n+++ ${after === null ? '/dev/null' : 'b/' + file}\n${start < 0 ? '' : lines.slice(start + 2).join('\n')}`
}
export async function cmdStudioPreview(id: number, opts: { folder: string; base: string }): Promise<MoveResult> {
  if (!locate(id)) die(`no card ${id}`, 'no-such-card')
  const destination = path.join(ASSETS, String(id), 'studio-review'), staging = `${destination}.${randomUUID()}.tmp`, backup = `${destination}.${randomUUID()}.previous`
  let moved = false
  try {
    const draft = readFolder(path.resolve(opts.folder)), base = opts.base === 'empty' ? null : readFolder(path.resolve(opts.base), true)
    const version = draft.version, baseVersion = base?.version
    if (base ? !version || !baseVersion || version.id !== baseVersion.id || version.version !== baseVersion.version : version !== null) throw Error('version.json: existing Studios need matching baseline and draft versions; use --base empty only for a new Studio without version.json')
    fs.mkdirSync(staging, { recursive: true })
    const writeFile = (file: string, content: string | Buffer) => {
      const target = path.join(staging, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content)
    }
    const saveAsset = (file: string, source: string | Buffer, label: string, extra = '') => {
      writeFile(file, source)
      return `<Asset src="asset:studio-review/${file}"${extra} label="${label}" />`
    }
    const baseDeclared = studioImageDeclarations(base?.files['package.json'], safeStudioPath).paths
    const draftDeclared = studioImageDeclarations(draft.files['package.json'], safeStudioPath).paths
    const imageAssetFor = (file: string, index: number) => {
      const before = baseDeclared.has(file) && base && Object.hasOwn(base.files, file) ? base.files[file]! : null
      const after = draftDeclared.has(file) && Object.hasOwn(draft.files, file) ? draft.files[file]! : null
      if (before === after) return null
      const beforeBitmap = before === null ? null : decodeStudioBitmap(file, before)
      const afterBitmap = after === null ? null : decodeStudioBitmap(file, after)
      if (!beforeBitmap && !afterBitmap) return null
      const rawBase = path.basename(file)
      const ext = path.extname(rawBase).toLowerCase()
      const safeBase = (rawBase.slice(0, rawBase.length - ext.length) + ext).replace(/'/g, '_')
      if (beforeBitmap && afterBitmap) {
        const beforeFile = `files/${index}/before/${safeBase}`
        const afterFile = `files/${index}/after/${safeBase}`
        writeFile(beforeFile, beforeBitmap)
        const afterLabel = translating() ? '修改后' : 'After'
        const beforeLabel = translating() ? '修改前' : 'Before'
        const variants = JSON.stringify({
          [afterLabel]: `asset:studio-review/${afterFile}`,
          [beforeLabel]: `asset:studio-review/${beforeFile}`,
        })
        return saveAsset(afterFile, afterBitmap, file, ` variants='${variants}'`)
      }
      if (afterBitmap) return saveAsset(`files/${index}/${safeBase}`, afterBitmap, file)
      const deletedLabel = translating() ? '已删除' : 'deleted'
      return saveAsset(`files/${index}/before/${safeBase}`, beforeBitmap!, `${file} (${deletedLabel})`)
    }
    const textAssetFor = (file: string, diff: string, source: string) => {
      const before = base && Object.hasOwn(base.files, file) ? base.files[file]! : null
      const after = Object.hasOwn(draft.files, file) ? draft.files[file]! : null
      if (file !== STUDIO_FILE && before === after) return null
      const tags = []
      if (before !== after) tags.push(saveAsset(diff, unified(before, after, file, staging), file))
      if (after !== null) tags.push(saveAsset(source, after, file))
      return tags.join('\n\n')
    }
    const source = `${STUDIO_FILE}.txt`
    const tag = textAssetFor(STUDIO_FILE, `${STUDIO_FILE}.diff`, source)!
    const paths = [...new Set([...Object.keys(base?.files ?? {}), ...Object.keys(draft.files)])].sort()
    const attachments: string[] = []
    for (const file of paths) {
      if (file === STUDIO_FILE) continue
      const index = attachments.length
      const item = baseDeclared.has(file) || draftDeclared.has(file)
        ? imageAssetFor(file, index)
        : MARKDOWN_EXT.test(file)
          ? textAssetFor(file, `files/${index}/change.diff`, `files/${index}/after.txt`)
          : null
      if (item) attachments.push(item)
    }
    const items = attachments.join('\n\n')
    const files = attachments.length >= 3 ? `<Set label="${translating() ? '附属文件' : 'Files'}">\n\n${items}\n\n</Set>` : items
    for (const p of ['a', 'b']) fs.rmSync(path.join(staging, p), { force: true })
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    if (fs.existsSync(destination)) { fs.renameSync(destination, backup); moved = true }
    fs.renameSync(staging, destination); fs.rmSync(backup, { recursive: true, force: true })
    say([tag, files].filter(Boolean).join('\n\n'))
    return { file: path.join(destination, source), tag, files }
  } catch (error) {
    if (moved && !fs.existsSync(destination)) fs.renameSync(backup, destination)
    if (error && typeof error === 'object' && 'kind' in error) throw error
    die(error instanceof Error ? error.message : String(error), 'bad-args')
  } finally { fs.rmSync(staging, { recursive: true, force: true }) }
}
