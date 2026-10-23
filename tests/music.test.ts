/** Invariants that would ship silently in every performance, since the stream is unseeded and there is no take to compare a wrong note against. To check a music/ or audio/ change is behaviour-preserving, replace Math.random at module scope with a fixed stream and compare a digest of the output before and after. */
import { describe, expect, it } from "vitest";
import { PianoComposer } from "../src/music/composer";
import {
  DEFAULT_SETTINGS,
  MODE_IDS,
  type Bar,
  type Settings,
} from "../src/types";
import { MODES, buildChord } from "../src/music/theory";
import { buildWidePool } from "../src/music/accompaniment";
import { voiceChord } from "../src/music/voicing";
import { bandsFor, inharmonicity } from "../src/audio/strings";
import { MAX_MIDI, MIN_MIDI, weighted } from "../src/primitives";

const run = (settings: Partial<Settings>, bars: number): Bar[] => {
  const composer = new PianoComposer({ ...DEFAULT_SETTINGS, ...settings });
  return Array.from({ length: bars }, () => composer.nextBar());
};

describe("the notes it writes", () => {
  it("keeps every note inside the scale the bar reports", () => {
    // Guards against lifting a low note by clamping it (`Math.max`) instead of transposing it by octaves, which would put the right register at the wrong pitch class.
    const variants: Partial<Settings>[] = [
      {},
      { density: 0, pace: 0, melody: 0 },
      { density: 1, pace: 1, melody: 1 },
      { driftKey: false, rootPc: 3, mode: "phrygian" },
      { driftKey: false, rootPc: 11, mode: "lydian" },
    ];
    for (const variant of variants) {
      for (const bar of run(variant, 300)) {
        const pcs = new Set(bar.scalePcs);
        expect(pcs.size).toBe(7);
        for (const note of bar.notes) {
          expect(
            pcs.has(((note.midi % 12) + 12) % 12),
            `${note.midi} (${note.role}) is outside ${bar.chordLabel} in ${bar.keyLabel}`,
          ).toBe(true);
        }
      }
    }
  });

  it("never builds a chord with a semitone inside it", () => {
    // A chord holding two notes a semitone apart is a wrong note however diatonic both of them are.
    const colours = [
      "triad",
      "seventh",
      "ninth",
      "sixth",
      "sus2",
      "sus4",
    ] as const;
    for (const mode of MODE_IDS) {
      for (let degree = 0; degree < 7; degree++) {
        for (const colour of colours) {
          const chord = buildChord(MODES[mode], 0, degree, colour);
          expect(chord.tones.length).toBeGreaterThanOrEqual(3);
          for (let i = 1; i < chord.tones.length; i++) {
            expect(
              (chord.tones[i] as number) - (chord.tones[i - 1] as number),
              `${mode} degree ${degree} ${colour} -> ${chord.label} [${chord.tones.join(",")}]`,
            ).toBeGreaterThan(1);
          }
        }
      }
    }
  });

  it("never plays the same piece twice", () => {
    // With no seed, two composers built from identical settings must diverge.
    expect(JSON.stringify(run({}, 60))).not.toBe(JSON.stringify(run({}, 60)));
  });
});

describe("degenerate input", () => {
  // A hang inside the scheduler's every-50ms tick would freeze the tab, so the property here is termination, not musicality.
  it("terminates on a chord with nothing to build a pool from", () => {
    expect(buildWidePool(40, [], 16)).toEqual([40]);
    expect(buildWidePool(40, [4], 0)).toEqual([40]);
    expect(buildWidePool(40, [4], 1).length).toBeGreaterThan(0);
  });

  it("stays on the keyboard at both extremes of it", () => {
    for (const centre of [MIN_MIDI - 24, MIN_MIDI, MAX_MIDI, MAX_MIDI + 24]) {
      const notes = voiceChord({
        chord: buildChord(MODES.ionian, 0, 2, "sixth"),
        keyRootPc: 0,
        centre,
        size: 4,
        prev: null,
      });
      expect(notes.length).toBeGreaterThan(0);
      for (const n of notes) {
        expect(n, `centre ${centre} produced ${n}`).toBeGreaterThanOrEqual(
          MIN_MIDI,
        );
        expect(n, `centre ${centre} produced ${n}`).toBeLessThanOrEqual(
          MAX_MIDI,
        );
      }
    }
  });

  it("bands absurd MIDI without looping or emitting nothing", () => {
    for (const midi of [-40, 0, MIN_MIDI, 60, MAX_MIDI, 200]) {
      const bands = bandsFor(inharmonicity(midi), 44);
      expect(bands.length, `midi ${midi}`).toBeGreaterThan(0);
      expect((bands[0] as [number, number])[0]).toBe(1);
      for (const [lo, hi] of bands) expect(hi).toBeGreaterThanOrEqual(lo);
    }
  });

  it("returns something from a weight table that is all zero, and never a zero-weight item", () => {
    // A degenerate weight (harmony.ts's transition rows hold zeros) must be inert rather than merely unlikely.
    expect(weighted(["a", "b", "c"], [0, 0, 0])).toBe("c");
    expect(weighted(["a", "b", "c"], [-1, -2, 0])).toBe("c");
    for (let i = 0; i < 2000; i++)
      expect(weighted(["no", "yes", "never"], [0, 5, -3])).toBe("yes");
    expect(() => weighted([], [])).toThrow();
  });
});
