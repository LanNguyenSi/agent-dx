/**
 * The bindings-log rule judges the kind of each bind entry by the
 * `testplan.yaml` the anchor holds in git (the propose commit, or the diff
 * base when a merged log is the anchor), never by the one in the work tree.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseBindingsLog,
  serializeNextBind,
  serializeProposeEntry,
  sha256Tag,
  type Binding,
} from "../../src/formats/index.js";
import { REMOTE_MAIN, squashMerge, type Repo } from "./git-helpers.js";
import {
  BIND_BINDINGS,
  BIND_PLAN,
  bindOk,
  codesOf,
  commitSpec,
  draftRepo,
  lintGit,
  ofLogRule,
  proposedRepo,
  readSpec,
  writeSpec,
} from "../state/helpers.js";

/** The plan with the rows of TP-1 and TP-2 replaced, as a later commit could leave it. */
function planWith(rows: { tp1?: string; tp2?: string }): string {
  const at = (id: string) => BIND_PLAN.indexOf(`- id: ${id}\n`);
  const tp1 = BIND_PLAN.slice(at("TP-1"), at("TP-2"));
  const tp2 = BIND_PLAN.slice(at("TP-2"), at("TP-3"));
  return BIND_PLAN.replace(tp1, rows.tp1 ?? tp1).replace(tp2, rows.tp2 ?? tp2);
}

/** TP-2 as a red-first row, a kind that takes status new. */
const TP2_RED_FIRST =
  '- id: TP-2\n  covers: [AC-1]\n  kind: red-first\n  claim: "login keeps working"\n  expected: "HTTP 200"\n  oracle: "AC-1"\n  red_reason: "the login handler is missing today"\n';
/** TP-1 as a manual row, a kind that takes no binding at all. */
const TP1_MANUAL =
  '- id: TP-1\n  covers: [AC-1]\n  kind: manual\n  claim: "an old token is rejected"\n  verifier: alice\n  evidence_location: "the pull request"\n';

const PLAN_TP2_RED_FIRST = planWith({ tp2: TP2_RED_FIRST });
const PLAN_TP1_MANUAL = planWith({ tp1: TP1_MANUAL });

/** A log of the propose entry and the given bind entries, chained correctly. */
function logOf(
  commit: string,
  bindingsHash: string,
  binds: [string, Binding][] = [],
): string {
  let text = `${serializeProposeEntry(commit, bindingsHash)}\n`;
  for (const [tp, binding] of binds) {
    const parsed = parseBindingsLog(text);
    if (!parsed.ok) throw new Error(parsed.problem.message);
    text += `${serializeNextBind(parsed.value, tp, binding)}\n`;
  }
  return text;
}

/** The current log of the spec directory with `binds` appended, chained correctly. */
function appended(repo: Repo, binds: [string, Binding][]): string {
  let text = readSpec(repo, "bindings.log");
  for (const [tp, binding] of binds) {
    const parsed = parseBindingsLog(text);
    if (!parsed.ok) throw new Error(parsed.problem.message);
    text += `${serializeNextBind(parsed.value, tp, binding)}\n`;
  }
  return text;
}

const TP2_NEW: Binding = {
  status: "new",
  selector: "login works",
  fixtures: [],
};

/** Writes a bind of TP-2 to status new, by hand: bind itself refuses it. */
function forgeTp2New(repo: Repo): void {
  writeSpec(repo, "bindings.log", appended(repo, [["TP-2", TP2_NEW]]));
  writeSpec(
    repo,
    "bindings.yaml",
    readSpec(repo, "bindings.yaml").replace(
      "TP-2:\n  status: existing",
      "TP-2:\n  status: new",
    ),
  );
}

describe(
  "bindings-log: the kinds are those at the propose commit",
  { timeout: 60_000 },
  () => {
    it("a head testplan that loosens a kind after propose does not hide a bind entry that breaks the kind at propose", async () => {
      const { repo } = await proposedRepo();
      forgeTp2New(repo);
      await commitSpec(repo, "forged kind change");
      // the control: the plan as it was at propose
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 2],
      ]);

      // the plan now relabels TP-2 as red-first, which takes status new
      expect(PLAN_TP2_RED_FIRST).not.toBe(BIND_PLAN);
      writeSpec(repo, "testplan.yaml", PLAN_TP2_RED_FIRST);
      await commitSpec(repo, "relabel TP-2 in the plan");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 2],
      ]);
    });

    it("a head testplan that tightens a kind after propose does not turn a legitimate bind entry into bind-kind", async () => {
      const { repo } = await proposedRepo();
      // red-first at propose: new stays new
      bindOk(repo, "TP-1", { status: "new", selector: "renamed" });
      await commitSpec(repo, "a bind of TP-1");
      expect(codesOf(lintGit(repo))).toEqual([]);

      // a manual row takes no binding: judged by it, the entry would break the kind
      expect(PLAN_TP1_MANUAL).not.toBe(BIND_PLAN);
      writeSpec(repo, "testplan.yaml", PLAN_TP1_MANUAL);
      await commitSpec(repo, "relabel TP-1 in the plan");
      expect(codesOf(lintGit(repo))).toEqual([]);
    });

    it("the kinds of the propose commit decide: a stays-green row refuses status new, a red-first row takes it", async () => {
      const { repo } = await proposedRepo();
      bindOk(repo, "TP-1", { status: "new", selector: "renamed" });
      forgeTp2New(repo);
      await commitSpec(repo, "one allowed, one refused");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 3],
      ]);
    });

    it("a testplan.yaml that is missing at the propose commit is propose-testplan-missing, at the propose entry", async () => {
      const { repo } = await draftRepo();
      fs.rmSync(path.join(repo.spec, "testplan.yaml"));
      const anchor = await commitSpec(repo, "a draft without a plan");
      writeSpec(repo, "testplan.yaml", BIND_PLAN);
      writeSpec(
        repo,
        "spec.md",
        readSpec(repo, "spec.md").replace("status: draft", "status: proposed"),
      );
      writeSpec(repo, "bindings.log", logOf(anchor, sha256Tag(BIND_BINDINGS)));
      await commitSpec(repo, "proposed on a draft without a plan");
      const found = ofLogRule(lintGit(repo));
      expect(found.map((f) => [f.code, f.line])).toEqual([
        ["propose-testplan-missing", 1],
      ]);
    });

    it("a testplan.yaml that does not parse at the propose commit is propose-testplan-invalid", async () => {
      const { repo } = await draftRepo();
      writeSpec(repo, "testplan.yaml", "not: a list\n");
      const anchor = await commitSpec(repo, "a draft with a broken plan");
      writeSpec(repo, "testplan.yaml", BIND_PLAN);
      writeSpec(
        repo,
        "spec.md",
        readSpec(repo, "spec.md").replace("status: draft", "status: proposed"),
      );
      writeSpec(repo, "bindings.log", logOf(anchor, sha256Tag(BIND_BINDINGS)));
      await commitSpec(repo, "proposed on a broken plan");
      const found = ofLogRule(lintGit(repo));
      expect(found.map((f) => [f.code, f.line])).toEqual([
        ["propose-testplan-invalid", 1],
      ]);
    });
  },
);

describe(
  "bindings-log: after a squash merge the kinds are those at the diff base",
  { timeout: 60_000 },
  () => {
    /** A spec bound once on `pr`, squash-merged, with a branch `later` checked out from the merge. */
    async function squashedThenLater(): Promise<Repo> {
      const { repo } = await proposedRepo();
      bindOk(repo, "TP-1", { status: "existing", selector: "second name" });
      await commitSpec(repo, "a bind");
      expect(lintGit(repo).errors).toEqual([]);
      const merged = await squashMerge(repo, "pr");
      await repo.checkout("later", merged);
      return repo;
    }

    it("a head testplan that loosens a kind does not hide a bind entry that breaks the kind at the diff base", async () => {
      const repo = await squashedThenLater();
      forgeTp2New(repo);
      await commitSpec(repo, "forged kind change");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 3],
      ]);
      writeSpec(repo, "testplan.yaml", PLAN_TP2_RED_FIRST);
      await commitSpec(repo, "relabel TP-2 in the plan");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 3],
      ]);
    });

    it("a head testplan that tightens a kind does not turn a legitimate bind entry into bind-kind", async () => {
      const repo = await squashedThenLater();
      // TP-1 is red-first at the diff base: existing stays existing
      bindOk(repo, "TP-1", { status: "existing", selector: "third name" });
      await commitSpec(repo, "a later bind");
      expect(codesOf(lintGit(repo))).toEqual([]);
      // a manual row takes no binding: judged by it, the entry would break the kind
      writeSpec(repo, "testplan.yaml", PLAN_TP1_MANUAL);
      await commitSpec(repo, "relabel TP-1 in the plan");
      expect(codesOf(lintGit(repo))).toEqual([]);
    });

    it("a testplan.yaml that is missing at the diff base is anchor-testplan-missing", async () => {
      const repo = await squashedThenLater();
      fs.rmSync(path.join(repo.spec, "testplan.yaml"));
      const base = await commitSpec(repo, "the merged state loses its plan");
      await repo.setRef(REMOTE_MAIN, base);
      writeSpec(repo, "testplan.yaml", BIND_PLAN);
      bindOk(repo, "TP-1", { status: "existing", selector: "third name" });
      await commitSpec(repo, "a later bind");
      const found = ofLogRule(lintGit(repo));
      expect(found.map((f) => [f.code, f.line])).toEqual([
        ["anchor-testplan-missing", undefined],
      ]);
    });

    it("a testplan.yaml that does not parse at the diff base is anchor-testplan-invalid", async () => {
      const repo = await squashedThenLater();
      writeSpec(repo, "testplan.yaml", "not: a list\n");
      const base = await commitSpec(repo, "the merged state breaks its plan");
      await repo.setRef(REMOTE_MAIN, base);
      writeSpec(repo, "testplan.yaml", BIND_PLAN);
      bindOk(repo, "TP-1", { status: "existing", selector: "third name" });
      await commitSpec(repo, "a later bind");
      const found = ofLogRule(lintGit(repo));
      expect(found.map((f) => [f.code, f.line])).toEqual([
        ["anchor-testplan-invalid", undefined],
      ]);
    });
  },
);
