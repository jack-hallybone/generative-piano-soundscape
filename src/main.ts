/** Wiring: settings <-> UI <-> audio graph <-> composer. */
import "./style.css";

import {
  DEFAULT_SETTINGS,
  type ModeId,
  type PianoEngine,
  type Settings,
} from "./types";
import { PianoComposer } from "./music/composer";
import { pcName } from "./music/theory";
import { createMasterChain, type MasterChain } from "./audio/master";
import { createSynthPiano } from "./audio/pianoSynth";
import { Scheduler } from "./audio/scheduler";
import { createStorm, type Storm } from "./audio/storm";
import {
  LOCAL_SLIDERS,
  parseSharedSettings,
  randomSettings,
  SETTING_SLIDERS as SLIDERS,
  sharedSettingsFragment,
  sharedSettingsLink,
  type SettingSliderKey as SliderKey,
} from "./settings";
import { buildPanel } from "./ui/panel";
import { withVisualiser } from "./ui/visualiser";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const dom = {
  play: el<HTMLButtonElement>("play"),
  status: el<HTMLParagraphElement>("status"),
  panel: el<HTMLElement>("panel"),
  panelToggle: el<HTMLButtonElement>("panel-toggle"),
  randomise: el<HTMLButtonElement>("randomise"),
  copyLink: el<HTMLButtonElement>("copy-link"),
};

// The controls are the settings model, drawn — see src/ui/panel.ts.
const { sliders, driftKey, root, mode, keyHint } = buildPanel(
  el<HTMLElement>("panel-controls"),
  pcName,
);

/** The defaults, overridden by whatever the address bar names — nothing is kept between visits, so a bare link opens on them. */
function loadSettings(): Settings {
  const settings: Settings = { ...DEFAULT_SETTINGS };
  Object.assign(settings, parseSharedSettings(location.hash));
  return settings;
}

/* Debounced (a full-range drag is 101 `input` events) and written with `replaceState`, since the address bar is a drawing of the settings, not an archive. */
const FRAGMENT_WRITE_MS = 250;
let fragmentTimer: ReturnType<typeof setTimeout> | null = null;

function writeSharedFragment(): void {
  fragmentTimer = null;
  const fragment = sharedSettingsFragment(settings);
  // The fragment is plain ASCII by construction — see `formatRootName` — so this compares like with like rather than with whatever the browser escaped.
  if (location.hash === fragment) return;
  try {
    history.replaceState(null, "", fragment);
  } catch {
    // Nothing to fall back to, and nothing is lost by trying again next time.
  }
}

/** A settings change: the fragment catches up once the moving stops. */
function publishSharedFragment(): void {
  if (fragmentTimer !== null) clearTimeout(fragmentTimer);
  fragmentTimer = setTimeout(writeSharedFragment, FRAGMENT_WRITE_MS);
}

/** Copy link hands out an address, so it takes the pending write first. */
function flushSharedFragment(): void {
  if (fragmentTimer !== null) clearTimeout(fragmentTimer);
  writeSharedFragment();
}

const settings = loadSettings();

interface Audio {
  ctx: AudioContext;
  master: MasterChain;
  engine: PianoEngine;
  composer: PianoComposer;
  scheduler: Scheduler;
  storm: Storm;
}

let audio: Audio | null = null;
let playing = false;
let starting = false;

async function startAudio(): Promise<void> {
  if (audio) return;

  let ctx: AudioContext | null = null;
  let master: MasterChain | null = null;
  let engine: PianoEngine | null = null;
  let storm: Storm | null = null;

  try {
    const Ctor: typeof AudioContext =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    const lowPower = isLowPowerDevice();
    claimPlaybackAudioSession();
    ctx = createContext(Ctor, lowPower);

    // Resumed synchronously inside the gesture, which Safari requires, with the promise awaited before commit.
    const resumePromise = ctx.resume();
    void resumePromise.catch(() => undefined);

    master = createMasterChain(ctx);
    master.setVolume(settings.volume);
    master.setReverb(settings.reverb);
    master.setBrightness(settings.tone);

    /* The visualiser's ONE foothold in this app: it decorates the engine, so dropping the picture is deleting `src/ui/visualiser.ts` and this wrap. */
    engine = withVisualiser(
      ctx,
      createSynthPiano(ctx, settings.tone, { lowPower }),
    );
    engine.output.connect(master.input);

    const composer = new PianoComposer(settings);

    storm = createStorm(ctx);
    storm.output.connect(master.ambienceInput);
    storm.setAmount(settings.storm);
    storm.setLevel(settings.rain);

    const scheduler = new Scheduler({ ctx, composer, engine });

    await resumePromise;
    audio = { ctx, master, engine, composer, scheduler, storm };
  } catch (error) {
    // A failed allocation or resume must not leave an unreachable AudioContext and graph behind; repeated attempts can otherwise exhaust browser limits.
    storm?.dispose();
    engine?.dispose();
    master?.dispose();
    if (ctx && ctx.state !== "closed") {
      try {
        await ctx.close();
      } catch {
        // Preserve the original startup error.
      }
    }
    throw error;
  }
}

/** Phones and small tablets, whose audio thread is the first thing to run out of time — the cause of the crackle that came and went with busy passages. */
function isLowPowerDevice(): boolean {
  const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;
  const cores = navigator.hardwareConcurrency || 8;
  return coarse || cores <= 4;
}

/** Rendering at 32 kHz on a phone roughly halves the audio thread's work (measured: 90 s of a dense passage rendered in 7.3 s rather than 17 s), at the cost of everything above 16 kHz, which a phone speaker barely reproduces. A browser that refuses the rate gets its own. */
const LOW_POWER_SAMPLE_RATE = 32000;

function createContext(
  Ctor: typeof AudioContext,
  lowPower: boolean,
): AudioContext {
  if (lowPower) {
    try {
      return new Ctor({
        latencyHint: "playback",
        sampleRate: LOW_POWER_SAMPLE_RATE,
      });
    } catch {
      // Fall through to the device's own rate.
    }
  }
  return new Ctor({ latencyHint: "playback" });
}

/** iOS mutes Web Audio with the ringer switch unless the page says it is playing media; Safari 17+ has `navigator.audioSession` for that, and elsewhere this does nothing. */
function claimPlaybackAudioSession(): void {
  const session = (navigator as { audioSession?: { type: string } })
    .audioSession;
  if (!session) return;
  try {
    session.type = "playback";
  } catch {
    // Older engines may expose it read-only.
  }
}

/** A coarse timer: nothing in the weather needs to land on a particular beat. */
let stormTimer: ReturnType<typeof setInterval> | null = null;

function startStormScheduling(): void {
  if (stormTimer !== null) return;
  const tick = (): void => {
    if (!audio) return;
    const now = audio.ctx.currentTime;
    audio.storm.schedule(now, now + 6);
  };
  tick();
  stormTimer = setInterval(tick, 2000);
}

function stopStormScheduling(): void {
  if (stormTimer === null) return;
  clearInterval(stormTimer);
  stormTimer = null;
}

async function beginPlayback(): Promise<void> {
  const state = audio;
  if (!state) return;
  await state.ctx.resume();
  // stop() fades the weather to zero, so resume must explicitly restore the selected amount.
  state.storm.setAmount(settings.storm);
  try {
    state.scheduler.start();
    startStormScheduling();
    playing = true;
  } catch (error) {
    state.scheduler.stop();
    stopStormScheduling();
    state.storm.stop();
    throw error;
  }
}

async function play(): Promise<void> {
  if (starting) return;
  starting = true;
  setBusy(true);

  try {
    await startAudio();
    await beginPlayback();
  } catch (error) {
    // Context creation, resume, or a local graph allocation can still fail even though startup performs no network fetches or media decoding.
    showError(error);
  } finally {
    starting = false;
    setBusy(false);
    updateTransport();
  }
}

function pause(): void {
  if (!audio) return;
  audio.scheduler.stop();
  stopStormScheduling();
  audio.storm.stop();
  playing = false;
  // Let whatever is still ringing decay naturally before suspending.
  const ctx = audio.ctx;
  setTimeout(() => {
    if (!playing && !starting && ctx.state === "running")
      void ctx.suspend().catch(() => undefined);
  }, 2600);
  updateTransport();
}

function setBusy(busy: boolean): void {
  dom.play.disabled = busy;
}

function showError(error: unknown): void {
  dom.status.textContent =
    error instanceof Error
      ? error.message
      : "Something went wrong starting the audio.";
  dom.status.hidden = false;
}

function updateTransport(): void {
  dom.play.textContent = playing ? "Pause" : audio ? "Continue" : "Begin";
}

const SLIDER_FORMAT: Record<SliderKey, (v: number) => string> = {
  pace: (v) =>
    ["very slow", "slow", "unhurried", "flowing", "moving"][
      bucket(v, 5)
    ] as string,
  density: (v) =>
    ["bare", "sparse", "settled", "full", "dense"][bucket(v, 5)] as string,
  melody: (v) =>
    ["rare", "sparse", "present", "singing", "constant"][
      bucket(v, 5)
    ] as string,
  tone: (v) =>
    ["felt", "soft", "warm", "clear", "open"][bucket(v, 5)] as string,
  reverb: (v) =>
    ["dry", "close", "room", "hall", "cathedral"][bucket(v, 5)] as string,
  // Measured: mid-travel sits the weather ~20 dB under the piano and the top ~12 dB under, so "downpour" belongs near the end of the range.
  storm: (v) =>
    v < 0.02
      ? "clear"
      : (["drizzle", "light rain", "steady rain", "downpour", "storm"][
          bucket(v, 5)
        ] as string),
  rain: (v) =>
    v < 0.02
      ? "off"
      : (["faint", "soft", "balanced", "forward", "loud"][
          bucket(v, 5)
        ] as string),
  volume: (v) => `${Math.round(v * 100)}`,
};

function bucket(v: number, n: number): number {
  return Math.max(0, Math.min(n - 1, Math.floor(v * n)));
}

/** The filled part of a slider's track, drawn by CSS from this one property. */
function paintFill(input: HTMLInputElement): void {
  input.style.setProperty("--fill", `${Number(input.value) * 100}%`);
}

function syncControls(): void {
  for (const k of SLIDERS) {
    const { input, out } = sliders[k];
    input.value = String(settings[k]);
    out.textContent = SLIDER_FORMAT[k](settings[k]);
    paintFill(input);
  }
  driftKey.checked = settings.driftKey;
  root.value = String(settings.rootPc);
  mode.value = settings.mode;
  // While the key wanders, Root and Mode set the key the piece returns to, not the one sounding now — which reads as a broken control unless it is said.
  keyHint.textContent = settings.driftKey
    ? "The piece wanders away from this and returns to it."
    : "";
}

/** Every route that changes settings ends here, so the address bar and the running graph are brought back into step in one place. */
function applySettingsChange(): void {
  publishSharedFragment();
  if (!audio) return;
  audio.master.setVolume(settings.volume);
  audio.master.setReverb(settings.reverb);
  audio.master.setBrightness(settings.tone);
  audio.composer.updateSettings(settings);
  audio.storm.setAmount(settings.storm);
  audio.storm.setLevel(settings.rain);
  audio.engine.setTone(settings.tone);
}

function bindControls(): void {
  syncControls();

  for (const k of SLIDERS) {
    sliders[k].input.addEventListener("input", () => {
      settings[k] = Number(sliders[k].input.value);
      sliders[k].out.textContent = SLIDER_FORMAT[k](settings[k]);
      paintFill(sliders[k].input);
      applySettingsChange();
    });
  }

  driftKey.addEventListener("change", () => {
    settings.driftKey = driftKey.checked;
    applySettingsChange();
    syncControls();
  });

  root.addEventListener("change", () => {
    settings.rootPc = Number(root.value);
    applySettingsChange();
  });

  mode.addEventListener("change", () => {
    settings.mode = mode.value as ModeId;
    applySettingsChange();
  });

  // Every control is live, so the piece moves into the new settings over the next bar or two rather than stopping and starting again.
  dom.randomise.addEventListener("click", () => {
    Object.assign(settings, randomSettings(settings));
    syncControls();
    applySettingsChange();
  });

  const copyLink = async (): Promise<void> => {
    try {
      const fragment = sharedSettingsFragment(settings);
      const text = sharedSettingsLink(fragment, location);
      // Takes the pending write first, so what is copied and what is shown cannot disagree.
      flushSharedFragment();
      await navigator.clipboard.writeText(text);
      dom.copyLink.textContent = "Copied";
      dom.copyLink.dataset.done = "true";
    } catch {
      dom.copyLink.textContent = "Copy failed";
    }
    setTimeout(() => {
      dom.copyLink.textContent = "Copy link";
      delete dom.copyLink.dataset.done;
    }, 2000);
  };

  dom.copyLink.addEventListener("click", () => void copyLink());

  dom.panelToggle.addEventListener("click", () => {
    const open = dom.panel.hidden;
    dom.panel.hidden = !open;
    // CSS swaps the two .toggle-label spans off aria-expanded, which keeps the button one width.
    dom.panelToggle.setAttribute("aria-expanded", String(open));
  });

  dom.play.addEventListener("click", () => {
    if (playing) pause();
    else void play();
  });
}

// Lock names are origin-wide and sibling apps share this origin, so this one carries the package name.
const WINDOW_LOCK = "generative-piano-soundscape-window";

// An update downloads in the background and runs from the next reload: a new worker waiting by then takes over, unless another window of this app is still open on the current version.
async function applyWaitingUpdate(): Promise<void> {
  // Asked for before anything else and held until this window closes, so another window's check below always finds this one.
  const locked = new Promise<void>((resolve) => {
    void navigator.locks.request(WINDOW_LOCK, { mode: "shared" }, () => {
      resolve();
      return new Promise(() => {});
    });
  });
  // Asked for at once too, not once the lock is granted: a long boot can hold up the grant, and an update that finished downloading meanwhile must wait for the next reload.
  const waiting = (await navigator.serviceWorker.getRegistration())?.waiting;
  const [navigation] = performance.getEntriesByType(
    "navigation",
  ) as PerformanceNavigationTiming[];
  await locked;
  if (
    !waiting ||
    navigation?.type !== "reload" ||
    !navigator.serviceWorker.controller ||
    (await otherWindowOpen(WINDOW_LOCK))
  ) {
    return;
  }
  navigator.serviceWorker.addEventListener(
    "controllerchange",
    () => location.reload(),
    { once: true },
  );
  waiting.postMessage({ type: "SKIP_WAITING" });
}

// This window holds the lock as well, so a second hold is another window's, or for a moment after a reload the page it replaced, which can still be listed after it has gone: a second hold counts only once it has lasted a quarter of a second.
async function otherWindowOpen(
  name: string,
  start = performance.now(),
): Promise<boolean> {
  const holds =
    (await navigator.locks.query()).held?.filter((lock) => lock.name === name)
      .length ?? 0;
  if (holds < 2 || performance.now() - start >= 250) return holds > 1;
  await new Promise((resolve) => setTimeout(resolve, 25));
  return otherWindowOpen(name, start);
}

/* A new worker installs, precaches and waits rather than prompting, so a playing page keeps the asset set it booted with until a reload (see applyWaitingUpdate); a registration failure is swallowed, since the app still plays without a cache. */
function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  // The update tests wait for this mark to know the check is over, whichever way it went.
  if (navigator.locks)
    void applyWaitingUpdate()
      .catch(() => undefined)
      .finally(() => performance.mark("update-checked"));
  globalThis.addEventListener("load", () => {
    void navigator.serviceWorker.register("./sw.js").catch(() => undefined);
  });
}

function boot(): void {
  bindControls();
  updateTransport();
  registerServiceWorker();

  // A link pasted over this one changes only the fragment, so the page doesn't reload and the controls take it up here. newURL, not location.hash: a pending fragment write can land before this event does.
  globalThis.addEventListener("hashchange", (event) => {
    // The listener's own levels survive a pasted link; everything else is reset to what the link says.
    const own = Object.fromEntries(LOCAL_SLIDERS.map((k) => [k, settings[k]]));
    Object.assign(
      settings,
      { ...DEFAULT_SETTINGS, ...own },
      parseSharedSettings(new URL(event.newURL).hash),
    );
    syncControls();
    applySettingsChange();
  });

  // Browsers suspend audio contexts when a tab is hidden for a long time.
  document.addEventListener("visibilitychange", () => {
    if (
      !document.hidden &&
      playing &&
      audio &&
      audio.ctx.state === "suspended"
    ) {
      void audio.ctx.resume().catch((error: unknown) => {
        pause();
        showError(error);
      });
    }
  });
}

boot();
