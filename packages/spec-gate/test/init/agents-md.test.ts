/**
 * `init --agents-md`: the fenced section of the user's `AGENTS.md`. A file of
 * its own because the section has a state table and a refusal table that the
 * whole-file truth tables of `install.test.ts` do not have. Every row goes
 * through `runInit`, the entry the CLI uses.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LEDGER_SCHEMA,
  loadAssets,
  runInit,
  type InitOptions,
  type TargetResult,
} from "../../src/init/index.js";
import { sha256Hex } from "../../src/init/ledger.js";
import { MAX_AGENTS_MD_BYTES, planSection } from "../../src/init/section.js";
import { ASSETS, scratch, tree } from "./helpers.js";
import { oldAssetsDir } from "./old-releases.js";

const SECTION = loadAssets(ASSETS).section!;
const BEGIN = "<!-- spec-gate:begin -->";
const END = "<!-- spec-gate:end -->";
const OW_BEGIN = "<!-- orchestrator-workflow:begin -->";
const OW_END = "<!-- orchestrator-workflow:end -->";
/** A text an earlier release wrote, known to the ledger written below. */
const OLD = "Old rule text\nsecond line";
const EDITED = "My own words about specs";

const CRLF = "\r\n";

/** A fence, markers included, every line ended with `eol`. */
const fence = (body: string, eol = "\n"): string =>
  [BEGIN, ...(body === "" ? [] : body.split("\n")), END]
    .map((line) => `${line}${eol}`)
    .join("");
const ow = (eol = "\n"): string =>
  [OW_BEGIN, "OW body", OW_END].map((line) => `${line}${eol}`).join("");

function ledgerFile(): string {
  const file = path.join(scratch(), "ledger.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      schema: LEDGER_SCHEMA,
      entries: [
        {
          version: "0.9.0",
          files: {},
          sections: { "AGENTS.md": sha256Hex(OLD) },
        },
      ],
    }),
  );
  return file;
}

type Status = TargetResult["status"];
interface Expect {
  status: Status;
  after: string;
}
interface Row {
  name: string;
  /** The file before the run; undefined: no file. */
  before: string | undefined;
  /** What a run without `--force` leaves, and what one with it leaves. */
  plain: Expect;
  force: Expect;
}

/** The same result with and without `--force`. */
const both = (status: Status, after: string): Pick<Row, "plain" | "force"> => ({
  plain: { status, after },
  force: { status, after },
});
/** The file stays as it is, with and without `--force`. */
const stays = (status: Status, before: string): Pick<Row, "plain" | "force"> =>
  both(status, before);

const pre = "# Project notes\n\nKeep tests small.\n\n";
const post = "\n## Other\n\nMore text.\n";
const preCrlf = "# Project notes\r\n\r\nKeep tests small.\r\n\r\n";
const postCrlf = "\r\n## Other\r\n\r\nMore text.\r\n";

const ROWS: Row[] = [
  { name: "no file", before: undefined, ...both("written", fence(SECTION)) },
  { name: "empty file", before: "", ...both("written", fence(SECTION)) },
  {
    name: "no fence, final line feed",
    before: "# Notes\n",
    ...both("written", `# Notes\n\n${fence(SECTION)}`),
  },
  {
    name: "no fence, no final line feed",
    before: "# Notes",
    ...both("written", `# Notes\n\n${fence(SECTION)}`),
  },
  {
    name: "no fence, ends in a blank line",
    before: "# Notes\n\n",
    ...both("written", `# Notes\n\n${fence(SECTION)}`),
  },
  {
    name: "no fence, CRLF",
    before: "# Notes\r\nmore\r\n",
    ...both("written", `# Notes\r\nmore\r\n\r\n${fence(SECTION, CRLF)}`),
  },
  {
    name: "no fence, CRLF, no final line break",
    before: "# Notes\r\nmore",
    ...both("written", `# Notes\r\nmore\r\n\r\n${fence(SECTION, CRLF)}`),
  },
  {
    name: "no fence, byte order mark",
    before: "\uFEFF# Notes\n",
    ...both("written", `\uFEFF# Notes\n\n${fence(SECTION)}`),
  },
  {
    name: "no fence, only a lone carriage return between lines",
    before: "a\rb",
    ...both("written", `a\rb\n\n${fence(SECTION)}`),
  },
  {
    name: "no fence, other kit's fence before",
    before: `${ow()}\nMine.\n`,
    ...both("written", `${ow()}\nMine.\n\n${fence(SECTION)}`),
  },
  {
    name: "no fence, markers only mentioned in prose",
    before: `Use ${BEGIN} and ${END} as markers.\n`,
    ...both(
      "written",
      `Use ${BEGIN} and ${END} as markers.\n\n${fence(SECTION)}`,
    ),
  },
  {
    name: "marker lines inside a closed backtick code block are no fence",
    before: `\`\`\`\n${fence(OLD)}\`\`\`\n`,
    ...both("written", `\`\`\`\n${fence(OLD)}\`\`\`\n\n${fence(SECTION)}`),
  },
  {
    name: "marker lines inside a closed tilde code block are no fence",
    before: `~~~~\n${fence(OLD)}~~~~\n`,
    ...both("written", `~~~~\n${fence(OLD)}~~~~\n\n${fence(SECTION)}`),
  },
  {
    name: "an unclosed code block is read as none: nothing found, the fence is appended",
    before: "```\ncode\n",
    ...both("written", `\`\`\`\ncode\n\n${fence(SECTION)}`),
  },
  {
    name: "an unclosed code block in front of a current fence: still found",
    before: `\`\`\`\ncode\n${fence(SECTION)}`,
    ...stays("unchanged", `\`\`\`\ncode\n${fence(SECTION)}`),
  },
  {
    name: "current fence between text",
    before: `${pre}${fence(SECTION)}${post}`,
    ...stays("unchanged", `${pre}${fence(SECTION)}${post}`),
  },
  {
    name: "current fence, CRLF",
    before: `${preCrlf}${fence(SECTION, CRLF)}${postCrlf}`,
    ...stays("unchanged", `${preCrlf}${fence(SECTION, CRLF)}${postCrlf}`),
  },
  {
    name: "current fence at the end without a final line feed",
    before: `${pre}${fence(SECTION).slice(0, -1)}`,
    ...stays("unchanged", `${pre}${fence(SECTION).slice(0, -1)}`),
  },
  {
    name: "current fence with a prose mention of the end marker after it",
    before: `${fence(SECTION)}See ${END} in the docs.\n`,
    ...stays("unchanged", `${fence(SECTION)}See ${END} in the docs.\n`),
  },
  {
    name: "current fence between two other kits' fences",
    before: `${ow()}\n${fence(SECTION)}\n${ow()}`,
    ...stays("unchanged", `${ow()}\n${fence(SECTION)}\n${ow()}`),
  },
  {
    name: "outdated fence (the text of an earlier release)",
    before: `${pre}${fence(OLD)}${post}`,
    plain: { status: "outdated", after: `${pre}${fence(OLD)}${post}` },
    force: { status: "written", after: `${pre}${fence(SECTION)}${post}` },
  },
  {
    name: "outdated fence, CRLF: the new lines take the ending of the begin line",
    before: `${preCrlf}${fence(OLD, CRLF)}${postCrlf}`,
    plain: {
      status: "outdated",
      after: `${preCrlf}${fence(OLD, CRLF)}${postCrlf}`,
    },
    force: {
      status: "written",
      after: `${preCrlf}${fence(SECTION, CRLF)}${postCrlf}`,
    },
  },
  {
    name: "outdated fence at the end without a final line feed",
    before: `${pre}${fence(OLD).slice(0, -1)}`,
    plain: { status: "outdated", after: `${pre}${fence(OLD).slice(0, -1)}` },
    force: { status: "written", after: `${pre}${fence(SECTION).slice(0, -1)}` },
  },
  {
    name: "outdated fence on the first line, byte order mark",
    before: `\uFEFF${fence(OLD)}${post}`,
    plain: { status: "outdated", after: `\uFEFF${fence(OLD)}${post}` },
    force: { status: "written", after: `\uFEFF${fence(SECTION)}${post}` },
  },
  {
    name: "outdated fence next to another kit's fence",
    before: `${ow()}\n${fence(OLD)}\n${ow("\r\n")}`,
    plain: {
      status: "outdated",
      after: `${ow()}\n${fence(OLD)}\n${ow("\r\n")}`,
    },
    force: {
      status: "written",
      after: `${ow()}\n${fence(SECTION)}\n${ow("\r\n")}`,
    },
  },
  {
    name: "edited fence (not a text of any release)",
    before: `${pre}${fence(EDITED)}${post}`,
    plain: { status: "conflicted", after: `${pre}${fence(EDITED)}${post}` },
    force: { status: "written", after: `${pre}${fence(SECTION)}${post}` },
  },
  {
    name: "empty fence",
    before: `${pre}${fence("")}${post}`,
    plain: { status: "conflicted", after: `${pre}${fence("")}${post}` },
    force: { status: "written", after: `${pre}${fence(SECTION)}${post}` },
  },
  {
    name: "begin marker only",
    before: `${pre}${BEGIN}\n${SECTION}\n${post}`,
    ...stays("conflicted", `${pre}${BEGIN}\n${SECTION}\n${post}`),
  },
  {
    name: "end marker only",
    before: `${pre}${SECTION}\n${END}\n${post}`,
    ...stays("conflicted", `${pre}${SECTION}\n${END}\n${post}`),
  },
  {
    name: "reversed markers",
    before: `${pre}${END}\n${OLD}\n${BEGIN}\n${post}`,
    ...stays("conflicted", `${pre}${END}\n${OLD}\n${BEGIN}\n${post}`),
  },
  {
    name: "duplicated fence",
    before: `${fence(SECTION)}${post}${fence(SECTION)}`,
    ...stays("conflicted", `${fence(SECTION)}${post}${fence(SECTION)}`),
  },
  {
    name: "nested fence",
    before: `${BEGIN}\n${BEGIN}\n${OLD}\n${END}\n${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${BEGIN}\n${OLD}\n${END}\n${END}\n`),
  },
  {
    name: "indented begin marker with an end marker",
    before: ` ${BEGIN}\n${OLD}\n${END}\n`,
    ...stays("conflicted", ` ${BEGIN}\n${OLD}\n${END}\n`),
  },
  {
    name: "begin marker with trailing text",
    before: `${BEGIN} \n${OLD}\n${END}\n`,
    ...stays("conflicted", `${BEGIN} \n${OLD}\n${END}\n`),
  },
  {
    name: "another kit's fence interleaved with ours",
    before: `${BEGIN}\n${OLD}\n${OW_BEGIN}\n${END}\n${OW_END}\n`,
    ...stays(
      "conflicted",
      `${BEGIN}\n${OLD}\n${OW_BEGIN}\n${END}\n${OW_END}\n`,
    ),
  },
  {
    name: "our fence inside another kit's fence",
    before: `${OW_BEGIN}\n${fence(OLD)}${OW_END}\n`,
    ...stays("conflicted", `${OW_BEGIN}\n${fence(OLD)}${OW_END}\n`),
  },
  {
    name: "a lone begin marker of another kit inside ours",
    before: `${BEGIN}\n${OW_BEGIN}\n${OLD}\n${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${OW_BEGIN}\n${OLD}\n${END}\n`),
  },
  {
    name: "a lone end marker of another kit inside ours",
    before: `${BEGIN}\n${OLD}\n${OW_END}\n${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${OLD}\n${OW_END}\n${END}\n`),
  },
  {
    name: "one begin line and two end lines",
    before: `${BEGIN}\n${OLD}\n${END}\n${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${OLD}\n${END}\n${END}\n`),
  },
  {
    name: "two begin lines and one end line",
    before: `${BEGIN}\n${BEGIN}\n${OLD}\n${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${BEGIN}\n${OLD}\n${END}\n`),
  },
  {
    name: "a backtick line with a backtick in its info string opens no code block",
    before: `\`\`\`x\`\`\`\n${fence(OLD)}\`\`\`\n`,
    plain: {
      status: "outdated",
      after: `\`\`\`x\`\`\`\n${fence(OLD)}\`\`\`\n`,
    },
    force: {
      status: "written",
      after: `\`\`\`x\`\`\`\n${fence(SECTION)}\`\`\`\n`,
    },
  },
  {
    name: "a shorter backtick line does not close a longer code block",
    before: `\`\`\`\`\n\`\`\`\n${fence(OLD)}\`\`\`\`\n`,
    ...both(
      "written",
      `\`\`\`\`\n\`\`\`\n${fence(OLD)}\`\`\`\`\n\n${fence(SECTION)}`,
    ),
  },
  {
    name: "a backtick line does not close a tilde code block",
    before: `~~~\n\`\`\`\n${fence(OLD)}~~~\n`,
    ...both("written", `~~~\n\`\`\`\n${fence(OLD)}~~~\n\n${fence(SECTION)}`),
  },
  {
    name: "another kit's fence inside ours",
    before: `${BEGIN}\n${ow()}${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${ow()}${END}\n`),
  },
];

const MODES = [
  ["without --force", false],
  ["with --force", true],
] as const;

function run(dir: string, options: Partial<InitOptions> = {}) {
  return runInit({
    harness: "claude",
    targetDir: dir,
    agentsMd: true,
    ledgerFile: ledgerFile(),
    ...options,
  });
}

function agentsTarget(result: ReturnType<typeof runInit>): TargetResult {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  const target = result.report.targets.find((t) => t.path === "AGENTS.md");
  if (target === undefined) throw new Error("no AGENTS.md target");
  return target;
}

const file = (dir: string): string => path.join(dir, "AGENTS.md");

describe.each(MODES)("AGENTS.md states, %s", (_mode, force) => {
  it.each(ROWS)("$name", (row) => {
    const dir = scratch();
    if (row.before !== undefined) fs.writeFileSync(file(dir), row.before);
    const expected = force ? row.force : row.plain;
    const target = agentsTarget(run(dir, { force }));
    expect(target.status).toBe(expected.status);
    expect(Object.keys(target)).not.toContain("harness");
    expect(fs.readFileSync(file(dir))).toEqual(
      Buffer.from(expected.after, "utf8"),
    );
    if (expected.status === "outdated") {
      expect(target.from_version).toBe("0.9.0");
    }
    // A run that wrote leaves a file the next run finds current.
    if (expected.status === "written") {
      const again = agentsTarget(run(dir, { force }));
      expect(again.status).toBe("unchanged");
      expect(fs.readFileSync(file(dir))).toEqual(
        Buffer.from(expected.after, "utf8"),
      );
    }
  });
});

describe("AGENTS.md next to the other targets", () => {
  it("is one more target after the harness files, and a refusal is decided before the first of them is written", () => {
    const dir = scratch();
    const written = run(dir);
    if (!written.ok) throw new Error(written.message);
    const paths = written.report.targets.map((t) => t.path);
    expect(paths.at(-1)).toBe("AGENTS.md");
    expect(paths.filter((p) => p === "AGENTS.md")).toHaveLength(1);

    const fresh = scratch();
    fs.writeFileSync(file(fresh), Buffer.from([0x23, 0xff]));
    const refused = run(fresh, { harness: "all" });
    expect(refused.ok).toBe(false);
    expect(tree(fresh)).toEqual(["file AGENTS.md"]);
  });

  it("counts in the overall status: a fence that cannot be written makes the run conflicted", () => {
    const dir = scratch();
    fs.writeFileSync(file(dir), `${BEGIN}\n`);
    const first = run(dir);
    if (!first.ok) throw new Error(first.message);
    expect(first.report).toMatchObject({ ok: false, status: "conflicted" });
    // the claude files are current by now; the fence is never written, even with --force
    const second = run(dir, { force: true });
    if (!second.ok) throw new Error(second.message);
    expect(second.report).toMatchObject({ ok: false, status: "conflicted" });
    expect(agentsTarget(second).status).toBe("conflicted");
    expect(fs.readFileSync(file(dir), "utf8")).toBe(`${BEGIN}\n`);
  });
});

describe("without the option AGENTS.md is neither read nor written", () => {
  it.each([
    ["not valid UTF-8", () => Buffer.from([0x23, 0xff, 0xfe])],
    ["a fence that is broken", () => Buffer.from(`${BEGIN}\n`)],
    ["a file over the size limit", () => Buffer.alloc(MAX_AGENTS_MD_BYTES + 1)],
  ])("%s", (_name, bytes) => {
    const dir = scratch();
    fs.writeFileSync(file(dir), bytes());
    const before = fs.statSync(file(dir));
    const result = runInit({ harness: "claude", targetDir: dir });
    if (!result.ok) throw new Error(result.message);
    expect(result.report.targets.map((t) => t.path)).not.toContain("AGENTS.md");
    expect(result.report.status).toBe("written");
    expect(fs.readFileSync(file(dir))).toEqual(bytes());
    expect(fs.statSync(file(dir)).ino).toBe(before.ino);
  });

  it("a link at AGENTS.md is not looked at", () => {
    const dir = scratch();
    fs.symlinkSync("/nonexistent/elsewhere", file(dir));
    const result = runInit({ harness: "claude", targetDir: dir });
    expect(result.ok).toBe(true);
    expect(fs.readlinkSync(file(dir))).toBe("/nonexistent/elsewhere");
  });
});

const isRoot = process.getuid?.() === 0;
const SECRET = "TOPSECRET-marker-text";

describe("AGENTS.md refusals (exit 2), decided before any file is written", () => {
  interface Refusal {
    name: string;
    code: string;
    // The base no-unused-vars rule reads the names in a signature as variables.
    // eslint-disable-next-line no-unused-vars
    setup: (dir: string, outside: string) => void;
    skip?: boolean;
  }
  const refusals: Refusal[] = [
    {
      name: "a link to a file inside the target",
      code: "path_is_a_symlink",
      setup: (dir) => {
        fs.writeFileSync(path.join(dir, "CLAUDE.md"), SECRET);
        fs.symlinkSync("CLAUDE.md", file(dir));
      },
    },
    {
      name: "a link that leaves the target",
      code: "path_escapes_target",
      setup: (dir, outside) => {
        fs.writeFileSync(path.join(outside, "elsewhere.md"), SECRET);
        fs.symlinkSync(path.join(outside, "elsewhere.md"), file(dir));
      },
    },
    {
      name: "a dangling link",
      code: "path_is_a_symlink",
      setup: (dir) => fs.symlinkSync("missing.md", file(dir)),
    },
    {
      name: "a directory",
      code: "path_not_a_regular_file",
      setup: (dir) => fs.mkdirSync(file(dir)),
    },
    {
      name: "a FIFO",
      code: "path_not_a_regular_file",
      setup: (dir) => execFileSync("mkfifo", [file(dir)]),
    },
    {
      name: "a file nobody may read",
      code: "path_not_readable",
      skip: isRoot,
      setup: (dir) => {
        fs.writeFileSync(file(dir), SECRET);
        fs.chmodSync(file(dir), 0o000);
      },
    },
    {
      name: "a file over the size limit",
      code: "file_too_large",
      setup: (dir) => {
        fs.writeFileSync(
          file(dir),
          `${SECRET}${"a".repeat(MAX_AGENTS_MD_BYTES)}`,
        );
      },
    },
    {
      name: "bytes that are not UTF-8 (0xff)",
      code: "file_not_utf8",
      setup: (dir) =>
        fs.writeFileSync(
          file(dir),
          Buffer.from([...Buffer.from(SECRET), 0xff]),
        ),
    },
    {
      name: "bytes that are not UTF-8 (a lone continuation byte)",
      code: "file_not_utf8",
      setup: (dir) =>
        fs.writeFileSync(
          file(dir),
          Buffer.from([...Buffer.from(SECRET), 0x80]),
        ),
    },
    {
      name: "bytes that are not UTF-8 (a truncated sequence at the end)",
      code: "file_not_utf8",
      setup: (dir) =>
        fs.writeFileSync(
          file(dir),
          Buffer.from([...Buffer.from(SECRET), 0xe2, 0x82]),
        ),
    },
  ];

  describe.each(MODES)("%s", (_mode, force) => {
    it.each(refusals.filter((r) => r.skip !== true))("$name", (refusal) => {
      const dir = scratch();
      const outside = scratch();
      refusal.setup(dir, outside);
      const before = tree(dir);
      const result = run(dir, { harness: "all", force });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe(refusal.code);
      expect(result.message).not.toContain(SECRET);
      expect(result.message).toContain("AGENTS.md");
      // nothing of the run was written, the harness files included
      expect(tree(dir)).toEqual(before);
      expect(tree(outside).filter((e) => e.startsWith("file "))).toEqual(
        refusal.name === "a link that leaves the target"
          ? ["file elsewhere.md"]
          : [],
      );
    });
  });

  it("a file of exactly the size limit is read", () => {
    const dir = scratch();
    fs.writeFileSync(file(dir), "a".repeat(MAX_AGENTS_MD_BYTES));
    expect(agentsTarget(run(dir)).status).toBe("written");
  });

  it.skipIf(isRoot)(
    "a section that cannot be written is refused: no AGENTS.md in a directory nobody may write to, and a read-only AGENTS.md",
    () => {
      const dir = scratch();
      expect(run(dir).ok).toBe(true);
      fs.rmSync(file(dir));
      fs.chmodSync(dir, 0o555);
      const absent = run(dir);
      expect(absent.ok).toBe(false);
      if (!absent.ok) expect(absent.code).toBe("path_not_writable");

      const other = scratch();
      expect(run(other).ok).toBe(true);
      fs.writeFileSync(file(other), "# Notes\n");
      fs.chmodSync(file(other), 0o444);
      const readOnly = run(other);
      expect(readOnly.ok).toBe(false);
      if (!readOnly.ok) expect(readOnly.code).toBe("path_not_writable");
      expect(fs.readFileSync(file(other), "utf8")).toBe("# Notes\n");

      const stale = scratch();
      expect(run(stale).ok).toBe(true);
      fs.writeFileSync(file(stale), fence(OLD));
      fs.chmodSync(file(stale), 0o444);
      const replace = run(stale, { force: true });
      expect(replace.ok).toBe(false);
      if (!replace.ok) expect(replace.code).toBe("path_not_writable");
      expect(fs.readFileSync(file(stale), "utf8")).toBe(fence(OLD));
    },
  );
});

describe("what a write keeps", () => {
  it.each([
    ["appended", "# Notes\n", false],
    ["replaced under --force", fence(OLD), true],
  ])(
    "the permission bits are kept when the section is %s",
    (_name, text, force) => {
      const dir = scratch();
      fs.writeFileSync(file(dir), text);
      fs.chmodSync(file(dir), 0o640);
      expect(agentsTarget(run(dir, { force })).status).toBe("written");
      expect(fs.statSync(file(dir)).mode & 0o777).toBe(0o640);
    },
  );

  it("the bytes of each fence are the same after either section is installed or updated, in either order", () => {
    // A file that holds the other kit's fence first, then ours, then the other
    // kit's body edited by its own tool (simulated by the edit below).
    const dir = scratch();
    const start = `${pre}${ow()}`;
    fs.writeFileSync(file(dir), start);
    expect(agentsTarget(run(dir)).status).toBe("written");
    const installed = fs.readFileSync(file(dir), "utf8");
    expect(installed.startsWith(start)).toBe(true);
    expect(installed.slice(start.length)).toBe(`\n${fence(SECTION)}`);

    // the other kit's update: its body is rewritten, ours is not touched
    const peer = installed.replace("OW body", "OW body, updated\nand longer");
    fs.writeFileSync(file(dir), peer);
    expect(agentsTarget(run(dir, { force: true })).status).toBe("unchanged");
    expect(fs.readFileSync(file(dir), "utf8")).toBe(peer);

    // ours goes stale and is updated under --force: the other kit's bytes stay
    const stale = peer.replace(SECTION, OLD);
    fs.writeFileSync(file(dir), stale);
    expect(agentsTarget(run(dir, { force: true })).status).toBe("written");
    expect(fs.readFileSync(file(dir), "utf8")).toBe(peer);

    // the other kit installs after ours: it appends its fence
    const order = `${fence(SECTION)}\n${ow()}`;
    const other = scratch();
    fs.writeFileSync(file(other), order.replace(SECTION, OLD));
    expect(agentsTarget(run(other, { force: true })).status).toBe("written");
    expect(fs.readFileSync(file(other), "utf8")).toBe(order);
  });
});

describe("a change between the first inspection and the write", () => {
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  const raced = (act: (dir: string, outside: string) => void) => {
    const dir = scratch();
    const outside = scratch();
    fs.writeFileSync(file(dir), "# Notes\n");
    const result = run(dir, {
      hooks: {
        beforeReinspect: (target) => {
          if (target.segments.join("/") === "AGENTS.md") act(dir, outside);
        },
      },
    });
    return { dir, outside, result };
  };

  it("an edit made in between is kept: the file is read again before the write", () => {
    const { dir, result } = raced((d) => {
      fs.appendFileSync(file(d), "late edit\n");
    });
    expect(agentsTarget(result).status).toBe("written");
    expect(fs.readFileSync(file(dir), "utf8")).toBe(
      `# Notes\nlate edit\n\n${fence(SECTION)}`,
    );
  });

  it("a fence that turned broken in between is not written", () => {
    const { dir, result } = raced((d) => {
      fs.writeFileSync(file(d), `${BEGIN}\n`);
    });
    expect(agentsTarget(result).status).toBe("conflicted");
    expect(fs.readFileSync(file(dir), "utf8")).toBe(`${BEGIN}\n`);
  });

  it("a link planted in between is refused and not followed", () => {
    const { dir, outside, result } = raced((d, o) => {
      fs.rmSync(file(d));
      fs.writeFileSync(path.join(o, "elsewhere.md"), "outside\n");
      fs.symlinkSync(path.join(o, "elsewhere.md"), file(d));
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("path_escapes_target");
    expect(fs.readFileSync(path.join(outside, "elsewhere.md"), "utf8")).toBe(
      "outside\n",
    );
    expect(fs.lstatSync(file(dir)).isSymbolicLink()).toBe(true);
  });

  it("a write that left other bytes than planned ends the run with write_failed", () => {
    const dir = scratch();
    fs.writeFileSync(file(dir), "# Notes\n");
    const result = run(dir, {
      hooks: {
        afterWrite: (target) => {
          if (target.segments.join("/") === "AGENTS.md") {
            fs.appendFileSync(file(dir), "x");
          }
        },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("write_failed");
  });
});

describe("the section text of the assets", () => {
  const withSection = (text: string | undefined): string => {
    const dir = path.join(scratch(), "assets");
    fs.cpSync(ASSETS, dir, { recursive: true });
    if (text === undefined) {
      fs.rmSync(path.join(dir, "agents-md"), { recursive: true });
    } else {
      fs.writeFileSync(path.join(dir, "agents-md", "section.md"), text);
    }
    return dir;
  };

  it.each([
    ["empty", ""],
    ["only blank lines", " \n\n"],
    ["a carriage return", "text\r\nmore\n"],
    ["a byte order mark", "\uFEFFtext\n"],
    ["our begin marker line", `LEAK\n${BEGIN}\n`],
    ["our end marker line", `${END}\nLEAK\n`],
    ["another kit's marker line", `LEAK\n${OW_END}\n`],
    ["a code block", "LEAK\n```\ncode\n```\n"],
  ])("%s is refused as asset_invalid, nothing is written", (_name, text) => {
    const dir = scratch();
    const result = run(dir, { assetsDir: withSection(text) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("asset_invalid");
      expect(result.message).not.toContain("LEAK");
    }
    expect(tree(dir)).toEqual([]);
  });

  it("assets of a release that shipped no section install without the option and are refused with it", () => {
    const old = oldAssetsDir("0.10.0");
    const dir = scratch();
    expect(runInit({ targetDir: dir, assetsDir: old }).ok).toBe(true);
    const refused = run(scratch(), { assetsDir: old });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("asset_invalid");
  });

  it("a trailing line feed of the asset file is not part of the section", () => {
    const dir = scratch();
    expect(
      agentsTarget(run(dir, { assetsDir: withSection("One line.\n\n\n") })),
    ).toMatchObject({ status: "written" });
    expect(fs.readFileSync(file(dir), "utf8")).toBe(fence("One line."));
  });
});

describe("planSection refuses a body that could not be a fence body", () => {
  it.each([
    ["empty", ""],
    ["our end marker line", `a\n${END}`],
    ["another kit's marker line", `a\n${OW_BEGIN}`],
    ["a code fence", "a\n~~~\nb"],
    ["a carriage return", "a\r\nb"],
  ])("%s", (_name, body) => {
    expect(planSection(undefined, body)).toEqual({ state: "malformed" });
    expect(planSection("# Notes\n", body)).toEqual({ state: "malformed" });
  });
});
