/** The volume boundary, the randomiser's floor, and the fragment grammar. */
import { describe, expect, it } from "vitest";
import {
  LOCAL_SLIDERS,
  SHARED_SLIDERS,
  parseRootName,
  parseSharedSettings,
  randomSettings,
  sharedSettingsFragment,
} from "../src/settings";
import { DEFAULT_SETTINGS, MODE_IDS } from "../src/types";
import { pcName } from "../src/music/theory";

describe("the volume boundary", () => {
  it("holds in both directions, over a set that is derived rather than listed", () => {
    // A link must not be able to raise a listener's output level, and walking the derived `SHARED_SLIDERS` rather than a fixed list covers whatever is named local tomorrow too.
    const fragment = sharedSettingsFragment(DEFAULT_SETTINGS);
    const shared = parseSharedSettings(
      `#pace=0.42&root=Eb&mode=dorian&drift=0&` +
        [...LOCAL_SLIDERS, ...SHARED_SLIDERS]
          .map((key) => `${key}=1`)
          .join("&"),
    );
    // Both lists must be non-empty, or one half of this case would pass vacuously.
    expect(LOCAL_SLIDERS.length).toBeGreaterThan(0);
    expect(SHARED_SLIDERS.length).toBeGreaterThan(0);
    for (const key of LOCAL_SLIDERS) {
      expect(fragment, key).not.toContain(`${key}=`);
      // Absent, not merely ignored, so nothing overwrites the default it is spread over.
      expect(shared, key).not.toHaveProperty(key);
    }
    // The derived remainder travels in both directions.
    for (const key of SHARED_SLIDERS) {
      expect(fragment, key).toContain(`${key}=`);
      expect(shared, key).toHaveProperty(key);
    }
    expect(shared.rootPc).toBe(3);
  });
});

describe("Random settings", () => {
  it("never rolls a piece that cannot be heard, and never touches volume", () => {
    // Curated ranges keep the button from ever handing back silence or an inaudible piano, and volume is left alone because randomising someone's output level is a way to hurt them.
    for (let i = 0; i < 500; i++) {
      const from = {
        ...DEFAULT_SETTINGS,
        volume: i / 500,
        driftKey: i % 2 === 0,
      };
      const s = randomSettings(from);
      expect(s.volume).toBe(from.volume);
      expect(s.driftKey).toBe(from.driftKey);
      expect(s.melody).toBeGreaterThan(0.3);
      expect(s.density).toBeGreaterThan(0.15);
      expect(s.pace).toBeGreaterThan(0.02);
      expect(s.tone).toBeGreaterThan(0.1);
      // Weather may drop to nothing, but never past the range its levels were measured over.
      expect(s.storm).toBeLessThanOrEqual(0.9);
      expect(Number.isInteger(s.rootPc)).toBe(true);
      expect(MODE_IDS).toContain(s.mode);
    }
  });
});

describe("the fragment grammar", () => {
  it("emits nothing a URL has to escape, and reads back every spelling", () => {
    // `URLSearchParams` percent-encodes `#`, so an emitted `A#` would travel unreadably as `A%23` — the assertion is the absence of `%`, not a table of spellings.
    for (let pc = 0; pc < 12; pc++) {
      for (const mode of MODE_IDS) {
        const fragment = sharedSettingsFragment({
          ...DEFAULT_SETTINGS,
          rootPc: pc,
          mode,
          driftKey: false,
        });
        expect(fragment, fragment).not.toMatch(/%/u);
        expect(fragment, fragment).toMatch(/^#[ -~]+$/u);
        expect(parseSharedSettings(fragment).rootPc, fragment).toBe(pc);
      }
      // The bare integers older bookmarks carry, wrapped like anything else.
      expect(parseRootName(String(pc))).toBe(pc);
      // A listener who reads `F♯` off the panel's dropdown and types it into a link must land on the key the dropdown offered.
      expect(parseRootName(pcName(pc)), pcName(pc)).toBe(pc);
    }
    for (const [text, pc] of Object.entries({
      "C#": 1,
      "D#": 3,
      "F#": 6,
      "G#": 8,
      "A#": 10,
      "D♭": 1,
      "E♭": 3,
      "G♭": 6,
      "A♭": 8,
      "B♭": 10,
      "C♯": 1,
      "D♯": 3,
      "F♯": 6,
      "G♯": 8,
      "A♯": 10,
      Cb: 11,
      "B#": 0,
      "E#": 5,
      Fb: 4,
      eb: 3,
      "f#": 6,
      a: 9,
    }))
      expect(parseRootName(text), text).toBe(pc);
    expect(parseSharedSettings("#root=13").rootPc).toBe(1);
    expect(parseSharedSettings("#root=-1").rootPc).toBe(11);
  });

  it("refuses everything a link should not be able to say", () => {
    // `Number(value)` accepts `""`, `"0x10"` and `"Infinity"`, which is why parsing goes through a decimal grammar instead.
    expect(
      parseSharedSettings(
        "#pace=&density=Infinity&melody=0x10&tone=-1&reverb=2&root=&drift=no&mode=evil",
      ),
    ).toEqual({ tone: 0, reverb: 1 });
    expect(parseSharedSettings(`#pace=0.5${"0".repeat(4000)}`)).toEqual({});
    const polluted = parseSharedSettings(
      "#__proto__=polluted&constructor=polluted&tone=0.4",
    );
    expect(polluted).toEqual({ tone: 0.4 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect({ ...DEFAULT_SETTINGS, ...polluted }.volume).toBe(1);
  });
});
