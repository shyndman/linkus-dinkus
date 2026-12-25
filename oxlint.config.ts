/** Oxlint configuration enforcing correctness, strict typing, braced control flow, size limits, Promise.withResolvers(), and banning manual type guards. */

import { defineConfig } from "oxlint";

const MAX_NON_TEST_FILE_LINES = 500;
const MAX_NON_TEST_FUNCTION_LINES = 55;

export default defineConfig({
  plugins: ["typescript", "unicorn", "oxc", "import"],
  jsPlugins: [{ name: "eslint-js", specifier: "oxlint-plugin-eslint" }],
  categories: {
    correctness: "error",
  },
  rules: {
    "typescript/no-non-null-assertion": "error",
    "eslint/curly": ["error", "all"],
    "eslint/no-unused-vars": "error",
    "eslint/max-lines": [
      "error",
      {
        max: MAX_NON_TEST_FILE_LINES,
        skipBlankLines: true,
        skipComments: true,
      },
    ],
    "eslint/max-lines-per-function": [
      "error",
      {
        max: MAX_NON_TEST_FUNCTION_LINES,
        skipBlankLines: true,
        skipComments: true,
      },
    ],
    "eslint-js/no-restricted-syntax": [
      "error",
      {
        selector: "NewExpression[callee.name='Promise']",
        message: "Use Promise.withResolvers() instead of new Promise().",
      },
      {
        selector: "TSTypePredicate",
        message:
          "Avoid manual type guards; use a validation library (zod is installed) or ask before adding a type predicate.",
      },
    ],
  },
  ignorePatterns: ["node_modules/**", "service/.venv/**", "snapshots/**", ".worktrees/**"],
  overrides: [
    {
      // Pre-existing oversized file tracked for splitting in Issue #18.
      files: ["src/page-watch/run.ts"],
      rules: {
        "eslint/max-lines": "off",
        "eslint/max-lines-per-function": "off",
      },
    },
    {
      files: ["test/**/*.ts"],
      rules: {
        "eslint/max-lines": "off",
        "eslint/max-lines-per-function": "off",
      },
    },
  ],
});
