import { isTaskAssetRef, taskAssetPath } from '../../../preview-components/src/internal/task-assets'

/** Check a task reference and the extension the component expects. */
export function assetName(src: string, cardId: number, exts: readonly string[]): { name: string } | { expected: string; actual: string } {
  const expected = `asset:<path>${!exts.length ? '' : `.${exts.length === 1 ? exts[0] : `{${exts.join(',')}}`}`} in this task's asset folder`
  const name = taskAssetPath(src, cardId)
  if (name === null) {
    const actual = !isTaskAssetRef(src) && /^[a-z][\w+.-]*:/i.test(src) ? `an external address ${JSON.stringify(src)}` : JSON.stringify(src)
    return { expected, actual }
  }
  const ext = name.split('.').pop()!.toLowerCase()
  if (exts.length && (!name.includes('.') || !exts.includes(ext))) return { expected, actual: `file type ${JSON.stringify(name.includes('.') ? ext : '')}` }
  return { name }
}
