/**
 * The rule of `eslint.config.mjs` that keeps stderr behind the one writer of
 * `src/cli.ts`, asked through ESLint itself. A file of its own: no other test
 * reads the lint configuration.
 */
import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({
  cwd: fileURLToPath(new URL("..", import.meta.url)),
});

async function rules(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result!.messages.map((m) => m.ruleId ?? m.message);
}

describe("lint: stderr has one writer", () => {
  it.each([
    ["a write", "src/cli.ts", 'process.stderr.write("x");\n'],
    ["a computed write", "src/cli.ts", 'process["stderr"].write("x");\n'],
    // `src/lint` has options of its own for the same rule.
    ["a write in src/lint", "src/lint/x.ts", 'process.stderr.write("x");\n'],
    [
      "a destructured stream",
      "src/x.ts",
      'const { stderr } = process;\nstderr.write("x");\n',
    ],
    [
      "an imported stream",
      "src/x.ts",
      'import { stderr } from "node:process";\nstderr.write("x");\n',
    ],
  ])("refuses %s", async (_label, filePath, code) => {
    expect(await rules(code, filePath)).toEqual(["no-restricted-syntax"]);
  });
});
