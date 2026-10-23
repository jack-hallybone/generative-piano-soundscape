// The rules `tsc` cannot see, since type safety is tsconfig's job.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

export default tseslint.config(
  // Read-only copies (see each file's header): a copy is never changed here, so this project's lint rules must not judge it; only its canonical version changes.
  { ignores: ["scripts/secrets-scan.mjs", "scripts/license-check.mjs"] },
  // node_modules is ignored by ESLint itself by default; only dist needs stating.
  { ignores: ["dist/"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    // Type-aware rules need a program, so TypeScript only.
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    // `let x; ...closure reads x...; x = value` is used deliberately in the synth, and stock `prefer-const` rejects it.
    rules: { "prefer-const": ["error", { ignoreReadBeforeAssign: true }] },
  },
  {
    // Plain JS is outside the TS project, so untyped rules and explicit globals, rather than a parser error.
    files: ["**/*.{js,mjs}"],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      globals: {
        AudioScheduledSourceNode: "readonly",
        console: "readonly",
        document: "readonly",
        location: "readonly",
        navigator: "readonly",
        process: "readonly",
        URL: "readonly",
        window: "readonly",
      },
    },
  },
  prettier,
);
