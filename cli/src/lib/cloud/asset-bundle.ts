import fs from 'node:fs'
import path from 'node:path'
import { assetPath } from '../../../../preview-components/src/internal/asset-store'
import { assetRef, relativeAssetRef, taskAssetPath } from '../../../../preview-components/src/internal/task-assets'
import { ASSET_FILE_LIMIT } from '../shared/file-limits'

export const BUNDLE_FILE_LIMIT = 2048

function inside(root: string, file: string) {
  const held = path.relative(root, file).split(path.sep).join('/')
  if (!assetPath(held)) throw new Error('The asset must be inside its bundle root.')
  return held
}

export function explicitBundle(root: string, ref: string, entry: string | null) {
  if (!ref.startsWith('asset:') || !ref.endsWith('/')) throw new Error('bundle must name an asset: subdirectory ending with /.')
  const relative = taskAssetPath(ref.slice(0, -1))
  if (!relative || !assetPath(relative)) throw new Error('Invalid asset bundle directory.')
  const dir = path.join(root, ...relative.split('/'))
  const files = bundleFiles(dir)
  const entrypoint = entry === null ? ['index.html', 'index.htm'].find(file => files.has(file))
    : inside(dir, entry)
  if (!entrypoint || !files.has(entrypoint)) throw new Error('The bundle entrypoint is missing.')
  return { entrypoint, files }
}

export function bundleFiles(dir: string, skipHidden = false) {
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error('The asset bundle must be a real directory.')
  const files = new Map<string, string>()
  const visit = (folder: string) => {
    for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
      if (skipHidden && file.name.startsWith('.')) continue
      const abs = path.join(folder, file.name)
      if (file.isSymbolicLink()) throw new Error(`Asset bundles cannot contain symbolic links: ${abs}`)
      if (file.isDirectory()) visit(abs)
      else if (file.isFile()) {
        if (fs.statSync(abs).size > ASSET_FILE_LIMIT) throw new Error(`This asset is over 100 MiB: ${abs}`)
        files.set(inside(dir, abs), abs)
      }
      else throw new Error('Asset bundles can contain only regular files.')
      if (files.size > BUNDLE_FILE_LIMIT) throw new Error(`An asset bundle holds at most ${BUNDLE_FILE_LIMIT} files.`)
    }
  }
  visit(dir)
  return files
}

export function resolveAssetBundle(root: string, bundle: string, entry: string | null, owner?: string) {
  if (owner) {
    if (!bundle.endsWith('/')) throw new Error('bundle must name a directory ending with /.')
    const source = assetRef(inside(root, owner))
    const ref = relativeAssetRef(bundle + 'index.html', source)
    if (!ref) throw new Error('The bundle directory must be inside the task asset folder.')
    bundle = ref.slice(0, -'index.html'.length)
  }
  return explicitBundle(root, bundle, entry)
}
