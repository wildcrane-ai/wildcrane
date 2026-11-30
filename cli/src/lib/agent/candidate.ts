import { git } from './worktree'

/** The commit a delivery starting now would be compared against, or null outside a git
 *  repository. */
export function candidateBase(): string | null {
  return git(['rev-parse', 'HEAD'])?.trim() || null
}
