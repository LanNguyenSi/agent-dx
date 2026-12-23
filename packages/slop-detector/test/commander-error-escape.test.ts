/**
 * Built-CLI tests for the commander parse-error channel. Commander echoes
 * the offending argv token straight into every parse-error message and
 * writes it to stderr; src/cli.ts routes that message through the terminal
 * sanitiser (plus the zero-width and bidi controls it leaves) via
 * configureOutput. These run the built `dist/cli.js` so the shipped CLI is
 * exercised, as `test/built-cli.ts` intends. Every control code point is
 * built with String.fromCharCode, never as a raw byte in this source.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureBuilt } from "./built-cli.js";

const packageRoot = path.dirname(import.meta.dirname);
const distCli = path.join(packageRoot, "dist", "cli.js");
const helpFixture = path.join(import.meta.dirname, "fixtures", "help-base.txt");

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const RLO = String.fromCharCode(0x202e);

// True when any code point is a C0 control (except tab and newline), DEL, a
// C1 control, or the right-to-left override: none may reach the terminal raw.
function hasRawControl(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (
      (c >= 0x00 && c <= 0x08) ||
      (c >= 0x0b && c <= 0x1f) ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x202e
    ) {
      return true;
    }
  }
  return false;
}

function run(
  args: string[],
  input = "",
): {
  stdout: string;
  stderr: string;
  status: number | null;
} {
  const r = spawnSync(process.execPath, [distCli, ...args], {
    cwd: packageRoot,
    encoding: "utf8",
    input,
  });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

beforeAll(() => ensureBuilt());

describe("commander parse-error stderr is sanitised", () => {
  it("escapes ESC and BEL in an unknown option and keeps exit code 1", () => {
    const r = run([`--x${ESC}]0;t${BEL}`]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option");
    expect(r.stderr).toContain("\\x1b");
    expect(r.stderr).toContain("\\x07");
    expect(hasRawControl(r.stderr)).toBe(false);
  });

  it("escapes ESC in an unknown command and keeps exit code 1", () => {
    const r = run([`bad${ESC}[31m`]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown command");
    expect(r.stderr).toContain("\\x1b");
    expect(hasRawControl(r.stderr)).toBe(false);
  });

  it("escapes a bidirectional override (U+202E) in an unknown option", () => {
    const r = run([`--x${RLO}`]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option");
    expect(r.stderr).toContain("\\u202e");
    expect(r.stderr).not.toContain(RLO);
    expect(hasRawControl(r.stderr)).toBe(false);
  });

  it("routes a subcommand's unknown option through the same sanitiser", () => {
    const r = run(["check", `--zz${ESC}[31m${BEL}`]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option");
    expect(r.stderr).toContain("\\x1b");
    expect(hasRawControl(r.stderr)).toBe(false);
  });

  it("keeps a multi-line 'Did you mean' message as the same lines", () => {
    const r = run(["chek"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown command 'chek'");
    expect(r.stderr).toContain("(Did you mean check?)");
    expect(r.stderr.trimEnd().split("\n")).toHaveLength(2);
  });
});

describe("the older ##[ workflow command form", () => {
  it.each([
    ["an argument error", ["--x##[group]"], "--x#\\x23[group]", 1],
    [
      "an error line of check",
      ["check", "##[group]nope"],
      "#\\x23[group]nope",
      2,
    ],
  ])("is broken up on stderr in %s", (_name, args, shown, status) => {
    const r = run(args);
    expect(r.status).toBe(status);
    expect(r.stderr).toContain(shown);
    expect(r.stderr).not.toContain("##[");
  });

  it("stays raw in --format json", () => {
    const r = run(
      ["check", "--format", "json", "--stdin-path", "##[error].md"],
      "</invoke>\n",
    );
    const summary = JSON.parse(r.stdout);
    expect(summary.violations[0].path).toBe("##[error].md");
  });
});

describe("the current :: workflow command form", () => {
  // The runner trims the white space off the start of a log line and reads a
  // command from what is left when it begins with `::`, so no line of stderr
  // may begin that way. A `::` elsewhere in a line is what a path or an argv
  // token really looked like, and stays.
  const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);

  it.each([
    [
      "an unknown option, where it is inside the line",
      ["--x::error::opt"],
      "--x::error::opt",
      1,
    ],
    [
      "an unknown command that carries a line feed",
      [`x\n::error::argv`],
      "error: unknown command 'x\n:\\x3a:error::argv'",
      1,
    ],
    [
      "an error line of check that carries a line feed",
      ["check", `a\n::error::argv.md`],
      "slop-detector: Path does not exist: a\\n:\\x3a:error::argv.md",
      2,
    ],
    [
      "a path name, where it is inside the line",
      ["check", "::error::nope"],
      "slop-detector: Path does not exist: ::error::nope",
      2,
    ],
    [
      "a path name that starts with white space",
      ["check", `${IDEOGRAPHIC_SPACE}::error::nope`],
      `slop-detector: Path does not exist: ${IDEOGRAPHIC_SPACE}::error::nope`,
      2,
    ],
  ])("opens no stderr line in %s", (_name, args, shown, status) => {
    const r = run(args);
    expect(r.status).toBe(status);
    expect(r.stderr).toContain(shown);
    expect(r.stderr).not.toMatch(
      /^[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*::/m,
    );
  });

  it("stays raw in --format json", () => {
    const r = run(
      ["check", "--format", "json", "--stdin-path", "::error::argv.md"],
      "</invoke>\n",
    );
    const summary = JSON.parse(r.stdout);
    expect(summary.violations[0].path).toBe("::error::argv.md");
  });
});

describe("commander help output is untouched", () => {
  it("--help is byte-identical to the pre-change build's help", () => {
    const r = spawnSync(process.execPath, [distCli, "--help"], {
      cwd: packageRoot,
      input: "",
    });
    expect(r.status).toBe(0);
    expect(r.stderr.length).toBe(0);
    expect(r.stdout.equals(fs.readFileSync(helpFixture))).toBe(true);
  });
});
