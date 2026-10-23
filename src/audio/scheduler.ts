/** `setInterval` is too jittery to place notes with but fine for deciding what to place, following Chris Wilson's *A Tale of Two Clocks* (HTML5 Rocks, 2013). */
import type { Composer, NoteEvent, PianoEngine } from "../types";

const TICK_MS = 50;
/** A bar can run four seconds and background tabs throttle timers to about one tick a second, so this is generous. */
const LOOKAHEAD_SECONDS = 2.5;
/** If we fall further behind than this, give up and resync rather than catch up. */
const RESYNC_THRESHOLD = 1.0;

interface SchedulerOptions {
  ctx: AudioContext;
  composer: Composer;
  engine: PianoEngine;
}

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private nextBarTime = 0;

  constructor(private readonly opts: SchedulerOptions) {}

  start(): void {
    if (this.timer !== null) return;
    // A short lead-in so the first bar is scheduled, not raced.
    this.nextBarTime = this.opts.ctx.currentTime + 0.12;
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.opts.engine.stopAll(this.opts.ctx.currentTime);
  }

  private tick(): void {
    const { ctx, composer, engine } = this.opts;
    const now = ctx.currentTime;

    // A throttled or suspended tab can leave us arbitrarily far behind, and emitting every missed bar at once would be a burst of noise.
    if (this.nextBarTime < now - RESYNC_THRESHOLD) {
      this.nextBarTime = now + 0.05;
    }

    let guard = 0;
    while (this.nextBarTime < now + LOOKAHEAD_SECONDS && guard++ < 16) {
      const bar = composer.nextBar();
      const barStart = this.nextBarTime;
      const secondsPerBeat = 60 / Math.max(20, bar.tempoBpm);

      for (const planned of bar.notes) {
        const offset = (planned.timingOffsetMs ?? 0) / 1000;
        // Micro-timing must never drag a note in front of the bar it belongs to.
        const time = Math.max(
          now,
          barStart + planned.beat * secondsPerBeat + offset,
        );
        const event: NoteEvent = {
          midi: planned.midi,
          time,
          duration: Math.max(0.08, planned.durationBeats * secondsPerBeat),
          velocity: planned.velocity,
          role: planned.role,
        };
        engine.play(event);
      }

      this.nextBarTime = barStart + bar.lengthBeats * secondsPerBeat;
    }
  }
}
