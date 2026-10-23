import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { VitePWA } from "vite-plugin-pwa";

/** Prepends the MIT notice to the built worker, which carries the Workbox runtime inline, since Workbox's build emits none and the browser fetches the worker without the page. */
const workboxNotice = () => ({
  name: "workbox-licence",
  apply: "build" as const,
  enforce: "post" as const,
  closeBundle: (): void => {
    const notices = readFileSync(
      new URL("./THIRD-PARTY-NOTICES.md", import.meta.url),
      "utf8",
    );
    // Keyed to the "## Workbox ... — MIT" heading scripts/notices.mjs writes, not to the licence text itself (which has no title line of its own).
    const block = notices.match(
      /^## Workbox [^\n]*— MIT\n\n[\s\S]*?\n```\n([\s\S]*?)\n```/mu,
    )?.[1];
    if (block === undefined)
      throw new Error(
        "[workbox-licence] no Workbox — MIT block in THIRD-PARTY-NOTICES.md",
      );

    const banner = `/*\n${block
      .split("\n")
      .map((line) => ` * ${line}`.trimEnd())
      .join("\n")}\n */\n`;

    const file = resolve("dist", "sw.js");
    if (!existsSync(file))
      throw new Error(
        "[workbox-licence] no worker in dist/ to carry the notice",
      );
    writeFileSync(file, banner + readFileSync(file, "utf8"));
  },
});

/* The footer links to this file, so it ships in dist/; workboxNotice still banners sw.js, which is fetched on its own. */
const publishNotices = () => ({
  name: "publish-notices",
  apply: "build" as const,
  enforce: "post" as const,
  closeBundle: (): void => {
    copyFileSync(
      new URL("./THIRD-PARTY-NOTICES.md", import.meta.url),
      resolve("dist", "THIRD-PARTY-NOTICES.md"),
    );
  },
});

// Read once, alongside the other build-time reads above, rather than hardcoding a second copy of the name.
const cacheId = (
  JSON.parse(
    readFileSync(new URL("./package.json", import.meta.url), "utf8"),
  ) as { name: string }
).name;

export default defineConfig({
  plugins: [
    VitePWA({
      // Precaches the built page, its two hashed assets and the install icons; `cacheId` namespaces the cache, since `caches` is origin-wide on shared github.io.
      workbox: {
        cacheId,
        // One self-contained sw.js: a separate runtime chunk needs a module loader whose Apache-2.0 notice the minifier strips.
        inlineWorkboxRuntime: true,
        globPatterns: ["**/*.{html,js,css,svg,png,webmanifest}"],
        // Without this, the SPA fallback answers every same-scope navigation once the worker is active, so opening THIRD-PARTY-NOTICES.md would get index.html instead.
        navigateFallbackDenylist: [/\.md$/u],
      },
      // src/main.ts registers the worker itself; a second, injected registration would be an inline script the page's CSP refuses.
      injectRegister: null,
      manifest: {
        name: "Generative Piano Soundscape",
        short_name: "Generative Piano",
        description:
          "A gentle, generative soundscape: minimal piano with rain and distant thunder, composed live in the browser.",
        lang: "en",
        start_url: "./",
        scope: "./",
        display: "standalone",
        background_color: "#f6f1ea",
        theme_color: "#f6f1ea",
        icons: [
          { src: "./icon.svg", sizes: "any", type: "image/svg+xml" },
          { src: "./icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "./icon-512.png", sizes: "512x512", type: "image/png" },
          {
            src: "./icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
    }),
    workboxNotice(),
    publishNotices(),
  ],
  // Relative, so the build works from any sub-path.
  base: "./",
  build: {
    modulePreload: { polyfill: false },
    target: "es2022",
    // Naming versions that implement `light-dark()` natively stops Lightning CSS rewriting it into an OS-driven polyfill for older targets.
    cssTarget: ["chrome123", "firefox128", "safari17.5"],
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
