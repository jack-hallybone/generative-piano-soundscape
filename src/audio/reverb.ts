/** Impulse responses from shaped noise, not a shipped multi-megabyte WAV — early reflections plus a diffuse tail whose highs die faster than its lows, which is what the ear uses to judge room size. */
import { range } from "../primitives";
import { peakNormalise } from "./buffers";
import { inharmonicity, stretchCents } from "./strings";

interface ImpulseOptions {
  /** Total length of the tail in seconds. */
  seconds?: number;
  /** Higher is a faster, tighter decay. */
  decay?: number;
  /** Gap before the diffuse tail starts, in seconds. Reads as distance. */
  preDelay?: number;
  /** 0..1 — how much top end survives into the tail. */
  brightness?: number;
}

export function createImpulseResponse(
  ctx: BaseAudioContext,
  opts: ImpulseOptions = {},
): AudioBuffer {
  const {
    seconds = 3.4,
    decay = 3.1,
    preDelay = 0.018,
    brightness = 0.5,
  } = opts;

  const sr = ctx.sampleRate;
  const length = Math.max(1, Math.floor(sr * seconds));
  const buffer = ctx.createBuffer(2, length, sr);

  const preDelaySamples = Math.floor(preDelay * sr);

  // Discrete early reflections: these make the space read as a room rather than a wash.
  const earlyTaps: { at: number; gain: number }[] = [];
  for (let i = 0; i < 9; i++) {
    const at = Math.floor(sr * range(0.006, 0.085));
    earlyTaps.push({ at, gain: range(0.18, 0.6) * Math.pow(0.82, i) });
  }

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);

    // One-pole low-pass whose coefficient falls as the tail progresses, so the reverb darkens as it dies, the way real rooms do.
    let lp = 0;
    // A second, slower pole keeps the very end of the tail from sounding hissy.
    let lp2 = 0;

    for (let i = 0; i < length; i++) {
      const t = i / length;
      if (i < preDelaySamples) {
        data[i] = 0;
        continue;
      }

      const white = range(-1, 1);
      const cutoff = (0.22 + brightness * 0.5) * (1 - t) ** 1.7 + 0.02;
      lp += cutoff * (white - lp);
      lp2 += 0.55 * (lp - lp2);

      // The taper is so the tail reaches exact silence, not a discontinuity.
      const env = Math.exp(-decay * t) * (1 - t) ** 1.5;
      data[i] = lp2 * env;
    }

    for (const tap of earlyTaps) {
      // Offset the right channel's taps in time rather than inverting them: inverted early reflections cancel to near-silence in mono.
      const at =
        tap.at + preDelaySamples + (ch === 1 ? Math.floor(sr * 0.0031) : 0);
      if (at < length) {
        data[at] = (data[at] as number) + tap.gain * (ch === 0 ? 1 : 0.88);
      }
    }
  }

  peakNormalise(buffer, 0.92);
  return buffer;
}

/** The gain a `ConvolverNode` with `normalize = true` applies to `buffer`, as the Web Audio spec defines it, so impulses can be mixed into one buffer and still land where they did on their own convolvers. */
export function convolverNormalisation(buffer: AudioBuffer): number {
  const GAIN_CALIBRATION = 0.00125;
  const GAIN_CALIBRATION_SAMPLE_RATE = 44100;
  const MIN_POWER = 0.000125;
  let sum = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < d.length; i++) sum += (d[i] as number) ** 2;
  }
  let power = Math.sqrt(sum / (buffer.numberOfChannels * buffer.length));
  if (!Number.isFinite(power) || power < MIN_POWER) power = MIN_POWER;
  return (
    (GAIN_CALIBRATION / power) *
    (GAIN_CALIBRATION_SAMPLE_RATE / buffer.sampleRate)
  );
}

/** Several impulses summed into one stereo buffer, each normalised as its own convolver would have been and then weighted; for a `ConvolverNode` with `normalize = false`. One convolver costs the same whatever it holds, so this halves the reverb's CPU against running each impulse on its own node. */
export function mixImpulses(
  ctx: BaseAudioContext,
  parts: readonly { buffer: AudioBuffer; weight: number }[],
): AudioBuffer {
  const length = Math.max(1, ...parts.map((p) => p.buffer.length));
  const out = ctx.createBuffer(2, length, ctx.sampleRate);
  for (const { buffer, weight } of parts) {
    const scale = convolverNormalisation(buffer) * weight;
    for (let ch = 0; ch < 2; ch++) {
      const src = buffer.getChannelData(
        Math.min(ch, buffer.numberOfChannels - 1),
      );
      const dst = out.getChannelData(ch);
      for (let i = 0; i < src.length; i++)
        dst[i] = (dst[i] as number) + (src[i] as number) * scale;
    }
  }
  return out;
}

/** A short, dark impulse standing in for the piano's own soundboard — the box the strings are bolted to, not the room it sits in. */
export function createBodyResponse(ctx: BaseAudioContext): AudioBuffer {
  return createImpulseResponse(ctx, {
    seconds: 0.34,
    decay: 7.5,
    preDelay: 0,
    brightness: 0.3,
  });
}

/** The small room the instrument stands in, distinct from the hall on the reverb control, so "dry" means close-mic'd rather than anechoic. */
export function createRoomResponse(ctx: BaseAudioContext): AudioBuffer {
  return createImpulseResponse(ctx, {
    seconds: 0.55,
    decay: 6.2,
    preDelay: 0.004,
    brightness: 0.42,
  });
}

/** Sympathetic resonance under the pedal, modelled as convolution not a feedback delay network — Web Audio's 128-sample minimum loop delay would floor the lowest resonance around 344 Hz. */
export function createStringResonanceResponse(
  ctx: BaseAudioContext,
  seconds = 2.2,
): AudioBuffer {
  const sr = ctx.sampleRate;
  const length = Math.max(1, Math.floor(sr * seconds));
  const buffer = ctx.createBuffer(2, length, sr);
  const nyquist = sr * 0.45;

  // A whole tone apart rather than every semitone: neighbouring resonances overlap enough to cover the gaps, at half the build cost.
  const LOW_MIDI = 33;
  const HIGH_MIDI = 96;
  const PARTIALS = 3;

  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  for (let midi = LOW_MIDI; midi <= HIGH_MIDI; midi += 2) {
    // Tuned the same way the struck strings are — at equal temperament this bank would sit up to a quarter-semitone off at the keyboard's ends and fail to resonate.
    const f0 = 440 * Math.pow(2, (midi - 69) / 12 + stretchCents(midi) / 1200);
    // The same stiffness model the synthesised strings use.
    const B = inharmonicity(midi);
    // Long strings ring longer, exactly as they do when struck.
    const tau0 = 0.55 + 3.4 * Math.exp(-(midi - LOW_MIDI) / 26);
    // Quieter toward the top: little treble strings couple weakly.
    const weight = 0.9 * Math.exp(-Math.max(0, midi - 60) / 34);

    for (let n = 1; n <= PARTIALS; n++) {
      const freq = f0 * n * Math.sqrt(1 + B * n * n);
      if (freq >= nyquist) break;

      const amp = (weight / Math.pow(n, 1.3)) * range(0.75, 1.25);
      const tau = tau0 / (1 + (n - 1) * 0.85);
      const omega = (2 * Math.PI * freq) / sr;
      const decay = Math.exp(-1 / (tau * sr));

      // A damped sinusoid by complex recurrence — z *= r·e^(iw) each step — rather than Math.sin per sample, keeping this buildable at load.
      const cr = decay * Math.cos(omega);
      const ci = decay * Math.sin(omega);
      // Random start phase, so the partials don't all peak together into a click at t=0.
      const phase = range(0, Math.PI * 2);
      // Slightly different amplitude per channel: real strings are not centred.
      const spreadL = range(0.78, 1.22);
      const spreadR = range(0.78, 1.22);
      let zr = amp * Math.cos(phase);
      let zi = amp * Math.sin(phase);

      for (let i = 0; i < length; i++) {
        left[i] = (left[i] as number) + zi * spreadL;
        right[i] = (right[i] as number) + zi * spreadR;
        const nr = zr * cr - zi * ci;
        zi = zr * ci + zi * cr;
        zr = nr;
      }
    }
  }

  // The fade-in keeps the impulse free of a copy of the dry signal at t=0.
  const fadeIn = Math.max(1, Math.floor(sr * 0.012));
  const fadeOut = Math.max(1, Math.floor(sr * 0.15));
  for (let i = 0; i < length; i++) {
    let g = 1;
    if (i < fadeIn) g = i / fadeIn;
    // Count from the last sample, not from the length, so the tail lands on exactly zero rather than one step short of it.
    const fromEnd = length - 1 - i;
    if (fromEnd < fadeOut) g *= fromEnd / fadeOut;
    left[i] = (left[i] as number) * g;
    right[i] = (right[i] as number) * g;
  }

  peakNormalise(buffer, 0.92);
  return buffer;
}
