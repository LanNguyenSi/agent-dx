import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stdoutErrorOutcome } from "../src/cli.js";
import { formatInitSummary } from "../src/init.js";
import { renderDocsForJson, renderDocsForText } from "../src/docs-for.js";
import { renderRepointText } from "../src/repoint.js";
import { renderJson, renderText } from "../src/report.js";
import { renderRestampText } from "../src/restamp.js";
import { CONTROL_CHARACTERS, visible } from "../src/terminal.js";
import type { Finding } from "../src/types.js";
import { createTmpGitRepo, docContent } from "./git-helpers.js";
import type { TmpGitRepo } from "./git-helpers.js";
import { runCli } from "./helpers.js";

// Every character class the helper escapes, spelled with escapes so this
// file holds no raw control byte: ESC, BEL, CR, LF, TAB, NUL, DEL, a C1
// control (CSI), the line and paragraph separators and the bidi controls.
const ESCAPED_CHARACTERS: Array<[string, string]> = [
  ["\u001b", "\\x1b"],
  ["\u0007", "\\x07"],
  ["\r", "\\x0d"],
  ["\n", "\\x0a"],
  ["\t", "\\x09"],
  ["\u0000", "\\x00"],
  ["\u007f", "\\x7f"],
  ["\u009b", "\\x9b"],
  ["\u0085", "\\x85"],
  ["\u2028", "\\u2028"],
  ["\u2029", "\\u2029"],
  ["\u061c", "\\u061c"],
  ["\u200e", "\\u200e"],
  ["\u200f", "\\u200f"],
  ["\u202a", "\\u202a"],
  ["\u202e", "\\u202e"],
  ["\u2066", "\\u2066"],
  ["\u2069", "\\u2069"],
];

// One value that carries every escaped character, and its printed form.
const HOSTILE = ESCAPED_CHARACTERS.map(([raw]) => raw).join("|");
const SHOWN = ESCAPED_CHARACTERS.map(([, shown]) => shown).join("|");

// The helper's own pattern, without its global flag (a global pattern keeps
// lastIndex between `test` calls).
const ESCAPED_SET = new RegExp(CONTROL_CHARACTERS.source);

// The LF that ends each printed line is structure, not content: injected
// line breaks are caught by the line counts, every other character of the
// set by this check.
function expectNoRawEscapedCharacter(text: string): void {
  expect(text.replaceAll("\n", "")).not.toMatch(ESCAPED_SET);
}

describe("visible", () => {
  it.each(ESCAPED_CHARACTERS)("escapes %j as %s", (raw, shown) => {
    expect(visible(`a${raw}b`)).toBe(`a${shown}b`);
  });

  it("leaves printable text, a backslash and non-bidi unicode alone", () => {
    const plain = "docs/okf/index.md \\x1b café 中文 \u{1f600}";
    expect(visible(plain)).toBe(plain);
  });

  it("keeps C0, DEL and C1 in the \\xNN notation and the rest in \\uNNNN", () => {
    expect(visible("\u001b\u007f\u0085\u009f")).toBe("\\x1b\\x7f\\x85\\x9f");
    expect(visible("\u2028\u202e")).toBe("\\u2028\\u202e");
  });
});

describe("renderText", () => {
  const findings: Finding[] = [
    {
      ruleId: "links-resolve",
      severity: "error",
      file: `dir${HOSTILE}/doc.md`,
      message: `Link target does not resolve: \`${HOSTILE}\``,
      detail: `resolvedTo: ${HOSTILE}`,
    },
    {
      ruleId: "sources-shape",
      severity: "warning",
      file: "other.md",
      message: `plain ${HOSTILE}`,
    },
  ];

  it("escapes the file, the message and the detail of a finding", () => {
    const text = renderText("/bundle", findings);
    expect(text).toContain(`error`.toUpperCase() + " ");
    expect(text).toContain(`dir${SHOWN}/doc.md: `);
    expect(text).toContain(`Link target does not resolve: \`${SHOWN}\``);
    expect(text).toContain(`  resolvedTo: ${SHOWN}`);
    expect(text).toContain(`plain ${SHOWN}`);
  });

  it("prints one line per finding, per detail and for the summary, whatever a field holds", () => {
    const text = renderText("/bundle", findings);
    const lines = text.split("\n");
    // Two findings, one detail, one summary, and the final newline's empty tail.
    expect(lines).toHaveLength(2 + 1 + 1 + 1);
    expect(lines[lines.length - 1]).toBe("");
    expect(lines[lines.length - 2]).toMatch(/^2 findings \(/);
  });

  it("escapes the rule id too, although the rules fix it", () => {
    const text = renderText("/bundle", [
      {
        ruleId: `rule${HOSTILE}`,
        severity: "notice",
        file: "a.md",
        message: "m",
      },
    ]);
    expect(text).toContain(`NOTICE rule${SHOWN} a.md: m\n`);
    expect(text.split("\n")).toHaveLength(3);
    expectNoRawEscapedCharacter(text);
  });

  it("prints no character of the escaped set", () => {
    expectNoRawEscapedCharacter(renderText("/bundle", findings));
    expectNoRawEscapedCharacter(renderText(`/b${HOSTILE}`, []));
  });

  it("escapes the bundle directory of the clean report", () => {
    expect(renderText(`/b${HOSTILE}`, [])).toBe(
      `okf-kit: clean, no findings in /b${SHOWN}\n`,
    );
  });

  it("leaves the --json output exactly as JSON.stringify writes it", () => {
    const summary = { errors: 1, warnings: 1, notices: 0 };
    expect(renderJson(`/b${HOSTILE}`, findings)).toBe(
      JSON.stringify(
        { bundleDir: `/b${HOSTILE}`, findings, summary },
        null,
        2,
      ) + "\n",
    );
  });
});

describe("renderDocsForText", () => {
  const result = {
    bundleDir: `/b${HOSTILE}`,
    oversized: [],
    matches: [
      {
        doc: `d${HOSTILE}.md`,
        sources: [`src/a${HOSTILE}.ts`, "src/b.ts"],
        appliesTo: [`run${HOSTILE}`],
        via: ["sources" as const, "applies_to" as const],
      },
    ],
  };

  it("escapes the doc path, the sources and the applies_to entries", () => {
    const text = renderDocsForText(result);
    expect(text).toBe(
      `d${SHOWN}.md: src/a${SHOWN}.ts, src/b.ts; applies_to: run${SHOWN}\n`,
    );
    expectNoRawEscapedCharacter(text);
  });

  it("escapes the bundle directory of the no-match line", () => {
    const text = renderDocsForText({ ...result, matches: [] });
    expect(text).toContain(`in /b${SHOWN}\n`);
    expect(text.split("\n")).toHaveLength(2);
    expectNoRawEscapedCharacter(text);
  });

  it("escapes the oversized doc names, with and without matches, and the unknown-version reason", () => {
    const oversized = [{ relPath: `o${HOSTILE}.md`, size: 1, limit: 1 }];
    for (const matches of [result.matches, []]) {
      const text = renderDocsForText({
        ...result,
        matches,
        oversized,
        specUnknown: `why ${HOSTILE}`,
      });
      expect(text).toContain(
        `not read, so not matched: o${SHOWN}.md is 1 bytes`,
      );
      expect(text).toContain(`why ${SHOWN};`);
      expectNoRawEscapedCharacter(text);
    }
  });

  it("leaves the --json output exactly as JSON.stringify writes it", () => {
    expect(renderDocsForJson(result)).toBe(
      JSON.stringify(result, null, 2) + "\n",
    );
  });
});

describe("renderRepointText", () => {
  it("escapes the doc, the citation, the reason and the base, one line each", () => {
    const text = renderRepointText({
      bundleDir: "/b",
      base: `main${HOSTILE}`,
      written: false,
      rewrites: [
        {
          doc: `d${HOSTILE}.md`,
          citation: `src/x${HOSTILE}.ts:1`,
          file: "src/x.ts",
          fromStartLine: 1,
          fromEndLine: 1,
          toStartLine: 2,
          toEndLine: 2,
        },
      ],
      refused: [
        {
          doc: `r${HOSTILE}.md`,
          citation: `src/y${HOSTILE}.ts:1`,
          file: "src/y.ts",
          reason: `why ${HOSTILE}`,
        },
      ],
      skipped: [],
      unchanged: 0,
      oversized: [{ relPath: `o${HOSTILE}.md`, size: 1, limit: 1 }],
      oversizedTargets: [
        { doc: `c${HOSTILE}.md`, target: `t${HOSTILE}.ts`, size: 1, limit: 1 },
      ],
      exitCode: 1,
    });
    expect(text).toContain(
      `OVERSIZED t${SHOWN}.ts (cited in c${SHOWN}.md): 1 bytes`,
    );
    expect(text).toContain(`OVERSIZED o${SHOWN}.md: 1 bytes`);
    expect(text).toContain(
      `would re-point d${SHOWN}.md: \`src/x${SHOWN}.ts:1\``,
    );
    expect(text).toContain(
      `MANUAL r${SHOWN}.md: \`src/y${SHOWN}.ts:1\`: why ${SHOWN}`,
    );
    expect(text).toContain(`(base main${SHOWN})`);
    expect(text.split("\n")).toHaveLength(2 + 1 + 1 + 1 + 1);
    expectNoRawEscapedCharacter(text);
    // The unknown-version branch prints only the oversized docs and the reason.
    const unknown = renderRepointText({
      bundleDir: "/b",
      base: "main",
      written: false,
      rewrites: [],
      refused: [],
      skipped: [],
      unchanged: 0,
      oversized: [{ relPath: `o${HOSTILE}.md`, size: 1, limit: 1 }],
      oversizedTargets: [],
      specUnknown: `why ${HOSTILE}`,
      exitCode: 1,
    });
    expect(unknown).toContain(`OVERSIZED o${SHOWN}.md: 1 bytes`);
    expect(unknown).toContain(
      `nothing changed (with or without --write): why ${SHOWN}`,
    );
    expect(unknown.split("\n")).toHaveLength(2 + 1);
    expectNoRawEscapedCharacter(unknown);
  });
});

describe("renderRestampText", () => {
  it("escapes every doc, stamp, reason and log entry value, one line each", () => {
    const text = renderRestampText({
      bundleDir: "/b",
      written: false,
      stale: [],
      stamped: [
        {
          doc: `s${HOSTILE}.md`,
          field: "timestamp",
          previous: `2026-01-01${HOSTILE}`,
          next: "2026-02-01",
        },
      ],
      refused: [{ doc: `f${HOSTILE}.md`, source: "src/a.ts", reason: HOSTILE }],
      manual: [{ doc: `m${HOSTILE}.md`, reason: HOSTILE }],
      oversized: [{ relPath: `o${HOSTILE}.md`, size: 1, limit: 1 }],
      logEntry: {
        file: `log${HOSTILE}.md`,
        // Only the first line of an entry is shown; its LF is real text.
        entry: `first ${HOSTILE}`,
        date: `2026-02-01${HOSTILE}`,
        placement: "heading",
      },
      exitCode: 1,
    });
    expect(text).toContain(
      `would re-stamp s${SHOWN}.md: timestamp 2026-01-01${SHOWN} -> 2026-02-01`,
    );
    expect(text).toContain(
      `to log${SHOWN}.md under ## 2026-02-01${SHOWN}: first `,
    );
    expect(text).toContain(`REFUSED f${SHOWN}.md: ${SHOWN}`);
    expect(text).toContain(`MANUAL m${SHOWN}.md: ${SHOWN}`);
    expect(text).toContain(`OVERSIZED o${SHOWN}.md: 1 bytes`);
    // stamped, log entry, refused, manual, "nothing written", two-part summary.
    expect(text.split("\n")).toHaveLength(7 + 1);
    expectNoRawEscapedCharacter(text);
  });
});

describe("renderRestampText, spec version unknown", () => {
  it("escapes the reason and prints nothing else after it", () => {
    const text = renderRestampText({
      bundleDir: "/b",
      written: false,
      stale: [],
      stamped: [],
      refused: [],
      manual: [],
      oversized: [{ relPath: `o${HOSTILE}.md`, size: 1, limit: 1 }],
      specUnknown: `why ${HOSTILE}`,
      exitCode: 1,
    });
    expect(text).toContain(
      `nothing changed (with or without --write): why ${SHOWN}`,
    );
    expect(text.split("\n")).toHaveLength(2 + 1);
    expectNoRawEscapedCharacter(text);
  });
});

describe("formatInitSummary", () => {
  it("escapes the target directory and the file names, and keeps its own lines", () => {
    const hostile = formatInitSummary({
      targetDir: `/t${HOSTILE}`,
      filesWritten: [`index${HOSTILE}.md`],
    });
    const plain = formatInitSummary({
      targetDir: "/t",
      filesWritten: ["index.md"],
    });
    expect(hostile).toContain(`Scaffolded OKF bundle at /t${SHOWN}:\n`);
    expect(hostile).toContain(`  index${SHOWN}.md\n`);
    expect(hostile.split("\n")).toHaveLength(plain.split("\n").length);
    expectNoRawEscapedCharacter(hostile);
  });
});

describe("the CLI", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-escape-"));
  });
  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  // A NUL byte cannot be passed in an argument at all, so it is left out.
  const hostile = HOSTILE.replace("\u0000", "");
  const shown = SHOWN.replace("\\x00", "");

  it.each([
    ["check", ["check"]],
    ["docs-for", ["docs-for"]],
    ["repoint", ["repoint"]],
    ["restamp", ["restamp"]],
  ])(
    "%s prints a usage error with a hostile path as one escaped stderr line",
    (_name, command) => {
      const extra =
        command[0] === "docs-for"
          ? ["src/a.ts"]
          : command[0] === "repoint"
            ? ["--base", "HEAD"]
            : [];
      const hostilePath = path.join(scratch, `gone${hostile}`);
      const result = runCli([command[0], hostilePath, ...extra]);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        `okf-kit: Bundle directory does not exist: ${path.join(scratch, `gone${shown}`)}\n`,
      );
      expectNoRawEscapedCharacter(result.stderr);
    },
  );

  // A file the tool cannot read, named like a forged line: the failure is
  // not a UsageError, so the message comes from the operating system and
  // carries the name.
  const canLockFiles = process.platform !== "win32" && process.getuid?.() !== 0;

  describe.skipIf(!canLockFiles)(
    "an unexpected error that names a hostile file",
    () => {
      let repo: TmpGitRepo;

      beforeEach(() => {
        repo = createTmpGitRepo();
        repo.commitFile(
          "docs/okf/ok.md",
          docContent({ type: "note" }),
          "2026-01-01T00:00:00Z",
        );
        const file = path.join(
          repo.dir,
          "docs",
          "okf",
          "locked\u001b[2K\rOKF-KIT: forged\nname.md",
        );
        fs.writeFileSync(file, "# locked\n");
        fs.chmodSync(file, 0o000);
      });

      afterEach(() => {
        repo.cleanup();
      });

      it.each([
        ["check", []],
        ["docs-for", ["src/a.ts"]],
        ["repoint", ["--base", "HEAD"]],
        ["restamp", []],
      ])("%s prints it as one escaped stderr line", (command, extra) => {
        const result = runCli([
          command,
          path.join(repo.dir, "docs", "okf"),
          ...extra,
          "--repo-root",
          repo.dir,
        ]);
        expect(result.status).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toMatch(/^okf-kit: EACCES/);
        expect(result.stderr).toContain(
          "locked\\x1b[2K\\x0dOKF-KIT: forged\\x0aname.md",
        );
        expect(result.stderr.split("\n")).toHaveLength(2);
        expectNoRawEscapedCharacter(result.stderr);
      });
    },
  );

  describe("init", () => {
    it("prints the refusal for a target that is a file as one escaped line", () => {
      const target = path.join(scratch, `file${hostile}`);
      fs.writeFileSync(target, "x");
      const result = runCli(["init", target]);
      expect(result.status).toBe(2);
      expect(result.stderr).toBe(
        `okf-kit: Target path exists and is not a directory: ${path.join(scratch, `file${shown}`)}\n`,
      );
      expectNoRawEscapedCharacter(result.stderr);
    });

    it("prints the refusal for a non-empty target as one escaped line", () => {
      const target = path.join(scratch, `dir${hostile}`);
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "keep.txt"), "x");
      const result = runCli(["init", target]);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(
        new RegExp(
          `^okf-kit: Target directory is not empty: ${escapeForRegExp(path.join(scratch, `dir${shown}`))}\\. `,
        ),
      );
      expect(result.stderr.split("\n")).toHaveLength(2);
      expectNoRawEscapedCharacter(result.stderr);
    });

    it.skipIf(!canLockFiles)(
      "prints an unexpected error that names the target as one escaped line",
      () => {
        const readOnly = path.join(scratch, "readonly");
        fs.mkdirSync(readOnly);
        fs.chmodSync(readOnly, 0o555);
        const result = runCli(["init", path.join(readOnly, `new${hostile}`)]);
        fs.chmodSync(readOnly, 0o755);
        expect(result.status).toBe(2);
        expect(result.stderr).toMatch(/^okf-kit: EACCES/);
        expect(result.stderr).toContain(`new${shown}`);
        expect(result.stderr.split("\n")).toHaveLength(2);
        expectNoRawEscapedCharacter(result.stderr);
      },
    );
  });

  it.skipIf(process.platform === "win32")(
    "prints a finding for a file with a hostile name as one escaped line",
    () => {
      const name = "bad\u001b[2K\rOKF-KIT: forged\nname.md";
      fs.writeFileSync(path.join(scratch, name), "no frontmatter here\n");
      const result = runCli(["check", scratch]);
      expect(result.status).toBe(1);
      expectNoRawEscapedCharacter(result.stdout);
      expect(result.stdout).toContain(
        "bad\\x1b[2K\\x0dOKF-KIT: forged\\x0aname.md: ",
      );
      // One line per finding plus the summary; the name added none.
      const lines = result.stdout.split("\n").filter((line) => line !== "");
      expect(
        lines.slice(0, -1).every((line) => /^(ERROR|WARN|NOTICE)/.test(line)),
      ).toBe(true);
    },
  );
});

function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("stdoutErrorOutcome", () => {
  it("prints a hostile write error message as one escaped line", () => {
    const err = Object.assign(new Error(`write ${HOSTILE}`), {
      code: "ENOSPC",
    });
    const outcome = stdoutErrorOutcome(err, 0);
    expect(outcome).toEqual({
      code: 2,
      message: `okf-kit: cannot write to stdout: write ${SHOWN}\n`,
    });
    expectNoRawEscapedCharacter(outcome.message as string);
  });
});

describe("the test files that build hostile strings", () => {
  // Raw bidi or separator code points in a source file are invisible to a
  // reviewer (and read as hidden text by GitHub); every one is spelled as an
  // escape. The line feed ending each line is the only control character a
  // test file may hold.
  it.each([
    "terminal-escaping.test.ts",
    "links-resolve.test.ts",
    "git-cwd-mocked.test.ts",
    "git-cwd-real.test.ts",
  ])("%s holds no character the helper escapes", (name) => {
    const text = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), name),
      "utf8",
    );
    expect(text.replaceAll("\n", "")).not.toMatch(ESCAPED_SET);
  });
});
