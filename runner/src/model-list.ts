import { MODEL_TIMEOUT_MS, modelNamesOnly, normalizeModels, type ModelCatalog } from '../../cli/src/lib/agent/harnesses/models'

export type ModelSource = (signal: AbortSignal, previous: ModelCatalog, binary?: string) => Promise<ModelCatalog> | ModelCatalog
export const MODEL_REFRESH_MS = 30_000

/** Every source shares one retry, timeout and last-success policy. */
export class ModelLists<Key extends string> {
  private listeners = new Set<() => void>()

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private entries = new Map<Key, { catalog: ModelCatalog; next: number; stamp?: string; pending?: Promise<ModelCatalog> }>()

  constructor(private sources: Partial<Record<Key, ModelSource>>, private interval = MODEL_REFRESH_MS, private timeout = MODEL_TIMEOUT_MS) {}

  async read(key: Key, previous: ModelCatalog, wait = false, scope?: { stamp: string; binary: string }): Promise<ModelCatalog> {
    const source = this.sources[key]
    if (!source) return previous
    let entry = this.entries.get(key)
    if (!entry || entry.stamp !== scope?.stamp) {
      const catalog = scope ? { models: modelNamesOnly(previous.models) } : previous
      entry = { catalog: { ...catalog, models: normalizeModels(catalog.models) }, next: 0, stamp: scope?.stamp }
      this.entries.set(key, entry)
    }
    if (!entry.catalog.models.length && previous.models.length) {
      entry.catalog = { ...entry.catalog, models: normalizeModels(scope ? modelNamesOnly(previous.models) : previous.models) }
    }
    if (!entry.pending && Date.now() >= entry.next) {
      const held = entry
      const controller = new AbortController()
      held.next = Date.now() + this.interval
      let changed = false
      held.pending = new Promise<ModelCatalog>((resolve) => {
        let done = false
        const finish = (found: ModelCatalog) => {
          if (done) return
          done = true
          clearTimeout(timer)
          controller.abort()
          const models = normalizeModels(found.models)
          if (scope || models.length || found.defaultReasoning?.length) {
            const fallback = scope ? modelNamesOnly(held.catalog.models) : held.catalog.models
            const next = { ...found, models: models.length ? models : fallback }
            changed = JSON.stringify(next) !== JSON.stringify(held.catalog)
            held.catalog = next
          }
          resolve(held.catalog)
        }
        const timer = setTimeout(() => finish({ models: [] }), this.timeout)
        Promise.resolve().then(() => source(controller.signal, held.catalog, scope?.binary)).then(finish, () => finish({ models: [] }))
      }).finally(() => {
        held.pending = undefined
        if (changed && this.entries.get(key) === held) for (const listener of this.listeners) listener()
      })
    }
    return wait && entry.pending ? entry.pending : entry.catalog
  }
}
