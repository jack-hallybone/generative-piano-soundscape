// The built app, driven in a real Chromium against the real `dist/` (run `npm run build && npm run test:browser`, which needs playwright's chromium).

import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { Buffer } from "node:buffer";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const DIST = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "dist",
);

if (!existsSync(join(DIST, "index.html"))) {
  console.error("[app] no dist/ to read — run `npm run build` first.");
  process.exit(1);
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

// A byte-different sw.js is a new deploy to the browser; each bump appends a distinct trailing comment so a further bump is a further new deploy too.
let swDeploy = 0;

/** Static files from dist/, which is all GitHub Pages serves either. */
const server = http.createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? "/").split(/[?#]/u, 1)[0]);
  const file = resolve(
    DIST,
    path === "/" ? "index.html" : path.replace(/^\/+/u, ""),
  );
  if (file !== DIST && !file.startsWith(DIST + sep))
    return res.writeHead(403).end();
  if (!existsSync(file) || !statSync(file).isFile())
    return res.writeHead(404).end();
  let body = readFileSync(file);
  if (path === "/sw.js" && swDeploy > 0) {
    body = Buffer.concat([body, Buffer.from(`\n// deploy ${swDeploy}\n`)]);
  }
  res.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  res.end(body);
});

let origin;
let browser;

before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server.close();
});

/** A page that records anything that broke, and every note handed to the output. */
async function open(context, url = origin) {
  const page = await context.newPage();
  const broken = [];
  page.on("pageerror", (error) => broken.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") broken.push(message.text());
  });
  // Counted at the platform boundary the synth actually uses, so this says "something was scheduled to sound" rather than "the button changed".
  await page.addInitScript(() => {
    window.__started = 0;
    const start = AudioScheduledSourceNode.prototype.start;
    AudioScheduledSourceNode.prototype.start = function (...args) {
      window.__started++;
      return start.apply(this, args);
    };
  });
  await page.goto(url, { waitUntil: "load" });
  return { page, broken };
}

// Polling, not page.waitForFunction: an async predicate there settles on the pending promise itself rather than what it resolves to. update() is re-issued each poll since a lone call can otherwise stall.
async function waitForWaiting(page, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const has = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      reg?.update().catch(() => {});
      return !!reg?.waiting;
    });
    if (has) return;
    await page.waitForTimeout(300);
  }
  throw new Error("a new worker never reached waiting");
}

// Counted from the test, not polled in the page: the self-reload destroys whatever context a page-side poll is running in.
async function waitForLoads(page, getLoads, target, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (getLoads() < target && Date.now() < until) {
    await page.waitForTimeout(100);
  }
}

const registrationState = (page) =>
  page.evaluate(async () => ({
    waiting: !!(await navigator.serviceWorker.getRegistration())?.waiting,
    controlled: !!navigator.serviceWorker.controller,
  }));

// page.close() can return before the closed window's lock is released, and the next reload would then still see it.
async function waitForOwnLockOnly(page, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const held = await page.evaluate(
      async () =>
        (await navigator.locks.query()).held.filter(
          (lock) => lock.name === "generative-piano-soundscape-window",
        ).length,
    );
    if (held <= 1) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

test("Begin plays: notes reach the output, and nothing throws on the way", async () => {
  const context = await browser.newContext();
  const { page, broken } = await open(context);

  // A class setting `display` at equal CSS specificity to the browser's own `[hidden]` rule can silently win, leaving a "hidden" panel on screen.
  assert.equal(await page.locator("#panel").isHidden(), true);

  await page.getByRole("button", { name: "Begin" }).click();
  await page.getByRole("button", { name: "Pause" }).waitFor();
  await page.waitForFunction(() => window.__started > 0, null, {
    timeout: 10_000,
  });

  assert.equal(await page.locator("#status").isHidden(), true);
  assert.deepEqual(broken, []);
  await context.close();
});

test("the address bar is the state: a change survives a reload", async () => {
  const context = await browser.newContext();
  const { page, broken } = await open(context);

  await page.getByRole("button", { name: "Shape the piece" }).click();
  await page.locator("#pace").fill("0.9");
  // The fragment is written on a trailing timer, so wait for it rather than for a fixed delay.
  await page.waitForFunction(() => location.hash.includes("pace=0.90"));

  await page.reload({ waitUntil: "load" });
  assert.equal(await page.locator("#pace").inputValue(), "0.9");

  // Volume and rain volume are the listener's own: neither is written to the link nor read back from one, so nothing anyone sends can raise them.
  assert.equal(
    await page.evaluate(() => /volume|rain=/u.test(location.hash)),
    false,
  );
  assert.deepEqual(broken, []);
  await context.close();
});

test("a link pasted over the open page takes effect and isn't written over", async () => {
  const context = await browser.newContext();
  const { page, broken } = await open(context);

  await page.getByRole("button", { name: "Shape the piece" }).click();
  await page.locator("#volume").fill("0.4");
  await page.locator("#rain").fill("0.2");
  // A change just before the paste leaves a fragment write pending, which once wrote the old settings back over the pasted ones.
  await page.locator("#pace").fill("0.3");
  await page.evaluate(() => {
    location.hash = "pace=0.90";
  });
  await page.waitForFunction(
    () => document.querySelector("#pace")?.value === "0.9",
  );
  // The pending write then spells out the whole fragment, from the pasted settings.
  await page.waitForFunction(() => location.hash.includes("&"));
  assert.equal(
    await page.evaluate(() => location.hash.includes("pace=0.90")),
    true,
  );
  assert.equal(await page.locator("#volume").inputValue(), "0.4");
  assert.equal(await page.locator("#rain").inputValue(), "0.2");
  assert.deepEqual(broken, []);
  await context.close();
});

test("Space activates a focused button, not a global play/pause shortcut", async () => {
  const context = await browser.newContext();
  const { page, broken } = await open(context);

  // A global keydown handler once treated Space as play/pause regardless of focus, so tabbing to any other button and pressing Space toggled playback instead of running the button's own action.
  const panelToggle = page.getByRole("button", { name: "Shape the piece" });
  await panelToggle.focus();
  await page.keyboard.press(" ");
  await page.getByRole("button", { name: "Hide controls" }).waitFor();
  assert.equal(await page.locator("#panel").isHidden(), false);

  const copyLink = page.getByRole("button", { name: "Copy link" });
  await copyLink.focus();
  await page.keyboard.press(" ");
  // Either outcome proves the click handler ran (a headless context may deny clipboard access); what matters here is that it ran at all.
  await page.waitForFunction(
    () => document.getElementById("copy-link")?.textContent !== "Copy link",
  );

  // Neither Space press reached a global shortcut: playback never started.
  assert.equal(
    await page.getByRole("button", { name: "Begin" }).isVisible(),
    true,
  );
  assert.deepEqual(broken, []);
  await context.close();
});

test("once the worker has installed, the app opens with the network dead", async () => {
  const context = await browser.newContext();
  const { page } = await open(context);
  // Wrapped in `waitForFunction` for its timeout, since a worker that never registers leaves `serviceWorker.ready` unresolved and the suite would hang where it should report.
  await page.waitForFunction(
    () => navigator.serviceWorker.ready.then(() => true),
    null,
    { timeout: 15_000 },
  );

  await context.setOffline(true);
  const offline = await context.newPage();
  await offline.goto(origin, { waitUntil: "load" });
  await offline.getByRole("button", { name: "Begin" }).waitFor();

  await context.close();
});

test("a reload switches to a waiting worker when no other window is open", async () => {
  const context = await browser.newContext();
  const { page: installer } = await open(context);
  await installer.evaluate(() => navigator.serviceWorker.ready);
  const { page } = await open(context);
  await page.evaluate(() => navigator.serviceWorker.ready);
  // Only the installer's own window lock stood in the way; closing it leaves `page` alone.
  await installer.close();

  swDeploy++;
  await waitForWaiting(page);

  let loads = 0;
  // DOMContentLoaded, not load: the self-reload can replace the reloaded document before its load event fires.
  page.on("domcontentloaded", () => loads++);
  await page.reload();
  await waitForLoads(page, () => loads, 2);

  assert.equal(
    loads,
    2,
    "expected the manual reload plus one automatic self-reload",
  );
  assert.deepEqual(
    await registrationState(page),
    { waiting: false, controlled: true },
    "the reloaded page should be controlled with nothing left waiting",
  );
  await context.close();
});

test("a second open window blocks the switch until it closes", async () => {
  const context = await browser.newContext();
  const { page: pageA } = await open(context);
  await pageA.evaluate(() => navigator.serviceWorker.ready);
  // Loaded after the current worker already controls things, so it's controlled by it too and holds its own window lock.
  const { page: pageB } = await open(context);
  await pageB.evaluate(() => navigator.serviceWorker.ready);

  swDeploy++;
  await waitForWaiting(pageA);

  let loads = 0;
  // DOMContentLoaded, not load: the self-reload can replace the reloaded document before its load event fires.
  pageA.on("domcontentloaded", () => loads++);
  await pageA.reload();
  // Until this reload's own update check is over, not for a set time: on a busy machine the check, which waits a quarter of a second while another window is open, can outlast a set wait, and if it is still running when that window closes it rightly takes the update. The mark is set where src/main.ts starts the check.
  await pageA.waitForFunction(
    () => window.performance.getEntriesByName("update-checked").length > 0,
    undefined,
    { timeout: 20_000 },
  );
  await pageA.waitForTimeout(1000);
  assert.equal(
    loads,
    1,
    "reloaded more than once while a second window was still open",
  );
  assert.ok(
    (await registrationState(pageA)).waiting,
    "the waiting worker was taken over while a second window was open",
  );

  await pageB.close();
  assert.ok(
    await waitForOwnLockOnly(pageA),
    "the closed window still holds its lock",
  );
  loads = 0;
  await pageA.reload();
  await waitForLoads(pageA, () => loads, 2);
  assert.equal(
    loads,
    2,
    "expected the manual reload plus one automatic self-reload",
  );
  assert.deepEqual(
    await registrationState(pageA),
    { waiting: false, controlled: true },
    "the reloaded page should be controlled with nothing left waiting",
  );
  await context.close();
});
