import { ANTIGRAVITY } from './antigravity'
import { describeHarnessSupport, type HarnessCapability, type HarnessSupport } from '../capabilities'
import { checkHarnesses } from './check'
import { CLAUDE_CODE } from './claude-code'
import { CODEX } from './codex'
import { DSH } from './dsh'
import { GROK } from './grok'
import { KIMI } from './kimi'
import { OPENCODE } from './opencode'
import { RAW_ARGS, type Harness, type HarnessCapabilities } from './types'
import { ZCODE } from './zcode'
import { HARNESS_NAMES, type HarnessName } from './names'

export { RAW_ARGS_KEY, MODEL_KEY, namesFlag, type Harness, type ImageCapability } from './types'
export { HARNESS_NAMES, type HarnessName } from './names'
export type { HarnessCapability, HarnessSupport } from '../capabilities'

// The raw arguments are every harness's, added here rather than written into each file: it
// is the same setting on all of them, and one that only some carried would be a gap nobody
// could explain. It goes last, under the settings the connector has words for.
const withRawArgs = (harness: Harness): Harness => ({
  ...harness,
  settings: [...harness.settings, RAW_ARGS],
})

/** Every agent the board can run, in the order they are listed. */
const adapters = { 'claude-code': CLAUDE_CODE, codex: CODEX, opencode: OPENCODE,
  kimi: KIMI, dsh: DSH, zcode: ZCODE, grok: GROK, antigravity: ANTIGRAVITY } satisfies Record<HarnessName, Harness>
export const HARNESSES = HARNESS_NAMES.map(name => withRawArgs(adapters[name]))

export interface HarnessMatrixRow extends HarnessCapabilities {
  name: HarnessName
  label: string
  support: Readonly<Record<HarnessCapability, HarnessSupport>>
}

export function describeHarnessMatrix(harnesses: readonly Harness[] = HARNESSES): HarnessMatrixRow[] {
  return harnesses.map(harness => ({
    name: harness.name, label: harness.label, ...harness.capabilities, support: describeHarnessSupport(harness),
  }))
}

/** What runs when the config names no agent, or names one we don't know. */
export const DEFAULT_HARNESS = HARNESSES[0]!

const byName = new Map<string, Harness>(HARNESSES.map(harness => [harness.name, harness]))

export function harnessByName(name: string | undefined): Harness | undefined {
  return name === undefined ? undefined : byName.get(name)
}

checkHarnesses(HARNESSES)

export const requiresOriginalSession = (name: string | undefined): boolean =>
  !!harnessByName(name)?.requiresOriginalSession
