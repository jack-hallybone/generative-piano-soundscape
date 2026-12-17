/** Weather synthesised as rain's real Poisson process of small impacts, not filtered noise, with gusts, drips and thunder layered on top. */
import { clamp01, random, randomInt, range } from "../primitives";
import { createNoiseBuffer, createRainBuffer } from "./buffers";

export interface Storm {
  /** Connect this to the master chain's ambience input. */
  readonly output: AudioNode;
  /** 0..1. Silent at zero. */
  setAmount(amount: number): void;
  /** 0..1, the weather's loudness relative to the piano, independent of how heavy it is: 0.5 is the calibrated level below, 0 is silent, 1 is 12 dB louder. */
  setLevel(level: number): void;
  /** Schedule the stochastic events — drips and thunder — covering `[from, to)` in AudioContext seconds. */
  schedule(from: number, to: number): void;
  stop(when?: number): void;
  dispose(): void;
}

/** Calibrated against the piano so the weather sits roughly 12 dB under it at full travel and 20 dB under at the midpoint, with an exponent well under one to keep most of the range at the quiet end. */
function level(amount: number): number {
  return Math.pow(amount, 0.5) * 0.077;
}

/** Squared about the midpoint, so the slider moves in roughly even steps of loudness and still reaches silence. */
export function relativeLevel(level: number): number {
  // A non-finite value reaching an AudioParam throws, so it means silence here.
  return Number.isFinite(level) ? Math.pow(clamp01(level) / 0.5, 2) : 0;
}

export function createStorm(ctx: AudioContext): Storm {
  // `amount` drives this one, the listener's relative level drives `output`.
  const weatherGain = ctx.createGain();
  weatherGain.gain.value = 0;
  const output = ctx.createGain();
  output.gain.value = 1;
  weatherGain.connect(output);

  const rainBuffer = createRainBuffer(ctx, 7);
  const noiseBuffer = createNoiseBuffer(ctx, 9);

  // Everything below 180 Hz folds to mono by subtraction, not a lowpass/highpass pair (two second-order filters would be 180° apart at the crossover and sum to a notch): uncorrelated bass half-cancels on a phone speaker anyway and carries no directional information.
  const stormBus = ctx.createGain();

  const lowBand = ctx.createBiquadFilter();
  lowBand.type = "lowpass";
  lowBand.frequency.value = 180;
  lowBand.Q.value = 0.7;

  const lowInvert = ctx.createGain();
  lowInvert.gain.value = -1;

  // A gain node fed from both channels of a splitter sums them.
  const splitter = ctx.createChannelSplitter(2);
  const monoLow = ctx.createGain();
  monoLow.gain.value = 0.5;

  stormBus.connect(weatherGain);
  stormBus.connect(lowBand);
  lowBand.connect(lowInvert);
  lowInvert.connect(weatherGain);
  lowBand.connect(splitter);
  splitter.connect(monoLow, 0);
  splitter.connect(monoLow, 1);
  monoLow.connect(weatherGain);

  // Two players at slightly different rates, so the seven-second loop never lines up with itself and no period is audible.
  const beds: AudioBufferSourceNode[] = [];
  /** The per-player chain, kept only so `dispose` can take it apart again. */
  const bedNodes: AudioNode[] = [];
  const rainBus = ctx.createGain();
  rainBus.gain.value = 1;

  for (const rate of [1, 0.87]) {
    const src = ctx.createBufferSource();
    src.buffer = rainBuffer;
    src.loop = true;
    src.playbackRate.value = rate;
    const tilt = ctx.createBiquadFilter();
    tilt.type = "highpass";
    // The far player is darker, which reads as further away.
    tilt.frequency.value = rate === 1 ? 260 : 120;
    const bedGain = ctx.createGain();
    bedGain.gain.value = rate === 1 ? 0.75 : 0.5;
    src.connect(tilt);
    tilt.connect(bedGain);
    bedGain.connect(rainBus);
    src.start(0, range(0, rainBuffer.duration));
    beds.push(src);
    bedNodes.push(tilt, bedGain);
  }

  // Slow swells — rain arrives in waves, and a dead-constant level is the giveaway that it is a loop.
  const rainSwell = ctx.createGain();
  rainSwell.gain.setValueAtTime(1, 0);

  // Rain heard from inside a room is not a hiss: there is a lot of energy in the low-mids from water hitting solid things.
  const rainBody = ctx.createBiquadFilter();
  rainBody.type = "lowshelf";
  rainBody.frequency.value = 240;
  rainBody.gain.value = 2.5;

  // A dip where the piano's presence lives: rain is the one broadband thing in the mix, so it masks by spectral overlap long before it does by level.
  const rainCarve = ctx.createBiquadFilter();
  rainCarve.type = "peaking";
  rainCarve.frequency.value = 2300;
  rainCarve.Q.value = 1.5;
  rainCarve.gain.value = -3;

  // The rain's overall colour, which opens up as the storm gets heavier.
  const rainTone = ctx.createBiquadFilter();
  rainTone.type = "lowpass";
  rainTone.frequency.value = 5000;
  rainTone.Q.value = 0.4;

  rainBus.connect(rainSwell);
  rainSwell.connect(rainBody);
  rainBody.connect(rainCarve);
  rainCarve.connect(rainTone);
  rainTone.connect(stormBus);

  // Wind is a resonant band wandering through the noise, automated in `schedule` so its movement — not just its level — is what reads as wind.
  const windSrc = ctx.createBufferSource();
  windSrc.buffer = noiseBuffer;
  windSrc.loop = true;
  windSrc.playbackRate.value = 0.8;
  const windBand = ctx.createBiquadFilter();
  windBand.type = "bandpass";
  windBand.frequency.setValueAtTime(420, 0);
  windBand.Q.value = 1.1;
  const windSwell = ctx.createGain();
  windSwell.gain.setValueAtTime(0.8, 0);
  const windGain = ctx.createGain();
  windGain.gain.value = 0.5;
  windSrc.connect(windBand);
  windBand.connect(windSwell);
  windSwell.connect(windGain);
  windGain.connect(stormBus);
  windSrc.start(0, range(0, noiseBuffer.duration));

  // The distant rumble under everything: a lot of weather a long way off.
  const rumbleSrc = ctx.createBufferSource();
  rumbleSrc.buffer = noiseBuffer;
  rumbleSrc.loop = true;
  rumbleSrc.playbackRate.value = 0.42;
  const rumbleLow = ctx.createBiquadFilter();
  rumbleLow.type = "lowpass";
  rumbleLow.frequency.value = 130;
  rumbleLow.Q.value = 0.6;
  const rumbleGain = ctx.createGain();
  rumbleGain.gain.value = 0.5;
  rumbleSrc.connect(rumbleLow);
  rumbleLow.connect(rumbleGain);
  rumbleGain.connect(stormBus);
  rumbleSrc.start(0, range(0, noiseBuffer.duration));

  let amount = 0;
  /** How far ahead the stochastic events have been scheduled. */
  let scheduledTo = 0;
  // Negative so the first `schedule` call primes them to a random offset: at zero the `< start` guard never fires and every press of Play would open with a thunderclap at t=0.
  let nextDrip = -1;
  let nextThunder = -1;
  let nextSwell = -1;
  let nextGust = -1;
  let disposed = false;
  /** One-off sources scheduled ahead, tracked so Pause can cancel them all. */
  const eventSources = new Set<AudioScheduledSourceNode>();

  /** Register a one-off source so Pause can cancel it, and disconnect its little chain once it has ended. */
  function trackEvent(
    source: AudioScheduledSourceNode,
    ...chain: AudioNode[]
  ): void {
    eventSources.add(source);
    source.onended = () => {
      eventSources.delete(source);
      source.disconnect();
      for (const node of chain) node.disconnect();
    };
  }

  function resetEventClocks(at: number): void {
    scheduledTo = at;
    nextDrip = -1;
    nextThunder = -1;
    nextSwell = -1;
    nextGust = -1;
  }

  /** Moves a control to a new value, set outright rather than ramped when the context hasn't started yet (`currentTime === 0`, before the shell's first resume resolves). */
  function glide(
    param: AudioParam,
    value: number,
    tau: number,
    now: number,
  ): void {
    if (now === 0) {
      param.value = value;
      return;
    }
    param.cancelScheduledValues(now);
    param.setTargetAtTime(value, now, tau);
  }

  function cancelEvents(at: number): void {
    for (const source of eventSources) {
      try {
        source.stop(at);
      } catch {
        // Already ended or cancelled.
      }
    }
    eventSources.clear();
  }

  /** Nearly flat, since a distant peal is a distant peal regardless of how hard it's raining and how *often* events arrive already tracks the storm control. */
  const weight = (): number => 0.45 + amount * 0.55;

  /** A single near drip: one resonant blip, the sound of a gutter or a sill. */
  function drip(at: number): void {
    const src = ctx.createBufferSource();
    src.buffer = rainBuffer;
    src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = range(1100, 5000);
    // Water landing on something is a broadband tick, not a struck bell: a higher Q over a long tail turns each drop into a tuned bloop.
    bp.Q.value = range(1.5, 6);
    const g = ctx.createGain();
    const peak = range(0.05, 0.22) * weight();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(peak, at + 0.0015);
    g.gain.setTargetAtTime(0, at + 0.0015, range(0.006, 0.022));
    src.connect(bp);
    bp.connect(g);
    g.connect(stormBus);
    src.start(at, range(0, rainBuffer.duration - 0.5));
    src.stop(at + 0.35);
    trackEvent(src, bp, g);
  }

  /** Thunder: distant thunder is a long low roll, not a bang, because the air has absorbed everything above a few hundred hertz. */
  function thunder(at: number): void {
    // Skewed toward distance, since most of the sky is far away and air acts as a lowpass filter with a very long impulse response.
    const distance = Math.pow(random(), 0.55); // 0 overhead, 1 on the horizon
    const near = 1 - distance;
    const duration = 2.4 + distance * 6.5 + range(-0.4, 0.8);

    // The brown bed, not the rain: a peal is almost entirely below 300 Hz, where the rain buffer has nothing to give.
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;
    src.playbackRate.value = range(0.5, 1.1);

    const low = ctx.createBiquadFilter();
    low.type = "lowpass";
    // Air absorbs high frequencies over distance.
    low.frequency.value = (110 + Math.pow(near, 2) * 700) * range(0.85, 1.2);
    low.Q.value = 0.7;

    const body = ctx.createBiquadFilter();
    body.type = "peaking";
    body.frequency.value = range(45, 90);
    body.Q.value = 0.8;
    body.gain.value = 7;

    // A near strike has a crack on the front, the part a mile of air hasn't yet absorbed, which is why distant thunder has none.
    if (near > 0.45) {
      const crack = ctx.createBufferSource();
      crack.buffer = rainBuffer;
      crack.loop = true;
      crack.playbackRate.value = range(0.5, 0.9);
      const crackBand = ctx.createBiquadFilter();
      crackBand.type = "bandpass";
      crackBand.frequency.value = range(400, 1200);
      crackBand.Q.value = 0.5;
      const crackGain = ctx.createGain();
      // Faded in over the last stretch of the approach, so there is no audible line between a near strike and a far one.
      const crackPeak =
        range(0.5, 1.1) * weight() * Math.min(1, (near - 0.45) / 0.35);
      crackGain.gain.setValueAtTime(0, at);
      crackGain.gain.linearRampToValueAtTime(crackPeak, at + 0.012);
      crackGain.gain.setTargetAtTime(0, at + 0.012, range(0.08, 0.3));
      crack.connect(crackBand);
      crackBand.connect(crackGain);
      crackGain.connect(stormBus);
      crack.start(at, range(0, rainBuffer.duration - 1));
      crack.stop(at + 2);
      trackEvent(crack, crackBand, crackGain);
    }

    const g = ctx.createGain();
    const peak =
      (0.85 + Math.pow(near, 1.7) * 2.6) * range(0.85, 1.2) * weight();
    // A distant peal has no onset to speak of: several seconds of travel through moving air smears it.
    const attack = 0.03 + Math.pow(distance, 1.5) * 1.3 * range(0.7, 1.3);

    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(peak, at + attack);
    // Rolls: the sound arriving from successively further parts of the strike.
    let t = at + attack;
    const rolls = randomInt(2, 4);
    for (let i = 0; i < rolls; i++) {
      const span = (duration - attack) / rolls;
      const rollPeak = peak * Math.pow(0.62, i + 1) * range(0.7, 1.5);
      g.gain.linearRampToValueAtTime(
        Math.max(0.0001, rollPeak),
        t + span * 0.55,
      );
      g.gain.linearRampToValueAtTime(
        Math.max(0.0001, rollPeak * 0.45),
        t + span,
      );
      t += span;
    }
    g.gain.linearRampToValueAtTime(0, at + duration + 0.4);

    src.connect(low);
    low.connect(body);
    body.connect(g);
    g.connect(stormBus);
    src.start(at, range(0, noiseBuffer.duration - 1));
    src.stop(at + duration + 0.5);
    trackEvent(src, low, body, g);
  }

  return {
    output,

    setAmount(next: number) {
      if (disposed) return;
      const wasSilent = amount <= 0.001;
      amount = clamp01(next);
      const now = ctx.currentTime;
      if (amount <= 0.001) cancelEvents(now);
      // Silence, or waking from it: do not inherit the lookahead window accumulated while the weather was off.
      if (amount <= 0.001 || wasSilent) resetEventClocks(now);

      // Heavier rain is brighter and closer, light rain a distant hiss.
      glide(weatherGain.gain, level(amount), 0.4, now);
      glide(rainTone.frequency, 3200 + amount * 6000, 0.6, now);
      glide(windGain.gain, 0.16 + amount * 0.44, 0.6, now);
      glide(rumbleGain.gain, 0.06 + amount * 0.26, 0.6, now);
    },

    setLevel(next: number) {
      if (disposed) return;
      glide(output.gain, relativeLevel(next), 0.08, ctx.currentTime);
    },

    schedule(from: number, to: number) {
      if (disposed || amount <= 0.001) {
        scheduledTo = Math.max(scheduledTo, to);
        return;
      }
      const start = Math.max(from, scheduledTo);
      if (nextDrip < start) nextDrip = start + range(0.1, 1.5);
      if (nextThunder < start) nextThunder = start + range(4, 45);
      if (nextSwell < start) nextSwell = start;
      if (nextGust < start) nextGust = start;

      // Individual drips thin out to nothing in light rain and crowd in heavy.
      const dripGap = () => range(0.12, 2.2) / (0.25 + amount * 1.6);
      let guard = 0;
      const budget = Math.ceil(to - from) + 8;
      while (nextDrip < to && guard++ < budget * 24) {
        drip(nextDrip);
        nextDrip += dripGap();
      }

      guard = 0;
      while (nextThunder < to && guard++ < budget) {
        thunder(nextThunder);
        // Heavier weather means a closer, busier storm.
        nextThunder += range(14, 90) / (0.4 + amount * 1.3);
      }

      // Chained ramps rather than an LFO, so the period is irregular and the ear never locks onto it.
      guard = 0;
      while (nextSwell < to && guard++ < budget) {
        const span = range(4, 14);
        rainSwell.gain.linearRampToValueAtTime(
          range(0.72, 1.3),
          nextSwell + span,
        );
        nextSwell += span;
      }

      // Gusts move the wind's resonance and level together, asymmetrically — rising over a second or two, bleeding away over five to ten, as air actually does.
      guard = 0;
      while (nextGust < to && guard++ < budget) {
        const span = range(2.5, 9);
        const rise = span * range(0.22, 0.38);
        const strength = range(0.35, 1.5);
        windBand.frequency.linearRampToValueAtTime(
          range(240, 900),
          nextGust + rise,
        );
        windSwell.gain.linearRampToValueAtTime(strength, nextGust + rise);
        // Falling back toward the lull it came from, not to another random target.
        windBand.frequency.linearRampToValueAtTime(
          range(200, 480),
          nextGust + span,
        );
        windSwell.gain.linearRampToValueAtTime(
          strength * range(0.3, 0.6),
          nextGust + span,
        );
        nextGust += span;
      }

      scheduledTo = Math.max(scheduledTo, to);
    },

    stop(when?: number) {
      const at = when ?? ctx.currentTime;
      weatherGain.gain.cancelScheduledValues(at);
      weatherGain.gain.setTargetAtTime(0, at, 0.3);
      cancelEvents(at);

      // Clears future weather automation and restarts stochastic placement from the resume time, so a pre-pause thunderclap can't arrive late.
      for (const param of [
        rainSwell.gain,
        windBand.frequency,
        windSwell.gain,
      ]) {
        const value = param.value;
        param.cancelScheduledValues(at);
        param.setValueAtTime(value, at);
      }
      resetEventClocks(at);
    },

    dispose() {
      disposed = true;
      cancelEvents(ctx.currentTime);
      for (const src of [...beds, windSrc, rumbleSrc]) {
        src.stop();
        src.disconnect();
      }
      for (const node of [
        ...bedNodes,
        stormBus,
        lowBand,
        lowInvert,
        splitter,
        monoLow,
        rainBus,
        rainSwell,
        rainBody,
        rainCarve,
        rainTone,
        windBand,
        windSwell,
        windGain,
        rumbleLow,
        rumbleGain,
        weatherGain,
        output,
      ])
        node.disconnect();
    },
  };
}
