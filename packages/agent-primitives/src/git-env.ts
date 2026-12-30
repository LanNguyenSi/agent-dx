import fs from "node:fs";
import path from "node:path";

/**
 * The ambient `GIT_*_PATHSPECS` switches change how git reads every
 * pathspec it is handed (glob, no-glob, case-insensitive, literal). A git
 * child that passes its own pathspecs must not inherit them: they conflict
 * with an explicit `--literal-pathspecs` (git exits non-zero), and they make
 * a `:(literal)` or glob pathspec match something other than what the caller
 * wrote, so a listing or a grep can come back empty and read as "nothing
 * there".
 */
export const PATHSPEC_ENV_VARS = [
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
] as const;

/** A copy of the process environment without the four pathspec switches;
 * every other variable is kept as is. */
export function withoutPathspecEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of PATHSPEC_ENV_VARS) delete env[name];
  return env;
}

/**
 * The output flags of every `git diff` and `git diff-index` whose output is
 * parsed or applied. They pin these settings: `color.ui` and `color.diff`
 * (`--no-color`); `diff.external`, `diff.<driver>.command`,
 * `diff.<driver>.textconv` and `GIT_EXTERNAL_DIFF` (`--no-ext-diff`,
 * `--no-textconv`); `diff.submodule` (`--submodule=short`);
 * `diff.interHunkContext` (`--inter-hunk-context=0`); `diff.noprefix`,
 * `diff.mnemonicPrefix`, `diff.srcPrefix` and `diff.dstPrefix` (the two
 * prefixes; `--default-prefix` needs a newer git); `diff.orderFile`
 * (`-O/dev/null`); `diff.renames` (`-M`) and `diff.renameLimit` (`-l0`, no
 * limit); `diff.algorithm` and `diff.<driver>.algorithm`
 * (`--diff-algorithm=myers`); `diff.ignoreSubmodules` and
 * `submodule.<name>.ignore`, the one in `.gitmodules` included
 * (`--ignore-submodules=untracked`, what git does when nothing is set).
 *
 * `-M` fits every user of the list: each is a porcelain `git diff`, which
 * detects renames when nothing is set, or passes `-M` itself
 * (`git diff-index` in `hygiene`).
 *
 * The number of context lines is not in the list: each caller states its
 * own with `-U`, and `withoutDiffOptsEnv` keeps the environment from
 * overriding it.
 */
export const DIFF_OUTPUT_ARGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--inter-hunk-context=0",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "-O/dev/null",
  "-M",
  "-l0",
  "--diff-algorithm=myers",
  "--ignore-submodules=untracked",
] as const;

/** A copy of `env` without `GIT_DIFF_OPTS`, which sets the number of
 * context lines of a diff and wins over `-U` on the command line. */
export function withoutDiffOptsEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  delete copy.GIT_DIFF_OPTS;
  return copy;
}

/**
 * Ambient variables that choose WHICH repository, work tree, index or
 * object store a git child operates on. A command that runs git with an
 * explicit `-C <dir>` must not inherit them: `GIT_DIR` or `GIT_WORK_TREE`
 * from the calling environment (a git hook, a wrapper script) would make
 * the child act on a different repository than the one named, and for a
 * command that adds and removes worktrees that is a write to the wrong
 * place.
 */
export const REPO_SELECTION_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
] as const;

/**
 * Ambient variables that choose WHICH ref storage format (and, with a
 * location attached to the format name, storage location) a git child
 * reads. A command that runs git on a named repository must not inherit
 * them, for the same reason it must not inherit `GIT_DIR`: one of them
 * in the calling environment (a hook, a wrapper, an operator's shell
 * that tests the reftable backend) would silently move every git of the
 * run to another ref store, so `worktree add` could write its branch
 * where no one looks for it.
 */
export const REF_FORMAT_ENV_VARS = [
  "GIT_REF_STORAGE_FORMAT",
  "GIT_REFERENCE_BACKEND",
] as const;

/**
 * The environment for a git child that is pointed at one repository by
 * `-C`: the process environment without the pathspec switches, without
 * the repository-selection variables and without the ref-format
 * variables, and with terminal prompts disabled so a credential request
 * fails instead of waiting on a terminal nobody is watching. Other
 * `GIT_*` variables (notably `GIT_CONFIG_*`) are kept.
 */
export function withoutRepoSelectionEnv(): NodeJS.ProcessEnv {
  const env = withoutPathspecEnv();
  for (const name of REPO_SELECTION_ENV_VARS) delete env[name];
  for (const name of REF_FORMAT_ENV_VARS) delete env[name];
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/**
 * The environment for a command the caller wrote and `probe` runs
 * (`--pre`, `-t`): the process environment without the repository-selection
 * variables, the ref-format variables and `GIT_QUARANTINE_PATH`, so git
 * inside the command looks for its repository from the directory the command
 * runs in, also in the isolation copy. `GIT_QUARANTINE_PATH` belongs to the
 * object variables a receive hook sets: with it, git refuses ref updates.
 * Everything else is kept, the pathspec switches and `GIT_TERMINAL_PROMPT`
 * included: unlike `withoutRepoSelectionEnv()`, which is for this package's
 * own git calls.
 */
export function callerCommandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPO_SELECTION_ENV_VARS) delete env[name];
  for (const name of REF_FORMAT_ENV_VARS) delete env[name];
  delete env.GIT_QUARANTINE_PATH;
  return env;
}

/**
 * The environment for a git child that runs in a scratch directory which
 * is deliberately not a repository: `withoutRepoSelectionEnv()` plus a
 * `GIT_CEILING_DIRECTORIES` entry for the scratch directory's parent, so
 * git's upward repository discovery stops before it can find an
 * enclosing work tree. Without the ceiling, a scratch directory that sits
 * under a repository (a log directory inside the checkout, such as
 * `-l .ap-logs`) makes `git apply` resolve the patch's paths relative to
 * that repository and silently skip every path outside the scratch
 * directory's own subtree: the apply exits 0 and changes nothing.
 * The parent is real-path resolved as defence in depth: git canonicalises
 * ceiling entries itself, but a symlinked parent (a macOS temp directory)
 * is then matched whichever spelling the caller passed.
 */
export function scratchGitEnv(scratchDir: string): NodeJS.ProcessEnv {
  const env = withoutRepoSelectionEnv();
  let parent = path.dirname(path.resolve(scratchDir));
  try {
    parent = fs.realpathSync(parent);
  } catch {
    // The unresolved parent is still the best available ceiling.
  }
  const ambient = env.GIT_CEILING_DIRECTORIES;
  env.GIT_CEILING_DIRECTORIES =
    ambient !== undefined && ambient !== ""
      ? `${parent}${path.delimiter}${ambient}`
      : parent;
  return env;
}

/**
 * The directory a git child is started in. On Windows, Node (libuv) looks
 * for `git.com` and `git.exe` in the child's current directory before PATH,
 * so a child started inside a target repository would run a `git.exe` the
 * repository ships. The child starts in the directory of the running node
 * binary instead, where only someone who can replace node itself can write;
 * `gitDirArgs` points git at the repository.
 */
export function gitChildCwd(): string {
  return path.dirname(process.execPath);
}

/**
 * `args` with `-C <repo>` in front of everything else (also in front of any
 * `-c`), `repo` resolved against this process's directory here because the
 * child no longer shares it. A relative pathspec in `args` stays relative to
 * `repo`, as it was when the child started there.
 */
export function gitDirArgs(repo: string, args: readonly string[]): string[] {
  return ["-C", path.resolve(repo), ...args];
}
