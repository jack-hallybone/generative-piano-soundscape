/** The right hand: melodies are planned a *phrase* at a time — a motif, a contour, a dynamic shape and an ending. */
import type { PlannedNote } from "../types";
import type { ThemeTreatment } from "./form";
import {
  chance,
  clamp,
  clamp01,
  clampMidi,
  gauss,
  pick,
  pitchClass,
  randomInt,
  range,
  weighted,
} from "../primitives";
import { MotifBank, lengthenTail, truncate, vary, type Motif } from "./motif";
import {
  chordPcs,
  midiToScaleIndex,
  scaleIndexToMidi,
  type Chord,
} from "./theory";

interface MelodyRequest {
  chord: Chord;
  scale: readonly number[];
  keyRootPc: number;
  /** Length of this bar, in beats. */
  barLength: number;
  /** Register centre for the melodic line. */
  centre: number;
  energy: number;
  /** 0..1 — how likely this section is to have a melody at all. */
  melodic: number;
  /** 0..1 user density control — thins or fills the line. */
  density: number;
  /** 0..1 user melody control — how much of the written line is actually played. */
  melody: number;
  isCadenceBar: boolean;
  isSectionStart: boolean;
  barInPhrase: number;
  phraseBars: number;
  /** Which principal theme this section is built on. */
  themeSlot: number;
  /** Whether to state that theme, develop it, or only hint at its head. */
  treatment: ThemeTreatment;
}

type Contour = "arch" | "rise" | "fall" | "wave";
type Doubling = "none" | "third" | "sixth";

interface PhrasePlan {
  motif: Motif;
  contour: Contour;
  /** How far the contour moves the register, in semitones. */
  spread: number;
  doubling: Doubling;
  /** True for a question, false for the answer that closes it. */
  antecedent: boolean;
  /** The whole phrase sits out, letting the accompaniment carry. */
  tacet: boolean;
  /** Scale degrees this phrase is displaced by, non-zero when it *sequences* the previous phrase a step or two away. */
  sequenceShift: number;
}

export class MelodyVoice {
  private readonly bank = new MotifBank();
  /** The piece's principal themes, kept for its whole duration so an idea can return long after it was first heard. */
  private principals = new Map<number, Motif>();
  private plan: PhrasePlan | null = null;
  private phraseIndex = 0;
  private lastMidi: number | null = null;
  /** The previous phrase's material, so the next one can sequence it. */
  private lastMotif: Motif | null = null;
  private lastSequenceShift = 0;
  /** Set when a strong-beat note was left unresolved, so the next note steps down. */
  private pendingResolution = false;
  /** How many phrases in a row the melody has sat out. */
  private consecutiveTacet = 0;

  render(req: MelodyRequest): PlannedNote[] {
    if (req.isSectionStart) {
      this.bank.refresh(2);
      this.plan = null;
      this.phraseIndex = 0;
      // Slot 2 is departure material and may turn over.
      if (req.themeSlot === 2 && chance(0.25)) this.principals.delete(2);
    }
    if (req.barInPhrase === 0 || this.plan === null) {
      this.plan = this.planPhrase(req);
      this.phraseIndex++;
    }
    const plan = this.plan;
    if (plan.tacet) return [];

    const motif = this.shapeForPosition(plan, req);
    const tones = chordPcs(req.chord, req.keyRootPc);
    const centre = req.centre + this.contourShift(plan, req);

    const notes = this.realise(motif, req, tones, centre, plan.sequenceShift);
    if (notes.length === 0) return notes;

    const isLastBar = req.barInPhrase >= req.phraseBars - 1;
    if (isLastBar) this.landCadence(notes, req, tones, !plan.antecedent);
    if (plan.doubling !== "none") this.addDoubling(notes, req, plan.doubling);

    return notes.sort((a, b) => a.beat - b.beat);
  }

  private planPhrase(req: MelodyRequest): PhrasePlan {
    // Silence is a compositional choice, so it lasts a whole phrase rather than flickering bar by bar.
    const presence = req.melodic * (0.55 + 0.45 * req.energy);
    // Only a melody turned right down lets the accompaniment carry two phrases running.
    const maxConsecutive = presence < 0.35 ? 2 : 1;
    // The 0.035 floor stops the formula reaching zero and never taking a breath.
    const tacetChance =
      Math.max(0.035, 0.6 - presence * 0.8) * (4 / Math.max(4, req.phraseBars));
    const tacet = this.consecutiveTacet < maxConsecutive && chance(tacetChance);
    this.consecutiveTacet = tacet ? this.consecutiveTacet + 1 : 0;

    const antecedent = this.phraseIndex % 2 === 0;
    const contour = weighted(
      ["arch", "rise", "fall", "wave"] as const,
      antecedent ? [3, 2.2, 0.9, 1.4] : [3, 0.9, 2.4, 1.4],
    );

    // Thirds and sixths thicken the line: an occasional colour, not a habit.
    const doubleChance = 0.05 + req.energy * 0.1;
    const doubling: Doubling = chance(doubleChance)
      ? weighted(["third", "sixth"] as const, [2.4, 1])
      : "none";

    // Capped at three degrees of accumulated shift so a run of sequences can't walk off the keyboard.
    const canSequence =
      this.lastMotif !== null && Math.abs(this.lastSequenceShift) < 3;
    const sequencing = canSequence && chance(0.3);
    const motif = sequencing
      ? (this.lastMotif as Motif)
      : this.themeForPhrase(req);
    const sequenceShift = sequencing
      ? this.lastSequenceShift + weighted([-2, -1, 1, 2], [1, 3, 3, 1])
      : 0;
    this.lastMotif = motif;
    this.lastSequenceShift = sequenceShift;

    return {
      motif,
      contour,
      // Modest: a wider swing forces octave folds and stops sounding playable.
      spread: 2 + req.energy * 3.5,
      doubling,
      antecedent,
      tacet,
      sequenceShift,
    };
  }

  /** The material this phrase is built from: usually the section's principal theme, occasionally something new. */
  private themeForPhrase(req: MelodyRequest): Motif {
    let principal = this.principals.get(req.themeSlot);
    if (!principal) {
      principal = this.bank.take(req.energy);
      this.principals.set(req.themeSlot, principal);
      // A theme is always stated plainly the first time it is heard.
      return principal;
    }

    if (!chance(0.78)) return this.bank.take(req.energy);

    switch (req.treatment) {
      case "state":
        return principal;
      case "develop":
        return vary(principal, req.energy);
      case "fragment":
        // Enough of the head to recognise, not enough to be the tune.
        return truncate(principal, randomInt(2, 3));
    }
  }

  /** Where in its register the line sits for this bar of the phrase. */
  private contourShift(plan: PhrasePlan, req: MelodyRequest): number {
    const span = Math.max(1, req.phraseBars - 1);
    const t = Math.min(1, req.barInPhrase / span);
    const s = plan.spread;
    switch (plan.contour) {
      case "arch":
        return -s * 0.35 + s * 1.25 * Math.sin(Math.PI * t);
      case "rise":
        return -s * 0.6 + s * 1.5 * t;
      case "fall":
        return s * 0.8 - s * 1.4 * t;
      case "wave":
        return s * 0.7 * Math.sin(2 * Math.PI * t);
    }
  }

  /** The a-a-b-a' shape of a four-bar phrase: state the motif, state it again, depart, then return to close. */
  private shapeForPosition(plan: PhrasePlan, req: MelodyRequest): Motif {
    const base = plan.motif;
    const last = req.barInPhrase >= req.phraseBars - 1;
    // An eight-bar phrase is two four-bar groups, so the shape repeats within each while only the final bar carries the phrase's cadence.
    const pos = req.barInPhrase % 4;

    if (last) {
      // Close on the motif itself, stretched out, not on a fresh idea.
      const closing = chance(0.7) ? base : vary(base, req.energy);
      return lengthenTail(closing, range(0.5, 1.75));
    }
    if (pos === 0) return base;
    if (pos === 1) {
      return chance(0.62) ? base : vary(base, req.energy);
    }
    // The middle of the phrase is where it may go somewhere else.
    const varied = vary(base, req.energy);
    return req.isCadenceBar ? lengthenTail(varied, range(0.4, 1.2)) : varied;
  }

  private realise(
    motif: Motif,
    req: MelodyRequest,
    tones: Set<number>,
    centre: number,
    sequenceShift: number,
  ): PlannedNote[] {
    const { scale, keyRootPc, barLength, energy } = req;

    // A late entry leaves room to breathe.
    let cursor = 0;
    if (req.barInPhrase === 0 && chance(0.34 - energy * 0.18)) {
      cursor = pick([0.5, 1, 1, 2]);
    }

    let index =
      midiToScaleIndex(scale, keyRootPc, this.chooseAnchor(tones, centre)) +
      sequenceShift;

    const out: PlannedNote[] = [];
    // Held past their nominal value so the tune sustains over the moving left hand rather than sounding like part of it.
    const legato = 1.15 + (1 - energy) * 0.75;
    // Sparse settings leave holes in the line that full settings fill.
    const restChance = Math.max(
      0,
      0.34 - req.melody * 0.28 - req.density * 0.06 - energy * 0.05,
    );

    // Rhythmic cells are written to fill four beats, so a cell that runs out with room to spare wraps rather than leaving a bar of three half empty.
    const cellLength = motif.steps.length;
    for (let i = 0; i < cellLength * 2; i++) {
      if (cursor >= barLength - 0.01) break;
      const k = i % cellLength;
      const dur = motif.rhythm[k] as number;

      // `steps[0]` is often zero, so reusing it on a wrap would repeat the same pitch instead of stepping onward.
      index +=
        i >= cellLength && k === 0
          ? weighted([-2, -1, 0, 1, 2], [1, 2.5, 1.5, 2.5, 1])
          : (motif.steps[k] as number);
      let midi = scaleIndexToMidi(scale, keyRootPc, index);

      // Fold back if the line has left its register.
      while (midi > centre + 14) {
        index -= scale.length;
        midi = scaleIndexToMidi(scale, keyRootPc, index);
      }
      while (midi < centre - 16) {
        index += scale.length;
        midi = scaleIndexToMidi(scale, keyRootPc, index);
      }

      const onStrongBeat = cursor % 2 < 0.01;
      const isChordTone = tones.has(pitchClass(midi));

      if (this.pendingResolution) {
        // Resolve the previous suspension onto the nearest chord tone.
        index = this.nearestChordIndex(scale, keyRootPc, index, tones);
        midi = scaleIndexToMidi(scale, keyRootPc, index);
        this.pendingResolution = false;
      } else if (onStrongBeat && !isChordTone) {
        if (chance(0.72)) {
          index = this.nearestChordIndex(scale, keyRootPc, index, tones);
          midi = scaleIndexToMidi(scale, keyRootPc, index);
        } else {
          // Keep the dissonance, but promise to resolve it next note.
          this.pendingResolution = true;
        }
      }

      const isLast = cursor + dur >= barLength - 0.01;
      if (!isLast && chance(restChance)) {
        cursor += dur; // a rest: the note is simply not played
        continue;
      }

      const accent = motif.accents[k] ?? 0.6;
      const height = clamp((midi - centre) / 14, -1, 1);
      // Tuned as a pair with the accompaniment's velocities: loudness follows velocity^1.6, so change one and change the other.
      const velocity = clamp01(
        0.21 +
          energy * 0.28 +
          accent * 0.2 +
          height * 0.05 +
          (onStrongBeat ? 0.05 : 0) +
          gauss(0, 0.035),
      );

      out.push({
        beat: cursor,
        midi: clampMidi(midi),
        durationBeats: Math.min(dur * legato, barLength - cursor + 2),
        velocity,
        role: "melody",
        // A hair behind the beat, reading as expression.
        timingOffsetMs: gauss(9, 7),
      });

      this.lastMidi = midi;
      cursor += dur;
    }

    return out;
  }

  /** Retarget a phrase's last note: a closing phrase falls to the tonic, an opening one stops on the dominant or supertonic and leaves the ear waiting. */
  private landCadence(
    notes: PlannedNote[],
    req: MelodyRequest,
    tones: Set<number>,
    closed: boolean,
  ): void {
    const last = notes.at(-1);
    if (!last) return;

    const root = req.keyRootPc;
    const scale = req.scale;
    const pcAt = (degree: number) => (root + (scale[degree] as number)) % 12;
    // Closed prefers tonic then third, open prefers dominant then supertonic.
    const wanted = closed ? [pcAt(0), pcAt(2)] : [pcAt(4), pcAt(1)];

    let best: number | null = null;
    let bestDistance = Infinity;
    for (const pc of wanted) {
      // ±5 semitones allows a step or small leap but rules out a jumped sixth.
      for (let midi = last.midi - 5; midi <= last.midi + 5; midi++) {
        if (pitchClass(midi) !== pc) continue;
        // Prefer a tone the current chord agrees with, and a small move.
        const penalty = tones.has(pc) ? 0 : 2.5;
        const distance =
          Math.abs(midi - last.midi) + penalty + wanted.indexOf(pc) * 1.5;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = midi;
        }
      }
    }
    if (best === null) return;

    last.midi = clampMidi(best);
    last.durationBeats = Math.max(
      last.durationBeats,
      req.barLength - last.beat + 1.2,
    );
    // Closing phrases settle, while opening ones stay more present.
    last.velocity = clamp01(last.velocity * (closed ? 0.86 : 0.95));
    this.lastMidi = last.midi;
    this.pendingResolution = false;
  }

  /** A companion line a diatonic third or sixth below. */
  private addDoubling(
    notes: PlannedNote[],
    req: MelodyRequest,
    doubling: Doubling,
  ): void {
    const offset = doubling === "third" ? -2 : -5;
    const companions: PlannedNote[] = [];

    for (const note of notes) {
      const index =
        midiToScaleIndex(req.scale, req.keyRootPc, note.midi) + offset;
      const midi = scaleIndexToMidi(req.scale, req.keyRootPc, index);
      // Below this the interval turns muddy rather than sweet.
      if (midi < 52) continue;
      companions.push({
        ...note,
        midi: clampMidi(midi),
        velocity: clamp01(note.velocity * 0.6),
        timingOffsetMs: (note.timingOffsetMs ?? 0) + gauss(0, 4),
      });
    }
    notes.push(...companions);
  }

  /** Enter on a chord tone, close to wherever the line left off. */
  private chooseAnchor(tones: Set<number>, centre: number): number {
    const from = this.lastMidi ?? centre;
    // Drift back toward centre rather than clinging to the previous note.
    const target = from * 0.65 + centre * 0.35;

    let best = Math.round(target);
    let bestScore = Infinity;
    for (let m = Math.round(centre) - 12; m <= Math.round(centre) + 12; m++) {
      if (!tones.has(pitchClass(m))) continue;
      const score = Math.abs(m - target) + Math.abs(m - centre) * 0.25;
      if (score < bestScore) {
        bestScore = score;
        best = m;
      }
    }
    return best;
  }

  private nearestChordIndex(
    scale: readonly number[],
    rootPc: number,
    index: number,
    tones: Set<number>,
  ): number {
    for (let d = 1; d <= 4; d++) {
      for (const dir of [-1, 1]) {
        const i = index + d * dir;
        const midi = scaleIndexToMidi(scale, rootPc, i);
        if (tones.has(pitchClass(midi))) return i;
      }
    }
    return index;
  }
}
