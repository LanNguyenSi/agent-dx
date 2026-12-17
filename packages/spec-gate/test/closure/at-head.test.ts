/**
 * `spec-gate closure --at-head`: the closing check judges what the evaluated
 * head commit holds. The spec directory must equal that commit's byte for
 * byte, and the `bindings-log` check is run with that head and with `--start`
 * as the diff base, so a binding changed by hand instead of through `bind` is
 * refused before the work is merged and after every way it can land.
 *
 * A new file because the scenarios need the approval suites' harness (a
 * proposed spec with a bindings log, landed by a merge commit or a squash),
 * which the closing-check scenarios of `helpers.ts` do not build.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runClosure } from "../../src/closure/index.js";
import type { ClosureResult } from "../../src/closure/index.js";
import { build, land, type MergeHow } from "../approve/helpers.js";
import { REMOTE_MAIN, type Repo } from "../lint/git-helpers.js";
import { bindOk, commitSpec } from "../state/helpers.js";
import { writeEvidence } from "./helpers.js";

type Landing = "merge-commit" | "squash";
type WorkState = "before-merge" | "after-merge-commit" | "after-squash";
type Change = "bind" | "hand";

interface Scene {
  repo: Repo;
  /** The merged spec commit and the start commit. */
  start: string;
}

/**
 * The spec lands on the default branch as `specLanding` says, a branch
 * `work` leaves the start commit and changes the bindings as `change` says
 * (committed), and the work then lands as `state` says: not at all, by a
 * merge commit, or squashed. `HEAD` and the work tree end up on the head
 * that is evaluated.
 */
async function scene(
  specLanding: Landing,
  change: Change,
  state: WorkState,
): Promise<Scene> {
  const built = await build();
  const landed = await land(built, specLanding as MergeHow);
  const start = landed.landed;
  const { repo } = built;
  await repo.checkout("work", start);
  if (change === "bind") {
    bindOk(repo, "TP-1", { status: "new", selector: "a new name" });
  } else {
    const file = path.join(repo.spec, "bindings.yaml");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace("rejects old token", "a name nobody bound"),
    );
  }
  await commitSpec(repo, `the work: ${change}`);
  if (state === "before-merge") return { repo, start };
  await repo.checkout("main");
  if (state === "after-merge-commit") {
    await repo.sh("merge", "-q", "--no-ff", "-m", "merge the work", "work");
  } else {
    await repo.sh("merge", "-q", "--squash", "work");
    await repo.commit({}, "squash the work");
  }
  await repo.setRef(REMOTE_MAIN, await repo.head());
  return { repo, start };
}

function closure(
  s: Scene,
  options: { atHead?: boolean; head?: string } = {},
): Promise<ClosureResult> {
  return runClosure(s.repo.spec, {
    repo: s.repo.dir,
    defaultRef: REMOTE_MAIN,
    start: s.start,
    ...(options.head !== undefined ? { head: options.head } : {}),
    ...(options.atHead === true ? { atHead: true } : {}),
  });
}

const SPEC_LANDINGS: Landing[] = ["merge-commit", "squash"];
const WORK_STATES: WorkState[] = [
  "before-merge",
  "after-merge-commit",
  "after-squash",
];

describe("spec-gate closure --at-head", { timeout: 120_000 }, () => {
  describe.each(SPEC_LANDINGS)("the spec landed by a %s", (specLanding) => {
    it.each(WORK_STATES)(
      "%s: a binding changed through bind passes",
      async (state) => {
        const s = await scene(specLanding, "bind", state);
        const result = await closure(s, { atHead: true });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        // The same report as without the flag: the flag only refuses.
        expect(result).toEqual(await closure(s));
      },
    );

    it.each(WORK_STATES)(
      "%s: a binding changed by hand is refused, naming finding codes only",
      async (state) => {
        const s = await scene(specLanding, "hand", state);
        const result = await closure(s, { atHead: true });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.code).toBe("bindings-log-failed");
        expect(result.message).toContain(
          "measured from --start (replay-mismatch)",
        );
        expect(result.message).not.toContain("a name nobody bound");
        expect(result.message).not.toContain(s.repo.dir);
      },
    );
  });

  it("without the flag a binding changed by hand gives a report and no refusal, as before", async () => {
    const s = await scene("squash", "hand", "after-merge-commit");
    const result = await closure(s);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("refuses a spec directory that is not, byte for byte, the one the head holds", async () => {
    const s = await scene("merge-commit", "bind", "before-merge");
    fs.appendFileSync(path.join(s.repo.spec, "bindings.yaml"), "# edited\n");
    const result = await closure(s, { atHead: true });
    expect(!result.ok && result.code).toBe("worktree-not-head");
    // Without the flag the same work tree is judged as before.
    expect((await closure(s)).ok).toBe(true);
  });

  it("refuses an evidence file that the head does not hold", async () => {
    const s = await scene("merge-commit", "bind", "before-merge");
    writeEvidence(s.repo, "TP-1", [{ commit: s.start }]);
    const result = await closure(s, { atHead: true });
    expect(!result.ok && result.code).toBe("worktree-not-head");
  });

  it("judges the commit --head names: a work tree at another commit is refused", async () => {
    const s = await scene("merge-commit", "bind", "before-merge");
    const head = await s.repo.head();
    await s.repo.checkout("work2", s.start);
    const result = await closure(s, { atHead: true, head });
    expect(!result.ok && result.code).toBe("worktree-not-head");
  });

  it("a bindings log that cannot be checked is a refusal, not a pass", async () => {
    // The head's test plan does not parse: the rule has no input to run on.
    // The closing check itself reads the plan at the merged spec commit.
    const s = await scene("merge-commit", "bind", "before-merge");
    const file = path.join(s.repo.spec, "testplan.yaml");
    fs.writeFileSync(file, "- id: [unclosed\n");
    await commitSpec(s.repo, "a broken test plan");
    const result = await closure(s, { atHead: true });
    expect(!result.ok && result.code).toBe("bindings-log-not-checked");
    expect((await closure(s)).ok).toBe(true);
  });
});
