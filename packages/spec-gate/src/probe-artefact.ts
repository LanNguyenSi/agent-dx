/**
 * The probe artefact of a spec directory: the cold read that `lint --final
 * --probe-commands` is run against, saved as `review/coldread.probe.md`.
 * A spec directory that carries it was never judged against a real command
 * set, so the verbs that move a spec toward approval or hand it to a builder
 * (`propose`, `approve-check`, `export` and `closure`) refuse while the file
 * exists. Any entry at that path counts, whatever it is: a regular file, a
 * link or a directory.
 */
import fs from "node:fs";
import path from "node:path";
import { COLDREAD_PROBE_FILE } from "./lint/probe.js";
import { dirEntriesAt, repoPathOf } from "./state/git.js";

/** The path of the probe artefact below a spec directory, `/` separated. */
export const PROBE_ARTEFACT_FILE = COLDREAD_PROBE_FILE;

/** The code every refusal of a probe artefact carries. */
export const PROBE_ARTEFACT_CODE = "probe-artefact-present";

/** What a refusal says, after its code. */
export const PROBE_ARTEFACT_MESSAGE = `${PROBE_ARTEFACT_FILE} is present or cannot be checked: the spec was tried against a probe command set and is not judged by a real one; remove the file and start again from a new intake once the command set is merged`;

/**
 * Whether the work tree of the spec directory `dir` holds an entry at
 * `review/coldread.probe.md`. The entry is looked at with `lstat`, so a link
 * counts and is never followed at the end. A path that cannot be looked at
 * for another reason than a missing entry counts as present: a gate does not
 * pass a file it could not look at.
 */
export function probeArtefactInWorkTree(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, PROBE_ARTEFACT_FILE));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Whether the tree of `commit` holds an entry named `coldread.probe.md` in
 * the `review` directory of the spec directory `specPath` (a repository
 * path), of any type. A `review` entry that is not a directory holds none. A
 * tree that cannot be read is a `LintGitError`.
 */
export function probeArtefactAtCommit(
  repo: string,
  commit: string,
  specPath: string,
): boolean {
  const review = dirEntriesAt(repo, commit, repoPathOf(specPath, "review"));
  if (review.kind !== "directory") return false;
  const name = PROBE_ARTEFACT_FILE.slice("review/".length);
  return review.entries.some((entry) => entry.name === name);
}
