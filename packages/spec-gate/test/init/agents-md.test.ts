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
    name: "an example fence in a closed backtick code block and no real fence",
    before: `\`\`\`\n${fence(OLD)}\`\`\`\n`,
    ...stays("conflicted", `\`\`\`\n${fence(OLD)}\`\`\`\n`),
  },
  {
    name: "an example fence in a closed tilde code block and no real fence",
    before: `~~~~\n${fence(OLD)}~~~~\n`,
    ...stays("conflicted", `~~~~\n${fence(OLD)}~~~~\n`),
  },
  {
    name: "an example fence in a closed code block, then the real fence",
    before: `\`\`\`\n${fence(OLD)}\`\`\`\n\n${fence(SECTION)}`,
    ...stays("conflicted", `\`\`\`\n${fence(OLD)}\`\`\`\n\n${fence(SECTION)}`),
  },
  {
    name: "the real fence, then an example fence in a closed code block",
    before: `${fence(OLD)}\n\`\`\`\n${fence(SECTION)}\`\`\`\n`,
    ...stays("conflicted", `${fence(OLD)}\n\`\`\`\n${fence(SECTION)}\`\`\`\n`),
  },
  {
    name: "only the begin marker of the example stands in a code block",
    before: `\`\`\`\n${BEGIN}\n\`\`\`\n${OLD}\n${END}\n`,
    ...stays("conflicted", `\`\`\`\n${BEGIN}\n\`\`\`\n${OLD}\n${END}\n`),
  },
  {
    name: "only the end marker of the example stands in a code block",
    before: `${BEGIN}\n${OLD}\n\`\`\`\n${END}\n\`\`\`\n`,
    ...stays("conflicted", `${BEGIN}\n${OLD}\n\`\`\`\n${END}\n\`\`\`\n`),
  },
  {
    name: "a file that ends in an open code block, no marker",
    before: "```\ncode\n",
    ...stays("conflicted", "```\ncode\n"),
  },
  {
    name: "a file that ends in an open tilde code block, no final line feed",
    before: "# Notes\n~~~",
    ...stays("conflicted", "# Notes\n~~~"),
  },
  {
    name: "an unclosed code block in front of a current fence",
    before: `\`\`\`\ncode\n${fence(SECTION)}`,
    ...stays("conflicted", `\`\`\`\ncode\n${fence(SECTION)}`),
  },
  {
    name: "an unclosed code block in front of a current fence, closed after it",
    before: `\`\`\`\ncode\n${fence(SECTION)}\`\`\`\n`,
    ...stays("conflicted", `\`\`\`\ncode\n${fence(SECTION)}\`\`\`\n`),
  },
  {
    name: "a code block in a list item that is not closed, then the fence",
    before: `1. Step\n   \`\`\`\n   code\n\n${fence(SECTION)}`,
    ...stays("conflicted", `1. Step\n   \`\`\`\n   code\n\n${fence(SECTION)}`),
  },
  {
    name: "a lone begin marker of another kit",
    before: `# Notes\n${OW_BEGIN}\nMine.\n`,
    ...stays("conflicted", `# Notes\n${OW_BEGIN}\nMine.\n`),
  },
  {
    name: "a lone begin marker of another kit in a code block still counts",
    before: `\`\`\`\n${OW_BEGIN}\n\`\`\`\n`,
    ...stays("conflicted", `\`\`\`\n${OW_BEGIN}\n\`\`\`\n`),
  },
  {
    name: "a lone begin marker of another kit in front of a current fence",
    before: `${OW_BEGIN}\n${fence(SECTION)}`,
    ...stays("conflicted", `${OW_BEGIN}\n${fence(SECTION)}`),
  },
  {
    name: "a lone end marker of another kit before ours is no open section",
    before: `${OW_END}\nMine.\n`,
    ...both("written", `${OW_END}\nMine.\n\n${fence(SECTION)}`),
  },
  {
    name: "no fence, ends in a whitespace-only line",
    before: "# Notes\n  \n",
    ...both("written", `# Notes\n  \n${fence(SECTION)}`),
  },
  {
    name: "no fence, ends in a whitespace-only line, CRLF",
    before: "# Notes\r\n\t\r\n",
    ...both("written", `# Notes\r\n\t\r\n${fence(SECTION, CRLF)}`),
  },
  {
    name: "no fence, ends in a whitespace-only line without a line break",
    before: "# Notes\n  ",
    ...both("written", `# Notes\n  \n\n${fence(SECTION)}`),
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
    name: "indented end marker",
    before: `${BEGIN}\n${OLD}\n ${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${OLD}\n ${END}\n`),
  },
  {
    name: "end marker after a tab",
    before: `${BEGIN}\n${OLD}\n\t${END}\n`,
    ...stays("conflicted", `${BEGIN}\n${OLD}\n\t${END}\n`),
  },
  {
    name: "end marker with trailing whitespace",
    before: `${BEGIN}\n${OLD}\n${END} \n`,
    ...stays("conflicted", `${BEGIN}\n${OLD}\n${END} \n`),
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
    name: "a shorter backtick line does not close a longer code block: the markers stay inside it",
    before: `\`\`\`\`\n\`\`\`\n${fence(OLD)}\`\`\`\`\n`,
    ...stays("conflicted", `\`\`\`\`\n\`\`\`\n${fence(OLD)}\`\`\`\`\n`),
  },
  {
    name: "a backtick line does not close a tilde code block: the markers stay inside it",
    before: `~~~\n\`\`\`\n${fence(OLD)}~~~\n`,
    ...stays("conflicted", `~~~\n\`\`\`\n${fence(OLD)}~~~\n`),
  },
  {
    name: "an ordinary closed code block and no fence",
    before: "```sh\nnpm test\n```\n",
    ...both("written", `\`\`\`sh\nnpm test\n\`\`\`\n\n${fence(SECTION)}`),
  },
  {
    name: "an ordinary closed code block in front of an outdated fence",
    before: `~~~\ncode\n~~~\n${fence(OLD)}`,
    plain: { status: "outdated", after: `~~~\ncode\n~~~\n${fence(OLD)}` },
    force: { status: "written", after: `~~~\ncode\n~~~\n${fence(SECTION)}` },
  },
  {
    name: "a code block that is closed by a longer line of the same character",
    before: `\`\`\`\ncode\n\`\`\`\`\n${fence(OLD)}`,
    plain: {
      status: "outdated",
      after: `\`\`\`\ncode\n\`\`\`\`\n${fence(OLD)}`,
    },
    force: {
      status: "written",
      after: `\`\`\`\ncode\n\`\`\`\`\n${fence(SECTION)}`,
    },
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
      // Nothing would be written here, so only the bound on the read refuses.
      name: "a file over the size limit that holds the current section",
      code: "file_too_large",
      setup: (dir) => {
        fs.writeFileSync(
          file(dir),
          `${"a".repeat(MAX_AGENTS_MD_BYTES)}\n${fence(SECTION)}`,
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
    const tail = fence(SECTION);
    const filler = "a".repeat(
      MAX_AGENTS_MD_BYTES - Buffer.byteLength(tail) - 1,
    );
    fs.writeFileSync(file(dir), `${filler}\n${tail}`);
    expect(fs.statSync(file(dir)).size).toBe(MAX_AGENTS_MD_BYTES);
    expect(agentsTarget(run(dir)).status).toBe("unchanged");
  });

  // The text to write is bound like the text read: a run never leaves a file
  // that the next run refuses.
  describe.each([
    { how: "appended", unit: "a", old: "", force: false },
    // two bytes for each character: the bound counts bytes
    { how: "appended to multi-byte text", unit: "ä", old: "", force: false },
    {
      how: "put in place of a shorter one",
      unit: "a",
      old: `\n\n${fence(OLD)}`,
      force: true,
    },
  ])("a section that is $how", ({ unit, old, force }) => {
    it.each([
      ["fills the limit exactly", 0, true],
      ["goes one byte over the limit", 1, false],
    ])("%s", (_name, extra, fits) => {
      const dir = scratch();
      const added = `\n\n${fence(SECTION)}`;
      const size = MAX_AGENTS_MD_BYTES - Buffer.byteLength(added) + extra;
      const width = Buffer.byteLength(unit);
      const filler =
        "a".repeat(size % width) + unit.repeat(Math.floor(size / width));
      const content = `${filler}${old}`;
      fs.writeFileSync(file(dir), content);
      expect(fs.statSync(file(dir)).size).toBeLessThan(MAX_AGENTS_MD_BYTES);
      const before = tree(dir);
      const first = run(dir, { force });
      if (fits) {
        expect(agentsTarget(first).status).toBe("written");
        expect(fs.statSync(file(dir)).size).toBe(MAX_AGENTS_MD_BYTES);
        expect(agentsTarget(run(dir)).status).toBe("unchanged");
      } else {
        expect(first.ok).toBe(false);
        if (!first.ok) {
          expect(first.code).toBe("file_too_large");
          expect(first.message).toContain("AGENTS.md");
          expect(first.message).not.toContain(unit.repeat(4));
        }
        expect(tree(dir)).toEqual(before);
        expect(fs.readFileSync(file(dir), "utf8") === content).toBe(true);
      }
    });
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
      if (!absent.ok) {
        expect(absent.code).toBe("path_not_writable");
        expect(absent.message).toMatch(/^the target directory is not writable/);
      }

      const sealed = scratch();
      expect(run(sealed).ok).toBe(true);
      fs.writeFileSync(file(sealed), "# Notes\n");
      fs.chmodSync(sealed, 0o555);
      const inSealed = run(sealed);
      expect(inSealed.ok).toBe(false);
      if (!inSealed.ok) {
        expect(inSealed.code).toBe("path_not_writable");
        expect(inSealed.message).toMatch(
          /^the target directory is not writable/,
        );
      }
      expect(fs.readFileSync(file(sealed), "utf8")).toBe("# Notes\n");

      const other = scratch();
      expect(run(other).ok).toBe(true);
      fs.writeFileSync(file(other), "# Notes\n");
      fs.chmodSync(file(other), 0o444);
      const readOnly = run(other);
      expect(readOnly.ok).toBe(false);
      if (!readOnly.ok) {
        expect(readOnly.code).toBe("path_not_writable");
        expect(readOnly.message).toMatch(/^AGENTS\.md is not writable/);
      }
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

/** A small seeded generator, so a failure names the file that caused it. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Lines that carry no marker and open no code block. */
const PLAIN: readonly string[] = [
  "Plain text",
  "# Heading",
  "- item",
  "  continued",
  "> quote",
  "",
  "",
  "  ",
  "\t",
];
/** Lines that are hostile on their own: markers, half-fences, code fences. */
const HOSTILE: readonly string[] = [
  BEGIN,
  BEGIN,
  END,
  END,
  ` ${BEGIN}`,
  `${END} `,
  `\t${END}`,
  `${BEGIN}\t`,
  OW_BEGIN,
  OW_END,
  "<!-- other:begin -->",
  "<!-- other:end -->",
  "```",
  "~~~",
  "````",
  "```text",
  "  ```",
  "   ~~~",
  "- ```",
  "    ```",
  `See ${BEGIN} for details`,
  `${END} is the end marker`,
];
/** Whole units that are well-formed: fences of ours and of another kit, closed code. */
const UNITS: readonly string[][] = [
  [BEGIN, ...SECTION.split("\n"), END],
  [BEGIN, ...OLD.split("\n"), END],
  [BEGIN, EDITED, END],
  [OW_BEGIN, "OW body", OW_END],
  ["```", "code", "```"],
  ["~~~~", BEGIN, "~~~~"],
  ["```", OW_BEGIN, "```"],
  ["1. Step", "   ```", "   code", "   ```"],
];

function generatedFile(random: () => number): string {
  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(random() * items.length)] as T;
  const lines: string[] = [];
  // Half of the files are drawn from well-formed units only, so the draw
  // also reaches the files that are written; the rest is drawn from lines
  // that break them.
  const hostile = random() < 0.5;
  const count = Math.floor(random() * 14);
  for (let i = 0; i < count; i += 1) {
    const roll = random();
    if (roll < 0.25) lines.push(...pick(UNITS));
    else if (hostile && roll < 0.5) lines.push(pick(HOSTILE));
    else lines.push(pick(PLAIN));
  }
  const style = random();
  let text = "";
  lines.forEach((line, index) => {
    const eol =
      style < 0.5 ? "\n" : style < 0.8 ? CRLF : random() < 0.5 ? "\n" : CRLF;
    text += index < lines.length - 1 || random() < 0.7 ? line + eol : line;
  });
  return random() < 0.15 ? `\uFEFF${text}` : text;
}

/** Where the lines that are exactly `marker` start and end (line feed included). */
function wholeLines(
  text: string,
  marker: string,
): { start: number; end: number }[] {
  const hits: { start: number; end: number }[] = [];
  let at = 0;
  for (const raw of text.split("\n")) {
    if (raw.replace(/\r$/, "").replace(/^\uFEFF/, "") === marker) {
      hits.push({ start: at, end: at + raw.length + 1 });
    }
    at += raw.length + 1;
  }
  return hits;
}

describe("AGENTS.md over generated files", () => {
  it("a run that wrote is followed by `unchanged`, only the fence range changes, and a file that is not written stays as it is", () => {
    const random = prng(275);
    const seen: Record<string, number> = {};
    // One directory and one ledger for all files: the cleanup starts a process
    // for each directory, and hundreds of them pass the hook limit under load.
    const dir = scratch();
    const ledger = ledgerFile();
    for (let n = 0; n < 90; n += 1) {
      const before = generatedFile(random);
      for (const force of [false, true]) {
        const at = `file ${n}, force ${force}: ${JSON.stringify(before)}`;
        fs.writeFileSync(file(dir), before);
        const status = agentsTarget(
          run(dir, { force, ledgerFile: ledger }),
        ).status;
        seen[status] = (seen[status] ?? 0) + 1;
        const after = fs.readFileSync(file(dir), "utf8");
        if (status !== "written") {
          expect(after, at).toBe(before);
          continue;
        }
        // a second run finds the file current and leaves its bytes alone
        expect(
          agentsTarget(run(dir, { force, ledgerFile: ledger })).status,
          at,
        ).toBe("unchanged");
        expect(fs.readFileSync(file(dir), "utf8"), at).toBe(after);
        if (after.startsWith(before)) {
          // appended: the old bytes first, then the fence and nothing else
          const added = after.slice(before.length).trim();
          expect(added.startsWith(BEGIN) && added.endsWith(END), at).toBe(true);
        } else {
          // replaced: everything up to the end of the begin line and from
          // the end line on is what it was
          const begin = wholeLines(before, BEGIN);
          const end = wholeLines(before, END);
          expect(begin, at).toHaveLength(1);
          expect(end, at).toHaveLength(1);
          expect(after.startsWith(before.slice(0, begin[0]?.end)), at).toBe(
            true,
          );
          expect(after.endsWith(before.slice(end[0]?.start)), at).toBe(true);
        }
      }
    }
    // the draw reaches every outcome, or the property proves nothing
    expect(seen.written ?? 0).toBeGreaterThan(15);
    expect(seen.unchanged ?? 0).toBeGreaterThan(3);
    expect(seen.conflicted ?? 0).toBeGreaterThan(15);
    expect(seen.outdated ?? 0).toBeGreaterThan(0);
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
