import { cmdRemove } from '../src/commands/remove.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { setBoardRoot } from '../src/lib/paths.ts'
import { move } from './helpers/board.ts'

describe('explicit archival after agent checks (#735)', () => {
  it('does not gate archival on Todos, output records or missing files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'akb-agent-archive-'))
    try {
      fs.mkdirSync(path.join(root, 'docs/kanban/todo'), { recursive: true })
      setBoardRoot(root)
      for (const [index, studio] of ['slide-deck', 'blog-post', 'video-clone'].entries()) {
        const id = index + 1
        await move(root, ['create', '--id', String(id), '--title', 'Explicit completion', '--studio', studio])
        cmdRemove(id, 'completed')
        assert.equal(fs.existsSync(path.join(root, `docs/kanban/.archive/${id}-explicit-completion.md`)), true)
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
})
