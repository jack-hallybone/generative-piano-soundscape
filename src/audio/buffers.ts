/** The generated buffers behind the weather: pure DSP, no node graph. */
import { chance, clamp, random, range } from "../primitives";

/** Share of drops landing on something that doesn't ring, tuned so spectral flatness matches rain recordings (0.4–0.7) rather than an all-resonant 0.09. */
const NON_RESONANT_SHARE = 0.85;

/** A seamless loop of rain, built from overlapping short decaying impacts. */
export function createRainBuffer(
  ctx: BaseAudioContext,
  seconds: number,
): AudioBuffer {
  const sr = ctx.sampleRate;
  const fade = Math.floor(sr * 0.35);
  const total = Math.floor(sr * seconds) + fade;

  const scratch: Float32Array[] = [
    new Float32Array(total),
    new Float32Array(total),
  ];
  // Dense enough per second to blur into a wash, sparse enough to still read as grains.
  const rate = 3800;
  const impacts = Math.floor((total / sr) * rate);
  const maxLife = Math.min(total - 1, Math.floor(sr * 0.06));

  for (let ch = 0; ch < 2; ch++) {
    const data = scratch[ch] as Float32Array;
    for (let i = 0; i < impacts; i++) {
      const at = Math.floor(range(0, total - maxLife - 1));
      // Drop size drives loudness, pitch and ring together, as fine spray is quiet, high and brief in reality.
      const size = Math.pow(random(), 2.2);
      // Loudness rises with size far less steeply than pitch falls with it: rain is loud because there is a *lot* of small rain.
      const amp =
        (0.3 + size * 0.8) * range(0.4, 1) * (chance(0.015) ? 3.2 : 1);
      const hz = clamp(
        range(0.45, 2.2) * 520 * Math.pow(11, 1 - size),
        150,
        11000,
      );
      // Low resonances ring longer, but only mildly, since a shorter ring means less energy to roll off the top.
      const decay =
        range(0.0008, 0.005) * (0.4 + size * 2.2) * Math.pow(2200 / hz, 0.25);

      if (chance(NON_RESONANT_SHARE)) {
        // A wet click with a colour but no pitch — the surface does not ring.
        const life = Math.min(maxLife, Math.ceil(decay * sr * 4));
        // The difference of two one-poles about an octave and a half apart, so energy doesn't pile below the drop the way a plain lowpass would.
        const hi = Math.exp((-2 * Math.PI * Math.min(hz, sr * 0.45)) / sr);
        const lo = Math.exp((-2 * Math.PI * (hz / 3)) / sr);
        const fall = Math.exp(-1 / (decay * sr));
        let a = 0;
        let b = 0;
        let env = amp * 3.4;
        for (let k = 0; k < life; k++) {
          const white = range(-1, 1);
          a = a * hi + white * (1 - hi);
          b = b * lo + white * (1 - lo);
          data[at + k] = (data[at + k] as number) + (a - b) * env;
          env *= fall;
        }
      } else {
        const omega = hz * 2 * Math.PI;
        const damp = Math.exp(-1 / (decay * sr));
        let zr = amp;
        let zi = 0;
        const cr = damp * Math.cos(omega / sr);
        const ci = damp * Math.sin(omega / sr);
        const life = Math.min(maxLife, Math.ceil(decay * sr * 6));
        for (let k = 0; k < life; k++) {
          data[at + k] = (data[at + k] as number) + zi;
          const nr = zr * cr - zi * ci;
          zi = zr * ci + zi * cr;
          zr = nr;
        }
      }
    }
  }

  return sealLoop(ctx, scratch, total, fade);
}

/** Brown-ish noise for the low layers: a leaky integration of white noise (~−6 dB/octave) that stays loopable where a true random walk would wander off. */
export function createNoiseBuffer(
  ctx: BaseAudioContext,
  seconds: number,
): AudioBuffer {
  const sr = ctx.sampleRate;
  const fade = Math.floor(sr * 0.5);
  const total = Math.floor(sr * seconds) + fade;

  const scratch: Float32Array[] = [
    new Float32Array(total),
    new Float32Array(total),
  ];

  // The sub-bass walk is shared between channels (unlike the low-mid one) because distant weather arrives as a plane wave with no stereo information.
  let slow = 0;
  const common = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    slow = slow * 0.9975 + range(-1, 1) * 0.0025;
    common[i] = slow * 9;
  }

  for (let ch = 0; ch < 2; ch++) {
    const data = scratch[ch] as Float32Array;
    let fast = 0;
    for (let i = 0; i < total; i++) {
      fast = fast * 0.96 + range(-1, 1) * 0.04;
      data[i] = (common[i] as number) + fast * 1.2;
    }
  }

  return sealLoop(ctx, scratch, total, fade);
}

/** Trim the overrun off a scratch buffer and crossfade it back over the opening, so it can be looped without a click, then peak-normalise. */
function sealLoop(
  ctx: BaseAudioContext,
  scratch: Float32Array[],
  total: number,
  fade: number,
): AudioBuffer {
  const length = total - fade;
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const src = scratch[ch] as Float32Array;
    const out = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) out[i] = src[i] as number;
    // Equal-power: a linear crossfade dips in the middle here.
    for (let i = 0; i < fade; i++) {
      const t = (i / fade) * (Math.PI / 2);
      out[i] =
        (out[i] as number) * Math.sin(t) +
        (src[length + i] as number) * Math.cos(t);
    }
  }

  peakNormalise(buffer, 0.9);
  return buffer;
}

/** Scale a buffer so its loudest sample sits at `target`. */
export function peakNormalise(buffer: AudioBuffer, target: number): void {
  let peak = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < d.length; i++) {
      const a = Math.abs(d[i] as number);
      if (a > peak) peak = a;
    }
  }
  if (peak <= 0) return;
  const scale = target / peak;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < d.length; i++) d[i] = (d[i] as number) * scale;
  }
}
