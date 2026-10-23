/** The bloom canvas, decorating the piano engine — `play` and `stopAll` are already the two signals it needs — with the real engine always run first so a fault here cannot silence a note. */
import type { NoteEvent, PianoEngine, VoiceRole } from "../types";
import { MAX_MIDI, MIN_MIDI, clamp } from "../primitives";

/** Draws the notes this engine plays; the return value is the engine, passed on exactly as the original would be. */
export function withVisualiser(
  ctx: AudioContext,
  engine: PianoEngine,
): PianoEngine {
  const view = createView(() => ctx.currentTime);
  return {
    output: engine.output,
    play(note) {
      engine.play(note);
      view.show(note);
    },
    setTone(tone) {
      engine.setTone(tone);
    },
    stopAll(when) {
      engine.stopAll(when);
      view.clear();
    },
    dispose() {
      engine.dispose();
      view.dispose();
    },
  };
}

interface Pending {
  at: number;
  midi: number;
  velocity: number;
  duration: number;
  role: VoiceRole;
}

interface Bloom {
  x: number;
  y: number;
  radius: number;
  rise: number;
  /** How much the bloom swells as it fades, zero when motion is unwanted. */
  grow: number;
  age: number;
  life: number;
  strength: number;
  role: VoiceRole;
}

/** Two palettes, since the additive blend that makes dark-page blooms glow just washes a light page to grey. Hardcoded here, independent of src/style.css's tokens — a palette change must update this separately. */
const ROLE_COLOUR: Record<
  "dark" | "light",
  Record<VoiceRole, [number, number, number]>
> = {
  dark: {
    melody: [244, 226, 196],
    harmony: [176, 190, 199],
    bass: [206, 158, 118],
  },
  light: {
    melody: [122, 92, 44],
    harmony: [74, 90, 112],
    bass: [104, 66, 34],
  },
};

const MAX_BLOOMS = 220;

interface View {
  show(note: NoteEvent): void;
  clear(): void;
  dispose(): void;
}

function createView(getNow: () => number): View {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  // Behind everything and hit-testing nothing, written here rather than in the stylesheet so the whole layer arrives and departs with this file.
  Object.assign(canvas.style, {
    position: "fixed",
    inset: "0",
    width: "100%",
    height: "100%",
    zIndex: "0",
    pointerEvents: "none",
  });
  document.body.prepend(canvas);

  const ctx2d = canvas.getContext("2d");
  const hasMatchMedia = typeof matchMedia === "function";
  // Watched rather than sampled once, since it may be toggled while this page is open precisely because it is making someone feel unwell.
  const motionQuery = hasMatchMedia
    ? matchMedia("(prefers-reduced-motion: reduce)")
    : null;
  let reducedMotion = motionQuery ? motionQuery.matches : false;
  const onMotionChange = (event: MediaQueryListEvent): void => {
    reducedMotion = event.matches;
    if (reducedMotion) for (const b of blooms) b.rise = 0;
  };
  motionQuery?.addEventListener("change", onMotionChange);

  const darkQuery = hasMatchMedia
    ? matchMedia("(prefers-color-scheme: dark)")
    : null;
  let dark = darkQuery ? darkQuery.matches : true;
  const onSchemeChange = (event: MediaQueryListEvent): void => {
    dark = event.matches;
  };
  darkQuery?.addEventListener("change", onSchemeChange);

  let pending: Pending[] = [];
  let blooms: Bloom[] = [];
  let raf = 0;
  /** True between the first note of a stretch of playing and the piece stopping. */
  let playing = false;
  let width = 1;
  let height = 1;
  let lastFrame = 0;
  /** Smoothed activity level, used to breathe the background. */
  let glow = 0;

  const resize = (): void => {
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    width = Math.max(1, rect.width);
    height = Math.max(1, rect.height);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx2d?.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const observer =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => resize())
      : null;
  observer?.observe(canvas);
  resize();

  const xFor = (midi: number): number => {
    const t = (midi - MIN_MIDI) / (MAX_MIDI - MIN_MIDI);
    // Inset so nothing is clipped at the edges.
    return (0.07 + t * 0.86) * width;
  };

  const spawn = (p: Pending): void => {
    const strength = clamp(p.velocity, 0.08, 1);
    const longNote = Math.min(1, p.duration / 4);
    blooms.push({
      x: xFor(p.midi),
      // Bass sits low, melody high — the picture mirrors the keyboard's register.
      y: height * (p.role === "bass" ? 0.86 : p.role === "harmony" ? 0.7 : 0.5),
      radius: (p.role === "bass" ? 34 : 22) + strength * 46 + longNote * 14,
      rise: reducedMotion ? 0 : 9 + strength * 16,
      // Captured per bloom so a mid-flight change of preference cannot make one that is already on screen jump size.
      grow: reducedMotion ? 0 : 0.75,
      age: 0,
      life: 2.6 + longNote * 3.4 + strength * 1.2,
      strength,
      role: p.role,
    });
    if (blooms.length > MAX_BLOOMS)
      blooms.splice(0, blooms.length - MAX_BLOOMS);
  };

  // Requests one frame at a time and asks for the next itself, so nothing keeps turning over once the piece and its fading blooms are both done.
  const wake = (): void => {
    if (raf !== 0 || document.hidden) return;
    raf = requestAnimationFrame(frame);
  };

  const sleep = (): void => {
    if (raf !== 0) cancelAnimationFrame(raf);
    raf = 0;
  };

  function frame(): void {
    raf = 0;
    if (!ctx2d) return;

    const now = getNow();
    const wall = performance.now() / 1000;
    const dt = lastFrame === 0 ? 0.016 : Math.min(0.05, wall - lastFrame);
    lastFrame = wall;

    // Releases any notes whose moment has arrived, rebuilding the queue only when something fired so an idle frame allocates nothing.
    let due = 0;
    for (const p of pending) {
      if (p.at > now) continue;
      spawn(p);
      due++;
    }
    if (due > 0) {
      pending = pending.filter((p) => p.at > now);
      glow = Math.min(1, glow + due * 0.09);
    }
    glow *= 0.985;

    ctx2d.clearRect(0, 0, width, height);

    const palette = ROLE_COLOUR[dark ? "dark" : "light"];

    if (dark) {
      const cx = width * 0.5;
      const cy = height * 0.58;
      const halo = ctx2d.createRadialGradient(
        cx,
        cy,
        0,
        cx,
        cy,
        Math.max(width, height) * 0.75,
      );
      // The halo breathing with the music is motion too, so it is held still when motion is not wanted.
      halo.addColorStop(
        0,
        `rgba(72, 62, 48, ${0.16 + (reducedMotion ? 0.08 : glow * 0.2)})`,
      );
      halo.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx2d.fillStyle = halo;
      ctx2d.fillRect(0, 0, width, height);
    }

    ctx2d.globalCompositeOperation = dark ? "lighter" : "multiply";
    for (const b of blooms) {
      b.age += dt;
      b.y -= b.rise * dt;
      const t = b.age / b.life;
      if (t >= 1) continue;

      // Quick swell, long fade — the shape of a struck string.
      const envelope =
        t < 0.08 ? t / 0.08 : Math.pow(1 - (t - 0.08) / 0.92, 1.9);
      // `multiply` darkens cumulatively, so light mode needs a gentler hand.
      const alpha = envelope * (0.12 + b.strength * 0.38) * (dark ? 1 : 0.95);
      if (alpha <= 0.002) continue;

      // Blooms swell as they fade unless motion is unwanted, in which case removing this cross-fade too would just look broken.
      const r = b.radius * (1 + t * b.grow);
      const [cr, cg, cb] = palette[b.role];
      const g = ctx2d.createRadialGradient(b.x, b.y, 0, b.x, b.y, r);
      g.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, ${alpha})`);
      g.addColorStop(0.45, `rgba(${cr}, ${cg}, ${cb}, ${alpha * 0.32})`);
      g.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, 0)`);
      ctx2d.fillStyle = g;
      ctx2d.beginPath();
      ctx2d.arc(b.x, b.y, r, 0, Math.PI * 2);
      ctx2d.fill();
    }
    ctx2d.globalCompositeOperation = "source-over";

    blooms = blooms.filter((b) => b.age < b.life);
    if (playing || blooms.length > 0 || pending.length > 0) wake();
  }

  // Measured: without this, thirty seconds hidden bloomed every queued note into one catch-up frame at 8.5x normal ink, so the queue is dropped rather than resumed on return.
  const onVisibility = (): void => {
    if (document.hidden) {
      sleep();
      pending = [];
      blooms = [];
      return;
    }
    lastFrame = 0;
    resize();
    wake();
  };
  document.addEventListener("visibilitychange", onVisibility);

  return {
    show(note) {
      playing = true;
      if (document.hidden) return;
      pending.push({
        at: note.time,
        midi: note.midi,
        velocity: note.velocity,
        duration: note.duration,
        role: note.role,
      });
      // Bounded anyway, against an audio clock that stops advancing, though the lookahead it normally holds is only seconds.
      if (pending.length > 512) pending = pending.slice(-256);
      wake();
    },
    clear() {
      playing = false;
      pending = [];
      blooms = [];
      // One last frame, to wipe what is on screen rather than freeze it there.
      wake();
    },
    dispose() {
      sleep();
      document.removeEventListener("visibilitychange", onVisibility);
      motionQuery?.removeEventListener("change", onMotionChange);
      darkQuery?.removeEventListener("change", onSchemeChange);
      observer?.disconnect();
      canvas.remove();
    },
  };
}
