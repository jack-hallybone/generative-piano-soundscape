/** The DSP properties whose failure is a hearing-safety issue or an audible defect invisible from reading the code. */
import { describe, expect, it } from "vitest";
import { softClipCurve } from "../src/audio/master";
import {
  convolverNormalisation,
  createStringResonanceResponse,
  mixImpulses,
} from "../src/audio/reverb";
import { relativeLevel } from "../src/audio/storm";
import { createNoiseBuffer } from "../src/audio/buffers";

/** A `BaseAudioContext` with just enough of it to build buffers. */
const fakeContext = (sampleRate = 22050): BaseAudioContext =>
  ({
    sampleRate,
    createBuffer(channels: number, length: number, rate: number) {
      const data = Array.from(
        { length: channels },
        () => new Float32Array(length),
      );
      return {
        numberOfChannels: channels,
        length,
        sampleRate: rate,
        getChannelData: (ch: number) => data[ch] as Float32Array,
      } as unknown as AudioBuffer;
    },
  }) as unknown as BaseAudioContext;

const rmsSlice = (buffer: AudioBuffer, from: number, to: number): number => {
  const d = buffer.getChannelData(0);
  const a = Math.floor(d.length * from);
  const b = Math.floor(d.length * to);
  let acc = 0;
  for (let i = a; i < b; i++) acc += (d[i] as number) ** 2;
  return Math.sqrt(acc / Math.max(1, b - a));
};

describe("the soft clipper", () => {
  const curve = softClipCurve();

  it("saturates rather than folding, and adds no even harmonics", () => {
    // Guards against a fold-back curve, which also bounds the output but grossly distorts every loud chord, and an even-order curve, which offsets the master bus with DC.
    for (const v of curve) {
      expect(Number.isFinite(v)).toBe(true);
      expect(Math.abs(v)).toBeLessThanOrEqual(1);
    }
    for (let i = 1; i < curve.length; i++)
      expect(curve[i] as number).toBeGreaterThan(curve[i - 1] as number);
    for (let i = 0; i < curve.length / 2; i++)
      expect(curve[i] as number).toBeCloseTo(-(curve.at(-1 - i) as number), 6);
  });
});

describe("the string resonance impulse", () => {
  it("decays monotonically — the recurrence must not be able to run away", () => {
    // If the damping factor were ever above one, the repeated multiplication that generates these partials would grow without bound.
    const ir = createStringResonanceResponse(fakeContext(), 1.5);
    const windows = [0, 0.2, 0.4, 0.6, 0.8].map((from) =>
      rmsSlice(ir, from, from + 0.2),
    );
    for (let i = 1; i < windows.length; i++)
      expect(windows[i] as number).toBeLessThan(windows[i - 1] as number);
  });
});

describe("the weather's sub-bass", () => {
  it("is shared between the channels, so it survives a mono fold", () => {
    // Distant weather carries no stereo information, so an unshared low band would collapse it to a point between the speakers on a mono device.
    const buffer = createNoiseBuffer(fakeContext(), 2);
    const l = buffer.getChannelData(0);
    const r = buffer.getChannelData(1);

    // A one-pole filter at the storm graph's own 180 Hz crossover; a lower cutoff would leave too much shared bass in the "high" half to prove anything.
    const lowpass = (d: Float32Array): Float32Array => {
      const out = new Float32Array(d.length);
      const k = 1 - (2 * Math.PI * 180) / 22050;
      let y = 0;
      for (let i = 0; i < d.length; i++) {
        y = y * k + (d[i] as number) * (1 - k);
        out[i] = y;
      }
      return out;
    };

    const ll = lowpass(l);
    const rr = lowpass(r);
    let energyL = 0;
    let energyMono = 0;
    for (let i = 0; i < ll.length; i++) {
      energyL += (ll[i] as number) ** 2;
      const mono = ((ll[i] as number) + (rr[i] as number)) / 2;
      energyMono += mono * mono;
    }
    // Independent channels would lose 3 dB here; in-phase ones lose nothing.
    expect(10 * Math.log10(energyMono / energyL)).toBeGreaterThan(-1);

    // The bound is loose, since a one-pole split leaks far more shared bass into the "high" half than the real graph's crossover does, but it still rules out both channels sharing one walk throughout.
    let dot = 0;
    let l2 = 0;
    let r2 = 0;
    for (let i = 0; i < l.length; i++) {
      const dl = (l[i] as number) - (ll[i] as number);
      const dr = (r[i] as number) - (rr[i] as number);
      dot += dl * dr;
      l2 += dl * dl;
      r2 += dr * dr;
    }
    expect(Math.abs(dot / Math.sqrt(l2 * r2))).toBeLessThan(0.4);
  });
});

describe("the shared reverb impulses", () => {
  it("lands each impulse where its own normalising convolver would have", () => {
    // Merging impulses onto one convolver halves the reverb's CPU, but only keeps the mix if each is scaled exactly as `normalize = true` would have scaled it.
    const ctx = fakeContext();
    const a = createStringResonanceResponse(ctx, 0.5);
    const mixed = mixImpulses(ctx, [{ buffer: a, weight: 0.5 }]);
    const scale = convolverNormalisation(a) * 0.5;
    for (const i of [10, 500, 4000]) {
      expect(mixed.getChannelData(0)[i]).toBeCloseTo(
        (a.getChannelData(0)[i] as number) * scale,
        9,
      );
    }
    expect(Number.isFinite(scale) && scale > 0).toBe(true);
  });
});

describe("the rain volume", () => {
  it("is silent at the bottom, unchanged in the middle and never runs away at the top", () => {
    expect(relativeLevel(0)).toBe(0);
    expect(relativeLevel(0.5)).toBeCloseTo(1, 9);
    expect(relativeLevel(1)).toBeCloseTo(4, 9);
    expect(relativeLevel(7)).toBeCloseTo(4, 9);
    expect(relativeLevel(Number.NaN)).toBeGreaterThanOrEqual(0);
  });
});
