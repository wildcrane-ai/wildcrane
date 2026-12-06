import type { Harness } from './harnesses/types'
import type { HarnessGap } from './types'

export type HarnessCapability =
  | 'modelDiscovery' | 'loginProbe' | 'resume' | 'fork' | 'earlyResume'
  | 'imageInput' | 'imageReply' | 'rateLimitExit'
  | 'tokens' | 'model' | 'context' | 'cost'

export type HarnessSupport = 'native' | 'fallback' | 'conditional' | 'unsupported'

const nativeSupport = (available: boolean): HarnessSupport => available ? 'native' : 'unsupported'

export function describeHarnessSupport(harness: Harness): Readonly<Record<HarnessCapability, HarnessSupport>> {
  const { models, loginProbe, resumes, forks, earlyResume, images, replyImages, stopsOnRateLimit,
    reports, contextRequires } = harness.capabilities
  const modelDiscovery: Record<typeof models, HarnessSupport> = {
    cache: 'native', local_config: 'native', history_only: 'fallback',
    command: 'conditional', acp_probe: 'conditional', app_server_probe: 'conditional',
  }
  const imageInput: Record<typeof images.mode, HarnessSupport> = {
    none: 'unsupported', args: 'native', path: 'fallback', protocol: 'conditional',
  }
  return {
    modelDiscovery: modelDiscovery[models],
    loginProbe: nativeSupport(loginProbe),
    resume: nativeSupport(resumes),
    fork: !forks ? 'fallback' : forks === 'acp_advertised' || harness.protocolFork ? 'conditional' : 'native',
    earlyResume: nativeSupport(earlyResume !== 'none'),
    imageInput: imageInput[images.mode],
    imageReply: nativeSupport(replyImages),
    rateLimitExit: nativeSupport(stopsOnRateLimit),
    tokens: nativeSupport(reports.includes('tokens')),
    model: nativeSupport(reports.includes('model')),
    context: reports.includes('context') && contextRequires ? 'conditional' : nativeSupport(reports.includes('context')),
    cost: reports.includes('cost') ? 'conditional' : 'unsupported',
  }
}

// Keep the picker labels short and the consequences to one line.
const GAPS: (HarnessGap & { capability: HarnessCapability })[] = [
  {
    id: 'resume',
    label: 'Chat and resume',
    blurb: 'No conversations, and a run that stops short starts over.',
    capability: 'resume',
  },
  {
    id: 'early-resume',
    label: 'Early-crash resume',
    blurb: 'A run that fails in its first seconds starts over.',
    capability: 'earlyResume',
  },
  {
    id: 'cost',
    label: 'Run cost',
    blurb: 'No price in the runs panel.',
    capability: 'cost',
  },
  {
    id: 'tokens',
    label: 'Token counts',
    blurb: 'No token numbers in the runs panel.',
    capability: 'tokens',
  },
  {
    id: 'model',
    label: 'Model name',
    blurb: 'The runs panel shows no model.',
    capability: 'model',
  },
  {
    id: 'context',
    label: 'Context window',
    blurb: 'No context ring on chats or runs.',
    capability: 'context',
  },
  {
    id: 'rate-limit',
    label: 'Rate-limit exit',
    blurb: 'A rate-limited run waits it out, holding its card.',
    capability: 'rateLimitExit',
  },
  {
    id: 'images',
    label: 'Pasted pictures',
    blurb: 'A picture pasted into a chat is turned away.',
    capability: 'imageInput',
  },
]

/** What this connector can't do that another on the list can, in the order above. Empty for
 *  one that lacks nothing. */
export function harnessGaps(harness: Harness): HarnessGap[] {
  const support = describeHarnessSupport(harness)
  return GAPS.filter(({ capability }) => support[capability] === 'unsupported').map(({ id, label, blurb }) => ({ id, label, blurb }))
}
