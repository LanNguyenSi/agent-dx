import fs from "node:fs";
import path from "node:path";
import { execCommand, type ExecResult } from "../exec.js";
import { withoutRepoSelectionEnv } from "../git-env.js";
import { linkEntryUsageError } from "../probe/link-list.js";
import {
  captureLinkIdentity,
  writeLinkManifest,
  type LinkIdentity,
  type ManifestLink,
} from "../probe/link-manifest.js";
import type { ExecLike } from "../verify/types.js";
import {
  FETCH_TIMEOUT_MS,
  GIT_BOUND_MS,
  GIT_WALK_BOUND_MS,
  REPORT_TIMEOUT,
  WorktreeRefusal,
  addToExclude,
  branchExists,
  commitSha,
  describePrunable,
  effectiveBoundMs,
  excludePatternFor,
  git,
  gitFailure,
  gitText,
  isIgnored,
  isWithin,
  parseWorktreeList,
  resolveDefaultBase,
  resolveRepo,
  samePath,
  stopIfInterrupted,
  type RepoContext,
} from "./git.js";
import { smokeVerdict } from "./readiness.js";

export interface CreateWorktreeOptions {
  /** The invocation directory. Every relative path option (`path`, `root`,
   * `run`, `linksFrom`, `repo`) is resolved against it, never against the
   * repository. */
  cwd: string;
  /** Repository to branch from; defaults to `cwd`. */
  repo?: string;
  branch: string;
  base?: string;
  path?: string;
  root?: string;
  run?: string;
  /** Repository-relative paths to link from the main checkout. */
  links?: readonly string[];
  /** A file listing more link paths, one per line. */
  linksFrom?: string;
  setup?: string;
  smoke?: string;
  passRegex?: RegExp;
  /** `false` skips the fetch (`--no-fetch`). */
  fetch?: boolean;
  logDir: string;
  /** The tool version recorded in the link manifest. */
  toolVersion?: string;
  /** Aborted when the run is interrupted (SIGINT, SIGTERM): checked before
   * the fetch and before the add, which then refuse with `interrupted`, and
   * handed to `--setup` and `--smoke`, which it stops. */
  signal?: AbortSignal;
  execFn?: ExecLike;
}

export type LinkSkipReason =
  | "source_missing"
  | "destination_exists"
  | "parent_is_symlink"
  | "parent_not_directory"
  | "link_failed";

export interface MadeLink {
  /** Repository-relative path, the same in both checkouts. */
  path: string;
  /** Absolute path the link points at, in the main checkout. */
  target: string;
  /** `added`: a line was appended to the shared exclude file;
   * `already_ignored`: git already ignored the path; `failed`: the
   * exclude file could not be written (see `warnings`). */
  exclude: "added" | "already_ignored" | "failed";
}

/** What became of the record of the links made, which `probe` reads to
 * treat them as the operator's own (see `src/probe/link-manifest.ts`). */
export interface LinkManifestReport {
  /** `written`: the manifest is in the worktree's git administration
   * directory; `not_needed`: no link was made; `failed`: it could not be
   * written (see `reason` and `warnings`), so `probe` will need `--link`. */
  status: "written" | "not_needed" | "failed";
  path?: string;
  reason?: string;
  /** Links made but left out of a written manifest because the reader
   * would reject their entry; `probe` needs `--link` for these. */
  unrecorded?: { path: string; reason: string }[];
  /** Links made whose target does not resolve, so none of them could be
   * recorded; the remedy is to create the target first, then pass
   * `--link`. Set on a `failed` report; on a `written` one they are part
   * of `unrecorded`. */
  unresolved?: { path: string; reason: string }[];
}

export interface SkippedLink {
  path: string;
  reason: LinkSkipReason;
  detail: string;
}

export interface StepReport {
  status: string;
  command?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  logPath?: string;
  reason?: string;
  passRegex?: string;
  /** The last part of the combined output, only for a step that did not
   * succeed. */
  outputTail?: string;
}

export interface CreateWorktreeResult {
  /** `ok`, or `fail` when `--setup` failed or the worktree is not ready.
   * The worktree exists in both cases. */
  status: "ok" | "fail";
  worktree: {
    path: string;
    branch: string;
    repo: string;
    mainCheckout: string;
    head: string;
  };
  base: {
    ref: string;
    sha: string;
    source: "flag" | "default";
    detail?: string;
  };
  fetch: { status: "fetched" | "skipped"; reason?: string };
  /** `null` when the new branch tracks nothing. */
  upstream: string | null;
  /** Ready for `00-goal.md`: `run-base[<repo>] = <sha>`. */
  runBase: string;
  pointer: {
    status: "written" | "skipped" | "not_requested";
    path?: string;
    target?: string;
    reason?: string;
  };
  links: {
    made: MadeLink[];
    skipped: SkippedLink[];
    manifest: LinkManifestReport;
  };
  setup: StepReport;
  smoke: StepReport;
  warnings: string[];
}

const OUTPUT_TAIL_CHARS = 1500;

function tailOf(run: ExecResult): string {
  const text = [run.stdoutTail, run.stderrTail]
    .filter((t) => t.trim().length > 0)
    .join("\n")
    .trim();
  return text.length > OUTPUT_TAIL_CHARS
    ? `...${text.slice(text.length - OUTPUT_TAIL_CHARS)}`
    : text;
}

/** A path-safe directory name for a branch name. */
export function branchSlug(branch: string): string {
  const slug = branch
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+/, "")
    .replace(/-+$/, "");
  return slug.length > 0 ? slug : "worktree";
}

/**
 * Normalizes one `--link` / `--links-from` entry to a repository-relative
 * POSIX path, or returns the reason it cannot be used. Absolute paths,
 * anything that climbs out with `..`, the repository root itself and
 * anything under `.git` are refused: a link must land inside the new
 * worktree and must never aim at git's own metadata.
 */
export function normalizeLinkEntry(entry: string): {
  rel?: string;
  error?: string;
} {
  const shapeError = linkEntryUsageError(entry);
  if (shapeError !== undefined) return { error: shapeError };
  if (entry.includes("\0") || entry.includes("\n")) {
    return { error: "must not contain a NUL or a newline" };
  }
  if (path.posix.isAbsolute(entry) || /^[A-Za-z]:[\\/]/.test(entry)) {
    return { error: "must be relative to the repository root" };
  }
  const rel = path.posix.normalize(entry).replace(/\/+$/, "");
  if (rel === "" || rel === ".") {
    return { error: "must name a path below the repository root" };
  }
  if (rel === ".." || rel.startsWith("../")) {
    return { error: 'must not climb out of the repository with ".."' };
  }
  if (rel.split("/")[0]!.toLowerCase() === ".git") {
    return { error: "must not point into .git" };
  }
  return { rel };
}

function readLinksFile(file: string, repo: RepoContext): string[] {
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch (err) {
    throw new WorktreeRefusal(
      `cannot read --links-from ${file}: ${err instanceof Error ? err.message : String(err)}`,
      "links_file_unreadable",
    );
  }
  for (const root of [repo.mainCheckout, repo.repoRoot]) {
    if (isWithin(root, real)) {
      throw new WorktreeRefusal(
        `--links-from ${file} lies inside the repository (${root}); the link list is operator configuration and must live outside it`,
        "links_file_inside_repo",
        { file: real, repository: root },
      );
    }
  }
  let text: string;
  try {
    text = fs.readFileSync(real, "utf8");
  } catch (err) {
    throw new WorktreeRefusal(
      `cannot read --links-from ${file}: ${err instanceof Error ? err.message : String(err)}`,
      "links_file_unreadable",
    );
  }
  const entries: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length > 0 && !line.startsWith("#")) entries.push(line);
  }
  return entries;
}

function collectLinks(
  options: CreateWorktreeOptions,
  repo: RepoContext,
): string[] {
  const raw: { entry: string; from: string }[] = [
    ...(options.links ?? []).map((entry) => ({ entry, from: "--link" })),
  ];
  if (options.linksFrom !== undefined) {
    const file = path.resolve(options.cwd, options.linksFrom);
    for (const entry of readLinksFile(file, repo)) {
      raw.push({ entry, from: `--links-from ${options.linksFrom}` });
    }
  }
  const seen = new Set<string>();
  const rels: string[] = [];
  for (const { entry, from } of raw) {
    const { rel, error } = normalizeLinkEntry(entry);
    if (rel === undefined) {
      throw new WorktreeRefusal(
        `link ${JSON.stringify(entry)} (${from}) ${error ?? "is not usable"}`,
        "link_invalid",
        { entry, source: from },
      );
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    rels.push(rel);
  }
  return rels;
}

function validateBranch(repo: RepoContext, branch: string): void {
  const checked = gitText(repo.mainCheckout, [
    "check-ref-format",
    "--branch",
    branch,
  ]);
  if (checked === undefined || checked !== branch) {
    throw new WorktreeRefusal(
      `${JSON.stringify(branch)} is not a valid branch name`,
      "branch_invalid",
    );
  }
  const holder = repo.worktrees.find((w) => w.branch === branch);
  if (holder !== undefined) {
    throw new WorktreeRefusal(
      `branch ${branch} is already checked out in ${holder.path}` +
        (holder.prunable
          ? // describePrunable already advises on `git worktree prune` for a
            // directory that still exists; a gone one needs the advice here.
            ` (git lists that worktree as prunable: ${describePrunable(holder)}${
              fs.existsSync(holder.path)
                ? ""
                : "; run `git worktree prune` in the repository if it is stale"
            })`
          : ""),
      "branch_checked_out",
      { branch, worktree: holder.path, prunable: holder.prunable },
    );
  }
  if (branchExists(repo.mainCheckout, branch)) {
    throw new WorktreeRefusal(
      `branch ${branch} already exists; pick a new branch name (this command only creates branches)`,
      "branch_exists",
      { branch },
    );
  }
}

function resolveTarget(
  options: CreateWorktreeOptions,
  repo: RepoContext,
): string {
  let target: string;
  if (options.path !== undefined) {
    target = path.resolve(options.cwd, options.path);
  } else {
    const root =
      options.root !== undefined
        ? path.resolve(options.cwd, options.root)
        : path.join(path.dirname(repo.mainCheckout), `${repo.name}-worktrees`);
    target = path.join(root, branchSlug(options.branch));
  }
  if (isWithin(repo.mainCheckout, target)) {
    throw new WorktreeRefusal(
      `target ${target} lies inside the main checkout ${repo.mainCheckout}; choose a path outside it`,
      "target_inside_checkout",
      { target, mainCheckout: repo.mainCheckout },
    );
  }
  // A target inside another working tree of the repository would nest one
  // checkout in another: the linked worktree `--repo` was pointed at, or
  // any registered worktree whose directory still exists.
  const others = [
    repo.repoRoot,
    ...repo.worktrees.filter((w) => !w.prunable).map((w) => w.path),
  ];
  for (const other of others) {
    if (isWithin(repo.mainCheckout, other)) continue;
    if (isWithin(other, target)) {
      throw new WorktreeRefusal(
        `target ${target} lies inside the worktree ${other}; choose a path outside every working tree of the repository`,
        "target_inside_worktree",
        { target, worktree: other },
      );
    }
  }
  let exists = true;
  try {
    fs.lstatSync(target);
  } catch {
    exists = false;
  }
  if (exists) {
    throw new WorktreeRefusal(
      `target ${target} already exists`,
      "target_exists",
      { target },
    );
  }
  return target;
}

function fetchOrigin(
  repo: RepoContext,
  warnings: string[],
): CreateWorktreeResult["fetch"] {
  const remote = gitText(repo.mainCheckout, ["remote", "get-url", "origin"]);
  if (remote === undefined) {
    const reason = "the repository has no origin remote";
    warnings.push(`fetch skipped: ${reason}`);
    return { status: "skipped", reason };
  }
  const r = git(
    repo.mainCheckout,
    [
      "fetch",
      "--quiet",
      "--no-recurse-submodules",
      "--no-prune-tags",
      "origin",
    ],
    { boundMs: FETCH_TIMEOUT_MS, onTimeout: "report" },
  );
  if (r.error !== undefined || r.status !== 0) {
    throw new WorktreeRefusal(
      `git fetch origin failed: ${gitFailure(r)}. Pass --no-fetch to branch from the refs as they are.`,
      "fetch_failed",
    );
  }
  return { status: "fetched" };
}

function resolveBase(
  options: CreateWorktreeOptions,
  repo: RepoContext,
): CreateWorktreeResult["base"] {
  if (options.base !== undefined) {
    const sha = options.base.startsWith("-")
      ? undefined
      : commitSha(repo.mainCheckout, options.base);
    if (sha === undefined) {
      throw new WorktreeRefusal(
        `--base ${options.base} does not name a commit in ${repo.mainCheckout}`,
        "base_not_found",
        { base: options.base },
      );
    }
    return { ref: options.base, sha, source: "flag" };
  }
  const found = resolveDefaultBase(repo.mainCheckout);
  if (found === undefined) {
    throw new WorktreeRefusal(
      "cannot tell the default branch: origin/HEAD is not set or not usable (it must name a plain remote-tracking branch of origin), and neither origin/main nor origin/master is one; pass --base <rev>",
      "default_branch_unresolved",
    );
  }
  const sha = commitSha(repo.mainCheckout, found.ref);
  if (sha === undefined) {
    throw new WorktreeRefusal(
      `the default base ${found.ref} does not resolve to a commit; pass --base <rev>`,
      "default_branch_unresolved",
    );
  }
  return { ref: found.ref, sha, source: "default", detail: found.source };
}

/** Test seams: `afterPrecheck` runs between the first look at `.ai` and
 * the create, `afterRecheck` between the second look and the check of its real
 * path. */
export interface PointerHooks {
  afterPrecheck?: () => void;
  afterRecheck?: () => void;
}

/**
 * Writes `.ai/run` in the new worktree. `.ai` is looked at before it is
 * created and again after, because a link planted in between would
 * otherwise carry the write out of the worktree: the second look needs
 * a directory that is not a link, and its real path must then be the
 * worktree's own `.ai` (a swap can land between those two calls). The
 * pointer itself is created with `O_EXCL | O_NOFOLLOW` and mode `0600`.
 * Node has no `openat`, so a swap of `.ai` between the real-path check
 * and that create is not stopped; the window is the time between two
 * system calls.
 */
export function writePointer(
  worktree: string,
  runDir: string | undefined,
  hooks: PointerHooks = {},
): CreateWorktreeResult["pointer"] {
  if (runDir === undefined) return { status: "not_requested" };
  const rel = ".ai/run";
  const file = path.join(worktree, rel);
  const ignored = isIgnored(worktree, rel, REPORT_TIMEOUT);
  if (ignored !== true) {
    return {
      status: "skipped",
      path: file,
      reason:
        ignored === false
          ? `${rel} is not ignored in the new worktree; add it to .gitignore, then write the pointer by hand`
          : `git could not tell whether ${rel} is ignored`,
    };
  }
  try {
    const aiDir = path.join(worktree, ".ai");
    for (const p of [aiDir, file]) {
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(p);
      } catch {
        st = undefined;
      }
      if (st?.isSymbolicLink()) {
        return {
          status: "skipped",
          path: file,
          reason: `${path.relative(worktree, p)} is a symbolic link; not writing through it`,
        };
      }
      if (st !== undefined && p === file) {
        return {
          status: "skipped",
          path: file,
          reason: `${rel} already exists in the new worktree`,
        };
      }
    }
    hooks.afterPrecheck?.();
    fs.mkdirSync(aiDir, { recursive: true });
    const aiStat = fs.lstatSync(aiDir);
    if (aiStat.isSymbolicLink() || !aiStat.isDirectory()) {
      return {
        status: "skipped",
        path: file,
        reason: `.ai ${aiStat.isSymbolicLink() ? "became a symbolic link" : "is not a directory"}; not writing through it`,
      };
    }
    hooks.afterRecheck?.();
    const realWorktree = fs.realpathSync(worktree);
    const realAi = fs.realpathSync(aiDir);
    if (realAi !== path.join(realWorktree, ".ai")) {
      return {
        status: "skipped",
        path: file,
        reason: `.ai resolves outside the new worktree (${realAi}); not writing through it`,
      };
    }
    const fd = fs.openSync(
      file,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, `${runDir}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return { status: "written", path: file, target: runDir };
  } catch (err) {
    return {
      status: "skipped",
      path: file,
      reason: `cannot write ${rel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function lstatOrUndefined(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

function makeLinks(
  rels: readonly string[],
  repo: RepoContext,
  worktree: string,
  warnings: string[],
): Omit<CreateWorktreeResult["links"], "manifest"> & {
  identities: Map<string, LinkIdentity>;
} {
  const identities = new Map<string, LinkIdentity>();
  const made: MadeLink[] = [];
  const skipped: SkippedLink[] = [];
  for (const rel of rels) {
    const source = path.join(repo.mainCheckout, rel);
    const dest = path.join(worktree, rel);
    if (lstatOrUndefined(source) === undefined) {
      skipped.push({
        path: rel,
        reason: "source_missing",
        detail: `${source} does not exist in the main checkout`,
      });
      continue;
    }
    // A parent that is a symbolic link would send the new link (and the
    // directories made for it) through to wherever that link points, most
    // likely the main checkout. Walk the existing part of the parent chain.
    let blocked: SkippedLink | undefined;
    let cursor = worktree;
    for (const segment of path.posix.dirname(rel).split("/")) {
      if (segment === ".") break;
      cursor = path.join(cursor, segment);
      const st = lstatOrUndefined(cursor);
      if (st === undefined) break;
      if (st.isSymbolicLink()) {
        blocked = {
          path: rel,
          reason: "parent_is_symlink",
          detail: `${path.relative(worktree, cursor)} is a symbolic link; not linking through it`,
        };
        break;
      }
      if (!st.isDirectory()) {
        blocked = {
          path: rel,
          reason: "parent_not_directory",
          detail: `${path.relative(worktree, cursor)} is not a directory`,
        };
        break;
      }
    }
    if (blocked !== undefined) {
      skipped.push(blocked);
      continue;
    }
    if (lstatOrUndefined(dest) !== undefined) {
      skipped.push({
        path: rel,
        reason: "destination_exists",
        detail: `${rel} already exists in the new worktree (a tracked path?)`,
      });
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.symlinkSync(source, dest);
    } catch (err) {
      skipped.push({
        path: rel,
        reason: "link_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    // Asked after the link exists: git judges a symbolic link as a file,
    // so a directory-only pattern such as `vendor/` does not cover it.
    let exclude: MadeLink["exclude"] = "already_ignored";
    if (isIgnored(worktree, rel, REPORT_TIMEOUT) !== true) {
      try {
        addToExclude(repo.commonDir, excludePatternFor(rel));
        exclude = "added";
      } catch (err) {
        exclude = "failed";
        warnings.push(
          `could not add ${rel} to ${path.join(repo.commonDir, "info", "exclude")}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    made.push({ path: rel, target: source, exclude });
    // What the link reaches now, as the operator sees it; the manifest
    // keeps it so a later swap behind the same path is noticed.
    const identity = captureLinkIdentity(dest);
    if (identity !== undefined) identities.set(rel, identity);
  }
  return { made, skipped, identities };
}

/**
 * Records the links just made in the new worktree's git administration
 * directory (never in the working tree), so `probe` run in that worktree
 * can tell them from repository content. Nothing is written when no link
 * was made. A failure is a warning, not a refusal: the worktree and its
 * links exist either way.
 */
function recordLinks(
  made: readonly MadeLink[],
  identities: ReadonlyMap<string, LinkIdentity>,
  worktree: string,
  toolVersion: string,
  warnings: string[],
): LinkManifestReport {
  if (made.length === 0) return { status: "not_needed" };
  const createdAt = new Date().toISOString();
  const recordable: ManifestLink[] = [];
  const unresolved: { path: string; reason: string }[] = [];
  for (const l of made) {
    const identity = identities.get(l.path);
    if (identity === undefined) {
      // A link that does not resolve is not a `--link` source either:
      // probe refuses a source that is missing, so the remedy is to
      // create the target first.
      unresolved.push({
        path: l.path,
        reason:
          "its target does not resolve; create the target in the main checkout, then pass --link",
      });
    } else {
      recordable.push({
        path: l.path,
        target: l.target,
        createdAt,
        ...identity,
      });
    }
  }
  if (recordable.length === 0) {
    const reason = "no link resolves to its target";
    warnings.push(
      `could not record the links for probe: ${reason}; create the targets in the main checkout, then pass --link to probe`,
    );
    return {
      status: "failed",
      reason,
      ...(unresolved.length > 0 ? { unresolved } : {}),
    };
  }
  const written = writeLinkManifest(
    worktree,
    recordable,
    toolVersion,
    effectiveBoundMs(GIT_BOUND_MS),
  );
  if (written.status === "written") {
    const unrecorded = [...unresolved, ...written.unrecorded];
    if (unrecorded.length > 0) {
      // A path the manifest cannot hold is linked with `--link`; a link
      // whose target is missing is not (see `unresolved` above).
      const described = [
        ...unresolved.map((u) => `${u.path} (${u.reason})`),
        ...written.unrecorded.map(
          (u) => `${u.path} (${u.reason}; pass --link to probe)`,
        ),
      ];
      warnings.push(`not recorded for probe: ${described.join(", ")}`);
    }
    return {
      status: "written",
      path: written.path,
      ...(unrecorded.length > 0 ? { unrecorded } : {}),
    };
  }
  // The links left out are of two kinds with different remedies: a
  // dangling one needs its target created first, the others `--link`.
  // `recordable` is never empty here: that case returned above.
  const parts = [
    `could not record the links for probe: ${written.reason}`,
    `pass --link to probe to link ${recordable.map((l) => l.path).join(", ")}`,
  ];
  if (unresolved.length > 0) {
    parts.push(
      `${unresolved.map((u) => u.path).join(", ")} ${unresolved.length === 1 ? "does" : "do"} not resolve to a target: create the target in the main checkout first, then pass --link`,
    );
  }
  warnings.push(parts.join("; "));
  return {
    status: "failed",
    ...(written.path !== undefined ? { path: written.path } : {}),
    reason: written.reason,
    ...(unresolved.length > 0 ? { unresolved } : {}),
  };
}

/** What became of the branch `git worktree add -b` created, once the add
 * failed. Only `removed` deletes anything. */
export type BranchDiscard =
  /** Nothing of this call's to remove: the branch existed before the add,
   * or the add left none. */
  | { outcome: "kept" }
  | { outcome: "removed" }
  /** The target is a live registered worktree: the add got as far as
   * creating it (a failing post-checkout hook does that). `branch` is what
   * it is on now (undefined when its HEAD is detached), which a hook may
   * have changed. */
  | { outcome: "worktree_exists"; worktree: string; branch: string | undefined }
  /** Another worktree has the branch checked out (a concurrent create of the
   * same branch, say). */
  | { outcome: "checked_out"; worktree: string }
  /** The worktree THIS add created at the target still holds the branch,
   * but git lists its registration as prunable: a failing post-checkout
   * hook broke it on the way out (deleting its `.git`, say). `description`
   * is `describePrunable`'s wording for it. */
  | {
      outcome: "prunable_at_target";
      worktree: string;
      description: string;
    }
  /** The branch no longer points at the commit the add started it at. */
  | { outcome: "moved" }
  /** The worktree list could not be read, so use of the branch is unknown. */
  | { outcome: "unchecked"; reason: string }
  /** git refused the delete for a reason other than a moved branch. */
  | { outcome: "failed"; reason: string };

/**
 * Takes back the branch `git worktree add -b` created before it failed.
 * Only a branch this call made, and nothing is using, is touched: one that
 * existed before the add (`existedBefore`) is never deleted; neither is one
 * that any worktree has checked out (read again here, since `git worktree
 * add` also exits non-zero when a post-checkout hook fails after the
 * worktree exists, and a concurrent create may have won the branch), the
 * `target` included; nor one that has moved off the commit the add started
 * it at (`expectedSha`), since the delete is conditional on that value.
 */
export function discardCreatedBranch(
  cwd: string,
  branch: string,
  existedBefore: boolean,
  expectedSha: string,
  target?: string,
): BranchDiscard {
  if (existedBefore || !branchExists(cwd, branch)) return { outcome: "kept" };
  const listing = git(cwd, ["worktree", "list", "--porcelain"], REPORT_TIMEOUT);
  if (listing.error !== undefined || listing.status !== 0) {
    return { outcome: "unchecked", reason: gitFailure(listing) };
  }
  const entries = parseWorktreeList(listing.stdout);
  if (target !== undefined) {
    // Only a live registration was made by this add: resolveTarget refuses
    // a target that exists, and a prunable entry (its directory deleted,
    // not yet pruned) is an old registration that makes git refuse the add
    // before any worktree exists. A prunable entry that survived the add
    // (a failing post-checkout hook broke the new worktree) is this call's
    // own and is told by the holder check below.
    const made = entries.find((e) => samePath(e.path, target) && !e.prunable);
    if (made !== undefined) {
      return {
        outcome: "worktree_exists",
        worktree: made.path,
        branch: made.branch,
      };
    }
  }
  const holder = entries.find((e) => e.branch === branch);
  if (holder !== undefined) {
    if (
      target !== undefined &&
      holder.prunable &&
      samePath(holder.path, target)
    ) {
      // The holder is the registration this add made, broken after the
      // checkout (a failing post-checkout hook that deleted the new
      // worktree's `.git` leaves exactly this: the entry, now prunable,
      // still names the branch). It is not a concurrent create, and the
      // branch next to it is none of this call's to delete.
      return {
        outcome: "prunable_at_target",
        worktree: holder.path,
        description: describePrunable(holder),
      };
    }
    return { outcome: "checked_out", worktree: holder.path };
  }
  const ref = `refs/heads/${branch}`;
  const r = git(cwd, ["update-ref", "-d", ref, expectedSha]);
  if (r.error === undefined && r.status === 0) return { outcome: "removed" };
  // The delete is conditional on the start commit, so a branch that moved
  // fails it; reading the branch again tells that from a real git error.
  const now = commitSha(cwd, ref);
  if (now === undefined) return { outcome: "kept" };
  if (now !== expectedSha) return { outcome: "moved" };
  return { outcome: "failed", reason: gitFailure(r) };
}

/** The sentence that closes a `worktree_add_failed` message and says what
 * was done about the branch. */
export function describeDiscard(
  d: BranchDiscard,
  branch: string,
  target: string,
): string {
  switch (d.outcome) {
    case "kept":
      return "";
    case "removed":
      return `. The branch ${branch} that this call had created was removed again`;
    case "worktree_exists": {
      const fix = `Fix the cause and use the worktree, or remove it with \`git worktree remove ${target}\` first`;
      if (d.branch === branch) {
        return `. The worktree ${d.worktree} was created and has the branch ${branch} checked out; git failed after that (most likely a post-checkout hook, whose output is above), so the worktree and the branch were kept. ${fix}`;
      }
      const now =
        d.branch === undefined ? "a detached HEAD" : `the branch ${d.branch}`;
      return `. The worktree ${d.worktree} was created, but it is on ${now} and not on the branch ${branch}; git failed after that (most likely a post-checkout hook, whose output is above), so the worktree and the branch ${branch} were kept. ${fix}`;
    }
    case "checked_out":
      return `. The branch ${branch} is checked out in ${d.worktree} (a concurrent create of the same branch, say), so it was kept`;
    case "prunable_at_target":
      // `describePrunable` gives the `git worktree prune` advice itself for
      // a directory that still exists; a gone one needs it here.
      return `. The worktree ${d.worktree} was created, but git now lists it as prunable: ${d.description}; the branch ${branch} was kept${
        d.description.includes("git worktree prune")
          ? ""
          : "; run `git worktree prune` in the repository to drop the registration"
      }`;
    case "moved":
      return `. The branch ${branch} was kept: it no longer points at the commit this call created it at, so it may hold commits; inspect it before deleting it`;
    case "unchecked":
      return `. The branch ${branch} that this call created was kept because the list of worktrees could not be read (${d.reason}); check \`git worktree list\` and delete the branch only if no worktree uses it and it holds no work`;
    case "failed":
      return `. The branch ${branch} that this call created could not be removed (${d.reason}); check \`git worktree list\` and \`git branch --list ${branch}\`, and delete it with \`git branch -D ${branch}\` only if nothing uses it and it holds no work`;
  }
}

async function runStep(
  kind: "setup" | "smoke",
  command: string,
  worktree: string,
  options: CreateWorktreeOptions,
): Promise<ExecResult> {
  const execFn: ExecLike = options.execFn ?? execCommand;
  return execFn(command, {
    cwd: worktree,
    env: withoutRepoSelectionEnv(),
    logDir: options.logDir,
    logFileName: `worktree-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`,
    signal: options.signal,
  });
}

/**
 * Creates a linked worktree on a new branch, off a base the main checkout
 * is never moved to. Every check that can refuse runs before the first
 * change (the one exception is the fetch, which only updates remote
 * tracking refs); a SIGINT or SIGTERM that arrived during them is given
 * its chance to stop the command before the fetch and again before the add
 * (`stopIfInterrupted`). Once the worktree exists, a step that does not work
 * (a pointer that cannot be written, a link whose source is missing, a
 * failed `--setup`) is reported in the result instead of undoing the
 * worktree.
 *
 * The main checkout's HEAD, index, working tree and stash are never
 * touched: git is asked to add the worktree with `-C <main checkout>`
 * and the new branch starts from a ref, which `worktree add` resolves
 * without checking anything out there. Nothing here runs `git stash`.
 */
export async function createWorktree(
  options: CreateWorktreeOptions,
): Promise<CreateWorktreeResult> {
  if (options.path !== undefined && options.root !== undefined) {
    throw new WorktreeRefusal(
      "--path and --root are alternatives; give one",
      "path_and_root_conflict",
    );
  }
  if (options.passRegex !== undefined && options.smoke === undefined) {
    throw new WorktreeRefusal(
      "--pass-regex needs --smoke: it is the readiness predicate of the smoke command",
      "option_invalid",
    );
  }
  for (const [flag, value] of [
    ["--setup", options.setup],
    ["--smoke", options.smoke],
  ] as const) {
    if (value !== undefined && value.trim().length === 0) {
      throw new WorktreeRefusal(`${flag} needs a command`, "option_invalid");
    }
  }

  const repoPath = path.resolve(options.cwd, options.repo ?? ".");
  const repo = resolveRepo(repoPath);
  validateBranch(repo, options.branch);
  const target = resolveTarget(options, repo);
  let runDir: string | undefined;
  if (options.run !== undefined) {
    runDir = path.resolve(options.cwd, options.run);
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(runDir);
    } catch {
      st = undefined;
    }
    if (st === undefined || !st.isDirectory()) {
      throw new WorktreeRefusal(
        `--run ${runDir} is not an existing directory`,
        "run_dir_missing",
        { run: runDir },
      );
    }
  }
  const linkRels = collectLinks(options, repo);

  // The checks above only read. A SIGINT or SIGTERM that arrived while they
  // ran is handled here, before the fetch, and once more before the add,
  // after the fetch and the base lookup.
  const interrupted = `worktree create was interrupted (SIGINT or SIGTERM) before it created anything; neither a worktree nor the branch ${options.branch} was made`;
  await stopIfInterrupted(options.signal, interrupted);

  const warnings: string[] = [];
  const fetchReport: CreateWorktreeResult["fetch"] =
    options.fetch === false
      ? { status: "skipped", reason: "--no-fetch" }
      : fetchOrigin(repo, warnings);
  const base = resolveBase(options, repo);
  await stopIfInterrupted(options.signal, interrupted);

  // `--no-track` is what keeps a branch started from `origin/<default>`
  // from inheriting that branch as its upstream, where a bare `git push`
  // would then aim at the default branch. The start point stays a ref
  // name (not its sha) because only a ref can be tracked.
  // Whether this call is the one that makes the branch: only then may it
  // take the branch away again when the add fails.
  const branchExistedBefore = branchExists(repo.mainCheckout, options.branch);
  const added = git(
    repo.mainCheckout,
    [
      "worktree",
      "add",
      "--no-track",
      "-b",
      options.branch,
      "--",
      target,
      base.ref,
    ],
    { boundMs: GIT_WALK_BOUND_MS, onTimeout: "report" },
  );
  if (added.error !== undefined || added.status !== 0) {
    // A timed-out add is left as it is: the message below tells the
    // operator to inspect it.
    const discarded: BranchDiscard =
      added.timedOut === true
        ? { outcome: "kept" }
        : discardCreatedBranch(
            repo.mainCheckout,
            options.branch,
            branchExistedBefore,
            base.sha,
            target,
          );
    throw new WorktreeRefusal(
      `git worktree add failed: ${gitFailure(added)}${
        added.timedOut === true
          ? `. It was stopped part way, so ${target} and the branch ${options.branch} may exist in part, and a lock file may remain; check \`git worktree list\` and run \`git worktree prune\` before trying again`
          : describeDiscard(discarded, options.branch, target)
      }`,
      "worktree_add_failed",
      { target },
    );
  }

  // From here on the worktree exists: nothing refuses any more, and a git
  // call that does not finish is a warning and a value that says so.
  const headRun = git(target, ["rev-parse", "HEAD"], REPORT_TIMEOUT);
  const headText =
    headRun.error === undefined && headRun.status === 0
      ? headRun.stdout.trim()
      : "";
  if (headRun.timedOut === true) {
    warnings.push(
      `could not read HEAD of the new worktree: ${gitFailure(headRun)}; head is reported as ${base.sha}`,
    );
  }
  const head = headText.length > 0 ? headText : base.sha;
  if (head !== base.sha) {
    warnings.push(
      `the new worktree is at ${head}, not at the ${base.sha} that ${base.ref} resolved to a moment earlier; the ref moved while the worktree was being created`,
    );
  }
  const upstreamRun = git(
    target,
    [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      `${options.branch}@{upstream}`,
    ],
    REPORT_TIMEOUT,
  );
  if (upstreamRun.timedOut === true) {
    warnings.push(
      `could not tell whether branch ${options.branch} tracks an upstream: ${gitFailure(upstreamRun)}; run \`git branch --unset-upstream\` in the worktree before pushing if it does`,
    );
  }
  const upstreamText =
    upstreamRun.error === undefined && upstreamRun.status === 0
      ? upstreamRun.stdout.trim()
      : "";
  const upstream = upstreamText.length > 0 ? upstreamText : null;
  if (upstream !== null) {
    warnings.push(
      `branch ${options.branch} tracks ${upstream}; run \`git branch --unset-upstream\` in the worktree before pushing`,
    );
  }

  const pointer = writePointer(target, runDir);
  const madeLinks = makeLinks(linkRels, repo, target, warnings);
  const manifest = recordLinks(
    madeLinks.made,
    madeLinks.identities,
    target,
    options.toolVersion ?? "unknown",
    warnings,
  );
  const links = {
    made: madeLinks.made,
    skipped: madeLinks.skipped,
    manifest,
  };

  let setup: StepReport = { status: "not_requested" };
  let setupFailed = false;
  if (options.setup !== undefined) {
    const run = await runStep("setup", options.setup, target, options);
    setupFailed = run.exitCode !== 0 || run.timedOut || run.aborted;
    setup = {
      status: setupFailed ? "failed" : "ok",
      command: options.setup,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      logPath: run.logPath,
      ...(setupFailed
        ? {
            reason: run.aborted
              ? "the setup command was aborted"
              : run.timedOut
                ? "the setup command timed out"
                : run.exitCode === null
                  ? "the setup command was killed before it reported an exit code"
                  : `the setup command exited with code ${String(run.exitCode)}`,
            outputTail: tailOf(run),
          }
        : {}),
    };
  }

  let smoke: StepReport = { status: "not_requested" };
  if (options.smoke !== undefined) {
    if (setupFailed) {
      smoke = {
        status: "not_run",
        command: options.smoke,
        reason: "the setup command failed, so the smoke command was not run",
      };
    } else {
      const run = await runStep("smoke", options.smoke, target, options);
      const verdict = smokeVerdict(run, options.passRegex);
      warnings.push(...verdict.warnings);
      smoke = {
        status: verdict.status,
        command: options.smoke,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        durationMs: run.durationMs,
        logPath: run.logPath,
        ...(options.passRegex !== undefined
          ? { passRegex: options.passRegex.source }
          : {}),
        ...(verdict.status === "not_ready"
          ? { reason: verdict.reason, outputTail: tailOf(run) }
          : {}),
      };
    }
  }

  const notReady = setupFailed || smoke.status === "not_ready";
  return {
    status: notReady ? "fail" : "ok",
    worktree: {
      path: target,
      branch: options.branch,
      repo: repo.name,
      mainCheckout: repo.mainCheckout,
      head,
    },
    base,
    fetch: fetchReport,
    upstream,
    runBase: `run-base[${repo.name}] = ${head}`,
    pointer,
    links,
    setup,
    smoke,
    warnings,
  };
}
