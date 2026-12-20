// Where a word that used to be a command went. Nothing runs: it only answers the refusal.

/** The old word, and the line to type now. */
export const MOVED: Record<string, string> = {
  card: 'task --help',
  create: 'task create',
  refine: 'task refine',
  revise: 'task revise',
  resolve: 'task resolve',
  implement: 'task implement',
  previews: 'studio previews',
  'review-memory': 'memory review',
  'describe-project': 'memory describe-project',
  runs: 'run list',
  log: 'run log',
  stop: 'run stop',
  resume: 'run resume',
  cancel: 'task cancel-build <task>',
  discard: 'task cancel-build <task>',
  inspect: 'task show <task>',
  version: '--version',
}

/** The whole refusal for a word that used to be a command, or '' when it never was. */
export function movedTo(word: string, program: string, verb?: string): string {
  if (word === 'task' && verb === 'inspect') {
    const akb = program.replace(/ raw$/, '')
    return `\`${program} task inspect\` was removed. Use \`${akb} task show <task>\`.`
  }
  if (word === 'delivery') {
    const akb = program.replace(/ raw$/, '')
    const removed = `\`${program} delivery${verb ? ` ${verb}` : ''}\` was removed.`
    const next: Record<string, string> = {
      answered: 'Remove this step. The Implement session handles changes from answers.',
      cancel: `Use \`${akb} task cancel-build <task>\`.`,
      discard: `End the build with \`${akb} task cancel-build <task>\`.`,
      resume: `Use \`${akb} task resume <task>\` or \`${akb} run resume <run-id>\`.`,
      complete: `Use \`${akb} task archive <task>\` during Land.`,
      reconcile: `Use \`${akb} task resume <task>\` to recover execution.`,
      release: `Use \`${akb} task cancel-build <task>\` to end a local build.`,
    }
    return `${removed} ${next[verb ?? ''] ?? `Use \`${akb} task --help\` for task commands.`}`
  }
  // Inside `akb raw` the words are already where they belong.
  if (/ raw$/.test(program)) {
    return word === 'archive' ? `Use \`${program.slice(0, -4)} task archive <task>\` to archive a task.` : ''
  }
  if (word === 'cloud') {
    return `\`${program} cloud\` is gone: use \`${program} account\`, \`${program} tool\` or \`${program} template\`.`
  }
  const now = MOVED[word]
  return now ? `\`${program} ${word}\` is now \`${program} ${now}\`.` : ''
}

/** The word a Commander refusal was about — `unknown command 'refine'`. */
export function unknownWord(message: string): string {
  return /unknown command '([^']+)'/.exec(message)?.[1] ?? ''
}
