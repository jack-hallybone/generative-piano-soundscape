/** Voice leading: enumerate spacings in the target register and score each by how little the voices must move. */
import { MAX_MIDI, MIN_MIDI, clamp, weighted } from "../primitives";
import { chordPcList, nearestWithPc, type Chord } from "./theory";

interface VoicingRequest {
  chord: Chord;
  keyRootPc: number;
  /** Where the middle of the chord should sit. */
  centre: number;
  /** How many notes to use, clamped to the number of distinct chord tones. */
  size: number;
  /** The previous voicing, if any — the thing we're leading from. */
  prev: readonly number[] | null;
}

const MAX_CANDIDATES = 1500;

/** A spacing for `chord` that leads smoothly from `prev`, ascending MIDI notes. */
export function voiceChord(req: VoicingRequest): number[] {
  const { chord, keyRootPc, centre, prev } = req;
  const pcs = chordPcList(chord, keyRootPc);
  const size = Math.max(2, Math.min(req.size, pcs.length));

  const lo = Math.max(MIN_MIDI, Math.round(centre) - 13);
  const hi = Math.min(MAX_MIDI, Math.round(centre) + 13);

  // Every playable octave of every chord tone, grouped by pitch class.
  const placements: number[][] = pcs.map((pc) => {
    const notes: number[] = [];
    for (let m = lo; m <= hi; m++) if (m % 12 === pc) notes.push(m);
    return notes;
  });

  // The chord's characteristic tone — the third, or its suspension — without which a voicing loses the chord's identity.
  const characteristicPc = pcs[1];

  const candidates: number[][] = [];
  const build = (pcIndex: number, chosen: number[]): void => {
    if (candidates.length >= MAX_CANDIDATES) return;
    const remaining = pcs.length - pcIndex;
    if (chosen.length + remaining < size) return; // can't reach `size` any more
    if (chosen.length === size) {
      candidates.push(chosen.slice());
      return;
    }
    if (pcIndex >= pcs.length) return;

    for (const note of placements[pcIndex] as number[]) {
      chosen.push(note);
      build(pcIndex + 1, chosen);
      chosen.pop();
      if (candidates.length >= MAX_CANDIDATES) return;
    }
    build(pcIndex + 1, chosen); // skip this pitch class entirely
  };
  build(0, []);

  if (candidates.length === 0) {
    // Degenerate register (very top or bottom of the keyboard) — stack plainly.
    const fallback = pcs.slice(0, size).map((pc, i) => {
      const base = Math.round(centre) - 6 + i * 4;
      return clamp(nearestWithPc(base, pc), MIN_MIDI, MAX_MIDI);
    });
    return [...new Set(fallback)].sort((a, b) => a - b);
  }

  let best: { notes: number[]; score: number }[] = [];
  for (const c of candidates) {
    const notes = c.slice().sort((a, b) => a - b);
    best.push({
      notes,
      score: scoreVoicing(notes, prev, centre, characteristicPc),
    });
  }
  best.sort((a, b) => a.score - b.score);
  best = best.slice(0, 5);

  // A good one, not always *the* best, so a repeated chord is respaced.
  const chosen = weighted(best, [5, 2.4, 1.3, 0.7, 0.4]);
  return chosen.notes;
}

/** Lower is better. */
function scoreVoicing(
  notes: readonly number[],
  prev: readonly number[] | null,
  centre: number,
  characteristicPc: number | undefined,
): number {
  let score = 0;

  if (prev && prev.length > 0) {
    // Pairs voices off from the top down, since the top line is the one ears follow.
    const n = Math.min(notes.length, prev.length);
    for (let i = 0; i < n; i++) {
      const a = notes.at(-1 - i) as number;
      const b = prev.at(-1 - i) as number;
      const move = Math.abs(a - b);
      // Beyond a fourth, a "voice" has really jumped — punish it sharply.
      score += move <= 5 ? move * 1.0 : 5 + (move - 5) * 2.2;
    }
    score += Math.abs((notes.at(-1) as number) - (prev.at(-1) as number)) * 0.7;
    score += Math.abs(notes.length - prev.length) * 1.5;
  }

  const mean = notes.reduce((s, n) => s + n, 0) / notes.length;
  score += Math.abs(mean - centre) * 0.55;

  for (let i = 1; i < notes.length; i++) {
    const low = notes[i - 1] as number;
    const gap = (notes[i] as number) - low;
    if (gap < 3) {
      // Seconds and minor thirds turn to mud low down but are fine up high.
      score += (3 - gap) * (low < 55 ? 5.5 : low < 64 ? 2.5 : 1.0);
    } else if (gap > 12) {
      score += (gap - 12) * 0.9;
    }
  }

  const span = (notes.at(-1) as number) - (notes[0] as number);
  if (span > 22) score += (span - 22) * 0.8;

  if (
    characteristicPc !== undefined &&
    !notes.some((n) => n % 12 === characteristicPc)
  ) {
    score += 4.5;
  }
  return score;
}

interface BassRequest {
  chord: Chord;
  keyRootPc: number;
  /** Roughly where the bass should sit, typically two octaves below the chord. */
  centre: number;
  prev: number | null;
  /** 0..1 — higher energy allows inversions and wider leaps. */
  energy: number;
}

/** The left hand's lowest note, mostly the root, with inversions keeping a long passage from repeating the same low octaves. */
export function bassNote(req: BassRequest): number {
  const { chord, keyRootPc, centre, prev, energy } = req;
  const pcs = chordPcList(chord, keyRootPc);
  const rootPc = pcs[0] as number;
  const thirdPc = pcs[1];
  const fifthPc = pcs[2];

  const options: number[] = [rootPc];
  const weights: number[] = [6];
  if (fifthPc !== undefined) {
    options.push(fifthPc);
    weights.push(1.2 + energy * 1.2);
  }
  if (thirdPc !== undefined) {
    options.push(thirdPc);
    weights.push(0.6 + energy * 0.9);
  }

  const pc = weighted(options, weights);
  let note = nearestWithPc(Math.round(centre), pc);

  // Prefer not to leap more than a fifth from the previous bass note.
  if (prev !== null) {
    const alternatives = [note - 12, note, note + 12].filter(
      (n) => n >= MIN_MIDI && n <= centre + 10,
    );
    if (alternatives.length > 0) {
      alternatives.sort(
        (a, b) =>
          Math.abs(a - prev) +
          Math.abs(a - centre) * 0.4 -
          (Math.abs(b - prev) + Math.abs(b - centre) * 0.4),
      );
      note = alternatives[0] as number;
    }
  }
  return clamp(note, MIN_MIDI, MAX_MIDI);
}
