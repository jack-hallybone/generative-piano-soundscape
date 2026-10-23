/** Large-scale shape: a passage's length, fullness, register and thinning, giving the piece an arc that never ends. */
import { chance, clamp01, gauss, randomInt, weighted } from "../primitives";

export type TextureId =
  | "sustained"
  | "broken"
  | "arpeggio"
  | "pulse"
  | "rocking"
  | "sparse"
  /** A left hand that sweeps two octaves — root, fifth, tenth, octave. */
  | "wide";

export interface Section {
  name: string;
  /** Total bars in this section. */
  bars: number;
  /** 0..1 — drives density, dynamics and melodic activity. */
  energy: number;
  /** Semitone offset applied to the register centre. */
  registerShift: number;
  texture: TextureId;
  /** 0..1 — how much of the time a melody is present at all. */
  melodic: number;
  /** Bars per harmonic phrase, with cadences landing on the last bar of each. */
  phraseBars: number;
  /** Which principal theme this section is built on, shared by every section using the same slot. */
  themeSlot: number;
  /** How that theme is handled here. */
  treatment: ThemeTreatment;
}

/** `state` plays the theme as is, `develop` varies it, `fragment` uses only its head. */
export type ThemeTreatment = "state" | "develop" | "fragment";

interface SectionArchetype extends Omit<Section, "bars" | "texture"> {
  minBars: number;
  maxBars: number;
  /** One texture chosen per visit from these weights, favouring arpeggio as this piece's defining sound. */
  textures: [TextureId, number][];
  /** Chance this section doubles its phrase length for a longer melodic arc, non-zero only on thematic sections. */
  longPhrase: number;
  /** Which archetypes may follow this one, by name, with weights. */
  next: Record<string, number>;
}

/** The `next` weights favour statement -> answer -> return, so themes come back. */
const ARCHETYPES: readonly SectionArchetype[] = [
  {
    name: "opening",
    minBars: 6,
    maxBars: 10,
    energy: 0.18,
    registerShift: -2,
    textures: [
      ["arpeggio", 3],
      ["sparse", 2],
      ["sustained", 1.5],
    ],
    melodic: 0.4,
    phraseBars: 4,
    themeSlot: 0,
    treatment: "fragment",
    longPhrase: 0,
    next: { theme: 6, drift: 1 },
  },
  {
    name: "theme",
    minBars: 8,
    maxBars: 16,
    energy: 0.45,
    registerShift: 0,
    textures: [
      ["arpeggio", 4],
      ["wide", 3],
      ["broken", 1.5],
      ["rocking", 1],
    ],
    melodic: 0.92,
    phraseBars: 4,
    themeSlot: 0,
    treatment: "state",
    longPhrase: 0.35,
    next: { answer: 6, lift: 2, drift: 1, hush: 1 },
  },
  {
    name: "answer",
    minBars: 8,
    maxBars: 14,
    energy: 0.55,
    registerShift: 3,
    textures: [
      ["arpeggio", 3.5],
      ["wide", 3],
      ["rocking", 1.5],
      ["broken", 1],
    ],
    melodic: 0.88,
    phraseBars: 4,
    themeSlot: 0,
    treatment: "develop",
    longPhrase: 0.3,
    next: { theme: 3, lift: 3, hush: 2, drift: 1 },
  },
  {
    name: "lift",
    minBars: 8,
    maxBars: 14,
    energy: 0.82,
    registerShift: 5,
    textures: [
      ["arpeggio", 4],
      ["wide", 3],
      ["pulse", 1],
    ],
    melodic: 0.95,
    phraseBars: 4,
    themeSlot: 1,
    treatment: "state",
    longPhrase: 0.25,
    next: { hush: 4, theme: 3, answer: 2 },
  },
  {
    name: "drift",
    minBars: 8,
    maxBars: 14,
    energy: 0.3,
    registerShift: -1,
    textures: [
      ["arpeggio", 3.5],
      ["sustained", 1.5],
      ["sparse", 1],
    ],
    melodic: 0.55,
    phraseBars: 4,
    themeSlot: 2,
    treatment: "develop",
    longPhrase: 0.1,
    next: { theme: 4, hush: 2, answer: 2 },
  },
  {
    name: "hush",
    minBars: 6,
    maxBars: 12,
    energy: 0.12,
    registerShift: -4,
    textures: [
      ["sparse", 2.5],
      ["arpeggio", 2],
      ["sustained", 1.5],
    ],
    melodic: 0.45,
    phraseBars: 4,
    themeSlot: 0,
    treatment: "fragment",
    longPhrase: 0,
    next: { opening: 2, theme: 4, drift: 3 },
  },
];

const BY_NAME = new Map(ARCHETYPES.map((a) => [a.name, a]));

/** Where we are inside the current section, recomputed every bar. */
export interface FormState {
  section: Section;
  /** 0-based bar index within the section. */
  barInSection: number;
  /** 0-based bar index within the current phrase. */
  barInPhrase: number;
  /** True on the last bar of a phrase — the place cadences want to land. */
  isCadenceBar: boolean;
  /** True on the first bar of a section. */
  isSectionStart: boolean;
  /** The smoothed 0..1 energy to use instead of `section.energy` directly. */
  energy: number;
  /** 0..1 rise and fall across the section, peaking around two-thirds through. */
  arc: number;
  /** 0..1 rise and fall across the whole *piece*, which section choice follows so the music builds on a longer scale. */
  pieceArc: number;
}

export class Form {
  private current: Section;
  private barInSection = -1;
  private smoothedEnergy: number;
  /** Slow random walk so repeats of the same section never feel identical. */
  private wobble = 0;
  private barCount = -1;
  /** Bars in one full swell and recession of the piece — roughly 10-17 minutes. */
  private readonly pieceLengthBars: number;

  constructor() {
    this.pieceLengthBars = randomInt(140, 260);
    this.current = this.instantiate(BY_NAME.get("opening") as SectionArchetype);
    this.smoothedEnergy = this.current.energy;
  }

  /** Where the piece as a whole is in its long swell. */
  private get pieceArc(): number {
    const t = Math.max(0, this.barCount) / this.pieceLengthBars;
    return 0.5 - 0.5 * Math.cos(2 * Math.PI * t);
  }

  private instantiate(a: SectionArchetype): Section {
    // Round the length to whole phrases so cadences land where they should.
    const phraseBars = chance(a.longPhrase) ? a.phraseBars * 2 : a.phraseBars;
    const phrases = Math.max(
      2,
      Math.round(randomInt(a.minBars, a.maxBars) / phraseBars),
    );
    return {
      name: a.name,
      bars: phrases * phraseBars,
      energy: clamp01(a.energy + gauss(0, 0.05)),
      registerShift: a.registerShift + randomInt(-1, 1),
      texture: weighted(
        a.textures.map(([id]) => id),
        a.textures.map(([, weight]) => weight),
      ),
      melodic: a.melodic,
      phraseBars,
      themeSlot: a.themeSlot,
      treatment: a.treatment,
    };
  }

  private advanceSection(): void {
    const a = BY_NAME.get(this.current.name) as SectionArchetype;
    const names = Object.keys(a.next);
    // Biases toward sections whose energy suits the piece's long arc.
    const arcTarget = 0.12 + 0.76 * this.pieceArc;
    const weights = names.map((n) => {
      const base = a.next[n] ?? 0;
      const candidate = BY_NAME.get(n);
      if (!candidate) return base;
      const distance = candidate.energy - arcTarget;
      return base * Math.exp(-(distance * distance) / 0.16);
    });
    const nextName = weighted(names, weights);
    this.current = this.instantiate(BY_NAME.get(nextName) as SectionArchetype);
    this.barInSection = 0;
  }

  /** Advance by one bar and report where we now are. */
  next(): FormState {
    this.barCount++;
    this.barInSection++;
    if (this.barInSection >= this.current.bars) this.advanceSection();

    const section = this.current;
    const t = section.bars <= 1 ? 0 : this.barInSection / (section.bars - 1);

    // An asymmetric arc: grows to a peak around two-thirds in, then eases off.
    const peak = 0.66;
    const arc =
      t < peak
        ? 0.5 - 0.5 * Math.cos((Math.PI * t) / peak)
        : 0.5 + 0.5 * Math.cos((Math.PI * (t - peak)) / (1 - peak));

    const pieceArc = this.pieceArc;
    this.wobble = this.wobble * 0.85 + gauss(0, 0.035);
    const target =
      section.energy * (0.72 + 0.38 * arc) * (0.82 + 0.36 * pieceArc) +
      this.wobble;
    // Lag the target so energy never jumps at a section seam.
    this.smoothedEnergy += (target - this.smoothedEnergy) * 0.34;
    const energy = clamp01(this.smoothedEnergy);

    const barInPhrase = this.barInSection % section.phraseBars;
    return {
      section,
      barInSection: this.barInSection,
      barInPhrase,
      isCadenceBar: barInPhrase === section.phraseBars - 1,
      isSectionStart: this.barInSection === 0,
      energy,
      arc,
      pieceArc,
    };
  }
}
