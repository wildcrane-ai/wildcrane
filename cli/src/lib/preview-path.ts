import { isProjectRef, isTaskAssetRef, projectAssetPath, taskAssetPath } from '../../../preview-components/src/internal/task-assets'

/** Check a task reference (or project: reference when allowed) and the extension the component expects. */
export function assetName(
  src: string,
  cardId: number,
  exts: readonly string[],
  allowProject = false,
): { name: string } | { expected: string; actual: string } {
  const prefixHint = allowProject ? 'asset:<path> or project:<path>' : 'asset:<path>'
  const expected = `${prefixHint}${!exts.length ? '' : `.${exts.length === 1 ? exts[0] : `{${exts.join(',')}}`}`}`
  const name = (allowProject ? projectAssetPath(src) : null) ?? taskAssetPath(src, cardId)
  if (name === null) {
    const external = !isTaskAssetRef(src) && !(allowProject && isProjectRef(src)) && /^[a-z][\w+.-]*:/i.test(src)
    const actual = external ? `an external address ${JSON.stringify(src)}` : JSON.stringify(src)
    return { expected, actual }
  }
  const ext = name.split('.').pop()!.toLowerCase()
  if (exts.length && (!name.includes('.') || !exts.includes(ext))) return { expected, actual: `file type ${JSON.stringify(name.includes('.') ? ext : '')}` }
  return { name }
}
