import { materializeDocs } from '../docs'
import { materializeGuides } from '../guide'
import { cacheKeys, type CachePaths } from './cache-env'
import { materializeStudio, type HeldVersion } from './cloud-studios'
import { boardRulesDirectory, rulesDirectory } from './studio-rules-cache'

export { cacheEnv, cacheKeys, type CachePaths } from './cache-env'

export function cachePaths({ board = null, project = null, studio, workspace }: {
  board?: string | null
  project?: string | null
  studio?: HeldVersion
  workspace?: string
} = {}): CachePaths {
  const rules = workspace ? rulesDirectory(workspace) : boardRulesDirectory(board, project)
  return {
    WILDCRANE_GUIDES_DIR: materializeGuides(),
    WILDCRANE_DOCS_DIR: materializeDocs(),
    ...(studio ? { WILDCRANE_STUDIO_DIR: materializeStudio(studio) } : {}),
    ...(rules ? { WILDCRANE_STUDIO_RULES_DIR: rules } : {}),
  }
}

export function cachePathsText(paths: CachePaths, board?: string | null, state?: string) {
  return [
    '<cache-paths>',
    ...cacheKeys.flatMap(key => paths[key] ? [`${key}=${paths[key]}`] : []),
    'Use only the cache paths listed here for the current context. Run `akb update` to restore missing cached files.',
    'If a `$WILDCRANE_*_DIR` variable is unset in your shell, use its listed absolute path.',
    paths.WILDCRANE_STUDIO_DIR && 'Resolve Studio links from $WILDCRANE_STUDIO_DIR. Copy bundled files into the working folder when you need to edit them.',
    board && `In cached guides, use this board folder for \`docs/kanban\`: ${board}.`,
    state && `Use this board state folder for \`<board-state>\`: ${state}.`,
    '</cache-paths>',
  ].filter(Boolean).join('\n')
}
