/** Settings validation, share fragments, and the Random settings button. */
import { MODE_IDS, type ModeId, type Settings } from "./types";
import { clamp01, pick, pitchClass, randomInt, range } from "./primitives";

/** Every normalised range control in the UI. */
export const SETTING_SLIDERS = [
  "pace",
  "density",
  "melody",
  "tone",
  "reverb",
  "storm",
  "rain",
  "volume",
] as const;
export type SettingSliderKey = (typeof SETTING_SLIDERS)[number];

/** Never leaves this browser: opening a link must not raise anyone's volume, or the rain's. */
export const LOCAL_SLIDERS = ["rain", "volume"] as const;
type LocalSliderKey = (typeof LOCAL_SLIDERS)[number];
export type SharedSliderKey = Exclude<SettingSliderKey, LocalSliderKey>;

/** Derived, so a slider added to the model is shared unless it is named local. */
export const SHARED_SLIDERS: readonly SharedSliderKey[] =
  SETTING_SLIDERS.filter(
    (key): key is SharedSliderKey =>
      !(LOCAL_SLIDERS as readonly string[]).includes(key),
  );

/** The fragment is a stranger's; the app's own is at most 100 characters. */
const MAX_SETTINGS_CHARS = 2048;

/** Flats, not sharps, because `URLSearchParams` percent-encodes `#` (`A#` would travel as `A%23`). */
const ROOT_NAMES = [
  "C",
  "Db",
  "D",
  "Eb",
  "E",
  "F",
  "Gb",
  "G",
  "Ab",
  "A",
  "Bb",
  "B",
] as const;

/** The seven letters, which is what an accidental is applied to. */
const NATURAL_PCS: Record<string, number> = {
  c: 0,
  d: 2,
  e: 4,
  f: 5,
  g: 7,
  a: 9,
  b: 11,
};

/** How far each accepted accidental moves the letter it follows. */
const ACCIDENTALS: Record<string, number> = {
  "#": 1,
  "♯": 1,
  b: -1,
  "♭": -1,
};

export function formatRootName(pc: number): string {
  return ROOT_NAMES[pitchClass(pc)] as string;
}

/** A root as a link may spell it — a note name or the bare integer older links carry — derived from letter plus accidental so every spelling reads back. */
export function parseRootName(raw: string | null): number | null {
  if (raw === null) return null;
  const value = raw.trim();
  const decimal = decimalParam(value);
  if (decimal !== null) return pitchClass(decimal);
  const match = /^([A-Ga-g])([#♯b♭]?)$/u.exec(value);
  if (!match) return null;
  const letter = NATURAL_PCS[(match[1] as string).toLowerCase()] as number;
  const accidental =
    match[2] === "" ? 0 : (ACCIDENTALS[match[2] as string] as number);
  return pitchClass(letter + accidental);
}

/** Parses only explicitly valid, shareable settings from a URL fragment; anything that fails its check is absent rather than a default written over. */
export function parseSharedSettings(fragment: string): Partial<Settings> {
  if (fragment.length > MAX_SETTINGS_CHARS) return {};
  const params = new URLSearchParams(fragment.replace(/^#/, ""));
  const parsed: Partial<Settings> = {};

  for (const key of SHARED_SLIDERS) {
    const value = decimalParam(params.get(key));
    if (value !== null) parsed[key] = clamp01(value);
  }

  const root = parseRootName(params.get("root"));
  if (root !== null) parsed.rootPc = root;

  const mode = params.get("mode");
  if (mode && (MODE_IDS as readonly string[]).includes(mode))
    parsed.mode = mode as ModeId;

  const drift = params.get("drift");
  if (drift === "0" || drift === "1") parsed.driftKey = drift === "1";

  return parsed;
}

/** Accept ordinary decimal notation, not coercions such as an empty string or hex. */
function decimalParam(raw: string | null): number | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value))
    return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Serialise the musical settings only. The listener's volume stays private. */
export function sharedSettingsFragment(settings: Settings): string {
  const params = new URLSearchParams();
  for (const key of SHARED_SLIDERS) params.set(key, settings[key].toFixed(2));
  params.set("root", formatRootName(settings.rootPc));
  params.set("mode", settings.mode);
  params.set("drift", settings.driftKey ? "1" : "0");
  return `#${params.toString()}`;
}

interface ShareAddress {
  protocol: string;
  href: string;
}

/** Build clipboard text without ever disclosing an absolute file:// path. */
export function sharedSettingsLink(
  fragment: string,
  address: ShareAddress,
): string {
  if (address.protocol !== "http:" && address.protocol !== "https:")
    return fragment;
  const url = new URL(address.href);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = fragment;
  return url.href;
}

type VibeKey = SharedSliderKey;

/** Where the randomiser may land each control; everything outside these is still reachable by hand. */
const RANGES: Record<VibeKey, readonly [number, number]> = {
  // Below about 0.05 it stops feeling like a pulse; above 0.6 it stops being this kind of music.
  pace: [0.05, 0.6],
  // Sparse is a legitimate mood. Completely empty is not.
  density: [0.2, 0.85],
  // The tune has to be present enough to be a tune.
  melody: [0.35, 0.9],
  // Fully closed is a felt-muted practice piano; fully open is glassy in this pedalled texture.
  tone: [0.12, 0.7],
  // Some hall is always better than none here.
  reverb: [0.3, 0.95],
  // The one control allowed to reach silence, since clear nights are a vibe too.
  storm: [0, 0.9],
};

/** A new set of settings, keeping the listener's volume and their choice about whether the key wanders. */
export function randomSettings(current: Settings): Settings {
  const next: Settings = { ...current };
  for (const key of Object.keys(RANGES) as VibeKey[]) {
    const [lo, hi] = RANGES[key];
    // Two decimal places matches the sliders' own resolution.
    next[key] = Number(range(lo, hi).toFixed(2));
  }
  next.rootPc = randomInt(0, 11);
  next.mode = pick(MODE_IDS);
  return next;
}
