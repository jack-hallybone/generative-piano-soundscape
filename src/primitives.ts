/** Clamping, the keyboard, and the draws the composer decides with — nothing here is theory, so `music/` and `audio/` can both reach for it without importing each other. */

/** Constrain `v` to `[lo, hi]`. */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Constrain `v` to `[0, 1]` — the range every normalised control uses. */
export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** A pitch class: the note name, forgetting the octave — the double wrap is the point, since `%` on a negative number is not a modulo in JavaScript. */
export function pitchClass(n: number): number {
  return ((Math.round(n) % 12) + 12) % 12;
}

/** The 88-key range, A0..C8. Nothing should ever leave it. */
export const MIN_MIDI = 21;
export const MAX_MIDI = 108;

export function clampMidi(midi: number): number {
  return Math.max(MIN_MIDI, Math.min(MAX_MIDI, Math.round(midi)));
}

/** Uniform in [0, 1). */
export function random(): number {
  return Math.random();
}

/** Uniform in [min, max). */
export function range(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

/** Uniform integer in [min, max], inclusive at both ends. */
export function randomInt(min: number, max: number): number {
  if (max < min) return min;
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** True with probability `p`. */
export function chance(p: number): boolean {
  return Math.random() < p;
}

/** Uniform choice. Throws only on an empty list, which is a caller bug. */
export function pick<T>(items: readonly T[]): T {
  if (items.length === 0) throw new Error("pick: empty list");
  return items[Math.floor(Math.random() * items.length)] as T;
}

/** Weighted choice over unnormalised weights (non-positive treated as zero), falling back to the last item if every weight is zero. */
export function weighted<T>(
  items: readonly T[],
  weights: readonly number[],
): T {
  if (items.length === 0) throw new Error("weighted: empty list");
  let total = 0;
  for (let i = 0; i < items.length; i++) total += Math.max(0, weights[i] ?? 0);
  if (total <= 0) return items.at(-1) as T;

  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    r -= Math.max(0, weights[i] ?? 0);
    if (r < 0) return items[i] as T;
  }
  return items.at(-1) as T;
}

/** Approximately normal and clamped to about +/- 3 sigma, for humanising timing and velocity around a target rather than spreading them uniformly. */
export function gauss(mean = 0, sigma = 1): number {
  // A cheap sum of three uniforms, whose lost tails we don't want anyway — a note landing 4 sigma late is a mistake, not expression.
  const u = Math.random() + Math.random() + Math.random() - 1.5;
  return mean + u * 2 * sigma;
}
