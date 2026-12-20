// Shared command conventions and Runner receipts.

import { Command, CommanderError, InvalidArgumentError } from 'commander'

import { BoardError, CommandExit, say, startCollecting, stopCollecting } from '../io'
import { answer, prose, report } from '../board-cli'
import { movedTo, unknownWord } from './moved'

export { InvalidArgumentError }
export type { Command }

// How wide a command's own options column is before the text wraps beside it. Commander
// picks this per command; pinning it keeps every screen of help lined up as one table.
const HELP_WIDTH = 100

/** A fresh command with this project's conventions on it: no process exit, prose through
 *  `say`, a typo answered with the nearest name. */
export function newCommand(name: string): Command {
  const cmd = new Command(name)
  cmd
    .exitOverride()
    .showSuggestionAfterError(true)
    .allowExcessArguments(false)
    .configureOutput({
      writeOut: (text) => say(text.replace(/\n$/, '')),
      writeErr: (text) => say(text.replace(/\n$/, '')),
      outputError: () => {},
    })
    .configureHelp({ helpWidth: HELP_WIDTH, sortSubcommands: false, sortOptions: false })
  return cmd
}

/** Declare the shared location options on each command. */
export function withShared(cmd: Command): Command {
  return cmd
    .allowExcessArguments(false)
    .allowUnknownOption(false)
    .option('--board <dir>', 'the board folder to work on (or AI4KANBAN_BOARD); beats --dir')
    .option('--dir <path>', 'the project to work on (default: the nearest board at or above this folder)')
}

export function ctxOf(cmd: Command) {
  const opts = cmd.optsWithGlobals() as { board?: string; dir?: string }
  return { board: opts.board ?? null, dir: opts.dir ?? null }
}

/** Run an action and emit its internal receipt, if requested by the Runner. */
export async function runAction(
  { runnerReceipt }: { runnerReceipt?: boolean },
  work: () => Promise<Answer> | Answer,
): Promise<Record<string, unknown>> {
  if (!runnerReceipt) return (await work()) ?? {}
  const box = startCollecting()
  try {
    const data = (await work()) ?? {}
    answer({ ok: true, ...data, ...prose(box) })
    return data
  } finally {
    stopCollecting()
  }
}

type Answer = Record<string, unknown> | void

/** Turn a command's result or refusal into an exit code without ending the process. */
// Skip shared location options so removed commands still get a migration diagnostic.
function commandWords(argv: string[]): string[] {
  const words: string[] = []
  for (let i = 0; i < argv.length && words.length < 2; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (arg === '--board' || arg === '--dir') i++
    else if (arg.startsWith('-')) break
    else words.push(arg)
  }
  return words
}

export async function runProgram(program: Command, argv: string[], name: string, runnerReceipt = false): Promise<number> {
  try {
    // Commander handles help and version before validating options.
    const separator = argv.indexOf('--')
    if (argv.slice(0, separator < 0 ? argv.length : separator).some(arg => arg === '--json' || arg.startsWith('--json='))) {
      throw new BoardError("unknown option '--json'", { kind: 'unknownOption' })
    }
    const [noun, verb] = commandWords(argv)
    if (noun === 'delivery' || (noun === 'task' && verb === 'inspect')) {
      throw new BoardError(movedTo(noun, name, verb), { kind: 'unknownCommand' })
    }
    await program.parseAsync(argv, { from: 'user' })
    return 0
  } catch (err) {
    if (err instanceof CommandExit) return err.exitCode
    if (err instanceof CommanderError) {
      if (err.exitCode === 0 || err.code === 'commander.help') return 0
      const message = err.message.replace(/^error: /, '')
      const word = unknownWord(message)
      const moved = word === program.args[0] ? movedTo(word, name) : ''
      return report(new BoardError(moved || message, { kind: err.code.replace(/^commander\./, '') }), { program: name, runnerReceipt })
    }
    return report(err, { program: name, runnerReceipt })
  }
}

// ---- option values ------------------------------------------------------------------

/** One of a fixed set of words, refused by name when it is something else. Commander's own
 *  `.choices()` where the value is stored as typed; this is for the places that also want
 *  the empty string as "clear it". */
export function oneOf(choices: readonly string[], { clearable = false }: { clearable?: boolean } = {}) {
  return (value: string): string => {
    if (clearable && value === '') return ''
    if (!choices.includes(value)) {
      throw new InvalidArgumentError(`must be ${choices.join(' | ')}${clearable ? ' (or "" to clear it)' : ''}.`)
    }
    return value
  }
}

/** A whole number in a range. */
export function intInRange(min: number, max: number) {
  return (value: string): number => {
    const n = Number(value)
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new InvalidArgumentError(`takes a whole number from ${min} to ${max}.`)
    }
    return n
  }
}

/** A card id, as every command that names one reads it. */
export function cardId(value: string): number {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('takes a card id, e.g. 12.')
  return n
}

/** A repeatable, comma-separated list — `--related 1,2 --related 3` is three IDs. */
export function collectList(value: string, previous: string[] = []): string[] {
  return previous.concat(
    value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
}

/** A repeatable option taken whole — an address may hold a comma. */
export const collect = (value: string, previous: string[] = []): string[] => previous.concat(value)

// ---- options that belong to the option before them -----------------------------------
//
// `--question`, and the `--option`/`--mode`/`--recommended-option` that qualify it, cannot
// each stand alone: which question a choice belongs to is the ORDER it was typed in.
// Commander runs an option's own reader as it meets it, so an accumulator shared by the
// group reads the line in the order it was written — which is the whole of what these need.

/** One flag as it was typed, in argv order. A flag that takes no value reads as `''`, and a
 *  variadic one lands as one entry per value — `--update 3 "…"` is two. */
export type Typed = [key: string, value: string]

/** Collect a group of options into one ordered list. */
export function ordered(into: Typed[]) {
  return (key: string) =>
    (value: string | null): string => {
      into.push([key, value ?? ''])
      return value ?? ''
    }
}
