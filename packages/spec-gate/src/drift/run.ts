/**
 * `spec-gate drift`: the paths a merged spec's bindings and Non-goals name
 * that changed since the spec's `base_commit`, up to a commit on the default
 * branch. Read-only and offline: the spec, the test plan and the bindings
 * are read from the `--default-ref` tree through the export merged check
 * (`loadMergedSpecDir`), never from the work tree beyond the byte-equality
 * that check performs, and the changed paths come from one
 * `git diff-tree` of `base_commit` with `--to` through the hardened runner.
 * Nothing is written and nothing is fetched.
 *
 * The verb fails closed. A range it cannot measure, a `--to` or `base_commit`
 * it cannot place on the default branch, and a Non-goal path it cannot judge
 * are refusals, never an empty `hits`: a report of "no drift" is made only
 * for a path set the check actually read.
 */
import {
  canonicalDirEntry,
  covers,
  forbiddenNonGoalPath,
  forbiddenSpecFile,
  type ForbiddenEntry,
} from "../exporters/paths.js";
import { ExportError } from "../exporters/errors.js";
import { loadMergedSpecDir } from "../exporters/merged.js";
import { COMMIT_RE } from "../formats/validate.js";
import { LintGitError } from "../lint/git/exec.js";
import { isAncestor, isCommit } from "../lint/git/index.js";
import { resolveGitInputs } from "../lint/git/resolve.js";
import { changedPathsBetween } from "./git.js";
import {
  DRIFT_FORMAT,
  DRIFT_GAPS,
  type DriftHit,
  type DriftReport,
  type DriftRequest,
  type DriftResult,
} from "./types.js";
import { shownText } from "../token-variable.js";

class Refusal extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function refuse(code: string, message: string): never {
  throw new Refusal(code, message);
}

/** A Non-goal `paths` entry: the ID it belongs to and its compiled coverage. */
interface NgEntry {
  id: string;
  entry: ForbiddenEntry;
}

/** A binding's paths, ready to compare with a changed path. */
interface BindingPaths {
  id: string;
  /** The binding's `file`, matched by equality (a binding names one path). */
  file: string | undefined;
  /** The binding's `fixtures` entries, matched as directories or files. */
  fixtures: ForbiddenEntry[];
}

/**
 * The IDs whose paths cover `p`: the Non-goal IDs whose `paths` entry covers
 * it, and the TP IDs whose binding `file` equals it or one of whose
 * `fixtures` entries covers it.
 */
function covering(
  p: string,
  nongoals: readonly NgEntry[],
  bindings: readonly BindingPaths[],
): { nongoals: Set<string>; bindings: Set<string> } {
  const hitNg = new Set<string>();
  for (const { id, entry } of nongoals) {
    if (covers(entry, p)) hitNg.add(id);
  }
  const hitBindings = new Set<string>();
  for (const binding of bindings) {
    if (
      (binding.file !== undefined && binding.file === p) ||
      binding.fixtures.some((entry) => covers(entry, p))
    ) {
      hitBindings.add(binding.id);
    }
  }
  return { nongoals: hitNg, bindings: hitBindings };
}

function judge(specDir: string, request: DriftRequest): DriftReport {
  // Flag shapes first: nothing is read for a value that is not a full id.
  if (!COMMIT_RE.test(request.to)) {
    refuse(
      "to-invalid",
      "--to is not a full commit id (40 or 64 lower-case hex digits)",
    );
  }

  // The repository and the default commit, resolved as `closure` resolves
  // them (the range is measured by `--to`, not by a diff base, so the
  // shallow and several-merge-bases refusals are not taken here).
  const resolved = resolveGitInputs(
    specDir,
    { repo: request.repo, defaultRef: request.defaultRef },
    { callerMeasures: true },
  );
  if (!resolved.ok) refuse("git-input-invalid", resolved.message);
  const repo = resolved.git!.repo;

  // The spec, test plan and bindings as the `--default-ref` tree holds them,
  // and the byte-equality of the three spec files with the work tree: the
  // same merged check `export` runs, so a work-tree-only change of any of
  // the three is refused before a report is built. A bad binding path is
  // refused here too, by the same rule as export.
  const allowUnmerged = request.allowUnmerged === true;
  const inputs = loadMergedSpecDir(specDir, {
    repo: request.repo,
    defaultRef: request.defaultRef,
    ...(allowUnmerged ? { commitOnly: true } : {}),
  });
  const { spec, bindings } = inputs;
  const defaultCommit = inputs.commit;
  const base = spec.frontmatter.base_commit;

  if (!isCommit(repo, request.to)) {
    refuse("to-not-a-commit", "--to is not a commit in the repository");
  }
  // The base commit is read from the spec's own frontmatter: it must be a
  // commit of this repository and an ancestor of the default commit, or the
  // range it opens cannot be trusted.
  if (!isCommit(repo, base) || !isAncestor(repo, base, defaultCommit)) {
    refuse(
      "base-untrusted",
      "the spec's base_commit is not the full id of a commit on --default-ref (it must be an ancestor of that commit)",
    );
  }
  if (!isAncestor(repo, base, request.to)) {
    refuse("to-before-base", "--to is not base_commit or a descendant of it");
  }
  // With `--allow-unmerged` the work is not on the default branch yet:
  // `--to` is measured as it is, and the spec files were read from the
  // default commit alone.
  if (!allowUnmerged && !isAncestor(repo, request.to, defaultCommit)) {
    refuse(
      "to-not-on-default",
      "--to is not an ancestor of (or equal to) the --default-ref commit",
    );
  }

  // Every Non-goal path is compiled and checked for the export path rules,
  // whether or not any path changed: a path the check cannot judge is a
  // refusal, never a silent miss. A Non-goal line with no paths is review
  // only and never matches a path.
  const nongoals: NgEntry[] = [];
  const reviewOnly: string[] = [];
  for (const line of spec.nonGoals) {
    if (line.paths.length === 0) {
      reviewOnly.push(line.id);
      continue;
    }
    for (const entry of line.paths) {
      nongoals.push({
        id: line.id,
        entry: forbiddenNonGoalPath(line.id, entry),
      });
    }
  }

  // The binding paths were already checked canonical and glob-free by the
  // merged check; a `fixtures` entry is read as a directory or file (one
  // trailing `/` dropped), a `file` by equality.
  const bindingPaths: BindingPaths[] = [];
  for (const [id, binding] of Object.entries(bindings)) {
    const fixtures: ForbiddenEntry[] = [];
    for (const entry of binding.fixtures) {
      const dir = canonicalDirEntry(entry);
      // Defensive and unreachable through the merged check, which already
      // refuses a non-canonical or glob binding entry (`assertCanonicalBinding-
      // Paths`) before a fixture is read here; kept so a caller that skips the
      // merged check still cannot compare an uncompiled path.
      if (dir === null) {
        refuse(
          "binding-path-not-canonical",
          `binding ${id}: fixtures entry ${JSON.stringify(entry)} is not a canonical repo-relative path`,
        );
      }
      fixtures.push(forbiddenSpecFile(dir));
    }
    bindingPaths.push({ id, file: binding.file, fixtures });
  }

  const changed = changedPathsBetween(repo, base, request.to);
  const hits: DriftHit[] = [];
  const interrupt = new Set<string>();
  for (const p of changed) {
    const { nongoals: hitNg, bindings: hitBindings } = covering(
      p,
      nongoals,
      bindingPaths,
    );
    if (hitNg.size === 0 && hitBindings.size === 0) continue;
    for (const id of hitNg) interrupt.add(id);
    hits.push({
      path: shownText(p),
      nongoals: [...hitNg].sort(),
      bindings: [...hitBindings].sort(),
    });
  }
  hits.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    format: DRIFT_FORMAT,
    spec: spec.frontmatter.id,
    base_commit: base,
    to: request.to,
    ...(allowUnmerged ? { allow_unmerged: true as const } : {}),
    hits,
    interrupt_candidates: [...interrupt].sort(),
    review_only: reviewOnly.sort(),
    gaps: [...DRIFT_GAPS],
  };
}

/**
 * Runs the drift check. A refusal (a precondition that does not hold, or a
 * git read that could not run) carries a code and a message that never holds
 * git's output, an argument or a path; no report is made then.
 */
export function runDrift(specDir: string, request: DriftRequest): DriftResult {
  try {
    if ((request.unknownArguments ?? 0) > 0 || specDir.startsWith("-")) {
      // What was not understood is not repeated: an argument given by
      // mistake may be a secret. A <spec-dir> that starts with `-` is such
      // an argument (an option given in its place), never a directory.
      refuse(
        "unknown-argument",
        "takes one <spec-dir> and the options --repo, --default-ref, --to and --allow-unmerged; an argument or option it does not know was given (it is not repeated here)",
      );
    }
    return { ok: true, report: judge(specDir, request) };
  } catch (err) {
    if (err instanceof Refusal) {
      return { ok: false, code: err.code, message: err.message };
    }
    if (err instanceof ExportError) {
      return { ok: false, code: err.code, message: err.message };
    }
    if (err instanceof LintGitError) {
      return { ok: false, code: err.code, message: "git could not be read" };
    }
    throw err;
  }
}
