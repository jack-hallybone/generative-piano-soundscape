/** A piano from oscillators, no samples: partials split into bands, each detuned to where its centre partial should sit since `PeriodicWave` holds only integer harmonics. */
import type { NoteEvent, PianoEngine } from "../types";
import { clamp, clampMidi, midiToFreq, range } from "../primitives";
import {
  createBodyResponse,
  createStringResonanceResponse,
  mixImpulses,
} from "./reverb";
import {
  BAND_AUDIBILITY_FLOOR,
  MAX_BANDS,
  bandsFor,
  inharmonicity,
  stretchCents,
} from "./strings";

/** Notes allowed to ring at once. A note under the pedal rings for many seconds, so this, not the tempo, is what sets the CPU load. */
const MAX_VOICES = 32;
/** Phones and small tablets: the crackle there was the audio thread running out of time, so they get a smaller budget. */
const MAX_VOICES_LOW_POWER = 20;

/** The top of the keyboard has no dampers on a real piano: those strings ring out whatever the pedal does. */
const UNDAMPED_FROM_MIDI = 89;

/** 0 below the treble, rising to 1 at the top C: where an oscillator piano gives itself away, and where the changes below apply. */
function trebleness(midi: number): number {
  return clamp((midi - 72) / 36, 0, 1);
}

export interface SynthPianoOptions {
  /** A smaller voice budget, and none of the quietest extras (the bass "clang" and the damper noise), for devices whose audio thread runs out of time. */
  lowPower?: boolean;
}

/** 0..1, and never `NaN`: a non-finite value reaching an AudioParam throws. */
function toneOf(tone: number): number {
  return Number.isFinite(tone) ? clamp(tone, 0, 1) : 0;
}

/** Action, damper and room noise — everything besides the strings a close microphone hears — tuned so the room tone sits around -60 dBFS: presence, never hiss. */
const MECHANICAL = 0.35;
const ROOM_TONE_GAIN = Math.pow(MECHANICAL, 1.7) * 0.0016;

/** `DRY` is a floor rather than zero, so no tone setting fully silences the sympathetic strings. */
const DRY = 0.12;
const VOICED_TONE = 0.3;
const VOICED = 0.45;
const OPEN = 0.95;

/** How the soundboard and the sympathetic strings share the one convolver, set at the voiced point (tone 0.3), where their returns were measured nearly equal. */
const BODY_WEIGHT = 0.48;
const STRING_WEIGHT = 0.52;

/** Two straight runs rather than one, since the default sits near 0.3 rather than mid-travel, sweeping the send about 12 dB end to end. Body and strings once had a send each; they now share one, the level being what the tone control was mostly moving. */
function resonanceSend(tone: number): number {
  const t = toneOf(tone);
  const resonance =
    t <= VOICED_TONE
      ? DRY + (VOICED - DRY) * (t / VOICED_TONE)
      : VOICED + (OPEN - VOICED) * ((t - VOICED_TONE) / (1 - VOICED_TONE));
  // The old string and body sends (resonance × 0.24 and 0.085 + resonance × 0.21) at their old return levels (0.9 and 0.5), summed.
  return resonance * 0.24 * 0.9 + (0.085 + resonance * 0.21) * 0.5;
}

interface BandPart {
  osc: OscillatorNode;
  gain: GainNode;
  /** Time constant for this band once the damper falls; `Infinity` above the damper line. */
  damper: number;
  /** When the oscillator is due to stop, so a later stop can only ever bring it forward. */
  stopAt: number;
}

/** Bring an oscillator's stop forward, never back (a second `stop()` replaces the first). */
function stopPartBy(part: BandPart, at: number): void {
  if (at >= part.stopAt) return;
  part.stopAt = at;
  try {
    part.osc.stop(at);
  } catch {
    // Some engines refuse a second stop; the gain envelope still silences it.
  }
}

interface Voice {
  midi: number;
  startedAt: number;
  gain: GainNode;
  /** A rough estimate of how loud the note still is at `at`, for choosing which note to give up when the budget is full. */
  levelAt(at: number): number;
  cancelScheduled(at: number): void;
  release(at: number): void;
  kill(at: number): void;
}

/** Tracks every source belonging to a note, including its short transients. */
class ScheduledSourceRegistry {
  private entries: { source: AudioScheduledSourceNode; startsAt: number }[] =
    [];

  track<T extends AudioScheduledSourceNode>(source: T, startsAt: number): T {
    this.entries.push({ source, startsAt });
    return source;
  }

  /** Stop sources which have not begun yet, leaving already-audible tails alone. */
  cancelStartingAt(at: number): void {
    for (const entry of this.entries) {
      if (entry.startsAt >= at) this.stop(entry.source, at);
    }
  }

  stopAll(at: number): void {
    for (const entry of this.entries) this.stop(entry.source, at);
  }

  private stop(source: AudioScheduledSourceNode, at: number): void {
    try {
      source.stop(at);
    } catch {
      // An already-ended or previously cancelled source is harmless.
    }
  }
}

/** Disconnect a transient's little chain once the source has ended. */
function disconnectOnEnd(
  source: AudioScheduledSourceNode,
  ...chain: AudioNode[]
): void {
  source.onended = () => {
    source.disconnect();
    for (const node of chain) node.disconnect();
  };
}

export function createSynthPiano(
  ctx: AudioContext,
  initialTone: number,
  options: SynthPianoOptions = {},
): PianoEngine {
  const maxVoices = options.lowPower ? MAX_VOICES_LOW_POWER : MAX_VOICES;
  /** The engine's one live parameter (see `PianoEngine.setTone`). */
  let instrumentTone = toneOf(initialTone);

  const output = ctx.createGain();
  output.gain.value = 0.95;

  // The soundboard, which glues the notes into one instrument rather than a stack of tones, and the sympathetic resonance of the other strings, ringing because this one is: one convolver holding both impulses.
  const dry = ctx.createGain();
  const resonanceGain = ctx.createGain();
  const resonance = ctx.createConvolver();
  resonance.normalize = false;
  resonance.buffer = mixImpulses(ctx, [
    { buffer: createBodyResponse(ctx), weight: BODY_WEIGHT },
    { buffer: createStringResonanceResponse(ctx), weight: STRING_WEIGHT },
  ]);

  // Trimmed for a *mono* feed: the send is taken before the panner, driving both convolver channels fully — about 1.6 dB more energy than a panned pair.
  dry.gain.value = 1;
  resonanceGain.gain.value = resonanceSend(instrumentTone);

  dry.connect(output);

  // Bass on the left, treble on the right, as heard from the player's seat: a handful of shared panners by register rather than one per note, since every node a note holds is paid for on every audio block it rings.
  const PAN_BUSES = 9;
  const panBuses = Array.from({ length: PAN_BUSES }, (_, i) => {
    const node = ctx.createStereoPanner();
    node.pan.value = ((i / (PAN_BUSES - 1)) * 2 - 1) * 0.38;
    node.connect(dry);
    return node;
  });
  const panBusFor = (midi: number): StereoPannerNode => {
    const pan = clamp((midi - 60) / 50, -1, 1);
    return panBuses[
      Math.round(((pan + 1) / 2) * (PAN_BUSES - 1))
    ] as StereoPannerNode;
  };
  resonanceGain.connect(resonance);
  resonance.connect(output);

  const noiseBuffer = createWhiteNoiseBuffer(ctx);
  const waveCache = new Map<string, PeriodicWave>();
  /** Voices still eligible for repeat damping and the polyphony budget. */
  const voices = new Set<Voice>();
  /** Released tails remain reachable so Pause and dispose can still stop them. */
  const retiredVoices = new Set<Voice>();

  // The noise floor a close microphone hears — room tone, the preamp, the building — whose absence is what makes an instrument sound placeless.
  const roomTone = ctx.createBufferSource();
  roomTone.buffer = noiseBuffer;
  roomTone.loop = true;
  const roomToneFilter = ctx.createBiquadFilter();
  roomToneFilter.type = "lowpass";
  roomToneFilter.frequency.value = 2200;
  const roomToneRumble = ctx.createBiquadFilter();
  roomToneRumble.type = "highpass";
  roomToneRumble.frequency.value = 45;
  const roomToneGain = ctx.createGain();
  roomToneGain.gain.value = ROOM_TONE_GAIN;
  roomTone.connect(roomToneFilter);
  roomToneFilter.connect(roomToneRumble);
  roomToneRumble.connect(roomToneGain);
  roomToneGain.connect(output);
  roomTone.start(0);

  function periodicWaveFor(
    bucket: number,
    lo: number,
    hi: number,
  ): PeriodicWave {
    const key = `${bucket}:${lo}-${hi}`;
    const cached = waveCache.get(key);
    if (cached) return cached;

    const midi = bucket * 3;
    const real = new Float32Array(hi + 1);
    const imag = new Float32Array(hi + 1);

    // Strike point drifts down the string toward the treble on a real action.
    const strike = 0.13 - Math.max(0, (midi - 60) / 48) * 0.04;
    const rolloff = 1.05 + Math.max(0, (midi - 45) / 63) * 0.55;

    for (let n = lo; n <= hi; n++) {
      const notch = Math.abs(Math.sin(Math.PI * n * strike));
      imag[n] = notch / Math.pow(n, rolloff);
    }

    const wave = ctx.createPeriodicWave(real, imag, {
      disableNormalization: true,
    });
    waveCache.set(key, wave);
    return wave;
  }

  function play(note: NoteEvent): void {
    const start = Math.max(ctx.currentTime, note.time);
    const midi = clampMidi(note.midi);
    const velocity = clamp(note.velocity, 0.02, 1);
    const f0 = midiToFreq(midi);

    while (voices.size >= maxVoices) stealQuietest(start);
    // A repeated note is not two notes: the hammer strikes a string already in motion and partly cancels it, rather than doubling it.
    for (const existing of voices) {
      if (existing.midi !== midi) continue;
      existing.gain.gain.setTargetAtTime(0, start, 0.018);
      existing.cancelScheduled(start);
      existing.release(start);
      voices.delete(existing);
      retiredVoices.add(existing);
    }

    // Stiffness rises steeply toward both ends of the keyboard.
    const B = inharmonicity(midi);
    const tuning = stretchCents(midi);

    /** Decay goes roughly as 1/f, fit within 10% of Fletcher and Rossing's standard figures (*The Physics of Musical Instruments*, 2nd ed., 1998, ch. 12), with `+ 30` stopping a pure 1/f from over-ringing the bottom octave. */
    const tau0 = 290 / (f0 + 30);

    const voiceGain = ctx.createGain();
    // Loudness across the keyboard, judged A-weighted since comparing a 65 Hz note against a 1 kHz one by RMS ignores the ear's ~20 dB extra sensitivity up top.
    // The extra treble cut is because thin, loud top notes are the clearest tell of a synthesised piano; a real treble string carries far less energy than a bass one.
    const tilt =
      Math.pow(2, (60 - midi) / 160) *
      Math.pow(10, (-5 * trebleness(midi)) / 20);
    // Calibrated so a full ensemble under the pedal peaks around -8 dBFS at the default volume, leaving the soft clipper as a last resort.
    voiceGain.gain.value = Math.pow(velocity, 1.6) * tilt * 1.2;

    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.Q.value = 0.55;
    /** Mostly an absolute cutoff rather than a multiple of f0, since bass fundamentals are often weaker than the partials above them and scaling with pitch would strip them to a thud. */
    tone.frequency.value = clamp(
      f0 * 3 +
        600 +
        6500 * Math.pow(velocity, 1.4) * (0.35 + 0.75 * instrumentTone),
      450,
      Math.min(16000, ctx.sampleRate * 0.45),
    );

    const panner = panBusFor(midi);

    voiceGain.connect(tone);
    tone.connect(panner);
    /** Taken before the panner since the sympathetic response and soundboard aren't placed by register like the struck string, and fed post-pan the body measured 3.2 dB off centre. */
    tone.connect(resonanceGain);

    const parts: BandPart[] = [];
    const scheduledSources = new ScheduledSourceRegistry();
    const bucket = Math.round(midi / 3);
    const voiceLevel = voiceGain.gain.value;

    // Never write a partial above Nyquist — it folds back as an alias.
    const maxPartial = Math.max(
      1,
      Math.min(44, Math.floor((ctx.sampleRate * 0.45) / f0)),
    );
    const bands = bandsFor(
      B,
      maxPartial,
      options.lowPower ? MAX_BANDS - 1 : MAX_BANDS,
    );

    // A couple of cents apart gives a beat period of roughly a second, except at the bottom where strings are single or tightly wound and barely beat.
    const spread = midi < 32 ? 0.25 : 1.1 + (108 - midi) * 0.012;

    for (let band = 0; band < bands.length; band++) {
      const [lo, hi] = bands[band] as [number, number];
      // Geometric centre: stretch goes as n², so the middle of a band in frequency terms isn't the middle in partial-number terms.
      const centreN = Math.sqrt(lo * hi);
      const stretch = 600 * Math.log2(1 + B * centreN * centreN);

      // Damping rises with frequency: the top of the spectrum is gone within a second while the fundamental rings on for many.
      const tau = tau0 / (1 + (centreN - 1) * 0.5);
      // Hard playing excites the upper partials far more than soft playing does.
      const peak =
        centreN <= 1.5
          ? 1
          : Math.pow(velocity, 0.35 + Math.log2(centreN) * 0.4);
      // A band nobody can hear is not worth an oscillator.
      if (band > 0 && peak * voiceLevel < BAND_AUDIBILITY_FLOOR) break;

      /** Hammer-string contact time — shorter toward the treble and under load, since piano felt is a hardening spring — ranges about 3.4 ms at the bottom to 0.6 ms at the top, matching a real bass contact of 3–5 ms. */
      const contact =
        (0.0006 + 0.0028 * Math.pow(1 - (midi - 21) / 87, 2)) *
        Math.pow(0.55 / velocity, 0.45);
      // The upper partials of a note speak faster than its fundamental does.
      const attack = contact / (1 + Math.log2(centreN) * 0.35);

      // Dampers take the top off a note before they stop the fundamental.
      const damper =
        midi >= UNDAMPED_FROM_MIDI
          ? Number.POSITIVE_INFINITY
          : (midi < 50 ? 0.16 : midi < 72 ? 0.09 : 0.05) /
            (1 + Math.log2(centreN) * 0.35);

      /** Two detuned envelopes approximate the "double decay" of coupled unison strings (G. Weinreich, *Coupled piano strings*, JASA 62, 1977) as a cheap imitation, not a model. */
      // In the treble the split is wider — a bright, quickly dying "prompt" sound over a soft, long "aftersound" — which is much of what separates a real top note from a held electronic tone.
      const tr = trebleness(midi);
      const unison =
        band === 0
          ? [
              {
                level: 0.55 - 0.2 * tr,
                tauScale: 1.3 + 0.9 * tr,
                detune: -spread,
              },
              {
                level: 0.5 + 0.25 * tr,
                tauScale: 0.45 - 0.2 * tr,
                detune: spread,
              },
            ]
          : [{ level: 1, tauScale: 1, detune: 0 }];

      const wave = periodicWaveFor(bucket, lo, hi);

      for (const string of unison) {
        const osc = ctx.createOscillator();
        osc.setPeriodicWave(wave);
        osc.frequency.value = f0;
        osc.detune.value = stretch + string.detune + tuning;

        const bandGain = ctx.createGain();
        bandGain.gain.setValueAtTime(0, start);
        bandGain.gain.linearRampToValueAtTime(
          peak * string.level,
          start + attack,
        );
        bandGain.gain.setTargetAtTime(0, start + attack, tau * string.tauScale);

        osc.connect(bandGain);
        bandGain.connect(voiceGain);
        scheduledSources.track(osc, start);
        osc.start(start);
        // Each band stops once its own envelope is ~60 dB down: the upper bands die in a fraction of the time the fundamental takes, and left running they were most of the CPU load.
        const stopAt = start + attack + tau * string.tauScale * 7;
        osc.stop(stopAt);
        parts.push({ osc, gain: bandGain, damper, stopAt });
      }
    }

    if (!options.lowPower)
      addLongitudinalRing(start, f0, midi, velocity, tone, scheduledSources);

    if (velocity > 0.16 || midi >= 72)
      addHammerNoise(start, f0, midi, velocity, tone, scheduledSources);

    // Once a note has decayed about 60 dB (inaudible) — roughly eight time constants for the longer unison string — there's nothing left to sustain.
    const soundingFor = Math.min(note.duration, tau0 * 8 + 0.6);
    const releaseAt = start + Math.max(0.05, soundingFor);
    const slowestDamper = Math.min(
      2,
      parts.reduce((max, p) => Math.max(max, p.damper), 0.05),
    );

    let cleaned = false;
    let voice: Voice;
    let releaseScheduledAt = Number.POSITIVE_INFINITY;
    const cleanupVoiceGraph = (): void => {
      if (cleaned) return;
      cleaned = true;
      voiceGain.disconnect();
      tone.disconnect();
      voices.delete(voice);
      retiredVoices.delete(voice);
    };

    voice = {
      midi,
      startedAt: start,
      gain: voiceGain,
      levelAt(at: number) {
        if (at <= start) return voiceLevel;
        let level = voiceLevel * Math.exp(-(at - start) / (tau0 * 1.3));
        if (at > releaseScheduledAt)
          level *= Math.exp(-(at - releaseScheduledAt) / slowestDamper);
        return level;
      },
      cancelScheduled(at: number) {
        scheduledSources.cancelStartingAt(at);
      },
      release(at: number) {
        const t = Math.max(ctx.currentTime, at);
        // A repeat or Pause may bring the already-scheduled automatic release forward, but must never extend one already under way.
        if (t >= releaseScheduledAt) return;
        releaseScheduledAt = t;
        // Each band damps at its own rate: felt lands on a bright partial and a fundamental very differently. Undamped treble strings just ring on to their natural stop.
        for (const part of parts) {
          if (!Number.isFinite(part.damper)) continue;
          part.gain.gain.setTargetAtTime(0, t, part.damper);
          stopPartBy(part, t + part.damper * 6 + 0.08);
        }
      },
      kill(at: number) {
        scheduledSources.stopAll(at);
        for (const part of parts) {
          part.osc.disconnect();
          part.gain.disconnect();
        }
        cleanupVoiceGraph();
      },
    };

    voice.release(releaseAt);
    // Only the note's own scheduled release makes a damper sound — `stopAll` calls release() too, and a fistful of simultaneous thuds isn't a real piano noise.
    if (!options.lowPower && velocity > 0.12 && midi < UNDAMPED_FROM_MIDI) {
      // How much of the string is still moving when the felt lands, floored at 0.12 for the mechanism noise a damper makes even on an already-dead string.
      const ringing = Math.exp(-(releaseAt - start) / (tau0 * 1.3));
      addDamperNoise(
        releaseAt,
        f0,
        velocity * (0.12 + 0.88 * ringing),
        scheduledSources,
      );
    }
    // The bands now end at different times, so the voice is done when the last of them is, whichever that turns out to be.
    let sounding = parts.length;
    for (const part of parts) {
      part.osc.onended = () => {
        part.osc.disconnect();
        part.gain.disconnect();
        if (--sounding === 0) cleanupVoiceGraph();
      };
    }
    voices.add(voice);
  }

  /** Longitudinal waves near `sqrt(EA/T)` ≈ 16 (Conklin, JASA 100, 1996, and Bank & Sujbert, JASA 117, 2005), detuned to 15.8 and 31.1 so they read as a clang, not a harmonic. */
  function addLongitudinalRing(
    at: number,
    f0: number,
    midi: number,
    velocity: number,
    destination: AudioNode,
    scheduledSources: ScheduledSourceRegistry,
  ): void {
    if (midi > 55 || velocity < 0.25) return;

    // Two modes, the second an octave up and both off the harmonic grid, spread slightly so they don't phase into one tone.
    const ratios = [15.8, 31.1];
    for (let i = 0; i < ratios.length; i++) {
      const hz = f0 * (ratios[i] as number);
      if (hz > ctx.sampleRate * 0.45) break;

      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = hz;

      const g = ctx.createGain();
      // Strongly velocity-dependent: a nonlinear effect on the real string, so it appears when the instrument is driven and not before.
      const level =
        Math.pow(velocity, 2.6) *
        (i === 0 ? 0.05 : 0.022) *
        // Fading out by the time the strings stop being wound and overspun.
        Math.min(1, (55 - midi) / 14);
      const tau = 0.16 + (55 - midi) * 0.012;
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(level, at + 0.006);
      g.gain.setTargetAtTime(0, at + 0.006, tau);

      osc.connect(g);
      g.connect(destination);
      scheduledSources.track(osc, at);
      osc.start(at);
      osc.stop(at + tau * 6 + 0.1);
      disconnectOnEnd(osc, g);
    }
  }

  /** The hammer felt striking the string, routed through the voice's own tone filter so a quiet note gets a soft thud rather than a quieter bright click. */
  function addHammerNoise(
    start: number,
    f0: number,
    midi: number,
    velocity: number,
    destination: AudioNode,
    scheduledSources: ScheduledSourceRegistry,
  ): void {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;
    // Start at a varying offset so repeated notes don't get an identical click.
    const offset = (start * 997) % Math.max(0.001, noiseBuffer.duration - 0.25);

    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    // Mostly an absolute frequency, since even a bass hammer strike makes a broadband knock that scaling with pitch would bury below 300 Hz.
    // In the treble it settles on a fixed, woody band instead of tracking pitch: the knock of a top note is the action and soundboard, and it is louder relative to the string than anywhere else on the keyboard.
    const tr = trebleness(midi);
    const tracking = f0 * 2 + 500 + 2200 * velocity;
    const woody = 1300 + 1100 * velocity;
    bp.frequency.value = clamp(tracking * (1 - tr) + woody * tr, 300, 8000);
    bp.Q.value = 0.8 + tr * 0.6;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(
      Math.pow(velocity, 2) * 0.16 * (1 + 1.6 * tr) + 0.012 * tr,
      start + 0.0012,
    );
    // Harder contact is also shorter contact.
    g.gain.setTargetAtTime(
      0,
      start + 0.0012,
      0.014 - velocity * 0.006 + 0.008 * tr,
    );

    src.connect(bp);
    bp.connect(g);
    g.connect(destination);

    scheduledSources.track(src, start);
    src.start(start, offset);
    src.stop(start + 0.14);
    disconnectOnEnd(src, bp, g);
  }

  /** The damper felt landing back on a still-vibrating string: a soft, dark thut with a trace of the note's own pitch in it. */
  function addDamperNoise(
    at: number,
    f0: number,
    velocity: number,
    scheduledSources: ScheduledSourceRegistry,
  ): void {
    const start = Math.max(ctx.currentTime, at);
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;

    const pitched = ctx.createBiquadFilter();
    pitched.type = "bandpass";
    pitched.frequency.value = clamp(f0 * 1.35, 90, 1800);
    pitched.Q.value = 0.7;

    const dark = ctx.createBiquadFilter();
    dark.type = "lowpass";
    dark.frequency.value = 1400;

    const g = ctx.createGain();
    const level = velocity * 0.02 * MECHANICAL;
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(level, start + 0.004);
    g.gain.setTargetAtTime(0, start + 0.004, 0.028);

    src.connect(pitched);
    pitched.connect(dark);
    dark.connect(g);
    g.connect(dry);

    scheduledSources.track(src, start);
    src.start(
      start,
      (start * 613) % Math.max(0.001, noiseBuffer.duration - 0.25),
    );
    src.stop(start + 0.2);
    disconnectOnEnd(src, pitched, dark, g);
  }

  /** Give up the note that has least left to say — usually one already damped or long decayed, rather than the bass note holding the harmony up. */
  function stealQuietest(now: number): void {
    let quietest: Voice | null = null;
    let quietestLevel = Number.POSITIVE_INFINITY;
    for (const v of voices) {
      const level = v.levelAt(now);
      if (level < quietestLevel) {
        quietest = v;
        quietestLevel = level;
      }
    }
    if (quietest) {
      // Fade it rather than cutting it — a hard stop is an audible click.
      quietest.gain.gain.setTargetAtTime(0, now, 0.05);
      quietest.cancelScheduled(now);
      quietest.release(now);
      voices.delete(quietest);
      retiredVoices.add(quietest);
    }
  }

  return {
    output,
    play,
    setTone(next: number) {
      // Hold the current voice rather than jumping to an end of the range — a non-finite value here is a bug upstream, not an instruction.
      if (!Number.isFinite(next)) return;
      instrumentTone = toneOf(next);
      // Ramped: the sends carry whole notes, and a step in them is heard as a click through the convolvers.
      const now = ctx.currentTime;
      resonanceGain.gain.setTargetAtTime(
        resonanceSend(instrumentTone),
        now,
        0.12,
      );
    },
    stopAll(when?: number) {
      const at = when ?? ctx.currentTime;
      for (const v of new Set([...voices, ...retiredVoices])) {
        if (v.startedAt >= at) {
          v.kill(at);
          continue;
        }
        v.cancelScheduled(at);
        v.release(at);
        voices.delete(v);
        retiredVoices.add(v);
      }
    },
    dispose() {
      for (const v of new Set([...voices, ...retiredVoices]))
        v.kill(ctx.currentTime);
      voices.clear();
      retiredVoices.clear();
      waveCache.clear();
      roomTone.stop();
      for (const node of [
        roomToneGain,
        roomToneRumble,
        roomToneFilter,
        roomTone,
        ...panBuses,
        resonance,
        resonanceGain,
        dry,
        output,
      ])
        node.disconnect();
    },
  };
}

/** A second of flat white noise, for the hammer, the dampers and the room tone. */
function createWhiteNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const length = Math.floor(ctx.sampleRate * 1.0);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = range(-1, 1);
  return buffer;
}
