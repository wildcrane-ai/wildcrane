import { isObject } from '../references';

export type VideoShot = { start: number; end: number; name?: string; notes?: string; id?: string };
export type ReadYaml = (text: string) => unknown;

export function readShotList(text: string, src: string, readYaml: ReadYaml): unknown {
  return /\.ya?ml(?:[?#]|$)/i.test(src) ? readYaml(text) : JSON.parse(text);
}

export function validateShotList(data: unknown): { shots: VideoShot[]; problem?: never } | { problem: string; shots?: never } {
  if (!Array.isArray(data) || !data.length) return { problem: 'Expected a non-empty list of shots.' };
  let end = 0;
  for (const [index, shot] of data.entries()) {
    if (!isObject(shot) || typeof shot.start !== 'number' || typeof shot.end !== 'number' ||
        !Number.isFinite(shot.start) || !Number.isFinite(shot.end) || shot.start < 0 || shot.start >= shot.end) {
      return { problem: `Shot ${index + 1}: expected finite seconds with 0 ≤ start < end.` };
    }
    if (shot.start < end) return { problem: `Shot ${index + 1}: shots must be sorted by start and must not overlap.` };
    for (const field of ['id', 'name', 'notes']) {
      if (Object.hasOwn(shot, field) && typeof shot[field] !== 'string') {
        return { problem: `Shot ${index + 1}: ${field} must be a string.` };
      }
    }
    end = shot.end;
  }
  return { shots: data as VideoShot[] };
}
