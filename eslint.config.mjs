import { defineConfig, globalIgnores } from "eslint/config";
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import stylistic from "@stylistic/eslint-plugin";
import globals from "globals";

// Vertical spacing: code is laid out in paragraphs, with a blank line between logical steps,
// never two. Line length is deliberately not limited.
//
// These rules cover the cases a tool can decide: blocks, multi-line statements, guards, returns
// and comments each get their own paragraph. `npx eslint --fix` applies them. Where a paragraph
// break falls between ordinary one-line statements is a judgement call, made by hand.
const spacing = {
  plugins: { "@stylistic": stylistic },
  rules: {
    "@stylistic/padding-line-between-statements": [
      "error",

      // Anything that ends in a block (if, for, while, try, function) stands on its own.
      { blankLine: "always", prev: "*", next: "block-like" },
      { blankLine: "always", prev: "block-like", next: "*" },

      // So does a statement that spans several lines.
      { blankLine: "always", prev: "*", next: "multiline-expression" },
      { blankLine: "always", prev: "multiline-expression", next: "*" },

      // A run of one-line guards (if (!x) return;) is one paragraph, with a blank line after it.
      { blankLine: "always", prev: "if", next: "*" },
      { blankLine: "any", prev: "if", next: "if" },

      // Leaving a function is set apart from the work before it.
      { blankLine: "always", prev: "*", next: ["return", "throw"] },

      // The imports are separated from the code.
      { blankLine: "always", prev: ["import", "directive"], next: "*" },
      { blankLine: "any", prev: "import", next: "import" },
    ],

    // A comment on its own line starts a new paragraph, unless it opens a block or object.
    "@stylistic/lines-around-comment": [
      "error",
      {
        beforeLineComment: true,
        beforeBlockComment: true,
        allowBlockStart: true,
        allowObjectStart: true,
        allowArrayStart: true,
        allowClassStart: true,
        allowInterfaceStart: true,
        allowTypeStart: true,
      },
    ],

    // One blank line at most, and none hugging the braces.
    "@stylistic/no-multiple-empty-lines": ["error", { max: 1, maxBOF: 0, maxEOF: 0 }],
    "@stylistic/padded-blocks": ["error", "never"],
  },
};

const eslintConfig = defineConfig([
  globalIgnores(["dist/**", "drizzle/**", "node_modules/**"]),

  // Server: TypeScript, compiled to CommonJS and run on Node.
  {
    files: ["src/**/*.ts", "tests/**/*.ts", "drizzle.config.ts", "playwright.config.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: { globals: globals.node },
  },

  // Playwright reads a fixture's dependencies from its destructured first parameter, so a
  // fixture that depends on nothing has to take `{}`.
  {
    files: ["tests/e2e/**/*.ts"],
    rules: { "no-empty-pattern": ["error", { allowObjectPatternsAsParameters: true }] },
  },

  // Frontend: plain scripts loaded by <script> tags, no modules and no build step.
  // `marked` and `DOMPurify` are the globals of the /vendor scripts index.html loads first.
  {
    files: ["public/**/*.js"],
    extends: [js.configs.recommended],
    languageOptions: {
      sourceType: "script",
      globals: { ...globals.browser, marked: "readonly", DOMPurify: "readonly" },
    },
  },

  // app.js also uses renderMarkdown, which markdown.js (loaded before it) defines.
  {
    files: ["public/app.js"],
    languageOptions: { globals: { renderMarkdown: "readonly" } },
  },

  // This file.
  {
    files: ["eslint.config.mjs"],
    extends: [js.configs.recommended],
  },

  spacing,
]);

export default eslintConfig;
