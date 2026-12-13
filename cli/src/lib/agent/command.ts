import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoversBoard } from '../board-cli'
import { realPathOf } from '../machine/project'
import { BOARD_ARGS, KANBAN, REPO_ROOT, shellWord } from '../paths'
import { binaryOnPath } from './installed'

export function cliCommand(): string {
  const configured = process.env.AI4KANBAN_COMMAND?.trim()
  if (configured) return configured

  const entry = process.argv[1]
  const name = path.basename(entry ?? '')
  if (entry && (name === 'kanban.mjs' || name === 'ai4kanban.mjs')) return `node ${shellWord(path.resolve(entry))}`
  if (binaryOnPath('akb')) return 'akb'

  const SELF = fileURLToPath(import.meta.url)
  const bin = path.resolve(path.dirname(SELF), '..', 'bin', 'ai4kanban.mjs')
  return `node ${shellWord(fs.existsSync(bin) ? bin : SELF)}`
}

export function boardCommand(): string {
  const [flag, folder] = BOARD_ARGS ?? (KANBAN === path.join(REPO_ROOT, 'docs', 'kanban') && !process.env.AI4KANBAN_BOARD?.trim()
    ? ['--dir', REPO_ROOT] : ['--board', KANBAN])
  return `${cliCommand()} ${flag} ${shellWord(folder)}`
}

export function promptCommand(board: string | null = KANBAN, cwd = process.cwd()): string {
  const program = cliCommand()
  if (!board) return program
  const bound = process.env.AI4KANBAN_BOARD?.trim()
  if (process.env.AI4KANBAN_COMMAND?.trim() === 'akb' && bound && realPathOf(path.resolve(cwd, bound)) === realPathOf(board)) {
    return program
  }
  const args = board === KANBAN ? BOARD_ARGS : undefined
  if (!args && discoversBoard(board, cwd)) return program
  const [flag, folder] = args ?? ['--board', board]
  return `${program} ${flag} ${shellWord(folder)}`
}

/** Map the guides' command to this run's executable and board. */
export function commandNote(command: string): string {
  const help = `Find commands with \`${command} help\`, then read the matching subcommand’s \`--help\`.`
  const alias = command === 'akb' ? '' : ` In guides, use \`${command}\` for \`akb\`.`
  return help + alias
}
