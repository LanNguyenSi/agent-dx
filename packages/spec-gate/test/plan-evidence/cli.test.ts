/**
 * `spec-gate plan-evidence` through the built CLI. A new file because the
 * verb is new; the repository scenario is the one of the closure suites.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GATE_VERSION } from "../gate-version.js";
import {
  BINDINGS,
  COMMANDS,
  PLAN,
  UNIT_DIGEST,
  TYPECHECK_DIGEST,
  closureIn,
  scenario,
  type Scenario,
} from "../closure/helpers.js";
import { REMOTE_MAIN, SPEC_REL, lintIn, ofRule } from "../lint/git-helpers.js";
import { runCli } from "../lint/helpers.js";
import { expectedCommandsDigest } from "../../src/formats/index.js";

interface Plan {
  format: string;
  spec: string;
  phase: string;
  base_commit: string;
  commands_ref: string;
  discovery_argv: string[] | null;
  rows: {
    id: string;
    kind: string;
    command: string;
    argv: string[];
    selector: string | null;
    commands_digest: string;
    evidence_file: string;
  }[];
  blocked: { id: string; reason: string }[];
  gate_version: string;
}

function planArgs(s: Scenario, phase: string, extra: string[] = []): string[] {
  return [
    "plan-evidence",
    s.repo.spec,
    "--phase",
    phase,
    "--repo",
    s.repo.dir,
    "--default-ref",
    REMOTE_MAIN,
    ...extra,
  ];
}

async function plan(s: Scenario, phase: string) {
  const run = await runCli(planArgs(s, phase));
  return {
    run,
    plan: run.stdout === "" ? undefined : (JSON.parse(run.stdout) as Plan),
  };
}

const UNIT_ARGV = ["npx", "vitest", "run", "-t", "{selector}"];

describe("spec-gate plan-evidence", { timeout: 120_000 }, () => {
  it("phase baseline plans the stays-green rows, in the documented field order, and writes nothing", async () => {
    const s = await scenario();
    const before = await s.repo.sh("status", "--porcelain", "--ignored");
    const { run, plan: p } = await plan(s, "baseline");
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout.endsWith("\n")).toBe(true);
    expect(Object.keys(p!)).toEqual([
      "format",
      "spec",
      "phase",
      "base_commit",
      "commands_ref",
      "discovery_argv",
      "rows",
      "blocked",
      "gate_version",
    ]);
    expect(p).toMatchObject({
      format: "spec-gate-evidence-plan/1",
      phase: "baseline",
      base_commit: s.c1,
      commands_ref: s.c1,
      discovery_argv: ["npx", "vitest", "list"],
      blocked: [],
      gate_version: GATE_VERSION,
    });
    expect(p!.rows).toEqual([
      {
        id: "TP-2",
        kind: "stays-green",
        command: "unit",
        argv: UNIT_ARGV,
        selector: "login works",
        commands_digest: UNIT_DIGEST,
        evidence_file: "evidence/TP-2.jsonl",
      },
    ]);
    expect(Object.keys(p!.rows[0]!)).toEqual([
      "id",
      "kind",
      "command",
      "argv",
      "selector",
      "commands_digest",
      "evidence_file",
    ]);
    expect(await s.repo.sh("status", "--porcelain", "--ignored")).toBe(before);
    expect(fs.existsSync(path.join(s.repo.spec, "evidence"))).toBe(false);
  });

  it("phase closure plans the kinds closure judges from envelopes and leaves the others out", async () => {
    const s = await scenario();
    const { run, plan: p } = await plan(s, "closure");
    expect(run.code, run.stderr).toBe(0);
    expect(p!.rows.map((r) => [r.id, r.kind, r.command, r.selector])).toEqual([
      ["TP-1", "red-first", "unit", "token rejected"],
      ["TP-2", "stays-green", "unit", "login works"],
      ["TP-3", "static", "typecheck", null],
    ]);
    expect(p!.rows[2]).toMatchObject({
      argv: ["npm", "run", "typecheck"],
      commands_digest: TYPECHECK_DIGEST,
      evidence_file: "evidence/TP-3.jsonl",
    });
  });

  it("plans a null selector and no block for a static row whose binding carries a selector, and closure counts the envelope of that plan", async () => {
    // A static row has no selector: the plan's `null` is the one
    // expectedSelector that lint's stale-evidence
    // (test/lint/git-rules.test.ts) and closure (test/closure/kinds.test.ts)
    // judge the same row by.
    const s = await scenario({
      bindings: `${BINDINGS}TP-3:\n  status: existing\n  selector: the type check\n`,
    });
    const { run, plan: p } = await plan(s, "closure");
    expect(run.code, run.stderr).toBe(0);
    expect(p!.blocked).toEqual([]);
    expect(p!.rows.map((r) => [r.id, r.kind, r.command, r.selector])).toEqual([
      ["TP-1", "red-first", "unit", "token rejected"],
      ["TP-2", "stays-green", "unit", "login works"],
      ["TP-3", "static", "typecheck", null],
    ]);
    const tp3 = p!.rows[2]!;
    expect(tp3).toMatchObject({
      argv: ["npm", "run", "typecheck"],
      commands_digest: TYPECHECK_DIGEST,
      evidence_file: "evidence/TP-3.jsonl",
    });

    fs.mkdirSync(path.join(s.repo.spec, "evidence"), { recursive: true });
    fs.writeFileSync(
      path.join(s.repo.spec, tp3.evidence_file),
      `${JSON.stringify({
        schema_version: 1,
        phase: "closure",
        producer: "local",
        time: "2026-01-01T00:00:00.000Z",
        commit: s.spec,
        dirty: false,
        commands_digest: tp3.commands_digest,
        selector: tp3.selector,
        command: tp3.argv,
        exit: 0,
        result: "pass",
      })}\n`,
    );
    const result = await closureIn(s);
    if (!result.ok) throw new Error(`refused: ${result.code}`);
    const judged = result.report.rows.find((r) => r.id === "TP-3")!;
    expect([judged.state, judged.counted, judged.ignored]).toEqual([
      "proven",
      1,
      [],
    ]);
  });

  it("plans a draft spec from the work tree: spec files need no trusted ref", async () => {
    const s = await scenario({ status: "draft" });
    const { run, plan: p } = await plan(s, "closure");
    expect(run.code, run.stderr).toBe(0);
    expect(p!.rows).toHaveLength(3);
  });

  it("an envelope made from the plan is neither digest-mismatch nor selector-mismatch in lint and closure", async () => {
    const s = await scenario();
    const wrote = async (phase: "baseline" | "closure", commit: string) => {
      const { plan: p } = await plan(s, phase);
      fs.mkdirSync(path.join(s.repo.spec, "evidence"), { recursive: true });
      for (const row of p!.rows) {
        const envelope = {
          schema_version: 1,
          phase,
          producer: "local",
          time: "2026-01-01T00:00:00.000Z",
          commit,
          dirty: false,
          commands_digest: row.commands_digest,
          selector: row.selector,
          command: row.argv.map((a) => (a === "{selector}" ? row.selector : a)),
          exit: 0,
          result: "pass",
        };
        fs.writeFileSync(
          path.join(s.repo.spec, row.evidence_file),
          `${JSON.stringify(envelope)}\n`,
        );
      }
      return p!;
    };

    await wrote("baseline", s.c1);
    const baseline = lintIn(s.repo, { defaultRef: REMOTE_MAIN });
    expect(ofRule(baseline, "stale-evidence")).toEqual([]);

    // The lint check is live: a digest that is not the planned one is stale.
    const file = path.join(s.repo.spec, "evidence/TP-2.jsonl");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace(UNIT_DIGEST, expectedCommandsDigest(["npm", "test"])),
    );
    expect(
      ofRule(lintIn(s.repo, { defaultRef: REMOTE_MAIN }), "stale-evidence").map(
        (f) => f.code,
      ),
    ).toEqual(["digest-mismatch"]);

    const closure = await wrote("closure", s.spec);
    const result = await closureIn(s);
    if (!result.ok) throw new Error(`refused: ${result.code}`);
    for (const row of closure.rows) {
      const judged = result.report.rows.find((r) => r.id === row.id)!;
      expect(judged.ignored, row.id).toEqual([]);
      expect(judged.counted, row.id).toBe(1);
    }

    // The same check is live: a digest that is not the planned one is stale
    // and ignored.
    fs.writeFileSync(
      path.join(s.repo.spec, "evidence/TP-2.jsonl"),
      fs
        .readFileSync(path.join(s.repo.spec, "evidence/TP-2.jsonl"), "utf8")
        .replace(UNIT_DIGEST, expectedCommandsDigest(["npm", "test"])),
    );
    const wrong = await closureIn(s);
    if (!wrong.ok) throw new Error(`refused: ${wrong.code}`);
    expect(wrong.report.rows.find((r) => r.id === "TP-2")!.ignored).toEqual([
      { line: 1, reason: "digest-mismatch" },
    ]);
  });

  describe("a row that should be planned and cannot be is blocked, exit 1", () => {
    const cases: {
      name: string;
      options: Parameters<typeof scenario>[0];
      blocked: { id: string; reason: string }[];
      rows: string[];
      discovery: string[] | null;
    }[] = [
      {
        name: "a non-static row without a selector in its binding",
        options: {
          bindings: "TP-2:\n  status: existing\n  selector: login works\n",
        },
        blocked: [{ id: "TP-1", reason: "selector-missing" }],
        rows: ["TP-2", "TP-3"],
        discovery: ["npx", "vitest", "list"],
      },
      {
        name: "a static row whose command is not in the set",
        options: {
          plan: PLAN.replace(
            "check_command_ref: typecheck",
            "check_command_ref: nope",
          ),
        },
        blocked: [{ id: "TP-3", reason: "command-unknown" }],
        rows: ["TP-1", "TP-2"],
        discovery: ["npx", "vitest", "list"],
      },
      {
        name: "a selector-bound row while no command carries the placeholder",
        options: {
          commandsRef: async ({ repo }) =>
            repo.commit(
              {
                ".spec-gate/commands.yaml":
                  'commands:\n  typecheck:\n    argv: ["npm", "run", "typecheck"]\n',
              },
              "set without selector command",
            ),
        },
        blocked: [
          { id: "TP-1", reason: "selector-command-missing" },
          { id: "TP-2", reason: "selector-command-missing" },
        ],
        rows: ["TP-3"],
        discovery: null,
      },
    ];
    for (const c of cases) {
      it(c.name, async () => {
        const s = await scenario(c.options);
        const { run, plan: p } = await plan(s, "closure");
        expect(run.code, run.stderr).toBe(1);
        expect(p!.blocked).toEqual(c.blocked);
        expect(p!.rows.map((r) => r.id)).toEqual(c.rows);
        expect(p!.discovery_argv).toEqual(c.discovery);
      });
    }
  });

  describe("refusals: exit 2, nothing on stdout", () => {
    async function refused(args: string[], code: string) {
      const run = await runCli(args);
      expect(run.code, run.stderr).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(`spec-gate: plan-evidence: ${code}:`);
      return run;
    }

    it("refuses a commands_ref that is not on --default-ref and never reads the work tree's command file", async () => {
      const s = await scenario({
        commandsRef: async ({ repo, c1 }) => {
          await repo.checkout("side", c1);
          return repo.commit(
            { ".spec-gate/commands.yaml": COMMANDS, "side.txt": "x\n" },
            "side",
          );
        },
      });
      fs.mkdirSync(path.join(s.repo.dir, "drafts"), { recursive: true });
      fs.writeFileSync(path.join(s.repo.dir, "drafts/commands.yaml"), COMMANDS);
      await refused(planArgs(s, "closure"), "commands-ref-untrusted");
    });

    it("reads the command set at commands_ref, not the changed file of the work tree", async () => {
      const s = await scenario();
      fs.writeFileSync(
        path.join(s.repo.dir, ".spec-gate/commands.yaml"),
        'commands:\n  unit:\n    argv: ["evil", "{selector}"]\n  typecheck:\n    argv: ["evil"]\n',
      );
      const { plan: p } = await plan(s, "closure");
      expect(p!.rows.map((r) => r.argv)).toEqual([
        UNIT_ARGV,
        UNIT_ARGV,
        ["npm", "run", "typecheck"],
      ]);
    });

    it("refuses a command set missing at commands_ref", async () => {
      const s = await scenario({ commandsRef: async ({ c0 }) => c0 });
      await refused(planArgs(s, "baseline"), "commands-file-missing");
    });

    it("refuses an invalid phase, an unknown option and a missing spec directory, without echoing them", async () => {
      const s = await scenario();
      const phase = await refused(planArgs(s, "secret-phase"), "phase-invalid");
      expect(phase.stderr).not.toContain("secret-phase");
      const unknown = await refused(
        planArgs(s, "baseline", ["--token", "s3cret"]),
        "unknown-argument",
      );
      expect(unknown.stderr).not.toContain("s3cret");
      const missing = planArgs(s, "baseline");
      missing[1] = path.join(s.repo.dir, SPEC_REL, "nope");
      await refused(missing, "spec-dir-invalid");
    });

    it("refuses a spec that does not parse, naming the file only", async () => {
      const s = await scenario();
      fs.writeFileSync(path.join(s.repo.spec, "testplan.yaml"), "- [\n");
      await refused(planArgs(s, "baseline"), "testplan-invalid");
    });

    it("is a usage error without --phase", async () => {
      const s = await scenario();
      const args = planArgs(s, "baseline");
      args.splice(2, 2);
      const run = await runCli(args);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
    });
  });
});
