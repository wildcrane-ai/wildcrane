import fs from 'node:fs'
import path from 'node:path'

import { withLock } from '../lock'
import { runnerHome } from './runner'

export const bundledCacheDirectory = (name: string) =>
  path.resolve(process.env.AI4KANBAN_HOME || runnerHome(), name)

const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })

function complete(folder: string, files: Map<string, Uint8Array>, compareBytes = false): boolean {
  if (!stat(folder)?.isDirectory()) return false
  let count = 0
  const check = (dir: string, prefix = ''): boolean => fs.readdirSync(dir, { withFileTypes: true }).every(entry => {
    const name = prefix + entry.name
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) return check(file, name + '/')
    const bytes = files.get(name)
    if (!entry.isFile() || !bytes) return false
    const info = stat(file)
    if (!info?.isFile() || info.size !== bytes.byteLength) return false
    count++
    return (process.platform === 'win32' ? (info.mode & 0o222) === 0 : (info.mode & 0o777) === 0o444)
      && (!compareBytes || fs.readFileSync(file).equals(bytes))
  })
  try {
    return check(folder) && count === files.size
  } catch (error) {
    // A cache can disappear while another process is inspecting it.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

/** Publish a read-only tree, with a stable snapshot path when the source can change. */
export function materializeReadOnlyCache(folder: string, files: Map<string, Uint8Array>, replaceable = false): string {
  if (!replaceable && complete(folder, files)) return folder
  return withLock(`${folder}.lock`, 'local file cache', () => {
    const previous = `${folder}.previous`
    if (replaceable && stat(previous)) {
      if (stat(folder)) fs.rmSync(previous, { recursive: true, force: true })
      else fs.renameSync(previous, folder)
    }
    const link = replaceable && process.platform !== 'win32'
    const target = link && stat(folder)?.isSymbolicLink() ? fs.readlinkSync(folder) : ''
    const priorTree = target && path.basename(target) === target && target.startsWith(path.basename(folder) + '.tmp-')
      ? path.join(path.dirname(folder), target) : ''
    if (complete(priorTree || folder, files, replaceable)) return folder
    const staged = fs.mkdtempSync(`${folder}.tmp-`)
    const stagedLink = `${staged}.link`
    let published = false
    try {
      for (const [name, bytes] of files) {
        const file = path.join(staged, name)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, bytes, { flag: 'wx' })
        fs.chmodSync(file, 0o444)
      }
      if (link) fs.symlinkSync(path.basename(staged), stagedLink, 'dir')
      if (!replaceable) fs.rmSync(folder, { recursive: true, force: true })
      else if (stat(folder) && (!link || !stat(folder)?.isSymbolicLink())) fs.renameSync(folder, previous)
      try { fs.renameSync(link ? stagedLink : staged, folder) } catch (error) {
        if (replaceable && stat(previous)) fs.renameSync(previous, folder)
        throw error
      }
      published = true
      if (replaceable) fs.rmSync(previous, { recursive: true, force: true })
      if (priorTree) fs.rmSync(priorTree, { recursive: true, force: true })
      return folder
    } finally {
      if (!published || !link) fs.rmSync(staged, { recursive: true, force: true })
      if (link) fs.rmSync(stagedLink, { force: true })
    }
  })
}
