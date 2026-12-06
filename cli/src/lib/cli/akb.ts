// The public command tree. The loader still accepts the legacy board routes.

import { declareRuns } from './agent'
import { declareSetup } from './setup'
import { newCommand, withShared, type Command } from './shared'
import { commandIndex } from '../board-cli'

export interface AkbCliOptions {
  /** How this command was reached, spelled so what it prints can be pasted straight back. */
  program: string
  cwd: string
  installHint: string
  runnerReceipt?: boolean
}

export function buildAkbProgram(cli: AkbCliOptions): Command {
  const program = withShared(newCommand(cli.program))
  program
    .description('set up a board, and put an agent to work on it.')
    .helpCommand('help [command]', 'this list, or one command in full')

  declareSetup(program, cli)
  declareRuns(program, cli)

  return program
}

/** The previous `goal [options] <move>` usage allowed options before the verb. */
export function orderGoalArgs(program: Command, argv: string[]): string[] {
  const first = commandIndex(argv) + 1
  if (argv[first - 1] !== 'goal' || !argv[first]?.startsWith('--')) return argv

  const children = program.commands.find(cmd => cmd.name() === 'goal')!.commands
  const valueOptions = new Set(children.flatMap(cmd => cmd.options.filter(option => option.required).map(option => option.long)))
  let verb = first
  for (; verb < argv.length; verb++) {
    const [flag, value] = argv[verb].split('=', 2)
    if (!valueOptions.has(flag)) break
    if (value === undefined) verb++
  }
  if (argv[verb] === '--') verb++
  if (verb === first || !children.some(cmd => cmd.name() === argv[verb])) return argv
  return [...argv.slice(0, first), argv[verb], ...argv.slice(first, verb), ...argv.slice(verb + 1)]
}
