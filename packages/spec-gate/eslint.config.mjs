import js from "@eslint/js";
import tsParser from "@typescript-eslint/parser";

export default [
  {
    ignores: ["dist/**", "test/fixtures/**", ".tmp-cli-*/**"],
  },
  js.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: "module",
    },
    rules: {
      // TypeScript's own checker owns declaration tracking, so the
      // core no-undef rule from js.configs.recommended would only
      // produce false positives here (the standard typescript-eslint
      // guidance: https://typescript-eslint.io/getting-started#-no-undef).
      "no-undef": "off",
    },
  },
  {
    // The lint is the lower layer: `state` (the verbs that write a spec)
    // builds on it, never the other way round. A shared reader or rule
    // belongs in `formats` or in `lint` itself.
    files: ["src/lint/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/state", "**/state/**"],
              message:
                "src/lint must not import src/state: move the shared code to src/formats or src/lint.",
            },
          ],
        },
      ],
      // The import-path rule above sees only static imports: close the
      // dynamic spellings (`import("../state/x")`, `require("../state/x")`).
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ImportExpression[source.type='Literal'][source.value=/(^|\\/)state(\\/|$)/]",
          message:
            "src/lint must not import src/state: move the shared code to src/formats or src/lint.",
        },
        {
          selector:
            "CallExpression[callee.name='require'][arguments.0.type='Literal'][arguments.0.value=/(^|\\/)state(\\/|$)/]",
          message:
            "src/lint must not import src/state: move the shared code to src/formats or src/lint.",
        },
        {
          selector:
            "CallExpression[callee.type='CallExpression'][callee.callee.name='createRequire'][arguments.0.type='Literal'][arguments.0.value=/(^|\\/)state(\\/|$)/]",
          message:
            "src/lint must not import src/state: move the shared code to src/formats or src/lint.",
        },
      ],
    },
  },
];
