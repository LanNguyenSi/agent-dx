import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { splitSourceLines } from "../../src/formats/index.js";
import {
  SOURCE_LINES_REPORT_FORMAT,
  escapeTerminal,
  sourceLinesJson,
  sourceLinesSpecDir,
  sourceLinesText,
  type SourceLinesReport,
} from "../../src/state/index.js";
import { runBounded } from "../canonical/helpers.js";
import { GATE_VERSION } from "../gate-version.js";

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const EXAMPLE = fileURLToPath(
  new URL(
    "../../examples/truncate-ellipsis/specs/truncate-ellipsis",
    import.meta.url,
  ),
);
const COMMIT = "a".repeat(40);
const BOM = String.fromCharCode(0xfeff);

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-srclines-"));
  roots.push(dir);
  return dir;
}

interface Fixture {
  /** The ticket text; `null` writes no `ticket.md`. */
  ticket: string | null;
  raw?: boolean;
}

/** A spec directory whose `source/meta.json` records the lines of `ticket`. */
function specWith(fixture: Fixture, recorded = fixture.ticket ?? ""): string {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "source"));
  const split = splitSourceLines(recorded);
  if (!split.ok) throw new Error("fixture does not split");
  const meta = {
    adapter: "file",
    origin: "ticket.md",
    raw: fixture.raw ?? true,
    lines: split.value.map((l) => ({ id: l.id, kind: l.kind })),
    base_commit: COMMIT,
    commands_ref: COMMIT,
  };
  fs.writeFileSync(
    path.join(dir, "source", "meta.json"),
    `${JSON.stringify(meta, null, 2)}\n`,
  );
  if (fixture.ticket !== null) {
    fs.writeFileSync(path.join(dir, "source", "ticket.md"), fixture.ticket);
  }
  return dir;
}

function listed(dir: string): SourceLinesReport {
  const result = sourceLinesSpecDir(dir);
  if (!result.ok) throw new Error(result.message);
  return result.report;
}

function refused(dir: string): string {
  const result = sourceLinesSpecDir(dir);
  if (result.ok) throw new Error("expected a refusal");
  return result.message;
}

const MIXED = [
  "# Title", // 1
  "", // 2
  "- list item", // 3
  "text with ![shot](shot.png)", // 4
  "", // 5
  "```", // 6
  "code body", // 7
  "```", // 8
  "closing words", // 9
].join("\n");

describe("source-lines listing", () => {
  it("lists every ID of the example meta.json in order with position, line, kind and text", () => {
    const meta = JSON.parse(
      fs.readFileSync(path.join(EXAMPLE, "source", "meta.json"), "utf8"),
    ) as { lines: { id: string; kind: string }[] };
    const report = listed(EXAMPLE);
    expect(report.format).toBe(SOURCE_LINES_REPORT_FORMAT);
    expect(report.lines.map((l) => l.id)).toEqual(meta.lines.map((l) => l.id));
    expect(report.lines.map((l) => l.kind)).toEqual(
      meta.lines.map((l) => l.kind),
    );
    expect(report.lines.map((l) => l.position)).toEqual(
      meta.lines.map((_, i) => i + 1),
    );
    const ticket = fs
      .readFileSync(path.join(EXAMPLE, "source", "ticket.md"), "utf8")
      .split("\n");
    expect(report.lines[0]).toEqual({
      id: meta.lines[0]!.id,
      position: 1,
      line: 1,
      kind: "text",
      text: "truncate: show that text was cut",
    });
    // The position skips blank lines; the file line does not.
    expect(report.lines[1]!.position).toBe(2);
    expect(report.lines[1]!.line).toBe(3);
    expect(ticket[2]).toContain("Users cannot tell");
  });

  it("gives the file line of a heading, a list item, an image, a fenced block and skips blank lines", () => {
    const report = listed(specWith({ ticket: MIXED }));
    expect(
      report.lines.map((l) => [l.position, l.line, l.kind, l.text]),
    ).toEqual([
      [1, 1, "text", "Title"],
      [2, 3, "text", "list item"],
      [3, 4, "text", "text with"],
      [4, 4, "image", "image:shot.png"],
      [5, 6, "code", "code:code body"],
      [6, 9, "text", "closing words"],
    ]);
  });

  it("lists the same lines for a ticket with CRLF line ends and a byte order mark", () => {
    const plain = listed(specWith({ ticket: MIXED }));
    const crlf = listed(
      specWith({ ticket: `${BOM}${MIXED.replace(/\n/g, "\r\n")}` }),
    );
    expect(crlf).toEqual(plain);
  });

  it("lists nothing for an empty ticket", () => {
    expect(listed(specWith({ ticket: "" })).lines).toEqual([]);
    expect(sourceLinesText(listed(specWith({ ticket: "" })))).toBe("");
  });

  it("prints one tab separated row per unit: id, position, line, kind, text", () => {
    const rows = sourceLinesText(listed(specWith({ ticket: MIXED })))
      .split("\n")
      .filter((r) => r !== "")
      .map((r) => r.split("\t"));
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row).toHaveLength(5);
    expect(rows[3]!.slice(1)).toEqual(["4", "4", "image", "image:shot.png"]);
    expect(rows[0]![0]).toMatch(/^L1-[0-9a-f]{12}$/);
  });
});

describe("source-lines refusals", () => {
  it("refuses a spec directory without source/meta.json", () => {
    const dir = specWith({ ticket: "one" });
    fs.rmSync(path.join(dir, "source", "meta.json"));
    expect(refused(dir)).toBe("source-lines: source/meta.json does not exist");
  });

  it("refuses a meta.json that does not load", () => {
    const dir = specWith({ ticket: "one" });
    fs.writeFileSync(path.join(dir, "source", "meta.json"), "{ not json");
    expect(refused(dir)).toMatch(
      /^source-lines: source\/meta\.json does not load/,
    );
  });

  it("refuses a path that is not a directory, without echoing it", () => {
    const dir = specWith({ ticket: "one" });
    const file = path.join(dir, "source", "ticket.md");
    for (const bad of [file, path.join(dir, "nope")]) {
      const message = refused(bad);
      expect(message).toBe(
        "source-lines: the spec directory is not a directory",
      );
      expect(message).not.toContain(dir);
    }
  });

  it("refuses a spec directory that is a symlink to a valid spec, in every spelling", () => {
    const real = specWith({ ticket: "one\ntwo" });
    const link = path.join(tmp(), "link");
    fs.symlinkSync(real, link);
    for (const spelling of [link, `${link}/`, `${link}/.`]) {
      const message = refused(spelling);
      expect(message).toBe(
        "source-lines: the spec directory is not a directory",
      );
      expect(message).not.toContain(link);
    }
  });

  it("refuses a spec taken with --no-raw: no ticket.md, and says the text was not kept", () => {
    const dir = specWith({ ticket: null, raw: false });
    expect(refused(dir)).toMatch(/raw: false/);
    expect(refused(dir)).toMatch(
      /^source-lines: source\/ticket\.md does not exist/,
    );
  });

  it("refuses a missing ticket.md of a spec that should have one, without the raw: false hint", () => {
    const message = refused(specWith({ ticket: null, raw: true }));
    expect(message).toBe("source-lines: source/ticket.md does not exist");
  });

  it("does not say raw: false for a meta.json without a raw key and no ticket.md", () => {
    const dir = specWith({ ticket: null });
    const metaPath = path.join(dir, "source", "meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<
      string,
      unknown
    >;
    delete meta["raw"];
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    const message = refused(dir);
    expect(message).toBe("source-lines: source/ticket.md does not exist");
    expect(message).not.toContain("raw: false");
  });

  it("refuses a ticket.md that is a symlink", () => {
    const dir = specWith({ ticket: null });
    const target = path.join(tmp(), "elsewhere.md");
    fs.writeFileSync(target, "one");
    fs.symlinkSync(target, path.join(dir, "source", "ticket.md"));
    const message = refused(dir);
    expect(message).toMatch(
      /^source-lines: source\/ticket\.md must be a regular file/,
    );
    expect(message).not.toContain(target);
  });

  it("refuses a ticket edited after the intake: the IDs differ from meta.json", () => {
    const dir = specWith({ ticket: "alpha\nbeta" });
    fs.writeFileSync(path.join(dir, "source", "ticket.md"), "alpha\nbeta!");
    const message = refused(dir);
    expect(message).toMatch(/does not match source\/meta\.json/);
    expect(message).not.toContain(dir);
  });

  it("refuses a meta.json whose recorded kind differs from the ticket, although the IDs are equal", () => {
    const dir = specWith({ ticket: "alpha\nbeta" });
    const metaPath = path.join(dir, "source", "meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      lines: { id: string; kind: string }[];
    };
    meta.lines[1]!.kind = "image";
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    expect(refused(dir)).toMatch(/does not match source\/meta\.json/);
  });

  it("refuses a ticket with a line more or fewer than meta.json", () => {
    const more = specWith({ ticket: "alpha\nbeta\ngamma" }, "alpha\nbeta");
    expect(refused(more)).toMatch(/does not match/);
    const fewer = specWith({ ticket: "alpha" }, "alpha\nbeta");
    expect(refused(fewer)).toMatch(/does not match/);
  });

  it("keeps every refusal to one line with no absolute path", () => {
    const dirs = [
      specWith({ ticket: null, raw: false }),
      specWith({ ticket: "a" }, "b"),
    ];
    for (const dir of dirs) {
      const message = refused(dir);
      expect(message).not.toContain("\n");
      expect(message).not.toContain(os.tmpdir());
    }
  });
});

const UNSAFE_CLASSES: [string, string, string][] = [
  ["C0 control (ESC)", "\u001b", "\\u{1B}"],
  ["C0 control (NUL)", "\u0000", "\\u{0}"],
  ["DEL", "\u007f", "\\u{7F}"],
  ["C1 control (CSI)", "\u009b", "\\u{9B}"],
  ["bidi override", "‮", "\\u{202E}"],
  ["bidi isolate", "⁦", "\\u{2066}"],
  ["bidi mark", "‏", "\\u{200F}"],
  ["zero-width space", "​", "\\u{200B}"],
  ["zero-width joiner", "‍", "\\u{200D}"],
  ["tag character", "\u{e0041}", "\\u{E0041}"],
];

describe("source-lines terminal safety", () => {
  it.each(UNSAFE_CLASSES)(
    "escapeTerminal writes a %s as an escape",
    (_n, ch, esc) => {
      expect(escapeTerminal(`a${ch}b`)).toBe(`a${esc}b`);
    },
  );

  it.each([
    ["line separator", "\u2028", "\\u{2028}"],
    ["paragraph separator", "\u2029", "\\u{2029}"],
  ])("escapeTerminal writes a %s as an escape", (_n, ch, esc) => {
    expect(escapeTerminal(`a${ch}b`)).toBe(`a${esc}b`);
  });

  it("the JSON of a text with a line and a paragraph separator holds neither raw", () => {
    const report: SourceLinesReport = {
      format: SOURCE_LINES_REPORT_FORMAT,
      lines: [
        {
          id: "L1-000000000000",
          position: 1,
          line: 1,
          kind: "text",
          text: "a\u2028b\u2029c",
        },
      ],
    };
    const json = sourceLinesJson(report);
    expect(json.slice(0, -1)).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(json).toContain("\\u2028");
    expect(json).toContain("\\u2029");
    expect(JSON.parse(json)).toEqual({ ...report, gate_version: GATE_VERSION });
  });

  it("escapeTerminal writes a byte order mark inside a text as an escape", () => {
    expect(escapeTerminal("a\uFEFFb")).toBe("a\\u{FEFF}b");
  });

  it("escapeTerminal leaves printable text, a backslash and non-ASCII letters alone", () => {
    const plain = 'Zażółć gęślą jaźń \\ "…" ünï 日本語';
    expect(escapeTerminal(plain)).toBe(plain);
  });

  it.each(UNSAFE_CLASSES)(
    "the text mode of a ticket with a %s prints the escape and no raw character",
    (_n, ch, esc) => {
      const out = sourceLinesText(
        listed(specWith({ ticket: `before${ch}after` })),
      );
      expect(out).toContain(`before${esc}after`);
      // Every character left is printable, a tab or the row end.
      expect(out.replace(/[\t\n]/g, "")).not.toMatch(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u,
      );
    },
  );

  it("escapes a whole terminal-control payload of one ticket line", () => {
    const ticket = "ok \u001b[2J\u001b]0;pwned\u0007 ‮evil";
    const out = sourceLinesText(listed(specWith({ ticket })));
    expect(out.replace(/[\t\n]/g, "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(out).toContain("\\u{1B}[2J");
    expect(out).toContain("\\u{7}");
    expect(out).toContain("\\u{202E}");
  });

  it("the JSON of a ticket with such characters round-trips and holds no raw one", () => {
    const ticket = "a\u001bb ‮ c​d \u009b e\u{e0041}f";
    const report = listed(specWith({ ticket }));
    expect(report.lines[0]!.text).toBe(ticket.replace(/\s+/g, " "));
    const json = sourceLinesJson(report);
    expect(json.endsWith("\n")).toBe(true);
    expect(json.slice(0, -1)).not.toContain("\n");
    expect(json.slice(0, -1)).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(json).toContain("\\u202e");
    expect(json).toContain("\\udb40\\udc41");
    expect(JSON.parse(json)).toEqual({ ...report, gate_version: GATE_VERSION });
  });
});

describe("source-lines CLI", () => {
  async function cli(args: string[]) {
    const run = await runBounded(process.execPath, [CLI, ...args], {
      timeoutMs: 60_000,
    });
    expect(run.timedOut).toBe(false);
    return run;
  }

  it("lists the example as text, exit 0, nothing on stderr", async () => {
    const run = await cli(["source-lines", EXAMPLE]);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    const rows = run.stdout.split("\n").filter((r) => r !== "");
    expect(rows).toHaveLength(listed(EXAMPLE).lines.length);
    expect(rows[1]!.split("\t").slice(1, 4)).toEqual(["2", "3", "text"]);
  });

  it("--json prints the same data as one JSON line with gate_version last", async () => {
    const run = await cli(["source-lines", EXAMPLE, "--json"]);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout.endsWith("\n")).toBe(true);
    expect(run.stdout.slice(0, -1)).not.toContain("\n");
    const doc = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(["format", "lines", "gate_version"]);
    expect(doc).toEqual({ ...listed(EXAMPLE), gate_version: GATE_VERSION });
  });

  it("a refusal exits 2 with one stderr line and nothing on stdout, with and without --json", async () => {
    const dir = specWith({ ticket: null, raw: false });
    for (const args of [
      ["source-lines", dir],
      ["source-lines", dir, "--json"],
    ]) {
      const run = await cli(args);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toContain(dir);
    }
  });

  it("a spec directory that is a link exits 2 with empty stdout and no echoed path", async () => {
    const link = path.join(tmp(), "link");
    fs.symlinkSync(EXAMPLE, link);
    for (const spelling of [link, `${link}/`, `${link}/.`]) {
      const run = await cli(["source-lines", spelling]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toContain(link);
    }
  });

  it("exits 2 for a missing argument and for an unknown option", async () => {
    expect((await cli(["source-lines"])).code).toBe(2);
    const run = await cli(["source-lines", EXAMPLE, "--nope"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
  });

  it("prints the escaped text of a hostile ticket and no raw control character", async () => {
    const dir = specWith({ ticket: "x\u001b[31m‮y" });
    const run = await cli(["source-lines", dir]);
    expect(run.code).toBe(0);
    expect(run.stdout.replace(/[\t\n]/g, "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(run.stdout).toContain("\\u{1B}[31m\\u{202E}y");
  });
});
