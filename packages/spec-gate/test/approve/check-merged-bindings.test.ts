/**
 * Condition 4 after the merge: the bindings at the tip of the default branch
 * are the ones the pull request was approved with.
 *
 * The final lint at the tip compares the tip with itself, so the
 * `bindings-log` rule is run once more, alone, from the head commit the
 * host reports (where the approving reviews stand) and the start of every
 * measured first-parent step (the first parent of the merge commit first).
 * The head commit must hold a `bindings.log` that parses. From each, every
 * log that commit holds for the spec must be extended by the log at the
 * tip, and the bindings at the tip must be the replay of the entries after
 * it.
 *
 * | case | verdict |
 * |---|---|
 * | tip log = head log + valid bind entries, bindings = replay | holds |
 * | the head holds no log that parses (absent, empty, truncated) | `bindings-after-merge` |
 * | head `bindings.yaml` = replay of the head's log over its propose commit | holds |
 * | head `bindings.yaml` edited by hand (changed, missing or extra TP ID), nothing restores it | `bindings-after-merge` |
 * | as before, and a later default commit puts the bindings back | `bindings-after-merge` |
 * | the head's log edited (an entry the file does not show, a propose hash that is not the anchor's, a propose commit that is not there or holds no / an unparsable `bindings.yaml`) | `bindings-after-merge` |
 * | head `bindings.yaml` missing or unparsable, a later commit restores it | `bindings-after-merge` |
 * | log and `bindings.yaml` both absent at the head | `bindings-after-merge` (no log that parses) |
 * | tip log rewrites or drops an entry of the head's log | `bindings-after-merge` |
 * | squash carried other bindings / later default commit changed `bindings.yaml` without an entry | `bindings-after-merge` |
 * | the first parent holds a log the tip's log does not extend (draft and a second propose) | `bindings-after-merge` |
 * | the head commit is not in the repository | condition 3 `review-commit-unavailable`; condition 4 `head-unavailable` |
 * | a git read fails | `git-failed` |
 * | open mode | unchanged |
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseBindings,
  parseBindingsLog,
  serializeNextBind,
  serializeProposeEntry,
  sha256Tag,
} from "../../src/formats/index.js";
import { LintGitError } from "../../src/lint/git/index.js";
import type { GitInputs } from "../../src/lint/types.js";
import { serializeBindings } from "../../src/state/bind.js";
import { proposeSpecDir } from "../../src/state/index.js";
import {
  REMOTE_MAIN,
  SPEC_REL,
  cloneMain,
  refreshColdreadIn,
  type Change,
} from "../lint/git-helpers.js";
import {
  BIND_BINDINGS,
  BIND_PLAN,
  bindOk,
  bindOkRegather,
  commitSpec,
} from "../state/helpers.js";
import {
  FILLERS,
  OTHER_BINDINGS,
  afterMerge,
  build,
  check,
  checkLanded,
  codes,
  cond,
  editSpec,
  failing,
  land,
  propose,
  stepsOf,
  type Built,
  type Landed,
  type MergeHow,
} from "./helpers.js";

const seam = vi.hoisted(() => ({
  /** A commit at which `specDirsAt` throws a failed git read; `null` for none. */
  failAt: null as string | null,
  /** The git inputs of every run of the bindings-log rule alone. */
  runs: [] as unknown[],
  /** A commit at which the approval check is told no spec of the id is there; `null` for none. */
  noKinAt: null as string | null,
  /** A commit at which the read of `bindings.yaml` throws a failed git read; `null` for none. */
  blobFailAt: null as string | null,
}));

vi.mock("../../src/lint/rules/bindings-log.js", async (original) => {
  const actual =
    await original<typeof import("../../src/lint/rules/bindings-log.js")>();
  return {
    ...actual,
    kinAtDiffBase: (repo: string, commit: string, id: string, root: string) =>
      commit === seam.noKinAt
        ? []
        : actual.kinAtDiffBase(repo, commit, id, root),
  };
});

vi.mock("../../src/lint/git/blobs.js", async (original) => {
  const actual = await original<typeof import("../../src/lint/git/blobs.js")>();
  return {
    ...actual,
    regularBlobBytes: (repo: string, commit: string, repoPath: string) => {
      if (commit === seam.blobFailAt && repoPath.endsWith("/bindings.yaml")) {
        throw new LintGitError("git-failed", "git could not be run");
      }
      return actual.regularBlobBytes(repo, commit, repoPath);
    },
    specDirsAt: (repo: string, commit: string, root: string) => {
      if (commit === seam.failAt) {
        throw new LintGitError("git-failed", "git could not be run");
      }
      return actual.specDirsAt(repo, commit, root);
    },
  };
});

vi.mock("../../src/lint/run.js", async (original) => {
  const actual = await original<typeof import("../../src/lint/run.js")>();
  return {
    ...actual,
    checkBindingsLogAt: (dir: string, git: GitInputs) => {
      seam.runs.push(git);
      return actual.checkBindingsLogAt(dir, git);
    },
  };
});

beforeEach(() => {
  seam.failAt = null;
  seam.runs.length = 0;
  seam.noKinAt = null;
  seam.blobFailAt = null;
});

const ALL_OK = Array(8).fill("ok") as string[];
const FROM_HEAD = "from the head commit of the pull request";
const FROM_FIRST_PARENT = "from the first parent of the merge commit";
const LOG = `${SPEC_REL}/bindings.log`;
const BINDINGS = `${SPEC_REL}/bindings.yaml`;
const PLAN = `${SPEC_REL}/testplan.yaml`;

/** The plan with TP-2 as a measurement row: a kind that takes status new, where stays-green does not. */
const PLAN_TP2_LOOSE = BIND_PLAN.replace(
  /- id: TP-2\n(?: {2}.*\n)+?(?=- id: TP-3)/,
  '- id: TP-2\n  covers: [AC-1]\n  kind: measurement\n  claim: "login answers within the stated budget"\n  baseline: 100\n  threshold: 250\n  runs: 20\n',
);

/** The standard scenario, with one bind entry on the pull request after the propose. */
async function bound(): Promise<Built> {
  const s = await build();
  bindOk(s.repo, "TP-1", { status: "new", selector: "a new name" });
  const head = await commitSpec(s.repo, "bind on the pull request");
  return { ...s, head };
}

/** The first line of the log in the work tree of `m`: its propose entry. */
function proposeLine(m: Built): string {
  const text = fs.readFileSync(path.join(m.spec, "bindings.log"), "utf8");
  return `${text.split("\n")[0]!}\n`;
}

/**
 * Merges the branch `pr` into `main` as `how` does, but the merge commit
 * holds what `edit` makes of the merged work tree: an evil merge commit, or
 * a squash with other content. As in `land`, `main` first moves on by
 * unrelated commits, so the first-parent steps measured for the pull
 * request hold only unrelated commits of the default branch.
 */
async function landEdited(
  s: Built,
  how: "merge-commit" | "squash",
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  edit: (m: Built) => Record<string, string | null> | void,
): Promise<Built & Landed> {
  const head = await s.repo.sh("rev-parse", "pr");
  await s.repo.checkout("main");
  for (let i = 1; i <= FILLERS; i += 1) {
    await s.repo.commit({ [`filler-${i}.txt`]: `${i}\n` }, `filler ${i}`);
  }
  if (how === "squash") {
    await s.repo.sh("merge", "-q", "--squash", "pr");
  } else {
    await s.repo.sh("merge", "-q", "--no-ff", "--no-commit", "pr");
  }
  const merge = await s.repo.commit(edit(s) ?? {}, `${how} pr`);
  await s.repo.setRef(REMOTE_MAIN, merge);
  return { ...s, head, merge, landed: merge };
}

/**
 * Proposes the spec at `HEAD` of `s` measured from `c1`, where no log of the
 * spec exists, as the `relogged` fixture in helpers.ts does: the default ref is set
 * to `c1` for the propose and put back to `tip` afterwards. Measured from
 * the default branch the propose would see the log merged there.
 */
async function proposeFromC1(
  s: Built,
  tip: string,
): Promise<ReturnType<typeof proposeSpecDir>> {
  await s.repo.setRef(REMOTE_MAIN, s.c1);
  try {
    return proposeSpecDir(s.spec, {
      repo: s.dir,
      defaultRef: REMOTE_MAIN,
      base: s.c1,
    });
  } finally {
    await s.repo.setRef(REMOTE_MAIN, tip);
  }
}

/**
 * A spec that is merged with its log, and then a second pull request that
 * puts it back to draft without the log, edits its normative layer, and
 * proposes it again from the base `c1`, where no log exists to compare
 * with. That pull request is merged as `how` says. Its head holds a fresh
 * log, and the tip holds that log; the first parent holds the first one.
 */
async function reproposed(how: MergeHow): Promise<Built & Landed> {
  const first = await land(await build(), "merge-commit");
  const merged = await first.repo.head();
  await first.repo.checkout("pr2", merged);
  const file = path.join(first.spec, "spec.md");
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, "utf8")
      .replace(/^status: proposed$/m, "status: draft"),
  );
  editSpec(first.dir);
  await first.repo.commit({ [LOG]: null }, "back to draft, without the log");
  const result = await proposeFromC1(first, merged);
  if (result.kind !== "written") {
    throw new Error(
      `the second propose did not write: ${JSON.stringify(result)}`,
    );
  }
  const head = await commitSpec(first.repo, "propose again");
  await first.repo.checkout("main");
  for (let i = 1; i <= FILLERS; i += 1) {
    await first.repo.commit(
      { [`second-filler-${i}.txt`]: `${i}\n` },
      `second filler ${i}`,
    );
  }
  let merge: string;
  if (how === "merge-commit") {
    await first.repo.sh("merge", "-q", "--no-ff", "-m", "merge pr2", head);
    merge = await first.repo.head();
  } else if (how === "squash") {
    await first.repo.sh("merge", "-q", "--squash", "pr2");
    merge = await first.repo.commit({}, "squash pr2");
  } else {
    await first.repo.sh("rebase", "-q", "main", "pr2");
    await first.repo.checkout("main");
    await first.repo.sh("merge", "-q", "--ff-only", "pr2");
    merge = await first.repo.head();
  }
  await first.repo.setRef(REMOTE_MAIN, merge);
  return { ...first, head, merge, landed: merge };
}

describe("the bindings after the merge hold", { timeout: 60_000 }, () => {
  it.each(["merge-commit", "squash", "rebase"] as const)(
    "%s: the tip holds the head's log as it is, measured from the head commit only",
    async (how) => {
      const m = await land(await bound(), how);
      const report = await checkLanded(m);
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      const run = (diffBase: string) => ({
        repo: fs.realpathSync(m.dir),
        reference: m.landed,
        diffBase,
        head: m.landed,
      });
      // A step of the default branch whose start holds no log of the spec
      // is not asked. After a rebase merge the first parent is the
      // replayed propose commit, which holds the head's log without the
      // bind entry, and is asked.
      const steps = await stepsOf(m.dir, m.merge, report.merge!.commits);
      const withLog = how === "rebase" ? steps.slice(0, 1) : [];
      expect(seam.runs).toEqual([
        run(m.head),
        ...withLog.map((step) => run(step.from)),
      ]);
    },
  );

  it.each(["merge-commit", "squash", "rebase"] as const)(
    "%s: a valid bind entry on the default branch after the merge, the bindings its replay",
    async (how) => {
      const merged = await land(await bound(), how);
      bindOkRegather(merged.repo, "TP-2", {
        status: "existing",
        selector: "login still works",
      });
      const m = await afterMerge(merged, {}, "bind after the merge");
      const report = await checkLanded(m);
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    },
  );
});

describe(
  "the tip's log does not extend the head's log",
  { timeout: 60_000 },
  () => {
    it("merge-commit: the merge commit drops the bind entry of the head and puts the bindings back", async () => {
      const s = await bound();
      const m = await landEdited(s, "merge-commit", (w) => ({
        [LOG]: proposeLine(w),
        [BINDINGS]: fs
          .readFileSync(path.join(w.spec, "bindings.yaml"), "utf8")
          .replace("selector: a new name", "selector: rejects old token"),
      }));
      const report = await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "bindings-after-merge",
      });
      expect(cond(report, 4).message).toContain(`${FROM_HEAD}: log-rewritten`);
      expect(cond(report, 4).message).not.toContain(FROM_FIRST_PARENT);
      expect(failing(report)).toEqual([4]);
    });

    it("squash: the squash rewrites the bind entry with a recomputed chain", async () => {
      const s = await bound();
      const m = await landEdited(s, "squash", (w) => {
        fs.writeFileSync(path.join(w.spec, "bindings.log"), proposeLine(w));
        fs.writeFileSync(
          path.join(w.spec, "bindings.yaml"),
          fs
            .readFileSync(path.join(w.spec, "bindings.yaml"), "utf8")
            .replace("selector: a new name", "selector: rejects old token"),
        );
        bindOk(w.repo, "TP-1", { status: "new", selector: "another name" });
      });
      const report = await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "bindings-after-merge",
      });
      expect(cond(report, 4).message).toContain(`${FROM_HEAD}: log-rewritten`);
      expect(failing(report)).toEqual([4]);
    });

    it("rebase: a later commit of the default branch drops the bind entry", async () => {
      const merged = await land(await bound(), "rebase");
      const m = await afterMerge(merged, {
        [LOG]: proposeLine(merged),
        [BINDINGS]: fs
          .readFileSync(path.join(merged.spec, "bindings.yaml"), "utf8")
          .replace("selector: a new name", "selector: rejects old token"),
      });
      const report = await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "bindings-after-merge",
      });
      expect(cond(report, 4).message).toContain(`${FROM_HEAD}: log-rewritten`);
      expect(failing(report)).toEqual([4]);
    });
  },
);

describe(
  "the bindings at the tip are not the replay of the head's log",
  { timeout: 60_000 },
  () => {
    it("squash: the squash carried other bindings than the head's, without an entry", async () => {
      const m = await landEdited(await build(), "squash", () => ({
        [BINDINGS]: OTHER_BINDINGS,
      }));
      const report = await checkLanded(m);
      expect(cond(report, 4)).toEqual({
        condition: 4,
        name: "proposed-and-clean",
        ok: false,
        code: "bindings-after-merge",
        message: `the bindings log at the tip of the default branch does not hold measured ${FROM_HEAD}: replay-mismatch. The log at the tip must extend every log these commits hold for this spec, and the bindings at the tip must be the replay of the entries after it: the bindings on the default branch are not the ones that were approved`,
      });
      expect(failing(report)).toEqual([4]);
      // The message names codes only, never file content.
      expect(cond(report, 4).message).not.toContain("login still works");
    });

    it("merge-commit: the merge commit carried other bindings than the head's, without an entry", async () => {
      const m = await landEdited(await build(), "merge-commit", () => ({
        [BINDINGS]: OTHER_BINDINGS,
      }));
      const report = await checkLanded(m);
      expect(cond(report, 4).code).toBe("bindings-after-merge");
      expect(cond(report, 4).message).toContain(
        `${FROM_HEAD}: replay-mismatch`,
      );
      expect(failing(report)).toEqual([4]);
    });

    it.each(["merge-commit", "squash"] as const)(
      "%s: a later commit of the default branch changed bindings.yaml without an entry",
      async (how) => {
        const merged = await land(await build(), how);
        const m = await afterMerge(merged, { [BINDINGS]: OTHER_BINDINGS });
        const report = await checkLanded(m);
        expect(cond(report, 4).code).toBe("bindings-after-merge");
        expect(cond(report, 4).message).toContain(
          `${FROM_HEAD}: replay-mismatch`,
        );
        expect(failing(report)).toEqual([4]);
      },
    );

    it("the head commit is asked whatever the search for the spec there says", async () => {
      const m = await landEdited(await build(), "squash", () => ({
        [BINDINGS]: OTHER_BINDINGS,
      }));
      seam.noKinAt = m.head;
      const report = await checkLanded(m);
      expect(cond(report, 4).code).toBe("bindings-after-merge");
      expect(cond(report, 4).message).toContain(
        `${FROM_HEAD}: replay-mismatch`,
      );
    });

    it("a testplan.yaml at the tip that does not parse: the rule does not run, and that is no pass", async () => {
      const merged = await land(await build(), "squash");
      const m = await afterMerge(merged, {
        [`${SPEC_REL}/testplan.yaml`]: "- id: [\n",
      });
      const report = await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "bindings-after-merge",
        message: `the bindings log at the tip of the default branch is not checked ${FROM_HEAD}: the input testplan of the spec directory did not load`,
      });
    });

    it("a bindings.yaml at the tip that does not parse: the rule does not run, and that is no pass", async () => {
      const merged = await land(await build(), "squash");
      const m = await afterMerge(merged, { [BINDINGS]: "TP-1: [\n" });
      const report = await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "bindings-after-merge",
        message: `the bindings log at the tip of the default branch is not checked ${FROM_HEAD}: the input bindings of the spec directory did not load`,
      });
    });
  },
);

describe(
  "the default branch before the merge holds a log the tip's log does not extend",
  { timeout: 60_000 },
  () => {
    it.each(["merge-commit", "squash", "rebase"] as const)(
      "%s: a merged spec put back to draft and proposed again",
      async (how) => {
        const m = await reproposed(how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
        });
        // After a rebase merge the first parent is the replayed draft
        // without a log; the default branch before the merge is the start
        // of the second step, below the replayed commits.
        const where =
          how === "rebase"
            ? "from the commit 2 first-parent steps below the merge commit"
            : FROM_FIRST_PARENT;
        expect(cond(report, 4).message).toContain(`${where}: log-rewritten`);
        expect(cond(report, 4).message).not.toContain(FROM_HEAD);
        // The rebase replays the draft commit: the repository check sees
        // the spec go back to draft over a step of the merge.
        expect(failing(report)).toEqual(how === "rebase" ? [4, 8] : [4]);
      },
    );
  },
);

/** The head of `s` with `files` committed on the pull request on top of it. */
async function withHeadEdit(
  s: Built,
  files: Record<string, Change>,
  message: string,
): Promise<Built> {
  return { ...s, head: await s.repo.commit(files, message) };
}

/** The log in the work tree of `m`, as lines without a line feed. */
function logLines(m: Built): string[] {
  const text = fs.readFileSync(path.join(m.spec, "bindings.log"), "utf8");
  return text.split("\n").filter((line) => line !== "");
}

/** The bindings in the work tree of `m`, as the pull request left them. */
function bindingsText(m: Built): string {
  return fs.readFileSync(path.join(m.spec, "bindings.yaml"), "utf8");
}

/** An edit of a text: the first `from` replaced by `to`; the text itself if `from` is not in it. */
function bindingsText1(
  from: string,
  to: string,
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
): (text: string) => string {
  return (text) => text.replace(from, to);
}

/** What `anchoredAtX` commits as X and as Y, given the draft it starts from. */
// The base no-unused-vars rule reads the names in a signature as variables.
// eslint-disable-next-line no-unused-vars
type AnchorFiles = (s: Built) => Promise<Anchor>;
interface Anchor {
  atX: Record<string, Change>;
  back: Record<string, Change>;
}

/**
 * A draft spec with the history D, X, Y: `atX` is committed on D as X, `back`
 * on X as Y, the spec is proposed at Y (its log names Y), and a last commit
 * rewrites the log to one propose entry that names X and records the hash
 * `hash`. The head holds the bindings of Y.
 */
async function anchoredAtX(files: AnchorFiles, hash: string): Promise<Built> {
  const s = await build({ propose: false });
  const { atX, back } = await files(s);
  const x = await s.repo.commit(atX, "x: the commit the log will name");
  await s.repo.commit(back, "y: back to a plain draft");
  await propose(s.repo);
  const line = serializeProposeEntry(x, hash);
  const head = await s.repo.commit(
    { [LOG]: `${line}\n` },
    "rewrite the log to name x",
  );
  return { ...s, head };
}

const NOT_REPLAY =
  "the bindings at the head commit of the pull request are not the replay of its own bindings.log";

describe(
  "the head's bindings are the replay of the head's log",
  { timeout: 60_000 },
  () => {
    const shapes = ["merge-commit", "squash", "rebase"] as const;

    it.each(shapes)(
      "%s: a bind on the pull request, bindings the replay: approved",
      async (how) => {
        const m = await land(await bound(), how);
        const report = await checkLanded(m);
        expect(codes(report)).toEqual(ALL_OK);
        expect(report.approved).toBe(true);
      },
    );

    it.each(shapes)(
      "%s: a head with a propose entry and no bind entry, bindings as proposed: approved",
      async (how) => {
        const m = await land(await build(), how);
        const report = await checkLanded(m);
        expect(codes(report)).toEqual(ALL_OK);
        expect(report.approved).toBe(true);
      },
    );

    // What the pull request changes by hand in bindings.yaml, each against
    // the head of a pull request that bound TP-1 with an entry: the
    // changed, the missing and the extra TP ID are all unbound by the log.
    const edits = {
      "changed TP-2 (not bound by the log)": [
        bindingsText1("selector: login works", "selector: login still works"),
        "TP-2",
      ],
      "missing TP-2 (not bound by the log)": [
        (text: string) => text.slice(0, text.indexOf("TP-2:")),
        "TP-2",
      ],
      "extra TP-3 (not bound by the log)": [
        (text: string) =>
          `${text}TP-3:\n  status: existing\n  selector: another one\n`,
        "TP-3",
      ],
      "changed TP-1 (bound by the log, to something else)": [
        bindingsText1("selector: a new name", "selector: another name"),
        "TP-1",
      ],
    } as const;

    describe.each(Object.entries(edits))(
      "bindings.yaml edited by hand at the head: %s",
      (_name, [edit, tp]) => {
        it.each(shapes)(
          "%s: a later commit of the default branch puts the bindings back: not approved",
          async (how) => {
            const s = await bound();
            const original = bindingsText(s);
            const edited = await withHeadEdit(
              s,
              { [BINDINGS]: edit(original) },
              "change a binding by hand",
            );
            const merged = await land(edited, how);
            const m = await afterMerge(
              merged,
              { [BINDINGS]: original },
              "put the bindings back",
            );
            const report = await checkLanded(m);
            expect(cond(report, 4)).toMatchObject({
              ok: false,
              code: "bindings-after-merge",
            });
            expect(cond(report, 4).message).toContain(NOT_REPLAY);
            expect(cond(report, 4).message).toContain(`the binding of ${tp} `);
            expect(failing(report)).toEqual([4]);
            expect(report.approved).toBe(false);
          },
        );

        it.each(shapes)(
          "%s: nothing restores them: not approved",
          async (how) => {
            const s = await bound();
            const edited = await withHeadEdit(
              s,
              { [BINDINGS]: edit(bindingsText(s)) },
              "change a binding by hand",
            );
            const m = await land(edited, how);
            const report = await checkLanded(m);
            expect(cond(report, 4)).toMatchObject({
              ok: false,
              code: "bindings-after-merge",
            });
            expect(cond(report, 4).message).toContain(NOT_REPLAY);
            expect(report.approved).toBe(false);
          },
        );
      },
    );

    it("the message names TP IDs only, and at most five of them", async () => {
      const s = await bound();
      const original = bindingsText(s);
      const many = Array.from(
        { length: 7 },
        (_, i) =>
          `TP-${i + 10}:\n  status: existing\n  selector: secret selector ${i}\n`,
      ).join("");
      const edited = await withHeadEdit(
        s,
        { [BINDINGS]: `${original}${many}` },
        "add bindings by hand",
      );
      const merged = await land(edited, "squash");
      const m = await afterMerge(merged, { [BINDINGS]: original });
      const message = cond(await checkLanded(m), 4).message;
      expect(message).toContain(
        "the binding of TP-10, TP-11, TP-12, TP-13, TP-14 and 2 more at the head commit",
      );
      expect(message).not.toContain("secret selector");
    });

    it.each(shapes)(
      "%s: the log names a bind that bindings.yaml at the head does not show: not approved",
      async (how) => {
        const s = await bound();
        const before = bindingsText(s);
        // The log of the pull request gains an entry for TP-2, and the file
        // is put back to what it was without it.
        bindOk(s.repo, "TP-2", { status: "existing", selector: "one more" });
        const after = bindingsText(s);
        const edited = await withHeadEdit(
          s,
          { [BINDINGS]: before },
          "log without the file",
        );
        const merged = await land(edited, how);
        const m = await afterMerge(
          merged,
          { [BINDINGS]: after },
          "the file catches up",
        );
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
        });
        expect(cond(report, 4).message).toContain(NOT_REPLAY);
        expect(cond(report, 4).message).toContain("the binding of TP-2 ");
      },
    );

    describe.each(shapes)("%s: what cannot be read is no pass", (how) => {
      it("bindings.yaml is missing at the head, and a later commit restores it", async () => {
        const s = await bound();
        const original = bindingsText(s);
        const edited = await withHeadEdit(
          s,
          { [BINDINGS]: null },
          "delete the bindings",
        );
        const merged = await land(edited, how);
        const m = await afterMerge(merged, { [BINDINGS]: original });
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: bindings.yaml at the head commit is missing or is not a regular file`,
        });
      });

      it("bindings.yaml does not parse at the head, and a later commit restores it", async () => {
        const s = await bound();
        const original = bindingsText(s);
        const edited = await withHeadEdit(
          s,
          { [BINDINGS]: "TP-1: [\n" },
          "break the bindings",
        );
        const merged = await land(edited, how);
        const m = await afterMerge(merged, { [BINDINGS]: original });
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: bindings.yaml at the head commit does not parse`,
        });
      });

      it("the propose entry records another hash than bindings.yaml at the propose commit has", async () => {
        const s = await build();
        const [first] = logLines(s);
        const entry = JSON.parse(first!) as { commit: string };
        const forged = serializeProposeEntry(entry.commit, sha256Tag("other"));
        const edited = await withHeadEdit(
          s,
          { [LOG]: `${forged}\n` },
          "rewrite the propose hash",
        );
        const m = await land(edited, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: the hash of bindings.yaml at the propose commit is not the one the propose entry records`,
        });
      });

      it("the propose entry names a commit that is not in the repository", async () => {
        const s = await build();
        const forged = serializeProposeEntry("a".repeat(40), sha256Tag("x"));
        const edited = await withHeadEdit(
          s,
          { [LOG]: `${forged}\n` },
          "name another commit",
        );
        const m = await land(edited, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: the propose entry names a commit that is not in the repository, and the default branch before the pull request holds no bindings.log for this spec with the same propose entry to anchor it`,
        });
      });

      it("the propose commit holds no bindings.yaml for the spec", async () => {
        const s = await anchoredAtX(
          async () => ({
            atX: { [BINDINGS]: null },
            back: { [BINDINGS]: BIND_BINDINGS },
          }),
          sha256Tag("x"),
        );
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: bindings.yaml at the propose commit is missing or is not a regular file`,
        });
      });

      it("bindings.yaml at the propose commit does not parse, though the entry records its hash", async () => {
        const broken = "TP-1: [\n";
        const s = await anchoredAtX(
          async () => ({
            atX: { [BINDINGS]: broken },
            back: { [BINDINGS]: BIND_BINDINGS },
          }),
          sha256Tag(broken),
        );
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: bindings.yaml at the propose commit does not parse`,
        });
      });
    });

    it.each(shapes)(
      "%s: the head holds neither log nor bindings.yaml: no log that parses, never a pass",
      async (how) => {
        const s = await build();
        const edited = await withHeadEdit(
          s,
          { [LOG]: null, [BINDINGS]: null },
          "delete both",
        );
        const m = await land(edited, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
        });
        expect(cond(report, 4).message).toContain("holds no bindings.log");
        expect(report.approved).toBe(false);
      },
    );

    it("a git read of bindings.yaml at the head fails: git-failed", async () => {
      const m = await land(await bound(), "squash");
      seam.blobFailAt = m.head;
      const report = await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "git-failed",
      });
    });
  },
);

/** The text of `spec.md` in the work tree of `s`. */
function specText(s: Built): string {
  return fs.readFileSync(path.join(s.spec, "spec.md"), "utf8");
}

describe(
  "the head's log is held to what the open mode holds a log to",
  { timeout: 60_000 },
  () => {
    const shapes = ["merge-commit", "squash", "rebase"] as const;
    const planHash = sha256Tag(BIND_BINDINGS);

    it.each(shapes)(
      "%s: the log re-anchored at the commit of a hand edit of the bindings",
      async (how) => {
        const s = await build();
        // The hand edit is a commit of the pull request after the propose,
        // where the spec is proposed and the log exists; the log is then
        // rewritten to one propose entry that names it.
        const edited = await s.repo.commit(
          { [BINDINGS]: OTHER_BINDINGS },
          "change a binding by hand",
        );
        const head = await s.repo.commit(
          {
            [LOG]: `${serializeProposeEntry(edited, sha256Tag(OTHER_BINDINGS))}\n`,
          },
          "name the hand edit as the propose commit",
        );
        const m = await land({ ...s, head }, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: spec.md at the propose commit is not a draft; bindings.log already exists at the propose commit`,
        });
        expect(report.approved).toBe(false);
      },
    );

    it.each(shapes)(
      "%s: the log names a commit of another branch, which is no ancestor of the head",
      async (how) => {
        const s = await build({ propose: false });
        // Another branch from the draft: the spec is a draft there, with no
        // log and the bindings the pull request wants.
        await s.repo.checkout("elsewhere", s.draft);
        const other = await s.repo.commit(
          { [BINDINGS]: OTHER_BINDINGS },
          "the bindings, on another branch",
        );
        await s.repo.checkout("pr");
        await propose(s.repo);
        const head = await s.repo.commit(
          {
            [LOG]: `${serializeProposeEntry(other, sha256Tag(OTHER_BINDINGS))}\n`,
            [BINDINGS]: OTHER_BINDINGS,
          },
          "name a commit of another branch",
        );
        const m = await land({ ...s, head }, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: the commit the propose entry names is not an ancestor of the head commit, and the default branch before the pull request holds no bindings.log for this spec with the same propose entry to anchor it`,
        });
        expect(report.approved).toBe(false);
      },
    );

    it.each(shapes)(
      "%s: spec.md is not a draft at the propose commit, and no log exists there",
      async (how) => {
        const s = await anchoredAtX(async (w) => {
          const draft = specText(w);
          return {
            atX: {
              [`${SPEC_REL}/spec.md`]: draft.replace(
                /^status: draft$/m,
                "status: proposed",
              ),
            },
            back: { [`${SPEC_REL}/spec.md`]: draft },
          };
        }, planHash);
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: spec.md at the propose commit is not a draft`,
        });
      },
    );

    it.each(shapes)(
      "%s: a bindings.log exists at the propose commit, and the spec is a draft there",
      async (how) => {
        const s = await anchoredAtX(
          async () => ({ atX: { [LOG]: "{}\n" }, back: { [LOG]: null } }),
          planHash,
        );
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: bindings.log already exists at the propose commit`,
        });
      },
    );

    it.each(shapes)(
      "%s: the commit the propose entry names holds no testplan.yaml, so the kinds are not known",
      async (how) => {
        const s = await anchoredAtX(
          async () => ({
            atX: { [`${SPEC_REL}/testplan.yaml`]: null },
            back: { [`${SPEC_REL}/testplan.yaml`]: BIND_PLAN },
          }),
          planHash,
        );
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: testplan.yaml does not exist in the spec directory at the propose commit, so the kinds of the bind entries are not known`,
        });
        expect(report.approved).toBe(false);
      },
    );

    it.each(shapes)(
      "%s: the commit the propose entry names holds a testplan.yaml that does not parse",
      async (how) => {
        const s = await anchoredAtX(
          async () => ({
            atX: { [`${SPEC_REL}/testplan.yaml`]: "not: a list\n" },
            back: { [`${SPEC_REL}/testplan.yaml`]: BIND_PLAN },
          }),
          planHash,
        );
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: testplan.yaml at the propose commit does not parse, so the kinds of the bind entries are not known`,
        });
        expect(report.approved).toBe(false);
      },
    );

    /** The head of `s` after a bind entry written by hand: `tp` bound to `binding`. */
    async function handBind(
      s: Built,
      tp: string,
      status: "new" | "existing",
    ): Promise<Built> {
      const logPath = path.join(s.spec, "bindings.log");
      const parsed = parseBindingsLog(fs.readFileSync(logPath, "utf8"));
      const bindings = parseBindings(bindingsText(s));
      if (!parsed.ok || !bindings.ok) throw new Error("fixture does not parse");
      const binding = {
        status,
        selector: "a hand-written entry",
        fixtures: [],
      };
      const line = serializeNextBind(parsed.value, tp, binding);
      return withHeadEdit(
        s,
        {
          [LOG]: `${fs.readFileSync(logPath, "utf8")}${line}\n`,
          [BINDINGS]: serializeBindings({ ...bindings.value, [tp]: binding }),
        },
        "a bind entry written by hand",
      );
    }

    it.each(shapes)(
      "%s: a bind entry moves a red-first row from existing back to new",
      async (how) => {
        const s = await bound();
        bindOk(s.repo, "TP-1", { status: "existing", selector: "a new name" });
        const moved = await withHeadEdit(
          s,
          {},
          "bind to existing, with spec-gate bind",
        );
        const edited = await handBind(moved, "TP-1", "new");
        const m = await land(edited, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
        });
        expect(cond(report, 4).message).toContain(
          `${NOT_REPLAY}: the bind entry for TP-1 sets status new after existing: kind red-first moves from new to existing, never back`,
        );
        expect(report.approved).toBe(false);
      },
    );

    it.each(shapes)(
      "%s: a bind entry names a TP ID the running set does not have",
      async (how) => {
        const edited = await handBind(await build(), "TP-9", "existing");
        const m = await land(edited, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
        });
        expect(cond(report, 4).message).toContain(
          `${NOT_REPLAY}: the bind entry for TP-9 names a TP ID that bindings.yaml did not have at the propose commit`,
        );
      },
    );

    it.each(shapes)(
      "%s: testplan.yaml at the head does not parse, so the kinds are not known",
      async (how) => {
        const s = await withHeadEdit(
          await bound(),
          { [`${SPEC_REL}/testplan.yaml`]: "- id: [\n" },
          "break the test plan",
        );
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
        });
        expect(cond(report, 4).message).toContain(
          `${NOT_REPLAY}: testplan.yaml at the head commit is missing, is not a regular file or does not parse`,
        );
      },
    );

    describe("a later pull request on a spec that an earlier one merged", () => {
      // The base no-unused-vars rule reads the names in a signature as variables.
      // eslint-disable-next-line no-unused-vars
      type Files = (first: Built & Landed) => Record<string, Change>;
      // eslint-disable-next-line no-unused-vars
      type Edit = (first: Built & Landed) => void;
      /**
       * The spec is merged by a squash (so its propose commit is no ancestor
       * of what follows) and a second pull request starts at the merge. Its
       * log is the merged one, anchored by the merged state of the default
       * branch before it.
       */
      async function later(
        how: "merge-commit" | "squash" | "rebase",
        files: Files,
        edit?: Edit,
      ): Promise<Built & Landed> {
        const first = await land(await bound(), "squash");
        await first.repo.checkout("later", first.landed);
        edit?.(first);
        const head = await first.repo.commit(
          files(first),
          "second pull request",
        );
        await first.repo.sh("branch", "-f", "pr", head);
        return land({ ...first, head }, how);
      }

      it.each(shapes)(
        "%s: a binding changed by hand, and a later commit puts it back: not approved",
        async (how) => {
          let original = "";
          const second = await later(how, (first) => {
            original = bindingsText(first);
            return {
              [BINDINGS]: original.replace(
                "selector: login works",
                "selector: login still works",
              ),
            };
          });
          const m = await afterMerge(second, { [BINDINGS]: original });
          const report = await checkLanded(m);
          expect(cond(report, 4)).toMatchObject({
            ok: false,
            code: "bindings-after-merge",
          });
          expect(cond(report, 4).message).toContain(
            `${NOT_REPLAY}: the binding of TP-2 at the head commit`,
          );
        },
      );

      it.each(shapes)(
        "%s: a bind with spec-gate bind on it: the merged state anchors the head's log",
        async (how) => {
          const second = await later(
            how,
            () => ({}),
            (first) => {
              bindOkRegather(first.repo, "TP-2", {
                status: "existing",
                selector: "login still works",
              });
            },
          );
          const report = await checkLanded(second);
          expect(cond(report, 4)).toMatchObject({ ok: true });
        },
      );
    });

    /**
     * The pull request edits the spec in place on a branch from the commit
     * `from`, and `main` gains a bind between the branch point and the
     * merge when `gain` says so.
     */
    async function branchedFrom(gain: boolean): Promise<Built & Landed> {
      const first = await land(await bound(), "squash");
      await first.repo.checkout("later", first.landed);
      editSpec(first.dir);
      const head = await first.repo.commit({}, "the spec says 403");
      await first.repo.checkout("main");
      if (gain) {
        bindOkRegather(first.repo, "TP-2", {
          status: "existing",
          selector: "login still works",
        });
        await commitSpec(first.repo, "a bind on the default branch");
      }
      await first.repo.sh("branch", "-f", "pr", head);
      return { ...first, head };
    }

    it.each(shapes)(
      "%s: the default branch gained a bind between the branch point and the merge: the log is anchored at the branch point",
      async (how) => {
        const m = await land(await branchedFrom(true), how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({ ok: true });
        expect(failing(report)).not.toContain(4);
      },
    );

    it.each(shapes)(
      "%s: the same pull request when the default branch gained nothing",
      async (how) => {
        const m = await land(await branchedFrom(false), how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({ ok: true });
      },
    );

    it.each(["merge-commit", "squash"] as const)(
      "%s: the commit the pull request branched from holds a bindings.yaml that does not match the merged log",
      async (how) => {
        const first = await land(await bound(), "squash");
        // The default branch changes a binding the merged log binds, by
        // hand, and the pull request branches from there.
        await first.repo.checkout("main");
        await first.repo.commit(
          {
            [BINDINGS]: bindingsText(first).replace(
              "selector: a new name",
              "selector: a hand edit",
            ),
          },
          "change a bound binding by hand on the default branch",
        );
        await first.repo.checkout("later", await first.repo.head());
        editSpec(first.dir);
        const head = await first.repo.commit({}, "the spec says 403");
        await first.repo.sh("branch", "-f", "pr", head);
        const m = await land({ ...first, head }, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
        });
        expect(cond(report, 4).message).toContain(
          "does not match its bindings.log for TP-1",
        );
      },
    );

    it("merge-commit: the head and the first parent have two merge bases: no one commit to anchor the log at", async () => {
      const first = await land(await bound(), "squash");
      // A criss-cross: the branch and the default branch each merge the
      // other's newest commit, so the head and the first parent of the
      // final merge commit have the two commits as merge bases.
      await first.repo.checkout("later", first.landed);
      const a = await first.repo.commit({ "a.txt": "a\n" }, "a");
      await first.repo.checkout("main");
      const b = await first.repo.commit({ "b.txt": "b\n" }, "b");
      await first.repo.checkout("later");
      await first.repo.sh("merge", "-q", "--no-ff", "-m", "take b", b);
      const head = await first.repo.head();
      await first.repo.checkout("main");
      await first.repo.sh("merge", "-q", "--no-ff", "-m", "take a", a);
      await first.repo.sh("merge", "-q", "--no-ff", "-m", "merge later", head);
      const merge = await first.repo.head();
      await first.repo.setRef(REMOTE_MAIN, merge);
      const m: Built & Landed = { ...first, head, merge, landed: merge };
      const report = await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "bindings-after-merge",
      });
      expect(cond(report, 4).message).toContain("have 2 merge bases");
    });

    describe("the kinds are those at the anchor and at the head", () => {
      /** The kind of TP-2 as the message of a refusal names it. */
      const STAYS_GREEN_REFUSES =
        "the bind entry for TP-2 sets status new after existing: kind stays-green needs binding status existing";

      /** `s` with the plan of its work tree replaced and the cold read refreshed, committed. */
      async function withPlan(s: Built, plan: string): Promise<Built> {
        fs.writeFileSync(path.join(s.spec, "testplan.yaml"), plan);
        refreshColdreadIn(s.dir, s.spec);
        return withHeadEdit(s, {}, "change the plan");
      }

      /** A draft whose log names X, an earlier draft whose plan gives TP-2 the loose kind. */
      async function anchoredAtLoose(): Promise<Built> {
        return anchoredAtX(
          async () => ({
            atX: { [PLAN]: PLAN_TP2_LOOSE },
            back: { [PLAN]: BIND_PLAN },
          }),
          sha256Tag(BIND_BINDINGS),
        );
      }

      it.each(shapes)(
        "%s: the control: a kind loosened after propose, and a bind that both kinds allow: approved",
        async (how) => {
          expect(PLAN_TP2_LOOSE).not.toBe(BIND_PLAN);
          const loosened = await withPlan(await build(), PLAN_TP2_LOOSE);
          bindOkRegather(loosened.repo, "TP-2", {
            status: "existing",
            selector: "login still works",
          });
          const edited = await withHeadEdit(loosened, {}, "bind TP-2");
          const m = await land(edited, how);
          const report = await checkLanded(m);
          expect(codes(report)).toEqual(ALL_OK);
          expect(report.approved).toBe(true);
        },
      );

      it.each(shapes)(
        "%s: a kind loosened after propose, and a bind that relies on it: not approved",
        async (how) => {
          const loosened = await withPlan(await build(), PLAN_TP2_LOOSE);
          const edited = await handBind(loosened, "TP-2", "new");
          const m = await land(edited, how);
          const report = await checkLanded(m);
          expect(cond(report, 4)).toMatchObject({
            ok: false,
            code: "bindings-after-merge",
          });
          expect(cond(report, 4).message).toContain(
            `${NOT_REPLAY}: ${STAYS_GREEN_REFUSES} (the kind of its row at the propose commit)`,
          );
          expect(failing(report)).toEqual([4]);
          expect(report.approved).toBe(false);
        },
      );

      it.each(shapes)(
        "%s: a propose entry that names an earlier draft with the loose kind, the plan at the head strict: not approved",
        async (how) => {
          const forged = await handBind(await anchoredAtLoose(), "TP-2", "new");
          const m = await land(forged, how);
          const report = await checkLanded(m);
          expect(cond(report, 4)).toMatchObject({
            ok: false,
            code: "bindings-after-merge",
          });
          expect(cond(report, 4).message).toContain(
            `${NOT_REPLAY}: ${STAYS_GREEN_REFUSES} (the kind of its row at the head commit)`,
          );
          expect(report.approved).toBe(false);
        },
      );

      it("open mode: a propose entry that names an earlier draft with the loose kind: refused by the lint", async () => {
        const forged = await handBind(await anchoredAtLoose(), "TP-2", "new");
        const report = await check(forged);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "lint-errors",
        });
        expect(cond(report, 4).message).toContain("bindings-log");
        expect(report.approved).toBe(false);
      });

      it("open mode: a kind loosened after propose, and a bind that relies on it: refused by the lint", async () => {
        const loosened = await withPlan(await build(), PLAN_TP2_LOOSE);
        const forged = await handBind(loosened, "TP-2", "new");
        const report = await check(forged);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "lint-errors",
        });
        expect(report.approved).toBe(false);
      });

      describe("the merged state anchors the log", () => {
        it.each(shapes)(
          "%s: the kind loosened by the pull request, and a bind that relies on it: not approved",
          async (how) => {
            const first = await land(await bound(), "squash");
            await first.repo.checkout("later", first.landed);
            const head = (
              await withPlan({ ...first, head: first.landed }, PLAN_TP2_LOOSE)
            ).head;
            const edited = await handBind({ ...first, head }, "TP-2", "new");
            await first.repo.sh("branch", "-f", "pr", edited.head);
            const m = await land(edited, how);
            const report = await checkLanded(m);
            expect(cond(report, 4)).toMatchObject({
              ok: false,
              code: "bindings-after-merge",
            });
            expect(cond(report, 4).message).toContain(
              `${NOT_REPLAY}: ${STAYS_GREEN_REFUSES} (the kind of its row on the default branch before the pull request)`,
            );
          },
        );

        it.each(shapes)(
          "%s: the default branch before the pull request has the loose kind, the plan at the head is strict: not approved",
          async (how) => {
            const first = await land(await bound(), "squash");
            await first.repo.checkout("main");
            fs.writeFileSync(
              path.join(first.spec, "testplan.yaml"),
              PLAN_TP2_LOOSE,
            );
            await commitSpec(first.repo, "the default branch loosens TP-2");
            await first.repo.checkout("later", await first.repo.head());
            fs.writeFileSync(path.join(first.spec, "testplan.yaml"), BIND_PLAN);
            const strict = await withHeadEdit(
              { ...first, head: first.landed },
              {},
              "the pull request restores the plan",
            );
            const edited = await handBind(strict, "TP-2", "new");
            await first.repo.sh("branch", "-f", "pr", edited.head);
            const m = await land(edited, how);
            const report = await checkLanded(m);
            expect(cond(report, 4)).toMatchObject({
              ok: false,
              code: "bindings-after-merge",
            });
            expect(cond(report, 4).message).toContain(
              `${NOT_REPLAY}: ${STAYS_GREEN_REFUSES} (the kind of its row at the head commit)`,
            );
          },
        );
      });
    });

    describe("bindings.yaml that is a link or not UTF-8", () => {
      const NOT_UTF8 = Buffer.concat([
        Buffer.from(BIND_BINDINGS),
        Buffer.from([0x23, 0x20, 0xff, 0x0a]),
      ]);

      it.each(shapes)(
        "%s: a link at the head, restored by a later commit",
        async (how) => {
          const s = await bound();
          const original = bindingsText(s);
          const edited = await withHeadEdit(
            s,
            { [BINDINGS]: { linkTo: "testplan.yaml" } },
            "bindings.yaml as a link",
          );
          const merged = await land(edited, how);
          const m = await afterMerge(merged, { [BINDINGS]: original });
          const report = await checkLanded(m);
          expect(cond(report, 4)).toMatchObject({
            ok: false,
            code: "bindings-after-merge",
            message: `${NOT_REPLAY}: bindings.yaml at the head commit is missing or is not a regular file`,
          });
        },
      );

      it.each(shapes)(
        "%s: a byte that is not UTF-8 at the head, restored by a later commit",
        async (how) => {
          const s = await bound();
          const original = bindingsText(s);
          fs.writeFileSync(
            path.join(s.spec, "bindings.yaml"),
            Buffer.concat([
              Buffer.from(original),
              Buffer.from([0x23, 0x20, 0xff, 0x0a]),
            ]),
          );
          const edited = await withHeadEdit(s, {}, "a byte that is not UTF-8");
          const merged = await land(edited, how);
          const m = await afterMerge(merged, { [BINDINGS]: original });
          const report = await checkLanded(m);
          expect(cond(report, 4)).toMatchObject({
            ok: false,
            code: "bindings-after-merge",
            message: `${NOT_REPLAY}: bindings.yaml at the head commit does not parse`,
          });
        },
      );

      it.each(shapes)("%s: a link at the propose commit", async (how) => {
        const s = await anchoredAtX(
          async () => ({
            atX: { [BINDINGS]: { linkTo: "testplan.yaml" } },
            back: { [BINDINGS]: BIND_BINDINGS },
          }),
          sha256Tag("x"),
        );
        const m = await land(s, how);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toMatchObject({
          ok: false,
          code: "bindings-after-merge",
          message: `${NOT_REPLAY}: bindings.yaml at the propose commit is missing or is not a regular file`,
        });
      });

      it.each(shapes)(
        "%s: a byte that is not UTF-8 at the propose commit, the entry records its hash",
        async (how) => {
          const s = await build({ propose: false });
          fs.writeFileSync(path.join(s.spec, "bindings.yaml"), NOT_UTF8);
          const x = await s.repo.commit({}, "x: a byte that is not UTF-8");
          await s.repo.commit({ [BINDINGS]: BIND_BINDINGS }, "y: back");
          await propose(s.repo);
          const head = await s.repo.commit(
            { [LOG]: `${serializeProposeEntry(x, sha256Tag(NOT_UTF8))}\n` },
            "name x",
          );
          const m = await land({ ...s, head }, how);
          const report = await checkLanded(m);
          expect(cond(report, 4)).toMatchObject({
            ok: false,
            code: "bindings-after-merge",
            message: `${NOT_REPLAY}: bindings.yaml at the propose commit does not parse`,
          });
        },
      );
    });
  },
);

describe("what cannot be read is not a pass", { timeout: 60_000 }, () => {
  it("the head commit is not in the repository: review-commit-unavailable, and condition 4 has no landing to measure from", async () => {
    const m = await land(await bound(), "squash");
    const clone = await cloneMain(m.repo);
    const report = await checkLanded({
      ...m,
      dir: clone,
      spec: path.join(clone, SPEC_REL),
    });
    expect(cond(report, 3).code).toBe("review-commit-unavailable");
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "head-unavailable",
    });
    expect(seam.runs).toEqual([]);
  });

  it("a git read at the head commit fails: git-failed", async () => {
    const m = await land(await bound(), "squash");
    seam.failAt = m.head;
    const report = await checkLanded(m);
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "git-failed",
      message:
        "the repository could not be read (git-failed); the condition is not verified",
    });
  });

  it("a git read at the first parent fails: git-failed", async () => {
    const m = await reproposed("squash");
    const parent = await m.repo.sh("rev-parse", `${m.merge}^`);
    seam.failAt = parent;
    const report = await checkLanded(m);
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "git-failed",
    });
  });
});

describe("the open mode is unchanged", { timeout: 60_000 }, () => {
  it("before the merge the rule is not run again: the lint measures from the measuring base", async () => {
    const s = await bound();
    const report = await check(s);
    expect(codes(report)).toEqual(ALL_OK);
    expect(seam.runs).toEqual([]);
  });
});

/** What the head of the pull request holds as its `bindings.log`. */
type HeadLog = "absent" | "empty" | "truncated";

/**
 * The spec is a draft on the default branch at `draft`; the head of the
 * pull request sets it to proposed by hand, with other bindings and the
 * log `headLog`. After the merge, as `how` says, a later commit of the
 * default branch writes a valid log whose propose entry names `draft` and
 * puts the bindings back to the ones at `draft`, with no bind entry. The
 * replay from that propose commit matches the tip.
 */
async function proposedByHand(
  how: MergeHow,
  headLog: HeadLog,
): Promise<Built & Landed> {
  const s = await build({ propose: false });
  await s.repo.checkout("main");
  await s.repo.sh("merge", "-q", "--ff-only", "pr");
  const draft = await s.repo.head();
  await s.repo.setRef(REMOTE_MAIN, draft);
  await s.repo.checkout("side", draft);
  const result = await proposeFromC1(s, draft);
  if (result.kind !== "written") {
    throw new Error(`the propose did not write: ${JSON.stringify(result)}`);
  }
  const log = fs.readFileSync(path.join(s.spec, "bindings.log"), "utf8");
  const proposed = fs.readFileSync(path.join(s.spec, "spec.md"), "utf8");
  await commitSpec(s.repo, "propose on a side branch");
  await s.repo.checkout("pr2", draft);
  const head = await s.repo.commit(
    {
      [`${SPEC_REL}/spec.md`]: proposed,
      [BINDINGS]: OTHER_BINDINGS,
      [LOG]:
        headLog === "absent"
          ? null
          : headLog === "empty"
            ? ""
            : log.slice(0, Math.floor(log.length / 2)),
    },
    "proposed by hand, other bindings",
  );
  // `land` merges the branch `pr`.
  await s.repo.sh("branch", "-f", "pr", head);
  const merged = await land({ ...s, head }, how);
  return afterMerge(merged, { [LOG]: log, [BINDINGS]: BIND_BINDINGS });
}

describe(
  "the head commit holds no bindings.log that parses",
  { timeout: 60_000 },
  () => {
    const cases = (["merge-commit", "squash", "rebase"] as const).flatMap(
      (how) =>
        (["absent", "empty", "truncated"] as const).map(
          (headLog) => [how, headLog] as const,
        ),
    );
    it.each(cases)(
      "%s, head log %s: a log written later on the default branch anchors nothing",
      async (how, headLog) => {
        const m = await proposedByHand(how, headLog);
        const report = await checkLanded(m);
        expect(cond(report, 4)).toEqual({
          condition: 4,
          name: "proposed-and-clean",
          ok: false,
          code: "bindings-after-merge",
          message:
            "the head commit of the pull request holds no bindings.log for this spec that parses; the bindings at the tip of the default branch have no approved log to be measured from",
        });
        // A proposed spec the head adds with no log beside it is also what
        // the repository check reports (`log-missing`); an empty or a cut
        // log is a regular file, which that check does not read.
        expect(failing(report)).toEqual(headLog === "absent" ? [4, 8] : [4]);
        if (headLog === "absent") {
          expect(cond(report, 8).message).toContain("log-missing");
        }
        expect(seam.runs).toEqual([]);
      },
    );
  },
);
