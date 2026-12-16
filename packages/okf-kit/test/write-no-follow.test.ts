import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheck, UsageError } from "../src/cli.js";
import { runRepoint } from "../src/repoint.js";
import { runRestamp } from "../src/restamp.js";
import {
  assertScaffoldFileWritable,
  overwriteExistingFileNoFollow,
  writeBundleDocs,
} from "../src/safe-fs.js";
import { createTmpGitRepo, type TmpGitRepo } from "./git-helpers.js";
import { runCli } from "./helpers.js";

const T0 = "2026-01-01T00:00:00Z";
const T1 = "2026-01-02T00:00:00Z";
const NOW = "2026-01-03T00:00:00Z";
const nowMs = (iso: string) => () => Date.parse(iso);

const scratch: string[] = [];
let repo: TmpGitRepo | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  repo?.cleanup();
  repo = undefined;
  for (const dir of scratch.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A scratch directory outside every repo under test, removed after the test. */
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-nofollow-"));
  scratch.push(dir);
  return dir;
}

/** Running as root: file modes do not stop it, so the read-only case cannot be built. */
const isRoot = process.getuid?.() === 0;
if (isRoot) {
  console.info("skipping the read-only doc test: running as root");
}

const read = (file: string) => fs.readFileSync(file, "utf8");
const bundle = (r: TmpGitRepo) => path.join(r.dir, "docs/okf");
const at = (r: TmpGitRepo, rel: string) => path.join(r.dir, rel);

// ---------------------------------------------------------------------------
// restamp fixtures: two stale docs and a log
// ---------------------------------------------------------------------------

function staleDoc(stamp: string): string {
  return `---\ntype: concept\ntimestamp: ${stamp}\nsources:\n  - src/a.ts\n---\n\n# Doc\n\nBody.\n`;
}
const LOG = "# Log\n\n## 2026-01-01\n\n- 2026-01-01T00:00:00Z, first.\n";

function staleRepo(): TmpGitRepo {
  const r = createTmpGitRepo();
  repo = r;
  r.commitFiles(
    [
      { relPath: "docs/okf/a.md", content: staleDoc(T0) },
      { relPath: "docs/okf/b.md", content: staleDoc(T0) },
      { relPath: "docs/okf/log.md", content: LOG },
      { relPath: "src/a.ts", content: "export const a = 1;\n" },
    ],
    T0,
  );
  r.commitFile("src/a.ts", "export const a = 2;\n", T1);
  return r;
}

const restampWrite = (r: TmpGitRepo, extra: { logEntry?: string } = {}) =>
  runRestamp(bundle(r), {
    repoRoot: r.dir,
    write: true,
    now: nowMs(NOW),
    ...extra,
  });

// ---------------------------------------------------------------------------
// repoint fixtures: two docs and a log citing lines that moved
// ---------------------------------------------------------------------------

const CITING = "---\ntype: concept\n---\n\n# Doc\n\nAlpha is `src/a.ts:6-8`.\n";
const CITING_LOG = `# Log\n\n## 2026-01-01\n\n- 2026-01-01T00:00:00Z, guard at \`src/a.ts:6-8\` verified.\n`;

function sourceLines(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return `export const v${n} = ${i + 1};`;
  });
}

function driftedRepo(): TmpGitRepo {
  const r = createTmpGitRepo();
  repo = r;
  r.commitFiles(
    [
      { relPath: "docs/okf/a.md", content: CITING },
      { relPath: "docs/okf/b.md", content: CITING },
      { relPath: "docs/okf/log.md", content: CITING_LOG },
      { relPath: "src/a.ts", content: sourceLines(12).join("\n") + "\n" },
    ],
    T0,
  );
  const lines = sourceLines(12);
  lines.splice(2, 0, "export const ins1 = 0;", "export const ins2 = 0;");
  lines.splice(4, 0, "export const ins3 = 0;");
  fs.writeFileSync(at(r, "src/a.ts"), lines.join("\n") + "\n");
  return r;
}

const repointWrite = (r: TmpGitRepo, includeLog = false) =>
  runRepoint(bundle(r), {
    base: "HEAD",
    repoRoot: r.dir,
    write: true,
    includeLog,
  });

/** Runs `fn` and returns the UsageError it throws, failing the test when it does not. */
function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return (error as Error).message;
  }
  throw new Error("expected a UsageError, nothing was thrown");
}

/** Gives `file` a second name outside the bundle and returns that name. */
function addHardLink(file: string): string {
  const other = path.join(tmpDir(), "second-name.md");
  fs.linkSync(file, other);
  return other;
}

/**
 * Makes the first `openSync` of `target` for writing run `swap` just before
 * the real open, and only that one. Everything else, the read-only open of a
 * doc while the bundle loads included, and later opens, go straight through.
 */
function swapLeafOnce(target: string, swap: () => void): { swaps: number } {
  const state = { swaps: 0 };
  const realOpen = fs.openSync.bind(fs);
  vi.spyOn(fs, "openSync").mockImplementation(((
    ...args: Parameters<typeof fs.openSync>
  ) => {
    const forWrite =
      (Number(args[1]) & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0;
    if (state.swaps === 0 && forWrite && String(args[0]) === target) {
      state.swaps++;
      swap();
    }
    return realOpen(...args);
  }) as typeof fs.openSync);
  return state;
}

describe("restamp --write: nothing is written through a link", () => {
  it("a doc with a second hard link: refusal, both names unchanged, the other doc not written either", () => {
    const r = staleRepo();
    const other = addHardLink(at(r, "docs/okf/b.md"));
    const before = {
      a: read(at(r, "docs/okf/a.md")),
      b: read(at(r, "docs/okf/b.md")),
    };
    const message = refusal(() => restampWrite(r));
    expect(message).toContain("okf-kit restamp");
    expect(message).toContain("2 hard links");
    expect(message).toContain("Nothing was written.");
    expect(message).toContain(
      "Replace it with a regular file that has a single name",
    );
    expect(message).not.toContain("Remove it and run");
    expect(read(at(r, "docs/okf/a.md"))).toBe(before.a);
    expect(read(at(r, "docs/okf/b.md"))).toBe(before.b);
    expect(read(other)).toBe(before.b);
  });

  it("log.md with a second hard link: refusal, both names unchanged, no doc stamped", () => {
    const r = staleRepo();
    const other = addHardLink(at(r, "docs/okf/log.md"));
    const message = refusal(() => restampWrite(r, { logEntry: "verified" }));
    expect(message).toContain("okf-kit restamp");
    expect(message).toContain("Nothing was written.");
    expect(read(at(r, "docs/okf/log.md"))).toBe(LOG);
    expect(read(other)).toBe(LOG);
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(T0));
    expect(read(at(r, "docs/okf/b.md"))).toBe(staleDoc(T0));
  });

  it("a hard-linked log.md that restamp does not write is not in the way", () => {
    const r = staleRepo();
    addHardLink(at(r, "docs/okf/log.md"));
    restampWrite(r);
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(NOW));
    expect(read(at(r, "docs/okf/log.md"))).toBe(LOG);
  });

  it("a doc that is a symbolic link is not a doc: the file it leads to is unchanged and the others are stamped", () => {
    const r = staleRepo();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, staleDoc(T0));
    fs.rmSync(at(r, "docs/okf/b.md"));
    fs.symlinkSync(outside, at(r, "docs/okf/b.md"));
    restampWrite(r);
    expect(read(outside)).toBe(staleDoc(T0));
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(NOW));
  });

  it("log.md as a symbolic link with --log-entry: refusal, the file it leads to and every doc unchanged", () => {
    const r = staleRepo();
    const outside = path.join(tmpDir(), "outside-log.md");
    fs.writeFileSync(outside, LOG);
    fs.rmSync(at(r, "docs/okf/log.md"));
    fs.symlinkSync(outside, at(r, "docs/okf/log.md"));
    const message = refusal(() => restampWrite(r, { logEntry: "verified" }));
    expect(message).toContain("okf-kit restamp");
    expect(message).toContain("log.md is a symbolic link");
    expect(message).toContain(`(it points to ${outside})`);
    expect(message).toContain("Nothing was written.");
    expect(read(outside)).toBe(LOG);
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(T0));
  });

  it("log.md as a symbolic link without --log-entry: the log is not asked for, the docs are stamped", () => {
    const r = staleRepo();
    const outside = path.join(tmpDir(), "outside-log.md");
    fs.writeFileSync(outside, LOG);
    fs.rmSync(at(r, "docs/okf/log.md"));
    fs.symlinkSync(outside, at(r, "docs/okf/log.md"));
    restampWrite(r);
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(NOW));
    expect(read(outside)).toBe(LOG);
  });

  it("a dry run with --log-entry refuses a symbolic-link log.md too, through the CLI with exit 2", () => {
    const r = staleRepo();
    const outside = path.join(tmpDir(), "outside-log.md");
    fs.writeFileSync(outside, LOG);
    fs.rmSync(at(r, "docs/okf/log.md"));
    fs.symlinkSync(outside, at(r, "docs/okf/log.md"));
    const result = runCli(["restamp", bundle(r), "--log-entry", "verified"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("log.md is a symbolic link");
  });

  it("a symbolic link swapped in after the check: ELOOP refusal, the file it leads to unchanged", () => {
    const r = staleRepo();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, "outside, untouched\n");
    const target = at(r, "docs/okf/a.md");
    const state = swapLeafOnce(target, () => {
      fs.rmSync(target);
      fs.symlinkSync(outside, target);
    });
    const message = refusal(() => restampWrite(r));
    expect(state.swaps).toBe(1);
    expect(message).toContain("okf-kit restamp");
    expect(message).toContain("ELOOP");
    expect(message).not.toContain("Nothing was written.");
    expect(message).toContain("No doc had been written before this refusal.");
    expect(read(outside)).toBe("outside, untouched\n");
    expect(read(at(r, "docs/okf/b.md"))).toBe(staleDoc(T0));
  });

  it("a symbolic link swapped in for the second doc: the refusal names the doc already written", () => {
    const r = staleRepo();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, "outside, untouched\n");
    const target = at(r, "docs/okf/b.md");
    swapLeafOnce(target, () => {
      fs.rmSync(target);
      fs.symlinkSync(outside, target);
    });
    const message = refusal(() => restampWrite(r));
    expect(message).toContain(
      "Docs already written before this refusal: a.md.",
    );
    expect(message).not.toContain("Nothing was written.");
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(NOW));
    expect(read(outside)).toBe("outside, untouched\n");
  });

  it("a hard link swapped in after the check: refused from the descriptor, the file it leads to is not truncated", () => {
    const r = staleRepo();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, "outside, untouched\n");
    const target = at(r, "docs/okf/a.md");
    const state = swapLeafOnce(target, () => {
      fs.rmSync(target);
      fs.linkSync(outside, target);
    });
    const message = refusal(() => restampWrite(r));
    expect(state.swaps).toBe(1);
    expect(message).toContain("2 hard links");
    expect(message).not.toContain("Nothing was written.");
    expect(read(outside)).toBe("outside, untouched\n");
    expect(read(target)).toBe("outside, untouched\n");
  });

  it("ordinary docs and the log are written in place, as before", () => {
    const r = staleRepo();
    const inodes = ["a.md", "b.md", "log.md"].map(
      (name) => fs.statSync(at(r, `docs/okf/${name}`)).ino,
    );
    const result = restampWrite(r, { logEntry: "verified" });
    expect(result.written).toBe(true);
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(NOW));
    expect(read(at(r, "docs/okf/b.md"))).toBe(staleDoc(NOW));
    expect(read(at(r, "docs/okf/log.md"))).toContain("verified");
    expect(
      ["a.md", "b.md", "log.md"].map(
        (name) => fs.statSync(at(r, `docs/okf/${name}`)).ino,
      ),
    ).toEqual(inodes);
  });

  it("a dry run does not look at links: it reports the plan and writes nothing", () => {
    const r = staleRepo();
    addHardLink(at(r, "docs/okf/b.md"));
    const result = runRestamp(bundle(r), {
      repoRoot: r.dir,
      now: nowMs(NOW),
    });
    expect(result.written).toBe(false);
    expect(result.stamped.map((s) => s.doc)).toEqual(["a.md", "b.md"]);
  });

  it("postcondition: after a refused run, check reports what it reported before", () => {
    const r = staleRepo();
    addHardLink(at(r, "docs/okf/b.md"));
    const findings = () =>
      runCheck(bundle(r), {
        repoRoot: r.dir,
        rules: ["sources-fresh", "sources-fresh-future"],
      }).findings;
    const before = findings();
    expect(before.filter((f) => f.message.startsWith("STALE:"))).toHaveLength(
      2,
    );
    expect(() => restampWrite(r)).toThrow(UsageError);
    expect(findings()).toEqual(before);
  });

  it("through the CLI: exit 2, the message on stderr names the command", () => {
    const r = staleRepo();
    addHardLink(at(r, "docs/okf/b.md"));
    const result = runCli(["restamp", bundle(r), "--write"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("okf-kit restamp");
    expect(result.stderr).toContain("hard links");
    expect(read(at(r, "docs/okf/a.md"))).toBe(staleDoc(T0));
  });
});

describe("repoint --write: nothing is written through a link", () => {
  it("a doc with a second hard link: refusal, both names unchanged, the other doc not written either", () => {
    const r = driftedRepo();
    const other = addHardLink(at(r, "docs/okf/b.md"));
    const message = refusal(() => repointWrite(r));
    expect(message).toContain("okf-kit repoint");
    expect(message).toContain("2 hard links");
    expect(message).toContain("Nothing was written.");
    expect(message).toContain(
      "Replace it with a regular file that has a single name",
    );
    expect(message).not.toContain("Remove it and run");
    expect(read(at(r, "docs/okf/a.md"))).toBe(CITING);
    expect(read(at(r, "docs/okf/b.md"))).toBe(CITING);
    expect(read(other)).toBe(CITING);
  });

  it("log.md with a second hard link under --include-log: refusal, both names unchanged, no doc written", () => {
    const r = driftedRepo();
    const other = addHardLink(at(r, "docs/okf/log.md"));
    const message = refusal(() => repointWrite(r, true));
    expect(message).toContain("okf-kit repoint");
    expect(message).toContain("Nothing was written.");
    expect(read(at(r, "docs/okf/log.md"))).toBe(CITING_LOG);
    expect(read(other)).toBe(CITING_LOG);
    expect(read(at(r, "docs/okf/a.md"))).toBe(CITING);
  });

  it("a hard-linked log.md that repoint does not write is not in the way", () => {
    const r = driftedRepo();
    addHardLink(at(r, "docs/okf/log.md"));
    repointWrite(r, false);
    expect(read(at(r, "docs/okf/a.md"))).toContain("src/a.ts:9-11");
    expect(read(at(r, "docs/okf/log.md"))).toBe(CITING_LOG);
  });

  it("a doc that is a symbolic link is not a doc: the file it leads to is unchanged and the others are re-pointed", () => {
    const r = driftedRepo();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, CITING);
    fs.rmSync(at(r, "docs/okf/b.md"));
    fs.symlinkSync(outside, at(r, "docs/okf/b.md"));
    repointWrite(r);
    expect(read(outside)).toBe(CITING);
    expect(read(at(r, "docs/okf/a.md"))).toContain("src/a.ts:9-11");
  });

  it("log.md as a symbolic link under --include-log: refusal naming the link, nothing written", () => {
    const r = driftedRepo();
    const outside = path.join(tmpDir(), "outside-log.md");
    fs.writeFileSync(outside, CITING_LOG);
    fs.rmSync(at(r, "docs/okf/log.md"));
    fs.symlinkSync(outside, at(r, "docs/okf/log.md"));
    const message = refusal(() => repointWrite(r, true));
    expect(message).toContain("okf-kit repoint");
    expect(message).toContain("log.md is a symbolic link");
    expect(message).toContain(`(it points to ${outside})`);
    expect(message).toContain("Nothing was written.");
    expect(read(outside)).toBe(CITING_LOG);
    expect(read(at(r, "docs/okf/a.md"))).toBe(CITING);
  });

  it("a bundle with no log.md at all under --include-log: nothing to refuse, the docs are re-pointed", () => {
    const r = driftedRepo();
    fs.rmSync(at(r, "docs/okf/log.md"));
    repointWrite(r, true);
    expect(read(at(r, "docs/okf/a.md"))).toContain("src/a.ts:9-11");
  });

  it("log.md as a symbolic link without --include-log: the log is not asked for, the docs are re-pointed", () => {
    const r = driftedRepo();
    const outside = path.join(tmpDir(), "outside-log.md");
    fs.writeFileSync(outside, CITING_LOG);
    fs.rmSync(at(r, "docs/okf/log.md"));
    fs.symlinkSync(outside, at(r, "docs/okf/log.md"));
    repointWrite(r, false);
    expect(read(at(r, "docs/okf/a.md"))).toContain("src/a.ts:9-11");
    expect(read(outside)).toBe(CITING_LOG);
  });

  it("a symbolic link swapped in after the check: ELOOP refusal, the file it leads to unchanged", () => {
    const r = driftedRepo();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, "outside, untouched\n");
    const target = at(r, "docs/okf/a.md");
    const state = swapLeafOnce(target, () => {
      fs.rmSync(target);
      fs.symlinkSync(outside, target);
    });
    const message = refusal(() => repointWrite(r));
    expect(state.swaps).toBe(1);
    expect(message).toContain("okf-kit repoint");
    expect(message).toContain("ELOOP");
    expect(message).not.toContain("Nothing was written.");
    expect(message).toContain("No doc had been written before this refusal.");
    expect(read(outside)).toBe("outside, untouched\n");
    expect(read(at(r, "docs/okf/b.md"))).toBe(CITING);
  });

  it("a symbolic link swapped in for the log: the refusal names the docs already written", () => {
    const r = driftedRepo();
    const outside = path.join(tmpDir(), "outside-log.md");
    fs.writeFileSync(outside, "outside, untouched\n");
    const target = at(r, "docs/okf/log.md");
    swapLeafOnce(target, () => {
      fs.rmSync(target);
      fs.symlinkSync(outside, target);
    });
    const message = refusal(() => repointWrite(r, true));
    expect(message).toContain(
      "Docs already written before this refusal: a.md, b.md.",
    );
    expect(read(outside)).toBe("outside, untouched\n");
  });

  it("a hard link swapped in after the check: refused from the descriptor, the file it leads to is not truncated", () => {
    const r = driftedRepo();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, "outside, untouched\n");
    const target = at(r, "docs/okf/a.md");
    const state = swapLeafOnce(target, () => {
      fs.rmSync(target);
      fs.linkSync(outside, target);
    });
    const message = refusal(() => repointWrite(r));
    expect(state.swaps).toBe(1);
    expect(message).toContain("2 hard links");
    expect(read(outside)).toBe("outside, untouched\n");
  });

  it("ordinary docs and the log are written in place, as before", () => {
    const r = driftedRepo();
    const inodes = ["a.md", "b.md", "log.md"].map(
      (name) => fs.statSync(at(r, `docs/okf/${name}`)).ino,
    );
    repointWrite(r, true);
    for (const name of ["a.md", "b.md", "log.md"]) {
      expect(read(at(r, `docs/okf/${name}`))).toContain("src/a.ts:9-11");
    }
    expect(
      ["a.md", "b.md", "log.md"].map(
        (name) => fs.statSync(at(r, `docs/okf/${name}`)).ino,
      ),
    ).toEqual(inodes);
  });

  it("a dry run does not look at links: it reports the plan and writes nothing", () => {
    const r = driftedRepo();
    addHardLink(at(r, "docs/okf/b.md"));
    const result = runRepoint(bundle(r), { base: "HEAD", repoRoot: r.dir });
    expect(result.written).toBe(false);
    expect(result.rewrites.map((w) => w.doc)).toEqual(["a.md", "b.md"]);
  });

  it("postcondition: after a refused run, check --base reports what it reported before", () => {
    const r = driftedRepo();
    addHardLink(at(r, "docs/okf/b.md"));
    const findings = () =>
      runCheck(bundle(r), {
        repoRoot: r.dir,
        base: "HEAD",
        rules: ["citation-drift"],
      }).findings;
    const before = findings();
    expect(before.length).toBeGreaterThan(0);
    expect(() => repointWrite(r)).toThrow(UsageError);
    expect(findings()).toEqual(before);
  });

  it("through the CLI: exit 2, the message on stderr names the command", () => {
    const r = driftedRepo();
    addHardLink(at(r, "docs/okf/b.md"));
    const result = runCli(["repoint", bundle(r), "--base", "HEAD", "--write"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("okf-kit repoint");
    expect(read(at(r, "docs/okf/a.md"))).toBe(CITING);
  });
});

describe("writeBundleDocs: every shape of target is checked before the first write", () => {
  function bundleWith(): string {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "first.md"), "first\n");
    return dir;
  }
  const edits = (names: string[]): Array<[string, string]> =>
    names.map((name) => [name, `new ${name}\n`]);

  it("a symbolic link: refused, the file it leads to and the earlier doc unchanged", () => {
    const dir = bundleWith();
    const outside = path.join(tmpDir(), "outside.md");
    fs.writeFileSync(outside, "outside\n");
    fs.symlinkSync(outside, path.join(dir, "second.md"));
    const message = refusal(() =>
      writeBundleDocs(dir, edits(["first.md", "second.md"]), "restamp"),
    );
    expect(message).toContain("is a symbolic link");
    expect(message).toContain(`(it points to ${outside})`);
    expect(message).toContain("okf-kit restamp never creates, truncates");
    expect(message).toContain("Nothing was written.");
    expect(read(outside)).toBe("outside\n");
    expect(read(path.join(dir, "first.md"))).toBe("first\n");
  });

  it("a dangling symbolic link: refused, nothing created at its target", () => {
    const dir = bundleWith();
    const missing = path.join(tmpDir(), "missing.md");
    fs.symlinkSync(missing, path.join(dir, "second.md"));
    const message = refusal(() =>
      writeBundleDocs(dir, edits(["first.md", "second.md"]), "repoint"),
    );
    expect(message).toContain("okf-kit repoint");
    expect(fs.existsSync(missing)).toBe(false);
    expect(read(path.join(dir, "first.md"))).toBe("first\n");
  });

  it("a directory in place of a doc: refused, the earlier doc unchanged", () => {
    const dir = bundleWith();
    fs.mkdirSync(path.join(dir, "second.md"));
    const message = refusal(() =>
      writeBundleDocs(dir, edits(["first.md", "second.md"]), "restamp"),
    );
    expect(message).toContain("is a directory, not a regular file");
    expect(read(path.join(dir, "first.md"))).toBe("first\n");
  });

  it("a doc that is missing at the check: refused with nothing written, the earlier doc untouched", () => {
    const dir = bundleWith();
    const message = refusal(() =>
      writeBundleDocs(dir, edits(["first.md", "gone.md"]), "restamp"),
    );
    expect(message).toContain("it does not exist");
    expect(message).toContain("okf-kit restamp");
    expect(message).toContain("Nothing was written.");
    expect(read(path.join(dir, "first.md"))).toBe("first\n");
    expect(fs.existsSync(path.join(dir, "gone.md"))).toBe(false);
  });

  it("a doc that vanishes after the check: refused at the open, the earlier doc named as written", () => {
    const dir = bundleWith();
    const second = path.join(dir, "second.md");
    fs.writeFileSync(second, "second\n");
    swapLeafOnce(second, () => fs.rmSync(second));
    const message = refusal(() =>
      writeBundleDocs(dir, edits(["first.md", "second.md"]), "restamp"),
    );
    expect(message).toContain("no longer a regular file that exists");
    expect(message).toContain(
      "Docs already written before this refusal: first.md.",
    );
    expect(fs.existsSync(second)).toBe(false);
  });

  it("a doc swapped for a directory after the check: the operating-system error carries the written-docs note", () => {
    const dir = bundleWith();
    const second = path.join(dir, "second.md");
    fs.writeFileSync(second, "second\n");
    swapLeafOnce(second, () => {
      fs.rmSync(second);
      fs.mkdirSync(second);
    });
    const message = refusal(() =>
      writeBundleDocs(dir, edits(["first.md", "second.md"]), "restamp"),
    );
    expect(message).toContain("EISDIR");
    expect(message).toContain(
      "Docs already written before this refusal: first.md.",
    );
    expect(read(path.join(dir, "first.md"))).toBe("new first.md\n");
  });

  it("the first doc swapped for a directory: the note says no doc had been written", () => {
    const dir = bundleWith();
    const first = path.join(dir, "first.md");
    swapLeafOnce(first, () => {
      fs.rmSync(first);
      fs.mkdirSync(first);
    });
    const message = refusal(() =>
      writeBundleDocs(dir, edits(["first.md"]), "repoint"),
    );
    expect(message).toContain("EISDIR");
    expect(message).toContain("No doc had been written before this refusal.");
  });

  it.skipIf(isRoot)(
    "a later doc that is read-only: the EACCES error carries the written-docs note",
    () => {
      const dir = bundleWith();
      const second = path.join(dir, "second.md");
      fs.writeFileSync(second, "second\n");
      fs.chmodSync(second, 0o444);
      const message = refusal(() =>
        writeBundleDocs(dir, edits(["first.md", "second.md"]), "restamp"),
      );
      expect(message).toContain("EACCES");
      expect(message).toContain(
        "Docs already written before this refusal: first.md.",
      );
      expect(read(second)).toBe("second\n");
    },
  );

  it("the special-file refusal gives the restamp and repoint remedy, not init's", () => {
    for (const command of ["restamp", "repoint"]) {
      const dir = bundleWith();
      fs.mkdirSync(path.join(dir, "second.md"));
      const message = refusal(() =>
        writeBundleDocs(dir, edits(["first.md", "second.md"]), command),
      );
      expect(message).toContain(`okf-kit ${command}`);
      expect(message).toContain(
        "Replace it with a regular file that has a single name, and run the command again.",
      );
      expect(message).not.toContain("Remove it and run");
    }
  });

  it("a name that contains a control character is escaped in the refusal", () => {
    const dir = tmpDir();
    const name = "bad\u001b[2Jname.md";
    fs.writeFileSync(path.join(dir, name), "x\n");
    fs.linkSync(path.join(dir, name), path.join(tmpDir(), "other.md"));
    const message = refusal(() =>
      writeBundleDocs(dir, edits([name]), "restamp"),
    );
    expect(message).not.toContain("\u001b");
    expect(message).toContain("\\x1b");
  });

  it("ordinary files: written in full, the old content gone", () => {
    const dir = bundleWith();
    fs.writeFileSync(
      path.join(dir, "second.md"),
      "a much longer old content\n",
    );
    writeBundleDocs(dir, edits(["first.md", "second.md"]), "restamp");
    expect(read(path.join(dir, "first.md"))).toBe("new first.md\n");
    expect(read(path.join(dir, "second.md"))).toBe("new second.md\n");
  });
});

/**
 * The window between the open and the `fstat`: a hard link to `victim` is put
 * at `target` just before the open, and the bundle name is removed just after
 * it, so the descriptor's own link count reads 1.
 */
function hardLinkInThenNameOut(target: string, victim: string): void {
  const state = swapLeafOnce(target, () => {
    fs.rmSync(target);
    fs.linkSync(victim, target);
  });
  const realFstat = fs.fstatSync.bind(fs);
  let removed = false;
  vi.spyOn(fs, "fstatSync").mockImplementation(((
    ...args: Parameters<typeof fs.fstatSync>
  ) => {
    // Only after the swap: the bundle load fstats its docs before any write.
    if (!removed && state.swaps > 0) {
      removed = true;
      fs.rmSync(target);
    }
    return realFstat(...args);
  }) as typeof fs.fstatSync);
}

describe("the window between the open and the fstat", () => {
  it("a hard link swapped in and its bundle name removed: refused, the file it led to is unchanged", () => {
    const dir = tmpDir();
    const target = path.join(dir, "doc.md");
    fs.writeFileSync(target, "bundle\n");
    const victim = path.join(tmpDir(), "victim.md");
    fs.writeFileSync(victim, "victim\n");
    hardLinkInThenNameOut(target, victim);
    const message = refusal(() =>
      overwriteExistingFileNoFollow(target, "NEW\n", "restamp"),
    );
    expect(message).toContain("no longer leads to the file that was opened");
    expect(read(victim)).toBe("victim\n");
  });

  it("the same through restamp --write and repoint --write", () => {
    const outside = path.join(tmpDir(), "victim.md");
    fs.writeFileSync(outside, "victim\n");
    const rs = staleRepo();
    hardLinkInThenNameOut(at(rs, "docs/okf/a.md"), outside);
    expect(refusal(() => restampWrite(rs))).toContain(
      "no longer leads to the file that was opened",
    );
    expect(read(outside)).toBe("victim\n");
    vi.restoreAllMocks();
    rs.cleanup();
    repo = undefined;

    const rp = driftedRepo();
    hardLinkInThenNameOut(at(rp, "docs/okf/a.md"), outside);
    expect(refusal(() => repointWrite(rp))).toContain(
      "no longer leads to the file that was opened",
    );
    expect(read(outside)).toBe("victim\n");
  });

  it("a second name added between the fstat and the check of the name: refused, nothing truncated", () => {
    const dir = tmpDir();
    const target = path.join(dir, "doc.md");
    fs.writeFileSync(target, "bundle\n");
    const second = path.join(tmpDir(), "second.md");
    const realFstat = fs.fstatSync.bind(fs);
    let linked = false;
    vi.spyOn(fs, "fstatSync").mockImplementation(((
      ...args: Parameters<typeof fs.fstatSync>
    ) => {
      const stat = realFstat(...args);
      if (!linked) {
        linked = true;
        fs.linkSync(target, second);
      }
      return stat;
    }) as typeof fs.fstatSync);
    const message = refusal(() =>
      overwriteExistingFileNoFollow(target, "NEW\n", "restamp"),
    );
    expect(message).toContain("no longer leads to the file that was opened");
    expect(read(target)).toBe("bundle\n");
  });

  it("the same inode number on another device is not the same file: refused, nothing truncated", () => {
    const dir = tmpDir();
    const target = path.join(dir, "doc.md");
    fs.writeFileSync(target, "bundle\n");
    const realFstat = fs.fstatSync.bind(fs);
    const realLstat = fs.lstatSync.bind(fs);
    let opened = false;
    vi.spyOn(fs, "fstatSync").mockImplementation(((
      ...args: Parameters<typeof fs.fstatSync>
    ) => {
      opened = true;
      return realFstat(...args);
    }) as typeof fs.fstatSync);
    vi.spyOn(fs, "lstatSync").mockImplementation(((
      ...args: Parameters<typeof fs.lstatSync>
    ) => {
      const stat = realLstat(...args) as fs.Stats;
      if (!opened || stat === undefined) return stat;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        dev: stat.dev + 1,
      });
    }) as typeof fs.lstatSync);
    const message = refusal(() =>
      overwriteExistingFileNoFollow(target, "NEW\n", "restamp"),
    );
    expect(message).toContain("no longer leads to the file that was opened");
    expect(read(target)).toBe("bundle\n");
  });

  it("the name replaced by another regular file after the open: refused, nothing truncated", () => {
    const dir = tmpDir();
    const target = path.join(dir, "doc.md");
    fs.writeFileSync(target, "bundle\n");
    const realFstat = fs.fstatSync.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "fstatSync").mockImplementation(((
      ...args: Parameters<typeof fs.fstatSync>
    ) => {
      if (!swapped) {
        swapped = true;
        fs.renameSync(target, `${target}.moved`);
        fs.writeFileSync(target, "replacement\n");
      }
      return realFstat(...args);
    }) as typeof fs.fstatSync);
    const message = refusal(() =>
      overwriteExistingFileNoFollow(target, "NEW\n", "restamp"),
    );
    expect(message).toContain("no longer leads to the file that was opened");
    expect(read(`${target}.moved`)).toBe("bundle\n");
    expect(read(target)).toBe("replacement\n");
  });
});

describe("overwriteExistingFileNoFollow", () => {
  it("never creates a file", () => {
    const dir = tmpDir();
    const file = path.join(dir, "new.md");
    expect(() => overwriteExistingFileNoFollow(file, "x\n", "restamp")).toThrow(
      UsageError,
    );
    expect(fs.existsSync(file)).toBe(false);
  });

  it("refuses a FIFO without blocking and without writing", () => {
    // a FIFO has no reader, so a write-only non-blocking open fails (ENXIO)
    const dir = tmpDir();
    const file = path.join(dir, "fifo.md");
    const made = runMkfifo(file);
    if (!made) return;
    expect(() => overwriteExistingFileNoFollow(file, "x\n", "restamp")).toThrow(
      /no longer a regular file that exists \(ENXIO\)/,
    );
  });

  it("refuses a FIFO that has a reader, from the descriptor's own fstat", () => {
    const dir = tmpDir();
    const file = path.join(dir, "fifo.md");
    if (!runMkfifo(file)) return;
    const reader = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    try {
      expect(() =>
        overwriteExistingFileNoFollow(file, "x\n", "restamp"),
      ).toThrow(/is a FIFO, not a regular file/);
    } finally {
      fs.closeSync(reader);
    }
  });

  it("leaves a regular file's mode and inode as they were", () => {
    const dir = tmpDir();
    const file = path.join(dir, "doc.md");
    fs.writeFileSync(file, "old\n", { mode: 0o640 });
    fs.chmodSync(file, 0o640);
    const before = fs.statSync(file);
    overwriteExistingFileNoFollow(file, "new\n", "restamp");
    const after = fs.statSync(file);
    expect(read(file)).toBe("new\n");
    expect(after.ino).toBe(before.ino);
    expect(after.mode).toBe(before.mode);
  });
});

function runMkfifo(file: string): boolean {
  try {
    // Node has no mkfifo; the system tool is the portable way to make one.
    execFileSync("mkfifo", [file]);
    return true;
  } catch {
    return false;
  }
}

describe("init's refusal text is unchanged", () => {
  it("symbolic link, hard link and special file read as they always did", () => {
    const dir = tmpDir();
    const target = path.join(dir, "real.md");
    fs.writeFileSync(target, "x\n");
    const link = path.join(dir, "link.md");
    fs.symlinkSync(target, link);
    const asDefault = refusal(() => assertScaffoldFileWritable(link));
    const asInit = refusal(() => assertScaffoldFileWritable(link, "init"));
    expect(asDefault).toBe(asInit);
    expect(asInit).toBe(
      `Refusing to write ${link}: it is a symbolic link (it points to ${target}), and okf-kit init never creates, truncates or writes a file through one. Nothing was written. Remove the link or replace it with a regular file, and run the command again.`,
    );

    const second = path.join(tmpDir(), "second.md");
    fs.linkSync(target, second);
    expect(refusal(() => assertScaffoldFileWritable(target))).toBe(
      `Refusing to write ${target}: it is a regular file with 2 hard links, so writing it would also change the other names. Nothing was written. Remove it and run the command again.`,
    );

    const sub = path.join(dir, "sub");
    fs.mkdirSync(sub);
    expect(refusal(() => assertScaffoldFileWritable(sub))).toBe(
      `Refusing to write ${sub}: it exists and is a directory, not a regular file. Nothing was written. Remove it and run the command again.`,
    );
  });

  it("nothing there is fine, for any command", () => {
    const missing = path.join(tmpDir(), "missing.md");
    expect(() => assertScaffoldFileWritable(missing)).not.toThrow();
    expect(() => assertScaffoldFileWritable(missing, "restamp")).not.toThrow();
  });
});
