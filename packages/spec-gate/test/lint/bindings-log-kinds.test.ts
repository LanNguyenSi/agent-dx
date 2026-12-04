/**
 * The bindings-log rule judges the kind of each bind entry at the anchor AND
 * at the head: by the `testplan.yaml` the anchor holds in git (the propose
 * commit, or the diff base when a merged log is the anchor) and by the one at
 * the head. An entry is allowed only if both kinds allow it, so neither the
 * anchor the author names nor a later change of the plan decides alone.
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

/** TP-2 as a measurement row, a kind that takes either status. */
const TP2_MEASUREMENT =
  '- id: TP-2\n  covers: [AC-1]\n  kind: measurement\n  claim: "login answers within the stated budget"\n  baseline: 100\n  threshold: 250\n  runs: 20\n';

const PLAN_TP2_RED_FIRST = planWith({ tp2: TP2_RED_FIRST });
const PLAN_TP2_MEASUREMENT = planWith({ tp2: TP2_MEASUREMENT });
/** The plan without the row of TP-2. */
const PLAN_NO_TP2 = BIND_PLAN.slice(
  0,
  BIND_PLAN.indexOf("- id: TP-2\n"),
).concat(BIND_PLAN.slice(BIND_PLAN.indexOf("- id: TP-3\n")));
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
  "bindings-log: the kinds are those at the propose commit and at the head",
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

    it("a head testplan that tightens a kind after propose turns the entry into bind-kind: both kinds must allow it", async () => {
      const { repo } = await proposedRepo();
      // red-first at propose: new stays new
      bindOk(repo, "TP-1", { status: "new", selector: "renamed" });
      await commitSpec(repo, "a bind of TP-1");
      expect(codesOf(lintGit(repo))).toEqual([]);

      // a manual row takes no binding: the entry breaks the kind at the head
      expect(PLAN_TP1_MANUAL).not.toBe(BIND_PLAN);
      writeSpec(repo, "testplan.yaml", PLAN_TP1_MANUAL);
      await commitSpec(repo, "relabel TP-1 in the plan");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 2],
      ]);
    });

    it("a head testplan that loosens a kind to one that takes status new still gives bind-kind: the kind at the anchor refuses it", async () => {
      const { repo } = await proposedRepo();
      forgeTp2New(repo);
      writeSpec(repo, "testplan.yaml", PLAN_TP2_MEASUREMENT);
      await commitSpec(repo, "loosen TP-2 to a measurement");
      // the control: the head's own kind allows the entry, the anchor's does not
      expect(PLAN_TP2_MEASUREMENT).not.toBe(BIND_PLAN);
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 2],
      ]);
    });

    it("a propose entry that names an earlier draft with a looser kind does not hide the strict kind at the head", async () => {
      const { repo } = await draftRepo();
      // an earlier draft whose plan gives TP-2 a kind that takes status new
      writeSpec(repo, "testplan.yaml", PLAN_TP2_MEASUREMENT);
      const loose = await commitSpec(repo, "an earlier draft, TP-2 loose");
      writeSpec(repo, "testplan.yaml", BIND_PLAN);
      writeSpec(
        repo,
        "spec.md",
        readSpec(repo, "spec.md").replace("status: draft", "status: proposed"),
      );
      writeSpec(repo, "bindings.log", logOf(loose, sha256Tag(BIND_BINDINGS)));
      await commitSpec(repo, "proposed, the log names the earlier draft");
      expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);

      forgeTp2New(repo);
      await commitSpec(repo, "bind TP-2 to new, relying on the earlier plan");
      const final = lintGit(repo, { final: true });
      expect(ofLogRule(final).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 2],
      ]);
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 2],
      ]);
    });

    it("a TP ID the head plan does not have is judged by the plan at the propose commit", async () => {
      const { repo } = await proposedRepo();
      forgeTp2New(repo);
      writeSpec(repo, "testplan.yaml", PLAN_NO_TP2);
      await commitSpec(repo, "drop the row of TP-2 from the plan");
      expect(PLAN_NO_TP2).not.toContain("TP-2");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 2],
      ]);
    });

    it("a TP ID the head plan does not have gives no bind-kind when the plan at the propose commit allows the entry", async () => {
      const { repo } = await proposedRepo();
      bindOk(repo, "TP-2", { status: "existing", selector: "renamed login" });
      writeSpec(repo, "testplan.yaml", PLAN_NO_TP2);
      await commitSpec(repo, "bind TP-2, then drop its row from the plan");
      expect(PLAN_NO_TP2).not.toContain("TP-2");
      expect(ofLogRule(lintGit(repo))).toEqual([]);
    });

    it("a TP ID the plan at the propose commit does not have gives no bind-kind when the head plan allows the entry", async () => {
      const { repo } = await draftRepo();
      // an earlier draft whose plan has no row for TP-2
      writeSpec(repo, "testplan.yaml", PLAN_NO_TP2);
      const earlier = await commitSpec(repo, "an earlier draft, no TP-2 row");
      writeSpec(repo, "testplan.yaml", BIND_PLAN);
      writeSpec(
        repo,
        "spec.md",
        readSpec(repo, "spec.md").replace("status: draft", "status: proposed"),
      );
      writeSpec(repo, "bindings.log", logOf(earlier, sha256Tag(BIND_BINDINGS)));
      await commitSpec(repo, "proposed, the log names the earlier draft");
      bindOk(repo, "TP-2", { status: "existing", selector: "renamed login" });
      await commitSpec(repo, "bind TP-2");
      expect(ofLogRule(lintGit(repo))).toEqual([]);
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
  "bindings-log: after a squash merge the kinds are those at the diff base and at the head",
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

    it("a head testplan that tightens a kind turns the entry into bind-kind: both kinds must allow it", async () => {
      const repo = await squashedThenLater();
      // TP-1 is red-first at the diff base: existing stays existing
      bindOk(repo, "TP-1", { status: "existing", selector: "third name" });
      await commitSpec(repo, "a later bind");
      expect(codesOf(lintGit(repo))).toEqual([]);
      // a manual row takes no binding: the entry breaks the kind at the head
      writeSpec(repo, "testplan.yaml", PLAN_TP1_MANUAL);
      await commitSpec(repo, "relabel TP-1 in the plan");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 3],
      ]);
    });

    it("a head testplan that loosens a kind to one that takes status new still gives bind-kind: the kind at the diff base refuses it", async () => {
      const repo = await squashedThenLater();
      forgeTp2New(repo);
      writeSpec(repo, "testplan.yaml", PLAN_TP2_MEASUREMENT);
      await commitSpec(repo, "loosen TP-2 to a measurement");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 3],
      ]);
    });

    it("a diff base with a looser kind does not hide the strict kind at the head", async () => {
      const repo = await squashedThenLater();
      writeSpec(repo, "testplan.yaml", PLAN_TP2_MEASUREMENT);
      const base = await commitSpec(repo, "the merged state, TP-2 loose");
      await repo.setRef(REMOTE_MAIN, base);
      writeSpec(repo, "testplan.yaml", BIND_PLAN);
      forgeTp2New(repo);
      await commitSpec(repo, "bind TP-2 to new, strict plan at the head");
      expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
        ["bind-kind", 3],
      ]);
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

    describe("recovery from a kind tightened after propose, before the merge", () => {
      /** The log text without its last `n` entries. */
      const withoutLast = (repo: Repo, n: number): string =>
        `${readSpec(repo, "bindings.log").trimEnd().split("\n").slice(0, -n).join("\n")}\n`;

      it("removing the entry and restoring bindings.yaml to match leaves the rule clean", async () => {
        const { repo } = await proposedRepo();
        bindOk(repo, "TP-1", { status: "new", selector: "renamed" });
        await commitSpec(repo, "a bind of TP-1");
        writeSpec(repo, "testplan.yaml", PLAN_TP1_MANUAL);
        await commitSpec(repo, "relabel TP-1 in the plan");
        expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
          ["bind-kind", 2],
        ]);

        writeSpec(repo, "bindings.log", withoutLast(repo, 1));
        writeSpec(repo, "bindings.yaml", BIND_BINDINGS);
        await commitSpec(repo, "drop the bind entry");
        expect(codesOf(lintGit(repo))).toEqual([]);
        expect(codesOf(lintGit(repo, { final: true }))).toEqual([]);
      });

      it("the entry alone cannot be dropped when a later entry follows it: the sequence breaks (log-seq), so the later entries go too", async () => {
        const { repo } = await proposedRepo();
        bindOk(repo, "TP-1", { status: "new", selector: "renamed" });
        bindOk(repo, "TP-2", { status: "existing", selector: "login works" });
        await commitSpec(repo, "two binds");
        writeSpec(repo, "testplan.yaml", PLAN_TP1_MANUAL);
        await commitSpec(repo, "relabel TP-1 in the plan");
        expect(ofLogRule(lintGit(repo)).map((f) => [f.code, f.line])).toEqual([
          ["bind-kind", 2],
        ]);

        // only the tightened entry removed, the entry after it kept
        const lines = readSpec(repo, "bindings.log").trimEnd().split("\n");
        writeSpec(
          repo,
          "bindings.log",
          `${[lines[0]!, lines[2]!].join("\n")}\n`,
        );
        writeSpec(repo, "bindings.yaml", BIND_BINDINGS);
        await commitSpec(repo, "drop only the tightened entry");
        expect(codesOf(lintGit(repo))).toEqual(["log-seq"]);

        // the entry and every later one removed
        writeSpec(repo, "bindings.log", `${lines[0]!}\n`);
        await commitSpec(repo, "drop the entry and the ones after it");
        expect(codesOf(lintGit(repo))).toEqual([]);
      });
    });
  },
);
