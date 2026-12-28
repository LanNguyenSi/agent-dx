import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../envelope.js";
import {
  gitChildCwd,
  gitDirArgs,
  withoutRepoSelectionEnv,
} from "../git-env.js";
import { sha256File } from "../hash.js";
import { isPidAlive, lockKey, listMarkers, type MarkerEntry } from "../lock.js";
import {
  containmentRoot,
  isPathContained,
  resolveDeepestExistingLenient,
} from "../probe/containment.js";
import {
  GIT_MIN_VERSION_WORKTREE_LIST_Z,
  GIT_MIN_VERSION_WORKTREE_SYNC,
  isScratchWorktreePath,
  isTimestampPastBound,
  liveForeignOwner,
  parseWorktreeListLines,
  parseWorktreeListZ,
  rejectsOption,
  SCRATCH_OWNER_MAX_AGE_HOURS,
  scratchOwnerPath,
} from "../probe/isolation.js";
import { DELETED_FILE_HASH } from "../probe/mutant.js";
import { defaultLogParent, legacyLogParent } from "../private-dir.js";

export interface ToolCheck {
  name: string;
  required: boolean;
  found: boolean;
  path?: string;
  version?: string;
  /** Set when the `--version` capture itself timed out, distinct from a
   *  binary that ran but printed nothing. Or set to `skipped_deadline`
   *  when the aggregate version-capture deadline (see `DoctorOptions`)
   *  was already spent by earlier tools, so this one's capture never ran
   *  at all. */
  versionCheck?: "timed_out" | "skipped_deadline";
}

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface DoctorResult {
  status: "ok" | "missing";
  tools: ToolCheck[];
  checks: DoctorCheckItem[];
  hints: string[];
  warnings: string[];
}

export interface DoctorOptions {
  required?: string[];
  optional?: string[];
  cwd?: string;
  /** Test seam: overrides process.env.PATH. */
  pathEnv?: string;
  /** Timeout (ms) for each `<bin> --version` capture, and for each
   * `python-bytecode-cache` cache-path resolution (the only other
   * per-item spawn doctor makes). */
  versionTimeoutMs?: number;
  /** Aggregate deadline (ms) across every spawn doctor makes combined
   * (the `--version` captures and the `python-bytecode-cache` check's
   * own per-target `python3` resolutions), measured from the start of
   * doctor's tool loop. Once spent, remaining tools skip their own
   * capture (`versionCheck: "skipped_deadline"`) and remaining targets
   * skip their own resolution (falling back to the co-located guess,
   * with the deadline named in that check's detail) instead of each
   * paying its own per-item timeout; findOnPath and the cache-path
   * `existsSync` (filesystem stats, not spawns) are never skipped by
   * this deadline. Defaults to 3000. */
  versionDeadlineMs?: number;
  /** Test seam: overrides the probe lock/marker directory (defaults to
   * `lock.ts`'s own `$AGENT_PRIMITIVES_LOCK_DIR` / tmpdir resolution). */
  lockDir?: string;
  /** Test seams: the temp directory and the uid that name the per-user
   * log parent the `log-dir` check looks at (default: `os.tmpdir()` and
   * the process's own uid, the same derivation the log writers use). */
  tmpdir?: () => string;
  uid?: () => number;
  /** Probe target file(s) to check for an existing CPython bytecode
   * cache (relative to `cwd` or absolute), the same `--file`/`-p`
   * targets an operator would hand `probe`. Only `.py` paths among
   * these produce the `python-bytecode-cache` check below; every other
   * extension is silently ignored (CPython's own cache never applies to
   * it). Each such target's cache path is the one `python3` itself
   * resolves (`importlib.util.cache_from_source`) when a `python3` is on
   * `PATH`, and a co-located `__pycache__` only as the fallback when it
   * cannot be asked or does not answer (absent from `PATH`, resolving
   * nothing, or doctor's aggregate spawn deadline already spent), which
   * the check's own detail names. Omitted or empty: the check is skipped
   * entirely rather than reported as passing, since "no target named" is
   * not the same claim as "no cache found for the target". */
  targets?: string[];
}

export const DEFAULT_REQUIRED = ["git", "node", "npm", "rg"];
export const DEFAULT_OPTIONAL = [
  "ast-grep",
  "jq",
  "yq",
  "fd",
  "codebase-oracle",
];

/** Alternate binary names that satisfy a requested tool name. */
const ALIASES: Record<string, string[]> = {
  "ast-grep": ["ast-grep", "sg"],
};

const GENERIC_HINTS: Record<string, string> = {
  git: "install git: https://git-scm.com/downloads",
  node: "install Node.js >= 22: https://nodejs.org/",
  npm: "npm ships with Node.js: https://nodejs.org/",
  rg: "install ripgrep: https://github.com/BurntSushi/ripgrep#installation",
  "ast-grep":
    "install ast-grep (or its `sg` binary): https://ast-grep.github.io/guide/quick-start.html",
  jq: "install jq: https://jqlang.github.io/jq/download/",
  yq: "install yq: https://github.com/mikefarah/yq#install",
  fd: "install fd: https://github.com/sharkdp/fd#installation",
  "codebase-oracle": "install codebase-oracle per your org's setup docs",
};

/** The PATH entries doctor searches: an empty or relative entry is left
 * out, so only absolute directories are searched. A lookup by name in a
 * relative entry (the empty entry included) resolves against the directory
 * doctor was started in, often the repository being checked: a `git` or
 * `python3` among that repository's files would be the one reported, and
 * then the one started. `resolveGhOnPath` in `worktree/git.ts` follows the
 * same rule for `gh`. The run counts the dropped entries and warns about
 * them once. */
function pathDirs(pathEnv: string): string[] {
  return pathEnv.split(path.delimiter).filter((dir) => path.isAbsolute(dir));
}

/** The environment for the children doctor spawns that are not git:
 * `process.env` with PATH reduced to the same absolute entries the lookup
 * uses. A `#!/usr/bin/env <name>` script resolves `<name>` through the
 * child's PATH, and an empty or relative entry there is resolved against
 * the child's current directory, where the files being checked are. When
 * no absolute entry is left PATH is dropped rather than set empty: an
 * empty PATH string means the current directory on some systems. The
 * lookup's `pathEnv` option is not consulted here, so a caller that
 * overrides it keeps the child environment it has today. */
function childEnvWithAbsolutePath(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const absolute =
    process.env.PATH === undefined ? [] : pathDirs(process.env.PATH);
  if (absolute.length > 0) {
    env.PATH = absolute.join(path.delimiter);
  } else {
    delete env.PATH;
  }
  return env;
}

/** The environment of the python3 child: `childEnvWithAbsolutePath`
 * without any `PYTHON*` variable except `PYTHONPYCACHEPREFIX`, the one the
 * cache path depends on. The others (`PYTHONPATH`, `PYTHONHOME`,
 * `PYTHONUSERBASE`) can name directories to load modules from, relative
 * ones included, and python has already loaded `sitecustomize` from there
 * and made the entries absolute before the first line of a `-c` program
 * runs. So they are left out here and not filtered inside the program. */
function python3ChildEnv(): NodeJS.ProcessEnv {
  const env = childEnvWithAbsolutePath();
  for (const name of Object.keys(env)) {
    if (name.startsWith("PYTHON") && name !== "PYTHONPYCACHEPREFIX") {
      delete env[name];
    }
  }
  return env;
}

function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(
  names: string[],
  dirs: string[],
): { path: string; matchedName: string } | undefined {
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) {
        return { path: candidate, matchedName: name };
      }
    }
  }
  return undefined;
}

/** Resolves `target`'s own CPython bytecode-cache path by asking
 * `python3` itself (`importlib.util.cache_from_source`), rather than
 * assuming a co-located `__pycache__`: a host whose `python3` redirects
 * `sys.pycache_prefix` elsewhere by default (macOS's own system
 * `python3`, or any host with `PYTHONPYCACHEPREFIX` already set) still
 * resolves to the SAME path that host's own unoverridden invocations
 * actually use. Returns `undefined` on any failure (a non-zero exit, no
 * stdout, or the spawn itself throwing/timing out) so the caller can
 * fall back to the co-located guess for that one target instead of
 * reporting "no cache" on a resolver failure.
 *
 * The answer is always absolute, and always about the directory the
 * caller named: the target is resolved against the REAL `cwd` before
 * `python3` is asked, and the reply is resolved against that same real
 * directory. `cache_from_source` is a pure string transform on the path
 * handed to it, and it has two shapes, each of which needs one half of
 * that:
 *
 * - With no cache prefix set (the ordinary case everywhere but a host
 *   like macOS's system `python3`, which redirects `sys.pycache_prefix`
 *   by default), a relative `pkg/mod.py` comes back as the equally
 *   relative `pkg/__pycache__/mod.cpython-3X.pyc`. Checked with
 *   `fs.existsSync`, that would be read against THIS process's own cwd
 *   rather than the `cwd` the caller named (`-C`, or a library caller's
 *   `cwd` option): a cache reported that is not the target's, or none
 *   reported where the target has one.
 * - With a prefix set, the answer is absolute either way, but the
 *   prefix is joined with the source's own directory, which for a
 *   relative source is `os.getcwd()` and therefore always the REAL
 *   path. Asking about an unresolved absolute spelling of a directory
 *   reached through a symlink (`/var -> /private/var` on macOS, the
 *   shape every `mkdtemp` path has there) answers a directory under the
 *   prefix that the interpreter's own imports never write to.
 *
 * The real directory is resolved ONCE by the check itself
 * (`realDirOf`) and handed in, not worked out here: the co-located
 * guess this falls back to needs the same directory, and a detail line
 * that named one branch's answer under `/private/var` and the other's
 * under `/var` would be reporting two spellings of one directory as if
 * they were different places. */
function resolvePyCacheTarget(
  python3Path: string,
  realCwd: string,
  target: string,
  timeoutMs: number,
): string | undefined {
  let result;
  try {
    result = spawnSync(
      python3Path,
      [
        "-c",
        // `python3ChildEnv` keeps the environment from naming module
        // directories; what is left is the empty first entry `-c` itself
        // adds to `sys.path`, the child's current directory. `sys` is
        // built in, so the entry is dropped before `importlib` is
        // imported and the interpreter's own package is the one found.
        "import sys; sys.path[:] = [p for p in sys.path if p != '']; import importlib.util; print(importlib.util.cache_from_source(sys.argv[1]))",
        path.resolve(realCwd, target),
      ],
      {
        cwd: realCwd,
        timeout: timeoutMs,
        encoding: "utf8",
        env: python3ChildEnv(),
      },
    );
  } catch {
    return undefined;
  }
  if (result.status !== 0) return undefined;
  const resolved = result.stdout?.trim();
  return resolved ? path.resolve(realCwd, resolved) : undefined;
}

/** The co-located guess `python-bytecode-cache` falls back to when
 * `python3` is not on PATH, or failed to resolve one specific target: a
 * plain `__pycache__` directory next to the target, the same check this
 * package shipped before real resolution existed. Takes the same real
 * directory `resolvePyCacheTarget` is given, so both branches of the
 * check report one spelling of it. */
function coLocatedPycacheDir(realCwd: string, target: string): string {
  return path.join(path.dirname(path.resolve(realCwd, target)), "__pycache__");
}

/** `dir` with every symlink resolved, or `dir` itself when it cannot be
 * resolved (a directory that does not exist: the CLI rejects that up
 * front for `-C`, but a library caller can still pass one, and a
 * check's own detail is not the place to raise it).
 *
 * The one place the `python-bytecode-cache` check turns a caller's
 * directory into a real one. `cache_from_source` joins the cache prefix
 * with the source's own directory, and for a relative source that
 * directory is `os.getcwd()`, which is always real, so asking about an
 * unresolved spelling of a directory reached through a symlink
 * (`/var -> /private/var` on macOS, the shape every `mkdtemp` path has
 * there) names a cache file the interpreter's own imports never write.
 * The co-located guess is resolved the same way for the reason on
 * `coLocatedPycacheDir`. */
function realDirOf(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

interface VersionCapture {
  version?: string;
  timedOut: boolean;
}

function captureVersion(binPath: string, timeoutMs: number): VersionCapture {
  let result;
  try {
    result = spawnSync(binPath, ["--version"], {
      timeout: timeoutMs,
      encoding: "utf8",
      env: childEnvWithAbsolutePath(),
    });
  } catch {
    return { timedOut: false };
  }
  const timedOutError =
    result.error !== undefined &&
    (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  if (timedOutError || result.signal) {
    return { timedOut: true };
  }
  const out = (result.stdout || result.stderr || "").trim();
  if (!out) return { timedOut: false };
  return { version: out.split("\n")[0]?.trim(), timedOut: false };
}

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

/** The numeric version in a `git --version` line (`git version 2.36.1`,
 * `git version 2.50.1 (Apple Git-155)`), or undefined when the line
 * does not carry one. Exported for the tests. */
export function parseGitVersion(line: string): GitVersion | undefined {
  const m = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(line.trim());
  if (m === null) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] === undefined ? 0 : Number(m[3]),
  };
}

/** True when `version` is older than the `major.minor` in `minimum`
 * (a patch level never decides). */
function isGitOlderThan(version: GitVersion, minimum: string): boolean {
  const [major, minor] = minimum.split(".").map(Number);
  return (
    version.major < major || (version.major === major && version.minor < minor)
  );
}

/** The `git-version` check: git's version against what `probe -i
 * worktree` relies on (see the two minimums in `isolation.ts`). `ok`
 * only for a version at or above `GIT_MIN_VERSION_WORKTREE_LIST_Z`;
 * every other state names what the probe does on this git. Exported for
 * the tests. */
export function gitVersionCheck(
  gitPath: string | undefined,
  versionLine: string | undefined,
): DoctorCheckItem {
  const needs = `probe -i worktree needs git ${GIT_MIN_VERSION_WORKTREE_SYNC} or newer`;
  if (gitPath === undefined) {
    return {
      name: "git-version",
      ok: false,
      detail: `git not found on PATH; ${needs}`,
    };
  }
  const version =
    versionLine === undefined ? undefined : parseGitVersion(versionLine);
  if (version === undefined) {
    return {
      name: "git-version",
      ok: false,
      detail:
        `could not determine the version of git at ${gitPath}` +
        (versionLine === undefined ? "" : ` from "${versionLine}"`) +
        `; ${needs}`,
    };
  }
  const v = `${version.major}.${version.minor}.${version.patch}`;
  if (isGitOlderThan(version, GIT_MIN_VERSION_WORKTREE_SYNC)) {
    return {
      name: "git-version",
      ok: false,
      detail:
        `git ${v} at ${gitPath} is older than ${GIT_MIN_VERSION_WORKTREE_SYNC}: ` +
        `probe -i worktree cannot sync the working tree on it (git apply ` +
        `--allow-empty is unavailable) and reports worktree_sync_failed; ` +
        `use -i inplace; below ${GIT_MIN_VERSION_WORKTREE_LIST_Z} the worktree ` +
        `listing also falls back to the newline-separated form`,
    };
  }
  if (isGitOlderThan(version, GIT_MIN_VERSION_WORKTREE_LIST_Z)) {
    return {
      name: "git-version",
      ok: false,
      detail:
        `git ${v} at ${gitPath} is older than ${GIT_MIN_VERSION_WORKTREE_LIST_Z}: ` +
        `git worktree list --porcelain -z is unavailable, so the worktree ` +
        `listing falls back to the newline-separated form, and a worktree ` +
        `path containing a newline is then reported as unparseable`,
    };
  }
  return {
    name: "git-version",
    ok: true,
    detail: `git ${v} at ${gitPath} meets the ${GIT_MIN_VERSION_WORKTREE_LIST_Z} minimum for probe -i worktree`,
  };
}

/** Names that must be a plain binary basename, never a path segment,
 * so a `-r`/`-o` entry can never escape PATH via `../` traversal. */
function assertPlainBinaryName(name: string, flag: string): void {
  if (name === "." || name === ".." || path.basename(name) !== name) {
    throw new UsageError(
      `${flag}: not a plain binary name (must not contain a path separator or be "." / ".."): "${name}"`,
    );
  }
}

function checkTool(
  name: string,
  required: boolean,
  dirs: string[],
  versionTimeoutMs: number,
  aggregateDeadline: number,
): { tool: ToolCheck; warning?: string; skippedDeadline: boolean } {
  const names = ALIASES[name] ?? [name];
  const hit = findOnPath(names, dirs);
  if (!hit) {
    return { tool: { name, required, found: false }, skippedDeadline: false };
  }
  if (Date.now() >= aggregateDeadline) {
    return {
      tool: {
        name,
        required,
        found: true,
        path: hit.path,
        versionCheck: "skipped_deadline",
      },
      skippedDeadline: true,
    };
  }
  const capture = captureVersion(hit.path, versionTimeoutMs);
  if (capture.timedOut) {
    return {
      tool: {
        name,
        required,
        found: true,
        path: hit.path,
        versionCheck: "timed_out",
      },
      warning: `version check timed out for ${name} (${hit.path})`,
      skippedDeadline: false,
    };
  }
  return {
    tool: {
      name,
      required,
      found: true,
      path: hit.path,
      // Set only when there is a version to report. A binary that runs but
      // prints nothing would otherwise ship `version: undefined` as an own
      // property, which JSON.stringify drops from the object but which any
      // per-property measurement over the result has to special-case.
      // Shipped results carry no undefined-valued own properties.
      ...(capture.version !== undefined ? { version: capture.version } : {}),
    },
    skippedDeadline: false,
  };
}

/**
 * Checks that a fixed list of required and optional binaries are on PATH
 * (walked directly from `process.env.PATH`, no shell involved), captures
 * each found binary's `--version`, and reports a handful of environment
 * checks useful when a probe or verify run behaves unexpectedly.
 */
export async function doctor(
  options: DoctorOptions = {},
): Promise<DoctorResult> {
  const required = options.required ?? DEFAULT_REQUIRED;
  const optional = options.optional ?? DEFAULT_OPTIONAL;
  const cwd = options.cwd ?? process.cwd();
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  const versionTimeoutMs = options.versionTimeoutMs ?? 1000;
  const versionDeadlineMs = options.versionDeadlineMs ?? 3000;
  const aggregateDeadline = Date.now() + versionDeadlineMs;
  const dirs = pathDirs(pathEnv);

  // Reject any traversal-shaped name before anything is looked up or
  // executed: a name like "../../x" must never reach findOnPath/spawnSync.
  for (const name of required) assertPlainBinaryName(name, "-r/--required");
  for (const name of optional) assertPlainBinaryName(name, "-o/--optional");

  const warnings: string[] = [];
  const ignoredPathEntries =
    pathEnv === "" ? 0 : pathEnv.split(path.delimiter).length - dirs.length;
  if (ignoredPathEntries > 0) {
    // Named once for the whole run, not once per lookup: every lookup of
    // this run used the same filtered list, so the operator needs to know
    // the rule applied, not how many names were looked up under it.
    warnings.push(
      `relative or empty PATH entries were ignored for every lookup, the python3 lookup included (${String(ignoredPathEntries)} of ${String(pathEnv.split(path.delimiter).length)} entries): only absolute PATH directories are searched, since a lookup in one of the others resolves against the directory doctor was started in, often the repository being checked, whose files would then be run`,
    );
  }
  const tools: ToolCheck[] = [];
  let skippedCount = 0;
  for (const name of required) {
    const { tool, warning, skippedDeadline } = checkTool(
      name,
      true,
      dirs,
      versionTimeoutMs,
      aggregateDeadline,
    );
    tools.push(tool);
    if (warning) warnings.push(warning);
    if (skippedDeadline) skippedCount++;
  }
  for (const name of optional) {
    const { tool, warning, skippedDeadline } = checkTool(
      name,
      false,
      dirs,
      versionTimeoutMs,
      aggregateDeadline,
    );
    tools.push(tool);
    if (warning) warnings.push(warning);
    if (skippedDeadline) skippedCount++;
  }
  if (skippedCount > 0) {
    warnings.push(
      `aggregate --version deadline (${versionDeadlineMs}ms) reached; ${skippedCount} tool(s) skipped their version capture`,
    );
  }

  const missingRequired = tools.filter((t) => t.required && !t.found);

  const checks: DoctorCheckItem[] = [];

  // git's own version, from the tool loop when git was among the tools
  // (the usual case) and from one capture of its own otherwise, so the
  // check below and the registry listing further down never depend on
  // which `-r`/`-o` lists the caller passed.
  const gitTool = tools.find((t) => t.name === "git");
  let gitPath = gitTool?.path;
  let gitVersionLine = gitTool?.version;
  if (gitTool === undefined) {
    const hit = findOnPath(["git"], dirs);
    if (hit !== undefined) {
      gitPath = hit.path;
      gitVersionLine = captureVersion(hit.path, versionTimeoutMs).version;
    }
  }
  const gitVersion = gitVersionCheck(gitPath, gitVersionLine);
  checks.push(gitVersion);
  if (!gitVersion.ok && gitPath !== undefined) {
    warnings.push(gitVersion.detail ?? "git is older than the minimum");
  }

  const nodeModulesPresent = fs.existsSync(path.join(cwd, "node_modules"));
  checks.push({
    name: "node_modules",
    ok: nodeModulesPresent,
    detail: nodeModulesPresent
      ? `node_modules present in ${cwd}`
      : `no node_modules in ${cwd}; commands that need installed dependencies will fail`,
  });

  const insideGitWorkTree = isInsideGitWorkTree(cwd);
  checks.push({
    name: "git-work-tree",
    ok: insideGitWorkTree,
    detail: insideGitWorkTree
      ? `${cwd} is inside a git work tree`
      : `${cwd} is not inside a git work tree`,
  });

  const bashMaxOutput = process.env.BASH_MAX_OUTPUT_LENGTH;
  checks.push({
    name: "BASH_MAX_OUTPUT_LENGTH",
    ok: true,
    detail: bashMaxOutput
      ? `BASH_MAX_OUTPUT_LENGTH=${bashMaxOutput}`
      : "BASH_MAX_OUTPUT_LENGTH is not set",
  });

  const srcDir = path.join(cwd, "src");
  const distDir = path.join(cwd, "dist");
  const hasSrc = fs.existsSync(srcDir);
  const hasDist = fs.existsSync(distDir);
  checks.push({
    name: "dist-next-to-src",
    ok: !hasSrc || hasDist,
    detail:
      hasSrc && !hasDist
        ? `${srcDir} exists but ${distDir} does not; a probe on this repo may need --pre to rebuild before testing`
        : hasSrc
          ? `${distDir} exists next to ${srcDir}`
          : "no src/ directory in cwd",
  });

  // Both sides go through `resolveDeepestExisting` before the comparison,
  // the same way `probe` resolves its own containment check: a marker
  // records the target under one spelling of the path and `doctor` may be
  // invoked under another (a symlinked ancestor, e.g. macOS's `/tmp` ->
  // `/private/tmp`), and comparing the two unresolved reports "no stale
  // markers" while one is sitting right there.
  const markerRoot = resolveDeepestExistingLenient(containmentRoot(cwd));
  const staleMarkers = listMarkers(options.lockDir).filter(
    (m) =>
      !isPidAlive(m.pid) &&
      isPathContained(
        markerRoot,
        resolveDeepestExistingLenient(path.resolve(m.targetPath)),
      ),
  );
  // Which of these the next `probe` would really recover is decided by
  // `isAutoRecoverable`, which applies probe's own two proofs rather
  // than the cheaper "the backup file is still there": a backup that
  // exists but no longer matches, or a target that has moved on from the
  // state the marker describes, is refused by probe, and a hint
  // promising a recovery that will just fail is worse than no hint.
  const recoverable: MarkerEntry[] = [];
  const unrecoverable: MarkerEntry[] = [];
  for (const marker of staleMarkers) {
    if (await isAutoRecoverable(marker)) recoverable.push(marker);
    else unrecoverable.push(marker);
  }
  const detailParts: string[] = [];
  if (recoverable.length > 0) {
    detailParts.push(
      `${recoverable.length} stale probe marker(s) for this repository whose ` +
        `backup still exists; run \`agent-primitives probe\` again on the ` +
        `affected file to auto-recover, or inspect the backup(s): ` +
        recoverable.map((m) => m.backupPath).join(", "),
    );
  }
  if (unrecoverable.length > 0) {
    // Each marker is named together with the backup it points at, never
    // on its own: the backup may be the only remaining copy of the
    // target's pre-mutation content (a target that is gone altogether,
    // for one), and "delete the marker file" without that path in the
    // same sentence reads like an instruction to throw it away.
    detailParts.push(
      `${unrecoverable.length} stale probe marker(s) for this repository ` +
        `that the next probe would refuse to recover (the backup is ` +
        `missing, or it no longer hashes to the pre-mutation content the ` +
        `marker records, or the target is no longer in the mutated state ` +
        `the marker describes); auto-recovery is not possible; inspect ` +
        `the marker file(s) and the backup(s) they name -- a backup that ` +
        `is still there may hold the only copy of the target's ` +
        `pre-mutation content -- then delete the marker file(s) to clear ` +
        `the report: ` +
        unrecoverable
          .map((m) => `${m.markerPath} (backup: ${m.backupPath})`)
          .join(", "),
    );
  }
  checks.push({
    name: "stale-probe-marker",
    ok: staleMarkers.length === 0,
    detail:
      staleMarkers.length === 0
        ? "no stale probe markers for this repository"
        : detailParts.join(" "),
  });

  // `worktree` probes key their in-flight marker on the repository root
  // (not on `--file`) and record the worktree's own path in it, so a
  // leftover from a SIGKILL/crash is found by looking for exactly the
  // marker file that key would produce, rather than by scanning every
  // marker's `targetPath` (a worktree directory, not a repo-contained
  // file, so `isPathContained` above would never match it). The marker
  // is not the only trail: git itself registers the worktree (locked,
  // for the duration of the checkout) before `git worktree add`
  // returns, so every registered worktree of the probe's own scratch
  // shape is a leftover too unless a live probe owns it, marker or not
  // (a marker deleted by hand, or a run that died before writing one).
  // The registry is read BEFORE the markers: a probe starting in
  // between writes its marker before its add registers anything, so a
  // live run is never reported as a leftover. A live run under another
  // lock directory has no marker here at all; its scratch directory's
  // owner record (see `liveForeignOwner`) is what keeps it out of the
  // leftovers, for as long as the record is within its bound: past
  // it the worktree is a leftover whatever the pid says, reported with
  // the command like any other. A registry that cannot be read is said
  // so in a warning, never treated as empty.
  const registry = insideGitWorkTree
    ? listScratchWorktreesSync(markerRoot, gitPath)
    : { ok: true, paths: [] as string[] };
  if (!registry.ok) {
    warnings.push(
      `git worktree list could not run for ${markerRoot} ` +
        `(${registry.detail ?? "unknown"}); a worktree a previous probe ` +
        `left registered cannot be reported (this synchronous listing has ` +
        `no gitdir-files fallback the way \`probe\`'s own async listing ` +
        `does; the next \`probe -i worktree\` run on this repository can ` +
        `still recover a leftover this way)`,
    );
  }
  const registeredScratch = registry.paths;
  const worktreeMarkerFileName = `${lockKey(markerRoot)}.marker.json`;
  const worktreeMarker = listMarkers(options.lockDir).find(
    (m) => path.basename(m.markerPath) === worktreeMarkerFileName,
  );
  // A marker's pid alone is not enough: pids recycle, and a worktree
  // marker's own `timestamp` field (written when the marker is created,
  // never the marker file's mtime) is what the SAME `isTimestampPastBound`
  // the scratch owner record uses below bounds it against, so a marker
  // whose pid happens to still resolve to *something* long after its
  // own probe ended cannot hide a leftover behind it forever.
  const markerAlive =
    worktreeMarker !== undefined &&
    isPidAlive(worktreeMarker.pid) &&
    !isTimestampPastBound(worktreeMarker.timestamp, Date.now());
  const markerTarget =
    worktreeMarker !== undefined &&
    typeof worktreeMarker.targetPath === "string"
      ? resolveDeepestExistingLenient(path.resolve(worktreeMarker.targetPath))
      : undefined;
  const manualRemove = (worktreePath: string): string =>
    `git -C ${markerRoot} worktree remove --force --force -- ${worktreePath}`;
  const worktreeProblems: string[] = [];
  // A worktree a live probe owns is never a problem for this check; each
  // becomes a hint below, since a worktree parked behind an alive pid is
  // still worth a line naming what holds it and for how long.
  const liveOwned: { path: string; pid: number; fromMarker: boolean }[] = [];
  if (worktreeMarker !== undefined && !markerAlive) {
    const markerOwner =
      markerTarget !== undefined ? liveForeignOwner(markerTarget) : undefined;
    if (markerOwner !== undefined) {
      liveOwned.push({
        path: markerTarget ?? String(worktreeMarker.targetPath),
        pid: markerOwner,
        fromMarker: true,
      });
    } else if (
      markerTarget !== undefined &&
      isScratchWorktreePath(markerTarget)
    ) {
      worktreeProblems.push(
        `a worktree probe on ${markerRoot} was interrupted; leftover worktree at ` +
          `${worktreeMarker.targetPath}; the next \`probe -i worktree\` on this ` +
          `repository recovers it automatically, or run \`${manualRemove(
            worktreeMarker.targetPath,
          )}\` manually`,
      );
    } else {
      // Never a removal command for this one: the path is not of the
      // shape the probe creates, so it is not the probe's to remove,
      // by hand or otherwise.
      worktreeProblems.push(
        `the stale worktree marker for ${markerRoot} names ` +
          `${String(worktreeMarker.targetPath)}, which is not a worktree of the ` +
          `probe's own scratch shape and is never removed automatically; ` +
          `inspect it, then delete the marker file to clear it: ` +
          `${worktreeMarker.markerPath}`,
      );
    }
  }
  for (const registeredPath of registeredScratch) {
    if (registeredPath === markerTarget && !markerAlive) {
      // Named by a marker whose probe is gone: reported above, or a hint.
      // A marker whose pid is alive proves nothing about this path (the
      // pid may have been recycled), so the path is judged below like
      // any other registered scratch worktree, by its own owner record.
      continue;
    }
    const owner = liveForeignOwner(registeredPath);
    if (owner !== undefined) {
      liveOwned.push({ path: registeredPath, pid: owner, fromMarker: false });
      continue;
    }
    worktreeProblems.push(
      `a registered worktree of the probe's own scratch shape at ` +
        `${registeredPath} has no live probe behind it; the next \`probe -i ` +
        `worktree\` on this repository removes it, or run ` +
        `\`${manualRemove(registeredPath)}\` manually`,
    );
  }
  checks.push({
    name: "stale-worktree",
    ok: worktreeProblems.length === 0,
    detail:
      worktreeProblems.length === 0
        ? "no stale worktree marker or leftover registered worktree for this repository"
        : worktreeProblems.join(" "),
  });

  // CPython validates a `__pycache__/*.pyc` by `(mtime, size)` alone, so
  // a same-length mutant probe applies can leave that pair unchanged and
  // reuse stale bytecode (see `pycache.ts`); `probe` itself now isolates
  // every `--pre`/test-command run of a Python target under a fresh
  // `PYTHONPYCACHEPREFIX` automatically (docs/non-js-test-runners.md's
  // "Python bytecode cache" section), so this check is purely
  // informational (the RESOLUTION, not a hazard the operator must act
  // on) and always reports `ok: true`: it names whatever cache already
  // exists for a given target so its presence is visible before a probe
  // run rather than only inferable after one, and so an operator running the
  // target's OWN test command directly (outside `probe`) knows that
  // cache still applies to THAT run.
  const pyTargets = (options.targets ?? []).filter((t) =>
    t.toLowerCase().endsWith(".py"),
  );
  if (pyTargets.length > 0) {
    // Looked up here directly (not through the `-o/-r` tool loop above,
    // which only checks names an operator explicitly asked for): this
    // check needs to know whether a real CPython is on PATH regardless
    // of whatever tools the caller named. When it is, every target's
    // cache path is resolved the way CPython's own import machinery
    // would (`importlib.util.cache_from_source`), since a host whose
    // `python3` redirects `sys.pycache_prefix` elsewhere (macOS's own
    // system `python3`, by default) makes a co-located `__pycache__`
    // guess wrong in both directions: a false negative (the real,
    // redirected cache the guess never looks at) and a false positive
    // (an unrelated leftover `__pycache__` nothing currently reads).
    // Absent, or when resolution itself fails for one target, this
    // falls back to that co-located guess.
    //
    // Each resolution is a `python3` spawn, so it is bound the same two
    // ways every `--version` capture above is: its own
    // `versionTimeoutMs`, and the run's ONE aggregate deadline. A
    // caller's `--target` list is unbounded in length, so without the
    // aggregate bound a long list would multiply the per-target timeout
    // into a doctor run far past the budget the deadline exists to keep
    // (the `--version` captures' own reason for having it). A target
    // reached after the deadline is spent falls back to the co-located
    // guess -- a filesystem stat, never a spawn -- and the detail names
    // the bound that put it there, so the fallback is never silent.
    const python3 = findOnPath(["python3"], dirs);
    // One spelling of the caller's directory for every target and both
    // branches below: see `realDirOf`.
    const realCwd = realDirOf(cwd);
    const hits: string[] = [];
    /** Targets checked by the co-located guess because `python3` was
     * asked and did not come back with a path. */
    const unresolved: string[] = [];
    /** Targets checked by the co-located guess because the aggregate
     * deadline was already spent when their turn came, so `python3` was
     * never asked at all. */
    const deadlineSkipped: string[] = [];
    for (const target of pyTargets) {
      let resolved: string | undefined;
      if (python3 !== undefined) {
        if (Date.now() >= aggregateDeadline) {
          deadlineSkipped.push(target);
        } else {
          resolved = resolvePyCacheTarget(
            python3.path,
            realCwd,
            target,
            versionTimeoutMs,
          );
          if (resolved === undefined) unresolved.push(target);
        }
      }
      if (resolved !== undefined) {
        if (fs.existsSync(resolved)) hits.push(`${target} (${resolved})`);
        continue;
      }
      const coLocated = coLocatedPycacheDir(realCwd, target);
      if (fs.existsSync(coLocated)) hits.push(`${target} (${coLocated})`);
    }
    // Named regardless of whether a cache was found: an operator reading
    // "no cache" (or a found path) should also know whether that came
    // from python3's own real resolution or from the co-located guess,
    // since the guess can be wrong in either direction on a host whose
    // python3 redirects its cache elsewhere (see the comment above).
    // Every target that fell back is named in exactly one clause, with
    // the reason it fell back.
    const fallbackNotes: string[] = [];
    if (python3 === undefined) {
      fallbackNotes.push(
        "python3 not found on PATH; checked only for a co-located __pycache__",
      );
    } else if (unresolved.length > 0) {
      fallbackNotes.push(
        `python3 did not resolve a cache path for ${unresolved.join(", ")}; ` +
          `checked only for a co-located __pycache__ there`,
      );
    }
    if (deadlineSkipped.length > 0) {
      fallbackNotes.push(
        `doctor's aggregate spawn deadline (${versionDeadlineMs}ms) was ` +
          `already spent, so the python3 cache-path resolution was skipped ` +
          `for ${deadlineSkipped.join(", ")}; checked only for a co-located ` +
          `__pycache__ there`,
      );
    }
    const fallbackNote =
      fallbackNotes.length > 0 ? ` (${fallbackNotes.join("; ")})` : "";
    checks.push({
      name: "python-bytecode-cache",
      ok: true,
      detail:
        (hits.length === 0
          ? `no Python bytecode cache found for the given target(s): ${pyTargets.join(", ")}`
          : `Python bytecode cache present for ${hits.join(", ")}; ` +
            `\`agent-primitives probe\` isolates every --pre/test-command ` +
            `run of a Python target under a fresh PYTHONPYCACHEPREFIX ` +
            `automatically, so this existing cache is never read or ` +
            `written by probe itself; it still applies to any OTHER ` +
            `command run against these files outside of probe`) + fallbackNote,
    });
  }

  checks.push(logDirCheck(options));

  const hints: string[] = [];
  for (const tool of missingRequired) {
    const hint = GENERIC_HINTS[tool.name];
    if (hint) hints.push(hint);
  }
  for (const live of liveOwned) {
    hints.push(
      `a live probe (pid ${String(live.pid)}) owns the scratch worktree at ` +
        `${live.path}${live.fromMarker ? ", named by this repository's worktree marker" : ""}; ` +
        `it is left alone while that process is alive and its owner record ` +
        `${scratchOwnerPath(live.path)} is within ${String(SCRATCH_OWNER_MAX_AGE_HOURS)} ` +
        `hours of the clock; past that bound the next \`probe -i worktree\` on ` +
        `this repository removes it and this check reports it as a leftover`,
    );
  }

  return {
    status: missingRequired.length === 0 ? "ok" : "missing",
    tools,
    checks,
    hints,
    warnings,
  };
}

/** The most directory entries the `log-dir` check looks at before it
 * stops and says its figures are a lower bound. */
const LOG_DIR_WALK_LIMIT = 20000;

function formatBytes(n: number): string {
  if (n < 1024) return `${String(n)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = n;
  let unit = "B";
  for (const u of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = u;
  }
  return `${value.toFixed(1)} ${unit}`;
}

interface LogDirUsage {
  runs: number;
  bytes: number;
  truncated: boolean;
  unreadable: number;
}

/** Counts the run directories directly under `parent` (`locks`, the
 * probe lock directory, is not one) and sums the size of everything below
 * them. Looks at each entry with `lstat`, so a symbolic link counts as
 * itself and is never followed; a level it cannot read is counted as
 * unreadable instead of failing. Creates nothing. */
function measureLogParent(parent: string): LogDirUsage | undefined {
  let top: fs.Dir;
  try {
    top = fs.opendirSync(parent);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    return { runs: 0, bytes: 0, truncated: false, unreadable: 1 };
  }
  const usage: LogDirUsage = {
    runs: 0,
    bytes: 0,
    truncated: false,
    unreadable: 0,
  };
  let seen = 0;
  const pending: string[] = [];
  try {
    for (let entry = top.readSync(); entry !== null; entry = top.readSync()) {
      if (seen >= LOG_DIR_WALK_LIMIT) {
        usage.truncated = true;
        return usage;
      }
      seen += 1;
      if (entry.name === "locks") continue;
      const full = path.join(parent, entry.name);
      if (entry.isDirectory()) {
        usage.runs += 1;
        pending.push(full);
      } else {
        try {
          usage.bytes += fs.lstatSync(full).size;
        } catch {
          usage.unreadable += 1;
        }
      }
    }
  } catch {
    usage.unreadable += 1;
  } finally {
    top.closeSync();
  }
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      usage.unreadable += 1;
      continue;
    }
    for (const entry of entries) {
      if (seen >= LOG_DIR_WALK_LIMIT) {
        usage.truncated = true;
        return usage;
      }
      seen += 1;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
        continue;
      }
      try {
        usage.bytes += fs.lstatSync(full).size;
      } catch {
        usage.unreadable += 1;
      }
    }
  }
  return usage;
}

function logDirCheck(options: DoctorOptions): DoctorCheckItem {
  const parent = defaultLogParent(options);
  const legacy = legacyLogParent(options);
  const legacyNote = fs.existsSync(legacy)
    ? `; ${legacy} from an earlier release still exists and this release no longer writes to it; if you own it, remove it once its logs are not needed and no earlier-release probe is running or waiting for recovery there`
    : "";
  let parentStat: fs.Stats | undefined;
  try {
    parentStat = fs.lstatSync(parent);
  } catch {
    parentStat = undefined;
  }
  if (parentStat !== undefined && !parentStat.isDirectory()) {
    return {
      name: "log-dir",
      ok: true,
      detail: `${parent} is not a directory (a symbolic link is not followed), so the log writers will refuse it; remove it or pass -l <dir>${legacyNote}`,
    };
  }
  const usage = parentStat === undefined ? undefined : measureLogParent(parent);
  if (usage === undefined) {
    return {
      name: "log-dir",
      ok: true,
      detail: `no log directory at ${parent} yet; the first command that writes logs creates it${legacyNote}`,
    };
  }
  const notes: string[] = [];
  if (usage.truncated) {
    notes.push(
      `the walk stopped after ${String(LOG_DIR_WALK_LIMIT)} entries, so the size is a lower bound`,
    );
  }
  if (usage.unreadable > 0) {
    notes.push(
      `${String(usage.unreadable)} entr${usage.unreadable === 1 ? "y" : "ies"} could not be read and ${usage.unreadable === 1 ? "is" : "are"} not counted`,
    );
  }
  const noteText = notes.length > 0 ? ` (${notes.join("; ")})` : "";
  return {
    name: "log-dir",
    ok: true,
    detail:
      `${parent} holds ${String(usage.runs)} run director${usage.runs === 1 ? "y" : "ies"}, ` +
      `${formatBytes(usage.bytes)} in total${noteText}; ` +
      `nothing is removed automatically, delete the run directories you no longer need` +
      legacyNote,
  };
}

/**
 * Whether the next `probe` on this marker's target would really recover
 * it, decided by the same proofs `probe` requires before it copies
 * anything: the target is still in the exact mutated state the marker
 * records, and the recorded backup still hashes to the pre-mutation
 * content the marker records. A target already back at that pre-mutation
 * hash counts as recoverable too: probe clears such a marker and carries
 * on. Everything else is a marker only a human can clear.
 *
 * A deletion mutant's post-mutation state is the target's ABSENCE, not
 * some content to hash, and its marker records `DELETED_FILE_HASH` in
 * place of a real digest (see that constant's own docblock). `probe`'s
 * stale-marker branch recovers exactly that shape -- no target, that
 * sentinel, a backup that still hashes to `preHash` -- by recreating
 * the file from the backup, so this reports it as recoverable rather
 * than telling an operator to delete the only marker pointing at a
 * missing file's backup. An absent target under any OTHER `mutatedHash`
 * is still a marker only a human can clear: nothing recorded says the
 * absence is what the mutant produced.
 *
 * Kept in step with `probe`'s stale-marker branch by hand; the doctor
 * tests asserting a mismatched backup is reported as unrecoverable and
 * a deletion marker as recoverable are what hold the two together.
 */
async function isAutoRecoverable(marker: MarkerEntry): Promise<boolean> {
  const targetHash = await sha256File(marker.targetPath).catch(() => undefined);
  const backupMatchesPreHash = async (): Promise<boolean> =>
    (await sha256File(marker.backupPath).catch(() => undefined)) ===
    marker.preHash;
  if (targetHash === undefined) {
    if (marker.mutatedHash !== DELETED_FILE_HASH) return false;
    return backupMatchesPreHash();
  }
  if (targetHash === marker.preHash) return true;
  if (targetHash !== marker.mutatedHash) return false;
  return backupMatchesPreHash();
}

interface ScratchWorktreeRegistry {
  /** True when a listing ran and parsed; `paths` says nothing
   * otherwise, and `detail` says why. */
  ok: boolean;
  paths: string[];
  detail?: string;
}

/** One `git worktree list --porcelain` run at `root` through `gitPath`,
 * with or without `-z`. Started the way the package's other git children
 * that name a repository are (`gitDirArgs` and `gitChildCwd`, as in
 * `verify/evidence.ts` and `worktree/git.ts`; `probe`'s own git calls are
 * not among them and keep their own gap): `root` is named by `-C` as an
 * absolute path, the child starts beside the running node binary, and the
 * environment that selects a repository (`GIT_DIR` and friends, through
 * `withoutRepoSelectionEnv`) is not passed on. Without that last part a
 * `GIT_DIR` in the calling environment (a git hook, a wrapper script, an
 * operator's own shell) would make the listing name ANOTHER repository's
 * worktrees, and `stale-worktree` would report one of those as a leftover
 * of the root it was given, removal command included. */
function runWorktreeList(
  gitPath: string,
  root: string,
  nul: boolean,
): { status: number | null; stdout: string; stderr: string; error?: string } {
  const args = ["worktree", "list", "--porcelain"];
  if (nul) args.push("-z");
  try {
    const result = spawnSync(gitPath, gitDirArgs(root, args), {
      cwd: gitChildCwd(),
      env: withoutRepoSelectionEnv(),
      timeout: 5000,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error !== undefined ? { error: result.error.message } : {}),
    };
  } catch (err) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Every registered worktree of the repository at `root` that is of the
 * probe's own scratch shape, never the main worktree and never `root`
 * itself, each through `resolveDeepestExisting`. The same two listing
 * forms `listRegisteredWorktrees` in `isolation.ts` runs, through a
 * synchronous spawn: `--porcelain -z` first, the newline-separated
 * `--porcelain` when git rejects `-z`, decided by the same
 * `rejectsOption` the probe's listing uses (the one copy of that
 * predicate). Not ok when neither form ran to a parse: this is a
 * report, and a listing that could not run is something to warn about,
 * never an empty registry.
 *
 * Deliberately WITHOUT the `gitdir-files` third source
 * `listRegisteredWorktrees` falls back to when both of those forms
 * fail: that source needs `git rev-parse --git-common-dir` (already
 * synchronous here through `runWorktreeList`-style spawns, so sharing
 * it would be straightforward) plus a synchronous directory read,
 * neither of which this function has been extended to do, so a `doctor`
 * run under a fully broken `git worktree list` still reports the
 * registry as unknown rather than recovering it the way `probe -i
 * worktree`'s own async listing now can (see the warning above, which
 * names this gap and points at `probe` as the path that still finds a
 * leftover this way). */
function listScratchWorktreesSync(
  root: string,
  gitPath: string | undefined,
): ScratchWorktreeRegistry {
  if (gitPath === undefined) {
    return { ok: false, paths: [], detail: "git not found on PATH" };
  }
  const nul = runWorktreeList(gitPath, root, true);
  let paths: string[];
  if (nul.error === undefined && nul.status === 0) {
    paths = parseWorktreeListZ(nul.stdout);
  } else if (
    nul.error === undefined &&
    rejectsOption({ exitCode: nul.status, stderr: nul.stderr })
  ) {
    const newline = runWorktreeList(gitPath, root, false);
    if (newline.error !== undefined || newline.status !== 0) {
      return {
        ok: false,
        paths: [],
        detail: `git rejected -z and git worktree list --porcelain ${
          newline.error !== undefined
            ? `did not run (${newline.error})`
            : `exited ${String(newline.status)}`
        }`,
      };
    }
    const parsed = parseWorktreeListLines(newline.stdout);
    if (!parsed.ok) {
      return {
        ok: false,
        paths: [],
        detail: `git rejected -z and the newline-separated listing could not be parsed (${parsed.detail})`,
      };
    }
    paths = parsed.paths;
  } else {
    return {
      ok: false,
      paths: [],
      detail:
        nul.error !== undefined
          ? `git worktree list --porcelain -z did not run (${nul.error})`
          : `git worktree list --porcelain -z exited ${String(nul.status)}`,
    };
  }
  const resolved = paths.map((p) =>
    resolveDeepestExistingLenient(path.resolve(p)),
  );
  const main = resolved[0];
  return {
    ok: true,
    paths: resolved.filter(
      (p) => p !== main && p !== root && isScratchWorktreePath(p),
    ),
  };
}

function isInsideGitWorkTree(startDir: string): boolean {
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    if (dir === root) return false;
    dir = path.dirname(dir);
  }
}
