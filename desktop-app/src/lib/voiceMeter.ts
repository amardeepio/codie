/**
 * Pure helpers for the composer's live voice meter.
 *
 * The backend pushes an already-smoothed input level ~40 times a second. The
 * ribbon samples that history with a distance-dependent delay, so syllables
 * travel outward from the centre instead of flashing in place.
 */

/** A level reading captured from the `voice://level` event. */
export interface LevelSample {
  at: number;
  level: number;
}

/** Readings kept around; at ~40 Hz this covers several seconds. */
export const HISTORY_LIMIT = 240;

/** Envelope follower time constants. */
export const ATTACK_SECONDS = 0.01;
export const RELEASE_SECONDS = 0.09;

/** How far behind the newest reading the centre and edges of the ribbon sit. */
export const MIN_DELAY_MS = 30;
export const MAX_DELAY_MS = 200;

/** Half-thickness of the ribbon in pixels; idle keeps a faint line visible. */
export const IDLE_AMPLITUDE = 0.9;
export const SPEAK_AMPLITUDE = 6.6;

/** Clamps a level (or any ratio) into 0..1, treating junk as silence. */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/** Appends a reading, keeping the history bounded and ordered by time. */
export function pushLevel(
  history: LevelSample[],
  at: number,
  level: number,
): void {
  const sample = { at, level: clamp01(level) };
  if (history.length > 0 && at <= history[history.length - 1].at) {
    history[history.length - 1] = sample;
  } else {
    history.push(sample);
  }
  if (history.length > HISTORY_LIMIT) {
    history.splice(0, history.length - HISTORY_LIMIT);
  }
}

/** Linearly interpolated level at `at`; clamps outside the sampled range. */
export function sampleLevel(history: LevelSample[], at: number): number {
  if (history.length === 0) {
    return 0;
  }
  const first = history[0];
  if (at <= first.at) {
    return first.level;
  }
  const last = history[history.length - 1];
  if (at >= last.at) {
    return last.level;
  }

  let low = 0;
  let high = history.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (history[middle].at <= at) {
      low = middle;
    } else {
      high = middle;
    }
  }

  const before = history[low];
  const after = history[high];
  const span = after.at - before.at;
  if (span <= 0) {
    return after.level;
  }
  const position = (at - before.at) / span;
  return before.level + (after.level - before.level) * position;
}

/** Advances a follow-the-target envelope by `seconds` of frame time. */
export function followEnvelope(
  current: number,
  target: number,
  seconds: number,
): number {
  const clamped = clamp01(current);
  const time = target > clamped ? ATTACK_SECONDS : RELEASE_SECONDS;
  const coefficient = 1 - Math.exp(-Math.max(0, seconds) / time);
  return clamped + (clamp01(target) - clamped) * coefficient;
}

/** Reaction delay for ribbon position `u` in −1..1; the edges flow later. */
export function flowDelay(u: number): number {
  return MIN_DELAY_MS + Math.abs(u) * (MAX_DELAY_MS - MIN_DELAY_MS);
}

/** Half-thickness of the ribbon at `u`, in pixels, for a given level. */
export function ribbonAmplitude(level: number, u: number): number {
  const taper = 0.55 + 0.45 * Math.cos((Math.abs(u) * Math.PI) / 2);
  return (IDLE_AMPLITUDE + clamp01(level) * SPEAK_AMPLITUDE) * taper;
}

/** How far the ribbon's shape scrolls each animation frame. */
export function phaseSpeed(level: number): number {
  return 0.018 + clamp01(level) * 0.14;
}
