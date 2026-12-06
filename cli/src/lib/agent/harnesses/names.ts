export const HARNESS_NAMES = [
  'claude-code', 'codex', 'opencode', 'kimi', 'dsh', 'zcode', 'grok', 'antigravity',
] as const

export type HarnessName = (typeof HARNESS_NAMES)[number]

export const hasModelReasoning = (name: string): boolean =>
  name === 'zcode' || name === 'opencode' || name === 'kimi' || name === 'grok'
