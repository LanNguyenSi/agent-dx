const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
// `test` and `vi` are provided as Vitest globals (see vitest.config.mjs).

// Most tests here start real git several times: the 5 s default leaves too
// little room on a loaded machine.
vi.setConfig({ testTimeout: 30000 });

test("a test without a timeout of its own runs with the 30 s limit of this file", ({ task }) => {
  assert.equal(task.timeout, 30000);
});

const {
  collectRepoStatus,
  collectUpstreamState,
  detectProtectedBranch,
  determineExitCode,
  discoverRepositories,
  formatTextValue,
  helpText,
  main,
  parseArgs,
  printResults,
  resolveCliPath,
  runDirty,
  runFetch,
  runStatus,
  runSync,
  terminalSafe
} = require("../src/cli");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// git-batch the way a user starts it: the bin, a node child of its own. What
// a caller observes is stdout, stderr and the exit code, so the rows that
// report partial work or a stale fetch are checked where automation sees them.
function runBin(argv, env = {}) {
  const binPath = path.resolve(__dirname, "..", "bin", "git-batch.js");
  const child = spawnSync(process.execPath, [binPath, ...argv], {
    encoding: "utf8",
    timeout: 30000,
    killSignal: "SIGKILL",
    env: { ...process.env, ...env }
  });
  assert.equal(child.error, undefined, String(child.error && child.error.message));
  return child;
}

function setupClonedRepo(workspaceRoot, repoName) {
  const originPath = path.join(workspaceRoot, `${repoName}-origin.git`);
  const seedPath = path.join(workspaceRoot, `${repoName}-seed`);
  const repoPath = path.join(workspaceRoot, repoName);

  fs.mkdirSync(originPath, { recursive: true });
  git(workspaceRoot, ["init", "--bare", originPath]);
  git(workspaceRoot, ["clone", originPath, seedPath]);
  git(seedPath, ["config", "user.name", "Test User"]);
  git(seedPath, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(seedPath, "README.md"), `# ${repoName}\n`, "utf8");
  git(seedPath, ["add", "README.md"]);
  git(seedPath, ["commit", "-m", "init"]);
  git(seedPath, ["branch", "-M", "main"]);
  git(seedPath, ["push", "-u", "origin", "main"]);
  git(originPath, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  git(workspaceRoot, ["clone", originPath, repoPath]);
  git(repoPath, ["config", "user.name", "Test User"]);
  git(repoPath, ["config", "user.email", "test@example.com"]);
  git(repoPath, ["checkout", "main"]);

  return { originPath, repoPath, seedPath };
}

test("discoverRepositories finds only direct child repos", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-discover-"));
  const repoA = path.join(root, "repo-a");
  const nonRepo = path.join(root, "notes");
  const hiddenRepo = path.join(root, ".hidden-repo");

  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(nonRepo, { recursive: true });
  fs.mkdirSync(hiddenRepo, { recursive: true });
  fs.mkdirSync(path.join(repoA, ".git"));
  fs.mkdirSync(path.join(hiddenRepo, ".git"));

  const repos = discoverRepositories(root, {
    includeCurrent: false,
    includeHidden: false
  });

  assert.deepEqual(
    repos.map((repo) => repo.name),
    ["repo-a"]
  );
});

test("parseArgs treats a lone positional path as sync root", () => {
  const parsed = parseArgs(["/tmp/workspace"]);

  assert.equal(parsed.command, "sync");
  assert.equal(parsed.root, "/tmp/workspace");
});

test("--version prints the package version and exits 0", () => {
  const packageVersion = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")
  ).version;
  assert.equal(parseArgs(["--version"]).version, true);
  const run = runBin(["--version"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), packageVersion);
  assert.equal(run.stderr, "");
  // --json does not turn the version into a JSON payload
  assert.equal(runBin(["--version", "--json"]).stdout.trim(), packageVersion);
  const help = helpText();
  assert.ok(help.includes("--version"), help);
  assert.ok(help.includes("not the commit of the checkout"), help);
});

test("parseArgs expands a home-relative root path", () => {
  const parsed = parseArgs(["--root=~/workspace"]);

  assert.equal(parsed.root, path.join(os.homedir(), "workspace"));
});

test("parseArgs accepts additional read-only commands", () => {
  const parsed = parseArgs(["dirty", "/tmp/workspace"]);

  assert.equal(parsed.command, "dirty");
  assert.equal(parsed.root, "/tmp/workspace");
});

test("parseArgs collects repository filters", () => {
  const parsed = parseArgs([
    "status",
    "/tmp/workspace",
    "--only",
    "api,web",
    "--exclude=/legacy/,sandbox"
  ]);

  assert.deepEqual(parsed.only, ["api", "web"]);
  assert.deepEqual(parsed.exclude, ["/legacy/", "sandbox"]);
});

test("parseArgs rejects invalid regex filters with a clear message", () => {
  assert.throws(
    () => parseArgs(["status", "/tmp/workspace", "--only", "/[invalid/"]),
    /Invalid value for --only: \/\[invalid\//
  );
});

test("parseArgs rejects unexpected extra positional arguments", () => {
  assert.throws(
    () => parseArgs(["status", "/tmp/workspace", "extra"]),
    /Unexpected positional arguments: extra/
  );
});

test("parseArgs marks explicitly configured protected branches", () => {
  const parsed = parseArgs(["sync", "/tmp/workspace", "--protected", "main,develop"]);

  assert.equal(parsed.protectedBranchesExplicit, true);
  assert.deepEqual(parsed.protectedBranches, ["main", "develop"]);
});

test("resolveCliPath keeps absolute paths stable", () => {
  assert.equal(resolveCliPath("/tmp/workspace"), "/tmp/workspace");
});

test("collectRepoStatus counts staged, unstaged and untracked changes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-status-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(root, ["init", repo]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);

  fs.writeFileSync(path.join(repo, "tracked.txt"), "v1\n", "utf8");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["commit", "-m", "init"]);

  fs.writeFileSync(path.join(repo, "tracked.txt"), "v2\n", "utf8");
  fs.writeFileSync(path.join(repo, "untracked.txt"), "tmp\n", "utf8");
  fs.writeFileSync(path.join(repo, "staged.txt"), "stage\n", "utf8");
  git(repo, ["add", "staged.txt"]);

  const status = collectRepoStatus(repo);

  assert.equal(status.clean, false);
  assert.equal(status.counts.staged, 1);
  assert.equal(status.counts.unstaged, 1);
  assert.equal(status.counts.untracked, 1);
});

test("discoverRepositories applies include and exclude filters", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-filters-"));
  const names = ["api-core", "api-legacy", "web-app", "docs"];

  for (const name of names) {
    fs.mkdirSync(path.join(root, name, ".git"), { recursive: true });
  }

  const repos = discoverRepositories(root, {
    only: ["api", "web"],
    exclude: ["/legacy$/"],
    includeCurrent: false,
    includeHidden: false
  });

  assert.deepEqual(
    repos.map((repo) => repo.name),
    ["api-core", "web-app"]
  );
});

test("runSync skips dirty repos and fast-forwards clean repos to the protected branch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-sync-"));
  const clean = setupClonedRepo(root, "clean-repo");
  const dirty = setupClonedRepo(root, "dirty-repo");

  fs.writeFileSync(path.join(dirty.repoPath, "local.txt"), "dirty\n", "utf8");

  fs.writeFileSync(path.join(clean.seedPath, "README.md"), "# clean-repo\n\nupdated\n", "utf8");
  git(clean.seedPath, ["commit", "-am", "update remote"]);
  git(clean.seedPath, ["push", "origin", "main"]);

  const results = await runSync(
    discoverRepositories(root, {
      includeCurrent: false,
      includeHidden: false
    }),
    {
      protectedBranches: ["main", "master"],
      includeDirty: false,
      dryRun: false
    }
  );

  const cleanResult = results.find((entry) => entry.repo === "clean-repo");
  const dirtyResult = results.find((entry) => entry.repo === "dirty-repo");

  assert.equal(cleanResult.outcome, "ok");
  assert.equal(cleanResult.targetBranch, "main");
  assert.equal(dirtyResult.outcome, "skipped_dirty");
  assert.equal(dirtyResult.reason, "worktree_dirty");
  assert.match(fs.readFileSync(path.join(clean.repoPath, "README.md"), "utf8"), /updated/);
});

test("runSync skips repositories when explicit protected branches are local-only", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-sync-local-only-"));
  const repo = setupClonedRepo(root, "local-only-repo");

  git(repo.repoPath, ["checkout", "-b", "develop"]);

  const [result] = await runSync(
    discoverRepositories(root, {
      includeCurrent: false,
      includeHidden: false
    }),
    {
      protectedBranches: ["develop"],
      protectedBranchesExplicit: true,
      includeDirty: false,
      dryRun: false
    }
  );

  assert.equal(result.outcome, "skipped_no_protected_branch");
  assert.equal(result.reason, "no_remote_protected_branch_detected");
  assert.equal(result.targetBranch, null);
});

test("detectProtectedBranch lets explicit protected branches override origin HEAD", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-protected-"));
  const repo = setupClonedRepo(root, "priority-repo");

  git(repo.seedPath, ["checkout", "-b", "develop"]);
  git(repo.seedPath, ["push", "-u", "origin", "develop"]);
  git(repo.originPath, ["symbolic-ref", "HEAD", "refs/heads/develop"]);
  git(repo.repoPath, ["fetch", "--all", "--prune"]);
  git(repo.repoPath, ["remote", "set-head", "origin", "-a"]);

  assert.equal(
    detectProtectedBranch(repo.repoPath, ["main"], { preferConfigured: true }),
    "main"
  );
  assert.equal(
    detectProtectedBranch(repo.repoPath, ["main"], { preferConfigured: false }),
    "develop"
  );
});

test("detectProtectedBranch returns null when explicit protected branches are unavailable", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-protected-missing-"));
  const repo = setupClonedRepo(root, "missing-protected-repo");

  assert.equal(
    detectProtectedBranch(repo.repoPath, ["develop"], { preferConfigured: true }),
    null
  );
});

test("runDirty returns only repositories with local changes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-dirty-"));
  const clean = setupClonedRepo(root, "clean-repo");
  const dirty = setupClonedRepo(root, "dirty-repo");

  fs.writeFileSync(path.join(dirty.repoPath, "notes.txt"), "dirty\n", "utf8");

  const results = runDirty(
    discoverRepositories(root, {
      includeCurrent: false,
      includeHidden: false
    }),
    {}
  );

  assert.equal(results.length, 1);
  assert.equal(results[0].repo, "dirty-repo");
  assert.equal(results[0].counts.untracked, 1);
  assert.equal(fs.existsSync(path.join(clean.repoPath, "notes.txt")), false);
});

test("determineExitCode supports strict automation behavior", () => {
  assert.equal(
    determineExitCode("dirty", [{ repo: "api", outcome: "ok", clean: false }], true),
    1
  );
  assert.equal(
    determineExitCode("sync", [{ repo: "api", outcome: "ok", clean: true }], true),
    0
  );
  assert.equal(determineExitCode("status", [], true), 0);
});

test("main emits structured JSON and strict exit codes for agents", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-main-"));
  const dirty = setupClonedRepo(root, "dirty-repo");
  const lines = [];

  fs.writeFileSync(path.join(dirty.repoPath, "local.txt"), "dirty\n", "utf8");

  const exitCode = await main(
    ["dirty", root, "--only", "/^dirty-repo$/", "--json", "--strict"],
    {
      out: (line) => lines.push(line),
      err: () => {}
    }
  );

  assert.equal(exitCode, 1);
  assert.equal(lines.length, 1);

  const payload = JSON.parse(lines[0]);
  assert.equal(payload.command, "dirty");
  assert.equal(payload.strict, true);
  assert.equal(payload.exitCode, 1);
  assert.equal(payload.repoCount, 1);
  assert.equal(payload.results[0].repo, "dirty-repo");
});

test("printResults tolerates missing counts in text output", () => {
  const lines = [];

  assert.doesNotThrow(() =>
    printResults(
      "dirty",
      [
        {
          repo: "broken-repo",
          currentBranch: "main",
          outcome: "ok"
        }
      ],
      {
        out: (line) => lines.push(line)
      }
    )
  );

  assert.deepEqual(lines, [
    "broken-repo: branch=main staged=0 unstaged=0 untracked=0"
  ]);
});

// The empty answer of `dirty`. Repositories whose worktrees are all clean are
// still repositories: saying that none was found sends the reader to look for
// one that is right there, so `dirty` names what it looked for. A level with
// nothing on it (no repository at all, or an `--only` that matches none) keeps
// the message every command has always printed there.
test("a level of clean repositories is not a level without repositories (table)", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-empty-level-"));
  const root = path.join(base, "ws");
  setupClonedRepo(root, "clean-only-repo");
  const empty = path.join(base, "empty");
  fs.mkdirSync(empty, { recursive: true });

  const EMPTY_LEVEL = "No git repositories found on this level.";
  const NOTHING_DIRTY = "No repositories with local changes found.";

  for (const [argv, expected, label] of [
    [["list", empty], EMPTY_LEVEL, "list over an empty level"],
    [["status", empty], EMPTY_LEVEL, "status over an empty level"],
    [["branches", empty], EMPTY_LEVEL, "branches over an empty level"],
    [["dirty", empty], EMPTY_LEVEL, "dirty over an empty level"],
    [["fetch", empty], EMPTY_LEVEL, "fetch over an empty level"],
    [["sync", empty], EMPTY_LEVEL, "sync over an empty level"],
    [["list", root, "--only", "/^none-here$/"], EMPTY_LEVEL, "list --only that matches none"],
    [["status", root, "--only", "/^none-here$/"], EMPTY_LEVEL, "status --only that matches none"],
    [["branches", root, "--only", "/^none-here$/"], EMPTY_LEVEL, "branches --only that matches none"],
    [["dirty", root, "--only", "/^none-here$/"], EMPTY_LEVEL, "dirty --only that matches none"],
    [["fetch", root, "--only", "/^none-here$/"], EMPTY_LEVEL, "fetch --only that matches none"],
    [["sync", root, "--only", "/^none-here$/"], EMPTY_LEVEL, "sync --only that matches none"],
    [["dirty", root, "--only", "/^clean-only-repo$/"], NOTHING_DIRTY, "dirty over a clean repository"]
  ]) {
    const lines = [];
    const code = await main(argv, { out: (line) => lines.push(line), err: () => {} });
    assert.equal(code, 0, `${label}: exit code`);
    assert.deepEqual(lines, [expected], label);
  }

  // without a repository count, the rows are what was found
  const listed = [];
  printResults("list", [], { out: (line) => listed.push(line) });
  assert.deepEqual(listed, [EMPTY_LEVEL]);

  // The same run where a machine reads it: nothing about the answer changed,
  // the repository is still counted and the rows stay empty.
  const jsonLines = [];
  const strictCode = await main(
    ["dirty", root, "--only", "/^clean-only-repo$/", "--json", "--strict"],
    { out: (line) => jsonLines.push(line), err: () => {} }
  );
  assert.equal(strictCode, 0);
  const payload = JSON.parse(jsonLines[0]);
  assert.equal(payload.repoCount, 1);
  assert.deepEqual(payload.results, []);
  assert.equal(payload.exitCode, 0);

  // and where a user reads it, through the bin
  const run = runBin(["dirty", root, "--only", "/^clean-only-repo$/"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `${NOTHING_DIRTY}\n`);
});

test("collectUpstreamState reports ahead/behind distance against the tracking branch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-upstream-"));
  const repo = setupClonedRepo(root, "tracked-repo");

  // Seed moves ahead by 2 commits on main and pushes; consumer clone
  // stays behind until it fetches.
  for (const label of ["second", "third"]) {
    fs.writeFileSync(path.join(repo.seedPath, `${label}.txt`), `${label}\n`, "utf8");
    git(repo.seedPath, ["add", `${label}.txt`]);
    git(repo.seedPath, ["commit", "-m", label]);
  }
  git(repo.seedPath, ["push", "origin", "main"]);
  git(repo.repoPath, ["fetch", "--quiet"]);

  const state = collectUpstreamState(repo.repoPath);
  assert.equal(state.upstream, "origin/main");
  assert.equal(state.ahead, 0);
  assert.equal(state.behind, 2);
});

test("collectUpstreamState reports ahead-only for local-only commits", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-ahead-"));
  const repo = setupClonedRepo(root, "ahead-repo");

  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "local\n", "utf8");
  git(repo.repoPath, ["add", "local.txt"]);
  git(repo.repoPath, ["commit", "-m", "local only"]);

  const state = collectUpstreamState(repo.repoPath);
  assert.equal(state.upstream, "origin/main");
  assert.equal(state.ahead, 1);
  assert.equal(state.behind, 0);
});

test("collectUpstreamState reports diverged counts when both sides moved", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-diverged-"));
  const repo = setupClonedRepo(root, "diverged-repo");

  fs.writeFileSync(path.join(repo.seedPath, "remote.txt"), "remote\n", "utf8");
  git(repo.seedPath, ["add", "remote.txt"]);
  git(repo.seedPath, ["commit", "-m", "remote commit"]);
  git(repo.seedPath, ["push", "origin", "main"]);

  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "local\n", "utf8");
  git(repo.repoPath, ["add", "local.txt"]);
  git(repo.repoPath, ["commit", "-m", "local commit"]);
  git(repo.repoPath, ["fetch", "--quiet"]);

  const state = collectUpstreamState(repo.repoPath);
  assert.equal(state.upstream, "origin/main");
  assert.equal(state.ahead, 1);
  assert.equal(state.behind, 1);
});

test("collectUpstreamState returns null fields when the branch has no upstream", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-no-upstream-"));
  const repo = setupClonedRepo(root, "untracked-branch-repo");

  git(repo.repoPath, ["checkout", "-b", "feature/untracked"]);

  const state = collectUpstreamState(repo.repoPath);
  assert.equal(state.upstream, null);
  assert.equal(state.ahead, null);
  assert.equal(state.behind, null);
});

test("collectUpstreamState preserves upstream name when counts can't be computed", () => {
  // Rare edge case: upstream is configured and the remote-tracking ref
  // exists, but the commit it points at isn't reachable in the local
  // object store (e.g. object pruned by GC, interrupted fetch, manually
  // edited ref). rev-parse still resolves the upstream name from
  // config, but rev-list chokes on the dangling SHA.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-dangling-"));
  const repo = setupClonedRepo(root, "dangling-ref-repo");
  const bogusSha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  fs.writeFileSync(
    path.join(repo.repoPath, ".git", "refs", "remotes", "origin", "main"),
    `${bogusSha}\n`,
    "utf8"
  );

  const state = collectUpstreamState(repo.repoPath);
  assert.equal(state.upstream, "origin/main");
  assert.equal(state.ahead, null);
  assert.equal(state.behind, null);
});

test("collectUpstreamState returns null fields when HEAD is detached", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-"));
  const repo = setupClonedRepo(root, "detached-repo");

  const headSha = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
  git(repo.repoPath, ["checkout", "--detach", headSha]);

  const state = collectUpstreamState(repo.repoPath);
  assert.equal(state.upstream, null);
  assert.equal(state.ahead, null);
  assert.equal(state.behind, null);
});

test("runStatus includes upstream distance and honours --fetch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-status-fetch-"));
  const repo = setupClonedRepo(root, "drift-repo");

  fs.writeFileSync(path.join(repo.seedPath, "second.txt"), "second\n", "utf8");
  git(repo.seedPath, ["add", "second.txt"]);
  git(repo.seedPath, ["commit", "-m", "remote"]);
  git(repo.seedPath, ["push", "origin", "main"]);

  // Without --fetch the clone still thinks it's up-to-date.
  const [beforeFetch] = await runStatus(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main", "master"] }
  );
  assert.equal(beforeFetch.outcome, "ok");
  assert.equal(beforeFetch.upstream, "origin/main");
  assert.equal(beforeFetch.behind, 0);

  const [afterFetch] = await runStatus(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main", "master"], fetch: true }
  );
  assert.equal(afterFetch.outcome, "ok");
  assert.equal(afterFetch.upstream, "origin/main");
  assert.equal(afterFetch.behind, 1);
  assert.equal(afterFetch.ahead, 0);
  assert.equal(afterFetch.repo, "drift-repo");
});

test("runStatus surfaces fetch_failed without aborting the batch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-status-fetchfail-"));
  const repoA = setupClonedRepo(root, "healthy-repo-a");
  const repoB = setupClonedRepo(root, "broken-remote-repo");
  const repoC = setupClonedRepo(root, "healthy-repo-c");

  // Point origin at a path that doesn't exist so `git fetch` fails.
  git(repoB.repoPath, ["remote", "set-url", "origin", path.join(root, "does-not-exist.git")]);

  const results = await runStatus(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main", "master"], fetch: true }
  );

  const byRepo = Object.fromEntries(results.map((entry) => [entry.repo, entry]));
  assert.equal(byRepo["broken-remote-repo"].outcome, "fetch_failed");
  assert.equal(byRepo["healthy-repo-a"].outcome, "ok");
  assert.equal(byRepo["healthy-repo-c"].outcome, "ok");
  // Local refs still resolve, so upstream is reported even when the
  // fetch itself failed — the point is that the call didn't throw and
  // other repos still completed normally.
  assert.equal(byRepo["broken-remote-repo"].upstream, "origin/main");
  assert.equal(typeof byRepo["broken-remote-repo"].behind, "number");
});

// A failed --fetch says the row may be stale, which is actionable for an
// automation caller. Each row below is one input combination of --fetch and
// --strict over a workspace whose second repository has an unreachable
// origin, so its row is the only fetch_failed one. The JSON exitCode must
// equal the exit code of the process in every row.
test("status --fetch --strict exits 1 on a fetch_failed row", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-status-strict-"));
  setupClonedRepo(root, "healthy");
  const broken = setupClonedRepo(root, "broken-remote");
  git(broken.repoPath, ["remote", "set-url", "origin", path.join(root, "does-not-exist.git")]);
  // the fixture leaves the seed clones of both repositories in the same root
  const outcomes = (stdout) =>
    Object.fromEntries(JSON.parse(stdout).results.map((entry) => [entry.repo, entry.outcome]));

  const strict = runBin(["status", root, "--fetch", "--strict", "--json"]);
  assert.equal(strict.status, 1, strict.stderr);
  const payload = JSON.parse(strict.stdout);
  assert.equal(payload.exitCode, strict.status);
  assert.deepEqual(outcomes(strict.stdout), {
    "broken-remote": "fetch_failed",
    "broken-remote-seed": "ok",
    healthy: "ok",
    "healthy-seed": "ok"
  });

  const lenient = runBin(["status", root, "--fetch", "--json"]);
  assert.equal(lenient.status, 0, "without --strict a failed fetch keeps exit code 0");
  assert.equal(JSON.parse(lenient.stdout).exitCode, lenient.status);
  assert.equal(outcomes(lenient.stdout)["broken-remote"], "fetch_failed");

  const cleanRun = runBin(["status", root, "--fetch", "--strict", "--json", "--only", "/^healthy$/"]);
  assert.equal(cleanRun.status, 0, "a strict run over clean, fetched repositories exits 0");
  assert.equal(JSON.parse(cleanRun.stdout).exitCode, cleanRun.status);
  assert.deepEqual(outcomes(cleanRun.stdout), { healthy: "ok" });
});

 test("runStatus honours fetch concurrency cap", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-fetch-concurrency-"));
  for (const name of ["repo-a", "repo-b", "repo-c", "repo-d", "repo-e"]) {
    setupClonedRepo(root, name);
  }

  const repos = discoverRepositories(root, { includeCurrent: false, includeHidden: false });
  let inFlight = 0;
  let maxInFlight = 0;

  const results = await runStatus(repos, {
    protectedBranches: ["main", "master"],
    fetch: true,
    fetchConcurrency: 2,
    fetchRepo: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(25);
      inFlight -= 1;
      return true;
    }
  });

  assert.equal(maxInFlight, 2);
  assert.ok(results.every((entry) => entry.outcome === "ok"));
});

test("parseArgs accepts --fetch flag", () => {
  const parsed = parseArgs(["status", "/tmp/ws", "--fetch"]);
  assert.equal(parsed.fetch, true);
});

test("printResults renders upstream and distance columns for status", () => {
  const lines = [];

  printResults(
    "status",
    [
      {
        repo: "behind-repo",
        currentBranch: "main",
        targetBranch: "main",
        upstream: "origin/main",
        ahead: 0,
        behind: 16,
        clean: true,
        counts: { staged: 0, unstaged: 0, untracked: 0 },
        outcome: "ok"
      },
      {
        repo: "no-upstream-repo",
        currentBranch: "feature/x",
        targetBranch: "main",
        upstream: null,
        ahead: null,
        behind: null,
        clean: true,
        counts: { staged: 0, unstaged: 0, untracked: 0 },
        outcome: "ok"
      }
    ],
    {
      out: (line) => lines.push(line)
    }
  );

  assert.deepEqual(lines, [
    "behind-repo: branch=main target=main upstream=origin/main ahead=0 behind=16 clean=true staged=0 unstaged=0 untracked=0 target_ref=- target_sha=- head_sha=- ahead_of_target=- behind_target=- worktree=false common_dir=-",
    "no-upstream-repo: branch=feature/x target=main upstream=- ahead=- behind=- clean=true staged=0 unstaged=0 untracked=0 target_ref=- target_sha=- head_sha=- ahead_of_target=- behind_target=- worktree=false common_dir=-"
  ]);
});

test("printResults tags status rows with non-ok outcome", () => {
  const lines = [];

  printResults(
    "status",
    [
      {
        repo: "offline-repo",
        currentBranch: "main",
        targetBranch: "main",
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        clean: true,
        counts: { staged: 0, unstaged: 0, untracked: 0 },
        outcome: "fetch_failed"
      }
    ],
    {
      out: (line) => lines.push(line)
    }
  );

  assert.deepEqual(lines, [
    "offline-repo: branch=main target=main upstream=origin/main ahead=0 behind=0 clean=true staged=0 unstaged=0 untracked=0 outcome=fetch_failed target_ref=- target_sha=- head_sha=- ahead_of_target=- behind_target=- worktree=false common_dir=-"
  ]);
});

test("printResults includes skip reasons for sync output", () => {
  const lines = [];

  printResults(
    "sync",
    [
      {
        repo: "dirty-repo",
        currentBranch: "feature/test",
        targetBranch: "-",
        clean: false,
        counts: { staged: 0, unstaged: 1, untracked: 0 },
        outcome: "skipped_dirty",
        reason: "worktree_dirty",
        actions: []
      }
    ],
    {
      out: (line) => lines.push(line)
    }
  );

  assert.deepEqual(lines, [
    "dirty-repo: outcome=skipped_dirty current=feature/test target=- clean=false staged=0 unstaged=1 untracked=0 reason=worktree_dirty"
  ]);
});

// Every fetch is held for a moment so a pool of them really runs at once.
// Nothing that reads this hold depends on which fetch ends first.
function slowFetchRunner(tracker) {
  const { runGitAsyncForTest } = tracker;
  return async (repoPath, args, extra) => {
    const isFetch = args[0] === "fetch";
    if (isFetch) {
      tracker.inFlight += 1;
      tracker.maxInFlight = Math.max(tracker.maxInFlight, tracker.inFlight);
      await sleep(20);
      tracker.inFlight -= 1;
      tracker.finished.push(path.basename(repoPath));
    }
    tracker.commands.push(`${path.basename(repoPath)}: ${args.join(" ")}`);
    return runGitAsyncForTest(repoPath, args, extra);
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// A fetch that ends when the test says so, so the order in which repositories
// finish is the test's choice and never a race against the machine's load.
// `gates` is filled for every repository before the run starts, so a fetch
// pool smaller than the repository count cannot wait on a gate nobody opens:
// a fetch that starts late simply passes a gate that is already open.
// `ended[name]` settles once that repository's fetch has really run, so the
// test can let the next one go only afterwards.
function gatedFetchRunner(tracker, gates, ended) {
  const { runGitAsyncForTest } = tracker;
  return async (repoPath, args, extra) => {
    const name = path.basename(repoPath);
    if (args[0] === "fetch") {
      tracker.inFlight += 1;
      tracker.maxInFlight = Math.max(tracker.maxInFlight, tracker.inFlight);
      await gates[name].promise;
      const fetched = await runGitAsyncForTest(repoPath, args, extra);
      tracker.inFlight -= 1;
      tracker.finished.push(name);
      ended[name].resolve();
      tracker.commands.push(`${name}: ${args.join(" ")}`);
      return fetched;
    }
    tracker.commands.push(`${name}: ${args.join(" ")}`);
    return runGitAsyncForTest(repoPath, args, extra);
  };
}

function fetchGatesFor(names) {
  const gates = {};
  const ended = {};
  for (const name of names) {
    gates[name] = deferred();
    ended[name] = deferred();
  }
  return { gates, ended };
}

// Lets one fetch go after the other, each only when the previous one has
// ended, so the recorded finish order is exactly the order of the list. A run
// that ends before a gate is reached ends the wait too: the caller's await of
// the run reports how it ended.
async function releaseGates(run, gates, ended, order) {
  const settled = Promise.resolve(run).then(
    () => "ended",
    () => "ended"
  );
  for (const name of order) {
    gates[name].resolve();
    const first = await Promise.race([
      ended[name].promise.then(() => "fetched"),
      settled
    ]);
    if (first === "ended") {
      return;
    }
  }
}

function makeTracker() {
  const { spawn } = require("node:child_process");
  const runGitAsyncForTest = (repoPath, args) =>
    new Promise((resolve, reject) => {
      const child = spawn("git", args, { cwd: repoPath, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve({ code, stdout, stderr });
        else reject(new Error(stderr.trim() || stdout.trim() || "git failed"));
      });
    });
  return { inFlight: 0, maxInFlight: 0, finished: [], commands: [], runGitAsyncForTest };
}

function setupFiveRepos(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const name of ["repo-a", "repo-b", "repo-c", "repo-d", "repo-e"]) {
    setupClonedRepo(root, name);
  }
  return {
    root,
    repos: discoverRepositories(root, {
      includeCurrent: false,
      includeHidden: false,
      only: ["/^repo-[a-e]$/"]
    })
  };
}

test("runSync overlaps fetches up to the concurrency cap", async () => {
  const { repos } = setupFiveRepos("git-batch-sync-overlap-");
  const tracker = makeTracker();
  const results = await runSync(repos, {
    protectedBranches: ["main", "master"],
    fetchConcurrency: 3,
    gitRunner: slowFetchRunner(tracker)
  });
  assert.equal(tracker.maxInFlight, 3);
  assert.ok(results.every((entry) => entry.outcome === "ok"));
});

test("runFetch overlaps fetches with the default concurrency", async () => {
  const { repos } = setupFiveRepos("git-batch-fetch-overlap-");
  const tracker = makeTracker();
  const results = await runFetch(repos, {
    gitRunner: slowFetchRunner(tracker)
  });
  assert.equal(tracker.maxInFlight, 5);
  assert.ok(results.every((entry) => entry.outcome === "ok"));
  assert.equal(results[0].actions[0].command, "git fetch --all --prune");
});

test("runFetch and runSync keep sorted repo order when later repos finish first", async () => {
  const { repos } = setupFiveRepos("git-batch-order-");
  const names = ["repo-a", "repo-b", "repo-c", "repo-d", "repo-e"];
  // the order the fetches are let end in: repo-c first, repo-a last. Each fetch
  // is held at its gate from the start of the run, so this holds back the
  // pool's own concurrency; it is not a fetch that finished early on its own.
  const finishOrder = ["repo-c", "repo-b", "repo-a", "repo-d", "repo-e"];
  const sorted = repos.map((repo) => repo.name);
  assert.deepEqual(sorted, names);

  const fetchTracker = makeTracker();
  const fetchGates = fetchGatesFor(names);
  const fetchRun = runFetch(repos, {
    gitRunner: gatedFetchRunner(fetchTracker, fetchGates.gates, fetchGates.ended)
  });
  await releaseGates(fetchRun, fetchGates.gates, fetchGates.ended, finishOrder);
  const fetched = await fetchRun;
  assert.deepEqual(fetchTracker.finished, finishOrder);
  assert.deepEqual(fetched.map((entry) => entry.repo), sorted);

  const syncTracker = makeTracker();
  const syncGates = fetchGatesFor(names);
  const syncRun = runSync(repos, {
    protectedBranches: ["main", "master"],
    gitRunner: gatedFetchRunner(syncTracker, syncGates.gates, syncGates.ended)
  });
  await releaseGates(syncRun, syncGates.gates, syncGates.ended, finishOrder);
  const synced = await syncRun;
  assert.deepEqual(syncTracker.finished, finishOrder);
  assert.deepEqual(synced.map((entry) => entry.repo), sorted);
});

test("runSync fast-forwards with git merge instead of git pull", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-sync-merge-"));
  const repo = setupClonedRepo(root, "merge-repo");
  fs.writeFileSync(path.join(repo.seedPath, "upstream.txt"), "upstream\n", "utf8");
  git(repo.seedPath, ["add", "upstream.txt"]);
  git(repo.seedPath, ["commit", "-m", "upstream"]);
  git(repo.seedPath, ["push", "origin", "main"]);

  const [result] = await runSync(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main"], dryRun: false }
  );

  assert.equal(result.outcome, "ok");
  const commands = result.actions.map((action) => action.command);
  assert.deepEqual(commands, ["git fetch --all --prune", "git merge --ff-only refs/remotes/origin/main"]);
  assert.ok(!commands.some((command) => command.includes("pull")));
  assert.equal(fs.readFileSync(path.join(repo.repoPath, "upstream.txt"), "utf8"), "upstream\n");
});

test("runSync reports non-fast-forward merges as errors", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-sync-nonff-"));
  const repo = setupClonedRepo(root, "diverged-repo");
  fs.writeFileSync(path.join(repo.seedPath, "remote.txt"), "remote\n", "utf8");
  git(repo.seedPath, ["add", "remote.txt"]);
  git(repo.seedPath, ["commit", "-m", "remote"]);
  git(repo.seedPath, ["push", "origin", "main"]);
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "local\n", "utf8");
  git(repo.repoPath, ["add", "local.txt"]);
  git(repo.repoPath, ["commit", "-m", "local"]);

  const [result] = await runSync(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main"], dryRun: false }
  );

  assert.equal(result.outcome, "error");
  assert.match(result.error, /not possible to fast-forward|diverging|fatal/i);
});

test("runSync dry-run records the merge command and executes nothing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-sync-dry-"));
  setupClonedRepo(root, "dry-repo");
  const tracker = makeTracker();
  const [result] = await runSync(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main"], dryRun: true, gitRunner: slowFetchRunner(tracker) }
  );
  assert.equal(result.outcome, "ok");
  assert.equal(tracker.commands.length, 0);
  assert.equal(result.actions.at(-1).command, "git merge --ff-only refs/remotes/origin/main");
});

test("runSync dry-run reports the branch before the planned checkout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-dry-current-"));
  const repo = setupClonedRepo(root, "feature-repo");
  git(repo.repoPath, ["checkout", "-b", "feature"]);

  const [result] = await runSync(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main"], includeDirty: false, dryRun: true }
  );

  assert.equal(result.outcome, "ok");
  assert.equal(result.currentBranch, "feature");
  assert.equal(result.previousBranch, undefined);
  assert.ok(
    result.actions.some((action) => action.command === "git checkout --end-of-options main"),
    JSON.stringify(result.actions)
  );
});

test("branches names the checked-out branch and the target of a healthy repository", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-branches-"));
  const repo = setupClonedRepo(root, "feature-repo");
  git(repo.repoPath, ["checkout", "-b", "feature"]);

  const lines = [];
  const code = await main(["branches", root, "--json"], { out: (l) => lines.push(l), err: () => {} });

  assert.equal(code, 0, lines.join("\n"));
  const [entry] = JSON.parse(lines.join("\n")).results;
  assert.deepEqual(
    [entry.currentBranch, entry.targetBranch, entry.outcome],
    ["feature", "main", "ok"]
  );
});

test("runSync real run reports the target branch after checkout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-real-current-"));
  const repo = setupClonedRepo(root, "feature-repo");
  git(repo.repoPath, ["checkout", "-b", "feature"]);

  const [result] = await runSync(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main"], includeDirty: false, dryRun: false }
  );

  assert.equal(result.outcome, "ok");
  assert.equal(result.currentBranch, "main");
  assert.equal(result.previousBranch, "feature");
  assert.equal(git(repo.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
});

test("runSync dry-run on the target branch reports the target", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-dry-ontarget-"));
  setupClonedRepo(root, "main-repo");

  const [result] = await runSync(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main"], includeDirty: false, dryRun: true }
  );

  assert.equal(result.outcome, "ok");
  assert.equal(result.currentBranch, "main");
});

test("parseArgs --concurrency: absent, valid, equals form", () => {
  assert.equal(parseArgs(["fetch", "/tmp/ws"]).fetchConcurrency, undefined);
  assert.equal(parseArgs(["fetch", "/tmp/ws", "--concurrency", "3"]).fetchConcurrency, 3);
  assert.equal(parseArgs(["fetch", "/tmp/ws", "--concurrency=5"]).fetchConcurrency, 5);
});

test("parseArgs accepts the equals form only for value options", () => {
  const parsed = parseArgs([
    "status",
    "--root=/tmp/ws",
    "--protected=main,develop",
    "--only=api",
    "--exclude=legacy",
    "--concurrency=4"
  ]);
  assert.equal(parsed.root, "/tmp/ws");
  assert.deepEqual(parsed.protectedBranches, ["main", "develop"]);
  assert.deepEqual(parsed.only, ["api"]);
  assert.deepEqual(parsed.exclude, ["legacy"]);
  assert.equal(parsed.fetchConcurrency, 4);

  assert.throws(() => parseArgs(["sync", "--dry-run=1"]), /Unknown option: --dry-run=1/);
  assert.throws(() => parseArgs(["sync", "--json=1"]), /Unknown option: --json=1/);
});

test("parseArgs --concurrency rejects 0, negatives and non-numeric values", () => {
  for (const bad of ["0", "-2", "abc", "1.5", ""]) {
    assert.throws(
      () => parseArgs(["sync", "/tmp/ws", `--concurrency=${bad}`]),
      /Invalid value for --concurrency/
    );
  }
  assert.throws(
    () => parseArgs(["sync", "/tmp/ws", "--concurrency", "0"]),
    /Invalid value for --concurrency/
  );
  assert.throws(
    () => parseArgs(["sync", "/tmp/ws", "--concurrency", "abc"]),
    /Invalid value for --concurrency/
  );
});

const VALUE_OPTIONS = ["--root", "--protected", "--only", "--exclude", "--concurrency", "--git-timeout"];

// The regression: `--exclude --only x` used to read "--only" as the value of
// `--exclude` and then failed later, or ran with a filter nobody asked for.
// No existing row covers a value option followed by another option.
test("parseArgs: a value option followed by another option has no value (table)", () => {
  for (const option of VALUE_OPTIONS) {
    for (const next of ["--only", "--root=x", "--", "-h"]) {
      assert.throws(
        () => parseArgs(["sync", "/tmp/ws", option, next]),
        (error) => error.message === `Missing value for ${option}`,
        `${option} ${next}`
      );
    }
    // nothing at all after the option: the error it always gave
    assert.throws(
      () => parseArgs(["sync", "/tmp/ws", option]),
      (error) => error.message === `Missing value for ${option}`,
      option
    );
  }
});

// The other side of the same rule: a token with a single dash and a command
// name are values, and the `--option=<value>` form takes anything, so the
// value parsers still see them.
test("parseArgs: single-dash values, command names and the equals form stay values (table)", () => {
  for (const [option, value, field, expected] of [
    ["--exclude", "-old", "exclude", ["-old"]],
    ["--only", "-sandbox", "only", ["-sandbox"]],
    ["--only", "list", "only", ["list"]],
    // only a leading "--" or exactly "-h" is an option
    ["--only", "-helper", "only", ["-helper"]],
    ["--only", "repo-h", "only", ["repo-h"]],
    ["--only", "my--repo", "only", ["my--repo"]],
    ["--protected", "-old", "protectedBranches", ["-old"]],
    ["--root", "-old", "root", path.resolve("-old")],
    ["--root", "list", "root", path.resolve("list")]
  ]) {
    const parsed = parseArgs(["list", option, value]);
    if (Array.isArray(expected)) {
      assert.deepEqual(parsed[field], expected, `${option} ${value}`);
    } else {
      assert.equal(parsed[field], expected, `${option} ${value}`);
    }
  }

  for (const [option, value, field, expected] of [
    ["--root", "--x", "root", path.resolve("--x")],
    ["--root", "-h", "root", path.resolve("-h")],
    ["--protected", "--x", "protectedBranches", ["--x"]],
    ["--protected", "-h", "protectedBranches", ["-h"]],
    ["--only", "--x", "only", ["--x"]],
    ["--only", "-h", "only", ["-h"]],
    ["--exclude", "--x", "exclude", ["--x"]],
    ["--exclude", "-h", "exclude", ["-h"]]
  ]) {
    const parsed = parseArgs(["list", `${option}=${value}`]);
    const label = `${option}=${value}`;
    if (Array.isArray(expected)) {
      assert.deepEqual(parsed[field], expected, label);
    } else {
      assert.equal(parsed[field], expected, label);
    }
  }

  // a single dash reaches the value parsers, so the error stays "Invalid
  // value" instead of becoming "Missing value"
  for (const [tokens, option, value] of [
    [["--concurrency", "-1"], "--concurrency", "-1"],
    [["--git-timeout", "-1"], "--git-timeout", "-1"],
    [["--concurrency=-1"], "--concurrency", "-1"],
    [["--git-timeout=-1"], "--git-timeout", "-1"],
    [["--concurrency=--x"], "--concurrency", "--x"],
    [["--git-timeout=-h"], "--git-timeout", "-h"]
  ]) {
    assert.throws(
      () => parseArgs(["sync", "/tmp/ws", ...tokens]),
      (error) => error.message === `Invalid value for ${option}: ${value}`,
      tokens.join(" ")
    );
  }
});

// The same rule where an automation sees it: the message on stderr, the exit
// code of a usage error, and a workspace that no command touched. The rows
// that only pass an unknown flag cannot catch this: that message is different.
test("a value option followed by another option is a usage error and runs nothing (table)", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-missing-value-")));
  const root = path.join(base, "ws");
  for (const name of ["probe-repo", "list-repo"]) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    git(base, ["init", path.join(root, name)]);
  }
  const both = ["list-repo", "probe-repo"].map((name) => `${name}: ${path.join(root, name)}`);
  const none = ["No git repositories found on this level."];

  for (const option of VALUE_OPTIONS) {
    for (const next of ["--only", "--json", "-h"]) {
      const argv = ["fetch", root, option, next];
      const label = argv.join(" ");
      const run = runBin(argv);
      assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
      assert.ok(run.stderr.includes(`Missing value for ${option}`), `${label}: ${run.stderr}`);
      // nothing scanned, so nothing was listed or fetched
      assert.equal(run.stdout, "", `${label}: ${run.stdout}`);
    }
  }

  // a single dash and a command name stay values, so the run is a normal one
  for (const [tokens, expected] of [
    [["--exclude", "-old"], both],
    [["--only", "list"], [`list-repo: ${path.join(root, "list-repo")}`]],
    [["--only", "-sandbox"], none],
    [["--exclude=--x"], both],
    [["--only=-h"], none],
    [["--protected=-h"], both]
  ]) {
    const argv = ["list", root, ...tokens];
    const label = argv.join(" ");
    const run = runBin(argv);
    assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
    assert.deepEqual(run.stdout.split("\n").filter(Boolean), expected, label);
  }

  // a single dash still reaches the value parsers
  for (const option of ["--concurrency", "--git-timeout"]) {
    const argv = ["fetch", root, option, "-1"];
    const label = argv.join(" ");
    const run = runBin(argv);
    assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
    assert.ok(run.stderr.includes(`Invalid value for ${option}`), `${label}: ${run.stderr}`);
    assert.ok(!run.stderr.includes("Missing value"), `${label}: ${run.stderr}`);
    assert.equal(run.stdout, "", `${label}: ${run.stdout}`);
  }
});

test("--concurrency reaches the pool through main", async () => {
  const { root } = setupFiveRepos("git-batch-main-concurrency-");
  const tracker = makeTracker();
  const out = [];
  const code = await main(["fetch", root, "--only", "/^repo-[a-e]$/", "--concurrency", "2", "--json"], {
    out: (line) => out.push(line),
    err: () => {},
    gitRunner: slowFetchRunner(tracker)
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out[0]).results.length, 5);
  assert.equal(tracker.maxInFlight, 2);
});

// Reviewer-style fixture: a clone with linked worktrees next to it, all
// sharing one ref store, plus a remote that moves ahead.
function setupWorktreeGroup(prefix, worktreeCount, extraBranches = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = setupClonedRepo(root, "main-wt");
  const ws = path.join(root, "ws");
  fs.mkdirSync(ws);
  fs.renameSync(repo.repoPath, path.join(ws, "main-wt"));
  // repoint the clone's origin is unchanged (absolute path), so no fixup needed
  for (let i = 1; i <= worktreeCount; i += 1) {
    git(path.join(ws, "main-wt"), ["worktree", "add", "-q", path.join(ws, `wt${i}`), "-b", `local${i}`]);
  }
  for (let i = 1; i <= extraBranches; i += 1) {
    git(repo.seedPath, ["checkout", "-q", "-b", `feature${i}`, "main"]);
    git(repo.seedPath, ["push", "-q", "origin", `feature${i}`]);
  }
  git(repo.seedPath, ["checkout", "-q", "main"]);
  // fetch once so every branch is tracked, then move every branch ahead
  git(path.join(ws, "main-wt"), ["fetch", "-q", "--all"]);
  for (let i = 1; i <= extraBranches; i += 1) {
    git(repo.seedPath, ["checkout", "-q", `feature${i}`]);
    fs.writeFileSync(path.join(repo.seedPath, `f${i}.txt`), `${i}\n`, "utf8");
    git(repo.seedPath, ["add", `f${i}.txt`]);
    git(repo.seedPath, ["commit", "-q", "-m", `f${i}`]);
  }
  git(repo.seedPath, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(repo.seedPath, "upstream.txt"), "upstream\n", "utf8");
  git(repo.seedPath, ["add", "upstream.txt"]);
  git(repo.seedPath, ["commit", "-m", "upstream"]);
  git(repo.seedPath, ["push", "-q", "--all", "origin"]);
  return { root, ws, repo, repos: discoverRepositories(ws, { includeCurrent: false, includeHidden: false }) };
}

test("fetch and sync share one fetch across linked worktrees of one repository", async () => {
  const { repos } = setupWorktreeGroup("git-batch-worktrees-", 3);
  assert.equal(repos.length, 4);

  const fetchTracker = makeTracker();
  const fetched = await runFetch(repos, { gitRunner: slowFetchRunner(fetchTracker) });
  assert.ok(fetched.every((entry) => entry.outcome === "ok"), JSON.stringify(fetched));
  assert.equal(fetchTracker.commands.filter((command) => command.includes("fetch")).length, 1);
  const skipped = fetched.filter((entry) => entry.actions[0].skipped);
  assert.equal(skipped.length, 3);
  assert.ok(skipped.every((entry) => entry.actions[0].sharedWith === "main-wt"));
  assert.equal(fetched.find((entry) => entry.repo === "main-wt").actions[0].skipped, undefined);

  const syncTracker = makeTracker();
  const synced = await runSync(repos, {
    protectedBranches: ["main"],
    protectedBranchesExplicit: true,
    includeDirty: true,
    gitRunner: slowFetchRunner(syncTracker)
  });
  // Siblings cannot check out main while main-wt holds it; that is not a fetch problem.
  assert.equal(synced.find((entry) => entry.repo === "main-wt").outcome, "ok");
  assert.ok(synced.every((entry) => !/lock/.test(entry.error || "")));
  assert.equal(syncTracker.commands.filter((command) => command.includes(" fetch ")).length, 1);
});

// The success shape (skipped entry with sharedWith) is pinned above. When the
// fetch the siblings wait for fails, none of them completed a fetch, so no row
// of an error lists one.
test("fetch and sync of linked worktrees with an unreachable origin list no fetch that failed", () => {
  const { ws, repo } = setupWorktreeGroup("git-batch-worktrees-down-", 2);
  git(path.join(ws, "main-wt"), ["remote", "set-url", "origin", path.join(repo.seedPath, "..", "missing.git")]);
  for (const command of ["fetch", "sync"]) {
    const run = runBin([command, ws, "--json"]);
    assert.equal(run.status, 1, run.stderr);
    const { results } = JSON.parse(run.stdout);
    assert.equal(results.length, 3);
    for (const entry of results) {
      assert.equal(entry.outcome, "error", `${command} ${entry.repo}`);
      assert.deepEqual(entry.actions, [], `${command} ${entry.repo}`);
      assert.equal("reason" in entry, false, `${command} ${entry.repo}`);
    }
  }
});

test("fetch and sync of linked worktrees succeed with real git at default concurrency", async () => {
  const { repos } = setupWorktreeGroup("git-batch-worktrees-real-", 7, 30);
  const fetched = await runFetch(repos, {});
  assert.ok(fetched.every((entry) => entry.outcome === "ok"), JSON.stringify(fetched.map((e) => e.error)));
  const synced = await runSync(repos, { protectedBranches: ["main"], protectedBranchesExplicit: true });
  // A sibling cannot check out a branch another worktree holds; that git
  // error is expected, a ref-lock race is not.
  assert.ok(
    synced.every((entry) => !/cannot lock ref|Unable to create .*\.lock/.test(entry.error || "")),
    JSON.stringify(synced.map((e) => e.error))
  );
  assert.equal(synced.find((entry) => entry.repo === "main-wt").outcome, "ok");
  // Real git with 8 worktrees and 30 branches exceeds the 5 s default under load.
}, 120000);

test("status --fetch shares one fetch across linked worktrees", async () => {
  const { repos } = setupWorktreeGroup("git-batch-worktrees-status-", 3);
  const calls = [];
  const results = await runStatus(repos, {
    fetch: true,
    fetchRepo: async (repoPath) => {
      calls.push(path.basename(repoPath));
      await sleep(20);
      return true;
    }
  });
  assert.deepEqual(calls, ["main-wt"]);
  assert.ok(results.every((entry) => entry.outcome !== "fetch_failed"), JSON.stringify(results.map((e) => e.outcome)));
});

function setupEdgeRemote(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = setupClonedRepo(root, "edge-repo");
  git(repo.seedPath, ["checkout", "-b", "develop"]);
  git(repo.seedPath, ["push", "origin", "develop"]);
  git(repo.seedPath, ["checkout", "main"]);
  git(repo.repoPath, ["fetch", "--all"]);
  return { root, repo };
}

function advanceRemote(repo, branch) {
  git(repo.seedPath, ["checkout", branch]);
  fs.writeFileSync(path.join(repo.seedPath, `${branch}.txt`), `${branch}\n`, "utf8");
  git(repo.seedPath, ["add", `${branch}.txt`]);
  git(repo.seedPath, ["commit", "-m", `advance ${branch}`]);
  git(repo.seedPath, ["push", "origin", branch]);
  return git(repo.seedPath, ["rev-parse", "HEAD"]).trim();
}

async function syncOne(root, branch) {
  const [result] = await runSync(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: [branch], protectedBranchesExplicit: true }
  );
  return result;
}

test("runSync fast-forwards when remote.origin.skipFetchAll is set", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-skipall-");
  git(repo.repoPath, ["config", "remote.origin.skipFetchAll", "true"]);
  const head = advanceRemote(repo, "main");
  const result = await syncOne(root, "main");
  assert.equal(result.outcome, "ok", result.error);
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
  assert.ok(result.actions.some((action) => action.command.startsWith("git fetch origin ")));
});

test("runSync fast-forwards when the fetch refspec does not cover the target branch", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-narrow-");
  git(repo.repoPath, ["checkout", "develop"]);
  git(repo.repoPath, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
  const head = advanceRemote(repo, "develop");
  const result = await syncOne(root, "develop");
  assert.equal(result.outcome, "ok", result.error);
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
  assert.ok(result.actions.some((action) => action.command.startsWith("git fetch origin ")));
});

const TARGETED_FETCH = "git fetch origin +refs/heads/main:refs/remotes/origin/main";

test("runSync runs the targeted fetch when a negative refspec excludes the target branch", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-negspec-");
  git(repo.repoPath, ["config", "--add", "remote.origin.fetch", "^refs/heads/main"]);
  const head = advanceRemote(repo, "main");
  const result = await syncOne(root, "main");
  assert.equal(result.outcome, "ok", result.error);
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
  assert.ok(result.actions.some((action) => action.command === TARGETED_FETCH), JSON.stringify(result.actions));
});

test("runSync runs the targeted fetch when the refspec maps to a different remote-tracking namespace", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-otherns-");
  git(repo.repoPath, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/upstream/*"]);
  const head = advanceRemote(repo, "main");
  const result = await syncOne(root, "main");
  assert.equal(result.outcome, "ok", result.error);
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
  assert.ok(result.actions.some((action) => action.command === TARGETED_FETCH), JSON.stringify(result.actions));
});

test("printResults marks a shared fetch action in text output", () => {
  const lines = [];
  printResults(
    "fetch",
    [
      {
        repo: "wt-a",
        outcome: "ok",
        actions: [{ command: "git fetch --all --prune", skipped: true, sharedWith: "main-wt" }]
      },
      { repo: "main-wt", outcome: "ok", actions: [{ command: "git fetch --all --prune" }] }
    ],
    { out: (line) => lines.push(line) }
  );
  assert.deepEqual(lines, [
    "wt-a: git fetch --all --prune (shared with main-wt)",
    "main-wt: git fetch --all --prune"
  ]);
});

test("runSync does not run the extra fetch for a default refspec", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-default-spec-");
  advanceRemote(repo, "main");
  const result = await syncOne(root, "main");
  assert.equal(result.outcome, "ok", result.error);
  assert.deepEqual(
    result.actions.map((action) => action.command),
    ["git fetch --all --prune", "git merge --ff-only refs/remotes/origin/main"]
  );
});

test("runSync merges the remote-tracking ref even when a local branch is named origin/main", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-ambig-");
  git(repo.repoPath, ["branch", "origin/main", "HEAD"]);
  const head = advanceRemote(repo, "main");
  const result = await syncOne(root, "main");
  assert.equal(result.outcome, "ok", result.error);
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
});

// Fleet snapshot fields: HEAD against origin/<target>, never the upstream.
function commitFile(repoPath, name, message) {
  fs.writeFileSync(path.join(repoPath, name), `${name}\n`, "utf8");
  git(repoPath, ["add", name]);
  git(repoPath, ["commit", "-q", "-m", message]);
}

async function statusOf(root, extra = {}) {
  const results = await runStatus(
    discoverRepositories(root, { includeCurrent: false, includeHidden: false }),
    { protectedBranches: ["main", "master"], ...extra }
  );
  return results;
}

test("status target fields: on target", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-on-"));
  const repo = setupClonedRepo(root, "r");
  const [entry] = await statusOf(root);
  const sha = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
  assert.equal(entry.targetRef, "refs/remotes/origin/main");
  assert.equal(entry.targetSha, sha);
  assert.equal(entry.headSha, sha);
  assert.equal(entry.aheadOfTarget, 0);
  assert.equal(entry.behindTarget, 0);
  assert.equal(entry.worktree, false);
  assert.equal(entry.commonDir, fs.realpathSync(path.join(repo.repoPath, ".git")));
});

test("status target fields: ahead, behind and diverged", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-drift-"));
  const repo = setupClonedRepo(root, "r");

  commitFile(repo.repoPath, "local1.txt", "local1");
  commitFile(repo.repoPath, "local2.txt", "local2");
  let [entry] = await statusOf(root);
  assert.equal(entry.aheadOfTarget, 2);
  assert.equal(entry.behindTarget, 0);

  git(repo.repoPath, ["reset", "-q", "--hard", "origin/main"]);
  advanceRemote(repo, "main");
  [entry] = await statusOf(root, { fetch: true });
  assert.equal(entry.aheadOfTarget, 0);
  assert.equal(entry.behindTarget, 1);
  assert.equal(entry.targetSha, git(repo.seedPath, ["rev-parse", "HEAD"]).trim());

  commitFile(repo.repoPath, "local3.txt", "local3");
  [entry] = await statusOf(root);
  assert.equal(entry.aheadOfTarget, 1);
  assert.equal(entry.behindTarget, 1);
});

test("status target fields are computed against the target, not the upstream", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-upstream-"));
  const repo = setupClonedRepo(root, "r");
  // Branch tracks origin/develop, which is 2 commits ahead of origin/main.
  git(repo.seedPath, ["checkout", "-q", "-b", "develop"]);
  commitFile(repo.seedPath, "d1.txt", "d1");
  commitFile(repo.seedPath, "d2.txt", "d2");
  git(repo.seedPath, ["push", "-q", "origin", "develop"]);
  git(repo.repoPath, ["fetch", "-q", "--all"]);
  git(repo.repoPath, ["checkout", "-q", "-b", "work", "--track", "origin/develop"]);
  commitFile(repo.repoPath, "w1.txt", "w1");

  const [entry] = await statusOf(root);
  assert.equal(entry.upstream, "origin/develop");
  assert.equal(entry.ahead, 1);
  assert.equal(entry.behind, 0);
  assert.equal(entry.targetRef, "refs/remotes/origin/main");
  assert.equal(entry.aheadOfTarget, 3);
  assert.equal(entry.behindTarget, 0);
});

test("status target fields are null without a target or a remote-tracking ref", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-null-"));
  const repoPath = path.join(root, "bare-local");
  fs.mkdirSync(repoPath);
  git(repoPath, ["init", "-q", "-b", "feature"]);
  git(repoPath, ["config", "user.name", "Test User"]);
  git(repoPath, ["config", "user.email", "test@example.com"]);
  commitFile(repoPath, "a.txt", "a");
  // A remote-tracking ref literally named "null" must not be mistaken for a target.
  git(repoPath, ["update-ref", "refs/remotes/origin/null", "HEAD"]);

  let [entry] = await statusOf(root);
  assert.equal(entry.targetBranch, null);
  assert.equal(entry.targetRef, null);
  assert.equal(entry.targetSha, null);
  assert.equal(entry.aheadOfTarget, null);
  assert.equal(entry.behindTarget, null);
  assert.equal(entry.headSha, git(repoPath, ["rev-parse", "HEAD"]).trim());

  // A local-only main is a target branch for status, but has no origin ref.
  git(repoPath, ["branch", "main"]);
  [entry] = await statusOf(root);
  assert.equal(entry.targetBranch, "main");
  assert.equal(entry.targetRef, null);
  assert.equal(entry.targetSha, null);
  assert.equal(entry.aheadOfTarget, null);
  assert.equal(entry.behindTarget, null);
});

test("status target fields on a detached HEAD", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-detached-"));
  const repo = setupClonedRepo(root, "r");
  commitFile(repo.repoPath, "local.txt", "local");
  git(repo.repoPath, ["checkout", "-q", "--detach"]);

  const [entry] = await statusOf(root);
  assert.equal(entry.currentBranch, "detached");
  assert.equal(entry.upstream, null);
  assert.equal(entry.headSha, git(repo.repoPath, ["rev-parse", "HEAD"]).trim());
  assert.equal(entry.aheadOfTarget, 1);
  assert.equal(entry.behindTarget, 0);
});

test("status marks linked worktree siblings with the same commonDir", async () => {
  const { repos } = setupWorktreeGroup("git-batch-target-wt-", 2);
  const results = await runStatus(repos, { protectedBranches: ["main"] });
  assert.equal(results.length, 3);
  assert.equal(new Set(results.map((entry) => entry.commonDir)).size, 1);
  assert.equal(results.find((entry) => entry.repo === "main-wt").worktree, false);
  assert.ok(results.filter((entry) => entry.repo !== "main-wt").every((entry) => entry.worktree === true));
  assert.ok(results.every((entry) => entry.targetRef === "refs/remotes/origin/main"));
});

test("status text output appends the target columns with short SHAs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-text-"));
  const repo = setupClonedRepo(root, "r");
  const results = await statusOf(root);
  const lines = [];
  printResults("status", results, { out: (line) => lines.push(line) });
  const sha = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
  assert.match(lines[0], /^r: branch=main target=main upstream=origin\/main ahead=0 behind=0 clean=true /);
  assert.ok(lines[0].includes(` target_ref=refs/remotes/origin/main target_sha=${sha.slice(0, 7)} head_sha=${sha.slice(0, 7)} ahead_of_target=0 behind_target=0 worktree=false common_dir=`));
  assert.ok(!lines[0].includes(sha));
});

test("status --fetch refreshes the target when the branch tracks a non-origin remote", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-target-fork-");
  git(repo.repoPath, ["remote", "add", "up", repo.originPath]);
  git(repo.repoPath, ["fetch", "-q", "up"]);
  git(repo.repoPath, ["checkout", "-q", "-b", "work", "--track", "up/develop"]);
  const remoteMain = advanceRemote(repo, "main");

  const [entry] = await statusOf(root, { fetch: true });
  assert.equal(entry.upstream, "up/develop");
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.targetSha, remoteMain);
  assert.equal(entry.behindTarget, 1);
});

test("status --fetch refreshes the target when the branch tracks a local branch", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-target-dot-");
  git(repo.repoPath, ["checkout", "-q", "-b", "feat", "--track", "main"]);
  assert.equal(git(repo.repoPath, ["config", "--get", "branch.feat.remote"]).trim(), ".");
  const remoteMain = advanceRemote(repo, "main");

  const [entry] = await statusOf(root, { fetch: true });
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.targetSha, remoteMain);
  assert.equal(entry.behindTarget, 1);
});

test("status --fetch refreshes a target that a negative refspec excludes", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-target-negative-");
  git(repo.repoPath, ["config", "--add", "remote.origin.fetch", "^refs/heads/main"]);
  const remoteMain = advanceRemote(repo, "main");

  const [entry] = await statusOf(root, { fetch: true });
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.targetSha, remoteMain);
  assert.equal(entry.behindTarget, 1);
});

test("status --fetch refreshes a target that origin's refspec does not map", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-target-refspec-");
  git(repo.repoPath, [
    "config",
    "--replace-all",
    "remote.origin.fetch",
    "+refs/heads/develop:refs/remotes/origin/develop"
  ]);
  const remoteMain = advanceRemote(repo, "main");

  const [entry] = await statusOf(root, { fetch: true });
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.targetSha, remoteMain);
  assert.equal(entry.behindTarget, 1);
});

test("status --fetch refreshes the target when remote.origin.skipFetchAll is set", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-target-skipall-");
  git(repo.repoPath, ["config", "remote.origin.skipFetchAll", "true"]);
  const remoteMain = advanceRemote(repo, "main");

  const [entry] = await statusOf(root, { fetch: true });
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.targetSha, remoteMain);
});

test("status --fetch does not fail when the detected target is missing on the remote", async () => {
  const { root, repo } = setupEdgeRemote("git-batch-target-gone-");
  git(repo.repoPath, [
    "config",
    "--replace-all",
    "remote.origin.fetch",
    "+refs/heads/develop:refs/remotes/origin/develop"
  ]);
  git(repo.repoPath, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);

  const [entry] = await statusOf(root, { fetch: true });
  assert.equal(entry.targetBranch, "gone");
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.targetRef, null);
});

test("status target fields on an unborn HEAD with origin/<target> present", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-unborn-"));
  const seeded = setupClonedRepo(root, "seeded");
  const repoPath = path.join(root, "unborn");
  fs.mkdirSync(repoPath);
  git(repoPath, ["init", "-q", "-b", "main"]);
  git(repoPath, ["remote", "add", "origin", seeded.originPath]);
  git(repoPath, ["fetch", "-q", "origin"]);

  const entry = (await statusOf(root)).find((e) => e.repo === "unborn");
  assert.equal(entry.targetRef, "refs/remotes/origin/main");
  assert.equal(entry.targetSha, git(seeded.seedPath, ["rev-parse", "HEAD"]).trim());
  assert.equal(entry.headSha, null);
  assert.equal(entry.aheadOfTarget, null);
  assert.equal(entry.behindTarget, null);
});

test("status text output quotes a common_dir that contains whitespace", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-target-space-"));
  const root = path.join(base, "with space");
  fs.mkdirSync(root);
  const repo = setupClonedRepo(root, "r");
  const results = await statusOf(root);
  const lines = [];
  printResults("status", results, { out: (line) => lines.push(line) });
  const expected = fs.realpathSync(path.join(repo.repoPath, ".git"));
  assert.ok(expected.includes(" "));
  assert.ok(lines[0].endsWith(` common_dir=${JSON.stringify(expected)}`), lines[0]);
  // Splitting on whitespace outside quotes yields exactly one common_dir pair.
  const pairs = lines[0].match(/[a-z_]+=(?:"(?:[^"\\]|\\.)*"|\S*)/g);
  assert.equal(pairs[pairs.length - 1], `common_dir=${JSON.stringify(expected)}`);
});

// A remote can point refs/remotes/origin/HEAD at any ref name, including one
// that starts with a dash. Such a name must never reach `git checkout`'s
// option parser: the validator refuses it and --end-of-options bounds the
// blast radius even if the validator were ever bypassed.
function setupDashOriginHeadRepo(root, repoName) {
  const repo = setupClonedRepo(root, repoName);
  const sha = git(repo.repoPath, ["rev-parse", "main"]).trim();

  // git branch cannot create "-x" (its own parser refuses it), so the refs
  // are written directly, exactly as a hostile remote would deliver them.
  git(repo.originPath, ["update-ref", "refs/heads/-x", sha]);
  git(repo.originPath, ["symbolic-ref", "HEAD", "refs/heads/-x"]);
  git(repo.repoPath, ["update-ref", "refs/remotes/origin/-x", sha]);
  git(repo.repoPath, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/-x"]);

  return repo;
}

test("runSync refuses an option-shaped target branch detected from origin HEAD", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-dash-origin-"));
  const repo = setupDashOriginHeadRepo(root, "dash-origin-repo");

  const [result] = await runSync(
    discoverRepositories(root, {
      includeCurrent: false,
      includeHidden: false
    }),
    {
      protectedBranches: ["main", "master"],
      includeDirty: false,
      dryRun: false
    }
  );

  assert.equal(result.outcome, "error");
  assert.match(
    result.error,
    /dash-origin-repo: refusing to check out invalid branch name: -x/
  );
  // Nothing was checked out: the clone is still on main.
  assert.equal(git(repo.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
});

test("runSync refuses an option-shaped local target branch the validator must catch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-dash-local-"));
  const repo = setupDashOriginHeadRepo(root, "dash-local-repo");
  const sha = git(repo.repoPath, ["rev-parse", "main"]).trim();

  // The local branch exists too, so ensureCheckedOut would take the plain
  // `checkout --end-of-options -x` path, which git would happily run: only
  // the validation refuses here, not git.
  git(repo.repoPath, ["update-ref", "refs/heads/-x", sha]);

  const [result] = await runSync(
    discoverRepositories(root, {
      includeCurrent: false,
      includeHidden: false
    }),
    {
      protectedBranches: ["main", "master"],
      includeDirty: false,
      dryRun: false
    }
  );

  assert.equal(result.outcome, "error");
  assert.match(
    result.error,
    /dash-local-repo: refusing to check out invalid branch name: -x/
  );
  assert.equal(git(repo.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
});

test("runSync dry-run records --end-of-options in both checkout forms", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-checkout-eoo-"));
  const tracked = setupClonedRepo(root, "track-checkout-repo");
  const local = setupClonedRepo(root, "local-checkout-repo");

  // develop lives only on track-checkout-repo's origin, so its sync uses
  // the -b --track form; local-checkout-repo sits on a feature branch with
  // main checked out locally, so its sync uses the plain checkout form.
  git(tracked.seedPath, ["checkout", "-b", "develop"]);
  git(tracked.seedPath, ["push", "-q", "-u", "origin", "develop"]);
  git(tracked.repoPath, ["fetch", "-q", "origin", "develop"]);
  git(local.repoPath, ["checkout", "-b", "feature"]);

  const results = await runSync(
    discoverRepositories(root, {
      includeCurrent: false,
      includeHidden: false
    }),
    {
      protectedBranches: ["develop", "main"],
      protectedBranchesExplicit: true,
      includeDirty: false,
      dryRun: true
    }
  );

  const trackResult = results.find((entry) => entry.repo === "track-checkout-repo");
  const localResult = results.find((entry) => entry.repo === "local-checkout-repo");

  assert.equal(trackResult.outcome, "ok");
  assert.ok(
    trackResult.actions.some(
      (action) =>
        action.command === "git checkout -b develop --track --end-of-options origin/develop"
    ),
    JSON.stringify(trackResult.actions)
  );
  assert.equal(localResult.outcome, "ok");
  assert.ok(
    localResult.actions.some(
      (action) => action.command === "git checkout --end-of-options main"
    ),
    JSON.stringify(localResult.actions)
  );
  // Dry-run leaves both branches untouched.
  assert.equal(git(tracked.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
  assert.equal(git(local.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature");
});

// Text output escaping (finding: the text printer did not escape control
// characters, so a directory name, path or git error could drive the terminal).
// Same escaped set as src/cli.js: C0 incl. TAB/LF/CR, DEL, C1, U+2028/U+2029
// and the bidi controls; the source is built from escapes so it stays ASCII.
function hasControl(value) {
  return new RegExp(
    "[\\x00-\\x1f\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]"
  ).test(value);
}

// ESC, BEL, CR, LF, one C1 control and one bidi control (RIGHT-TO-LEFT
// OVERRIDE). terminalSafe renders them as \x1b \x07 \x0d \x0a \u009b \u202e.
const CTRL_RAW = "a\u001bb\u0007c\rd\ne\u009bf\u202eg";
const CTRL_ESCAPED = "a\\x1bb\\x07c\\x0dd\\x0ae\\u009bf\\u202eg";

function captureIo() {
  const lines = [];
  return { lines, io: { out: (line) => lines.push(line), err: (line) => lines.push(line) } };
}

test("terminalSafe renders every control character as a visible escape", () => {
  assert.equal(terminalSafe(CTRL_RAW), CTRL_ESCAPED);
  assert.ok(!hasControl(terminalSafe(CTRL_RAW)));
  // no control character: unchanged
  assert.equal(terminalSafe("plain/path/name"), "plain/path/name");
});

// One case per class of the pattern in src/cli.js, so dropping any class from
// the character set fails here. Every code point is written as a JS escape so
// the source file stays ASCII.
test("terminalSafe escapes one code point per control class with its exact escape", () => {
  const cases = [
    ["C0 TAB", "a\u0009b", "a\\x09b"],
    ["DEL", "a\u007fb", "a\\x7fb"],
    ["C1 NEXT LINE", "a\u0085b", "a\\u0085b"],
    ["ARABIC LETTER MARK", "a\u061cb", "a\\u061cb"],
    ["LEFT-TO-RIGHT MARK", "a\u200eb", "a\\u200eb"],
    ["RIGHT-TO-LEFT MARK", "a\u200fb", "a\\u200fb"],
    ["LINE SEPARATOR", "a\u2028b", "a\\u2028b"],
    ["PARAGRAPH SEPARATOR", "a\u2029b", "a\\u2029b"],
    ["LEFT-TO-RIGHT ISOLATE", "a\u2066b", "a\\u2066b"],
    ["POP DIRECTIONAL ISOLATE", "a\u2069b", "a\\u2069b"]
  ];

  for (const [label, raw, escaped] of cases) {
    assert.equal(terminalSafe(raw), escaped, label);
    assert.ok(!hasControl(terminalSafe(raw)), label);
  }
});

test("text output escapes control characters in repo and error for every command", () => {
  for (const command of ["status", "branches", "fetch", "list", "dirty", "sync"]) {
    const { lines, io } = captureIo();
    printResults(
      command,
      [{ repo: CTRL_RAW, path: CTRL_RAW, outcome: "error", error: CTRL_RAW, actions: [] }],
      io
    );
    assert.equal(lines.length, 1, `${command} produced ${lines.length} lines`);
    assert.ok(!hasControl(lines[0]), `${command}: ${JSON.stringify(lines[0])}`);
    // repo and error both escaped: the sequence appears twice on the row
    const first = lines[0].indexOf(CTRL_ESCAPED);
    const last = lines[0].lastIndexOf(CTRL_ESCAPED);
    assert.ok(first >= 0, `${command}: repo not escaped`);
    assert.ok(last > first, `${command}: error not escaped`);

    // Same for an ok row: every untrusted field the command prints carries the
    // fixture, so a field printed without escaping leaks a control character
    // into the row, and an escaping that splits the value over lines is caught
    // by the line count.
    const { lines: okLines, io: okIo } = captureIo();
    printResults(
      command,
      [
        {
          repo: CTRL_RAW,
          path: CTRL_RAW,
          currentBranch: CTRL_RAW,
          targetBranch: CTRL_RAW,
          upstream: CTRL_RAW,
          clean: true,
          counts: { staged: 0, unstaged: 0, untracked: 0 },
          outcome: "ok",
          actions: []
        }
      ],
      okIo
    );
    assert.equal(okLines.length, 1, `${command} ok row produced ${okLines.length} lines`);
    assert.ok(!hasControl(okLines[0]), `${command} ok: ${JSON.stringify(okLines[0])}`);
    // The repo field leads every row of every command.
    assert.ok(okLines[0].startsWith(`${CTRL_ESCAPED}: `), `${command} ok: ${JSON.stringify(okLines[0])}`);
  }
});

test("list text output escapes the path field", () => {
  const { lines, io } = captureIo();
  printResults("list", [{ repo: CTRL_RAW, path: CTRL_RAW, outcome: "ok" }], io);
  assert.equal(lines.length, 1);
  assert.ok(!hasControl(lines[0]));
  assert.ok(lines[0].startsWith(`${CTRL_ESCAPED}: `), JSON.stringify(lines[0]));
  assert.ok(lines[0].endsWith(CTRL_ESCAPED), JSON.stringify(lines[0]));
});

test("status text output escapes branch, target, upstream, ref and common_dir", () => {
  const { lines, io } = captureIo();
  printResults(
    "status",
    [
      {
        repo: CTRL_RAW,
        path: CTRL_RAW,
        currentBranch: CTRL_RAW,
        targetBranch: CTRL_RAW,
        upstream: CTRL_RAW,
        ahead: 0,
        behind: 0,
        clean: true,
        counts: { staged: 0, unstaged: 0, untracked: 0 },
        outcome: "ok",
        targetRef: CTRL_RAW,
        targetSha: null,
        headSha: null,
        aheadOfTarget: 0,
        behindTarget: 0,
        worktree: false,
        commonDir: CTRL_RAW
      }
    ],
    io
  );
  assert.equal(lines.length, 1);
  assert.ok(!hasControl(lines[0]));
  assert.ok(lines[0].includes(`branch=${CTRL_ESCAPED}`), JSON.stringify(lines[0]));
  assert.ok(lines[0].includes(`target_ref=${CTRL_ESCAPED}`), JSON.stringify(lines[0]));
  assert.ok(lines[0].includes(`common_dir=${CTRL_ESCAPED}`), JSON.stringify(lines[0]));
});

test("sync and fetch text output escape action command and sharedWith", () => {
  const syncEntry = {
    repo: CTRL_RAW,
    path: CTRL_RAW,
    outcome: "ok",
    currentBranch: CTRL_RAW,
    targetBranch: CTRL_RAW,
    clean: true,
    counts: { staged: 0, unstaged: 0, untracked: 0 },
    actions: [{ command: CTRL_RAW, skipped: true, sharedWith: CTRL_RAW }]
  };
  const syncOut = captureIo();
  printResults("sync", [syncEntry], syncOut.io);
  assert.equal(syncOut.lines.length, 2, "sync with actions is two lines");
  for (const line of syncOut.lines) {
    assert.ok(!hasControl(line), JSON.stringify(line));
  }
  assert.ok(syncOut.lines[0].includes(`target=${CTRL_ESCAPED}`), JSON.stringify(syncOut.lines[0]));
  assert.ok(syncOut.lines[1].includes(`${CTRL_ESCAPED} (shared with ${CTRL_ESCAPED})`));

  const fetchOut = captureIo();
  printResults(
    "fetch",
    [{ repo: CTRL_RAW, path: CTRL_RAW, outcome: "ok", actions: [{ command: CTRL_RAW }] }],
    fetchOut.io
  );
  assert.equal(fetchOut.lines.length, 1);
  assert.ok(!hasControl(fetchOut.lines[0]));
  assert.ok(fetchOut.lines[0].includes(CTRL_ESCAPED));
});

test("formatTextValue escapes control characters before applying the quote rule", () => {
  // plain ASCII passes through untouched
  assert.equal(formatTextValue("plain"), "plain");
  // whitespace still triggers JSON quoting, exactly as before
  assert.equal(formatTextValue("my repos"), JSON.stringify("my repos"));
  // a control character with no whitespace is escaped but not quoted
  assert.equal(formatTextValue("a\u001bb"), "a\\x1bb");
  // control character plus whitespace: escaped first, then JSON-quoted, so the
  // JSON layer never sees a raw control byte (it only escapes the added backslash)
  const both = formatTextValue("a b\u001bc");
  assert.ok(!hasControl(both), both);
  assert.equal(both, JSON.stringify("a b\\x1bc"));
});

test("main text output over a repo whose name carries control characters has none of them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-esc-"));
  const rawName = "title\u001b]0;evil\u0007repo";
  // The same name as the text printer renders it: ESC and BEL as \xNN escapes,
  // backslashes included, so the row still names the repository it belongs to.
  const escapedName = "title\\x1b]0;evil\\x07repo";
  const repoPath = path.join(root, rawName);

  try {
    fs.mkdirSync(repoPath, { recursive: true });
    git(repoPath, ["init", "--quiet"]);

    const text = [];
    await main(["status", root], {
      out: (line) => text.push(line),
      err: (line) => text.push(line)
    });
    assert.ok(text.length >= 1);
    for (const line of text) {
      assert.ok(!hasControl(line), JSON.stringify(line));
    }
    // Absence alone would pass if the field were dropped: the escaped name is
    // the postcondition, the repository still has a row that names it.
    assert.ok(
      text.some((line) => line.includes(escapedName)),
      JSON.stringify(text)
    );

    // --json is unchanged: the raw name survives and is parseable.
    const json = [];
    await main(["status", root, "--json"], {
      out: (line) => json.push(line),
      err: () => {}
    });
    const payload = JSON.parse(json.join("\n"));
    assert.equal(payload.results[0].repo, rawName);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --json is the form the docs tell an automation caller to parse, and the form
// a person reads in a terminal, so the classes JSON.stringify leaves raw inside
// a string (DEL, C1, the line/paragraph separators, the bidi controls) must not
// reach the terminal either. One case per class of the set in src/cli.js; the
// C0 range is JSON.stringify's own job and is covered by the test above. Every
// code point is a JS escape so the source file stays ASCII.
test("--json escapes the control characters JSON.stringify leaves raw, one per class (table)", async () => {
  const cases = [
    ["DEL", "\u007f", "\\u007f"],
    ["C1 first", "\u0080", "\\u0080"],
    ["C1 last", "\u009f", "\\u009f"],
    ["ARABIC LETTER MARK", "\u061c", "\\u061c"],
    ["LEFT-TO-RIGHT MARK", "\u200e", "\\u200e"],
    ["RIGHT-TO-LEFT MARK", "\u200f", "\\u200f"],
    ["LINE SEPARATOR", "\u2028", "\\u2028"],
    ["PARAGRAPH SEPARATOR", "\u2029", "\\u2029"],
    ["LEFT-TO-RIGHT EMBEDDING", "\u202a", "\\u202a"],
    ["RIGHT-TO-LEFT OVERRIDE", "\u202e", "\\u202e"],
    ["LEFT-TO-RIGHT ISOLATE", "\u2066", "\\u2066"],
    ["RIGHT-TO-LEFT ISOLATE", "\u2068", "\\u2068"],
    ["POP DIRECTIONAL ISOLATE", "\u2069", "\\u2069"]
  ];

  // C0 is checked apart from this set: JSON.stringify has already escaped it
  // inside a string, and the pretty-printed layout needs its newline between
  // the fields, so that one newline is the only C0 allowed to stay raw.
  const jsonControls = new RegExp(
    "[\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]"
  );

  for (const [label, char, escaped] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-json-esc-"));
    const rawName = `repo-${char}`;
    try {
      const repoPath = path.join(root, rawName);
      fs.mkdirSync(repoPath, { recursive: true });
      git(repoPath, ["init", "--quiet"]);

      const json = [];
      const exitCode = await main(["status", root, "--json"], {
        out: (line) => json.push(line),
        err: () => {}
      });
      const text = json.join("\n");
      const payload = JSON.parse(text);

      // Absence of the raw character alone would pass if the value were
      // dropped: the escaped spelling has to be in the text, in the four-digit
      // form the JSON grammar allows, and it must parse back to the raw name.
      assert.ok(!text.includes(char), `${label}: raw control character printed`);
      assert.ok(!jsonControls.test(text), `${label}: ${JSON.stringify(text)}`);
      assert.ok(!/[\x00-\x09\x0b-\x1f]/.test(text), `${label}: a raw C0 control`);
      assert.ok(text.includes(`repo-${escaped}`), `${label}: ${JSON.stringify(text)}`);
      // the four-digit form only: `\xNN` is not valid JSON
      assert.ok(
        !text.includes(`\\x${char.codePointAt(0).toString(16).padStart(2, "0")}`),
        `${label}: not the four-digit form`
      );
      assert.equal(exitCode, 0, text);
      assert.equal(payload.results[0].repo, rawName, label);
      assert.equal(payload.results[0].path, repoPath, label);
      // The pretty-printed layout is untouched: C0 stays as JSON.stringify
      // wrote it, so the newlines between the fields are real newlines.
      assert.ok(text.includes('\n  "repoCount": 1'), label);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("bin error line escapes a control character in the root path", () => {
  const binPath = path.resolve(__dirname, "..", "bin", "git-batch.js");
  const missingRoot = path.join(os.tmpdir(), "git-batch-bin-esc-\u001bnope");
  const child = spawnSync(process.execPath, [binPath, "status", missingRoot], {
    encoding: "utf8",
    timeout: 30000,
    killSignal: "SIGKILL"
  });
  // A killed or unspawned child leaves status null; say so before the
  // status assert reports a meaningless pass.
  assert.equal(child.error, undefined, String(child.error && child.error.message));
  assert.notEqual(child.status, 0, child.stderr);
  // console.error adds one trailing newline; check the single message line.
  const lines = child.stderr.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, 1, JSON.stringify(child.stderr));
  assert.ok(lines[0].startsWith("ERROR: "), JSON.stringify(child.stderr));
  assert.ok(!hasControl(lines[0]), JSON.stringify(child.stderr));
  assert.ok(lines[0].includes("\\x1b"), JSON.stringify(child.stderr));
});

// Detached HEAD in sync: a clean detached HEAD whose commit no local branch
// contains is skipped, because checking out the target branch would leave that
// commit on no ref at all. A commit a local branch contains is switched away
// from as before.

// One repository of the workspace, so a run cannot be confused with the seed
// clone setupClonedRepo leaves next to it (that one fetches too).
function syncAll(root, options = {}) {
  const { repoName, ...syncOptions } = options;
  const filters = { includeCurrent: false, includeHidden: false };
  if (repoName) {
    filters.only = [`/^${repoName}$/`];
  }
  return runSync(discoverRepositories(root, filters), {
    protectedBranches: ["main", "master"],
    includeDirty: false,
    dryRun: false,
    ...syncOptions
  });
}

// Detach at the current commit and add a commit that no branch can reach.
function detachWithOrphanCommit(repoPath) {
  git(repoPath, ["checkout", "-q", "--detach"]);
  fs.writeFileSync(path.join(repoPath, "orphan.txt"), "orphan\n", "utf8");
  git(repoPath, ["add", "orphan.txt"]);
  git(repoPath, ["commit", "-q", "-m", "only here"]);
  return git(repoPath, ["rev-parse", "HEAD"]).trim();
}

// symbolic-ref exits non-zero exactly while HEAD is detached.
function isDetached(repoPath) {
  return spawnSync("git", ["symbolic-ref", "-q", "HEAD"], {
    cwd: repoPath,
    stdio: "ignore"
  }).status !== 0;
}

function gitOnPath() {
  for (const dir of String(process.env.PATH).split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, "git");
    try {
      const stats = fs.statSync(candidate);
      if (stats.isFile() && (stats.mode & 0o111) !== 0) {
        return candidate;
      }
    } catch (error) {
      // not in this PATH entry, keep looking
    }
  }
  throw new Error("no git found on PATH");
}

// Which git subcommands a run really started. The reachability check is a
// read-only call that records no action, so the actions list cannot tell
// whether it ran, and the gitRunner hook cannot either because the check does
// not go through it. These tests therefore put a shim `git` in front of the
// real one on PATH (cli.js resolves "git" from process.env at call time) and
// read the calls back. options.failFor makes every call whose arguments
// contain that text fail with exit 128, which is how a failing read-only git
// call is simulated. options.preamble is shell text run before the real git,
// for a shim that answers some calls itself; a call the preamble answers
// exits before the log line, so it does not appear in the returned calls.
async function withGitShim(run, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-shim-"));
  assert.ok(!/["\\]/.test(dir), dir);
  const logPath = path.join(dir, "calls.txt");
  const realGit = gitOnPath();
  const failGuard = options.failFor
    ? `case "$*" in\n*${options.failFor}*) printf 'shim: refused\\n' >&2; exit 128;;\nesac\n`
    : "";
  const guard = `${failGuard}${options.preamble || ""}`;
  fs.writeFileSync(
    path.join(dir, "git"),
    `#!/bin/sh\n${guard}printf '%s\\n' "$*" >> "${logPath}"\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 }
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
  try {
    const out = await run();
    return { out, calls: fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean) };
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The -c overrides cli.js puts before every subcommand would otherwise
// pollute a plain substring test ("fetch.recurseSubmodules=false"), so the
// subcommand is read off the token list.
function shimSubcommands(calls) {
  return calls.map((call) => {
    const tokens = call.split(" ");
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] === "-c" || tokens[i] === "-C") {
        i += 1;
        continue;
      }
      return tokens[i];
    }
    return "";
  });
}

test("sync skips a clean detached HEAD whose commit is on no local branch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-unreach-"));
  const repo = setupClonedRepo(root, "orphan-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  const remoteSha = advanceRemote(repo, "main");

  const results = await syncAll(root, { repoName: "orphan-repo" });
  assert.equal(results.length, 1);
  const [result] = results;

  assert.equal(result.outcome, "skipped_dirty", result.error);
  assert.equal(result.reason, "detached_head");
  assert.equal(result.headSha, orphanSha);
  assert.equal(result.currentBranch, "detached");
  assert.equal(result.actions.length, 0, JSON.stringify(result.actions));
  // Nothing was switched away from: still detached at the same commit, and
  // that commit is not the remote's main.
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
  assert.notEqual(orphanSha, remoteSha);
});

test("sync fast-forwards a detached HEAD whose commit a local branch contains", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-reach-"));
  const repo = setupClonedRepo(root, "reachable-repo");
  const remoteSha = advanceRemote(repo, "main");
  git(repo.repoPath, ["fetch", "-q", "--all", "--prune"]);
  git(repo.repoPath, ["checkout", "-q", "--detach", "main"]);
  const detachedSha = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();

  const [result] = await syncAll(root, { repoName: "reachable-repo" });

  assert.equal(result.outcome, "ok", result.error);
  assert.equal(result.reason, null);
  assert.equal(result.headSha, undefined);
  assert.equal(result.currentBranch, "main");
  // Switched away from a detached HEAD: the commit, not the name "detached".
  assert.equal(result.previousBranch, detachedSha);
  assert.ok(!isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), remoteSha);
});

test("sync keeps the dirty skip ahead of the detached HEAD reachability check", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-dirty-"));
  const repo = setupClonedRepo(root, "dirty-orphan-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "dirty\n", "utf8");

  const { out: results, calls } = await withGitShim(() =>
    syncAll(root, { repoName: "dirty-orphan-repo" })
  );
  const [result] = results;

  // Dirty wins over the detached answer, and the dirty skip runs first: not
  // one reachability or network call for this repository.
  assert.equal(result.outcome, "skipped_dirty");
  assert.equal(result.reason, "worktree_dirty");
  assert.equal(result.headSha, undefined);
  const subcommands = shimSubcommands(calls);
  assert.ok(!subcommands.includes("for-each-ref"), JSON.stringify(calls));
  assert.ok(!subcommands.includes("fetch"), JSON.stringify(calls));
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("sync with --include-dirty still skips a detached HEAD on no local branch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-inclirty-"));
  const repo = setupClonedRepo(root, "dirty-orphan-include-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "dirty\n", "utf8");

  const { out: results, calls } = await withGitShim(() =>
    syncAll(root, { repoName: "dirty-orphan-include-repo", includeDirty: true })
  );
  const [result] = results;

  // With --include-dirty the dirty skip is out of the way, so the detached
  // answer decides: still no fetch, no checkout, and the commit is named.
  assert.equal(result.outcome, "skipped_dirty");
  assert.equal(result.reason, "detached_head");
  assert.equal(result.headSha, orphanSha);
  assert.equal(result.clean, false);
  const subcommands = shimSubcommands(calls);
  assert.ok(subcommands.includes("for-each-ref"), JSON.stringify(calls));
  assert.ok(!subcommands.includes("fetch"), JSON.stringify(calls));
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("sync with --include-dirty checks out a detached HEAD that a local branch contains", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-inclirty-reach-"));
  const repo = setupClonedRepo(root, "reachable-dirty-repo");
  const remoteSha = advanceRemote(repo, "main");
  git(repo.repoPath, ["fetch", "-q", "--all", "--prune"]);
  git(repo.repoPath, ["checkout", "-q", "--detach", "main"]);
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "dirty\n", "utf8");

  const [result] = await syncAll(root, { repoName: "reachable-dirty-repo", includeDirty: true });

  // The behaviour of the run before the reachability check: checkout of the
  // target, then the fast-forward, with the untracked file carried over.
  assert.equal(result.outcome, "ok", result.error);
  assert.equal(result.reason, null);
  assert.ok(
    result.actions.some((action) => action.command === "git checkout --end-of-options main"),
    JSON.stringify(result.actions)
  );
  assert.ok(!isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), remoteSha);
  assert.equal(fs.existsSync(path.join(repo.repoPath, "local.txt")), true);
});

test("sync treats a local branch named detached as an ordinary branch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-name-"));
  const repo = setupClonedRepo(root, "branch-named-detached-repo");
  git(repo.repoPath, ["checkout", "-q", "-b", "detached"]);

  // The name is the trap: the branch is "detached" and HEAD is not detached.
  const status = collectRepoStatus(repo.repoPath);
  assert.equal(status.branch, "detached");
  assert.equal(status.detached, false);

  const remoteSha = advanceRemote(repo, "main");
  // The shim refuses every for-each-ref call: only a run that never asks the
  // reachability question can finish this sync, so a detection keyed on the
  // branch name would turn this repository into an error.
  const { out: results } = await withGitShim(
    () => syncAll(root, { repoName: "branch-named-detached-repo" }),
    { failFor: "for-each-ref" }
  );
  const [result] = results;

  assert.equal(result.outcome, "ok", result.error);
  assert.equal(result.reason, null);
  assert.equal(result.headSha, undefined);
  assert.equal(result.currentBranch, "main");
  // A branch really called "detached" is an ordinary previous branch.
  assert.equal(result.previousBranch, "detached");
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), remoteSha);
});

test("sync dry-run reports the detached HEAD skip and records no action", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-dryrun-"));
  const repo = setupClonedRepo(root, "dry-orphan-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  advanceRemote(repo, "main");

  const { out: results, calls } = await withGitShim(() =>
    syncAll(root, { repoName: "dry-orphan-repo", dryRun: true })
  );
  const [result] = results;

  // Same skip as a real run: the check is read-only, so --dry-run still asks it.
  assert.equal(result.outcome, "skipped_dirty");
  assert.equal(result.reason, "detached_head");
  assert.equal(result.headSha, orphanSha);
  assert.deepEqual(result.actions, []);
  const subcommands = shimSubcommands(calls);
  assert.ok(subcommands.includes("for-each-ref"), JSON.stringify(calls));
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("sync reports an error when the detached HEAD reachability check fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-checkfail-"));
  const repo = setupClonedRepo(root, "check-fails-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  advanceRemote(repo, "main");

  const { out: results, calls } = await withGitShim(
    () => syncAll(root, { repoName: "check-fails-repo" }),
    { failFor: "for-each-ref" }
  );
  const [result] = results;

  // Fail closed: without the answer nothing is fetched and nothing is checked
  // out, and the repository carries an error instead of a skip.
  assert.equal(result.outcome, "error");
  assert.match(result.error, /shim: refused/);
  const subcommands = shimSubcommands(calls);
  assert.ok(!subcommands.includes("fetch"), JSON.stringify(calls));
  assert.ok(!subcommands.includes("checkout"), JSON.stringify(calls));
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("sync --json --strict reports a detached HEAD skip to its consumer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-main-"));
  const orphan = setupClonedRepo(root, "orphan-repo");
  const ordinary = setupClonedRepo(root, "ordinary-repo");
  const orphanSha = detachWithOrphanCommit(orphan.repoPath);
  advanceRemote(ordinary, "main");

  const text = [];
  const strictCode = await main(["sync", root, "--strict"], {
    out: (line) => text.push(line),
    err: () => {}
  });
  assert.equal(strictCode, 1, "a skipped repository is actionable under --strict");
  const line = text.find((entry) => entry.startsWith("orphan-repo: "));
  assert.ok(line, JSON.stringify(text));
  assert.ok(line.includes("outcome=skipped_dirty"), line);
  assert.ok(line.includes("reason=detached_head"), line);
  // The full SHA, so the row can be handed to git as it stands.
  assert.ok(line.includes(`head_sha=${orphanSha}`), line);
  assert.ok(!hasControl(line), line);
  assert.match(fs.readFileSync(path.join(ordinary.repoPath, "main.txt"), "utf8"), /main/);

  const json = [];
  const lenientCode = await main(["sync", root, "--json"], {
    out: (line) => json.push(line),
    err: () => {}
  });
  assert.equal(lenientCode, 0, "without --strict a skip keeps exit code 0");
  const payload = JSON.parse(json[0]);
  const entry = payload.results.find((item) => item.repo === "orphan-repo");
  assert.equal(entry.outcome, "skipped_dirty");
  assert.equal(entry.reason, "detached_head");
  assert.equal(entry.headSha, orphanSha);
  assert.deepEqual(entry.actions, []);
});

// The status listing sync reads must not depend on the caller's locale or on
// color settings: the detached marker is read off its branch line. Each test
// below would see an orphan commit abandoned (outcome ok, HEAD moved to the
// target) if the marker were missed.

test("sync skips a detached orphan commit when color.ui is always in the repository config", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-color-repo-"));
  const repo = setupClonedRepo(root, "color-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  git(repo.repoPath, ["config", "color.ui", "always"]);
  advanceRemote(repo, "main");

  const [result] = await syncAll(root, { repoName: "color-repo" });

  assert.equal(result.outcome, "skipped_dirty", result.error);
  assert.equal(result.reason, "detached_head");
  assert.equal(result.headSha, orphanSha);
  assert.deepEqual(result.actions, []);
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("sync skips a detached orphan commit when color.status is always in the global config", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-color-global-"));
  const repo = setupClonedRepo(root, "color-global-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  advanceRemote(repo, "main");
  const globalConfig = path.join(root, "global-gitconfig");
  fs.writeFileSync(globalConfig, "[color]\n\tstatus = always\n", "utf8");

  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  let result;
  try {
    // The setting really colors the listing a plain --short call reads.
    const colored = git(repo.repoPath, ["status", "--short", "--branch"]);
    assert.ok(colored.includes("\u001b["), JSON.stringify(colored));
    [result] = await syncAll(root, { repoName: "color-global-repo" });
  } finally {
    if (saved === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = saved;
    }
  }

  assert.equal(result.outcome, "skipped_dirty", result.error);
  assert.equal(result.reason, "detached_head");
  assert.equal(result.headSha, orphanSha);
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("sync skips a detached orphan commit when git translates the --short status line", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-locale-"));
  const repo = setupClonedRepo(root, "locale-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  advanceRemote(repo, "main");

  // A git that answers the --short listing in German, as a translated build
  // does under a German locale, and gives every other call its real answer.
  const preamble =
    'case " $* " in\n' +
    '*" status "*" --short "*) printf \'## HEAD (kein Branch)\\n\'; exit 0;;\n' +
    "esac\n";
  const { out: results, calls } = await withGitShim(
    () => syncAll(root, { repoName: "locale-repo" }),
    { preamble }
  );
  const [result] = results;

  assert.equal(result.outcome, "skipped_dirty", result.error);
  assert.equal(result.reason, "detached_head");
  assert.equal(result.headSha, orphanSha);
  // The status read asked for the porcelain form, which git never translates.
  const statusCalls = calls.filter((call, index) => shimSubcommands(calls)[index] === "status");
  assert.ok(statusCalls.length > 0, JSON.stringify(calls));
  for (const call of statusCalls) {
    assert.ok(call.split(" ").includes("--porcelain"), call);
    assert.ok(!call.split(" ").includes("--short"), call);
  }
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("collectRepoStatus reads the branch name from the porcelain listing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-porcelain-branch-"));

  // No commits yet: "## No commits yet on main".
  const unborn = path.join(root, "unborn-repo");
  fs.mkdirSync(unborn);
  git(root, ["init", "-q", "-b", "main", unborn]);
  const unbornStatus = collectRepoStatus(unborn);
  assert.equal(unbornStatus.branch, "main");
  assert.equal(unbornStatus.detached, false);

  // Unborn branch with an upstream: "## No commits yet on dev.x...origin/main [gone]".
  const unbornUpstream = path.join(root, "unborn-repo-upstream");
  fs.mkdirSync(unbornUpstream);
  git(root, ["init", "-q", "-b", "dev.x", unbornUpstream]);
  git(unbornUpstream, ["remote", "add", "origin", path.join(root, "nonexistent-remote.git")]);
  git(unbornUpstream, ["config", "branch.dev.x.remote", "origin"]);
  git(unbornUpstream, ["config", "branch.dev.x.merge", "refs/heads/main"]);
  assert.match(
    git(unbornUpstream, ["status", "--porcelain", "--branch"]),
    /^## No commits yet on dev\.x\.\.\.origin\/main/
  );
  const unbornUpstreamStatus = collectRepoStatus(unbornUpstream);
  assert.equal(unbornUpstreamStatus.branch, "dev.x");
  assert.equal(unbornUpstreamStatus.detached, false);

  // Ahead of the upstream: "## main...origin/main [ahead 1]".
  const repo = setupClonedRepo(root, "ahead-repo");
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "local\n", "utf8");
  git(repo.repoPath, ["add", "local.txt"]);
  git(repo.repoPath, ["commit", "-q", "-m", "local"]);
  assert.match(git(repo.repoPath, ["status", "--porcelain", "--branch"]), /^## main\.\.\.origin\/main \[ahead 1\]/);
  const aheadStatus = collectRepoStatus(repo.repoPath);
  assert.equal(aheadStatus.branch, "main");
  assert.equal(aheadStatus.detached, false);
  assert.equal(aheadStatus.clean, true);

  // A color setting does not leak escape codes into the name.
  git(repo.repoPath, ["config", "color.ui", "always"]);
  assert.equal(collectRepoStatus(repo.repoPath).branch, "main");
});

test("sync skips a detached orphan commit that only a tag and a remote-tracking ref hold", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-tag-remote-"));
  const repo = setupClonedRepo(root, "tag-remote-repo");
  const orphanSha = detachWithOrphanCommit(repo.repoPath);
  git(repo.repoPath, ["tag", "keep-me", orphanSha]);
  git(repo.repoPath, ["update-ref", "refs/remotes/origin/x", orphanSha]);
  advanceRemote(repo, "main");

  const [result] = await syncAll(root, { repoName: "tag-remote-repo" });

  // A tag or a remote-tracking ref is not a local branch: the next fetch
  // --prune may delete the remote ref, and the tag does not move with work.
  assert.equal(result.outcome, "skipped_dirty", result.error);
  assert.equal(result.reason, "detached_head");
  assert.equal(result.headSha, orphanSha);
  assert.deepEqual(result.actions, []);
  assert.ok(isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), orphanSha);
});

test("sync switches away from a detached HEAD that only a non-target local branch contains", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-detached-feature-"));
  const repo = setupClonedRepo(root, "feature-repo");
  git(repo.repoPath, ["checkout", "-q", "-b", "feature/x"]);
  fs.writeFileSync(path.join(repo.repoPath, "feature.txt"), "feature\n", "utf8");
  git(repo.repoPath, ["add", "feature.txt"]);
  git(repo.repoPath, ["commit", "-q", "-m", "feature work"]);
  const featureSha = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
  git(repo.repoPath, ["checkout", "-q", "--detach", "feature/x"]);
  // Packed refs: the branch name is read from packed-refs, not a loose file.
  git(repo.repoPath, ["pack-refs", "--all"]);
  const remoteSha = advanceRemote(repo, "main");

  const [result] = await syncAll(root, { repoName: "feature-repo" });

  // feature/x keeps the commit, so nothing is lost by switching to main.
  assert.equal(result.outcome, "ok", result.error);
  assert.equal(result.reason, null);
  assert.equal(result.headSha, undefined);
  assert.equal(result.currentBranch, "main");
  assert.equal(result.previousBranch, featureSha);
  assert.ok(!isDetached(repo.repoPath));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), remoteSha);
  assert.equal(git(repo.repoPath, ["rev-parse", "refs/heads/feature/x"]).trim(), featureSha);
});

// No switch ran: the worktree already sits on the target branch, so the row
// lists the fetch only and names the branch the run started on. (A merge
// failing right after a switch that creates a tracking branch cannot be
// produced with real git: the new branch starts at origin/<target>, so the
// fast-forward is a no-op.)
test("sync of a failed merge without a switch lists the fetch only and keeps the branch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-partial-sync-noswitch-"));
  const repo = setupClonedRepo(root, "stale-main");
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "local\n", "utf8");
  git(repo.repoPath, ["add", "local.txt"]);
  git(repo.repoPath, ["commit", "-q", "-m", "local only"]);
  advanceRemote(repo, "main");

  const run = runBin(["sync", root, "--json"]);
  assert.equal(run.status, 1, run.stderr);
  const [entry] = JSON.parse(run.stdout).results;
  assert.equal(entry.outcome, "error");
  assert.match(entry.error, /fast-forward|diverging/i);
  assert.equal(entry.currentBranch, "main");
  assert.equal(entry.previousBranch, undefined);
  assert.equal(entry.targetBranch, "main");
  assert.deepEqual(entry.actions, [{ command: "git fetch --all --prune", dryRun: false }]);
});

// A sync that fails after git commands already ran must tell its consumer how
// far it got: the actions that completed, the fields already read, and the
// branch the checkout really left the repository on. The row is checked where
// automation sees it: the bin, its JSON and its text output. The fixture sits
// on a feature branch with a local-only commit on main, so the switch to the
// target succeeds and the fast-forward of the diverged main is what fails.
test("sync of a failed merge reports the actions that ran and the branch it is on", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-partial-sync-"));
  const repo = setupClonedRepo(root, "stale-main");
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "local\n", "utf8");
  git(repo.repoPath, ["add", "local.txt"]);
  git(repo.repoPath, ["commit", "-q", "-m", "local only"]);
  git(repo.repoPath, ["checkout", "-q", "-b", "feature"]);
  advanceRemote(repo, "main");

  const run = runBin(["sync", root, "--json"]);
  assert.equal(run.status, 1, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.exitCode, run.status);
  const [entry] = payload.results;
  assert.equal(entry.repo, "stale-main");
  assert.equal(entry.outcome, "error");
  assert.match(entry.error, /fast-forward|diverging/i);
  // the checkout landed on main and the merge never moved anything: the row
  // says where the worktree really is, not where the run started
  assert.equal(entry.currentBranch, "main");
  assert.equal(entry.previousBranch, "feature");
  assert.equal(git(repo.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
  assert.equal(entry.targetBranch, "main");
  assert.equal(entry.clean, true);
  assert.deepEqual(entry.counts, { staged: 0, unstaged: 0, untracked: 0 });
  // the fetch and the checkout completed; the merge that failed is not there
  assert.deepEqual(entry.actions, [
    { command: "git fetch --all --prune", dryRun: false },
    { command: "git checkout --end-of-options main", dryRun: false }
  ]);

  // Text output shows those actions on a second line, the way it does for a
  // successful row. Back on the branch the run above started on, so this run
  // switches again and runs the same commands.
  git(repo.repoPath, ["checkout", "-q", "feature"]);
  const text = runBin(["sync", root]);
  assert.equal(text.status, 1, text.stderr);
  const lines = text.stdout.split("\n");
  assert.ok(lines[0].startsWith("stale-main: outcome=error message="), JSON.stringify(lines));
  assert.ok(lines[0].includes("previous=feature"), JSON.stringify(lines));
  assert.equal(lines[1], "  git fetch --all --prune -> git checkout --end-of-options main");
});

test("sync text row of a successful switch names the previous branch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-success-previous-text-"));
  const repo = setupClonedRepo(root, "feature-repo");
  git(repo.repoPath, ["checkout", "-q", "-b", "feature"]);

  const run = runBin(["sync", root]);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split("\n");
  assert.ok(
    lines[0].startsWith("feature-repo: outcome=ok current=main previous=feature "),
    JSON.stringify(lines)
  );
});

test("sync of a failed merge from a detached HEAD names the commit it switched from", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-partial-sync-detached-"));
  const repo = setupClonedRepo(root, "stale-main");
  git(repo.repoPath, ["checkout", "-q", "-b", "feature"]);
  fs.writeFileSync(path.join(repo.repoPath, "feature.txt"), "feature\n", "utf8");
  git(repo.repoPath, ["add", "feature.txt"]);
  git(repo.repoPath, ["commit", "-q", "-m", "feature work"]);
  const featureSha = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
  git(repo.repoPath, ["checkout", "-q", "main"]);
  fs.writeFileSync(path.join(repo.repoPath, "local.txt"), "local\n", "utf8");
  git(repo.repoPath, ["add", "local.txt"]);
  git(repo.repoPath, ["commit", "-q", "-m", "local only"]);
  git(repo.repoPath, ["checkout", "-q", "--detach", featureSha]);
  advanceRemote(repo, "main");

  const run = runBin(["sync", root, "--json"]);
  assert.equal(run.status, 1, run.stderr);
  const [entry] = JSON.parse(run.stdout).results;
  assert.equal(entry.outcome, "error");
  assert.match(entry.error, /fast-forward|diverging/i);
  assert.equal(entry.currentBranch, "main");
  assert.equal(entry.previousBranch, featureSha);
});

test("sync switching away from a branch without any commit carries no previousBranch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-unborn-previous-"));
  const { originPath } = setupClonedRepo(root, "source");
  const repoPath = path.join(root, "unborn");
  git(root, ["init", "-q", "-b", "fresh", repoPath]);
  git(repoPath, ["remote", "add", "origin", originPath]);

  const run = runBin(["sync", root, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  const entry = JSON.parse(run.stdout).results.find((candidate) => candidate.repo === "unborn");
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.currentBranch, "main");
  // The unborn branch has no ref to check out, so it is not named.
  assert.equal(entry.previousBranch, undefined);
  assert.equal("previousBranch" in entry, false);
  assert.ok(
    entry.actions.some((action) => action.command === "git checkout -b main --track --end-of-options origin/main"),
    JSON.stringify(entry.actions)
  );
});

// A symbolic link below the root that names a repository is input git-batch
// does not act on. Every case below runs the bin, so a row that appears, a git
// process that starts and an exit code that moves are seen the way an
// automation caller sees them.

// One scanned folder with every kind of child the discovery has to tell apart.
// The link targets live outside it, so the links are the only children that
// point anywhere.
function linkFixture(prefix) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const root = path.join(base, "ws");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const realRepo = path.join(root, "zz-repo");
  fs.mkdirSync(realRepo, { recursive: true });
  git(base, ["init", realRepo]);

  const targetRepo = path.join(outside, "target-repo");
  fs.mkdirSync(targetRepo, { recursive: true });
  git(base, ["init", targetRepo]);
  fs.mkdirSync(path.join(outside, "plain-dir"), { recursive: true });
  fs.writeFileSync(path.join(outside, "plain-file"), "plain\n", "utf8");

  fs.symlinkSync(path.join("..", "outside", "target-repo"), path.join(root, "aa-link-repo"), "dir");
  fs.symlinkSync(path.join("..", "outside", "target-repo"), path.join(root, ".hidden-link-repo"), "dir");
  fs.symlinkSync(path.join("..", "outside", "plain-dir"), path.join(root, "link-dir"), "dir");
  fs.symlinkSync(path.join("..", "outside", "plain-file"), path.join(root, "link-file"), "file");
  fs.symlinkSync(path.join("..", "outside", "nothing-here"), path.join(root, "link-dangling"), "dir");

  return { base, root };
}

function rowNames(stdout) {
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(":")[0]);
}

test("a symlinked repository gets one skipped row and no git command, links to anything else get nothing", () => {
  const ws = linkFixture("git-batch-link-");
  const linkPath = path.join(ws.root, "aa-link-repo");

  // the whole run over all of them: the link that names a repository is one
  // row, the real child keeps its own, and a link to a plain directory, to a
  // file or to nothing adds neither a row nor an error
  const run = runBin(["list", ws.root]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.deepEqual(run.stdout.split("\n").filter(Boolean), [
    `aa-link-repo: outcome=skipped_symlink path=${linkPath}`,
    `zz-repo: ${path.join(ws.root, "zz-repo")}`
  ]);

  // the filters and --include-hidden apply to it as to a real child
  for (const [argv, expected] of [
    [["--only", "aa-link"], ["aa-link-repo"]],
    [["--exclude", "aa-link"], ["zz-repo"]],
    [["--include-hidden", "--only", "hidden"], [".hidden-link-repo"]]
  ]) {
    const filtered = runBin(["list", ws.root, ...argv]);
    assert.equal(filtered.status, 0, filtered.stderr);
    assert.deepEqual(rowNames(filtered.stdout), expected, argv.join(" "));
  }

  // without --include-hidden the hidden link is not even a candidate
  const notHidden = runBin(["list", ws.root, "--only", "hidden"]);
  assert.equal(notHidden.status, 0, notHidden.stderr);
  assert.equal(notHidden.stdout, "No git repositories found on this level.\n");

  // the JSON row: name, the path of the link itself, and no other field
  const json = runBin(["list", ws.root, "--json", "--only", "aa-link"]);
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.repoCount, 1);
  assert.deepEqual(payload.results, [
    { repo: "aa-link-repo", path: linkPath, outcome: "skipped_symlink" }
  ]);
});

test("a skipped symbolic link is listed by every command and never changes the exit code (table)", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-link-silent-")));
  const root = path.join(base, "ws");
  const linkPath = path.join(root, "only-link");
  fs.mkdirSync(root, { recursive: true });
  // The target carries a `.git` entry that is an empty folder, so discovery
  // sees a repository there and git does not: any git process started in it
  // would fail, and that row would end with an error outcome and exit code 1.
  // An exit code of 0 below is therefore the proof that no git command ran
  // through the link.
  fs.mkdirSync(path.join(base, "target", ".git"), { recursive: true });
  fs.symlinkSync(path.join("..", "target"), linkPath, "dir");

  for (const command of ["list", "status", "branches", "dirty", "fetch", "sync"]) {
    for (const strict of [[], ["--strict"]]) {
      const label = `${command} ${strict.join(" ")}`.trim();
      const json = runBin([command, root, "--json", ...strict]);
      const payload = JSON.parse(json.stdout);
      assert.equal(json.status, 0, `${label}: ${json.stdout}${json.stderr}`);
      assert.equal(payload.exitCode, json.status, label);
      assert.equal(payload.repoCount, 1, label);
      assert.deepEqual(
        payload.results,
        [{ repo: "only-link", path: linkPath, outcome: "skipped_symlink" }],
        label
      );

      const text = runBin([command, root, ...strict]);
      assert.equal(text.status, 0, `${label}: ${text.stdout}${text.stderr}`);
      // the skipped row is the whole output: the sentence for a level with
      // nothing on it is not printed when a repository was skipped
      assert.deepEqual(
        text.stdout.split("\n").filter(Boolean),
        [`only-link: outcome=skipped_symlink path=${linkPath}`],
        label
      );
    }
  }
});

test("a skipped symbolic link is never the owner of a shared fetch", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-link-shared-")));
  const root = path.join(base, "ws");
  fs.mkdirSync(root, { recursive: true });
  // The link sorts before the repository it points at, so a followed link
  // would be the one to run the shared fetch and the repository would report
  // waiting for it.
  setupClonedRepo(root, "repo");
  fs.symlinkSync("repo", path.join(root, "alink"), "dir");

  const run = runBin([
    "fetch",
    root,
    "--json",
    "--concurrency",
    "1",
    "--only",
    "/^(alink|repo)$/"
  ]);
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.repoCount, 2);
  assert.deepEqual(
    payload.results.map((entry) => [entry.repo, entry.outcome]),
    [
      ["alink", "skipped_symlink"],
      ["repo", "ok"]
    ]
  );
  // the link ran nothing, and the repository fetched for itself: no row waits
  // on a fetch the link supposedly started
  assert.equal("actions" in payload.results[0], false);
  assert.deepEqual(payload.results[1].actions, [
    { command: "git fetch --all --prune", dryRun: false }
  ]);
});

// `status --fetch` keeps a failed fetch off the exit code, so the rows above
// cannot show a fetch that ran through a link. The target here is a clone that
// was never fetched: git leaves a FETCH_HEAD in the repository it fetches.
test("no command that fetches runs a fetch through a symbolic link (table)", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-link-fetch-")));
  const root = path.join(base, "ws");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const target = setupClonedRepo(outside, "target");
  const real = setupClonedRepo(root, "real");
  fs.symlinkSync(target.repoPath, path.join(root, "alink"), "dir");
  const fetchHead = (repoPath) => path.join(repoPath, ".git", "FETCH_HEAD");

  for (const argv of [["status", "--fetch"], ["status", "--fetch", "--strict"], ["fetch"], ["sync"]]) {
    const label = argv.join(" ");
    fs.rmSync(fetchHead(real.repoPath), { force: true });
    const run = runBin([argv[0], root, ...argv.slice(1), "--json"]);
    assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
    assert.equal(fs.existsSync(fetchHead(real.repoPath)), true, `${label}: the real child is fetched`);
    assert.equal(fs.existsSync(fetchHead(target.repoPath)), false, `${label}: the link target is not`);
  }
});

test("--root and a positional root may only disagree when they name the same folder (table)", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-two-roots-")));
  const a = path.join(base, "a");
  const b = path.join(base, "b");
  for (const dir of [a, b]) {
    fs.mkdirSync(path.join(dir, "probe-repo"), { recursive: true });
    git(base, ["init", path.join(dir, "probe-repo")]);
  }

  // the exit code a usage error has always had
  assert.equal(runBin(["list", "--no-such-flag"]).status, 1);

  for (const [argv, expect, named] of [
    [["list", a, "--root", b], "conflict", [a, b]],
    [["list", "--root", a, b], "conflict", [a, b]],
    [["list", "--root=" + a, b], "conflict", [a, b]],
    [["list", `${a}/.`, "--root", b], "conflict", [`${a}/.`, b]],
    [["list", "--root=", b], "conflict", [b]],
    [["list", a, "--root", a], "a", null],
    // one folder in two spellings: the resolved paths decide, not the strings
    [["list", "--root", a, `${a}/`], "a", null],
    [["list", "--root", a, `${b}/../a`], "a", null],
    [["list", "--root", path.relative(process.cwd(), a), a], "a", null],
    [["list", "--root=" + a, a], "a", null],
    [["list", a], "a", null],
    [["list", "--root", a], "a", null]
  ]) {
    const label = argv.join(" ");
    const run = runBin(argv);
    if (expect === "conflict") {
      assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
      // the error names both values, and nothing was scanned
      for (const value of named) {
        assert.ok(run.stderr.includes(value), `${label}: ${run.stderr}`);
      }
      assert.equal(run.stdout, "", label);
      continue;
    }
    assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
    assert.deepEqual(
      run.stdout.split("\n").filter(Boolean),
      [`probe-repo: ${path.join(a, "probe-repo")}`],
      label
    );
  }
});

// A child whose `.git` entry is a symbolic link points at a git directory
// elsewhere. Like a child that is itself a link, it is named and not
// followed, by every command that lists repositories.
test("a child whose .git is a symlink gets a skipped row and the target keeps its branch", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-dotgit-link-")));
  const root = path.join(base, "ws");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const target = setupClonedRepo(outside, "target");
  git(target.repoPath, ["checkout", "-b", "feature"]);

  const linked = path.join(root, "linked");
  fs.mkdirSync(linked, { recursive: true });
  fs.symlinkSync(path.join(target.repoPath, ".git"), path.join(linked, ".git"), "dir");
  const dangling = path.join(root, "dangling");
  fs.mkdirSync(dangling, { recursive: true });
  fs.symlinkSync(path.join(outside, "nothing", ".git"), path.join(dangling, ".git"), "dir");

  for (const command of ["list", "status", "fetch", "sync"]) {
    for (const strict of [[], ["--strict"]]) {
      const label = `${command} ${strict.join(" ")}`.trim();
      const run = runBin([command, root, "--json", ...strict]);
      assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.repoCount, 1, label);
      assert.deepEqual(
        payload.results,
        [{ repo: "linked", path: linked, outcome: "skipped_symlink" }],
        label
      );
    }
  }
  assert.equal(git(target.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature");
});

test("the scanned root with a symlinked .git gets a skipped row under --include-current", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-root-dotgit-link-")));
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside, { recursive: true });
  const target = setupClonedRepo(outside, "target");
  git(target.repoPath, ["checkout", "-b", "feature"]);

  const root = path.join(base, "ws");
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(path.join(target.repoPath, ".git"), path.join(root, ".git"), "dir");

  for (const command of ["list", "status", "fetch", "sync"]) {
    for (const strict of [[], ["--strict"]]) {
      const label = `${command} ${strict.join(" ")}`.trim();
      const run = runBin([command, root, "--json", "--include-current", ...strict]);
      assert.equal(run.status, 0, `${label}: ${run.stdout}${run.stderr}`);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.repoCount, 1, label);
      assert.deepEqual(
        payload.results,
        [{ repo: "ws", path: root, outcome: "skipped_symlink" }],
        label
      );
    }
  }
  assert.equal(git(target.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature");

  // A dangling .git link at the root is no repository, as before.
  const danglingRoot = path.join(base, "dangling-root");
  fs.mkdirSync(danglingRoot, { recursive: true });
  fs.symlinkSync(path.join(outside, "nothing", ".git"), path.join(danglingRoot, ".git"), "dir");
  const run = runBin(["list", danglingRoot, "--include-current"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "No git repositories found on this level.\n");
});

test("GIT_DIR and GIT_WORK_TREE naming another repository do not move status or sync", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-gitdir-env-")));
  const root = path.join(base, "ws");
  const outside = path.join(base, "outside");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const plain = setupClonedRepo(root, "plain");
  const other = setupClonedRepo(outside, "other");
  git(plain.repoPath, ["checkout", "-b", "feature"]);
  git(other.repoPath, ["checkout", "-b", "feature"]);
  const env = {
    GIT_DIR: path.join(other.repoPath, ".git"),
    GIT_WORK_TREE: other.repoPath
  };

  const status = runBin(["status", root, "--json", "--only", "plain"], env);
  assert.equal(status.status, 0, status.stderr);
  const statusPayload = JSON.parse(status.stdout);
  assert.equal(statusPayload.results[0].repo, "plain");
  assert.equal(statusPayload.results[0].currentBranch, "feature");

  const sync = runBin(["sync", root, "--json", "--only", "plain"], env);
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(JSON.parse(sync.stdout).results[0].outcome, "ok");
  assert.equal(git(plain.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
  assert.equal(git(other.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature");
});

test("a GIT_CONFIG naming an empty file does not hide a repository hook from the listing", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-gitconfig-env-")));
  const root = path.join(base, "ws");
  fs.mkdirSync(root, { recursive: true });
  const repo = setupClonedRepo(root, "plain");
  const markerDir = path.join(base, "markers");
  fs.mkdirSync(markerDir, { recursive: true });
  const script = path.join(base, "hook.sh");
  fs.writeFileSync(script, `#!/bin/sh\n: > "${path.join(markerDir, "ran")}"\n`, "utf8");
  fs.chmodSync(script, 0o755);
  git(repo.repoPath, ["config", "hook.probe.command", script]);
  git(repo.repoPath, ["config", "hook.probe.event", "reference-transaction"]);
  // Advance origin so the fetch updates a ref and the hook would fire.
  fs.writeFileSync(path.join(repo.seedPath, "README.md"), "# plain\n\nupdated\n", "utf8");
  git(repo.seedPath, ["commit", "-am", "update remote"]);
  git(repo.seedPath, ["push", "origin", "main"]);
  const emptyConfig = path.join(base, "empty");
  fs.writeFileSync(emptyConfig, "", "utf8");

  const run = runBin(["fetch", root, "--json"], { GIT_CONFIG: emptyConfig });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).results[0].outcome, "ok");
  assert.equal(fs.existsSync(path.join(markerDir, "ran")), false);
});

// A child whose `.git` is empty or damaged is not a repository git can
// read, and git must not walk up to the repository that contains the
// scanned folder instead. The child gets an error row and the outer
// repository keeps its branch.
test("a child with an empty or damaged .git errors instead of acting on the repository above the scanned root", () => {
  const variants = [
    [
      "empty .git directory",
      (gitDir) => {
        fs.mkdirSync(gitDir, { recursive: true });
      }
    ],
    [
      ".git without HEAD",
      (gitDir) => {
        fs.mkdirSync(path.join(gitDir, "objects"), { recursive: true });
        fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
        fs.writeFileSync(path.join(gitDir, "config"), "", "utf8");
      }
    ]
  ];
  for (const [label, damage] of variants) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-batch-damaged-dotgit-")));
    const outer = setupClonedRepo(base, "outer");
    git(outer.repoPath, ["checkout", "-b", "feature"]);
    const root = path.join(outer.repoPath, "ws");
    const child = path.join(root, "child");
    fs.mkdirSync(child, { recursive: true });
    damage(path.join(child, ".git"));

    // On a file system that ignores case, the root typed in another case
    // reaches the same folder, and git still has to stop there.
    const roots = [root];
    const otherCase = path.join(outer.repoPath, "WS");
    if (fs.existsSync(otherCase)) roots.push(otherCase);

    // `branches` is in the table because it once read the branch through a
    // helper that turned any git failure into the name "unknown": an
    // unreadable repository was reported as ok, with exit code 0.
    for (const [command, typedRoot] of roots.flatMap((r) => [
      ["status", r],
      ["branches", r],
      ["sync", r]
    ])) {
      const run = runBin([command, typedRoot, "--json"]);
      assert.equal(run.status, 1, `${label} ${command} ${typedRoot}: ${run.stdout}${run.stderr}`);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.repoCount, 1, `${label} ${command}`);
      assert.equal(payload.results.length, 1, `${label} ${command}`);
      assert.equal(payload.results[0].repo, "child", `${label} ${command}`);
      assert.equal(payload.results[0].path, path.join(typedRoot, "child"), `${label} ${command}`);
      assert.equal(payload.results[0].outcome, "error", `${label} ${command}`);
      assert.ok(payload.results[0].error, `${label} ${command}`);
      assert.equal(
        git(outer.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(),
        "feature",
        `${label} ${command}: the outer repository keeps its branch`
      );
    }
  }
});
