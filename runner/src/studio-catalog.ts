import type * as api from './api'
import { readSession } from '../../cli/src/lib/cloud/session'
import { accountGeneration } from './settings-control'

let owner = ''
const snapshots = new Map<string, Promise<api.Studio[]>>()

export function clearStudioSnapshots() { owner = ''; snapshots.clear() }

export async function studioSnapshot(workspace: string, catalog: api.StudioCatalog, list: typeof api.listStudios) {
  const account = `${readSession()?.subject ?? ''}:${accountGeneration()}`
  if (owner !== account) { clearStudioSnapshots(); owner = account }
  const reusable = catalog?.account === readSession()?.subject && !!catalog?.version
  const key = reusable ? JSON.stringify([account, workspace, catalog.version]) : null
  if (key && snapshots.has(key)) return snapshots.get(key)!
  const load = async () => {
    const studios: api.Studio[] = []
    let after: string | null = null
    const seen = new Set<string>()
    do {
      const page = await list(workspace, after)
      if (!page.ok) throw new Error(page.error)
      if (account !== `${readSession()?.subject ?? ''}:${accountGeneration()}`) throw new Error('Account changed while reading studios.')
      if (catalog?.version && page.value.catalogVersion && page.value.catalogVersion !== catalog.version) throw new Error('Studios changed while reading the catalog. Try again.')
      if (key && !page.value.catalogVersion) snapshots.delete(key)
      for (const w of page.value.data) {
        const name = [w.names?.en, w.names?.zh].filter(Boolean).join(' / ') || w.name
        studios.push({ ...w, name })
      }
      after = page.value.next
      if (after && seen.has(after)) throw new Error('The studio catalog did not finish.')
      if (after) seen.add(after)
    } while (after)
    return studios
  }
  const loading = load()
  if (key) {
    // Keep only current snapshots; concurrent readers of a version share its promise.
    if (snapshots.size >= 16) snapshots.delete(snapshots.keys().next().value!)
    snapshots.set(key, loading)
    void loading.catch(() => { if (snapshots.get(key) === loading) snapshots.delete(key) })
  }
  return loading
}
