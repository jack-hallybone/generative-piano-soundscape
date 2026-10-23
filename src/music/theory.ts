/** Pitch and chord primitives: scales as interval sets, chords as stacked scale thirds. */
import type { ModeId } from "../types";
import { pitchClass } from "../primitives";

/** Semitone offsets of each mode's seven degrees. */
export const MODES: Record<ModeId, readonly number[]> = {
  ionian: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  aeolian: [0, 2, 3, 5, 7, 8, 10],
};

/** True for modes with a minor third — used to colour the mood of a section. */
export function isMinorMode(mode: ModeId): boolean {
  return (MODES[mode][2] as number) === 3;
}

const PC_NAMES = [
  "C",
  "D♭",
  "D",
  "E♭",
  "E",
  "F",
  "F♯",
  "G",
  "A♭",
  "A",
  "B♭",
  "B",
] as const;

export function pcName(pc: number): string {
  return PC_NAMES[pitchClass(pc)] as string;
}

/** Semitone offset of scale degree `i` above the key root, where `i` may run past the scale (7 -> the octave, -1 -> the seventh below). */
export function scaleTone(scale: readonly number[], i: number): number {
  const n = scale.length;
  const octave = Math.floor(i / n);
  const idx = ((i % n) + n) % n;
  return (scale[idx] as number) + 12 * octave;
}

/** Melodies are positions on a ladder of scale degrees, index 0 being the root in MIDI octave -1, so "up two steps" stays diatonic. */
export function scaleIndexToMidi(
  scale: readonly number[],
  rootPc: number,
  index: number,
): number {
  return pitchClass(rootPc) + scaleTone(scale, index);
}

/** The scale index whose pitch is closest to `midi`, ties resolving downward. */
export function midiToScaleIndex(
  scale: readonly number[],
  rootPc: number,
  midi: number,
): number {
  const approx = Math.round(((midi - rootPc) / 12) * scale.length);
  let bestIdx = approx;
  let bestDist = Infinity;
  for (let i = approx - 4; i <= approx + 4; i++) {
    const dist = Math.abs(scaleIndexToMidi(scale, rootPc, i) - midi);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/** How a chord is coloured beyond its plain triad. */
export type ChordColour =
  "triad" | "seventh" | "ninth" | "sixth" | "sus2" | "sus4";

export interface Chord {
  /** Scale degree of the chord root (0 = tonic), or for a chromatic chord the degree it resolves to. */
  degree: number;
  colour: ChordColour;
  /** Pitch class of the chord root. */
  rootPc: number;
  /** Semitone offsets above the *key root*, ascending, starting at the chord root. */
  tones: number[];
  label: string;
  /** True when the chord uses notes from outside the key. */
  chromatic: boolean;
}

/** Chord shapes available to chords borrowed from outside the key. */
export type ChromaticQuality = "maj" | "min" | "dom7" | "maj7";

const CHROMATIC_SHAPES: Record<ChromaticQuality, readonly number[]> = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  dom7: [0, 4, 7, 10],
  maj7: [0, 4, 7, 11],
};

/** A chord built on a fixed semitone offset from the key root rather than a scale degree — secondary dominants and chords borrowed from the parallel mode. */
export function buildChromaticChord(
  keyRootPc: number,
  rootOffset: number,
  quality: ChromaticQuality,
  resolvesTo: number,
): Chord {
  const root = pitchClass(rootOffset);
  const tones = CHROMATIC_SHAPES[quality].map((iv) => root + iv);
  const rootPc = pitchClass(keyRootPc + root);
  return {
    degree: ((resolvesTo % 7) + 7) % 7,
    colour: "triad",
    rootPc,
    tones,
    label: chordLabel(rootPc, tones),
    chromatic: true,
  };
}

/** Shortest distance between two pitch classes, in semitones. */
function pcDistance(a: number, b: number): number {
  const d = pitchClass(a - b);
  return Math.min(d, 12 - d);
}

/** The scale a melody should use while `chordTones` is sounding, with each out-of-key tone displacing the nearest non-chord degree. */
export function scaleContaining(
  base: readonly number[],
  chordTones: readonly number[],
): number[] {
  const wanted = chordTones.map(pitchClass);
  const wantedSet = new Set(wanted);
  const scale = base.slice();

  for (const pc of wanted) {
    if (scale.includes(pc)) continue;
    let bestIndex = -1;
    let bestCost = Infinity;
    let bestDegree = -1;

    for (let i = 0; i < scale.length; i++) {
      const degree = scale[i] as number;
      // Never displace a degree the chord itself needs.
      if (wantedSet.has(degree)) continue;
      // Borrowing flattens thirds, sixths and sevenths, never the tonic or fifth: those define the key, and a pedal point may be sitting on one.
      const structural = degree === 0 || degree === 7 ? 2.5 : 0;
      const cost = pcDistance(degree, pc) + structural;
      // On a tie, displace the higher degree — borrowing almost always flattens.
      if (cost < bestCost || (cost === bestCost && degree > bestDegree)) {
        bestCost = cost;
        bestIndex = i;
        bestDegree = degree;
      }
    }
    if (bestIndex >= 0) scale[bestIndex] = pc;
  }

  return scale.sort((a, b) => a - b);
}

/** Build a diatonic chord by stacking scale thirds on `degree` and recolouring, so quality falls out of the mode for free. */
export function buildChord(
  scale: readonly number[],
  keyRootPc: number,
  degree: number,
  colour: ChordColour,
): Chord {
  const d = ((degree % 7) + 7) % 7;
  const root = scaleTone(scale, d);
  const third = scaleTone(scale, d + 2);
  const fifth = scaleTone(scale, d + 4);

  const seventh = () => [root, third, fifth, scaleTone(scale, d + 6)];

  let effective = colour;
  let tones: number[];
  switch (colour) {
    case "triad":
      tones = [root, third, fifth];
      break;
    case "seventh":
      tones = seventh();
      break;
    case "ninth":
      tones = [
        root,
        third,
        fifth,
        scaleTone(scale, d + 6),
        scaleTone(scale, d + 8),
      ];
      break;
    case "sixth": {
      // A 6/9 replaces the seventh with the sixth, but only a *major* sixth — a minor one grinds against the fifth.
      const sixth = scaleTone(scale, d + 5);
      if (sixth - root === 9) {
        tones = [root, third, fifth, sixth, scaleTone(scale, d + 8)];
      } else {
        tones = seventh();
        effective = "seventh";
      }
      break;
    }
    case "sus2": {
      // Where the scale steps by a semitone the "second" is a flat ninth — a cluster, not a suspension.
      const second = scaleTone(scale, d + 1);
      if (second - root === 2 && fifth - root === 7) {
        tones = [root, second, fifth, scaleTone(scale, d + 6)];
      } else {
        tones = seventh();
        effective = "seventh";
      }
      break;
    }
    case "sus4": {
      // A raised fourth suspends onto nothing, and over a diminished fifth the two sit a semitone apart.
      const fourth = scaleTone(scale, d + 3);
      if (fourth - root === 5 && fifth - root === 7) {
        tones = [root, fourth, fifth, scaleTone(scale, d + 6)];
      } else {
        tones = seventh();
        effective = "seventh";
      }
      break;
    }
  }

  tones = [...new Set(tones)].sort((a, b) => a - b);
  const rootPc = pitchClass(keyRootPc + root);
  return {
    degree: d,
    colour: effective,
    rootPc,
    tones,
    label: chordLabel(rootPc, tones),
    chromatic: false,
  };
}

/** Name a chord from its root and intervals, best-effort, for display only. */
function chordLabel(rootPc: number, tones: number[]): string {
  const root = tones[0] as number;
  const ivs = new Set(tones.map((t) => pitchClass(t - root)));

  const has = (n: number) => ivs.has(n);
  const minor3 = has(3);
  const major3 = has(4);
  const dim5 = has(6) && !has(7);
  const maj7 = has(11);
  const min7 = has(10);
  const sixth = has(9);
  const ninth = has(2);

  let quality: string;
  if (!minor3 && !major3) {
    quality = ninth ? "sus2" : has(5) ? "sus4" : "5";
  } else if (minor3 && dim5) {
    quality = min7 ? "m7♭5" : "dim";
  } else if (minor3) {
    quality = min7 ? (ninth ? "m9" : "m7") : ninth ? "m(add9)" : "m";
  } else {
    if (maj7) quality = ninth ? "maj9" : "maj7";
    else if (min7) quality = ninth ? "9" : "7";
    else if (sixth) quality = ninth ? "6/9" : "6";
    else quality = ninth ? "add9" : "";
  }

  return `${pcName(rootPc)}${quality}`;
}

/** Chord tones as pitch classes, for "is this note consonant right now" checks. */
export function chordPcs(chord: Chord, keyRootPc: number): Set<number> {
  return new Set(chord.tones.map((t) => pitchClass(keyRootPc + t)));
}

/** The same pitch classes, de-duplicated, in the order the chord stacks them. */
export function chordPcList(chord: Chord, keyRootPc: number): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const t of chord.tones) {
    const pc = pitchClass(keyRootPc + t);
    if (!seen.has(pc)) {
      seen.add(pc);
      out.push(pc);
    }
  }
  return out;
}

/** The nearest note at or below `near + 6` whose pitch class is `pc`. */
export function nearestWithPc(near: number, pc: number): number {
  const base = near - pitchClass(near - pc);
  return base + 12 <= near + 6 ? base + 12 : base;
}
