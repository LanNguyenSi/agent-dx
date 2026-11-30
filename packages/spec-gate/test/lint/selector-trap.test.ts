/**
 * The matching of `selector-command-trap` on argv lists alone: the traps
 * table, the argv matching rules and the forms a command set can spell. The
 * rule through git is covered in `git-rules.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { parseCommandSet } from "../../src/formats/index.js";
import { LintGitError } from "../../src/lint/git/index.js";
import {
  SELECTOR_TRAPS,
  checkSelectorCommandTrap,
  trapsOf,
} from "../../src/lint/rules/selector-trap.js";
import type { RuleContext } from "../../src/lint/index.js";

const reader = vi.hoisted(() => vi.fn());
vi.mock("../../src/lint/commands-at-ref.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/lint/commands-at-ref.js")
  >()),
  templatesAtCommandsRef: reader,
}));

const ids = (command: string[], discovery: string[] | undefined) =>
  trapsOf(command, discovery).map((t) => [t.trap.id, t.option]);

describe("trapsOf: the known-trap table", () => {
  it("has the two known traps, each with the fix in its message", () => {
    expect(SELECTOR_TRAPS.map((t) => t.id)).toEqual([
      "vitest-name-pattern",
      "jest-name-pattern",
    ]);
    expect(SELECTOR_TRAPS[0]!.message).toContain("vitest run {selector}");
    expect(SELECTOR_TRAPS[1]!.message).toContain("jest {selector}");
  });

  it("vitest: -t and --testNamePattern as a separate element", () => {
    const list = ["npx", "vitest", "list"];
    expect(ids(["npx", "vitest", "run", "-t", "{selector}"], list)).toEqual([
      ["vitest-name-pattern", "-t"],
    ]);
    expect(
      ids(["npx", "vitest", "run", "--testNamePattern", "{selector}"], list),
    ).toEqual([["vitest-name-pattern", "--testNamePattern"]]);
  });

  it("vitest: the option=value form is matched, though the set parser refuses it today", () => {
    const list = ["npx", "vitest", "list"];
    expect(
      ids(["npx", "vitest", "run", "--testNamePattern={selector}"], list),
    ).toEqual([["vitest-name-pattern", "--testNamePattern"]]);
    expect(ids(["npx", "vitest", "run", "-t={selector}"], list)).toEqual([
      ["vitest-name-pattern", "-t"],
    ]);
    const parsed = parseCommandSet(
      'discovery:\n  argv: ["npx", "vitest", "list"]\n' +
        "commands:\n  unit:\n" +
        '    argv: ["npx", "vitest", "run", "--testNamePattern={selector}"]\n',
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.errors.map((e) => e.code)).toEqual(["selector-embedded"]);
    }
  });

  it("vitest: any list flags, --filesOnly included, are still a trap", () => {
    for (const flags of [
      [],
      ["--filesOnly"],
      ["--json"],
      ["--filesOnly", "--json"],
    ]) {
      expect(
        ids(
          ["npx", "vitest", "run", "-t", "{selector}"],
          ["npx", "vitest", "list", ...flags],
        ),
        flags.join(" "),
      ).toEqual([["vitest-name-pattern", "-t"]]);
    }
  });

  it("vitest: the working pair and a literal -t value are no trap", () => {
    expect(
      ids(
        ["npx", "vitest", "run", "{selector}"],
        ["npx", "vitest", "list", "--filesOnly"],
      ),
    ).toEqual([]);
    expect(
      ids(
        ["npx", "vitest", "run", "-t", "login works"],
        ["npx", "vitest", "list"],
      ),
    ).toEqual([]);
  });

  it("jest: --listTests with -t {selector} is a trap, with a path argument it is not", () => {
    const discovery = ["npx", "jest", "--listTests"];
    expect(ids(["npx", "jest", "-t", "{selector}"], discovery)).toEqual([
      ["jest-name-pattern", "-t"],
    ]);
    expect(
      ids(["npx", "jest", "--testNamePattern", "{selector}"], discovery),
    ).toEqual([["jest-name-pattern", "--testNamePattern"]]);
    expect(ids(["npx", "jest", "{selector}"], discovery)).toEqual([]);
  });

  it("the kebab spelling --test-name-pattern is matched for vitest and jest, separate and with =", () => {
    expect(
      ids(
        ["npx", "vitest", "run", "--test-name-pattern", "{selector}"],
        ["npx", "vitest", "list"],
      ),
    ).toEqual([["vitest-name-pattern", "--test-name-pattern"]]);
    expect(
      ids(
        ["npx", "vitest", "run", "--test-name-pattern={selector}"],
        ["npx", "vitest", "list"],
      ),
    ).toEqual([["vitest-name-pattern", "--test-name-pattern"]]);
    expect(
      ids(
        ["npx", "jest", "--test-name-pattern", "{selector}"],
        ["npx", "jest", "--listTests"],
      ),
    ).toEqual([["jest-name-pattern", "--test-name-pattern"]]);
  });

  it("a versioned runner element matches: vitest@4, vitest@4.1.12, jest@29, in the command and in discovery", () => {
    for (const v of ["vitest@4", "vitest@4.1.12", "vitest@^4.1.0"]) {
      expect(
        ids(["npx", v, "run", "-t", "{selector}"], ["npx", v, "list"]),
        v,
      ).toEqual([["vitest-name-pattern", "-t"]]);
    }
    expect(
      ids(
        ["npx", "jest@29", "-t", "{selector}"],
        ["npx", "jest@29.7.0", "--listTests"],
      ),
    ).toEqual([["jest-name-pattern", "-t"]]);
    expect(
      ids(
        ["./node_modules/.bin/vitest@4", "run", "-t", "{selector}"],
        ["npx", "vitest", "list"],
      ),
    ).toEqual([["vitest-name-pattern", "-t"]]);
  });

  it("a scoped package is not mangled by the version strip, and a non-version suffix is no version", () => {
    const list = ["npx", "vitest", "list"];
    expect(ids(["npx", "@vitest/ui", "-t", "{selector}"], list)).toEqual([]);
    // `@scope/vitest` is another program, not vitest, with or without a version.
    expect(ids(["npx", "@scope/vitest", "-t", "{selector}"], list)).toEqual([]);
    expect(ids(["npx", "@scope/vitest@4", "-t", "{selector}"], list)).toEqual(
      [],
    );
    expect(ids(["npx", "vitest@beta", "-t", "{selector}"], list)).toEqual([]);
    expect(
      ids(["npx", "@4", "-t", "{selector}"], ["npx", "@4", "list"]),
    ).toEqual([]);
  });

  it("jest: a discovery that is not --listTests is no known trap", () => {
    expect(
      ids(["npx", "jest", "-t", "{selector}"], ["npx", "jest", "--json"]),
    ).toEqual([]);
  });

  it("pytest and a set without discovery are not in the table", () => {
    expect(
      ids(["pytest", "{selector}"], ["pytest", "--collect-only", "-q"]),
    ).toEqual([]);
    expect(
      ids(["pytest", "-k", "{selector}"], ["pytest", "--collect-only", "-q"]),
    ).toEqual([]);
    expect(
      ids(["npx", "vitest", "run", "-t", "{selector}"], undefined),
    ).toEqual([]);
  });

  it("matches the runner as an argv element, or as the basename of the first element, never in a joined string", () => {
    const list = ["npx", "vitest", "list"];
    for (const program of [
      ["npx", "vitest"],
      ["pnpm", "exec", "vitest"],
      ["node_modules/.bin/vitest"],
      ["./node_modules/.bin/vitest"],
    ]) {
      expect(
        ids([...program, "run", "-t", "{selector}"], list),
        program.join(" "),
      ).toEqual([["vitest-name-pattern", "-t"]]);
    }
    // One element holding several words is no token of the runner.
    expect(ids(["npx", "vitest run", "-t", "{selector}"], list)).toEqual([]);
    expect(
      ids(["npx", "vitest", "run", "-t", "{selector}"], ["npx", "vitest list"]),
    ).toEqual([]);
    // The basename rule is for the program only.
    expect(
      ids(["npx", "tools/vitest", "run", "-t", "{selector}"], list),
    ).toEqual([]);
    expect(
      ids(
        ["npx", "vitest", "run", "-t", "{selector}"],
        ["npx", "tools/vitest", "list"],
      ),
    ).toEqual([]);
    // A command of another runner is no vitest trap.
    expect(ids(["npx", "mocha", "-t", "{selector}"], list)).toEqual([]);
    expect(
      ids(
        ["npx", "vitest", "run", "-t", "{selector}"],
        ["npx", "mocha", "list"],
      ),
    ).toEqual([]);
  });

  it("only the value of the option counts: another option, the placeholder before the option or a literal", () => {
    const list = ["npx", "vitest", "list"];
    expect(
      ids(["npx", "vitest", "run", "--shard", "{selector}"], list),
    ).toEqual([]);
    expect(ids(["npx", "vitest", "run", "{selector}", "-t"], list)).toEqual([]);
    expect(ids(["npx", "vitest", "run", "-t", "{selector}x"], list)).toEqual(
      [],
    );
    expect(ids(["npx", "vitest", "-t", "{selector}"], list)).toEqual([
      ["vitest-name-pattern", "-t"],
    ]);
  });
});

describe("checkSelectorCommandTrap: a git read that fails", () => {
  const ctx = {
    inputs: {
      spec: {
        state: "ok",
        value: { frontmatter: { commands_ref: "a".repeat(40) } },
      },
    },
    status: "draft",
    profile: "full",
    mode: "lint",
    git: {
      repo: "/repo",
      reference: "b".repeat(40),
      diffBase: "b".repeat(40),
      head: "b".repeat(40),
    },
  } as unknown as RuleContext;

  it("is one finding with the git error's code, never a pass", () => {
    reader.mockImplementation(() => {
      throw new LintGitError("output-too-large", "git wrote too much");
    });
    expect(checkSelectorCommandTrap(ctx)).toEqual([
      expect.objectContaining({
        file: "repo:.spec-gate/commands.yaml",
        path: "$",
        code: "output-too-large",
      }),
    ]);
  });

  it("an error that is not a git error is not swallowed", () => {
    reader.mockImplementation(() => {
      throw new RangeError("a programming error");
    });
    expect(() => checkSelectorCommandTrap(ctx)).toThrow(RangeError);
  });
});
