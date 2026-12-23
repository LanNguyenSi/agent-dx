import { describe, it, expect } from "vitest";
import { renderText } from "../src/cli-render.js";
import type { CheckSummary, Violation } from "../src/types.js";

function summary(overrides: Partial<CheckSummary> = {}): CheckSummary {
  return {
    filesScanned: 1,
    violations: [],
    blockCount: 0,
    warnCount: 0,
    infoCount: 0,
    ...overrides,
  };
}

describe("cli-render/renderText", () => {
  it("prints a warning before the clean line when there are no violations", () => {
    // This is the exact case that let an unwired renderer through before:
    // CheckSummary.warnings was populated correctly by checkFiles, but the
    // CLI's text renderer never looked at the field, so a typo'd
    // entrypointGlobs pattern printed only "clean" with no hint anything
    // was wrong.
    const text = renderText(
      summary({
        warnings: [
          'entrypointGlobs pattern "src/typo-index.ts" matched no scanned files',
        ],
      }),
      false,
    );
    const lines = text.split("\n");
    expect(lines[0]).toContain(
      'entrypointGlobs pattern "src/typo-index.ts" matched no scanned files',
    );
    expect(text).toMatch(/clean \(1 files scanned\)/);
    // The warning must come before the clean line, not after.
    expect(text.indexOf("entrypointGlobs pattern")).toBeLessThan(
      text.indexOf("clean ("),
    );
  });

  it("prints a warning before the violation list when there are violations", () => {
    const text = renderText(
      summary({
        warnings: ["some warning"],
        violations: [
          {
            ruleId: "code-slop/unused-export",
            pack: "code-slop",
            severity: "warn",
            path: "a.ts",
            line: 1,
            column: 1,
            message:
              "`x` is exported but not imported by any other file in the package",
            rationale: "unused",
            matched: "x",
          },
        ],
        warnCount: 1,
      }),
      false,
    );
    expect(text.indexOf("some warning")).toBeLessThan(text.indexOf("a.ts"));
  });

  it("prints no warning line at all when there are none", () => {
    const text = renderText(summary(), false);
    expect(text).not.toContain("warning");
    expect(text).toMatch(/clean \(1 files scanned\)/);
  });

  it("adds one not-scanned tally line with a count per reason when paths were skipped", () => {
    const text = renderText(
      summary({
        filesScanned: 0,
        notScanned: [
          { path: "dist/x.js", reason: "ignored-by-default" },
          { path: "vendor/v.md", reason: "ignored-by-config" },
          { path: "empty", reason: "no-files" },
        ],
      }),
      false,
    );
    expect(text).toContain(
      "slop-detector: 3 path(s) not scanned (ignored-by-default 1, ignored-by-config 1, no-files 1)",
    );
    // The tally line sits above the clean line, and no path text is echoed.
    expect(text.indexOf("not scanned")).toBeLessThan(text.indexOf("clean ("));
    expect(text).not.toContain("dist/x.js");
  });

  it("prints no not-scanned line when every path was scanned", () => {
    const text = renderText(summary(), false);
    expect(text).not.toContain("not scanned");
  });

  it("renders a run with a pattern over the bound and no violations as failed, not clean", () => {
    const text = renderText(
      summary({
        warnings: ['placement.markers pattern "x" did not finish'],
        overBound: ['placement.markers pattern "x" did not finish'],
      }),
      false,
    );
    expect(text).not.toContain("slop-detector: clean");
    expect(text).toContain(
      "slop-detector: failed, not clean (1 files scanned, 1 config pattern(s) did not finish)\n",
    );
  });

  // A file a parser refused fails the run like a pattern over the bound, and
  // the line says which of the two it was.
  it.each([
    [
      "a refused file",
      ["not parsed: a.ts"],
      ["not parsed: a.ts"],
      "1 file(s) not parsed",
    ],
    [
      "a pattern over the bound and two refused files",
      [
        'placement.markers pattern "x" did not finish',
        "not parsed: a.ts",
        "not parsed: b.ts",
      ],
      ["not parsed: a.ts", "not parsed: b.ts"],
      "1 config pattern(s) did not finish, 2 file(s) not parsed",
    ],
  ])(
    "renders a run with %s and no violations as failed",
    (_name, overBound, unparsed, why) => {
      const text = renderText(
        summary({ warnings: overBound, overBound, unparsed }),
        false,
      );
      expect(text).not.toContain("slop-detector: clean");
      expect(text).toContain(
        `slop-detector: failed, not clean (1 files scanned, ${why})\n`,
      );
    },
  );

  it("still renders the clean line and the violation tally as before (no format change beyond the warning prefix)", () => {
    expect(renderText(summary(), false)).toBe(
      "slop-detector: clean (1 files scanned)\n",
    );
  });
});

function violation(overrides: Partial<Violation> = {}): Violation {
  return {
    ruleId: "agent-tics/stray-invoke-tag",
    pack: "agent-tics",
    severity: "block",
    path: "a.md",
    line: 1,
    column: 2,
    message: "Stray tag",
    rationale: "Because.",
    matched: "x",
    ...overrides,
  };
}

describe("cli-render/renderText terminal escapes", () => {
  const cases: Array<[string, string, string]> = [
    ["OSC 52", "\x1b]52;c;aGk=\x07", "\\x1b]52;c;aGk=\\x07"],
    ["CSI", "\x1b[2J", "\\x1b[2J"],
    ["lone ESC", "\x1b", "\\x1b"],
    ["C1 CSI", "\x9b2J", "\\u009b2J"],
    ["DEL", "\x7f", "\\x7f"],
    ["CR", "ok\rEVIL", "ok\\x0dEVIL"],
  ];

  for (const [name, raw, escaped] of cases) {
    it(`escapes ${name} in a message`, () => {
      const text = renderText(
        summary({
          violations: [violation({ message: `m ${raw} m` })],
          blockCount: 1,
        }),
        false,
      );
      expect(text).toContain(`m ${escaped} m`);
      expect(text).not.toContain(raw);
    });
  }

  it("escapes control characters in a path", () => {
    const text = renderText(
      summary({
        violations: [violation({ path: "evil\x1b[2J\rname.md" })],
        blockCount: 1,
      }),
      false,
    );
    expect(text).toContain("\nevil\\x1b[2J\\x0dname.md\n");
    expect(text).not.toMatch(/[\x1b\r]/);
  });

  it("escapes control characters in a warning, a rule id and a rationale", () => {
    const text = renderText(
      summary({
        warnings: ["w\x1b[31m"],
        violations: [violation({ ruleId: "r\x07", rationale: "why\x1b[2J" })],
        blockCount: 1,
      }),
      true,
    );
    expect(text).toContain("warning: w\\x1b[31m\n");
    expect(text).toContain("  r\\x07  ");
    expect(text).toContain("↪ why\\x1b[2J\n");
    expect(text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  // A line feed in any of these fields must not start a line of its own:
  // each field is shown as a visible `\n` inside its one line.
  const lineFeedFields: Array<[string, Partial<Violation>, string, string]> = [
    ["path", { path: "a\nFORGED.md" }, "\na\\nFORGED.md\n", "\nFORGED.md"],
    ["rule id", { ruleId: "r\nFORGED" }, "  r\\nFORGED  ", "\nFORGED"],
    ["message", { message: "m\nFORGED" }, "  m\\nFORGED\n", "\nFORGED"],
    ["rationale", { rationale: "why\nFORGED" }, "↪ why\\nFORGED\n", "\nFORGED"],
  ];
  for (const [field, override, shown, forged] of lineFeedFields) {
    it(`keeps a line feed in the ${field} on its own line`, () => {
      const text = renderText(
        summary({ violations: [violation(override)], blockCount: 1 }),
        true,
      );
      expect(text).toContain(shown);
      expect(text).not.toContain(forged);
    });
  }

  // The GitHub runner reads `##[command]` anywhere in a log line, so no text
  // field may carry the sequence through. The path has it twice.
  it("breaks up every ##[ in a path, rule id, message, rationale and warning", () => {
    const text = renderText(
      summary({
        warnings: ["w ##[warning]"],
        violations: [
          violation({
            path: "##[error]d/##[group].md",
            ruleId: "r##[debug]",
            message: "m ##[command]",
            rationale: "why ###[section]",
          }),
        ],
        blockCount: 1,
      }),
      true,
    );
    expect(text).toContain("warning: w #\\x23[warning]\n");
    expect(text).toContain("\n#\\x23[error]d/#\\x23[group].md\n");
    expect(text).toContain("  r#\\x23[debug]  m #\\x23[command]\n");
    expect(text).toContain("↪ why ##\\x23[section]\n");
    expect(text).not.toContain("##[");
  });

  // The runner trims the white space off the start of a log line and reads a
  // command from what is left when it begins with `::`, so no line of the
  // report may begin that way, whatever a scanned file is called. A `::`
  // inside a field, away from its start, stays as it is.
  it("opens no line of the report with the :: command form", () => {
    const NBSP = String.fromCharCode(0x00a0);
    const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);
    const text = renderText(
      summary({
        warnings: ["::error::warn", "w ::mid::word"],
        violations: [
          violation({ path: "::error::one.md" }),
          violation({ path: ` ::error::two.md` }),
          violation({ path: `${NBSP}::error::nbsp.md` }),
          violation({ path: `${IDEOGRAPHIC_SPACE}::error::three.md` }),
          violation({
            path: "dir::error::four.md",
            message: "m ::mid::word",
          }),
          violation({
            ruleId: "r::id",
            message: " ::error::message",
            rationale: "\t::error::rationale",
          }),
        ],
        blockCount: 1,
      }),
      true,
    );
    expect(text).toContain("\n:\\x3a:error::one.md\n");
    expect(text).toContain("\n :\\x3a:error::two.md\n");
    expect(text).toContain(`\n${NBSP}:\\x3a:error::nbsp.md\n`);
    expect(text).toContain(`\n${IDEOGRAPHIC_SPACE}:\\x3a:error::three.md\n`);
    expect(text).toContain("warning: :\\x3a:error::warn\n");
    expect(text).toContain("  r::id   :\\x3a:error::message\n");
    expect(text).toContain("↪ \t:\\x3a:error::rationale\n");
    // A `::` that is not at the start of a field or of a line is left alone.
    expect(text).toContain("dir::error::four.md");
    expect(text).toContain("w ::mid::word");
    expect(text).not.toMatch(
      /^[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*::/m,
    );
  });

  it("keeps a line feed in a warning on its own line", () => {
    const text = renderText(summary({ warnings: ["w\nFORGED"] }), false);
    expect(text).toContain("warning: w\\nFORGED\n");
    expect(text).not.toContain("\nFORGED");
  });

  it("renders a clean multi-line summary byte for byte", () => {
    const text = renderText(
      summary({
        warnings: ["glob matched nothing"],
        violations: [
          violation({ path: "a.md", message: "First\nsecond line\ttabbed" }),
          violation({ path: "a.md", line: 3, message: "Second" }),
          violation({ path: "b.md", severity: "warn", message: "Third" }),
        ],
        filesScanned: 2,
        blockCount: 2,
        warnCount: 1,
      }),
      true,
    );
    expect(text).toBe(
      "slop-detector: warning: glob matched nothing\n" +
        "\na.md\n" +
        "  BLOCK 1:2  agent-tics/stray-invoke-tag  First\\nsecond line\ttabbed\n" +
        "    ↪ Because.\n" +
        "  BLOCK 3:2  agent-tics/stray-invoke-tag  Second\n" +
        "    ↪ Because.\n" +
        "\nb.md\n" +
        "  WARN  1:2  agent-tics/stray-invoke-tag  Third\n" +
        "    ↪ Because.\n" +
        "\n2 files scanned, 3 violations (block 2, warn 1, info 0)\n",
    );
  });
});
