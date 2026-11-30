// What a card on the board asks of the user, read off its frontmatter: Cloud puts a card on
// review with it when the card reaches the board, and the import does the same.

import type { Meta } from './types.ts'

export interface CardQuestion {
  question: string
  options: string[]
  position: number
}

/** The first open question with a review control. */
export function reviewQuestion(questions: Meta['questions']): CardQuestion | null {
  for (const [i, q] of questions.entries()) {
    if (q.mode === 'confirm') return { question: q.text, options: [], position: i + 1 }
    if (q.options?.length) return { question: q.text, options: q.options.slice(0, 8), position: i + 1 }
  }
  return null
}

export function reviewOf(meta: Meta): true | CardQuestion | null {
  const questions = meta.questions ?? []
  return reviewQuestion(questions)
    ?? (questions.length || meta.status === 'planned' || meta.status === 'implementing' ? true : null)
}
