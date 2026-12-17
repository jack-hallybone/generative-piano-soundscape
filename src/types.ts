/** Shared contract between the composer, the audio engines and the UI: beats upstream of the composer, `NoteEvent`s scheduled against `AudioContext.currentTime` downstream. */

export type VoiceRole = "melody" | "harmony" | "bass";

/** A note the composer intends to play, positioned in musical time. */
export interface PlannedNote {
  /** Beat position relative to the start of the bar that produced it. */
  beat: number;
  /** MIDI note number. Piano range is 21..108. */
  midi: number;
  /** How long the damper stays off the string, in beats. */
  durationBeats: number;
  /** 0..1. Maps to both loudness and timbre — soft notes are darker. */
  velocity: number;
  role: VoiceRole;
  /** Humanising micro-timing in milliseconds, applied on top of the beat grid so it survives tempo changes unscaled. */
  timingOffsetMs?: number;
}

/** One bar of generated music. The scheduler converts these to absolute time. */
export interface Bar {
  /** Length of this bar in beats. Meter can change between bars. */
  lengthBeats: number;
  /** Target tempo for this bar. Rubato is expressed as bar-to-bar drift. */
  tempoBpm: number;
  notes: PlannedNote[];
  /** Human-readable labels for the harmony this bar is built on. */
  chordLabel: string;
  keyLabel: string;
  /** The pitch classes in play for this bar — the key's scale, bent for a borrowed chord — that every note in `notes` belongs to. */
  scalePcs: number[];
}

/** A note handed to an audio engine, positioned in absolute AudioContext time. */
export interface NoteEvent {
  midi: number;
  /** Absolute `AudioContext.currentTime` seconds at which the hammer strikes. */
  time: number;
  /** Seconds until the damper falls. Pedalling is already baked in. */
  duration: number;
  velocity: number;
  role: VoiceRole;
}

/** A playable piano, safe to `play()` with near-future times and never throwing on out-of-range input — clamp instead. */
export interface PianoEngine {
  /** Connect this to the master chain. */
  readonly output: AudioNode;
  play(note: NoteEvent): void;
  /** The instrument's whole voice, 0..1, felt-muted and dry through to lid-open and ringing — one number, because a real piano has one. */
  setTone(tone: number): void;
  /** Release everything currently ringing. */
  stopAll(when?: number): void;
  dispose(): void;
}

/** The source of truth for the modes; `ModeId` is derived from it. */
export const MODE_IDS = [
  "ionian",
  "dorian",
  "phrygian",
  "lydian",
  "mixolydian",
  "aeolian",
] as const;

export type ModeId = (typeof MODE_IDS)[number];

/** User-facing settings. All continuous controls are normalised 0..1. */
export interface Settings {
  /** 0..1 — slow and spacious through to flowing. */
  pace: number;
  /** 0..1 — how many notes are sounding at once in the accompaniment. */
  density: number;
  /** 0..1 — how present and how busy the tune on top is. */
  melody: number;
  /** 0..1 — the instrument's voice, felt-muted and dry through to open and ringing. */
  tone: number;
  /** 0..1 — reverb send. */
  reverb: number;
  /** 0..1 — rain, wind and distant thunder behind the piano: how heavy the weather is. */
  storm: number;
  /** 0..1 — how loud the weather sits against the piano, whatever its weight; 0.5 is the calibrated balance. */
  rain: number;
  /** 0..1 — master output level. */
  volume: number;
  /** When true the piece drifts through keys on its own. */
  driftKey: boolean;
  /** Used when `driftKey` is false. */
  rootPc: number;
  mode: ModeId;
}

/** The generative core. Stateful: each call to `nextBar` advances the piece. */
export interface Composer {
  nextBar(): Bar;
  /** Live-updates settings that can change without restarting the piece. */
  updateSettings(settings: Settings): void;
}

/** Chosen by listening, not neutral middles: slow, dark, low, spacious, in A aeolian, with weather, at full volume. */
export const DEFAULT_SETTINGS: Settings = {
  pace: 0.26,
  density: 0.45,
  melody: 0.6,
  tone: 0.3,
  reverb: 0.78,
  storm: 0.29,
  rain: 0.5,
  volume: 1,
  driftKey: true,
  rootPc: 9,
  mode: "aeolian",
};
