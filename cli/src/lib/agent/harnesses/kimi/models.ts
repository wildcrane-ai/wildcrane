import { obj, output, reasoningChoices, str, versionAtLeast } from '../models'

const KIMI_HOSTS = new Set(['api.kimi.com', 'code.kimi.com', 'api.moonshot.cn', 'api.moonshot.ai'])

function kimiProvider(raw: unknown, model: Record<string, unknown>): boolean {
  const { type, baseUrl } = obj(raw)
  if (type !== 'kimi' || model.protocol && model.protocol !== 'kimi') return false
  try {
    const url = new URL(str(model.baseUrl ?? baseUrl))
    return url.protocol === 'https:' && KIMI_HOSTS.has(url.host)
  } catch { return false }
}

export async function kimiModels(binary: string, signal: AbortSignal, options?: { env: NodeJS.ProcessEnv; cwd?: string }) {
  const [version, list] = await Promise.all([
    output(binary, ['--version'], signal, options),
    output(binary, ['provider', 'list', '--json'], signal, options),
  ])
  const { models, providers } = obj(JSON.parse(list || '{}'))
  const supportsEffort = versionAtLeast(version, [2, 5, 2])
  const found = Object.entries(Array.isArray(models) ? {} : obj(models)).map(([id, raw]) => {
    const model = obj(raw)
    const levels = supportsEffort && kimiProvider(obj(providers)[str(model.provider)], model) && Array.isArray(model.supportEfforts)
      ? reasoningChoices(model.supportEfforts) : []
    return { id, name: id, ...(levels.length ? { reasoning: levels } : {}) }
  })
  return found.sort((a, b) => Number(!!b.reasoning) - Number(!!a.reasoning))
}
