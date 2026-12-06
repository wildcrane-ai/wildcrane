export interface SourceProblem {
  file: string
  line: number
  column: number
  path: string
  code: string
  message: string
  hint: string
}
export interface PreviewBlock {
  id: string
  instructions: string
  start: number
  end: number
}
export const PREVIEW_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export function sourcePosition(source: string, offset: number) {
  const before = source.slice(0, offset)
  return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') }
}
/** Mask Markdown code without changing source offsets. */
export function withoutCode(source: string): string {
  const blank = (s: string) => s.replace(/[^\n\r]/g, ' ')
  let fence: { char: string; length: number } | undefined
  let indented = false, afterBlank = true, inList = false
  return source.split(/(?<=\n)/).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line)
    if (fence) {
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined
      return blank(line)
    }
    if (marker) { fence = { char: marker[1]![0]!, length: marker[1]!.length }; return blank(line) }
    if (!line.trim()) { afterBlank = true; return line }
    const hasIndent = /^(?: {4}|\t)/.test(line)
    if (!hasIndent) indented = false
    if (/^ {0,3}(?:[-+*]|\d+[.)])\s/.test(line)) inList = true
    else if (/^\S/.test(line)) inList = false
    if (hasIndent && (indented || afterBlank && !inList)) { indented = true; return blank(line) }
    afterBlank = false
    return line
  }).join('').replace(/(`+)([^]*?)\1(?!`)/g, blank)
}
export function agentSectionOffset(source: string): number {
  return /^<!--[ \t]*agent[ \t]*-->/m.exec(withoutCode(source))?.index ?? source.length
}

/** Validate Preview tags in task results. */
export function parsePreviewBlocks(source: string, file = 'card') {
  const problems: SourceProblem[] = []
  const blocks = extractPreviewBlocks(source, (offset, id, code, message, hint) => {
    problems.push({ file, ...sourcePosition(source, offset), path: id ? `previews.${id}` : 'previews', code, message, hint })
  })
  return { blocks, problems }
}

type PreviewProblem = (offset: number, id: string, code: string, message: string, hint: string) => void

export function extractPreviewBlocks(source: string, report?: PreviewProblem): PreviewBlock[] {
  const blocks: PreviewBlock[] = []
  let open: { id: string; start: number; content: number } | undefined
  const seen = new Set<string>()
  for (const tag of withoutCode(source).matchAll(/(?<!\\)(\\*)(<\/?Preview\b[^<>]*>?)/g)) {
    const escapes = tag[1]!, text = tag[2]!
    if (escapes.length % 2) continue
    const offset = tag.index + escapes.length
    const closing = /^<\/Preview\s*>$/.test(text)
    if (closing) {
      if (!open) {
        report?.(offset, '', 'preview-unexpected-close', 'Preview has no opening tag', 'Remove it or restore its opening tag.')
        continue
      }
      const instructions = source.slice(open.content, offset).trim()
      if (!instructions) report?.(open.start, open.id, 'preview-empty', `Preview ${open.id} is empty`, 'Describe the requested output inside the block.')
      else if (PREVIEW_ID.test(open.id) && !seen.has(open.id)) {
        blocks.push({ id: open.id, instructions, start: open.start, end: offset + text.length })
        seen.add(open.id)
      }
      open = undefined
      continue
    }
    const opening = /^<Preview\s+id=(?:"([^"]*)"|'([^']*)')\s*>$/.exec(text)
    if (!opening || open) {
      report?.(offset, open?.id ?? '', 'preview-tag', 'Malformed or nested Preview tag', 'Use one non-nested <Preview id="stable-id"> block with only id. Use backticks for literal tags.')
    }
    // An unclosed opening must not consume a later complete block.
    if (!opening) continue
    const id = opening[1] ?? opening[2]!
    if (!PREVIEW_ID.test(id) || seen.has(id)) {
      report?.(offset, id, 'preview-id', `Invalid or repeated Preview ID ${id}`, 'Use a unique lowercase ID with digits and dashes.')
    }
    open = { id, start: offset, content: offset + text.length }
  }
  if (open) report?.(open.start, open.id, 'preview-unclosed', `Preview ${open.id} is not closed`, 'Add </Preview> after this block or use backticks for literal text.')
  return blocks
}
