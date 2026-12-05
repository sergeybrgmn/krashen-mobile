/**
 * Transcript time ↔ listener time on dynamic-ad podcasts.
 *
 * Hosts such as Megaphone stitch ads into each download, so the copy the listener plays can
 * have ad breaks of other lengths than the copy we transcribed. The server measures the
 * difference for the listener's copy as steps (`POST /api/episode/{id}/audio-sync`):
 * `listener_time = transcript_time + shift(transcript_time)`, where `shift(t)` is the `shift`
 * of the last step with `from <= t`, and 0 before the first step.
 *
 * Seen as regions: region 0 is everything before the first step, with shift 0; region k
 * starts at `steps[k-1].from` with that step's shift. With no steps both directions are the
 * identity, which is how the app behaved before.
 *
 * The steps must be sorted by `from`, ascending (the contract guarantees it, and
 * services/audio-sync.ts re-sorts what it receives).
 */

export interface ShiftStep {
  /** Transcript time (seconds) where this shift starts. */
  from: number;
  /** Seconds to add to transcript time to get listener time, from `from` on. */
  shift: number;
}

// Region boundaries are compared with this much slack: t + shift − shift is not always t
// in floating point, and a boundary point landing a hair short of its region would map to
// the region before it, a whole ad break away.
const EPSILON_S = 1e-6;

function shiftAt(t: number, steps: ShiftStep[]): number {
  let shift = 0;
  for (const step of steps) {
    if (step.from > t + EPSILON_S) break;
    shift = step.shift;
  }
  return shift;
}

/** Where transcript time `t` is in the listener's copy. Never negative. */
export function toListenerTime(t: number, steps: ShiftStep[]): number {
  if (steps.length === 0) return t;
  return Math.max(0, t + shiftAt(t, steps));
}

/**
 * Which transcript time the listener's position `p` plays.
 *
 * Tries the regions from last to first; the first whose shift puts `p` at or after the
 * region's start wins, capped at the next region's start. That covers both awkward cases:
 * - the listener's ad break is longer (the shift goes up): positions inside the extra ad
 *   time map to the boundary, so the transcript waits there until the episode resumes;
 * - it is shorter (the shift goes down): a position two regions could claim goes to the
 *   later one, since the part of the transcript only the other copy has is never heard.
 */
export function toTranscriptTime(p: number, steps: ShiftStep[]): number {
  if (steps.length === 0) return p;
  for (let k = steps.length; k >= 1; k--) {
    const start = steps[k - 1].from;
    const t = p - steps[k - 1].shift;
    if (t >= start - EPSILON_S) {
      return k < steps.length ? Math.min(t, steps[k].from) : t;
    }
  }
  // Region 0: shift 0, from the beginning up to the first step.
  return Math.min(p, steps[0].from);
}
