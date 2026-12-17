/**
 * Helpers for the spec-root suites: a repository whose default branch holds
 * the settings (with or without a `specs_root`) and a branch `pr` with a
 * draft spec under a chosen directory, so each verb can be run end to end on
 * a root other than `specs`.
 */
import path from "node:path";
import { CONFIG, keep, type Built } from "../approve/helpers.js";
import {
  COMMANDS_WITH_SELECTOR,
  REMOTE_MAIN,
  Repo,
  SPEC_REL,
  specFiles,
} from "../lint/git-helpers.js";
import { proposeSpecDir } from "../../src/state/index.js";
import { BIND_BINDINGS, BIND_PLAN, tp2Baseline } from "../state/helpers.js";

/** The id and directory name of the spec every scenario holds. */
export const ID = "s1";

/** The settings of a repository whose `specs_root` is `root` (`null`: the key is absent). */
export function configWith(root: string | null): string {
  return root === null ? CONFIG : `${CONFIG}specs_root: ${root}\n`;
}

export interface RootedOptions {
  /** The text of `.spec-gate/config.yaml` on the default branch. Default: `configWith(root)`. */
  config?: string;
  /** Where the spec directory sits, as a repository path. Default `<root>/s1`. */
  at?: string;
  /** False leaves the spec a draft. Default true. */
  propose?: boolean;
}

export interface Rooted extends Built {
  /** The repository path of the spec directory. */
  specPath: string;
}

/** `files` of `specFiles` (keys under `specs/s1/`) moved to `to`. */
export function movedTo(
  files: Record<string, string>,
  to: string,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([key, text]) => {
      if (!key.startsWith(`${SPEC_REL}/`)) {
        throw new Error(`${key} is not under ${SPEC_REL}/`);
      }
      return [`${to}/${key.slice(SPEC_REL.length + 1)}`, text];
    }),
  );
}

/**
 * A default branch with the command set and the settings, and a branch `pr`
 * with the spec under `options.at` (default `<root>/s1`), proposed and
 * committed unless `propose` is false. The spec is a draft the final lint
 * passes, as in the approval suites.
 */
export async function rooted(
  root: string | null,
  options: RootedOptions = {},
): Promise<Rooted> {
  const specPath = options.at ?? `${root ?? "specs"}/${ID}`;
  const repo = await Repo.create();
  await repo.commit({ "README.md": "one\n" }, "init");
  const c1 = await repo.commit(
    {
      ".spec-gate/commands.yaml": COMMANDS_WITH_SELECTOR,
      ".spec-gate/config.yaml": options.config ?? configWith(root),
    },
    "settings",
  );
  await repo.setRef(REMOTE_MAIN, c1);
  await repo.checkout("pr", c1);
  const files = movedTo(
    specFiles({
      base: c1,
      ref: c1,
      plan: BIND_PLAN,
      repo,
      independent: true,
    }),
    specPath,
  );
  files[`${specPath}/bindings.yaml`] = BIND_BINDINGS;
  files[`${specPath}/evidence/TP-2.jsonl`] = tp2Baseline(c1);
  const draft = await repo.commit(files, "spec");
  const spec = path.join(repo.dir, ...specPath.split("/"));
  const built: Rooted = {
    repo,
    dir: repo.dir,
    spec,
    specPath,
    c1,
    draft,
    head: draft,
  };
  if (options.propose === false) return built;
  const head = await proposeIn(built);
  return { ...built, head };
}

/** Proposes the draft of `s` with the git inputs of a job and commits the result. */
export async function proposeIn(s: Rooted): Promise<string> {
  // The helpers of the approval suites propose `repo.spec` (`specs/s1`); a
  // rooted spec is proposed by the verb on its own directory.
  const result = proposeSpecDir(s.spec, {
    repo: s.dir,
    defaultRef: REMOTE_MAIN,
  });
  if (result.kind !== "written") {
    throw new Error(`propose did not write: ${JSON.stringify(result)}`);
  }
  await s.repo.sh("add", "-A");
  return s.repo.commit({}, "propose");
}

/**
 * A copy of `s` in a directory of its own, as `keep` makes for the default
 * layout, with the spec directory at the place `s` holds it.
 */
export function keepRooted(s: Rooted): Rooted {
  const copy = keep(s);
  return {
    ...s,
    dir: copy.dir,
    spec: path.join(copy.dir, ...s.specPath.split("/")),
  };
}
