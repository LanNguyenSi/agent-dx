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

export const SPEC_REL = "specs/s1";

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
  /** The base commit's parent on the default branch, when `preBase` was set. */
  preBase?: string;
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
  /** Add a commit before the base, so the base is not the root. */
  preBase?: boolean;
  /** Name a real side-branch commit (a child of the base, off the default
   * branch) as the spec's `base_commit`, instead of the base itself. */
  sideBranchBase?: boolean;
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

  const preBase =
    options.preBase === true
      ? await commit({ "pre-base.md": "pre\n" }, "pre-base")
      : undefined;

  const base = await commit(
    {
      "README.md": "base\n",
      ".spec-gate/commands.yaml": COMMANDS_OK,
      ...options.baseFiles,
    },
    "base",
  );

  // The base_commit the spec frontmatter names: the base itself, or a real
  // commit on a branch of its own (a child of the base that the default
  // branch never reaches, held by a ref so it is not unreachable).
  let specBase = base;
  if (options.sideBranchBase === true) {
    const baseTree = await git(dir, ["rev-parse", `${base}^{tree}`], day);
    specBase = await git(
      dir,
      ["commit-tree", baseTree, "-p", base, "-m", "side branch"],
      day,
    );
    await git(dir, ["update-ref", "refs/side-branch", specBase], day);
    day += 1;
  }

  const steps: string[] = [];
  for (const [i, files] of (options.steps ?? []).entries()) {
    const map: Record<string, StepFile> =
      i === 0 ? { ...files, ...specFiles(specBase, options) } : { ...files };
    steps.push(await commit(map, `step ${i}`));
  }
  const last = steps.length > 0 ? steps[steps.length - 1]! : base;
  await git(dir, ["update-ref", REMOTE_MAIN, last], day);
  return {
    dir,
    spec: path.join(dir, SPEC_REL),
    base: specBase,
    default: last,
    steps,
    preBase,
  };
}

/** A drift request against the repository's default branch. */
export function driftRequest(
  repo: DriftRepo,
  to: string = repo.default,
): { repo: string; defaultRef: string; to: string } {
  return { repo: repo.dir, defaultRef: REMOTE_MAIN, to };
}

/**
 * Work that is not merged yet: one commit on top of the default tip (the
 * default ref stays where it is), with `files` written and committed, and
 * `HEAD` and the work tree left on it. Returns the commit id.
 */
export async function commitOnBranch(
  r: DriftRepo,
  files: Record<string, StepFile>,
): Promise<string> {
  await git(r.dir, ["checkout", "-q", "-b", "work"], 20);
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(r.dir, rel);
    if (content === null) {
      fs.rmSync(target, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  await git(r.dir, ["add", "-A"], 21);
  await git(r.dir, ["commit", "-q", "-m", "work"], 21);
  return git(r.dir, ["rev-parse", "HEAD"], 21);
}
