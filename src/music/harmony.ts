/** Chord choice and key drift: a weighted random walk over scale degrees, not a fixed progression. */
import type { ModeId } from "../types";
import { chance, pitchClass, weighted } from "../primitives";
import {
  MODES,
  buildChord,
  buildChromaticChord,
  isMinorMode,
  pcName,
  scaleContaining,
  scaleTone,
  type Chord,
  type ChordColour,
  type ChromaticQuality,
} from "./theory";

/** Chords borrowed from the parallel mode, weighted low since a borrowed chord here is a colour, not a structural event. */
interface BorrowedOption {
  /** Semitones above the key root. */
  rootOffset: number;
  quality: ChromaticQuality;
  resolvesTo: number;
  weight: number;
}

/** In a major mode, borrowed from the parallel minor. */
const BORROWED_MAJOR: readonly BorrowedOption[] = [
  { rootOffset: 10, quality: "maj", resolvesTo: 0, weight: 2.4 }, // flat VII
  { rootOffset: 8, quality: "maj", resolvesTo: 0, weight: 1.6 }, // flat VI
  { rootOffset: 5, quality: "min", resolvesTo: 0, weight: 1.8 }, // minor iv
];

/** In a minor mode, mostly the raised leading note of the harmonic minor. */
const BORROWED_MINOR: readonly BorrowedOption[] = [
  { rootOffset: 7, quality: "dom7", resolvesTo: 0, weight: 2.6 }, // major V
  { rootOffset: 5, quality: "maj", resolvesTo: 0, weight: 1.4 }, // major IV, a Dorian colour
  { rootOffset: 1, quality: "maj", resolvesTo: 0, weight: 0.5 }, // Neapolitan
];

/** Degrees whose triad has a diminished fifth — jarring to land on here. */
function diminishedDegrees(scale: readonly number[]): Set<number> {
  const out = new Set<number>();
  for (let d = 0; d < 7; d++) {
    if (scaleTone(scale, d + 4) - scaleTone(scale, d) === 6) out.add(d);
  }
  return out;
}

/** Row = current degree, column = candidate next degree (0 = tonic), with a zero diagonal since repeats are handled separately. */
const TRANSITIONS: readonly (readonly number[])[] = [
  /* I   */ [0.0, 2.5, 1.5, 4.0, 2.5, 4.0, 0.4],
  /* ii  */ [1.0, 0.0, 0.6, 2.0, 4.0, 1.2, 0.8],
  /* iii */ [0.8, 1.4, 0.0, 3.5, 0.8, 4.0, 0.3],
  /* IV  */ [4.0, 2.0, 0.8, 0.0, 3.5, 2.0, 0.6],
  /* V   */ [4.5, 0.6, 0.8, 2.0, 0.0, 3.0, 0.3],
  /* vi  */ [1.6, 3.5, 1.2, 4.0, 2.2, 0.0, 0.4],
  /* vii */ [3.5, 0.5, 1.6, 1.0, 0.8, 1.2, 0.0],
];

/** Degrees that feel like arrival, which cadence bars lean on. */
const RESTING = [0, 5, 3];

interface HarmonyContext {
  isSectionStart: boolean;
  isCadenceBar: boolean;
  barInPhrase: number;
  energy: number;
}

export interface HarmonyResult {
  chord: Chord;
  /** False when the previous chord is being held through this bar. */
  changed: boolean;
  keyRootPc: number;
  mode: ModeId;
  /** The key's scale, bent to fit a borrowed chord when one is sounding. */
  scale: readonly number[];
  /** The key's own scale, irrespective of what the current chord is doing. */
  keyScale: readonly number[];
  keyLabel: string;
}

interface HarmonyOptions {
  rootPc: number;
  mode: ModeId;
  driftKey: boolean;
}

export class Harmony {
  private opts: HarmonyOptions;

  private homeRootPc: number;
  private homeMode: ModeId;
  private rootPc: number;
  private mode: ModeId;

  private degree = 0;
  private chord: Chord;
  /** Set after a chromatic chord: the degree the next chord must resolve to. */
  private pending: number | null = null;
  /** Bars remaining before the chord is allowed to change. */
  private hold = 0;
  /** Sections spent away from the home key, forcing an eventual return. */
  private awayFor = 0;

  constructor(opts: HarmonyOptions) {
    this.opts = opts;
    this.rootPc = pitchClass(opts.rootPc);
    this.mode = opts.mode;
    this.homeRootPc = this.rootPc;
    this.homeMode = this.mode;
    this.chord = buildChord(this.scale, this.rootPc, 0, "ninth");
  }

  /** The key's scale, which may differ from the scale a *bar* uses — see HarmonyResult. */
  get scale(): readonly number[] {
    return MODES[this.mode];
  }

  get keyLabel(): string {
    return `${pcName(this.rootPc)} ${this.mode}`;
  }

  /** A settings update's key becomes the new home key, the one drift returns to when it is on. */
  updateOptions(opts: HarmonyOptions): void {
    const keyChanged =
      opts.rootPc !== this.opts.rootPc || opts.mode !== this.opts.mode;
    const driftDisabled = this.opts.driftKey && !opts.driftKey;
    this.opts = opts;
    if (keyChanged || driftDisabled) {
      this.homeRootPc = pitchClass(opts.rootPc);
      this.homeMode = opts.mode;
      this.rootPc = this.homeRootPc;
      this.mode = this.homeMode;
      this.degree = 0;
      this.awayFor = 0;
      this.hold = 0;
      this.pending = null;
    }
  }

  next(ctx: HarmonyContext): HarmonyResult {
    if (ctx.isSectionStart) this.maybeModulate();

    if (this.hold > 0) {
      this.hold--;
      return this.result(false);
    }

    // A chromatic chord's promise about where it's going must be kept.
    if (this.pending !== null) {
      this.degree = this.pending;
      this.pending = null;
      this.chord = buildChord(
        this.scale,
        this.rootPc,
        this.degree,
        this.pickColour(ctx),
      );
      this.hold = chance(0.4) ? 1 : 0;
      return this.result(true);
    }

    const weights = this.weightsFrom(this.degree, ctx);
    const degrees = [0, 1, 2, 3, 4, 5, 6];
    const target = weighted(degrees, weights);

    // Leave the cadence bar itself diatonic: landing on a borrowed chord is a much heavier gesture than approaching one with it.
    const wantsColour = !ctx.isCadenceBar && chance(0.09 + ctx.energy * 0.05);
    const chromatic = wantsColour ? this.pickChromatic(target) : null;

    if (chromatic) {
      this.chord = chromatic.chord;
      this.pending = chromatic.resolvesTo;
      this.degree = chromatic.resolvesTo;
      // Dominants want to move, so holding one for two bars saps it.
      this.hold = 0;
      return this.result(true);
    }

    this.degree = target;
    this.chord = buildChord(
      this.scale,
      this.rootPc,
      this.degree,
      this.pickColour(ctx),
    );

    // Harmonic rhythm: busier passages change chord more often.
    const twoBarChance = 0.62 - 0.42 * ctx.energy;
    this.hold = chance(twoBarChance) ? 1 : 0;
    // Cadences like a little extra room to settle.
    if (ctx.isCadenceBar && chance(0.3)) this.hold++;

    return this.result(true);
  }

  /** Either a dominant of wherever the progression was heading, or a chord borrowed from the parallel mode. */
  private pickChromatic(
    target: number,
  ): { chord: Chord; resolvesTo: number } | null {
    // A dominant of the tonic is just V, which is not chromatic at all.
    if (target >= 1 && target <= 5 && chance(0.55)) {
      const targetRoot = pitchClass(scaleTone(this.scale, target));
      const rootOffset = (targetRoot + 7) % 12;
      const quality: ChromaticQuality = chance(0.6) ? "dom7" : "maj";
      const chord = buildChromaticChord(
        this.rootPc,
        rootOffset,
        quality,
        target,
      );
      // If the mode already contains every note, nothing has been borrowed.
      if (!chord.tones.some((t) => !this.scale.includes(pitchClass(t))))
        return null;
      return { chord, resolvesTo: target };
    }

    const table = isMinorMode(this.mode) ? BORROWED_MINOR : BORROWED_MAJOR;
    const option = weighted(
      table,
      table.map((o) => o.weight),
    );
    const chord = buildChromaticChord(
      this.rootPc,
      option.rootOffset,
      option.quality,
      option.resolvesTo,
    );
    if (!chord.tones.some((t) => !this.scale.includes(pitchClass(t))))
      return null;
    return { chord, resolvesTo: option.resolvesTo };
  }

  private result(changed: boolean): HarmonyResult {
    // A borrowed chord bends the scale under it, so the melody agrees with it.
    const scale = this.chord.chromatic
      ? scaleContaining(this.scale, this.chord.tones)
      : this.scale;
    return {
      chord: this.chord,
      changed,
      keyRootPc: this.rootPc,
      mode: this.mode,
      scale,
      keyScale: this.scale,
      keyLabel: this.keyLabel,
    };
  }

  private weightsFrom(from: number, ctx: HarmonyContext): number[] {
    const row = TRANSITIONS[from] as readonly number[];
    const w = row.slice();

    // Keep clear of whichever degrees this mode makes diminished.
    for (const d of diminishedDegrees(this.scale)) w[d] = (w[d] ?? 0) * 0.18;

    if (ctx.isCadenceBar) {
      // Pull hard toward an arrival, and away from the leading-tone chord.
      for (const d of RESTING) w[d] = (w[d] ?? 0) * 2.4 + 0.6;
      w[6] = (w[6] ?? 0) * 0.2;
    }
    if (ctx.energy < 0.3) {
      // Quiet passages prefer gentle, non-functional motion.
      w[4] = (w[4] ?? 0) * 0.55;
      w[6] = (w[6] ?? 0) * 0.2;
      w[5] = (w[5] ?? 0) * 1.3;
      w[3] = (w[3] ?? 0) * 1.2;
    }
    return w;
  }

  private pickColour(ctx: HarmonyContext): ChordColour {
    const colours: ChordColour[] = [
      "triad",
      "seventh",
      "ninth",
      "sixth",
      "sus2",
      "sus4",
    ];
    const open = 1 - ctx.energy;
    const weights = [
      0.8 + open * 0.6, // triad — plainest, good when things are already busy
      2.6, // seventh
      2.2 + ctx.energy * 0.8, // ninth — richer as things build
      1.4 + open * 0.8, // sixth / 6-9 — soft, unresolved
      1.0 + open * 1.4, // sus2 — very open
      0.7 + (ctx.isCadenceBar ? 0.9 : 0), // sus4 — leans into a resolution
    ];
    // The tonic sounds best plain or lush, rarely suspended.
    if (this.degree === 0) {
      weights[4] = (weights[4] ?? 0) * 0.6;
      weights[5] = (weights[5] ?? 0) * 0.5;
    }
    return weighted(colours, weights);
  }

  /** Occasional key movement at section seams, always resolving home eventually. */
  private maybeModulate(): void {
    if (!this.opts.driftKey) return;

    const away = this.rootPc !== this.homeRootPc || this.mode !== this.homeMode;
    if (away) {
      this.awayFor++;
      // Come home after a couple of sections, or sooner by chance.
      if (this.awayFor >= 2 || chance(0.45)) {
        this.rootPc = this.homeRootPc;
        this.mode = this.homeMode;
        this.awayFor = 0;
        this.degree = 0;
        this.hold = 0;
        this.pending = null;
      }
      return;
    }

    if (!chance(0.28)) return;

    type Move = { root: number; mode: ModeId };
    const minor = isMinorMode(this.mode);
    const moves: Move[] = [
      // Relative major/minor — the smoothest move, no new accidentals.
      minor
        ? { root: (this.rootPc + 3) % 12, mode: "ionian" }
        : { root: (this.rootPc + 9) % 12, mode: "aeolian" },
      // Down a fifth to the subdominant: one flat further, very gentle.
      { root: (this.rootPc + 5) % 12, mode: this.mode },
      // Up a fifth: brighter.
      { root: (this.rootPc + 7) % 12, mode: this.mode },
      // Same tonic, different colour — a modal shift rather than a modulation.
      { root: this.rootPc, mode: minor ? "dorian" : "lydian" },
      { root: this.rootPc, mode: minor ? "aeolian" : "mixolydian" },
    ];
    const move = weighted(moves, [3, 2.5, 1.6, 1.4, 1.2]);
    this.rootPc = move.root;
    this.mode = move.mode;
    this.awayFor = 0;
    this.degree = 0;
    this.hold = 0;
    this.pending = null;
  }
}
