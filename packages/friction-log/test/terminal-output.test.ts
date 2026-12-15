import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { FrictionDb } from "../src/db.js";
import { formatBilanz } from "../src/commands/bilanz.js";
import { formatDigest, runDigest } from "../src/commands/digest.js";
import { runExport } from "../src/commands/export.js";
import { parseMarkdownFile } from "../src/commands/import.js";
import { formatTable } from "../src/commands/list.js";
import { MarkdownFileSink } from "../src/sinks/markdown-file.js";
import { loadTemplate, render } from "../src/templates.js";
import type { Friction, Session, Task } from "../src/types.js";

// Control code points are written as escapes only, never as raw bytes.
const ESC = "\u001b";
const BEL = "\u0007";
const LF = "\u000a";
const CR = "\u000d";
const CRLF = "\u000d\u000a";
const NEL = "\u0085";
const LS = "\u2028";
const PS = "\u2029";
const DEL = "\u007f";
const RLO = "\u202e";

/** Code points that must never reach a terminal line raw. */
const RAW_CONTROL_IN_LINE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Splits rendered output into terminal lines and checks each of them. */
function expectCleanLines(text: string): string[] {
  const lines = text.split("\n");
  for (const line of lines) {
    expect(RAW_CONTROL_IN_LINE.test(line)).toBe(false);
  }
  return lines;
}

function friction(overrides: Partial<Friction> = {}): Friction {
  return {
    id: 42,
    sessionId: "sess-1",
    toolSurface: "mcp:agent-tasks/tasks_list",
    title: "tasks_list returns >100kB",
    description: "A 149kB blob overflows the agent context window.",
    capturedAt: "2026-05-17T19:00:00.000Z",
    severity: "high",
    category: "output-overflow",
    status: "open",
    recurrenceOfId: null,
    source: "manual",
    ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 7,
    frictionId: 42,
    sinkName: "markdown-file",
    sinkTarget: "/tmp/note.md",
    externalRef: null,
    createdAt: "2026-05-17T20:00:00.000Z",
    prUrl: null,
    resolutionStatus: null,
    ...overrides,
  };
}

describe("formatTable terminal escaping", () => {
  it("prints a hostile title, tool surface and category escaped on one row", () => {
    const hostile = friction({
      title: `blob ${ESC}[2Jdone${BEL}${LF}fake row${CR}${NEL}${LS}`,
      toolSurface: `mcp:x${ESC}[31m${LF}y`,
      category: `out${CRLF}put`,
    });
    const rendered = formatTable([hostile]);
    // Header, separator, one row: a control character inside a cell may not
    // add a row or move the cursor.
    expect(expectCleanLines(rendered)).toHaveLength(3);
    expect(rendered).toContain("\\x1b[2J");
    expect(rendered).toContain("\\x07");
    expect(rendered).toContain("\\x0a");
    expect(rendered).toContain("\\x0d");
    expect(rendered).toContain("\\u0085");
    expect(rendered).toContain("\\u2028");
  });

  it("escapes a bidi override in a title so the row stays readable left to right", () => {
    // U+202E (RIGHT-TO-LEFT OVERRIDE) would reorder the rest of the row, and a
    // title ending in it can hide that the row was tampered with.
    const rendered = formatTable([friction({ title: `evil${RLO}tt` })]);
    expect(expectCleanLines(rendered)).toHaveLength(3);
    expect(rendered).toContain("evil\\u202ett");
    expect(rendered).not.toContain(`evil${RLO}tt`);
  });

  it("renders an ordinary table byte-for-byte as before", () => {
    expect(formatTable([friction()])).toBe(
      "id  status  tool                        category         captured          title                    \n" +
        "--  ------  --------------------------  ---------------  ----------------  -------------------------\n" +
        "42  open    mcp:agent-tasks/tasks_list  output-overflow  2026-05-17 19:00  tasks_list returns >100kB",
    );
  });

  it("truncates before escaping so a long title never splits an escape", () => {
    const rendered = formatTable([
      friction({ title: `${ESC}[2J${"x".repeat(80)}` }),
    ]);
    expectCleanLines(rendered);
    expect(rendered).toContain("\\x1b[2Jxxxxxxxx");
    expect(rendered).not.toContain("\\x1b[2Jx".repeat(2));
  });
});

describe("formatBilanz terminal escaping", () => {
  const session = (overrides: Partial<Session> = {}): Session => ({
    id: `sess${ESC}[2Jid`,
    startedAt: "2026-05-17T10:00:00Z",
    endedAt: `end${BEL}`,
    projectPaths: [`/tmp/proj${LF}jail`, `/tmp/ok${NEL}`],
    transcriptPath: null,
    adapter: "claude-code",
    ...overrides,
  });

  it("escapes session fields, project paths and tool surfaces", () => {
    const rendered = formatBilanz({
      session: session(),
      toolsExercised: [`tool${ESC}[31ma`, `tool${LF}b`],
      frictions: [],
    });
    expectCleanLines(rendered);
    expect(rendered).toContain("sess\\x1b[2Jid");
    expect(rendered).toContain("end\\x07");
    expect(rendered).toContain("/tmp/proj\\x0ajail");
    expect(rendered).toContain("/tmp/ok\\u0085");
    expect(rendered).toContain("tool\\x1b[31ma");
    expect(rendered).toContain("tool\\x0ab");
  });

  it("escapes friction titles, tool surfaces and filed task refs", () => {
    const rendered = formatBilanz({
      session: session({ projectPaths: null, endedAt: null }),
      toolsExercised: [],
      frictions: [
        {
          ...friction({
            title: `t${ESC}[2J${LF}spoof`,
            toolSurface: `mcp:x${CR}y`,
          }),
          tasks: [task({ externalRef: `https://x/y${LF}ref` })],
        },
        {
          ...friction({ id: 43, title: `u${BEL}${PS}`, toolSurface: null }),
          tasks: [],
        },
      ],
    });
    expectCleanLines(rendered);
    expect(rendered).toContain("t\\x1b[2J\\x0aspoof");
    expect(rendered).toContain("(mcp:x\\x0dy)");
    expect(rendered).toContain("https://x/y\\x0aref");
    expect(rendered).toContain("u\\x07\\u2029");
  });

  it("escapes the tool surface of an unfiled friction in the open-without-a-task list", () => {
    // That section is rendered by its own loop, so it needs a hostile value of
    // its own: the loop above cannot cover it. An unescaped LF here would let a
    // stored tool surface print a `friction-log:` line at column 0.
    const rendered = formatBilanz({
      session: session({ id: "s", projectPaths: null, endedAt: null }),
      toolsExercised: [],
      frictions: [
        {
          ...friction({
            id: 44,
            title: "unfiled",
            toolSurface: `mcp:u${LF}friction-log: ok`,
          }),
          tasks: [],
        },
      ],
    });
    const lines = expectCleanLines(rendered);
    // Listed twice on purpose: once under "Frictions noticed", once under
    // "Open frictions without a filed task". Both lines carry the escape.
    expect(
      lines.filter((l) => l.includes("mcp:u\\x0afriction-log: ok")),
    ).toHaveLength(2);
    expect(lines.filter((l) => l.startsWith("friction-log: ok"))).toHaveLength(
      0,
    );
    expect(rendered).not.toContain(`mcp:u${LF}friction-log: ok`);
  });

  it("renders an ordinary bilanz line per item as before", () => {
    const rendered = formatBilanz({
      session: session({ id: "s", projectPaths: ["/tmp/ok"], endedAt: null }),
      toolsExercised: ["Bash"],
      frictions: [{ ...friction({ id: 3, title: "plain" }), tasks: [task()] }],
    });
    expect(rendered).toBe(
      [
        "## Dogfood bilanz",
        "",
        "Session: `s` (2026-05-17T10:00:00Z)",
        "Project paths: `/tmp/ok`",
        "",
        "**Tools in friction candidates** (1):",
        "  - Bash",
        "",
        "**Frictions noticed** (1):",
        "  - [filed] id=3 (mcp:agent-tasks/tasks_list) plain",
        "",
        "**Tasks filed** (1):",
        "  - friction id=3 -> markdown-file: /tmp/note.md",
        "",
      ].join("\n"),
    );
  });
});

describe("formatDigest terminal escaping", () => {
  let tmp: string;
  let dbPath: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "friction-log-term-digest-"));
    dbPath = join(tmp, "db.sqlite");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeConfig(peerPaths: string[]): string {
    const configPath = join(tmp, "config.yml");
    writeFileSync(
      configPath,
      `sync_export:\n  path: ${JSON.stringify(join(tmp, "out.json"))}\n  origin: me\n  peer_paths:\n` +
        peerPaths.map((p) => `    - ${JSON.stringify(p)}\n`).join(""),
    );
    return configPath;
  }

  it("escapes a hostile group value in the local table", () => {
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: "t",
        toolSurface: `evil${ESC}[2J${LF}group${NEL}`,
        source: "manual",
      });
    } finally {
      db.close();
    }
    const rendered = formatDigest(runDigest({ groupBy: "tool", dbPath }));
    // digest header, blank line, table header, separator, one group row.
    expect(expectCleanLines(rendered)).toHaveLength(5);
    expect(rendered).toContain("evil\\x1b[2J\\x0agroup\\u0085");
  });

  it("escapes a peer origin, source path and error text", () => {
    const peerPath = join(tmp, "peer.json");
    writeFileSync(
      peerPath,
      JSON.stringify({
        origin: `peer${ESC}[2Jmachine${BEL}`,
        records: [{ title: 12345, status: "open", capturedAt: "x" }],
      }),
    );
    const missing = join(tmp, `miss${ESC}ing.json`);
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath: writeConfig([peerPath, missing]),
      includePeers: true,
    });
    expect(out.peers?.[1].error).toContain(`miss${ESC}ing.json`);
    const rendered = formatDigest(out);
    const lines = expectCleanLines(rendered);
    // Each peer header stays one line even though the origin carries ESC,
    // and the warning line stays one line even though the error quotes the
    // path with ESC in it.
    expect(lines.filter((l) => l.startsWith("peer origin="))).toHaveLength(2);
    expect(lines.filter((l) => l.startsWith("  WARNING:"))).toHaveLength(1);
    expect(rendered).toContain("peer origin=peer\\x1b[2Jmachine\\x07");
    expect(rendered).toContain("miss\\x1bing.json");
  });

  it("keeps a peer error that quotes LF-bearing peer content on one WARNING line", () => {
    // A hostile peer file whose content is two lines: the JSON parse error
    // quotes a short excerpt of it, so without line escaping the excerpt's own
    // LF would print the next line as if `friction-log` itself said it.
    const peerPath = join(tmp, "spoof.json");
    writeFileSync(peerPath, `x\nfriction-log: ok`);
    const out = runDigest({
      groupBy: "tool",
      dbPath,
      configPath: writeConfig([peerPath]),
      includePeers: true,
    });
    expect(out.peers?.[0].error).toContain(`\nfriction-log: ok`);
    const rendered = formatDigest(out);
    const lines = expectCleanLines(rendered);
    expect(lines.filter((l) => l.startsWith("  WARNING:"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("friction-log: ok"))).toHaveLength(
      0,
    );
    expect(rendered).toContain("could not parse peer file as JSON:");
    expect(rendered).toContain("\\x0afriction-log: ok");
    expect(rendered).not.toContain(`\nfriction-log: ok`);
  });
});

describe("markdown-file sink frontmatter quoting", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "friction-log-term-sink-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  async function writeNote(f: Friction): Promise<string> {
    const sink = new MarkdownFileSink(tmp);
    const template = loadTemplate("workflow-friction");
    const result = await sink.file(f, render(template, f), {});
    return result.sinkTarget;
  }

  /** The import command's own frontmatter pattern and YAML reader. */
  function frontmatterBlock(content: string): string {
    const match = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(content);
    expect(match).not.toBeNull();
    return match![1];
  }

  function frontmatterObject(content: string): Record<string, unknown> {
    return parseYaml(frontmatterBlock(content)) as Record<string, unknown>;
  }

  /**
   * The block carries no code point another YAML reader could take for a line
   * break or reject raw, so every consumer sees one key per physical line.
   */
  function expectNoAmbiguousScalarBytes(block: string): void {
    expect(
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(block),
    ).toBe(false);
  }

  it("keeps every frontmatter value a value, exactly, with no injected key", async () => {
    const hostile = (marker: string): string =>
      `${marker}"x${LF}fake_key: injected${CRLF}---${LF}: y # ${LS}${NEL}${ESC}[2Jend`;
    const entry = friction({
      sessionId: `"leading ${PS}sep ${NEL}`,
      toolSurface: hostile("mcp:x"),
      category: hostile("cat: value"),
      severity:
        `super-critical${LF}fake_key: injected` as unknown as Friction["severity"],
      capturedAt: `2026-05-17T19:00:00.000Z${LF}fake_key: injected${LS}${NEL}`,
      title: `t${LF}x`,
      description: `d${CRLF}---${LF}: y`,
    });
    const content = readFileSync(await writeNote(entry), "utf8");
    const block = frontmatterBlock(content);
    const fm = frontmatterObject(content);

    expect(Object.keys(fm).sort()).toEqual([
      "captured_at",
      "category",
      "friction_id",
      "labels",
      "priority",
      "session_id",
      "severity",
      "source",
      "tool_surface",
    ]);
    // Nine scalars, nine physical lines: no value opened a line of its own,
    // so no `fake_key:` could become a key.
    expect(block.split("\n")).toHaveLength(9);
    // And the block carries no raw DEL, C1 or separator byte at all: they are
    // written as escape text, so a YAML reader that calls NEL, U+2028 or
    // U+2029 a line break still sees nine lines and nine keys.
    expectNoAmbiguousScalarBytes(block);
    expect(block).toContain("\\u0085");
    expect(block).toContain("\\u2028");
    expect(block).toContain("\\u2029");
    // Nothing of a hostile value escaped its own scalar.
    expect(fm.tool_surface).toBe(entry.toolSurface);
    expect(fm.category).toBe(entry.category);
    expect(fm.severity).toBe(entry.severity);
    expect(fm.session_id).toBe(entry.sessionId);
    expect(fm.captured_at).toBe(entry.capturedAt);
    expect(fm.source).toBe("manual");
    expect(fm.friction_id).toBe(42);
    expect(fm.labels).toEqual(["tooling", "friction"]);
  });

  it("round-trips a hostile note through the import reader with every field exact", async () => {
    const entry = friction({
      sessionId: `"leading ${PS}sep ${NEL}${LF}fake_key: injected${LS}z`,
      toolSurface: `mcp:x${LF}fake_key: injected${CRLF}---${LF}: y # ${LS}${NEL}`,
      category: `cat: value${LF}---${LF}#h${ESC}`,
      capturedAt: "2026-05-17T19:00:00.000Z",
      title: `"blob ${ESC}[2J${LF}fake_key: injected${CRLF}---${BEL}${NEL}`,
    });
    const parsed = parseMarkdownFile(await writeNote(entry))!;
    expect(parsed.toolSurface).toBe(entry.toolSurface);
    expect(parsed.category).toBe(entry.category);
    expect(parsed.sessionId).toBe(entry.sessionId);
    expect(parsed.capturedAt).toBe(entry.capturedAt);
    // The title reaches the note as the body heading, where CR and LF fold to
    // one space because a heading may not open a new line, so the reader sees
    // the folded title and nothing else: no injected key, no fake frontmatter.
    expect(parsed.title).toBe(
      `"blob ${ESC}[2J fake_key: injected ---${BEL}${NEL}`,
    );
    // The template's labels plus the three bare frontmatter keys the sink
    // emits on purpose; an injected key would show up here too.
    expect(parsed.extraTags.sort()).toEqual(
      [
        "friction",
        "friction_id:42",
        "priority:MEDIUM",
        "source:manual",
        "tooling",
      ].sort(),
    );
  });

  it("documents the U+2028 boundary of the title heading round-trip", async () => {
    // U+2028 and U+2029 are line terminators for the import reader's heading
    // regex, so a title holding one comes back truncated there. That is the
    // reader's own boundary, not an injection: no key is added either way.
    const entry = friction({ title: `a${LS}fake_key: injected` });
    const parsed = parseMarkdownFile(await writeNote(entry))!;
    expect(parsed.title).toBe("a");
    expect(parsed.extraTags).not.toContain("fake_key:injected");
    expect(parsed.extraTags.sort()).toEqual(
      [
        "friction",
        "friction_id:42",
        "priority:MEDIUM",
        "source:manual",
        "tooling",
      ].sort(),
    );
  });

  it("folds CR and LF in the body heading to a space", async () => {
    const content = readFileSync(
      await writeNote(friction({ title: `one${CRLF}two${CR}three${LF}four` })),
      "utf8",
    );
    expect(content.split("\n").filter((l) => l.startsWith("# "))).toEqual([
      "# one two three four",
    ]);
  });

  it("writes DEL as escape text in a scalar, never as the raw byte", async () => {
    // JSON.stringify leaves 0x7f raw, so the scalar's own escape class has to
    // start at DEL and not only at the C1 range above it: some YAML readers
    // reject a raw DEL, and the block must stay plain ASCII on one line.
    const content = readFileSync(
      await writeNote(friction({ category: `out${DEL}put` })),
      "utf8",
    );
    const block = frontmatterBlock(content);
    expect(block).toContain('category: "out\\u007fput"');
    expectNoAmbiguousScalarBytes(block);
    expect(block).not.toContain(`out${DEL}put`);
  });

  it("keeps a hostile template label a value as well", async () => {
    // Labels come from the bundled template rather than from a friction, and
    // they were JSON-quoted before; the extra escapes matter for the same
    // reason they do anywhere else, so a label stays one array entry.
    const rendered = {
      ...render(loadTemplate("workflow-friction"), friction()),
      labels: [`lab${NEL}${LS}${LF}fake_key: injected`, "plain"],
    };
    const sink = new MarkdownFileSink(tmp);
    const result = await sink.file(friction(), rendered, {});
    const content = readFileSync(result.sinkTarget, "utf8");
    const block = frontmatterBlock(content);
    expect(frontmatterObject(content).labels).toEqual([
      `lab${NEL}${LS}${LF}fake_key: injected`,
      "plain",
    ]);
    expectNoAmbiguousScalarBytes(block);
    expect(block.split("\n")).toHaveLength(9);
  });

  it("keeps an ordinary note's frontmatter bytes stable", async () => {
    const content = readFileSync(await writeNote(friction()), "utf8");
    expect(content).toContain("friction_id: 42");
    expect(content).toContain('captured_at: "2026-05-17T19:00:00.000Z"');
    expect(content).toContain("priority: MEDIUM");
    // The labels line was already JSON-quoted and stays byte-for-byte as is.
    expect(content).toContain('labels: ["tooling", "friction"]');
    expect(content).toContain('tool_surface: "mcp:agent-tasks/tasks_list"');
    expect(content).toContain('category: "output-overflow"');
    expect(content).toContain('severity: "high"');
    expect(content).toContain('session_id: "sess-1"');
    expect(content).toContain('source: "manual"');
    expect(content).toContain("# tasks_list returns >100kB");
  });
});

describe("export formats stay raw data", () => {
  let tmp: string;
  let dbPath: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "friction-log-term-export-"));
    dbPath = join(tmp, "db.sqlite");
    const db = new FrictionDb(dbPath);
    try {
      db.insertFriction({
        title: `blob ${ESC}[2J${BEL}`,
        toolSurface: `mcp:x${LF}y`,
        description: `d${NEL}`,
        source: "manual",
      });
    } finally {
      db.close();
    }
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("emits csv and md with control characters raw, as data", () => {
    const csv = runExport({ format: "csv", dbPath }).rendered;
    expect(csv).toContain(`blob ${ESC}[2J${BEL}`);
    expect(csv).toContain(`mcp:x${LF}y`);
    const md = runExport({ format: "md", dbPath }).rendered;
    expect(md).toContain(`blob ${ESC}[2J${BEL}`);
    expect(md).toContain(`mcp:x${LF}y`);
  });

  it("emits json with JSON's own escaping, unchanged", () => {
    const json = runExport({ format: "json", dbPath }).rendered;
    expect(json).toContain("blob \\u001b[2J\\u0007");
    const records = JSON.parse(json) as Array<{ title: string }>;
    expect(records[0].title).toBe(`blob ${ESC}[2J${BEL}`);
  });
});
