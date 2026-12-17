/**
 * The files the final lint judges the spec by must be the files at HEAD:
 * `propose` writes only when `spec.md`, `bindings.yaml` and `testplan.yaml`
 * (always) and `review/coldread.md`, `triage.json`, `questions.json`,
 * `source/meta.json` and `acks.yaml` (whenever the work tree or HEAD has
 * them) are, at their exact paths, byte for byte what HEAD holds, and
 * `evidence/` holds the same files with the same bytes as at HEAD. A file
 * HEAD holds and the work tree lacks is a refusal.
 * One test per row of that table; every refusal writes nothing and runs no
 * rule of the lint.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RULES, lintSpecDir, type RuleDef } from "../../src/lint/index.js";
import { proposeSpecDir } from "../../src/state/index.js";
import {
  COLDREAD_REL,
  REMOTE_MAIN,
  SPEC_REL,
  coldreadFor,
  plainHistory,
  specFiles,
} from "../lint/git-helpers.js";
import { runCli } from "../lint/helpers.js";
import {
  BIND_BINDINGS,
  BIND_PLAN,
  answerObj,
  commitSpec,
  draftRepo,
  gitOf,
  question,
  questionsFile,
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
      it("absent in the work tree and at HEAD, full profile: the lint decides (coldread-missing, exit 1, nothing written)", async () => {
        const { repo } = await draftRepo();
        await repo.commit({ [COLDREAD_REL]: null }, "no cold read");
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

      it("absent in the work tree while HEAD holds it: refused", async () => {
        const { repo } = await draftRepo();
        fs.rmSync(path.join(repo.dir, COLDREAD_REL));
        refused(
          repo,
          "review/coldread.md is committed at HEAD but not in the work tree",
        );
      });

      it("absent in the work tree and at HEAD, light profile: the lint decides and passes", async () => {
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

      it("absent from the work tree while HEAD holds one: refused", async () => {
        const { repo } = await draftRepo();
        fs.rmSync(path.join(repo.spec, "triage.json"));
        refused(
          repo,
          "triage.json is committed at HEAD but not in the work tree",
        );
      });

      it("absent in the work tree and at HEAD: the lint decides", async () => {
        const { repo } = await draftRepo();
        await repo.commit({ [TRIAGE_REL]: null }, "no triage");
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

    describe("the other files the lint reads from the work tree", () => {
      const DC =
        "## Decisions\n\n- DC-1: Old sessions end at once, not at expiry.\n  - question: QN-1\n  - provenance:\n    - channel: comment\n    - author: alice\n    - time: 2000-01-31T12:00:00Z\n\n";

      /** A draft whose HEAD holds a decision with an unanswered question. */
      async function unansweredRepo() {
        const { repo, c1 } = await plainHistory();
        const spec = specFiles({ base: c1, ref: c1, plan: BIND_PLAN });
        spec[`${SPEC_REL}/bindings.yaml`] = BIND_BINDINGS;
        spec[`${SPEC_REL}/spec.md`] = spec[`${SPEC_REL}/spec.md`]!.replace(
          "## Source ledger",
          `${DC}## Source ledger`,
        );
        spec[`${SPEC_REL}/questions.json`] = questionsFile(
          [question("QN-1")],
          [],
        );
        await repo.commit({ ...coldreadFor(repo, spec), ...spec }, "spec");
        return repo;
      }

      const EVIDENCE = (name: string) => `${SPEC_REL}/evidence/${name}`;

      describe("questions.json", () => {
        it("an answer that HEAD lacks is not enough: refused, although the lint of the work tree passes", async () => {
          const repo = await unansweredRepo();
          const atHead = lintSpecDir(repo.spec, {
            final: true,
            git: gitOf(repo),
          });
          expect(
            atHead.ok && atHead.report.errors.map((f) => f.rule),
          ).toContain("dc-unanswered");
          writeSpec(
            repo,
            "questions.json",
            questionsFile(
              [question("QN-1")],
              [
                answerObj("QN-1", {
                  comment_url: "https://example.invalid/c/1",
                }),
              ],
            ),
          );
          refused(repo, "questions.json in the work tree differs from HEAD");
        });

        it("present at HEAD, absent from the work tree: refused", async () => {
          const repo = await unansweredRepo();
          fs.rmSync(path.join(repo.spec, "questions.json"));
          refused(
            repo,
            "questions.json is committed at HEAD but not in the work tree",
          );
        });

        it("present in the work tree, not committed at HEAD: refused", async () => {
          const { repo } = await draftRepo();
          await repo.sh("rm", "-q", "--cached", `${SPEC_REL}/questions.json`);
          await repo.sh("commit", "-q", "-m", "untrack the questions");
          refused(repo, "questions.json is not committed at HEAD");
        });

        it("absent in both: the lint decides; equal to HEAD: propose writes", async () => {
          const { repo } = await draftRepo();
          expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
          const { repo: other } = await draftRepo();
          await other.commit(
            { [`${SPEC_REL}/questions.json`]: questionsFile([], []) },
            "empty questions",
          );
          expect(proposeSpecDir(other.spec, gitOf(other)).kind).toBe("written");
        });
      });

      describe("source/meta.json", () => {
        it("a corrected meta that HEAD lacks: refused, although the lint of the work tree passes", async () => {
          const { repo } = await draftRepo();
          const good = readSpec(repo, "source/meta.json");
          writeSpec(
            repo,
            "source/meta.json",
            good.replace(
              /"base_commit": "[0-9a-f]+"/,
              `"base_commit": "${"f".repeat(40)}"`,
            ),
          );
          await commitSpec(repo, "a wrong meta");
          writeSpec(repo, "source/meta.json", good);
          refused(repo, "source/meta.json in the work tree differs from HEAD");
        });

        it("present at HEAD, absent from the work tree: refused", async () => {
          const { repo } = await draftRepo();
          fs.rmSync(path.join(repo.spec, "source", "meta.json"));
          refused(
            repo,
            "source/meta.json is committed at HEAD but not in the work tree",
          );
        });

        it("present in the work tree, not committed at HEAD: refused", async () => {
          const { repo } = await draftRepo();
          await repo.sh("rm", "-q", "--cached", `${SPEC_REL}/source/meta.json`);
          await repo.sh("commit", "-q", "-m", "untrack the meta");
          refused(repo, "source/meta.json is not committed at HEAD");
        });
      });

      describe("acks.yaml", () => {
        const ACKS = "# acknowledgements\n";

        it("present in the work tree, not committed at HEAD: refused", async () => {
          const { repo } = await draftRepo();
          writeSpec(repo, "acks.yaml", ACKS);
          refused(repo, "acks.yaml is not committed at HEAD");
        });

        it("present at HEAD, absent from the work tree: refused", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [`${SPEC_REL}/acks.yaml`]: ACKS }, "acks");
          fs.rmSync(path.join(repo.spec, "acks.yaml"));
          refused(
            repo,
            "acks.yaml is committed at HEAD but not in the work tree",
          );
        });

        it("present, differs from HEAD: refused", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [`${SPEC_REL}/acks.yaml`]: ACKS }, "acks");
          writeSpec(repo, "acks.yaml", `${ACKS}# ${MARKER}\n`);
          refused(repo, "acks.yaml in the work tree differs from HEAD");
        });
      });

      describe("evidence/", () => {
        it("a committed broken file deleted from the work tree (the directory too): refused", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [EVIDENCE("TP-9.jsonl")]: "" }, "evidence");
          fs.rmSync(path.join(repo.spec, "evidence"), { recursive: true });
          refused(
            repo,
            "evidence is committed at HEAD but not in the work tree",
          );
        });

        it("one of two committed files deleted: refused naming it", async () => {
          const { repo } = await draftRepo();
          await repo.commit(
            { [EVIDENCE("TP-1.jsonl")]: "", [EVIDENCE("TP-9.jsonl")]: "" },
            "evidence",
          );
          fs.rmSync(path.join(repo.spec, "evidence", "TP-9.jsonl"));
          refused(
            repo,
            "evidence/TP-9.jsonl is committed at HEAD but not in the work tree",
          );
        });

        it("a file that HEAD lacks: refused naming it", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [EVIDENCE("TP-1.jsonl")]: "" }, "evidence");
          fs.writeFileSync(path.join(repo.spec, "evidence", "TP-3.jsonl"), "");
          refused(repo, "evidence/TP-3.jsonl is not committed at HEAD");
        });

        it("a file with another name than the layout allows is not echoed: refused", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [EVIDENCE("TP-1.jsonl")]: "" }, "evidence");
          fs.writeFileSync(
            path.join(repo.spec, "evidence", `${MARKER}.txt`),
            "",
          );
          refused(
            repo,
            "an entry of evidence/ with another name is not committed at HEAD",
          );
        });

        it("a file that differs from HEAD: refused", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [EVIDENCE("TP-1.jsonl")]: "" }, "evidence");
          fs.writeFileSync(
            path.join(repo.spec, "evidence", "TP-1.jsonl"),
            `${MARKER}\n`,
          );
          refused(
            repo,
            "evidence/TP-1.jsonl in the work tree differs from HEAD",
          );
        });

        it("an evidence directory (even an empty one) that HEAD lacks: refused", async () => {
          const { repo } = await draftRepo({}, { baseline: false });
          fs.mkdirSync(path.join(repo.spec, "evidence"));
          refused(repo, "evidence is not committed at HEAD");
        });

        it("evidence is a link: refused", async () => {
          const { repo } = await draftRepo({}, { baseline: false });
          const real = path.join(repo.dir, "real-evidence");
          fs.mkdirSync(real);
          fs.symlinkSync(real, path.join(repo.spec, "evidence"));
          refused(repo, "evidence must be a directory");
        });

        it("evidence is a file: refused", async () => {
          const { repo } = await draftRepo({}, { baseline: false });
          fs.writeFileSync(path.join(repo.spec, "evidence"), "not a directory");
          refused(repo, "evidence must be a directory");
        });

        it("a file of the work tree is a link: refused", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [EVIDENCE("TP-1.jsonl")]: "" }, "evidence");
          const real = path.join(repo.dir, "real-envelopes");
          fs.writeFileSync(real, "");
          fs.rmSync(path.join(repo.spec, "evidence", "TP-1.jsonl"));
          fs.symlinkSync(real, path.join(repo.spec, "evidence", "TP-1.jsonl"));
          refused(
            repo,
            "evidence/TP-1.jsonl must be a regular file, not a link",
          );
        });

        it("HEAD holds a link as an entry of evidence/: refused", async () => {
          const { repo } = await draftRepo();
          await repo.commit(
            { [EVIDENCE("TP-1.jsonl")]: { linkTo: "elsewhere" } },
            "a link",
          );
          refused(
            repo,
            "evidence/TP-1.jsonl is not a regular TP-<n>.jsonl file at HEAD",
          );
        });

        it("HEAD holds a file where the directory belongs: refused", async () => {
          const { repo } = await draftRepo({}, { baseline: false });
          await repo.commit({ [`${SPEC_REL}/evidence`]: "a file" }, "a file");
          fs.rmSync(path.join(repo.spec, "evidence"));
          fs.mkdirSync(path.join(repo.spec, "evidence"));
          refused(repo, "evidence at HEAD is not a directory");
        });

        it("equal to HEAD: not refused, the lint judges the evidence", async () => {
          const { repo } = await draftRepo();
          await repo.commit({ [EVIDENCE("TP-1.jsonl")]: "" }, "evidence");
          expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).not.toBe(
            "refused",
          );
        });
      });

      // Where a directory cannot be looked into, nothing is taken for absent.
      describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "an unreadable directory is a refusal (a mode a root user or Windows ignores)",
        () => {
          /** Proposes with `target` made unreadable and expects a refusal that wrote nothing. */
          function refusedUnreadable(repo: Repo, target: string, part: string) {
            const spec = fs.readFileSync(
              path.join(repo.spec, "spec.md"),
              "utf8",
            );
            fs.chmodSync(target, 0o000);
            let message: string;
            try {
              const result = proposeSpecDir(repo.spec, gitOf(repo));
              expect(result.kind).toBe("refused");
              message = result.kind === "refused" ? result.message : "";
            } finally {
              fs.chmodSync(target, 0o755);
            }
            expect(message).toContain(part);
            expect(specExists(repo, "bindings.log")).toBe(false);
            expect(readSpec(repo, "spec.md")).toBe(spec);
          }

          it("review without search permission: refused, not taken for a missing cold read", async () => {
            const { repo } = await draftRepo();
            refusedUnreadable(
              repo,
              path.join(repo.spec, "review"),
              "review/coldread.md cannot be read",
            );
          });

          it("evidence without read permission: refused, not taken for an empty one", async () => {
            const { repo } = await draftRepo();
            await repo.commit({ [EVIDENCE("TP-1.jsonl")]: "" }, "evidence");
            refusedUnreadable(
              repo,
              path.join(repo.spec, "evidence"),
              "evidence cannot be listed",
            );
          });
        },
      );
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
