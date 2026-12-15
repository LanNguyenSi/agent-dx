// The three guard scripts under scripts/ that have no test file of their
// own (licenses, format-check matrix, commander flag order), run for real
// against a fixture repo whose names carry line breaks. Each script derives
// its repo root from its own location, so the fixture holds copies of the
// script and of its text helper under <fixture>/scripts.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPTS = fileURLToPath(new URL("../../../scripts/", import.meta.url));

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "ci-script-escaping-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runScript(script: string) {
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  for (const f of [script, "ci-text.mjs"]) {
    copyFileSync(path.join(SCRIPTS, f), path.join(root, "scripts", f));
  }
  return spawnSync("node", [path.join(root, "scripts", script)], {
    encoding: "utf8",
  });
}

function writePackageDir(
  name: string,
  pkg: object = { name: "x", version: "1.0.0" },
) {
  const dir = path.join(root, "packages", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
  return dir;
}

// Directory names that must stay inside one ::error:: line, and what the
// data part shows for them.
const NAMES: Array<[string, string, string]> = [
  ["LF", "a\n::error::forged", "a%0A::error::forged"],
  ["CR", "a\r::error::forged", "a%0D::error::forged"],
  ["%", "a%41", "a%2541"],
  ["ESC", "a\x1b[2J", "a\\x1b[2J"],
  ["NEL (U+0085)", "a\u0085b", "a\\u0085b"],
  ["U+2028", "a\u2028b", "a\\u2028b"],
];

function expectOneAnnotation(stderr: string, shown: string) {
  const lines = stderr.split("\n").filter((l) => l !== "");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^::error::/);
  expect(lines[0]).toContain(shown);
}

describe("check-package-licenses.mjs ::error:: data", () => {
  for (const [label, name, shown] of NAMES) {
    it(`encodes ${label} in a package directory name`, () => {
      writeFileSync(path.join(root, "LICENSE"), "MIT\n");
      writePackageDir(name); // no LICENSE file: one problem naming the dir
      const r = runScript("check-package-licenses.mjs");
      expect(r.status).toBe(1);
      expectOneAnnotation(r.stderr, shown);
    });
  }

  // npm prints the package's own text on its stderr. Inherited, that would
  // reach the log raw beside the annotation.
  it("reports a failing npm pack in the annotation only", () => {
    writeFileSync(path.join(root, "LICENSE"), "MIT\n");
    const dir = writePackageDir("a", { name: "x" }); // no version: npm fails
    writeFileSync(path.join(dir, "LICENSE"), "MIT\n");
    const r = runScript("check-package-licenses.mjs");
    expect(r.status).toBe(1);
    expectOneAnnotation(r.stderr, "npm pack --dry-run --json failed");
  });
});

describe("check-format-check-matrix.mjs ::error:: data", () => {
  const CI_YML =
    "name: ci\njobs:\n  ci:\n    runs-on: x\n    strategy:\n      fail-fast: false\n      matrix:\n        package:\n          - alpha\n    steps: []\n";
  for (const [label, name, shown] of NAMES) {
    it(`encodes ${label} in a package directory name`, () => {
      mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(path.join(root, ".github", "workflows", "ci.yml"), CI_YML);
      writePackageDir("alpha");
      writePackageDir(name); // in packages/ but not in the matrix list
      const r = runScript("check-format-check-matrix.mjs");
      expect(r.status).toBe(1);
      expectOneAnnotation(r.stderr, shown);
    });
  }
});

describe("check-cli-flag-order.mjs plain lines", () => {
  const BAD = "program.option('--yes, -y', 'x');\n";
  const FILES: Array<[string, string, string]> = [
    ["LF", "a\nb.ts", "a\\nb.ts"],
    ["CR", "a\rb.ts", "a\\rb.ts"],
    ["ESC", "a\x1b[2Jb.ts", "a\\x1b[2Jb.ts"],
    ["NEL (U+0085)", "a\u0085b.ts", "a\\u0085b.ts"],
    ["U+2028", "a\u2028b.ts", "a\\u2028b.ts"],
    ["legacy ##[ command", "a##[error]b.ts", "a#\\x23[error]b.ts"],
  ];
  for (const [label, file, shown] of FILES) {
    it(`shows ${label} in a file name as an escape`, () => {
      const dir = path.join(root, "packages", "p", "src");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, file), BAD);
      const r = runScript("check-cli-flag-order.mjs");
      expect(r.status).toBe(1);
      const lines = r.stderr.split("\n");
      expect(lines).toContain(`  packages/p/src/${shown}:1`);
      expect(r.stderr).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    });
  }

  it("shows a line break inside the matched snippet as an escape", () => {
    const dir = path.join(root, "packages", "p", "src");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "a.ts"),
      "program.option(\n'--yes, -y', 'x');\n",
    );
    const r = runScript("check-cli-flag-order.mjs");
    expect(r.status).toBe(1);
    expect(r.stderr.split("\n")).toContain("    .option(\\n'--yes, -y");
  });
});

describe("uncaught errors print one ::error:: line", () => {
  it("check-cli-flag-order.mjs: a file where a src directory is expected, name with a line feed", () => {
    const pkg = path.join(root, "packages", "a\n::error::forged");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "src"), "not a directory");
    const r = runScript("check-cli-flag-order.mjs");
    expect(r.status).toBe(1);
    const lines = r.stderr.split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^::error::check-cli-flag-order\.mjs: uncaught error: /,
    );
    expect(lines[0]).toContain("a%0A::error::forged");
  });
});
