import fs from 'node:fs'
import path from 'node:path'
import { assetPath } from '../../../../artifact-sdk/src/internal/asset-store'
import { taskAssetPath } from '../../../../artifact-sdk/src/internal/task-assets'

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
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error('The asset bundle must be a real directory.')
  const files = new Map<string, string>()
  const visit = (folder: string) => {
    for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
      const abs = path.join(folder, file.name)
      if (file.isSymbolicLink()) throw new Error('Asset bundles cannot contain symbolic links.')
      if (file.isDirectory()) visit(abs)
      else if (file.isFile()) files.set(inside(dir, abs), abs)
      else throw new Error('Asset bundles can contain only regular files.')
      if (files.size > 2048) throw new Error('An asset bundle holds at most 2048 files.')
    }
  }
  visit(dir)
  const entrypoint = entry === null ? ['index.html', 'index.htm'].find(file => files.has(file))
    : inside(dir, entry)
  if (!entrypoint || !files.has(entrypoint)) throw new Error('The bundle entrypoint is missing.')
  return { entrypoint, files }
}

export function implicitBundle(root: string, entry: string, dependencies: Iterable<string>) {
  const files = new Map<string, string>()
  for (const file of [entry, ...dependencies]) {
    const relative = inside(root, file)
    if (fs.realpathSync(file) !== file) throw new Error('Asset bundles cannot contain symbolic links.')
    files.set(relative, file)
  }
  return { entrypoint: inside(root, entry), files }
}
