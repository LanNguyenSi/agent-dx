/**
 * `spec-gate drift` as a command: the exit codes of the three report cases
 * (0 no hit, 1 a hit, 2 a refusal) and the rule that a refused argument or
 * option is never echoed.
 */
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../lint/helpers.js";
import { makeDriftRepo, REMOTE_MAIN, type DriftRepo } from "./helpers.js";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function repo(
  ...a: Parameters<typeof makeDriftRepo>
): Promise<DriftRepo> {
  const r = await makeDriftRepo(...a);
  roots.push(r.dir);
  return r;
}

function cli(r: DriftRepo, to: string, extra: string[] = []) {
  return runCli([
    "drift",
    r.spec,
    "--repo",
    r.dir,
    "--default-ref",
    REMOTE_MAIN,
    "--to",
    to,
    ...extra,
  ]);
}

describe("spec-gate drift exit codes", () => {
  it("exits 0 and prints the report line when nothing covered changed", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, r.default);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    const report = JSON.parse(run.stdout) as {
      format: string;
      hits: unknown[];
    };
    expect(report.format).toBe("spec-gate-drift/1");
    expect(report.hits).toEqual([]);
  });

  it("exits 1 when a covered path changed", async () => {
    const r = await repo({ steps: [{ "src/legacy.ts": "y\n" }] });
    const run = await cli(r, r.default);
    expect(run.code).toBe(1);
    const report = JSON.parse(run.stdout) as { hits: { path: string }[] };
    expect(report.hits.map((h) => h.path)).toEqual(["src/legacy.ts"]);
  });

  it("exits 2 with a named refusal and no report on stdout", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, "deadbeef");
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("spec-gate: drift: to-invalid:");
  });

  it("refuses an unknown option without echoing its value", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, r.default, ["--token=SECRET-VALUE"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("drift: unknown-argument");
    expect(run.stderr).not.toContain("SECRET-VALUE");
  });

  it("treats --help among the arguments as an unknown argument: exit 2", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const run = await cli(r, r.default, ["--help"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
  });

  it("prints the help of the verb, which names --to", async () => {
    const run = await runCli(["help", "drift"]);
    expect(run.code).toBe(0);
    const help = run.stdout + run.stderr;
    expect(help).toContain("--to");
    expect(help).toContain("base_commit");
  });
});
