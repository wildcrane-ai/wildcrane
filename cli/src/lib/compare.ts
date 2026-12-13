export { compareAttrs, compareKind, shotsProblem, type Shot } from '../../../preview-components/src/internal/format/compare'

/** What is wrong with a video storyboard's outline, or null: `{ "version": 1, "shots": [...] }`, each
 *  shot with an `S<n>` id, an action and its captions, starting where the one before ends. The
 *  rest of its contract is its writer's validator's (#992). */
export function storyboardProblem(data: unknown): string | null {
  const shape = 'Write a storyboard: { "version": 1, "shots": [...] }, passing scriptwriter\'s scripts/validate-storyboard.mjs.'
  const shots = data && typeof data === 'object' && !Array.isArray(data) ? (data as { shots?: unknown }).shots : undefined
  if ((data as { version?: unknown })?.version !== 1 || !Array.isArray(shots) || shots.length === 0) return `It is not a storyboard with shots. ${shape}`
  const ids = new Set<string>()
  let at = 0
  for (const [i, s] of shots.entries()) {
    const ok = s && typeof s === 'object' && typeof s.id === 'string' && /^S[1-9][0-9]*$/.test(s.id) && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && typeof s.action === 'string' && Array.isArray(s.captions) && s.voiceover && typeof s.voiceover === 'object'
    if (!ok) return `Shot ${i + 1} is malformed. ${shape}`
    if (ids.has(s.id)) return `Shot id ${s.id} is repeated. Give every shot its own id.`
    ids.add(s.id)
    if (Math.abs(s.start - at) > 0.01) return `Shot ${s.id} starts at ${s.start}s, but the one before ends at ${at}s. ${shape}`
    at = s.end
  }
  return null
}
