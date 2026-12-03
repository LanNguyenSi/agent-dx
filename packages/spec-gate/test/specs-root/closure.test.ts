/**
 * The closing check on a spec under a configured root: it takes the spec
 * directory it is given, so a spec at `docs/specs/<name>` closes like one at
 * `specs/<name>` and the check never refuses a directory for its place.
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runClosure } from "../../src/closure/index.js";
import { REMOTE_MAIN, Repo } from "../lint/git-helpers.js";
import { COMMANDS, closureSpecFiles } from "../closure/helpers.js";
import { movedTo } from "./helpers.js";

/** A default branch holding a merged proposed spec at `specPath`, and a work branch on top. */
async function merged(
  specPath: string,
  config: string | null,
): Promise<{ repo: Repo; spec: string; start: string }> {
  const repo = await Repo.create();
  await repo.commit({ "README.md": "one\n" }, "init");
  const c1 = await repo.commit(
    {
      ".spec-gate/commands.yaml": COMMANDS,
      ...(config === null ? {} : { ".spec-gate/config.yaml": config }),
    },
    "settings",
  );
  await repo.checkout("main");
  const start = await repo.commit(
    movedTo(closureSpecFiles({ ref: c1 }), specPath),
    "spec",
  );
  await repo.setRef(REMOTE_MAIN, start);
  await repo.checkout("work", start);
  await repo.commit({ "src/a.ts": "a\n" }, "work");
  return { repo, spec: path.join(repo.dir, ...specPath.split("/")), start };
}

describe("closure under the spec root", { timeout: 120_000 }, () => {
  it.each([
    ["no config, specs/s1", "specs/s1", null],
    [
      "specs_root: docs/specs, docs/specs/s1",
      "docs/specs/s1",
      "specs_root: docs/specs\n",
    ],
  ])("%s: the check runs and reports the rows", async (_what, at, config) => {
    const s = await merged(at, config);
    const result = await runClosure(s.spec, {
      repo: s.repo.dir,
      defaultRef: REMOTE_MAIN,
      start: s.start,
    });
    if (!result.ok) {
      throw new Error(`refused: ${result.code}: ${result.message}`);
    }
    expect(result.report.rows.map((row) => row.id)).toContain("TP-1");
  });
});
