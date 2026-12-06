export const cacheKeys = ['WILDCRANE_GUIDES_DIR', 'WILDCRANE_DOCS_DIR', 'WILDCRANE_STUDIO_DIR', 'WILDCRANE_STUDIO_RULES_DIR'] as const
export type CachePaths = Partial<Record<typeof cacheKeys[number], string>>

export function cacheEnv(paths: CachePaths): NodeJS.ProcessEnv {
  return Object.fromEntries(cacheKeys.map(key => [key, paths[key]]))
}
