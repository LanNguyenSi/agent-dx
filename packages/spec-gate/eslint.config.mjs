import js from "@eslint/js";
import tsParser from "@typescript-eslint/parser";

// Every write to stdout and stderr goes through the writers of src/cli.ts,
// which withhold the token and escape what they print, so no other code of src
// may reach a stream.
const STREAM_MESSAGE =
  "write through the writers of src/cli.ts, which withhold the token";
const STREAM = "/^std(out|err)$/";
const WRITE_CALL =
  "/^(write|writeSync|writeFile|writeFileSync|appendFile|appendFileSync)$/";
const STREAM_SELECTORS = [
  `MemberExpression[object.name='process'][property.name=${STREAM}]`,
  `MemberExpression[object.name='process'][property.value=${STREAM}]`,
  `MemberExpression[object.property.name='process'][property.name=${STREAM}]`,
  `VariableDeclarator[init.name='process'] > ObjectPattern > Property[key.name=${STREAM}]`,
  `ImportDeclaration[source.value=/^(node:)?process$/] > ImportSpecifier[imported.name=${STREAM}]`,
  "ImportDeclaration[source.value=/^(node:)?console$/]",
  `CallExpression[callee.property.name=${WRITE_CALL}][arguments.0.value=1]`,
  `CallExpression[callee.property.name=${WRITE_CALL}][arguments.0.value=2]`,
  `CallExpression[callee.name=${WRITE_CALL}][arguments.0.value=1]`,
  `CallExpression[callee.name=${WRITE_CALL}][arguments.0.value=2]`,
  "Literal[value=/^\\u002Fdev\\u002F(stdout|stderr|tty)$/]",
  "MemberExpression[object.name='process'][property.name='emitWarning']",
  "Property[key.name='stdio'] Literal[value='inherit']",
].map((selector) => ({ selector, message: STREAM_MESSAGE }));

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
    files: ["src/**/*.ts"],
    rules: {
      "no-console": "error",
      "no-restricted-syntax": ["error", ...STREAM_SELECTORS],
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
      // This replaces the options of the block above for these files, so the
      // stream selectors are named again.
      "no-restricted-syntax": [
        "error",
        ...STREAM_SELECTORS,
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
