const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AsyncLocalStorage } = require("node:async_hooks");
const { execFileSync, spawn } = require("node:child_process");

const DEFAULT_PROTECTED_BRANCHES = [
  "main",
  "master",
  "develop",
  "dev",
  "staging",
  "production",
  "trunk"
];
const DEFAULT_FETCH_CONCURRENCY = 8;
// Seconds one git fetch or one local git call may run; 0 turns the limit off.
const DEFAULT_GIT_TIMEOUT_SECONDS = 120;
// setTimeout takes at most 2^31 - 1 ms; a larger delay fires at once. This is
// the largest whole number of seconds below that.
const MAX_GIT_TIMEOUT_SECONDS = 2147483;
// Output the synchronous runner reads from one git call. The hook listing
// keeps the 1 MiB it always had.
const MIB = 1024 * 1024;
const GIT_MAX_BUFFER = 64 * MIB;
const HOOK_LISTING_MAX_BUFFER = 1 * MIB;
const gitLimits = { maxBuffer: GIT_MAX_BUFFER };
// One run of a command: the time limit of its git calls, and the repositories
// whose local git call was stopped at it (path to the GitTimeoutError).
const gitRuns = new AsyncLocalStorage();
// Milliseconds that runGit, the only synchronous start of git, has held the
// event loop of this process, summed over all calls. Nothing of a running
// fetch is read meanwhile, so none of it counts against its time limit.
let heldMs = 0;
// The installed tool's version is the package version, read from the
// package.json next to src/, not the commit of any checkout.
const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")
).version;
// The outcome of a discovery entry that names a repository git-batch does not
// act on: a symbolic link below the root that points at a repository. It is
// listed, never followed, and never changes the exit code.
const SKIPPED_SYMLINK_OUTCOME = "skipped_symlink";

async function main(argv = process.argv.slice(2), io = defaultIo()) {
  hookListingCache.clear();
  const parsed = parseArgs(argv);

  if (parsed.help) {
    io.out(helpText());
    return Promise.resolve(0);
  }

  if (parsed.version) {
    io.out(PACKAGE_VERSION);
    return Promise.resolve(0);
  }

  const repos = discoverRepositories(parsed.root, {
    only: parsed.only,
    exclude: parsed.exclude,
    includeCurrent: parsed.includeCurrent,
    includeHidden: parsed.includeHidden
  });

  const actions = {
    sync: runSync,
    status: runStatus,
    fetch: runFetch,
    branches: runBranches,
    list: runList,
    dirty: runDirty
  };

  const action = actions[parsed.command];
  if (!action) {
    throw new Error(`Unknown command: ${parsed.command}`);
  }

  // io.gitRunner / io.fetchRepo are test hooks: they let a caller observe or
  // delay the git calls the pool makes without global mocking.
  const actionOptions = { ...parsed };
  if (io.gitRunner) {
    actionOptions.gitRunner = io.gitRunner;
  }
  if (io.fetchRepo) {
    actionOptions.fetchRepo = io.fetchRepo;
  }
  const results = await action(repos, actionOptions);
  const exitCode = determineExitCode(parsed.command, results, parsed.strict);

  if (parsed.json) {
    io.out(
      jsonSafe(
        JSON.stringify(
          {
            command: parsed.command,
            root: parsed.root,
            strict: parsed.strict,
            repoCount: repos.length,
            exitCode,
            results
          },
          null,
          2
        )
      )
    );
    return exitCode;
  }

  printResults(parsed.command, results, io, repos.length);
  return exitCode;
}

function defaultIo() {
  return {
    out: (line) => console.log(line),
    err: (line) => console.error(line)
  };
}

function parseArgs(argv) {
  const parsed = {
    command: "sync",
    root: process.cwd(),
    protectedBranches: [...DEFAULT_PROTECTED_BRANCHES],
    protectedBranchesExplicit: false,
    only: [],
    exclude: [],
    includeCurrent: false,
    includeHidden: false,
    includeDirty: false,
    strict: false,
    dryRun: false,
    json: false,
    fetch: false,
    fetchConcurrency: undefined,
    gitTimeout: DEFAULT_GIT_TIMEOUT_SECONDS,
    help: false,
    version: false
  };

  const positionals = [];
  // --root and the positional root both name the folder to scan, and either
  // may come first, so both are kept as written and compared once every token
  // is read (see the root resolution below).
  let rootOption = null;
  let rootPositional = null;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--help" || token === "-h") {
      parsed.help = true;
      continue;
    }

    if (token === "--version") {
      parsed.version = true;
      continue;
    }

    if (token === "--include-current") {
      parsed.includeCurrent = true;
      continue;
    }

    if (token === "--include-hidden") {
      parsed.includeHidden = true;
      continue;
    }

    if (token === "--include-dirty") {
      parsed.includeDirty = true;
      continue;
    }

    if (token === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }

    if (token === "--strict") {
      parsed.strict = true;
      continue;
    }

    if (token === "--json") {
      parsed.json = true;
      continue;
    }

    if (token === "--fetch") {
      parsed.fetch = true;
      continue;
    }

    if (token === "--concurrency") {
      index += 1;
      parsed.fetchConcurrency = parseConcurrency(
        resolveRequiredValue(argv, index, "--concurrency")
      );
      continue;
    }

    if (token.startsWith("--concurrency=")) {
      parsed.fetchConcurrency = parseConcurrency(token.slice("--concurrency=".length));
      continue;
    }

    if (token === "--git-timeout") {
      index += 1;
      parsed.gitTimeout = parseGitTimeout(resolveRequiredValue(argv, index, "--git-timeout"));
      continue;
    }

    if (token.startsWith("--git-timeout=")) {
      parsed.gitTimeout = parseGitTimeout(token.slice("--git-timeout=".length));
      continue;
    }

    if (token === "--root") {
      index += 1;
      rootOption = resolveRequiredValue(argv, index, "--root");
      continue;
    }

    if (token.startsWith("--root=")) {
      rootOption = token.slice("--root=".length);
      continue;
    }

    if (token === "--protected") {
      index += 1;
      parsed.protectedBranches = splitCommaList(
        resolveRequiredValue(argv, index, "--protected")
      );
      parsed.protectedBranchesExplicit = true;
      continue;
    }

    if (token.startsWith("--protected=")) {
      parsed.protectedBranches = splitCommaList(
        token.slice("--protected=".length)
      );
      parsed.protectedBranchesExplicit = true;
      continue;
    }

    if (token === "--only") {
      index += 1;
      parsed.only.push(...splitCommaList(resolveRequiredValue(argv, index, "--only")));
      continue;
    }

    if (token.startsWith("--only=")) {
      parsed.only.push(...splitCommaList(token.slice("--only=".length)));
      continue;
    }

    if (token === "--exclude") {
      index += 1;
      parsed.exclude.push(
        ...splitCommaList(resolveRequiredValue(argv, index, "--exclude"))
      );
      continue;
    }

    if (token.startsWith("--exclude=")) {
      parsed.exclude.push(...splitCommaList(token.slice("--exclude=".length)));
      continue;
    }

    if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    }

    positionals.push(token);
  }

  const knownCommands = new Set([
    "sync",
    "status",
    "fetch",
    "branches",
    "list",
    "dirty"
  ]);

  if (positionals.length > 0) {
    if (knownCommands.has(positionals[0])) {
      parsed.command = positionals[0];
      if (positionals.length > 1) {
        rootPositional = positionals[1];
      }
      if (positionals.length > 2) {
        throw new Error(
          `Unexpected positional arguments: ${positionals.slice(2).join(" ")}`
        );
      }
    } else {
      rootPositional = positionals[0];
      if (positionals.length > 1) {
        throw new Error(
          `Unexpected positional arguments: ${positionals.slice(1).join(" ")}`
        );
      }
    }
  }

  // One folder is scanned, so --root and a positional root may only disagree
  // when they name the same one. Both are resolved first (`~`, a path
  // relative to the cwd, a trailing separator), so the same folder written
  // twice is accepted and a real disagreement is a usage error that names
  // both values instead of one of them winning silently.
  if (rootOption !== null && rootPositional !== null) {
    const optionRoot = resolveCliPath(rootOption);
    const positionalRoot = resolveCliPath(rootPositional);
    if (optionRoot !== positionalRoot) {
      throw new Error(
        `Conflicting root folders: --root ${rootOption} and the positional root ${rootPositional} resolve to different paths`
      );
    }
    parsed.root = rootOption;
  } else if (rootOption !== null) {
    parsed.root = rootOption;
  } else if (rootPositional !== null) {
    parsed.root = rootPositional;
  }

  parsed.root = resolveCliPath(parsed.root);
  validateFilterPatterns(parsed.only, "--only");
  validateFilterPatterns(parsed.exclude, "--exclude");
  return parsed;
}

function parseConcurrency(value) {
  if (!/^\d+$/.test(String(value).trim())) {
    throw new Error(`Invalid value for --concurrency: ${value}`);
  }
  const numeric = Number.parseInt(String(value).trim(), 10);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new Error(`Invalid value for --concurrency: ${value}`);
  }
  return numeric;
}

// Whole seconds; 0 means no limit. Digits only, like --concurrency.
function parseGitTimeout(value) {
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid value for --git-timeout: ${value}`);
  }
  const numeric = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(numeric) || numeric > MAX_GIT_TIMEOUT_SECONDS) {
    throw new Error(`Invalid value for --git-timeout: ${value}`);
  }
  return numeric;
}

// Milliseconds for the git calls of one run. A caller that passes no
// gitTimeout (the library entry points) gets the default.
function gitTimeoutMs(options = {}) {
  const seconds =
    Number.isInteger(options.gitTimeout) && options.gitTimeout >= 0
      ? options.gitTimeout
      : DEFAULT_GIT_TIMEOUT_SECONDS;
  return seconds * 1000;
}

function inGitRun(options, work) {
  return gitRuns.run({ timeoutMs: gitTimeoutMs(options), stopped: new Map() }, work);
}

// The next token is the value, unless it is itself an option: `--exclude
// --only x` means `--exclude` was left without a value, not that "--only" is
// one. A single dash is still a value (`--exclude -old`, `--concurrency -1`,
// which reaches the value parser) and so is a command name (`--only list`).
function resolveRequiredValue(argv, index, optionName) {
  const value = argv[index];
  if (!value || value.startsWith("--") || value === "-h") {
    throw new Error(`Missing value for ${optionName}`);
  }
  return value;
}

function resolveCliPath(value) {
  if (value === "~") {
    return os.homedir();
  }

  if (value.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), value.slice(2));
  }

  return path.resolve(value);
}

function splitCommaList(value) {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function helpText() {
  return [
    "git-batch",
    "",
    "Batch commands for all git repositories directly below a folder.",
    "A symbolic link below that folder is never followed: one that names a",
    "repository is listed with outcome skipped_symlink, any other link is no",
    "repository and is left out. The same holds for a child, or the root",
    "under --include-current, whose .git entry is a symbolic link.",
    "",
    "Usage:",
    "  git-batch [command] [root] [options]",
    "",
    "Commands:",
    "  sync       Check for local changes, switch to a protected branch, fast-forward",
    "  status     Show branch and worktree status for each repository",
    "  fetch      Run git fetch --all --prune for each repository",
    "  branches   Show current branch and detected protected branch",
    "  list       List discovered repositories on the current level",
    "  dirty      Show only repositories with local changes",
    "",
    "Options:",
    "  --root <path>             Root folder to scan, defaults to cwd",
    "  --protected <a,b,c>       Preferred protected branches",
    "  --only <a,b,c>            Include only matching repository names",
    "  --exclude <a,b,c>         Exclude matching repository names",
    "  --include-current         Include the current folder if it is a git repo",
    "  --include-hidden          Include hidden child directories",
    "  --include-dirty           Allow sync for dirty repositories",
    "  --strict                  Return non-zero for actionable problem states",
    "  --dry-run                 Print planned git actions without executing them",
    "  --json                    Emit JSON instead of text",
    "  --fetch                   (status) Run git fetch --quiet per repo first",
    "  --concurrency <n>         Repositories fetched in parallel by sync, fetch and",
    "                            status --fetch (default 8)",
    "  --git-timeout <s>         Seconds one git fetch or one local git call may run",
    "                            before it is stopped (default 120, 0 = no limit);",
    "                            a fetch does not count the time of local calls;",
    "                            checkout and merge have none. A limited fetch has no",
    "                            terminal, so ssh cannot prompt. A git stuck in",
    "                            uninterruptible I/O (dead network mount) cannot be",
    "                            stopped",
    "  --help                    Show this help",
    "  --version                 Print the package version from package.json",
    "                            and exit 0; it names the package version,",
    "                            not the commit of the checkout",
    "",
    "Examples:",
    "  git-batch sync ~/git",
    "  git-batch status ~/git/pandora",
    "  git-batch fetch --include-current",
    "  git-batch sync --protected main,develop --dry-run",
    "  git-batch sync ~/git --only api,web",
    "  git-batch dirty ~/git --exclude '/^archive-/'",
    "  git-batch list ~/git",
    "  git-batch dirty ~/git"
  ].join("\n");
}

function discoverRepositories(root, options) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const repos = [];
  const includePatterns = compilePatterns(options.only || [], "--only");
  const excludePatterns = compilePatterns(options.exclude || [], "--exclude");

  if (options.includeCurrent && looksLikeGitRepo(root)) {
    repos.push(
      gitEntryIsSymlink(root)
        ? { ...buildRepoDescriptor(root), outcome: SKIPPED_SYMLINK_OUTCOME }
        : buildRepoDescriptor(root)
    );
  }

  for (const entry of entries) {
    if (!options.includeHidden && entry.name.startsWith(".")) {
      continue;
    }

    const repoPath = path.join(root, entry.name);

    // A symbolic link is never followed: git-batch starts no git process
    // through it, whatever it points at. One that points at a repository is
    // still input the caller handed over, so it is named as its own row; one
    // that points at a plain directory, a file or nothing is no repository at
    // this level and adds neither a row nor an error. The filters and
    // --include-hidden above apply to it as to a real child.
    if (entry.isSymbolicLink()) {
      if (symlinkReachesGitRepo(repoPath)) {
        repos.push({
          name: entry.name,
          path: repoPath,
          outcome: SKIPPED_SYMLINK_OUTCOME
        });
      }
      continue;
    }

    if (!entry.isDirectory()) {
      continue;
    }

    if (!looksLikeGitRepo(repoPath)) {
      continue;
    }

    // A `.git` that is itself a symbolic link points at a git directory
    // somewhere else: like a child that is a link, it is named and not
    // followed. A dangling link answers no to looksLikeGitRepo above, so
    // it adds no row, as a child with no `.git` entry does.
    if (gitEntryIsSymlink(repoPath)) {
      repos.push({
        name: entry.name,
        path: repoPath,
        outcome: SKIPPED_SYMLINK_OUTCOME
      });
      continue;
    }

    repos.push(buildRepoDescriptor(repoPath));
  }

  return repos
    .filter((repo) =>
      matchesRepoFilters(repo.name, {
        includePatterns,
        excludePatterns
      })
    )
    .sort((left, right) => left.name.localeCompare(right.name));
}

function looksLikeGitRepo(repoPath) {
  return fs.existsSync(path.join(repoPath, ".git"));
}

// True when the `.git` entry of a directory is a symbolic link. lstat does
// not follow it, so a dangling link answers true here and is left to the
// looksLikeGitRepo check, which follows the link and answers no for it.
function gitEntryIsSymlink(repoPath) {
  try {
    return fs.lstatSync(path.join(repoPath, ".git")).isSymbolicLink();
  } catch {
    return false;
  }
}

// True when a symbolic link below the root reaches a directory that has a
// `.git` entry. statSync follows the link, so a link to a file or a dangling
// link answers no, and a link that cannot be stated at all (a dangling target
// on some platforms, a cycle) answers no through the catch: discovery stays
// silent about both.
function symlinkReachesGitRepo(linkPath) {
  let target;
  try {
    target = fs.statSync(linkPath);
  } catch {
    return false;
  }
  return target.isDirectory() && looksLikeGitRepo(linkPath);
}

// True for a discovery entry that names a repository git-batch does not run
// git in. Such an entry gets a row from every command that lists
// repositories, and takes part in nothing else: no git process, no shared
// fetch, no exit code.
function isSkippedRepo(repo) {
  return repo.outcome === SKIPPED_SYMLINK_OUTCOME;
}

function skippedRepoRow(repo) {
  return {
    repo: repo.name,
    path: repo.path,
    outcome: SKIPPED_SYMLINK_OUTCOME
  };
}

function buildRepoDescriptor(repoPath) {
  return {
    name: path.basename(repoPath),
    path: repoPath
  };
}

function matchesRepoFilters(repoName, options) {
  const includePatterns = options.includePatterns || [];
  const excludePatterns = options.excludePatterns || [];

  if (
    includePatterns.length > 0 &&
    !includePatterns.some((pattern) => pattern.test(repoName))
  ) {
    return false;
  }

  if (excludePatterns.some((pattern) => pattern.test(repoName))) {
    return false;
  }

  return true;
}

function compilePatterns(values) {
  return values.map((value) => compilePattern(value));
}

function compilePattern(value) {
  const regexLiteral = value.match(/^\/(.+)\/([a-z]*)$/i);
  try {
    if (regexLiteral) {
      return new RegExp(regexLiteral[1], regexLiteral[2]);
    }

    return new RegExp(escapeRegex(value), "i");
  } catch (error) {
    throw new Error(`Invalid repository filter pattern: ${value}`);
  }
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateFilterPatterns(values, optionName) {
  for (const value of values) {
    try {
      compilePattern(value);
    } catch (error) {
      throw new Error(`Invalid value for ${optionName}: ${value}`);
    }
  }
}

async function runStatus(repos, options) {
  return inGitRun(options, () => statusRows(repos, options));
}

async function statusRows(repos, options) {
  const context = createRunContext();
  // A skipped entry has no git common dir and runs no fetch, so it is kept out
  // of the shared fetch entirely: it cannot own one for a sibling.
  const fetchFailures = options.fetch
    ? await fetchReposQuiet(repos.filter((repo) => !isSkippedRepo(repo)), options, context)
    : new Map();

  return repos.map((repo) => {
    if (isSkippedRepo(repo)) {
      return skippedRepoRow(repo);
    }
    try {
      const fetchFailure = fetchFailures.get(repo.path);
      // the fetch was refused while the local reads below would still work
      if (fetchFailure instanceof Error) {
        throw fetchFailure;
      }
      const status = collectRepoStatus(repo.path);
      const upstream = collectUpstreamState(repo.path);
      const targetBranch = detectProtectedBranch(repo.path, options.protectedBranches, {
        preferConfigured: options.protectedBranchesExplicit
      });
      const target = collectTargetState(repo.path, targetBranch);
      const location = collectWorktreeLocation(repo.path, context);
      return {
        repo: repo.name,
        path: repo.path,
        currentBranch: status.branch,
        targetBranch,
        upstream: upstream.upstream,
        ahead: upstream.ahead,
        behind: upstream.behind,
        clean: status.clean,
        counts: status.counts,
        outcome: fetchFailure ? "fetch_failed" : "ok",
        // only a stopped fetch says why; an ordinary failure has no reason
        ...(fetchFailure === "timeout" ? { reason: "timeout" } : {}),
        targetRef: target.targetRef,
        targetSha: target.targetSha,
        headSha: target.headSha,
        aheadOfTarget: target.aheadOfTarget,
        behindTarget: target.behindTarget,
        commonDir: location.commonDir,
        worktree: location.worktree
      };
    } catch (error) {
      return repoError(repo, error);
    }
  });
}

async function fetchReposQuiet(repos, options, context = createRunContext()) {
  const fetchRepo = options.fetchRepo || fetchRepoQuiet;
  const fetchConcurrency = normalizeFetchConcurrency(options.fetchConcurrency);
  const fetchFailures = new Map();

  await runParallelLimit(repos, fetchConcurrency, async (repo) => {
    // Linked worktrees of one repository share a ref store; fetch it once
    // and let the siblings reuse that outcome instead of racing on ref locks.
    const key = resolveCommonDir(repo.path, context);
    let entry = context.shared.get(key);
    if (!entry) {
      entry = { owner: repo.name, promise: Promise.resolve(fetchRepo(repo.path, options)) };
      context.shared.set(key, entry);
    }
    // A repository git-batch refuses to run git in rejects here; the status
    // collection below reports it as that repository's error. A refusal of
    // the network calls only (networkOnly) would be lost there, so the error
    // itself is kept.
    const fetched = await entry.promise.catch((error) => {
      if (error.networkOnly) {
        return error;
      }
      // the owner stopped in a local call: a linked worktree can still read
      // its own status, so its row carries the reason
      return error.reason === "timeout" ? "timeout" : false;
    });
    // false: no failure; "timeout" or true: the fetch failed; an Error: refused
    if (fetched instanceof Error) {
      fetchFailures.set(repo.path, fetched);
      return;
    }
    fetchFailures.set(repo.path, fetched === "timeout" ? "timeout" : !fetched);
  });

  return fetchFailures;
}

// HEAD against refs/remotes/origin/<target branch>, independent of the
// branch upstream. Everything stays null when there is no target or its
// remote-tracking ref is missing; headSha is null only for an unborn HEAD.
function collectTargetState(repoPath, targetBranch) {
  const empty = {
    targetRef: null,
    targetSha: null,
    headSha: null,
    aheadOfTarget: null,
    behindTarget: null
  };
  const SHA = /^[0-9a-f]{40,64}$/;
  const targetRef = targetBranch ? `refs/remotes/origin/${targetBranch}` : null;

  // Common case, one call: HEAD and the target ref both resolve.
  if (targetRef) {
    const both = runGit(repoPath, ["rev-parse", "HEAD^{commit}", `${targetRef}^{commit}`], {
      allowFailure: true
    });
    const lines = both.stdout.split("\n").map((l) => l.trim());
    if (both.code === 0 && SHA.test(lines[0]) && SHA.test(lines[1])) {
      const [headSha, targetSha] = lines;
      if (headSha === targetSha) {
        return { targetRef, targetSha, headSha, aheadOfTarget: 0, behindTarget: 0 };
      }
      const counts = runGit(
        repoPath,
        ["rev-list", "--left-right", "--count", `HEAD...${targetRef}`],
        { allowFailure: true }
      );
      const match = counts.code === 0 ? counts.stdout.trim().match(/^(\d+)\s+(\d+)$/) : null;
      return {
        targetRef,
        targetSha,
        headSha,
        aheadOfTarget: match ? Number(match[1]) : null,
        behindTarget: match ? Number(match[2]) : null
      };
    }
  }

  const head = runGit(repoPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    allowFailure: true
  });
  const headSha = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : null;
  if (!targetRef) {
    return { ...empty, headSha };
  }
  const resolved = runGit(
    repoPath,
    ["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`],
    { allowFailure: true }
  );
  const targetSha = resolved.code === 0 && resolved.stdout.trim() ? resolved.stdout.trim() : null;
  if (!targetSha) {
    return { ...empty, headSha };
  }
  if (headSha) {
    const counts = runGit(
      repoPath,
      ["rev-list", "--left-right", "--count", `HEAD...${targetRef}`],
      { allowFailure: true }
    );
    const match = counts.code === 0 ? counts.stdout.trim().match(/^(\d+)\s+(\d+)$/) : null;
    return {
      targetRef,
      targetSha,
      headSha,
      aheadOfTarget: match ? Number(match[1]) : null,
      behindTarget: match ? Number(match[2]) : null
    };
  }
  // Unborn HEAD: the target is known, there is no distance to measure.
  return { ...empty, targetRef, targetSha };
}

// commonDir is shared by a repository and its linked worktrees; worktree is
// true for a linked worktree and false for the main checkout.
function collectWorktreeLocation(repoPath, context) {
  const { gitDir, commonDir } = resolveGitLocation(repoPath, context);
  return { commonDir, worktree: gitDir !== null && gitDir !== commonDir };
}

function collectUpstreamState(repoPath) {
  const upstreamRef = runGit(
    repoPath,
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    { allowFailure: true }
  );
  if (upstreamRef.code !== 0) {
    return { upstream: null, ahead: null, behind: null };
  }
  const upstream = upstreamRef.stdout.trim();
  if (!upstream) {
    return { upstream: null, ahead: null, behind: null };
  }

  const counts = runGit(
    repoPath,
    ["rev-list", "--left-right", "--count", `HEAD...${upstream}`],
    { allowFailure: true }
  );
  if (counts.code !== 0) {
    // Rare: upstream branch config points at a remote-tracking ref
    // whose commits are no longer reachable locally (object pruned by
    // aggressive GC, interrupted fetch, manually deleted ref). The
    // common `upstream configured but never fetched` case fails one
    // step earlier, at the `@{upstream}` resolution above. Report the
    // configured name so callers can at least see a tracking branch
    // was requested, distinct from `null` which means "no upstream at
    // all".
    return { upstream, ahead: null, behind: null };
  }
  const match = counts.stdout.trim().match(/^(\d+)\s+(\d+)$/);
  if (!match) {
    return { upstream, ahead: null, behind: null };
  }
  return {
    upstream,
    ahead: Number.parseInt(match[1], 10),
    behind: Number.parseInt(match[2], 10)
  };
}

// Status fetch, in this order, so the target distance reflects the remote:
// 1. plain `git fetch` (the branch's own remote through its configured refspec);
// 2. `git fetch origin` when the branch tracks another remote (a fork), since
//    plain fetch never touches origin then;
// 3. an explicit refspec for refs/remotes/origin/<target> when origin's
//    configured refspec does not map the detected target branch. The target
//    is detected after steps 1 and 2 so it sees the refreshed refs.
// A target missing on the remote is not a fetch failure.
// Each fetch call has its own time limit (--git-timeout). Returns true when
// every call succeeded, "timeout" when one was stopped at the limit, false
// when one failed otherwise.
async function fetchRepoQuiet(repoPath, options = {}) {
  const timeoutMs = gitTimeoutMs(options);
  const plain = await runGitAsync(repoPath, ["fetch", "--quiet"], {
    allowFailure: true,
    timeoutMs
  });
  if (plain.timedOut) {
    return "timeout";
  }
  if (plain.code !== 0) {
    return false;
  }
  const hasOrigin =
    runGit(repoPath, ["config", "--get", "remote.origin.url"], { allowFailure: true }).code === 0;
  if (!hasOrigin) {
    return true;
  }

  const head = runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    allowFailure: true
  });
  const current = head.code === 0 ? head.stdout.trim() : "";
  const remote = current
    ? runGit(repoPath, ["config", "--get", `branch.${current}.remote`], { allowFailure: true })
    : { code: 1, stdout: "" };
  const trackedRemote = remote.code === 0 ? remote.stdout.trim() : "";
  // Any tracked remote other than origin, including "." (a local branch),
  // means the plain fetch never touched origin.
  if (trackedRemote && trackedRemote !== "origin") {
    const viaOrigin = await runGitAsync(repoPath, ["fetch", "--quiet", "origin"], {
      allowFailure: true,
      timeoutMs
    });
    if (viaOrigin.timedOut) {
      return "timeout";
    }
    if (viaOrigin.code !== 0) {
      return false;
    }
  }

  const targetBranch = detectProtectedBranch(repoPath, options.protectedBranches || [], {
    preferConfigured: options.protectedBranchesExplicit
  });
  if (targetBranch && targetRefspecMissing(repoPath, targetBranch)) {
    const targeted = await runGitAsync(
      repoPath,
      [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`
      ],
      // LC_ALL=C keeps the stderr text below untranslated.
      { allowFailure: true, env: { LC_ALL: "C" }, timeoutMs }
    );
    if (targeted.timedOut) {
      return "timeout";
    }
    if (targeted.code !== 0 && !/couldn't find remote ref/i.test(targeted.stderr || "")) {
      return false;
    }
  }
  return true;
}

function runBranches(repos, options) {
  return inGitRun(options, () => branchRows(repos, options));
}

function branchRows(repos, options) {
  return repos.map((repo) => {
    if (isSkippedRepo(repo)) {
      return skippedRepoRow(repo);
    }
    try {
      return {
        repo: repo.name,
        path: repo.path,
        // read as `status` reads it: a repository git cannot read throws
        // here, so the row is an error, not an ok row for branch "unknown"
        currentBranch: collectRepoStatus(repo.path).branch,
        targetBranch: detectProtectedBranch(repo.path, options.protectedBranches, {
          preferConfigured: options.protectedBranchesExplicit
        }),
        outcome: "ok"
      };
    } catch (error) {
      return repoError(repo, error);
    }
  });
}

async function runFetch(repos, options) {
  return inGitRun(options, () => fetchRows(repos, options));
}

async function fetchRows(repos, options) {
  const context = createRunContext();
  return runParallelLimit(repos, normalizeFetchConcurrency(options.fetchConcurrency), async (repo) => {
    // Checked before the shared-fetch context is touched, so a skipped entry
    // is never the owner of a sibling's fetch.
    if (isSkippedRepo(repo)) {
      return skippedRepoRow(repo);
    }

    const result = {
      repo: repo.name,
      path: repo.path,
      actions: [],
      outcome: "ok"
    };

    try {
      await executeSharedGitCommand(repo, ["fetch", "--all", "--prune"], options, result, context);
      return result;
    } catch (error) {
      return repoError(repo, error, result);
    }
  });
}

function runList(repos) {
  return repos.map((repo) =>
    isSkippedRepo(repo)
      ? skippedRepoRow(repo)
      : { repo: repo.name, path: repo.path, outcome: "ok" }
  );
}

function runDirty(repos, options) {
  return inGitRun(options, () => dirtyRows(repos));
}

function dirtyRows(repos) {
  return repos
    .map((repo) => {
      if (isSkippedRepo(repo)) {
        return skippedRepoRow(repo);
      }
      try {
        const status = collectRepoStatus(repo.path);
        return {
          repo: repo.name,
          path: repo.path,
          currentBranch: status.branch,
          clean: status.clean,
          counts: status.counts,
          outcome: "ok"
        };
      } catch (error) {
        return repoError(repo, error);
      }
    })
    // A skipped entry has no clean answer at all, so `dirty` lists it beside
    // what it found dirty: input that was not looked at stays named.
    .filter(
      (entry) =>
        entry.outcome === "error" ||
        entry.outcome === SKIPPED_SYMLINK_OUTCOME ||
        !entry.clean
    );
}

// sync runs in two phases, and their order is part of the hardening
// (docs/commands.md, "Repositories git-batch scans"):
//
// 1. Fetch phase, in the parallel pool: the status, the fetches and the target
//    detection of every repository. None of these calls writes a worktree
//    file.
// 2. Merge phase, started only when every fetch of the run has ended, its
//    child processes included (a fetch over several remotes starts one git
//    process per remote, and each of them reads the config again): checkout
//    and merge, one repository at a time, each call with a hook listing of
//    its own.
//
// A repository's config can read a file inside a sibling's worktree
// (include.path, or a config that is a symbolic link). With the phases apart,
// no merge or checkout of git-batch writes such a file while a hook-capable
// git call of another repository, or one of its children, is running.
async function runSync(repos, options) {
  return inGitRun(options, () => syncRows(repos, options));
}

async function syncRows(repos, options) {
  const context = createRunContext();
  const fetched = await runParallelLimit(
    repos,
    normalizeFetchConcurrency(options.fetchConcurrency),
    async (repo) => {
      try {
        return await fetchForSync(repo, options, context);
      } catch (error) {
        // fetchForSync reports its own failures with what it collected; this
        // is the net for anything thrown around it, which has no row to keep.
        return { result: repoError(repo, error) };
      }
    }
  );

  const results = [];
  for (const [index, pending] of fetched.entries()) {
    results.push(await mergeForSync(repos[index], pending, options));
  }
  return results;
}

// Fetch phase of one repository. Returns its result so far and, when a
// checkout and merge are still due, the target branch for the merge phase.
// A failure anywhere below the status read returns an error row that keeps
// what this phase already collected (its fields and the actions that
// completed); a status read that fails has collected nothing, so its row is
// the plain one.
async function fetchForSync(repo, options, context) {
  // Both phases of a sync run git, so a skipped entry ends here with its row
  // and without a merge target: no status read, no fetch, no checkout.
  if (isSkippedRepo(repo)) {
    return { result: skippedRepoRow(repo) };
  }

  let status;
  try {
    status = collectRepoStatus(repo.path);
  } catch (error) {
    return { result: repoError(repo, error) };
  }

  const result = {
    repo: repo.name,
    path: repo.path,
    currentBranch: status.branch,
    clean: status.clean,
    counts: status.counts,
    targetBranch: null,
    reason: null,
    outcome: "ok",
    actions: []
  };

  // The commit a detached HEAD pointed at, kept for the merge phase so a
  // switch away from it can name the commit instead of the placeholder
  // branch name "detached". Null for an ordinary branch, including one
  // really called "detached".
  let detachedSha = null;
  // A HEAD on a branch without any commit: the branch name has no ref
  // behind it, so naming it as the previous branch would send the reader
  // to a checkout that cannot run. The merge phase leaves it out.
  const unborn = Boolean(status.unborn);
  try {
    if (!status.clean && !options.includeDirty) {
      result.outcome = "skipped_dirty";
      result.reason = "worktree_dirty";
      return { result };
    }

    // A detached HEAD whose commit no local branch contains exists only in
    // this checkout: checking out the target branch would leave it on no ref,
    // reachable from the reflog alone. Such a repository is skipped, and the
    // commit it leaves in place is reported, so the operator can name it. A
    // commit some local branch contains is switched away from as before,
    // because that branch keeps it. The dirty skip above keeps precedence:
    // without --include-dirty a dirty repository is skipped before any of
    // these calls. Both calls are read-only and neither may fail quietly: a
    // failure ends this phase with an error outcome that keeps the status
    // fields read above, and the merge phase then runs nothing for it (fail
    // closed: no checkout without knowing the answer).
    if (status.detached) {
      const headSha = detachedHeadSha(repo.path);
      detachedSha = headSha;
      if (!localBranchContains(repo.path, headSha)) {
        result.outcome = "skipped_dirty";
        result.reason = "detached_head";
        result.headSha = headSha;
        return { result };
      }
    }

    await executeSharedGitCommand(repo, ["fetch", "--all", "--prune"], options, result, context);

    const targetBranch = detectProtectedBranch(repo.path, options.protectedBranches, {
      preferConfigured: options.protectedBranchesExplicit,
      requireRemote: true
    });
    result.targetBranch = targetBranch;

    if (!targetBranch) {
      result.outcome = "skipped_no_protected_branch";
      result.reason = "no_remote_protected_branch_detected";
      return { result };
    }

    // `fetch --all` only refreshes origin/<target> when origin is not skipped
    // and its fetch refspec maps the branch. Otherwise fetch just that branch,
    // as the old `git pull` implicitly did.
    if (needsTargetFetch(repo.path, targetBranch)) {
      await executeSharedGitCommand(
        repo,
        ["fetch", "origin", `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`],
        options,
        result,
        context
      );
    }

    return { result, mergeTarget: targetBranch, detachedSha, unborn };
  } catch (error) {
    return { result: repoError(repo, error, result) };
  }
}

// Merge phase of one repository: nothing to do for one the fetch phase
// already settled (skipped or failed). A failure here returns the error row
// of the result collected so far: the fetch phase's actions, the branch the
// checkout really landed on, and the fields read before the merge.
async function mergeForSync(repo, pending, options) {
  const { result, mergeTarget, detachedSha, unborn } = pending;
  if (!mergeTarget) {
    return result;
  }

  try {
    const startingBranch = result.currentBranch;
    await ensureCheckedOut(repo.path, result.currentBranch, mergeTarget, options, result);
    // A checkout that ran left the worktree on the target branch, so that is
    // the branch to report, and the merge failing below does not change it:
    // currentBranch names where the checkout really is. A dry run switched
    // nothing, so it keeps reporting the branch it started on.
    if (!options.dryRun) {
      // Only a switch that really happened leaves a previous branch to name:
      // already on the target, ensureCheckedOut ran nothing. The name is
      // taken before currentBranch is overwritten. A detached HEAD has no
      // branch name, so the commit it pointed at is named instead; a branch
      // really called "detached" keeps its name, because detachedSha is
      // only set for a HEAD the status marker said was detached. A branch
      // without any commit has no ref to check out, so it is not named.
      if (startingBranch !== mergeTarget && !unborn) {
        result.previousBranch = detachedSha || startingBranch;
      }
      result.currentBranch = mergeTarget;
    }
    // The fetch phase already updated origin/<target>; merging the local
    // remote-tracking ref avoids a second network roundtrip that
    // `git pull` would make. The fully qualified ref cannot be shadowed by a
    // local branch or tag named origin/<target>.
    await executeGitCommand(
      repo.path,
      ["merge", "--ff-only", `refs/remotes/origin/${mergeTarget}`],
      options,
      result
    );

    return result;
  } catch (error) {
    return repoError(repo, error, result);
  }
}

// The commit HEAD points at, as a full SHA, for a detached HEAD. runGit
// without allowFailure: a non-zero exit or a signal throws to the caller,
// which reports the repository with an error outcome. The shape check covers
// the case where git writes something that is not a commit.
function detachedHeadSha(repoPath) {
  const sha = runGit(repoPath, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  if (!/^[0-9a-f]{7,64}$/.test(sha)) {
    throw new Error(`${path.basename(repoPath)}: cannot read the commit its HEAD points at`);
  }
  return sha;
}

// True when at least one local branch has this commit in its history, so
// switching away from a detached HEAD there loses nothing. One read-only
// for-each-ref call: --contains is in git since 2.7, and listing refs/heads/
// names no other ref namespace. --count=1 because one line answers the
// question. Empty output is the answer "no branch".
function localBranchContains(repoPath, sha) {
  const refs = runGit(repoPath, [
    "for-each-ref",
    "--count=1",
    "--contains",
    sha,
    "--format=%(refname)",
    "refs/heads/"
  ]);
  return refs.stdout.trim() !== "";
}

// --porcelain is the stable form of the status listing: git neither
// translates nor colors it, whatever the locale or color.ui/color.status
// say, so the branch line markers below (`HEAD (no branch)`, `No commits yet
// on`) and the two-letter entries read the same everywhere. The plain
// --short listing is translated and colored with the caller's settings.
function collectRepoStatus(repoPath) {
  const raw = runGit(repoPath, ["status", "--porcelain", "--branch"]);
  const lines = raw.stdout.trim() ? raw.stdout.trim().split("\n") : [];
  const branchLine = lines.shift() || "";
  const { branch, detached, unborn } = parseBranchLine(branchLine);
  const counts = {
    staged: 0,
    unstaged: 0,
    untracked: 0
  };

  for (const line of lines) {
    if (!line) {
      continue;
    }

    if (line.startsWith("??")) {
      counts.untracked += 1;
      continue;
    }

    const stagedCode = line[0];
    const unstagedCode = line[1];

    if (stagedCode && stagedCode !== " ") {
      counts.staged += 1;
    }

    if (unstagedCode && unstagedCode !== " ") {
      counts.unstaged += 1;
    }
  }

  return {
    branch,
    detached,
    unborn: Boolean(unborn),
    counts,
    clean:
      counts.staged === 0 && counts.unstaged === 0 && counts.untracked === 0
  };
}

// `detached` comes from the marker git writes on the status branch line
// (`## HEAD (no branch)`), never from the branch name: a repository may
// legitimately have a local branch called "detached", and that is an
// ordinary branch.
function parseBranchLine(branchLine) {
  if (!branchLine.startsWith("## ")) {
    return { branch: "unknown", detached: false };
  }

  const branchText = branchLine.slice(3);
  if (branchText.startsWith("No commits yet on ")) {
    const unbornBranch = branchText.slice("No commits yet on ".length);
    return { branch: unbornBranch.split("...")[0], detached: false, unborn: true };
  }

  if (branchText.startsWith("HEAD (no branch)")) {
    return { branch: "detached", detached: true };
  }

  return { branch: branchText.split("...")[0], detached: false };
}

function detectProtectedBranch(repoPath, protectedBranches, options = {}) {
  const configuredBranch = findConfiguredProtectedBranch(
    repoPath,
    protectedBranches,
    options
  );
  const originHead = options.preferConfigured
    ? null
    : resolveOriginHeadBranch(repoPath, options);

  if (options.preferConfigured && configuredBranch) {
    return configuredBranch;
  }

  if (options.preferConfigured) {
    return null;
  }

  if (originHead) {
    return originHead;
  }

  if (configuredBranch) {
    return configuredBranch;
  }

  return null;
}

function findConfiguredProtectedBranch(repoPath, protectedBranches, options = {}) {
  for (const branch of protectedBranches) {
    if (hasProtectedBranch(repoPath, branch, options)) {
      return branch;
    }
  }

  return null;
}

function hasProtectedBranch(repoPath, branch, options = {}) {
  if (options.requireRemote) {
    return hasRemoteBranch(repoPath, branch);
  }

  return hasLocalBranch(repoPath, branch) || hasRemoteBranch(repoPath, branch);
}

function resolveOriginHeadBranch(repoPath, options = {}) {
  const result = runGit(
    repoPath,
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    {
      allowFailure: true
    }
  );

  if (result.code !== 0) {
    return null;
  }

  const ref = result.stdout.trim();
  if (!ref.startsWith("origin/")) {
    return null;
  }

  const branch = ref.slice("origin/".length);
  if (options.requireRemote && !hasRemoteBranch(repoPath, branch)) {
    return null;
  }

  return branch;
}

function hasLocalBranch(repoPath, branch) {
  return (
    runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      allowFailure: true
    }).code === 0
  );
}

function hasRemoteBranch(repoPath, branch) {
  return (
    runGit(
      repoPath,
      ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
      {
        allowFailure: true
      }
    ).code === 0
  );
}

// A target branch is a branch name, never an option: refs/remotes/origin/HEAD
// is whatever the remote says it is, so a name like "-x" must never reach
// git checkout's own option parser. A leading "-" is refused outright; git's
// check-ref-format --branch rule (exit code 0 only for valid branch names,
// and it rejects leading dashes too) covers the rest.
function isValidTargetBranchName(repoPath, branch) {
  if (typeof branch !== "string" || branch === "" || branch.startsWith("-")) {
    return false;
  }

  return (
    runGit(repoPath, ["check-ref-format", "--branch", branch], {
      allowFailure: true
    }).code === 0
  );
}

async function ensureCheckedOut(repoPath, currentBranch, targetBranch, options, result) {
  if (currentBranch === targetBranch) {
    return;
  }

  if (!isValidTargetBranchName(repoPath, targetBranch)) {
    throw new Error(
      `${path.basename(repoPath)}: refusing to check out invalid branch name: ${targetBranch}`
    );
  }

  // --end-of-options additionally stops git from parsing the branch or the
  // start point as an option, defence in depth behind the validation above.
  // git has had it since 2.24 for most commands; git checkout accepts it from
  // 2.43.1, the version this package requires.
  if (hasLocalBranch(repoPath, targetBranch)) {
    await executeGitCommand(
      repoPath,
      ["checkout", "--end-of-options", targetBranch],
      options,
      result
    );
    return;
  }

  if (hasRemoteBranch(repoPath, targetBranch)) {
    await executeGitCommand(
      repoPath,
      ["checkout", "-b", targetBranch, "--track", "--end-of-options", `origin/${targetBranch}`],
      options,
      result
    );
    return;
  }

  throw new Error(`Branch ${targetBranch} does not exist in ${repoPath}`);
}

async function executeGitCommand(repoPath, args, options, result) {
  const action = {
    command: ["git", ...args].join(" "),
    dryRun: options.dryRun
  };
  result.actions.push(action);

  if (options.dryRun) {
    return;
  }

  // Network-touching and mutating calls run through the async runner so
  // the parallel pool can overlap them; options.gitRunner lets tests
  // observe or delay them.
  //
  // Only a fetch gets a time limit: checkout and merge are never stopped
  // half way by it. The output limit applies to every call through this
  // runner, so a checkout or merge that prints past it is stopped there.
  // The time limit is the third argument of the runner.
  const runner = options.gitRunner || runGitAsync;
  try {
    const execution = await runner(
      repoPath,
      args,
      args[0] === "fetch" ? { timeoutMs: gitTimeoutMs(options) } : {}
    );
    if (execution.code !== 0) {
      const stderr = execution.stderr.trim() || execution.stdout.trim();
      throw new Error(`${path.basename(repoPath)}: ${stderr}`);
    }
  } catch (error) {
    // The command did not complete, so it is not an action that ran: take
    // it back out, and an error row built from this result lists only the
    // commands that succeeded before the failure.
    const index = result.actions.indexOf(action);
    if (index !== -1) {
      result.actions.splice(index, 1);
    }
    throw error;
  }
}

function createRunContext() {
  return { shared: new Map(), locations: new Map() };
}

// Realpath of the git common dir: linked worktrees of one repository share
// it (and so the ref store). Falls back to the repo path when git cannot say,
// a call stopped at its time limit included: for the caller that runs outside
// a try, where one repository must not reject the whole run.
function resolveCommonDir(repoPath, context) {
  try {
    return resolveGitLocation(repoPath, context).commonDir;
  } catch (error) {
    return repoPath;
  }
}

// One rev-parse call for the git dir and the common dir, cached per repo path
// in the run context. gitDir is null when git cannot say. A call stopped at
// its time limit throws instead: it says nothing about the repository.
function resolveGitLocation(repoPath, context) {
  if (context.locations.has(repoPath)) {
    return context.locations.get(repoPath);
  }
  let location = { gitDir: null, commonDir: repoPath };
  try {
    const out = runGit(repoPath, ["rev-parse", "--absolute-git-dir", "--git-common-dir"], {
      allowFailure: true
    });
    const lines = out.code === 0 ? out.stdout.split("\n").map((l) => l.trim()) : [];
    if (lines.length >= 2 && lines[0] && lines[1]) {
      location = {
        gitDir: fs.realpathSync(lines[0]),
        commonDir: fs.realpathSync(path.resolve(repoPath, lines[1]))
      };
    }
  } catch (error) {
    if (error instanceof GitTimeoutError) {
      throw error;
    }
    location = { gitDir: null, commonDir: repoPath };
  }
  context.locations.set(repoPath, location);
  return location;
}

// Runs a network git command once per git common dir and run. The first repo
// to ask executes it; siblings record a skipped action naming that repo and
// wait for its outcome, so their checkout/merge happens after the fetch and
// a failed fetch fails them too.
async function executeSharedGitCommand(repo, args, options, result, context) {
  // not resolveCommonDir: a timeout is this repository's error, also in a dry
  // run that starts no other git call
  const key = `${resolveGitLocation(repo.path, context).commonDir}\0${args.join(" ")}`;
  const existing = context.shared.get(key);
  if (!existing) {
    const entry = { owner: repo.name, promise: null };
    context.shared.set(key, entry);
    entry.promise = executeGitCommand(repo.path, args, options, result);
    await entry.promise;
    return;
  }

  const waited = {
    command: ["git", ...args].join(" "),
    dryRun: options.dryRun,
    skipped: true,
    sharedWith: existing.owner
  };
  result.actions.push(waited);
  try {
    await existing.promise;
  } catch (error) {
    // The fetch this repository waited for failed, so no fetch succeeded
    // for it: an error row lists only commands that completed.
    const index = result.actions.indexOf(waited);
    if (index !== -1) {
      result.actions.splice(index, 1);
    }
    throw error;
  }
}

// True when `git fetch --all` will not refresh refs/remotes/origin/<branch>.
function needsTargetFetch(repoPath, branch) {
  const skipAll = runGit(repoPath, ["config", "--type=bool", "--get", "remote.origin.skipFetchAll"], {
    allowFailure: true
  });
  if (skipAll.code === 0 && skipAll.stdout.trim() === "true") {
    return true;
  }
  return targetRefspecMissing(repoPath, branch);
}

// True when origin's configured fetch refspecs do not map the branch onto
// refs/remotes/origin/<branch> (no mapping, or an exclusion matches).
function targetRefspecMissing(repoPath, branch) {
  const refspecs = runGit(repoPath, ["config", "--get-all", "remote.origin.fetch"], {
    allowFailure: true
  });
  const specs = refspecs.code === 0 ? refspecs.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  const ref = `refs/heads/${branch}`;
  const excluded = specs.some(
    (spec) => spec.startsWith("^") && matchRefPattern(spec.slice(1), ref) !== null
  );
  if (excluded) {
    return true;
  }
  return !specs.some((spec) => refspecMapsBranch(spec, branch));
}

function matchRefPattern(pattern, ref) {
  const star = pattern.indexOf("*");
  if (star === -1) {
    return pattern === ref ? "" : null;
  }
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (ref.length < prefix.length + suffix.length || !ref.startsWith(prefix) || !ref.endsWith(suffix)) {
    return null;
  }
  return ref.slice(prefix.length, ref.length - suffix.length);
}

function refspecMapsBranch(refspec, branch) {
  let spec = refspec.trim();
  if (!spec || spec.startsWith("^")) {
    return false;
  }
  if (spec.startsWith("+")) {
    spec = spec.slice(1);
  }
  const colon = spec.indexOf(":");
  if (colon === -1) {
    return false;
  }
  const captured = matchRefPattern(spec.slice(0, colon), `refs/heads/${branch}`);
  if (captured === null) {
    return false;
  }
  return spec.slice(colon + 1).replace("*", captured) === `refs/remotes/origin/${branch}`;
}

// git-batch runs git inside directories it did not create, and a repository's
// own config can name a program git then starts. The decision procedure for
// every git process (docs/commands.md, "Repositories git-batch scans", has the
// measured list and what stays open):
//
// 1. Fixed overrides. Keys with one name are overridden on the command line,
//    which git reads after every config file (GIT_HARDENING_CONFIG below), or
//    through the environment and an option after the subcommand where a -c
//    pair does not hold:
//      core.gitProxy   git keeps the first value it reads, so
//                      GIT_PROXY_COMMAND="" is set instead (unless the
//                      operator's own environment sets it)
//      gpg.program     started when a merge verifies commit signatures;
//                      branch.<name>.mergeOptions is parsed after the config,
//                      so the merge gets --no-verify-signatures as an option.
//                      Also started when the merged ref points at a signed
//                      tag object, which that option does not cover: the
//                      merge is given the commit the ref peels to
//                      (GIT_HARDENING_REWRITES)
// 2. Hooks defined in config (hook.<name>.*) have free names and ignore
//    core.hooksPath. No single switch turns them off in the git this was
//    measured with, so they are listed and each is switched off by name
//    (readHookListing). The listing is read as bytes and the repository is
//    refused, with no further git process, when it cannot be read, when a
//    name is not valid UTF-8 or holds "=" or a line break (it could not be
//    passed back to git unchanged), or when the repository's own config has
//    an includeIf "onbranch:" key (its hooks would change with the branch).
//    The same listing also refuses a call that may use the network (fetch,
//    checkout, merge; not the read-only ones) when the repository's own
//    config has a setting that changes how the server certificate is checked
//    (CERTIFICATE_CHECK_SETTINGS). A -c pair cannot override those: a key
//    with a URL wins over the generic one, and a CA path has no neutral value.
//    It also refuses checkout and merge unless the repository has a layout
//    whose git directory and config no commit can change (layoutRefusal). A
//    fetch git starts while it writes files, and every later call, reads the
//    config again.
// 3. The listing is taken again right before every call that is not
//    read-only (fetch, checkout, merge), and never reused across such a
//    call: read-only calls share one listing until the next such call.
//    A listing holds for the config as it is read at that moment. Between
//    the listing and the end of the git process it was taken for (a fetch
//    over several remotes starts one process per remote, each reading the
//    config again) the config can still change. git-batch itself does not
//    change it then: sync merges and checks out only after every fetch of
//    the run has ended, one repository at a time (runSync). Another process
//    can; the docs list that as open.
// 4. git-batch does not recurse into submodules: their own config is not
//    part of the listing. status still starts "git status" inside a
//    submodule to see whether it is modified; that child gets the -c pairs
//    of its parent.
//
// Not overridden (the docs list them as open, with the reason for each):
// core.sshCommand, credential.helper, remote.<name>.uploadpack, filter and
// merge drivers named in gitattributes, remote helpers reached through an
// alias, and include.path.
const GIT_HARDENING_CONFIG = [
  // a bare repository found by walking up from a folder that only looks like
  // a repository
  ["safe.bareRepository", "explicit"],
  // git then refuses to write, from a commit, a name that HFS+ or NTFS reads
  // as ".git"; the layout rule relies on it, and a repository could turn it off
  ["core.protectHFS", "true"],
  ["core.protectNTFS", "true"],
  // a program run on every status
  ["core.fsmonitor", "false"],
  // the hooks directory (post-checkout, post-merge, reference-transaction)
  ["core.hooksPath", os.devNull],
  // the ext:: transport, which runs a command as a remote
  ["protocol.ext.allow", "never"],
  // a program run on fetch when alternates exist
  ["core.alternateRefsCommand", ""],
  // a program git asks for a password (empty: none)
  ["core.askPass", ""],
  // fetch and checkout would otherwise run git inside submodules, under the
  // submodule's own config
  ["fetch.recurseSubmodules", "false"],
  ["submodule.recurse", "false"],
  // fetch and merge would otherwise start "git maintenance run --auto",
  // which can run gc.recentObjectsHook
  ["maintenance.auto", "false"]
];

// Options placed right after the subcommand: git parses the real command
// line after branch.<name>.mergeOptions, so these win over both.
// --no-stat: no summary after the merge, git-batch reads none. It needs the
// changed blobs, which a partial clone fetches then, in a process that reads
// the config again, after the merge has written its files.
const GIT_HARDENING_OPTIONS = new Map([["merge", ["--no-verify-signatures", "--no-stat"]]]);

// Rewrites of the arguments after the subcommand. merge: every revision is
// passed as "<rev>^{commit}". A remote-tracking ref can point at an annotated
// tag object; git would read that tag for the merge message and start
// gpg.program on its signature. The commit it peels to has no tag to read,
// and a fast-forward ends on the same commit either way. Actions and dry-run
// output keep showing the ref as the caller named it.
const GIT_HARDENING_REWRITES = new Map([
  ["merge", (rest) => rest.map((arg) => (arg.startsWith("-") ? arg : `${arg}^{commit}`))]
]);

// Subcommands that may fetch objects: fetch itself, and merge and checkout,
// which lazy-fetch a missing blob in a partial clone. They keep lazy fetching
// and the transport allow-list; every other command gets neither.
const FETCHING_SUBCOMMANDS = new Set(["fetch", "merge", "checkout"]);

// Subcommands, in the forms git-batch uses, that update no ref, no index and
// no worktree file: git runs no hook for them and they change neither HEAD
// nor the config. Any subcommand not named here counts as able to do both.
const READ_ONLY_SUBCOMMANDS = new Set([
  "check-ref-format",
  "config",
  // for-each-ref in the form sync uses it (a ref listing with --contains and
  // --format over refs/heads/): it reads refs and the object store, writes no
  // ref, no index and no worktree file, and so runs no hook.
  "for-each-ref",
  "rev-list",
  "rev-parse",
  "show-ref",
  "status",
  "symbolic-ref"
]);

// The one place that decides the fixed overrides: both runners call it, so a
// call site cannot start git without it. Returns the -c arguments to put
// before the subcommand and the environment additions (they win over the
// caller's env). hookNames are the config-defined hooks of the repository,
// each switched off with hook.<name>.enabled=false. An empty name gives
// hook..enabled=false: git 2.54.0 reads that as the hook a section without a
// name defines; git 2.56.1 defines no hook from a [hook] section without a
// name, still one from [hook ""], and takes the override without an error in
// both cases (measured on those two versions).
function gitHardening({ fetching = false, hookNames = [] } = {}) {
  const configArgs = [];
  for (const [key, value] of GIT_HARDENING_CONFIG) {
    configArgs.push("-c", `${key}=${value}`);
  }
  for (const name of hookNames) {
    configArgs.push("-c", `hook.${name}.enabled=false`);
  }
  const env = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PROXY_COMMAND: ""
  };
  if (!fetching) {
    // No transport may start and no promisor remote may be asked for objects.
    env.GIT_NO_LAZY_FETCH = "1";
    env.GIT_ALLOW_PROTOCOL = "";
  }
  return { configArgs, env };
}

// Every config key git sees for the repository, with the scope of the file it
// comes from: "<scope> NUL <key> NUL" per entry, keys only.
const HOOK_LISTING_ARGS = ["config", "--list", "-z", "--name-only", "--show-scope"];

// Scopes a scanned repository cannot write: the operator's own files and
// command line.
const OPERATOR_CONFIG_SCOPES = new Set(["system", "global", "command"]);

// The settings of the http section that switch off or redirect the check of
// the server certificate, lowercased: the last part of http.<setting> and of
// http.<url>.<setting>. Proxy, proxy TLS and client certificate settings are
// not among them.
const CERTIFICATE_CHECK_SETTINGS = new Set([
  "sslverify",
  "sslcainfo",
  "sslcapath",
  "sslbackend",
  "schannelcheckrevoke",
  "schannelusesslcainfo",
  "pinnedpubkey",
  "sslversion",
  "sslcipherlist"
]);

// The calls that write files of a commit into the worktree and may start a
// lazy fetch while they do.
const WORKTREE_WRITING_SUBCOMMANDS = new Set(["checkout", "merge"]);

// include.path and includeIf.<condition>.path, lowercased. The condition may
// not hold: the listing does not say.
function isIncludeKey(key) {
  return key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"));
}

// A submodule's git directory, with "/" as separator: below .git/modules, and
// for a submodule of a linked worktree below .git/worktrees/<name>/modules.
const SUBMODULE_GIT_DIR = /\/\.git\/(?:worktrees\/[^/]+\/)?modules\/./;

function isSubmoduleGitDir(directory) {
  return SUBMODULE_GIT_DIR.test(directory.split(path.sep).join("/"));
}

// The directory a pointer file (.git, commondir) names, walked from `base` one
// segment at a time, as its name is on disk. Null when the file or a segment
// is a symbolic link: git resolves a link without a word, and a commit can
// move one. climbs: the path has ".." after a folder name, where a commit that
// turns that folder into a link would change where the path leads.
function pointedDirectory(base, file, prefix) {
  if (fs.lstatSync(file).isSymbolicLink()) {
    return null;
  }
  const target = fs.readFileSync(file, "utf8").slice(prefix.length).replace(/[\r\n]+$/, "");
  const { root } = path.parse(target);
  let current = root || base;
  let named = false;
  let climbs = false;
  for (const segment of target.slice(root.length).split(path.sep === "\\" ? /[\\/]/ : "/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      climbs ||= named;
    } else {
      named = true;
    }
    // no link was followed to get here, so the parent by name is the parent
    current = segment === ".." ? path.dirname(current) : path.join(current, segment);
    if (fs.lstatSync(current).isSymbolicLink()) {
      return null;
    }
  }
  return { directory: fs.realpathSync.native(current), climbs };
}

// Whether the back pointer in a linked worktree's git directory names the .git
// file that led there.
function namesBack(gitDir, dotGit) {
  try {
    const named = fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").replace(/[\r\n]+$/, "");
    return fs.realpathSync.native(path.resolve(gitDir, named)) === fs.realpathSync.native(dotGit);
  } catch {
    // no back pointer, or one that names a folder that is gone
    return false;
  }
}

// The one rule for checkout and merge, for full and partial clones alike: they
// run only where no commit can change the config git reads. Accepted are a
// .git folder, a linked worktree and a submodule, each with its git directory
// and common directory at or below a ".git" folder, which git never writes
// from a commit, and reached without a symbolic link. A .git file may name
// neither of the two inside the work tree. Returns why a repository
// is refused and what to do about it, or null. No reason names a config value
// or a URL of the repository.
function layoutRefusal(repoPath, ownInclude) {
  // the folder as it is on disk: the path to it may pass through a link
  const root = fs.realpathSync.native(repoPath);
  // one directory per call, so a line break in a path cannot split it
  const ask = (option) =>
    fs.realpathSync.native(
      path.resolve(root, runGit(repoPath, ["rev-parse", option]).stdout.replace(/\n$/, ""))
    );
  const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

  if (ask("--show-toplevel") !== root) {
    return "git uses another work tree than the scanned folder; remove that setting from its config";
  }
  const dotGit = path.join(root, ".git");
  const entry = fs.lstatSync(dotGit);
  if (entry.isSymbolicLink()) {
    return "its .git is a symbolic link; put the git directory itself in its place";
  }
  const pointerFile = !entry.isDirectory();
  const gitPointer = pointerFile ? pointedDirectory(root, dotGit, "gitdir: ") : { directory: dotGit };
  if (gitPointer === null) {
    return "its .git file reaches the git directory through a symbolic link; write the real path into the file";
  }
  if (gitPointer.climbs) {
    return "its .git file goes back up with .. after a folder name; write the real path into the file";
  }
  const gitDir = gitPointer.directory;
  const commonFile = path.join(gitDir, "commondir");
  const commonPointer = lstat(commonFile) ? pointedDirectory(gitDir, commonFile, "") : { directory: gitDir };
  if (commonPointer === null) {
    return "its commondir file reaches the common directory through a symbolic link; write the real path into the file";
  }
  if (commonPointer.climbs) {
    return "its commondir file goes back up with .. after a folder name; write the real path into the file";
  }
  const commonDir = commonPointer.directory;
  // what was read here has to be what git reads
  if (ask("--absolute-git-dir") !== gitDir || ask("--git-common-dir") !== commonDir) {
    return "git reads another git directory than its .git and commondir files name; check those two files";
  }

  // before the shapes: a ".git" folder above the work tree says nothing about
  // what a commit can write below it
  const worktree = path.join(root, path.sep);
  const inWorktree = (directory) => path.join(directory, path.sep).startsWith(worktree);
  if (pointerFile && (inWorktree(gitDir) || inWorktree(commonDir))) {
    return "its .git file leads to a git directory or common directory inside its work tree, where a commit can write; move the git directory out of the work tree";
  }

  if (!pointerFile) {
    if (commonDir !== gitDir) {
      return "its .git folder has a commondir file that names another folder; remove that file";
    }
  } else if (commonDir !== gitDir) {
    // a linked worktree
    if (path.dirname(gitDir) !== path.join(commonDir, "worktrees")) {
      return "its git directory does not lie in the worktrees folder of its common directory; add the worktree again with git worktree add";
    }
    if (path.basename(commonDir) !== ".git" && !isSubmoduleGitDir(commonDir)) {
      return (
        "its common directory is neither a .git folder nor the git directory of a submodule, " +
        "as for a worktree of a bare repository; add the worktree from a clone with a .git folder"
      );
    }
    if (!namesBack(gitDir, dotGit)) {
      return "its git directory does not name its .git file back; run git worktree repair in it";
    }
  } else if (!isSubmoduleGitDir(gitDir)) {
    return (
      "its git directory is neither its .git folder nor below a .git/modules folder, " +
      "as after --separate-git-dir; move the git directory back to .git"
    );
  }

  if (!lstat(path.join(commonDir, "config"))?.isFile()) {
    return "its config is a symbolic link or not a regular file; replace it with a regular file";
  }
  if (lstat(path.join(gitDir, "config.worktree"))?.isFile() === false) {
    return "its config.worktree is a symbolic link or not a regular file; replace it with a regular file or remove it";
  }
  if (ownInclude) {
    return 'its own config includes a file; remove the include, or move it to your global git config, for one folder with includeIf "gitdir:<folder>/"';
  }
  return null;
}

const NUL_BYTE = 0;
const DOT_BYTE = 0x2e;

// Names of the hooks the repository's config defines right now, read from
// the bytes of the listing. A hook key is any key of the section "hook": git
// takes the text between the first and the last dot as the hook name, dots
// included and cased as written, and a key without that part (hook.event)
// stands for the empty name. Measured: git 2.54.0 runs a hook defined that
// way, git 2.56.1 lists the key and defines no hook from it; the empty name
// is switched off on both. Throws a refusal, see point 2 above; `subcommand`
// is the call the listing is for, none for a shared read-only listing. The
// certificate refusal is marked networkOnly: the local calls of the same
// repository still run.
function parseHookListing(raw, refuse, repoPath, subcommand) {
  const fetching = FETCHING_SUBCOMMANDS.has(subcommand);
  const names = new Set();
  let ownInclude = false;
  let offset = 0;
  const field = () => {
    const end = raw.indexOf(NUL_BYTE, offset);
    if (end === -1) {
      throw refuse("its config listing cannot be read");
    }
    const bytes = raw.subarray(offset, end);
    offset = end + 1;
    return bytes;
  };
  while (offset < raw.length) {
    const scope = field().toString("latin1");
    // A scope is one lowercase word. Anything else means the fields are not
    // where this parser expects them, and a hook key could hide in between.
    if (!/^[a-z]+$/.test(scope)) {
      throw refuse("its config listing cannot be read");
    }
    const key = field();
    // latin1 maps every byte to one character: safe for the ASCII tests here
    const section = key.toString("latin1").toLowerCase();
    ownInclude ||= isIncludeKey(section) && !OPERATOR_CONFIG_SCOPES.has(scope);
    if (section.startsWith("hook.")) {
      const rest = key.subarray("hook.".length);
      const lastDot = rest.lastIndexOf(DOT_BYTE);
      const nameBytes = lastDot === -1 ? rest.subarray(0, 0) : rest.subarray(0, lastDot);
      const name = nameBytes.toString("utf8");
      // Strict: a name that does not come back as the same bytes (invalid
      // UTF-8 is replaced while decoding) would switch off some other name.
      if (!Buffer.from(name, "utf8").equals(nameBytes)) {
        throw refuse("its config defines a hook whose name is not valid UTF-8");
      }
      if (name.includes("=") || name.includes("\n")) {
        throw refuse("its config defines a hook whose name cannot be passed to git safely");
      }
      names.add(name);
    } else if (section.startsWith("includeif.onbranch:") && !OPERATOR_CONFIG_SCOPES.has(scope)) {
      throw refuse(
        "its config has an includeIf onbranch include, so the hooks it defines depend on the checked-out branch"
      );
    } else if (fetching && section.startsWith("http.") && !OPERATOR_CONFIG_SCOPES.has(scope)) {
      // the last dot: a URL between "http." and the setting holds dots itself
      const setting = section.slice(section.lastIndexOf(".") + 1);
      if (CERTIFICATE_CHECK_SETTINGS.has(setting)) {
        // Names the setting only: the URL part of a key can hold credentials.
        const refusal = refuse(
          `its own config changes how the server certificate of a fetch is checked (http setting "${setting}"); ` +
            'move it to your global git config, for one folder with includeIf "gitdir:<folder>/"'
        );
        refusal.networkOnly = true;
        throw refusal;
      }
    }
  }
  if (WORKTREE_WRITING_SUBCOMMANDS.has(subcommand)) {
    const reason = layoutRefusal(repoPath, ownInclude);
    if (reason) {
      throw refuse(`checkout and merge need a git directory and config that no commit can change, and ${reason}`);
    }
  }
  return [...names].sort();
}

const LISTING_FAILURE_MAX = 200;

// Why the listing call failed, for the refusal message: what git wrote to
// stderr, else how the process ended. Never its stdout: that is the listing,
// the key names of every config file git read, the operator's own included.
// At most LISTING_FAILURE_MAX characters of it.
function listingFailure(error) {
  // runGit attaches what execFileSync threw
  const { cause } = error;
  if (cause.code === "ENOBUFS") {
    // more output than the runner buffers
    return "the config listing is larger than git-batch reads";
  }
  const stderr = cause.stderr ? String(cause.stderr).trim() : "";
  const ending = [
    cause.code,
    typeof cause.status === "number" ? `exit ${cause.status}` : null,
    cause.signal
  ].filter(Boolean);
  const text = stderr || `git config: ${ending.join(", ")}`;
  return text.length > LISTING_FAILURE_MAX ? `${text.slice(0, LISTING_FAILURE_MAX)}...` : text;
}

function readHookListing(repoPath, subcommand) {
  const refuse = (why) => new Error(`${path.basename(repoPath)}: refusing to run git, ${why}`);
  let listing;
  try {
    // Without allowFailure: any exit other than 0 and a git stopped by a
    // signal both throw, and neither reads as "no hooks".
    listing = runGit(repoPath, HOOK_LISTING_ARGS, { hookListing: true });
  } catch (error) {
    // no refusal: the row keeps the reason
    if (error instanceof GitTimeoutError) {
      throw error;
    }
    throw refuse(`cannot list the hooks its config defines (${listingFailure(error)})`);
  }
  return parseHookListing(listing.stdout, refuse, repoPath, subcommand);
}

// Listings shared by read-only calls: repository path to hook names. Dropped
// when main() starts and when a call that is not read-only has ended.
const hookListingCache = new Map();

function hookNamesForCall(repoPath, subcommand) {
  if (!READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    // This call may run a hook, move HEAD or change the config: it gets a
    // listing of its own, taken now and not stored.
    return readHookListing(repoPath, subcommand);
  }
  if (!hookListingCache.has(repoPath)) {
    hookListingCache.set(repoPath, readHookListing(repoPath));
  }
  return hookListingCache.get(repoPath);
}

// A git process has ended. After one that is not read-only, the stored
// listing may describe the state before it: the next read-only call lists
// again.
function afterGitCall(repoPath, args) {
  if (!READ_ONLY_SUBCOMMANDS.has(args[0])) {
    hookListingCache.delete(repoPath);
  }
}

// Variables that choose which repository, work tree, index, object store or
// ref store a git process operates on, or which config file it reads. Every
// git process git-batch starts is pointed at one repository by `-C`, so none
// of these may reach it: a value from the caller's environment (or from a
// caller's env additions) would move the call to a different repository than
// the row names. They are dropped from the merged environment below, the one
// place every runner, the hook listing included, gets its environment from.
// Every other variable keeps its effect.
const DROPPED_GIT_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_REF_STORAGE_FORMAT",
  "GIT_REFERENCE_BACKEND",
  "GIT_CONFIG"
];

function hardenedGit(repoPath, args, extraOptions) {
  // A repository that had a local call stopped is not asked again in this run.
  const stopped = gitRuns.getStore()?.stopped.get(path.resolve(repoPath));
  if (stopped) {
    throw stopped;
  }
  const [subcommand, ...rest] = args;
  // The listing call itself defines nothing to switch off by name.
  const hookNames = extraOptions.hookListing ? [] : hookNamesForCall(repoPath, subcommand);
  const { configArgs, env } = gitHardening({
    fetching: FETCHING_SUBCOMMANDS.has(subcommand),
    hookNames
  });
  const inherited = { ...process.env, ...extraOptions.env };
  for (const name of DROPPED_GIT_ENV_VARS) {
    delete inherited[name];
  }
  // Stop git walking up past the repository: a child whose `.git` is empty
  // or damaged would otherwise find the repository that contains the
  // scanned folder and act on it. The ceiling is the parent of the
  // repository, in front of any inherited value. git compares the ceiling
  // with the name on disk, so a root typed in another case or Unicode form
  // needs the native real path; realpathSync alone keeps the typed form.
  // The spelled parent stays when it cannot be resolved. A parent
  // containing the delimiter cannot be expressed in this variable, so
  // the ceiling is left to the inherited value alone then.
  const ceilingParent = path.dirname(path.resolve(repoPath));
  let realCeilingParent = ceilingParent;
  try {
    realCeilingParent = fs.realpathSync.native(ceilingParent);
  } catch {
    // keep the spelled parent
  }
  if (!realCeilingParent.includes(path.delimiter)) {
    env.GIT_CEILING_DIRECTORIES = inherited.GIT_CEILING_DIRECTORIES
      ? `${realCeilingParent}${path.delimiter}${inherited.GIT_CEILING_DIRECTORIES}`
      : realCeilingParent;
  }
  if (inherited.GIT_PROXY_COMMAND !== undefined) {
    // The operator's own proxy setting: git then ignores core.gitProxy.
    delete env.GIT_PROXY_COMMAND;
  }
  const rewrite = GIT_HARDENING_REWRITES.get(subcommand);
  return {
    // Windows looks up git.exe in the child's cwd first: a git.exe planted in
    // the scanned repository would run instead of git. The child starts in
    // the node binary's directory and reaches the repository through -C,
    // which comes before the -c pairs and the subcommand.
    cwd: path.dirname(process.execPath),
    args: [
      "-C",
      path.resolve(repoPath),
      ...configArgs,
      subcommand,
      ...(GIT_HARDENING_OPTIONS.get(subcommand) || []),
      ...(rewrite ? rewrite(rest) : rest)
    ],
    env: { ...inherited, ...env }
  };
}

// The only synchronous start of git. Every call has the time limit of the run
// (the default outside a run) and SIGKILL at it; a stopped call throws a
// GitTimeoutError, with allowFailure too. git gets no process group of its own
// here, so a program it started can survive the kill.
function runGit(repoPath, args, extraOptions = {}) {
  const run = gitRuns.getStore();
  const timeoutMs = run ? run.timeoutMs : gitTimeoutMs();
  // Outside the try: a refusal must reach the caller even with allowFailure.
  const hardened = hardenedGit(repoPath, args, extraOptions);
  const calledAt = performance.now();
  try {
    const stdout = execFileSync("git", hardened.args, {
      cwd: hardened.cwd,
      env: hardened.env,
      // the hook listing is parsed as bytes
      encoding: extraOptions.hookListing ? "buffer" : "utf8",
      maxBuffer: extraOptions.hookListing ? HOOK_LISTING_MAX_BUFFER : gitLimits.maxBuffer,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      killSignal: "SIGKILL"
    });

    return {
      code: 0,
      stdout,
      stderr: ""
    };
  } catch (error) {
    if (error.code === "ETIMEDOUT") {
      // before allowFailure: a cut-off call must not read as an answer
      const timeout = new GitTimeoutError(repoPath, args, timeoutMs);
      run?.stopped.set(path.resolve(repoPath), timeout);
      throw timeout;
    }
    if (error.code === "ENOBUFS") {
      // Cut-off output is neither a result nor a git failure, with or without
      // allowFailure: say what happened instead of passing on its first bytes.
      const limit = extraOptions.hookListing ? HOOK_LISTING_MAX_BUFFER : gitLimits.maxBuffer;
      throw new Error(
        `${path.basename(repoPath)}: git ${args[0]} printed more than ${formatByteLimit(limit)}; git-batch stops reading there`,
        { cause: error }
      );
    }
    if (extraOptions.allowFailure) {
      return {
        code: typeof error.status === "number" ? error.status : 1,
        stdout: error.stdout ? String(error.stdout) : "",
        stderr: error.stderr ? String(error.stderr) : ""
      };
    }

    const stderr = error.stderr ? String(error.stderr).trim() : "";
    const stdout = error.stdout ? String(error.stdout).trim() : "";
    throw new Error(stderr || stdout || `git ${args.join(" ")} failed`, { cause: error });
  } finally {
    // a call that throws held the loop as long as one that returns
    heldMs += performance.now() - calledAt;
    afterGitCall(repoPath, args);
  }
}

function formatByteLimit(bytes) {
  return bytes % MIB === 0 ? `${bytes / MIB} MiB` : `${bytes} bytes`;
}

// A git call stopped at its time limit. reason ends up in the repository's
// result (repoError).
class GitTimeoutError extends Error {
  constructor(repoPath, args, timeoutMs) {
    super(
      `${path.basename(repoPath)}: git ${args[0]} did not finish within ${timeoutMs / 1000} s and was stopped`
    );
    this.name = "GitTimeoutError";
    this.reason = "timeout";
  }
}

// Process groups of git calls that run with a time limit. Such a call starts
// in a group of its own, so that the limit can stop git and everything git
// started; a Ctrl-C then no longer reaches it through the terminal, and the
// signal handlers below stop these groups instead. They are installed while
// at least one group is live, so a caller that embeds this module keeps its
// own signal behaviour in between.
const liveGroups = new Set();
const INTERRUPT_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"];
const signalListeners = new Map();
const CAN_KILL_GROUP = process.platform !== "win32";

function killGroup(child) {
  try {
    if (CAN_KILL_GROUP) {
      process.kill(-child.pid, "SIGKILL");
    } else {
      child.kill("SIGKILL");
    }
  } catch (error) {
    // the group is already gone
  }
}

function trackGroup(child) {
  // not the group set: the handlers can still be installed with no group left
  // (untrackGroup), and there is exactly one set of them
  if (signalListeners.size === 0) {
    for (const signal of INTERRUPT_SIGNALS) {
      const listener = () => {
        for (const live of liveGroups) {
          killGroup(live);
        }
        // The killed children are only dropped when they close. Until then
        // a limited fetch started by an embedding caller must see an empty
        // set, so that it installs the handlers again.
        liveGroups.clear();
        // Remove every handler, then end by the same signal so that a parent
        // shell sees a signal death (128 + n) and its loop stops. Another
        // listener of this signal (an embedding caller) has already been
        // called for this delivery, so the signal is only re-raised when
        // none is left: Node's default disposition then ends the process.
        removeSignalListeners();
        if (process.listenerCount(signal) === 0) {
          process.kill(process.pid, signal);
        }
      };
      signalListeners.set(signal, listener);
      process.on(signal, listener);
    }
  }
  liveGroups.add(child);
}

// done() settles the call of this group. A signal that arrived while a
// synchronous git call held the event loop is delivered only when the loop
// polls again, and removing the handlers before that drops it: the run would
// go on. So the handlers of the last group are removed after the next poll,
// unless a group is live by then, and its call settles after that. Two
// setImmediate steps: the first can run in a turn whose poll is already over.
function untrackGroup(child, done) {
  liveGroups.delete(child);
  if (liveGroups.size > 0) {
    done();
    return;
  }
  setImmediate(() =>
    setImmediate(() => {
      if (liveGroups.size === 0) {
        removeSignalListeners();
      }
      done();
    })
  );
}

function removeSignalListeners() {
  for (const [signal, listener] of signalListeners) {
    process.removeListener(signal, listener);
  }
  signalListeners.clear();
}

// extraOptions.timeoutMs (above 0): the call runs in a process group of its
// own and the whole group is killed when the time is up. The time runGit holds
// the event loop meanwhile is not part of that time. Without allowFailure
// the promise rejects with a GitTimeoutError; with it, the result carries
// timedOut: true (and code 1), so no caller reads a stopped call as an
// ordinary failure by accident. Output is capped at gitLimits.maxBuffer
// bytes per stream, counted in bytes (not characters), exactly as the
// synchronous runner caps it: past the limit the call is stopped the same
// way and rejects with the same message, even with allowFailure.
function runGitAsync(repoPath, args, extraOptions = {}) {
  return new Promise((resolve, reject) => {
    let hardened;
    try {
      hardened = hardenedGit(repoPath, args, extraOptions);
    } catch (error) {
      // A refusal rejects even with allowFailure: nothing was started.
      reject(error);
      return;
    }
    const timeoutMs = extraOptions.timeoutMs > 0 ? extraOptions.timeoutMs : 0;
    const limit = gitLimits.maxBuffer;
    const child = spawn("git", hardened.args, {
      cwd: hardened.cwd,
      env: hardened.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: timeoutMs > 0 && CAN_KILL_GROUP
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timer = null;
    let settled = false;
    const tracked = timeoutMs > 0 && CAN_KILL_GROUP && child.pid !== undefined;
    // Each way the call ends goes through here once, guarded by `settled`: a
    // call that was stopped still closes later. done() settles the promise.
    const finish = (done) => {
      if (timer) {
        clearTimeout(timer);
      }
      if (tracked) {
        untrackGroup(child, done);
      } else {
        done();
      }
    };
    if (tracked) {
      trackGroup(child);
    }
    // After a kill: nothing of the child keeps this process running, also not
    // a git that does not end (uninterruptible I/O).
    const releaseChild = () => {
      if (child.stdout) {
        child.stdout.destroy();
      }
      if (child.stderr) {
        child.stderr.destroy();
      }
      child.unref();
    };
    const stopForLimit = () => {
      if (settled) {
        return;
      }
      settled = true;
      // As at the time limit: end the process group when the call runs in
      // one of its own, otherwise end git itself. Without a time limit git
      // shares git-batch's group, so only git itself is ended there.
      if (tracked) {
        killGroup(child);
      } else {
        child.kill("SIGKILL");
      }
      // a process that left the group may still hold the pipes
      releaseChild();
      afterGitCall(repoPath, args);
      finish(() =>
        reject(
          new Error(
            `${path.basename(repoPath)}: git ${args[0]} printed more than ${formatByteLimit(limit)}; git-batch stops reading there`
          )
        )
      );
    };
    // The value of heldMs up to which the limit of this call has been
    // extended. It starts at the value of now: what was held before this call
    // started is not its time.
    let heldGranted = heldMs;
    const armLimit = (ms) => {
      timer = setTimeout(stopAtTimeLimit, ms);
    };
    const stopAtTimeLimit = () => {
      if (settled) {
        return;
      }
      // Held time not granted yet is granted now, by arming the timer again:
      // the loop reads what git has written or how it ended before the limit
      // is judged again. Only a call with nothing left to grant is stopped.
      const owed = heldMs - heldGranted;
      if (owed > 0) {
        heldGranted = heldMs;
        armLimit(owed);
        return;
      }
      settled = true;
      killGroup(child);
      // a process that left the group may still hold the pipes
      releaseChild();
      afterGitCall(repoPath, args);
      finish(() => {
        if (extraOptions.allowFailure) {
          resolve({
            code: 1,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            timedOut: true
          });
        } else {
          reject(new GitTimeoutError(repoPath, args, timeoutMs));
        }
      });
    };
    if (timeoutMs > 0) {
      armLimit(timeoutMs);
    }

    // Buffers, not decoded strings: the byte count is what the limit reads,
    // and joining the buffers before decoding keeps a multi-byte character
    // split over two chunks intact.
    child.stdout.on("data", (chunk) => {
      if (settled) {
        return;
      }
      if (stdoutBytes + chunk.length > limit) {
        stopForLimit();
        return;
      }
      stdoutBytes += chunk.length;
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (settled) {
        return;
      }
      if (stderrBytes + chunk.length > limit) {
        stopForLimit();
        return;
      }
      stderrBytes += chunk.length;
      stderrChunks.push(chunk);
    });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      finish(() => {
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        if (extraOptions.allowFailure) {
          resolve({
            code: 1,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: stderr || String(error)
          });
          return;
        }
        reject(error);
      });
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      afterGitCall(repoPath, args);
      finish(() => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const exitCode = typeof code === "number" ? code : 1;
        if (exitCode === 0 || extraOptions.allowFailure) {
          resolve({ code: exitCode, stdout, stderr });
          return;
        }

        const stderrText = stderr.trim();
        const stdoutText = stdout.trim();
        reject(new Error(stderrText || stdoutText || `git ${args.join(" ")} failed`));
      });
    });
  });
}

function normalizeFetchConcurrency(value) {
  const numeric = Number.isInteger(value) ? value : Number.parseInt(String(value || ""), 10);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric;
  }
  return DEFAULT_FETCH_CONCURRENCY;
}

async function runParallelLimit(items, limit, worker) {
  if (items.length === 0) {
    return [];
  }

  const results = new Array(items.length);
  let nextIndex = 0;

  async function consume() {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) {
        return;
      }
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => consume()));
  return results;
}

function normalizeCounts(counts) {
  return {
    staged: counts && typeof counts.staged === "number" ? counts.staged : 0,
    unstaged: counts && typeof counts.unstaged === "number" ? counts.unstaged : 0,
    untracked: counts && typeof counts.untracked === "number" ? counts.untracked : 0
  };
}

// The text row of a symbolic link that names a repository. Every command
// prints it the same way: name, outcome, and the path of the link itself (the
// target is not read and not shown). The path is quoted when it holds
// whitespace, like any other value of a key=value row.
function skippedRepoText(entry) {
  return `${terminalSafe(entry.repo)}: outcome=${SKIPPED_SYMLINK_OUTCOME} path=${formatTextValue(entry.path)}`;
}

// `repoCount` is how many repositories the run discovered, before the command
// dropped any of them (`dirty` leaves the clean ones out). A caller that does
// not say takes its rows to be everything found, so the message of an empty
// level stays the one about the level: a level with only clean repositories
// is not an empty one, and `dirty` answers for itself below.
function printResults(command, results, io, repoCount = null) {
  const discoveredCount = typeof repoCount === "number" ? repoCount : results.length;
  if (discoveredCount === 0) {
    io.out("No git repositories found on this level.");
    return;
  }

  if (command === "status") {
    for (const entry of results) {
      if (entry.outcome === SKIPPED_SYMLINK_OUTCOME) {
        io.out(skippedRepoText(entry));
        continue;
      }
      if (entry.outcome === "error") {
        io.out(`${terminalSafe(entry.repo)}: outcome=error message=${terminalSafe(entry.error)}`);
        continue;
      }
      const counts = normalizeCounts(entry.counts);
      const outcomeSuffix = entry.outcome && entry.outcome !== "ok"
        ? ` outcome=${terminalSafe(entry.outcome)}${entry.reason ? ` reason=${terminalSafe(entry.reason)}` : ""}`
        : "";
      io.out(
        `${terminalSafe(entry.repo)}: branch=${terminalSafe(entry.currentBranch)} target=${terminalSafe(entry.targetBranch || "-")} upstream=${terminalSafe(entry.upstream || "-")} ahead=${formatCount(entry.ahead)} behind=${formatCount(entry.behind)} clean=${entry.clean} staged=${counts.staged} unstaged=${counts.unstaged} untracked=${counts.untracked}${outcomeSuffix} target_ref=${terminalSafe(entry.targetRef || "-")} target_sha=${shortSha(entry.targetSha)} head_sha=${shortSha(entry.headSha)} ahead_of_target=${formatCount(entry.aheadOfTarget)} behind_target=${formatCount(entry.behindTarget)} worktree=${entry.worktree === true} common_dir=${formatTextValue(entry.commonDir)}`
      );
    }
    return;
  }

  if (command === "branches") {
    for (const entry of results) {
      if (entry.outcome === SKIPPED_SYMLINK_OUTCOME) {
        io.out(skippedRepoText(entry));
        continue;
      }
      if (entry.outcome === "error") {
        io.out(`${terminalSafe(entry.repo)}: outcome=error message=${terminalSafe(entry.error)}`);
        continue;
      }
      io.out(
        `${terminalSafe(entry.repo)}: current=${terminalSafe(entry.currentBranch)} target=${terminalSafe(entry.targetBranch || "-")}`
      );
    }
    return;
  }

  if (command === "fetch") {
    for (const entry of results) {
      if (entry.outcome === SKIPPED_SYMLINK_OUTCOME) {
        io.out(skippedRepoText(entry));
        continue;
      }
      if (entry.outcome === "error") {
        io.out(`${terminalSafe(entry.repo)}: outcome=error message=${terminalSafe(entry.error)}`);
        continue;
      }
      io.out(`${terminalSafe(entry.repo)}: ${renderActions(entry.actions)}`);
    }
    return;
  }

  if (command === "list") {
    for (const entry of results) {
      if (entry.outcome === SKIPPED_SYMLINK_OUTCOME) {
        io.out(skippedRepoText(entry));
        continue;
      }
      if (entry.outcome === "error") {
        io.out(`${terminalSafe(entry.repo)}: outcome=error message=${terminalSafe(entry.error)}`);
        continue;
      }
      io.out(`${terminalSafe(entry.repo)}: ${terminalSafe(entry.path)}`);
    }
    return;
  }

  if (command === "dirty") {
    if (results.length === 0) {
      io.out("No repositories with local changes found.");
      return;
    }

    for (const entry of results) {
      if (entry.outcome === SKIPPED_SYMLINK_OUTCOME) {
        io.out(skippedRepoText(entry));
        continue;
      }
      if (entry.outcome === "error") {
        io.out(`${terminalSafe(entry.repo)}: outcome=error message=${terminalSafe(entry.error)}`);
        continue;
      }
      const counts = normalizeCounts(entry.counts);
      io.out(
        `${terminalSafe(entry.repo)}: branch=${terminalSafe(entry.currentBranch)} staged=${counts.staged} unstaged=${counts.unstaged} untracked=${counts.untracked}`
      );
    }
    return;
  }

  for (const entry of results) {
    if (entry.outcome === SKIPPED_SYMLINK_OUTCOME) {
      io.out(skippedRepoText(entry));
      continue;
    }
    if (entry.outcome === "error") {
      const previousText = entry.previousBranch
        ? ` previous=${terminalSafe(entry.previousBranch)}`
        : "";
      io.out(
        `${terminalSafe(entry.repo)}: outcome=error message=${terminalSafe(entry.error)}${previousText}`
      );
      // an error row that ran something before it failed says so, the same
      // second line a successful row gets
      if (entry.actions && entry.actions.length > 0) {
        io.out(`  ${renderActions(entry.actions)}`);
      }
      continue;
    }
    const counts = normalizeCounts(entry.counts);
    const reasonText = entry.reason ? ` reason=${terminalSafe(entry.reason)}` : "";
    // Only the detached skip sets headSha, so the field appears on exactly
    // the rows that name a commit left in place. Full SHA, not the short one
    // the status columns print: the reader is meant to pass it to git.
    const headShaText = entry.headSha ? ` head_sha=${terminalSafe(entry.headSha)}` : "";
    const previousText = entry.previousBranch
      ? ` previous=${terminalSafe(entry.previousBranch)}`
      : "";
    io.out(
      `${terminalSafe(entry.repo)}: outcome=${terminalSafe(entry.outcome)} current=${terminalSafe(entry.currentBranch)}${previousText} target=${terminalSafe(entry.targetBranch || "-")} clean=${entry.clean} staged=${counts.staged} unstaged=${counts.unstaged} untracked=${counts.untracked}${reasonText}${headShaText}`
    );
    if (entry.actions && entry.actions.length > 0) {
      io.out(`  ${renderActions(entry.actions)}`);
    }
  }
}

// The error row of one repository. `known` is the result collected so far, or
// null when nothing was collected yet (the failure came before the first
// field). A row built from `known` keeps the fields the successful row would
// have carried at that point, with `outcome` flipped to "error" and the
// message in `error`. Its `actions` are the git commands that completed
// successfully before the failure: a command that failed or was stopped is
// not in there (executeGitCommand takes it back out), so an error row tells
// an automation caller how far the repository got.
function repoError(repo, error, known = null) {
  // a null reason is the success-row placeholder; an error row carries a
  // reason only when it is "timeout"
  const { reason, ...rest } = known || {};
  return {
    ...rest,
    repo: repo.name,
    path: repo.path,
    outcome: "error",
    error: error && error.message ? error.message : String(error),
    // only a call stopped at its time limit carries a reason
    ...(error && error.reason === "timeout" ? { reason: "timeout" } : {}),
    actions: (known && known.actions) || []
  };
}

function determineExitCode(command, results, strict) {
  // A skipped symbolic link is input git-batch did not act on, not a state of
  // a repository: it is never an error and never an actionable outcome, so
  // every decision below is made by the rows of the repositories it read.
  const acted = results.filter((entry) => entry.outcome !== SKIPPED_SYMLINK_OUTCOME);

  if (acted.some((entry) => entry.outcome === "error")) {
    return 1;
  }

  if (!strict) {
    return 0;
  }

  if (acted.length === 0) {
    return 0;
  }

  if (command === "sync") {
    return acted.some((entry) => entry.outcome !== "ok") ? 1 : 0;
  }

  if (command === "status") {
    // a dirty worktree and a --fetch that failed both make the row stale or
    // untrustworthy, so both are actionable under --strict; without --strict
    // a failed fetch stays a note on the row (the other fields still came
    // from local refs) and the run exits 0
    return acted.some((entry) => entry.clean === false || entry.outcome === "fetch_failed")
      ? 1
      : 0;
  }

  if (command === "dirty") {
    return acted.length > 0 ? 1 : 0;
  }

  if (command === "branches") {
    return acted.some((entry) => !entry.targetBranch) ? 1 : 0;
  }

  return 0;
}

function renderActions(actions) {
  return actions
    .map((action) =>
      action.skipped
        ? `${terminalSafe(action.command)} (shared with ${terminalSafe(action.sharedWith)})`
        : terminalSafe(action.command)
    )
    .join(" -> ");
}

// Neutralises terminal control characters in values that came from outside
// this process: repository and directory names, paths, git error text, and
// branch or ref names. Without it such a value can move the cursor, recolour
// the line, reorder the rest of the line on a bidi-aware terminal, or print a
// row that looks like another `git-batch` line. Same set and notation as the
// friction-log one-line helper: C0 (TAB, LF and CR included), DEL, every C1
// control, the Unicode line/paragraph separators and the bidi controls become
// visible escapes, `\xNN` below 0x80 and `\uNNNN` from 0x80 up. The
// separators are written as escapes in a string source so this file stays
// ASCII and the RegExp constructor accepts them (a regex literal may not
// contain them).
const CONTROL_RANGES_ABOVE_C0 =
  "\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069";
const TERMINAL_CONTROL_CHARS = new RegExp(`[\\x00-\\x1f${CONTROL_RANGES_ABOVE_C0}]`, "g");

function escapeControlChar(ch) {
  const code = ch.charCodeAt(0);
  return code < 0x80
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

function terminalSafe(value) {
  return String(value).replace(TERMINAL_CONTROL_CHARS, escapeControlChar);
}

// The JSON print of the same classes. C0 is left to JSON.stringify, which has
// already escaped it: the pretty-printed output holds real newlines and
// indentation, so escaping C0 after stringify would rewrite the formatting.
// DEL, every C1 control and the Unicode separators reach the terminal raw
// inside a JSON string, so they are escaped here, in the four-digit form the
// JSON grammar allows (`\xNN` is not JSON). The result is still valid JSON and
// parses to the same values: only the spelling inside a string changed.
const JSON_CONTROL_CHARS = new RegExp(`[${CONTROL_RANGES_ABOVE_C0}]`, "g");

function jsonSafe(value) {
  return String(value).replace(
    JSON_CONTROL_CHARS,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

// Control characters are escaped first, then the whitespace/quote rule: a
// value with a space is double-quoted (JSON string escaping) so the row still
// splits into key=value pairs on whitespace outside quotes. Escaping first
// means JSON quoting is no longer the only escape, so a value with a control
// character and no whitespace still cannot reach the terminal raw.
function formatTextValue(value) {
  if (!value) {
    return "-";
  }
  const safe = terminalSafe(value);
  return /\s|"/.test(safe) ? JSON.stringify(safe) : safe;
}

function shortSha(value) {
  return value ? value.slice(0, 7) : "-";
}

function formatCount(value) {
  return value === null || value === undefined ? "-" : String(value);
}

module.exports = {
  DEFAULT_PROTECTED_BRANCHES,
  collectRepoStatus,
  collectUpstreamState,
  detectProtectedBranch,
  determineExitCode,
  discoverRepositories,
  formatTextValue,
  gitHardening,
  helpText,
  main,
  parseArgs,
  printResults,
  resolveCliPath,
  runDirty,
  runFetch,
  runGit,
  runGitAsync,
  runList,
  runStatus,
  runSync,
  terminalSafe,
  GIT_MAX_BUFFER,
  gitLimits
};
