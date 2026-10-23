/** The master bus: engines -> tone shelves -> [dry + reverb send] -> gentle compression -> volume -> soft clip -> speakers; the clip exists because a dozen notes under a held pedal can stack past 0 dBFS. */
import { clamp01 } from "../primitives";
import { createImpulseResponse, createRoomResponse } from "./reverb";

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
  const wet = ctx.createGain();

  const convolver = ctx.createConvolver();
  // Without normalisation a peak-normalised impulse sums the energy of thousands of samples and comes back far louder than it went in.
  convolver.normalize = true;
  convolver.buffer = createImpulseResponse(ctx, {
    seconds: 3.6,
    decay: 3.0,
    brightness: 0.5,
  });

  // The room the instrument stands in, always present, since without it "dry" would mean an anechoic chamber.
  const roomSend = ctx.createGain();
  const roomReturn = ctx.createGain();
  const room = ctx.createConvolver();
  room.normalize = true;
  room.buffer = createRoomResponse(ctx);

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

  const safety = ctx.createWaveShaper();
  safety.curve = softClipCurve();
  safety.oversample = "2x";

  input.connect(highPass);
  highPass.connect(lowShelf);
  lowShelf.connect(highShelf);

  highShelf.connect(dry);
  highShelf.connect(send);
  highShelf.connect(roomSend);
  send.connect(convolver);
  convolver.connect(wet);
  roomSend.connect(room);
  room.connect(roomReturn);

  dry.connect(bus);
  wet.connect(bus);
  roomReturn.connect(bus);

  bus.connect(glue);
  glue.connect(master);
  master.connect(safety);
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
      // Even at the top of the range the dry signal stays dominant — this is a piano in a room, not a pad.
      ramp(send.gain, Math.pow(v, 1.2) * 0.75);
      ramp(wet.gain, 1);
      ramp(dry.gain, 1 - v * 0.18);
      // The small room recedes as the hall arrives, so the two don't stack.
      ramp(roomSend.gain, 0.34 - v * 0.16);
      ramp(roomReturn.gain, 0.85);
    },
    setBrightness(value) {
      const v = clamp01(value);
      ramp(highShelf.gain, -11 + v * 15);
      ramp(lowShelf.gain, 2.5 - v * 3.5);
    },
    dispose() {
      for (const node of [
        ambience,
        roomReturn,
        room,
        roomSend,
        safety,
        master,
        glue,
        bus,
        wet,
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
