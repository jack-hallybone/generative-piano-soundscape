/** Motif memory: short cells stored as scale-degree steps, so they replay anywhere in the key and are varied rather than replaced. */
import {
  chance,
  clamp01,
  gauss,
  pick,
  randomInt,
  weighted,
} from "../primitives";

export interface Motif {
  /** Scale-degree deltas: `steps[0]` is the offset from the anchor, each later entry moves from the note before it. */
  steps: number[];
  /** Duration of each note in beats, the same length as `steps`. */
  rhythm: number[];
  /** 0..1 relative emphasis per note. */
  accents: number[];
}

/** Rhythmic cells in beats, weighted toward few notes and long values: the left hand already runs in eighths, and a tune at the same rate merges into it. */
const RHYTHM_CELL_TABLE: readonly {
  cell: readonly number[];
  weight: number;
}[] = [
  { cell: [1, 1, 2], weight: 3 },
  { cell: [2, 1, 1], weight: 3 },
  { cell: [2, 2], weight: 2.5 },
  { cell: [1, 2, 1], weight: 2.5 },
  { cell: [1, 1, 1, 1], weight: 2 },
  { cell: [3, 1], weight: 1.8 },
  { cell: [1.5, 0.5, 2], weight: 1.6 },
  { cell: [2, 1, 0.5, 0.5], weight: 1.3 },
  { cell: [0.5, 0.5, 1, 2], weight: 1.2 },
  { cell: [1, 0.5, 0.5, 2], weight: 1.2 },
  { cell: [2, 1.5, 0.5], weight: 1.2 },
  // A whole bar on one note is a rare punctuation mark, not a tune.
  { cell: [4], weight: 0.5 },
];

const RHYTHM_CELLS = RHYTHM_CELL_TABLE.map((entry) => entry.cell);
const RHYTHM_WEIGHTS = RHYTHM_CELL_TABLE.map((entry) => entry.weight);

/** Weighted hard toward conjunct motion because pulling notes onto chord tones downstream widens many intervals. */
const STEP_CHOICES = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
const STEP_WEIGHTS = [0.25, 0.6, 1.8, 7.0, 1.0, 7.0, 1.8, 0.6, 0.25];

function createMotif(energy: number): Motif {
  const cell = weighted(RHYTHM_CELLS, RHYTHM_WEIGHTS);
  const rhythm = cell.slice();
  const n = rhythm.length;

  // A gentle overall direction, so the cell has a shape.
  const drift = pick([-1, 0, 0, 1]);

  const steps: number[] = [];
  for (let i = 0; i < n; i++) {
    let s = weighted(STEP_CHOICES, STEP_WEIGHTS);
    if (i === 0) s = weighted([-2, -1, 0, 1, 2], [1, 2, 3, 2, 1]);
    else if (drift !== 0 && chance(0.55)) s = Math.abs(s) * drift || drift;
    steps.push(s);
  }

  const accents: number[] = [];
  for (let i = 0; i < n; i++) {
    // Longer notes and first notes carry more weight.
    const long = Math.min(1, (rhythm[i] as number) / 2);
    accents.push(
      clamp01((i === 0 ? 0.75 : 0.5) + long * 0.25 + gauss(0, 0.08)),
    );
  }

  // Busier passages tolerate busier cells, while quiet ones want air.
  if (energy < 0.3 && n > 3 && chance(0.6)) {
    return truncate({ steps, rhythm, accents }, 3);
  }
  return { steps, rhythm, accents };
}

function clone(m: Motif): Motif {
  return {
    steps: m.steps.slice(),
    rhythm: m.rhythm.slice(),
    accents: m.accents.slice(),
  };
}

function invert(m: Motif): Motif {
  const out = clone(m);
  out.steps = out.steps.map((s, i) => (i === 0 ? s : -s));
  return out;
}

function retrograde(m: Motif): Motif {
  const out = clone(m);
  // Reversing the *intervals* keeps the shape recognisable backwards.
  const tail = out.steps
    .slice(1)
    .reverse()
    .map((s) => -s);
  out.steps = [out.steps[0] as number, ...tail];
  out.rhythm = out.rhythm.slice().reverse();
  out.accents = out.accents.slice().reverse();
  return out;
}

function scaleRhythm(m: Motif, factor: number): Motif {
  const out = clone(m);
  out.rhythm = out.rhythm.map((r) => Math.max(0.25, r * factor));
  return out;
}

export function truncate(m: Motif, keep: number): Motif {
  const n = Math.max(1, Math.min(keep, m.steps.length));
  return {
    steps: m.steps.slice(0, n),
    rhythm: m.rhythm.slice(0, n),
    accents: m.accents.slice(0, n),
  };
}

/** Add a neighbour note before a chosen note — the commonest way to vary a cell. */
function ornament(m: Motif): Motif {
  const out = clone(m);
  if (out.steps.length === 0) return out;
  const at = randomInt(1, out.steps.length);
  const dir = chance(0.5) ? 1 : -1;
  const borrow = Math.min(0.5, (out.rhythm[at - 1] as number) / 2);
  out.rhythm[at - 1] = (out.rhythm[at - 1] as number) - borrow;
  out.steps.splice(at, 0, dir);
  out.rhythm.splice(at, 0, borrow);
  out.accents.splice(at, 0, (out.accents[at - 1] as number) * 0.75);
  // The inserted note has to be paid for by the one that follows it.
  if (at + 1 < out.steps.length)
    out.steps[at + 1] = (out.steps[at + 1] as number) - dir;
  return out;
}

/** Stretch the final note so a phrase can come to rest. */
export function lengthenTail(m: Motif, extraBeats: number): Motif {
  const out = clone(m);
  const last = out.rhythm.length - 1;
  if (last >= 0) out.rhythm[last] = (out.rhythm[last] as number) + extraBeats;
  return out;
}

type VariationName =
  | "plain"
  | "inverted"
  | "retrograde"
  | "augmented"
  | "diminished"
  | "ornamented"
  | "shortened";

/** One variation, weighted so a motif is most often heard plainly. */
export function vary(m: Motif, energy: number): Motif {
  const names: VariationName[] = [
    "plain",
    "inverted",
    "retrograde",
    "augmented",
    "diminished",
    "ornamented",
    "shortened",
  ];
  const weights = [
    5.0,
    1.4,
    0.7,
    1.2 + (1 - energy) * 1.0,
    0.8 + energy * 1.2,
    1.6 + energy * 0.8,
    1.0 + (1 - energy) * 0.8,
  ];
  const name = weighted(names, weights);
  switch (name) {
    case "inverted":
      return invert(m);
    case "retrograde":
      return retrograde(m);
    case "augmented":
      return scaleRhythm(m, 1.5);
    case "diminished":
      return scaleRhythm(m, 0.5);
    case "ornamented":
      return ornament(m);
    case "shortened":
      return truncate(m, Math.max(2, m.steps.length - 1));
    case "plain":
      return clone(m);
  }
}

/** A small bank biased toward reusing what the listener has already heard. */
export class MotifBank {
  private motifs: Motif[] = [];

  constructor(private readonly capacity = 4) {}

  /** Usually a known cell, occasionally a new one. */
  take(energy: number): Motif {
    const inventChance =
      this.motifs.length === 0 ? 1 : this.motifs.length < 2 ? 0.6 : 0.14;
    if (chance(inventChance)) {
      const m = createMotif(energy);
      this.motifs.push(m);
      if (this.motifs.length > this.capacity) this.motifs.shift();
      return m;
    }
    // Favour the most recent ideas, but keep older ones in circulation.
    const weights = this.motifs.map((_, i) => 1 + i * 0.8);
    return weighted(this.motifs, weights);
  }

  /** Drop the bank so a new section can introduce genuinely new material. */
  refresh(keep: number): void {
    if (this.motifs.length > keep) this.motifs = this.motifs.slice(-keep);
  }
}
