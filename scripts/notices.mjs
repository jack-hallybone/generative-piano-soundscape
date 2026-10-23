// Writes THIRD-PARTY-NOTICES.md from the licences in the lockfile, which every build and dev start runs first (it's gitignored, never committed); MIT, ISC and BSD-2-Clause all require their notice to travel with the code, so this appends every shipped package's own licence text in full, from package-lock.json rather than node_modules (read only for licence text).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUTPUT = join(ROOT, "THIRD-PARTY-NOTICES.md");
const LICENCE_FILES = [
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt",
  "LICENCE",
  "LICENCE.md",
];

const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
if (lock.lockfileVersion < 3) {
  throw new Error(
    `package-lock.json is version ${lock.lockfileVersion}; this script needs 3 or newer.`,
  );
}

// The lockfile is input, not truth: each name below becomes a filesystem path whose contents get published, so a key that isn't a plain package name refuses the whole document rather than being silently skipped.
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

// This project has no runtime dependencies (every lockfile entry is dev:true), but obligation isn't only about runtime deps: workbox-core is dev-only yet workbox-build inlines into the shipped service worker, and the piano glyph's path data was hand-copied from lucide-static rather than installed — both transcribed here from the existing THIRD-PARTY-NOTICES.md.
const BUNDLED = [
  {
    name: "Workbox",
    version: JSON.parse(
      readFileSync(
        join(ROOT, "node_modules/workbox-core/package.json"),
        "utf8",
      ),
    ).version,
    licence: "MIT",
    from: "node_modules/workbox-core/LICENSE",
    what:
      "The offline worker is built with [Workbox](https://github.com/GoogleChrome/workbox). " +
      "The browser fetches `dist/sw.js`, which carries the Workbox runtime inline, on its " +
      "own, without the page, so the build prepends the notice below to it — Workbox's own " +
      "output carries none.",
  },
  {
    // Not an npm package — lucide-static is not a dependency here, so there is no node_modules copy to read the version or licence text from; both are vendored.
    name: "Lucide",
    version: "0.545.0",
    licence: "ISC",
    from: "licenses/lucide-ISC.txt",
    what:
      'The piano glyph and the "Shape the piece" toggle\'s chevron are ' +
      "[Lucide](https://lucide.dev)'s `piano` and `chevron-down`. **The path data was " +
      "copied from `lucide-static` 0.545.0** and is byte-identical to it; name that " +
      "version when re-checking either glyph, because upstream has since redrawn some " +
      "icons. Nothing departs from the drawn originals: both are at Lucide's own " +
      "`stroke-width` 2, and the only liberties are the `transform` that sizes the piano " +
      "into its 64-unit tile, the chevron's rotation on toggle, and the colours they are " +
      "painted in.\n\n" +
      "`public/icon.svg`, `public/icon-maskable.svg` and the two favicon SVGs beside them " +
      "each carry the notice below in full, since each is also fetched on its own, apart " +
      "from the page — `index.html`'s inline chevron isn't, so it only points back to " +
      "this file. The PNGs beside the icon SVGs are rasterisations of them and carry the " +
      "same geometry; a PNG has nowhere to put a notice, so this file records it for them.",
  },
  {
    // chevron-down is one of the original Feather Icons glyphs Lucide forked from, so it carries Feather's own grant alongside Lucide's — the piano glyph is Lucide-original and needs no such second notice.
    name: "Lucide (Feather-derived glyphs)",
    version: "0.545.0",
    licence: "MIT",
    from: "licenses/lucide-feather-MIT.txt",
    what:
      "The chevron redistributed above (`chevron-down`) traces back to " +
      "[Feather](https://github.com/feathericons/feather) and carries this additional " +
      "grant alongside Lucide's own.",
  },
];

const read = (path) => {
  const text = readFileSync(path, "utf8").replace(/\r\n?/gu, "\n").trim();
  if (text.includes("```")) {
    throw new Error(
      `${path} contains a code fence and cannot be quoted as one`,
    );
  }
  return text;
};

const packages = Object.entries(lock.packages)
  .filter(([path, node]) => path && !node.dev)
  .map(([path, node]) => {
    const name = path.replace(/^.*node_modules\//u, "");
    if (!PACKAGE_NAME.test(name)) {
      throw new Error(
        `package-lock.json entry "${path}" is not a plain npm package name.`,
      );
    }
    return { name, ...node };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

const sections = packages.map(({ name, version, license }) => {
  const path = LICENCE_FILES.map((file) =>
    join(ROOT, "node_modules", name, file),
  ).find(existsSync);
  const text = path
    ? read(path)
    : `This package publishes no licence file. Declared licence: ${license}.`;
  return `## ${name} ${version} — ${license}\n\n\`\`\`\n${text}\n\`\`\`\n`;
});

const bundled = BUNDLED.map(
  ({ name, version, licence, from, what }) =>
    `## ${name} ${version} — ${licence}\n\n${what}\n\n\`\`\`\n${read(join(ROOT, from))}\n\`\`\`\n`,
);

const output = `# Third-party notices

This application bundles the open source software listed below. Their licence texts are
reproduced in full, as those licences require.

Generated by \`scripts/notices.mjs\` when the app is built.

${[...sections, ...bundled].join("\n")}`;

const summary = `${packages.length} packages${BUNDLED.length ? ` and ${BUNDLED.length} bundled work(s)` : ""}`;

writeFileSync(OUTPUT, output);
console.log(`${OUTPUT}: ${summary}`);
