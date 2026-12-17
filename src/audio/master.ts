/** The master bus: engines -> tone shelves -> [dry + reverb send] -> gentle compression -> volume -> limiter -> soft clip -> speakers. The limiter keeps peaks out of the clipper, whose flat ends would otherwise square them off into an audible crackle. */
import { clamp01 } from "../primitives";
import {
  createImpulseResponse,
  createRoomResponse,
  mixImpulses,
} from "./reverb";

export interface MasterChain {
  /** Audio engines connect here. */
  readonly input: AudioNode;
  /** Ambience (weather and similar) connects here instead, after the reverb sends but before the compressor and clip. */
  readonly ambienceInput: AudioNode;
  setVolume(value: number): void;
  setReverb(value: number): void;
  setBrightness(value: number): void;
  dispose(): void;
}

/** The room's share of the shared reverb impulse, against the hall's 1: what the room's own send and return (0.215 × 0.85) came to against the hall's send (0.556) at the default Space of 0.78. */
const ROOM_IN_HALL = 0.33;

export function createMasterChain(ctx: AudioContext): MasterChain {
  const input = ctx.createGain();
  input.gain.value = 1;

  const lowShelf = ctx.createBiquadFilter();
  lowShelf.type = "lowshelf";
  lowShelf.frequency.value = 180;

  const highShelf = ctx.createBiquadFilter();
  highShelf.type = "highshelf";
  highShelf.frequency.value = 3000;

  // Rumble filter — nothing musical lives below the bottom of the piano.
  const highPass = ctx.createBiquadFilter();
  highPass.type = "highpass";
  highPass.frequency.value = 26;

  const dry = ctx.createGain();
  const send = ctx.createGain();

  // The hall and the small room the instrument stands in, in one convolver at the balance they had at the default Space setting; two convolvers were a large share of the CPU on a phone. Each impulse is normalised as a convolver would have done it, since a peak-normalised impulse sums the energy of thousands of samples and comes back far louder than it went in.
  const convolver = ctx.createConvolver();
  convolver.normalize = false;
  convolver.buffer = mixImpulses(ctx, [
    {
      buffer: createImpulseResponse(ctx, {
        seconds: 3.6,
        decay: 3.0,
        brightness: 0.5,
      }),
      weight: 1,
    },
    { buffer: createRoomResponse(ctx), weight: ROOM_IN_HALL },
  ]);

  const bus = ctx.createGain();
  const ambience = ctx.createGain();
  ambience.gain.value = 1;
  ambience.connect(bus);

  const glue = ctx.createDynamicsCompressor();
  // Set well above the music's normal level, so it catches only rare pile-ups under a held pedal.
  glue.threshold.value = -12;
  glue.knee.value = 22;
  glue.ratio.value = 2.6;
  glue.attack.value = 0.02;
  glue.release.value = 0.35;

  const master = ctx.createGain();

  // A fast, hard-kneed compressor as a peak limiter, so a pile-up under the pedal (or loud weather) is turned down rather than clipped.
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -4;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.2;

  const safety = ctx.createWaveShaper();
  safety.curve = softClipCurve();
  safety.oversample = "2x";

  input.connect(highPass);
  highPass.connect(lowShelf);
  lowShelf.connect(highShelf);

  highShelf.connect(dry);
  highShelf.connect(send);
  send.connect(convolver);
  convolver.connect(bus);

  dry.connect(bus);

  bus.connect(glue);
  glue.connect(master);
  master.connect(limiter);
  limiter.connect(safety);
  safety.connect(ctx.destination);

  const ramp = (param: AudioParam, value: number): void => {
    const now = ctx.currentTime;
    param.cancelScheduledValues(now);
    param.setTargetAtTime(value, now, 0.04);
  };

  const chain: MasterChain = {
    input,
    ambienceInput: ambience,
    setVolume(value) {
      const v = clamp01(value);
      // The 0.85 ceiling leaves headroom for the sympathetic resonance and the room.
      ramp(master.gain, Math.pow(v, 1.8) * 0.85);
    },
    setReverb(value) {
      const v = clamp01(value);
      // Even at the top of the range the dry signal stays dominant — this is a piano in a room, not a pad. The floor keeps a trace of the room at "dry", so it never means an anechoic chamber; at the default 0.78 the hall sits exactly where it always did.
      ramp(send.gain, 0.08 + 0.476 * Math.pow(v / 0.78, 1.2));
      ramp(dry.gain, 1 - v * 0.18);
    },
    setBrightness(value) {
      const v = clamp01(value);
      ramp(highShelf.gain, -11 + v * 15);
      ramp(lowShelf.gain, 2.5 - v * 3.5);
    },
    dispose() {
      for (const node of [
        ambience,
        safety,
        limiter,
        master,
        glue,
        bus,
        convolver,
        send,
        dry,
        highShelf,
        lowShelf,
        highPass,
        input,
      ])
        node.disconnect();
    },
  };

  // No initial values here: the shell pushes the listener's own settings synchronously before anything is audible.
  return chain;
}

/** tanh saturation normalised to full scale, with `k` tuned such that changing it would shift every level in the mix, not just the peaks. */
export function softClipCurve(samples = 2048): Float32Array<ArrayBuffer> {
  // Explicit ArrayBuffer: `WaveShaperNode.curve` doesn't accept a possibly shared buffer.
  const curve = new Float32Array(
    new ArrayBuffer(samples * Float32Array.BYTES_PER_ELEMENT),
  );
  const k = 1.6;
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * k) / Math.tanh(k);
  }
  return curve;
}
