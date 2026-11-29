/**
 * The files the final lint judges the spec by must be the files at HEAD:
 * `propose` writes only when `spec.md`, `bindings.yaml` and `testplan.yaml`
 * (always) and `review/coldread.md` and `triage.json` (whenever the work
 * tree has them) are, at their exact paths, byte for byte what HEAD holds.
 * One test per row of that table; every refusal writes nothing and runs no
 * rule of the lint.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RULES, type RuleDef } from "../../src/lint/index.js";
import { proposeSpecDir } from "../../src/state/index.js";
import { COLDREAD_REL, REMOTE_MAIN, SPEC_REL } from "../lint/git-helpers.js";
import { runCli } from "../lint/helpers.js";
import {
  commitSpec,
  draftRepo,
  gitOf,
  readSpec,
  specExists,
  writeSpec,
} from "./helpers.js";

const TESTPLAN_REL = `${SPEC_REL}/testplan.yaml`;
const TRIAGE_REL = `${SPEC_REL}/triage.json`;

/** A marker that must never appear in a message: file content is not echoed. */
const MARKER = "marker-that-a-message-must-not-echo";

/** Every file of the spec directory, to prove that a refusal wrote nothing. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (sub: string) => {
    for (const entry of fs.readdirSync(path.join(dir, sub), {
      withFileTypes: true,
    })) {
      const rel = sub === "" ? entry.name : `${sub}/${entry.name}`;
      if (entry.isSymbolicLink())
        out[rel] = `link:${fs.readlinkSync(path.join(dir, rel))}`;
      else if (entry.isDirectory()) walk(rel);
      else out[rel] = fs.readFileSync(path.join(dir, rel), "utf8");
    }
  };
  walk("");
  return out;
}

/** A triage that derives the light profile (a trivial change); no stored class. */
function lightTriage(): string {
  const field = (value: string) => ({ value, evidence: "a note" });
  return JSON.stringify({
    single_goal: field("yes"),
    code_related: field("yes"),
    core_is_decision: field("no"),
    scope_within_request: field("yes"),
    multiple_repos: field("no"),
    trivial: field("yes"),
    blocking_unknowns: [],
  });
}

/** A rule that records that the lint ran at all. */
function spy(): { rule: RuleDef; calls: () => number } {
  let calls = 0;
  const rule: RuleDef = {
    id: "lint-spy",
    level: "warning",
    profiles: ["light", "full"],
    gated: false,
    ackable: true,
    summary: "records a run",
    needs: [],
    check: () => {
      calls += 1;
      return [];
    },
  };
  return { rule, calls: () => calls };
}

/** Whether the scratch volume treats names that differ in case as one file. */
function volumeFoldsCase(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-fold-"));
  try {
    fs.writeFileSync(path.join(dir, "a"), "x");
    return fs.existsSync(path.join(dir, "A"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

type Repo = Awaited<ReturnType<typeof draftRepo>>["repo"];

/** Proposes and expects a refusal naming `part` that wrote nothing and ran no rule. */
function refused(repo: Repo, part: string | RegExp): string {
  const before = snapshot(repo.spec);
  const probe = spy();
  const result = proposeSpecDir(repo.spec, gitOf(repo), [...RULES, probe.rule]);
  expect(result.kind).toBe("refused");
  const message = result.kind === "refused" ? result.message : "";
  if (typeof part === "string") expect(message).toContain(part);
  else expect(message).toMatch(part);
  expect(message).not.toContain(MARKER);
  expect(probe.calls()).toBe(0);
  expect(snapshot(repo.spec)).toEqual(before);
  expect(specExists(repo, "bindings.log")).toBe(false);
  return message;
}

describe(
  "propose compares every judged file with HEAD",
  { timeout: 60_000 },
  () => {
    describe("testplan.yaml", () => {
      it("absent from the work tree: refused", async () => {
        const { repo } = await draftRepo();
        fs.rmSync(path.join(repo.spec, "testplan.yaml"));
        refused(repo, "testplan.yaml does not exist");
      });

      it("not a regular file (a link): refused", async () => {
        const { repo } = await draftRepo();
        const target = path.join(repo.dir, "real-plan");
        fs.writeFileSync(target, readSpec(repo, "testplan.yaml"));
        fs.rmSync(path.join(repo.spec, "testplan.yaml"));
        fs.symlinkSync(target, path.join(repo.spec, "testplan.yaml"));
        refused(repo, "testplan.yaml must be a regular file");
      });

      it("a directory where the file belongs: refused", async () => {
        const { repo } = await draftRepo();
        fs.rmSync(path.join(repo.spec, "testplan.yaml"));
        fs.mkdirSync(path.join(repo.spec, "testplan.yaml"));
        refused(repo, "testplan.yaml must be a regular file");
      });

      it("present, not committed at HEAD: refused", async () => {
        const { repo } = await draftRepo();
        await repo.sh("rm", "-q", "--cached", TESTPLAN_REL);
        await repo.sh("commit", "-q", "-m", "untrack the test plan");
        refused(repo, "testplan.yaml is not committed at HEAD");
      });

      it("present, differs from HEAD: refused, and the content is not echoed", async () => {
        const { repo } = await draftRepo();
        writeSpec(
          repo,
          "testplan.yaml",
          `${readSpec(repo, "testplan.yaml")}# ${MARKER}\n`,
        );
        refused(repo, "testplan.yaml in the work tree differs from HEAD");
      });

      it("present, but HEAD holds a link there: refused with the git code", async () => {
        const { repo } = await draftRepo();
        const text = readSpec(repo, "testplan.yaml");
        await repo.commit(
          { [TESTPLAN_REL]: { linkTo: "elsewhere" } },
          "a link",
        );
        fs.rmSync(path.join(repo.spec, "testplan.yaml"), { force: true });
        writeSpec(repo, "testplan.yaml", text);
        refused(
          repo,
          "testplan.yaml at HEAD could not be read (path-not-regular)",
        );
      });
    });

    describe("review/coldread.md", () => {
      it("absent, full profile: the lint decides (coldread-missing, exit 1, nothing written)", async () => {
        const { repo } = await draftRepo();
        fs.rmSync(path.join(repo.dir, COLDREAD_REL));
        const before = snapshot(repo.spec);
        const result = proposeSpecDir(repo.spec, gitOf(repo));
        expect(result.kind).toBe("findings");
        if (result.kind === "findings") {
          expect(result.report.errors.map((f) => f.code)).toEqual([
            "coldread-missing",
          ]);
        }
        expect(snapshot(repo.spec)).toEqual(before);
      });

      it("absent, light profile: the lint decides and passes", async () => {
        const { repo } = await draftRepo();
        const head = await repo.commit(
          { [COLDREAD_REL]: null, [TRIAGE_REL]: lightTriage() },
          "a light spec has no cold read",
        );
        const result = proposeSpecDir(repo.spec, gitOf(repo));
        expect(result).toMatchObject({ kind: "written", commit: head });
        expect(specExists(repo, "bindings.log")).toBe(true);
      });

      it("review is a link: refused", async () => {
        const { repo } = await draftRepo();
        const real = path.join(repo.dir, "real-review");
        fs.renameSync(path.join(repo.spec, "review"), real);
        fs.symlinkSync(real, path.join(repo.spec, "review"));
        refused(repo, "review must be a directory");
      });

      it("review is a file: refused", async () => {
        const { repo } = await draftRepo();
        fs.rmSync(path.join(repo.spec, "review"), { recursive: true });
        fs.writeFileSync(path.join(repo.spec, "review"), "not a directory");
        refused(repo, "review must be a directory");
      });

      it("the file is a link: refused", async () => {
        const { repo } = await draftRepo();
        const real = path.join(repo.dir, "real-coldread");
        fs.writeFileSync(
          real,
          fs.readFileSync(path.join(repo.dir, COLDREAD_REL)),
        );
        fs.rmSync(path.join(repo.dir, COLDREAD_REL));
        fs.symlinkSync(real, path.join(repo.dir, COLDREAD_REL));
        refused(repo, "review/coldread.md must be a regular file");
      });

      it("present, not committed at HEAD: refused", async () => {
        const { repo } = await draftRepo();
        await repo.sh("rm", "-q", "--cached", COLDREAD_REL);
        await repo.sh("commit", "-q", "-m", "untrack the cold read");
        refused(repo, "review/coldread.md is not committed at HEAD");
      });

      it("present, differs from HEAD: refused", async () => {
        const { repo } = await draftRepo();
        const file = path.join(repo.dir, COLDREAD_REL);
        fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}\n${MARKER}\n`);
        refused(repo, "review/coldread.md in the work tree differs from HEAD");
      });

      it("HEAD holds the file under another case, the work tree the exact name: refused", async () => {
        const { repo } = await draftRepo();
        const bytes = fs.readFileSync(
          path.join(repo.dir, COLDREAD_REL),
          "utf8",
        );
        await repo.sh("rm", "-q", "--cached", COLDREAD_REL);
        await repo.commitRaw(
          { [`${SPEC_REL}/review/COLDREAD.md`]: bytes },
          "the cold read in capitals",
        );
        refused(repo, "review/coldread.md is not committed at HEAD");
      });

      it.skipIf(!volumeFoldsCase())(
        "HEAD holds only review/COLDREAD.md and the folding work tree finds it under the lower-case name: refused",
        async () => {
          const { repo } = await draftRepo();
          const bytes = fs.readFileSync(
            path.join(repo.dir, COLDREAD_REL),
            "utf8",
          );
          await repo.sh("rm", "-q", "--cached", COLDREAD_REL);
          await repo.commitRaw(
            { [`${SPEC_REL}/review/COLDREAD.md`]: bytes },
            "the cold read in capitals",
          );
          fs.rmSync(path.join(repo.dir, COLDREAD_REL));
          fs.writeFileSync(
            path.join(repo.spec, "review", "COLDREAD.md"),
            bytes,
          );
          // The lint reads review/coldread.md through the file system and finds
          // the capitals; propose looks the exact path up at HEAD and does not.
          expect(fs.existsSync(path.join(repo.dir, COLDREAD_REL))).toBe(true);
          refused(repo, "review/coldread.md is not committed at HEAD");
        },
      );
    });

    describe("triage.json", () => {
      it("present, not committed at HEAD: refused", async () => {
        const { repo } = await draftRepo();
        await repo.sh("rm", "-q", "--cached", TRIAGE_REL);
        await repo.sh("commit", "-q", "-m", "untrack the triage");
        refused(repo, "triage.json is not committed at HEAD");
      });

      it("an edit that switches the profile to light: refused (a cold read cannot be skipped)", async () => {
        const { repo } = await draftRepo();
        await repo.commit({ [COLDREAD_REL]: null }, "no cold read");
        writeSpec(repo, "triage.json", lightTriage());
        refused(repo, "triage.json in the work tree differs from HEAD");
      });

      it("absent from the work tree while HEAD holds one: the lint decides", async () => {
        const { repo } = await draftRepo();
        fs.rmSync(path.join(repo.spec, "triage.json"));
        const result = proposeSpecDir(repo.spec, gitOf(repo));
        // A final lint does not pass without triage-stale, which needs the file.
        expect(result.kind).toBe("findings");
        if (result.kind === "findings") {
          expect(result.report.errors.map((f) => [f.rule, f.id])).toEqual([
            ["rule-skipped", "triage-stale"],
          ]);
        }
        expect(specExists(repo, "bindings.log")).toBe(false);
      });

      it("not a regular file: refused", async () => {
        const { repo } = await draftRepo();
        const real = path.join(repo.dir, "real-triage");
        fs.writeFileSync(real, readSpec(repo, "triage.json"));
        fs.rmSync(path.join(repo.spec, "triage.json"));
        fs.symlinkSync(real, path.join(repo.spec, "triage.json"));
        refused(repo, "triage.json must be a regular file");
      });
    });

    it("everything equal to HEAD: the lint decides as before and propose writes", async () => {
      const { repo, draft } = await draftRepo();
      expect(proposeSpecDir(repo.spec, gitOf(repo))).toEqual({
        kind: "written",
        spec: "tiny-valid",
        commit: draft,
      });
    });

    it("an untracked file next to the judged ones does not matter", async () => {
      const { repo } = await draftRepo();
      writeSpec(repo, "notes.txt", "scratch\n");
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
    });

    it("the check follows HEAD: an edited cold read is refused until it is committed", async () => {
      const { repo } = await draftRepo();
      const file = path.join(repo.dir, COLDREAD_REL);
      fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}\nmore\n`);
      refused(repo, "review/coldread.md in the work tree differs from HEAD");
      await commitSpec(repo, "commit the edited cold read");
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
    });

    it("the CLI: a refusal is exit 2, one line on stderr naming the file, nothing on stdout", async () => {
      const { repo } = await draftRepo();
      writeSpec(
        repo,
        "testplan.yaml",
        `${readSpec(repo, "testplan.yaml")}# ${MARKER}\n`,
      );
      const run = await runCli([
        "propose",
        repo.spec,
        "--repo",
        repo.dir,
        "--default-ref",
        REMOTE_MAIN,
      ]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toMatch(
        /^spec-gate: propose: testplan\.yaml in the work tree differs from HEAD/,
      );
      expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
      expect(run.stderr).not.toContain(MARKER);
    });
  },
);
