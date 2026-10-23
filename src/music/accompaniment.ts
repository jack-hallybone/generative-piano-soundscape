/** The left hand and inner voices: seven textures chosen by the form layer, assuming the sustain pedal is down. */
import type { PlannedNote } from "../types";
import type { TextureId } from "./form";
import {
  MIN_MIDI,
  chance,
  clamp,
  clamp01,
  gauss,
  pitchClass,
  range,
  weighted,
} from "../primitives";

/** A repeating left-hand pattern, indices into the chord's ascending note pool, held fixed for a whole section. */
export interface Figure {
  steps: number[];
  /** Beats per step. */
  rate: number;
  /** Where the block textures put their secondary note, fixed per section. */
  offBeat: number;
}

interface AccompanimentRequest {
  /** Ascending chord notes, from `voiceChord`. */
  voicing: readonly number[];
  bass: number;
  /** Chord pitch classes, in stacking order — used to build wide figures. */
  chordPcs: readonly number[];
  barLength: number;
  texture: TextureId;
  energy: number;
  /** 0..1 user density control. */
  density: number;
  /** False when the same chord is being held through another bar. */
  isNewChord: boolean;
  /** The section's repeating left-hand pattern. */
  figure: Figure;
}

export function renderAccompaniment(req: AccompanimentRequest): PlannedNote[] {
  const notes: PlannedNote[] = [];
  const { voicing, bass, barLength, texture, energy, density, isNewChord } =
    req;
  if (voicing.length === 0) return notes;

  // How busy the figuration is: density leads, energy nudges.
  const activity = clamp01(density * 0.72 + energy * 0.28);

  const ring = (beat: number, midi: number, extra = 0.5): number => {
    // Rings to the end of the bar, less so at the bottom where consecutive bass notes would smear.
    const full = barLength - beat + extra;
    const lowCut = midi < 44 ? 0.62 : midi < 55 ? 0.82 : 1;
    return Math.max(0.5, full * lowCut);
  };

  const push = (
    beat: number,
    midi: number,
    velocity: number,
    role: PlannedNote["role"],
    offsetMs = 0,
    extraRing = 0.5,
  ): void => {
    if (beat >= barLength - 0.01) return;
    notes.push({
      beat,
      midi,
      durationBeats: ring(beat, midi, extraRing),
      velocity: clamp(velocity + gauss(0, 0.03), 0.05, 1),
      role,
      timingOffsetMs: offsetMs + gauss(0, 5),
    });
  };

  // Tuned as a pair with the melody's velocities in `melody.ts`.
  const bassVel = 0.36 + energy * 0.2;
  const innerVel = 0.3 + energy * 0.18;

  // A held chord gets a softer re-articulation, or none at all.
  const restrike = isNewChord || chance(0.45);
  // The sweeping figures start on the bass note themselves.
  const wantsOwnBass = texture === "wide" || texture === "arpeggio";

  if (restrike && !wantsOwnBass) {
    // The bass note leans very slightly early — it anchors the beat.
    push(0, bass, isNewChord ? bassVel : bassVel * 0.72, "bass", gauss(-8, 5));
    // Octave doubling adds weight, but this writing wants a single clear bass note far more often than a big one.
    if (chance(0.14 + activity * 0.2) && bass - 12 >= MIN_MIDI + 7) {
      push(0, bass - 12, bassVel * 0.55, "bass", gauss(-6, 5));
    }
  }

  const upper = voicing.slice();
  const count = upper.length;

  switch (texture) {
    case "sustained": {
      if (restrike) {
        // Rolled slightly: nobody plays four notes exactly together.
        const spread = range(10, 32);
        upper.forEach((m, i) =>
          push(0, m, innerVel * 1.05, "harmony", i * spread),
        );
      }
      // A single late note, in the same place every bar, keeps a held chord from turning into dead air.
      if (barLength > 2 && chance(0.35 + activity * 0.4)) {
        const m = upper.at(-1) as number;
        push(
          Math.min(barLength - 0.5, req.figure.offBeat),
          m,
          innerVel * 0.7,
          "harmony",
        );
      }
      break;
    }

    case "sparse": {
      if (restrike) {
        const take = chance(0.5 - activity * 0.3) ? 1 : 2;
        const chosen = pickSpread(upper, take);
        chosen.forEach((m, i) =>
          push(0, m, innerVel * 0.95, "harmony", i * range(14, 34)),
        );
      }
      if (chance(0.4 + activity * 0.45)) {
        // Same voice, same point in the bar, so successive bars read as one pattern rather than scattered notes.
        const m = upper.at(-1) as number;
        push(
          Math.min(barLength - 0.5, req.figure.offBeat),
          m,
          innerVel * 0.72,
          "harmony",
        );
      }
      break;
    }

    case "broken": {
      // The chord unfolds across the bar rather than arriving at once.
      const step = barLength / Math.max(2, Math.min(count, 4));
      upper.forEach((m, i) => {
        const beat = Math.min(barLength - 0.25, (i + 1) * step * 0.72);
        push(beat, m, innerVel * (i === 0 ? 1 : 0.9), "harmony", 0);
      });
      // A busier setting fills the gaps with the note above.
      if (activity > 0.55 && count >= 2) {
        const fill = upper[count - 1] as number;
        push(barLength - 0.5, fill, innerVel * 0.62, "harmony", 0, 0.25);
      }
      break;
    }

    case "rocking": {
      // Low-high alternation, the wide slow cousin of an Alberti bass.
      const low = upper[0] as number;
      const high = upper.at(-1) as number;
      const mid = upper[Math.floor(count / 2)] ?? high;
      const pulse = activity > 0.6 ? 0.5 : 1;
      for (let beat = pulse; beat < barLength; beat += pulse) {
        const idx = Math.round(beat / pulse) % 3;
        const m = idx === 0 ? low : idx === 1 ? high : mid;
        push(beat, m, innerVel * (idx === 1 ? 0.95 : 0.8), "harmony", 0);
      }
      break;
    }

    case "wide":
    case "arpeggio": {
      // The pool stays small and close: a two-octave arpeggio is a sweep that leaves no room for a tune.
      const span = texture === "wide" ? 21 : 16;
      const pool = buildWidePool(bass, req.chordPcs, span).slice(0, 4);
      const { steps, rate } = req.figure;
      let i = 0;

      for (let beat = 0; beat < barLength - 0.001; beat += rate) {
        const idx = Math.min(
          steps[i % steps.length] as number,
          pool.length - 1,
        );
        const m = pool[idx] as number;
        const onBeat = Math.abs(beat % 1) < 0.01;
        push(
          beat,
          m,
          (idx === 0 ? bassVel : innerVel * 0.88) * (onBeat ? 1 : 0.84),
          idx === 0 && onBeat ? "bass" : "harmony",
          idx === 0 ? gauss(-6, 4) : 0,
          0.3,
        );
        i++;
      }
      break;
    }

    case "pulse": {
      const rate = activity > 0.55 ? 1 : 2;
      for (let beat = 0; beat < barLength; beat += rate) {
        if (beat === 0 && !restrike) continue;
        const spread = range(6, 18);
        const soft = beat === 0 ? 1 : 0.72;
        upper.forEach((m, i) =>
          push(beat, m, innerVel * soft, "harmony", i * spread, 0.25),
        );
      }
      break;
    }
  }

  // Thinning is continuous, not a cliff, and skips the running figures where holes would sound like a stutter.
  const keepProb = Math.min(1, 0.35 + density * 0.95);
  if (keepProb >= 0.999 || texture === "arpeggio" || texture === "wide")
    return notes;

  let keptHarmony = 0;
  return notes.filter((n) => {
    if (n.role === "bass") return true;
    if (keptHarmony === 0) {
      keptHarmony++;
      return true;
    }
    const keep = chance(keepProb);
    if (keep) keptHarmony++;
    return keep;
  });
}

/** An ascending ladder of chord tones starting at the bass note, spanning at most `span` semitones. */
export function buildWidePool(
  bass: number,
  pcs: readonly number[],
  span: number,
): number[] {
  if (pcs.length === 0) return [bass];
  const set = new Set(pcs.map(pitchClass));
  const pool = [bass];
  let cur = bass;
  while (pool.length < 6) {
    let next = cur + 1;
    while (next <= bass + span && !set.has(next % 12)) next++;
    if (next > bass + span) break;
    pool.push(next);
    cur = next;
  }
  return pool;
}

/** Pick `n` notes spread across the voicing rather than clustered. */
function pickSpread(notes: readonly number[], n: number): number[] {
  if (n >= notes.length) return notes.slice();
  if (n === 1) {
    return [
      weighted(
        notes.slice(),
        notes.map((_, i) => (i === notes.length - 1 ? 2 : 1)),
      ),
    ];
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const idx = Math.round((i / (n - 1)) * (notes.length - 1));
    out.push(notes[idx] as number);
  }
  return [...new Set(out)];
}
