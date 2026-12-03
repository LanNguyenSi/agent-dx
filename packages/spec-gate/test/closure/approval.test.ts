/**
 * `spec-gate closure` and the `approval` level of `.spec-gate/config.yaml`:
 * the closing check is not gated on an approval, so with `approval: none`
 * on the default branch it says in its report and on stderr that the spec
 * it closes is not approved. The rows, `ok` and the exit code stay as they
 * are without the key.
 */
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CLOSURE_NOT_APPROVED_LINE,
  closureNotice,
  type ClosureReport,
} from "../../src/closure/index.js";
import { runBounded } from "../canonical/helpers.js";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import { reportIn, scenario, writeEvidence, type Scenario } from "./helpers.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

const BASE = "approvers: [alice]\nagent_identities: [spec-bot]\n";

/**
 * The closing scenario with `config` as `.spec-gate/config.yaml` on the
 * default branch (`null`: no such file), committed before the spec.
 */
async function withConfig(config: string | null): Promise<Scenario> {
  return scenario({
    commandsRef: async ({ repo, c1 }) => {
      if (config !== null) {
        await repo.commit({ ".spec-gate/config.yaml": config }, "settings");
      }
      return c1;
    },
  });
}

async function cli(s: Scenario) {
  const run = await runBounded(
    process.execPath,
    [
      cliPath,
      "closure",
      s.repo.spec,
      "--repo",
      s.repo.dir,
      "--default-ref",
      REMOTE_MAIN,
      "--start",
      s.spec,
    ],
    { timeoutMs: 30_000 },
  );
  expect(run.timedOut).toBe(false);
  return run;
}

describe("closure: the approval level", { timeout: 120_000 }, () => {
  it.each([
    ["no settings file", null],
    ["settings without the key", BASE],
    ["approval: required", `${BASE}approval: required\n`],
  ])("%s: no field and no line", async (_what, config) => {
    const s = await withConfig(config);
    const report = await reportIn(s);
    expect(Object.keys(report)).not.toContain("approval");
    expect(closureNotice(report)).toBeNull();
    const run = await cli(s);
    expect(run.stderr).toBe("");
    expect(Object.keys(JSON.parse(run.stdout) as object)).not.toContain(
      "approval",
    );
  });

  it("approval: none: the report says so after spec_commit, and stderr holds one line", async () => {
    const s = await withConfig(`${BASE}approval: none\n`);
    const report = await reportIn(s);
    expect(report.approval).toBe("none");
    expect(closureNotice(report)).toBe(CLOSURE_NOT_APPROVED_LINE);
    expect(CLOSURE_NOT_APPROVED_LINE).toBe("not approved (approval: none)");
    const keys = Object.keys(report);
    expect(keys.indexOf("approval")).toBe(keys.indexOf("spec_commit") + 1);
    expect(keys.indexOf("ok")).toBe(keys.indexOf("approval") + 1);

    const run = await cli(s);
    expect(run.stderr).toBe(
      "spec-gate: closure: not approved (approval: none)\n",
    );
    const printed = JSON.parse(run.stdout) as ClosureReport;
    expect(printed.approval).toBe("none");
    expect(run.stdout.trimEnd().split("\n")).toHaveLength(1);
  });

  it("approval: none changes no row, not ok and not the exit code", async () => {
    const plain = await withConfig(BASE);
    const none = await withConfig(`${BASE}approval: none\n`);
    const [a, b] = [await reportIn(plain), await reportIn(none)];
    // The commits differ between two repositories; everything judged is the same.
    const judged = (report: ClosureReport) => ({
      ok: report.ok,
      rows: report.rows,
      counts: report.counts,
      unknown_rows: report.unknown_rows,
    });
    expect(judged(b)).toEqual(judged(a));
    expect((await cli(none)).code).toBe((await cli(plain)).code);
  });

  it("approval: none with every row proven: exit 0 and ok stay, the line is still printed", async () => {
    const s = await scenario({
      plan:
        "- id: TP-2\n  covers: [AC-1]\n  kind: stays-green\n" +
        '  claim: "login keeps working"\n  probe_hint: "break the login handler"\n',
      bindings: "TP-2:\n  status: existing\n  selector: login works\n",
      commandsRef: async ({ repo, c1 }) => {
        await repo.commit(
          { ".spec-gate/config.yaml": `${BASE}approval: none\n` },
          "settings",
        );
        return c1;
      },
    });
    writeEvidence(s.repo, "TP-2", [{ commit: s.spec }, { commit: s.b }]);
    const run = await cli(s);
    const printed = JSON.parse(run.stdout) as ClosureReport;
    expect(printed.ok).toBe(true);
    expect(run.code).toBe(0);
    expect(printed.approval).toBe("none");
    expect(run.stderr).toBe(
      "spec-gate: closure: not approved (approval: none)\n",
    );
  });

  it("is deterministic: two runs print the same bytes", async () => {
    const s = await withConfig(`${BASE}approval: none\n`);
    const [one, two] = [await cli(s), await cli(s)];
    expect(two.stdout).toBe(one.stdout);
    expect(two.stderr).toBe(one.stderr);
  });

  it.each([
    ["a value outside the list", `${BASE}approval: sometimes\n`],
    ["a value that is no string", `${BASE}approval: false\n`],
    ["a file that is no mapping", "- approval\n"],
  ])(
    "settings that do not parse (%s): the report says the level is unreadable, never silence",
    async (_what, config) => {
      const s = await withConfig(config);
      const report = await reportIn(s);
      expect(report.approval).toBe("unreadable");
      expect(closureNotice(report)).toBe(
        "approval level not readable (.spec-gate/config.yaml at the default ref cannot be read or does not parse)",
      );
      const run = await cli(s);
      expect(run.stderr).toBe(
        "spec-gate: closure: approval level not readable (.spec-gate/config.yaml at the default ref cannot be read or does not parse)\n",
      );
    },
  );

  it("reads the level at the default ref, not in the work tree and not at the head", async () => {
    const s = await withConfig(BASE);
    // The work branch writes the key: the default ref does not hold it.
    await s.repo.commit(
      { ".spec-gate/config.yaml": `${BASE}approval: none\n` },
      "the work branch switches the approval off",
    );
    const report = await reportIn(s);
    expect(Object.keys(report)).not.toContain("approval");

    const none = await withConfig(`${BASE}approval: none\n`);
    await none.repo.commit(
      { ".spec-gate/config.yaml": `${BASE}approval: required\n` },
      "the work branch switches the approval on",
    );
    expect((await reportIn(none)).approval).toBe("none");
  });

  it("the refusal of a run prints no level line", async () => {
    const s = await withConfig(`${BASE}approval: none\n`);
    const run = await runBounded(
      process.execPath,
      [
        cliPath,
        "closure",
        s.repo.spec,
        "--repo",
        s.repo.dir,
        "--default-ref",
        REMOTE_MAIN,
        "--start",
        s.c1,
      ],
      { timeoutMs: 30_000 },
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/^spec-gate: closure: start-before-spec: /);
    expect(run.stderr.trimEnd().split("\n")).toHaveLength(1);
  });
});
