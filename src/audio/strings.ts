/** The physical behaviour of a piano string, shared by the synthesiser and the resonance impulse in `reverb.ts`. */

/** Ceiling on oscillators per note, and so on CPU. */
export const MAX_BANDS = 4;
/** How far the inharmonic stretch may vary inside one band, in cents, above which the shimmer starts sounding out of tune rather than alive. */
const MAX_STRETCH_SPREAD_CENTS = 45;
/** Widest ratio of partial numbers one band may span, since partials an octave apart decay at different rates and sharing one envelope flattens the note. */
const MAX_BAND_RATIO = 2.2;
/** Below this contribution a band is inaudible and not worth an oscillator. */
export const BAND_AUDIBILITY_FLOOR = 0.002;

/** How far a note is tuned from equal temperament in cents, our own fit to the shape of the Railsback curve (O. L. Railsback, *Scale temperament as applied to piano tuning*, JASA 9, 1938). */
export function stretchCents(midi: number): number {
  if (midi < 69) {
    const t = (69 - midi) / 48; // 1 at the bottom A
    return -28 * t * t;
  }
  const t = (midi - 69) / 39; // 1 at the top C
  return 32 * t * t;
}

/** Stiffness coefficient for a string, rising steeply toward both extremes. */
export function inharmonicity(midi: number): number {
  const rel = (midi - 60) / 39;
  return (
    0.00006 +
    0.0006 * Math.pow(Math.max(0, -rel), 2) +
    0.0009 * Math.pow(Math.max(0, rel), 2.4)
  );
}

/** Splits a note's partials into bands, each detuned as a unit to approximate Fletcher's stiff-string partial law (H. Fletcher, *Normal vibration frequencies of a stiff piano string*, JASA 36, 1964), since `PeriodicWave` only holds whole harmonics. */
export function bandsFor(
  B: number,
  maxPartial: number,
  maxBands = MAX_BANDS,
): [number, number][] {
  const cents = (n: number): number => 600 * Math.log2(1 + B * n * n);
  const bands: [number, number][] = [];
  let lo = 1;
  while (lo <= maxPartial && bands.length < maxBands) {
    // The last band takes everything left, since high partials are already dense and inharmonic enough to read as brightness rather than pitch.
    if (bands.length === maxBands - 1) {
      bands.push([lo, maxPartial]);
      break;
    }
    let hi = lo;
    while (
      hi + 1 <= maxPartial &&
      cents(hi + 1) - cents(lo) < MAX_STRETCH_SPREAD_CENTS &&
      (hi + 1) / lo <= MAX_BAND_RATIO
    ) {
      hi++;
    }
    bands.push([lo, hi]);
    lo = hi + 1;
  }
  return bands;
}
