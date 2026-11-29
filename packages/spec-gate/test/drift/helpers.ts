/**
 * A temporary repository for the drift suites, in plain code (no vitest
 * import): `README.md`, `.spec-gate/commands.yaml` and any `baseFiles` at a
 * base commit, then one commit per step, the first of which also carries the
 * `export-ow` spec files with their `base_commit` set to that base commit.
 * `refs/remotes/origin/main` and `HEAD` follow the last commit, so the work
 * tree equals the default-ref tree and the merged check holds. Dates come
 * from `test/canonical/helpers.ts`, so the ids are stable across runs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../canonical/helpers.js";
import {
  COMMANDS_OK,
  PLACEHOLDER,
  REMOTE_MAIN,
  fixtureText,
} from "../exporters/repo.js";

export { REMOTE_MAIN };

const SPEC_REL = "specs/s1";

/** One file to add or change at a step: bytes, or `null` to delete it. */
export type StepFile = string | null;

export interface DriftRepo {
  dir: string;
  spec: string;
  /** The base commit the spec frontmatter names. */
  base: string;
  /** The default-ref tip (and `HEAD`): the last commit. */
  default: string;
  /** The commit ids of the steps, oldest first. */
  steps: string[];
}

export interface DriftOptions {
  /** Extra files at the base commit, besides `README.md` and the commands. */
  baseFiles?: Record<string, string>;
  /** One file map per commit after the base; the first also carries the spec. */
  steps?: Record<string, StepFile>[];
  /** Replace `spec.md` (the base-commit placeholder is still substituted). */
  spec?: string;
  /** Replace `bindings.yaml`. */
  bindings?: string;
  /** Replace `testplan.yaml`. */
  testplan?: string;
  /** Write `status: draft` into the committed frontmatter. */
  draft?: boolean;
}

/** The spec files of the first step, with `base_commit` set to `base`. */
function specFiles(
  base: string,
  options: DriftOptions,
): Record<string, StepFile> {
  let spec = (options.spec ?? fixtureText("spec.md"))
    .split(PLACEHOLDER)
    .join(base);
  if (options.draft === true) {
    spec = spec.replace("status: proposed", "status: draft");
  }
  return {
    [`${SPEC_REL}/spec.md`]: spec,
    [`${SPEC_REL}/testplan.yaml`]:
      options.testplan ?? fixtureText("testplan.yaml"),
    [`${SPEC_REL}/bindings.yaml`]:
      options.bindings ?? fixtureText("bindings.yaml"),
  };
}

export async function makeDriftRepo(
  options: DriftOptions = {},
): Promise<DriftRepo> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-drift-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  let day = 2;
  const commit = async (files: Record<string, StepFile>, message: string) => {
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(dir, rel);
      if (content === null) {
        fs.rmSync(target, { force: true });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    await git(dir, ["add", "-A"], day);
    await git(dir, ["commit", "-q", "--allow-empty", "-m", message], day);
    const id = await git(dir, ["rev-parse", "HEAD"], day);
    day += 1;
    return id;
  };

  const base = await commit(
    {
      "README.md": "base\n",
      ".spec-gate/commands.yaml": COMMANDS_OK,
      ...options.baseFiles,
    },
    "base",
  );

  const steps: string[] = [];
  for (const [i, files] of (options.steps ?? []).entries()) {
    const map: Record<string, StepFile> =
      i === 0 ? { ...files, ...specFiles(base, options) } : { ...files };
    steps.push(await commit(map, `step ${i}`));
  }
  const last = steps.length > 0 ? steps[steps.length - 1]! : base;
  await git(dir, ["update-ref", REMOTE_MAIN, last], day);
  return { dir, spec: path.join(dir, SPEC_REL), base, default: last, steps };
}

/** A drift request against the repository's default branch. */
export function driftRequest(
  repo: DriftRepo,
  to: string = repo.default,
): { repo: string; defaultRef: string; to: string } {
  return { repo: repo.dir, defaultRef: REMOTE_MAIN, to };
}
