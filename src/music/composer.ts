/** The composer: one bar of music per call, unseeded, so no two playings are the same. */
import type { Bar, Composer, PlannedNote, Settings } from "../types";
import { Form, type FormState } from "./form";
import { Harmony } from "./harmony";
import { MelodyVoice } from "./melody";
import { renderAccompaniment, type Figure } from "./accompaniment";
import { bassNote, voiceChord } from "./voicing";
import {
  chance,
  clamp,
  clamp01,
  clampMidi,
  pitchClass,
  weighted,
} from "../primitives";
import { chordPcList, nearestWithPc, type Chord } from "./theory";

/** Nothing below this: the piano's bottom octave is inharmonic thud that turns to mud under sustain. */
const LOWEST_BASS = 28;

/** Lift a bass note by whole octaves, not a clamp, so its pitch class stays in the chord and key. */
function aboveBassFloor(midi: number): number {
  let out = midi;
  while (out < LOWEST_BASS) out += 12;
  return out;
}

/** Left-hand patterns, as indices into the chord's ascending note pool. */
const FIGURES: readonly { steps: number[]; rate: number; weight: number }[] = [
  { steps: [0, 1, 2, 1], rate: 0.5, weight: 3.2 }, // up and back, the commonest
  { steps: [0, 1, 2, 3], rate: 0.5, weight: 2.4 },
  { steps: [0, 2, 1, 2], rate: 0.5, weight: 2.0 },
  { steps: [0, 1, 2, 3, 2, 1], rate: 0.5, weight: 1.8 },
  { steps: [0, 1, 2], rate: 0.5, weight: 1.4 },
  { steps: [0, 2, 1, 3], rate: 0.5, weight: 1.2 },
  { steps: [0, 1, 2, 1], rate: 1, weight: 1.6 }, // the same shape, half speed
  { steps: [0, 1, 2], rate: 1, weight: 1.2 },
];

export class PianoComposer implements Composer {
  private settings: Settings;

  private readonly form = new Form();
  private readonly harmony: Harmony;
  private readonly melody = new MelodyVoice();

  private prevVoicing: number[] | null = null;
  private prevBass: number | null = null;
  private meter = 4;
  /** The section's repeating left-hand pattern. */
  private figure: Figure = { steps: [0, 1, 2, 1], rate: 0.5, offBeat: 2 };
  /** A bass note held under changing harmony, engaged for a phrase at a time. */
  private pedalPitch: number | null = null;
  /** Phrase-level swell, applied to every velocity in the bar. */
  private dynamicScale = 1;

  constructor(settings: Settings) {
    this.settings = { ...settings };
    this.harmony = new Harmony({
      rootPc: settings.rootPc,
      mode: settings.mode,
      driftKey: settings.driftKey,
    });
  }

  updateSettings(settings: Settings): void {
    this.settings = { ...settings };
    this.harmony.updateOptions({
      rootPc: settings.rootPc,
      mode: settings.mode,
      driftKey: settings.driftKey,
    });
  }

  nextBar(): Bar {
    const form = this.form.next();
    if (form.isSectionStart) {
      // Triple time turns up occasionally.
      this.meter = weighted([4, 3], [3.2, 1]);
      this.figure = this.chooseFigure();
    }

    const harmony = this.harmony.next({
      isSectionStart: form.isSectionStart,
      isCadenceBar: form.isCadenceBar,
      barInPhrase: form.barInPhrase,
      energy: form.energy,
    });

    const barLength = this.meter;
    const { chordCentre, bassCentre, melodyCentre } = this.registers(form);
    this.dynamicScale = this.hairpin(form);

    const voicing = voiceChord({
      chord: harmony.chord,
      keyRootPc: harmony.keyRootPc,
      centre: chordCentre,
      size: this.voicingSize(form),
      prev: this.prevVoicing,
    });

    const bass = this.chooseBass(form, harmony, bassCentre);

    const accompaniment = renderAccompaniment({
      voicing,
      bass,
      chordPcs: chordPcList(harmony.chord, harmony.keyRootPc),
      barLength,
      texture: form.section.texture,
      energy: form.energy,
      density: this.settings.density,
      isNewChord: harmony.changed,
      figure: this.figure,
    });

    const melody = this.melody.render({
      chord: harmony.chord,
      scale: harmony.scale,
      keyRootPc: harmony.keyRootPc,
      barLength,
      centre: melodyCentre,
      energy: form.energy,
      melodic: this.melodicPresence(form),
      density: this.settings.density,
      melody: this.settings.melody,
      isCadenceBar: form.isCadenceBar,
      isSectionStart: form.isSectionStart,
      barInPhrase: form.barInPhrase,
      phraseBars: form.section.phraseBars,
      themeSlot: form.section.themeSlot,
      treatment: form.section.treatment,
    });

    const notes = [...accompaniment, ...melody]
      .map((n) => this.finalise(n))
      .sort((a, b) => a.beat - b.beat);

    this.prevVoicing = voicing;
    this.prevBass = bass;

    const tempoBpm = this.tempoFor(form);

    return {
      lengthBeats: barLength,
      tempoBpm,
      notes,
      chordLabel: harmony.chord.label,
      keyLabel: harmony.keyLabel,
      scalePcs: harmony.scale.map((offset) =>
        pitchClass(harmony.keyRootPc + offset),
      ),
    };
  }

  /** Clamp to the keyboard and keep velocities sane, whatever the layers asked for. */
  private finalise(n: PlannedNote): PlannedNote {
    return {
      ...n,
      midi: clampMidi(n.midi),
      velocity: clamp(n.velocity * this.dynamicScale, 0.04, 1),
      durationBeats: Math.max(0.2, n.durationBeats),
    };
  }

  /** A pedal point holds the bass on the tonic or dominant, the two notes that stay consonant against most chords in the key. */
  private chooseBass(
    form: FormState,
    harmony: { chord: Chord; keyRootPc: number; keyScale: readonly number[] },
    centre: number,
  ): number {
    if (form.barInPhrase === 0) {
      if (this.pedalPitch !== null) {
        this.pedalPitch = null; // one phrase at a time, then release
      } else {
        const quiet = form.energy < 0.5 ? 0.12 : 0;
        if (chance(0.16 + quiet)) {
          // The key's dominant, not the bar's, since a borrowed chord could make degree 5 chromatic for the whole phrase.
          const dominantPc =
            (harmony.keyRootPc + (harmony.keyScale[4] as number)) % 12;
          const pc = chance(0.65) ? harmony.keyRootPc : dominantPc;
          this.pedalPitch = aboveBassFloor(
            nearestWithPc(Math.round(centre), pc),
          );
        }
      }
    }
    if (this.pedalPitch !== null) return this.pedalPitch;

    return aboveBassFloor(
      bassNote({
        chord: harmony.chord,
        keyRootPc: harmony.keyRootPc,
        centre,
        prev: this.prevBass,
        energy: form.energy,
      }),
    );
  }

  /** Sparse settings halve this pattern's speed rather than swap it, so density changes busyness, not character. */
  private chooseFigure(): Figure {
    const slow = this.settings.density < 0.35;
    const rateOf = (f: { rate: number }): number =>
      slow ? f.rate * 2 : f.rate;

    // Keep only patterns that tile the bar exactly, or they end mid-cycle.
    const fits = FIGURES.filter((f) => {
      const slots = this.meter / rateOf(f);
      return Number.isInteger(slots) && slots % f.steps.length === 0;
    });
    const usable = fits.length > 0 ? fits : FIGURES;

    const chosen = weighted(
      usable,
      usable.map((f) => f.weight),
    );
    return {
      steps: chosen.steps.slice(),
      rate: rateOf(chosen),
      offBeat: weighted([1, 1.5, 2, 2.5, 3], [1.5, 1, 3, 1, 2]),
    };
  }

  /** How present the tune is: the section proposes, the Melody control disposes. */
  private melodicPresence(form: FormState): number {
    const thin = this.settings.density < 0.2 ? 0.7 : 1;
    return clamp01(
      form.section.melodic * thin * (0.15 + 1.5 * this.settings.melody),
    );
  }

  /** Swell into the middle of a phrase and ease off at its cadence. */
  private hairpin(form: FormState): number {
    const span = Math.max(1, form.section.phraseBars - 1);
    const t = Math.min(1, form.barInPhrase / span);
    const swell = 1 + 0.1 * Math.sin(Math.PI * t) * (0.5 + form.energy);
    return form.isCadenceBar ? swell * 0.92 : swell;
  }

  /** Voiced by ear at 58/41/72 semitones, shown here after a uniform 1.28-semitone drop (halved on the bass). */
  private registers(form: FormState): {
    chordCentre: number;
    bassCentre: number;
    melodyCentre: number;
  } {
    const shift = form.section.registerShift;
    return {
      chordCentre: 56.72 + shift * 0.8,
      bassCentre: 40.36 + shift * 0.4,
      // The phrase contour moves the melody well above and below this.
      melodyCentre: 70.72 + shift,
    };
  }

  private voicingSize(form: FormState): number {
    const d = this.settings.density;
    if (d < 0.2) return 2;
    if (d > 0.62 && form.energy > 0.4) return 4;
    if (d < 0.4) return chance(0.5) ? 2 : 3;
    return 3;
  }

  /** Tempo moves only for reasons that resolve — energy, cadences, section starts — never as an accumulating random walk. */
  private tempoFor(form: FormState): number {
    const base = 46 + this.settings.pace * 46;
    let bpm = base + form.energy * 6 - 3;
    // Ease into the end of a phrase, and into a new section.
    if (form.isCadenceBar) bpm *= 0.955;
    if (form.isSectionStart) bpm *= 0.97;
    return Math.max(34, Math.min(120, bpm));
  }
}
