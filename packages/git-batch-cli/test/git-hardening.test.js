const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const http = require("node:http");
const { execFile, execFileSync } = require("node:child_process");
// `test` is provided as a Vitest global (see vitest.config.mjs).

const { gitHardening, main, runGit, runGitAsync } = require("../src/cli");

// Plain git for building fixtures. It never goes through the hardening: a
// fixture command that must not fire a hostile config is run before the
// hostile config is written, and the controls below use it on purpose.
function git(cwd, args, env = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
    killSignal: "SIGKILL"
  });
}

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// An executable that records that it ran by creating <markerDir>/<name>.
function writeMarkerScript(file, markerDir, name, extra = "") {
  fs.writeFileSync(
    file,
    `#!/bin/sh\n: > "${path.join(markerDir, name)}"\n${extra}\n`,
    "utf8"
  );
  fs.chmodSync(file, 0o755);
}

function markers(markerDir) {
  return fs.readdirSync(markerDir).sort();
}

function clearMarkers(markerDir) {
  for (const name of fs.readdirSync(markerDir)) {
    fs.unlinkSync(path.join(markerDir, name));
  }
}

function setupClonedRepo(root, repoName) {
  const originPath = path.join(root, `${repoName}-origin.git`);
  const seedPath = path.join(root, `${repoName}-seed`);
  const repoPath = path.join(root, repoName);
  git(root, ["init", "--bare", originPath]);
  git(root, ["clone", originPath, seedPath]);
  git(seedPath, ["config", "user.name", "Test User"]);
  git(seedPath, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(seedPath, "README.md"), `# ${repoName}\n`, "utf8");
  git(seedPath, ["add", "README.md"]);
  git(seedPath, ["commit", "-m", "init"]);
  git(seedPath, ["branch", "-M", "main"]);
  git(seedPath, ["push", "-u", "origin", "main"]);
  git(originPath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["clone", originPath, repoPath]);
  git(repoPath, ["config", "user.name", "Test User"]);
  git(repoPath, ["config", "user.email", "test@example.com"]);
  git(repoPath, ["checkout", "main"]);
  return { originPath, repoPath, seedPath };
}

function advanceRemote(repo) {
  // unique content, so every call is a new commit
  fs.writeFileSync(path.join(repo.seedPath, "next.txt"), `next ${Math.random()}\n`, "utf8");
  git(repo.seedPath, ["add", "next.txt"]);
  git(repo.seedPath, ["commit", "-m", "advance"]);
  git(repo.seedPath, ["push", "origin", "main"]);
  return git(repo.seedPath, ["rev-parse", "HEAD"]).trim();
}

function captureIo() {
  const lines = [];
  return { lines, io: { out: (line) => lines.push(line), err: (line) => lines.push(line) } };
}

async function run(argv) {
  const { lines, io } = captureIo();
  const code = await main(argv, io);
  return { code, out: lines.join("\n") };
}

function jsonRun(out) {
  return JSON.parse(out);
}

// ---------------------------------------------------------------------------
// The helper

const EXPECTED_CONFIG_ARGS = [
  "-c",
  "safe.bareRepository=explicit",
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${os.devNull}`,
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.alternateRefsCommand=",
  "-c",
  "core.askPass=",
  "-c",
  "merge.verifySignatures=false"
];

test("gitHardening for a non-fetching call: seven config pairs, six env switches", () => {
  assert.deepEqual(gitHardening({ fetching: false }), {
    configArgs: EXPECTED_CONFIG_ARGS,
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PROXY_COMMAND: "",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: ""
    }
  });
});

test("gitHardening appends one hook.<name>.enabled=false per configured hook, dotted names intact", () => {
  const result = gitHardening({ fetching: true, hookNames: ["evil", "team.audit"] });
  assert.deepEqual(result.configArgs, [
    ...EXPECTED_CONFIG_ARGS,
    "-c",
    "hook.evil.enabled=false",
    "-c",
    "hook.team.audit.enabled=false"
  ]);
});

test("gitHardening for a fetching call keeps lazy fetch and the transport allow-list", () => {
  const result = gitHardening({ fetching: true });
  assert.deepEqual(result.configArgs, EXPECTED_CONFIG_ARGS);
  assert.deepEqual(result.env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PROXY_COMMAND: ""
  });
  assert.ok(!("GIT_NO_LAZY_FETCH" in result.env));
  assert.ok(!("GIT_ALLOW_PROTOCOL" in result.env));
});

test("gitHardening without an argument is the non-fetching form", () => {
  assert.deepEqual(gitHardening(), gitHardening({ fetching: false }));
});

// ---------------------------------------------------------------------------
// Every git process of both runners carries the hardening. A fake `git` on
// PATH records the argument vector and the hardening-related environment the
// process was started with.

function installFakeGit() {
  const binDir = tmp("git-batch-fakegit-bin-");
  const logFile = path.join(binDir, "calls.log");
  const vars = [
    "GIT_TERMINAL_PROMPT",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_OPTIONAL_LOCKS",
    "GIT_NO_LAZY_FETCH",
    "GIT_ALLOW_PROTOCOL",
    "GIT_PROXY_COMMAND",
    "LC_ALL"
  ];
  const hookListFile = path.join(binDir, "hooklist");
  const hookExitFile = path.join(binDir, "hookexit");
  // "${V-<unset>}" tells a variable set to "" from an unset one.
  const script = [
    "#!/bin/sh",
    "{",
    "echo ARGV",
    'for a in "$@"; do printf "%s\\n" "$a"; done',
    "echo ENV",
    ...vars.map((v) => `printf '${v}=%s\\n' "\${${v}-<unset>}"`),
    "echo END",
    `} >> "${logFile}"`,
    // the hook listing call: answer from the files the test wrote
    'case " $* " in *" --get-regexp "*)',
    `  cat "${hookListFile}" 2>/dev/null; code=$(cat "${hookExitFile}" 2>/dev/null || echo 1);`,
    '  if [ "$code" = signal ]; then kill -KILL $$; fi; exit "$code";;',
    "esac",
    "exit 0",
    ""
  ].join("\n");
  const gitFile = path.join(binDir, "git");
  fs.writeFileSync(gitFile, script, "utf8");
  fs.chmodSync(gitFile, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  return {
    // What the hook listing returns: raw bytes as git config -z prints them,
    // and an exit code (1 is "no matching key").
    setHookListing(raw, exitCode) {
      fs.writeFileSync(hookListFile, raw);
      fs.writeFileSync(hookExitFile, String(exitCode));
    },
    // Every call except the hook listing.
    calls() {
      return this.allCalls().filter((call) => !call.argv.includes("--get-regexp"));
    },
    allCalls() {
      if (!fs.existsSync(logFile)) {
        return [];
      }
      const calls = [];
      let current = null;
      let section = null;
      for (const line of fs.readFileSync(logFile, "utf8").split("\n")) {
        if (line === "ARGV") {
          current = { argv: [], env: {} };
          section = "argv";
        } else if (line === "ENV") {
          section = "env";
        } else if (line === "END") {
          calls.push(current);
          current = null;
        } else if (current && section === "argv") {
          current.argv.push(line);
        } else if (current && section === "env" && line) {
          const eq = line.indexOf("=");
          current.env[line.slice(0, eq)] = line.slice(eq + 1);
        }
      }
      return calls;
    },
    restore() {
      process.env.PATH = previousPath;
    }
  };
}

const NON_FETCHING_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PROXY_COMMAND: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: ""
};

const FETCHING_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PROXY_COMMAND: "",
  GIT_NO_LAZY_FETCH: "<unset>",
  GIT_ALLOW_PROTOCOL: "<unset>"
};

function withFakeGit(fn) {
  const fake = installFakeGit();
  const savedLazy = process.env.GIT_NO_LAZY_FETCH;
  const savedProto = process.env.GIT_ALLOW_PROTOCOL;
  const savedProxy = process.env.GIT_PROXY_COMMAND;
  delete process.env.GIT_NO_LAZY_FETCH;
  delete process.env.GIT_ALLOW_PROTOCOL;
  delete process.env.GIT_PROXY_COMMAND;
  const restoreEnv = () => {
    fake.restore();
    for (const [key, value] of [
      ["GIT_NO_LAZY_FETCH", savedLazy],
      ["GIT_ALLOW_PROTOCOL", savedProto],
      ["GIT_PROXY_COMMAND", savedProxy]
    ]) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
  let result;
  try {
    result = fn(fake);
  } catch (error) {
    restoreEnv();
    throw error;
  }
  return Promise.resolve(result).finally(restoreEnv);
}

const SUBCOMMAND_CASES = [
  ["status", ["status", "--short", "--branch"], NON_FETCHING_ENV],
  ["rev-parse", ["rev-parse", "HEAD"], NON_FETCHING_ENV],
  ["config", ["config", "--get", "remote.origin.url"], NON_FETCHING_ENV],
  ["fetch", ["fetch", "--all", "--prune"], FETCHING_ENV],
  ["merge", ["merge", "--ff-only", "refs/remotes/origin/main"], FETCHING_ENV],
  ["checkout", ["checkout", "--end-of-options", "main"], FETCHING_ENV]
];

test("runGit starts every git process with the config pairs before the subcommand", async () => {
  await withFakeGit((fake) => {
    const cwd = tmp("git-batch-fakegit-cwd-");
    for (const [, args] of SUBCOMMAND_CASES) {
      runGit(cwd, args);
    }
    const calls = fake.calls();
    assert.equal(calls.length, SUBCOMMAND_CASES.length);
    SUBCOMMAND_CASES.forEach(([label, args, env], index) => {
      assert.deepEqual(calls[index].argv, [...EXPECTED_CONFIG_ARGS, ...args], label);
      for (const [key, value] of Object.entries(env)) {
        assert.equal(calls[index].env[key], value, `${label}: ${key}`);
      }
    });
  });
});

test("runGitAsync starts every git process with the config pairs before the subcommand", async () => {
  await withFakeGit(async (fake) => {
    const cwd = tmp("git-batch-fakegit-cwd-");
    for (const [, args] of SUBCOMMAND_CASES) {
      await runGitAsync(cwd, args);
    }
    const calls = fake.calls();
    assert.equal(calls.length, SUBCOMMAND_CASES.length);
    SUBCOMMAND_CASES.forEach(([label, args, env], index) => {
      assert.deepEqual(calls[index].argv, [...EXPECTED_CONFIG_ARGS, ...args], label);
      for (const [key, value] of Object.entries(env)) {
        assert.equal(calls[index].env[key], value, `${label}: ${key}`);
      }
    });
  });
});

test("a caller's env additions pass through but cannot weaken the hardening (both runners)", async () => {
  await withFakeGit(async (fake) => {
    const cwd = tmp("git-batch-fakegit-cwd-");
    const weaken = {
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "1",
      GIT_NO_LAZY_FETCH: "0",
      GIT_ALLOW_PROTOCOL: "ext"
    };
    runGit(cwd, ["rev-parse", "HEAD"], { env: weaken });
    await runGitAsync(cwd, ["rev-parse", "HEAD"], { env: weaken });
    const calls = fake.calls();
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.env.LC_ALL, "C");
      for (const [key, value] of Object.entries(NON_FETCHING_ENV)) {
        assert.equal(call.env[key], value, key);
      }
    }
  });
});

test("an inherited GIT_ALLOW_PROTOCOL is replaced for a non-fetching call and kept for a fetching one", async () => {
  await withFakeGit(async (fake) => {
    process.env.GIT_ALLOW_PROTOCOL = "file:https";
    const cwd = tmp("git-batch-fakegit-cwd-");
    runGit(cwd, ["status", "--short"]);
    runGit(cwd, ["fetch", "--quiet"]);
    const calls = fake.calls();
    assert.equal(calls[0].env.GIT_ALLOW_PROTOCOL, "");
    assert.equal(calls[1].env.GIT_ALLOW_PROTOCOL, "file:https");
  });
});

// ---------------------------------------------------------------------------
// Config-defined hooks (hook.<name>.command and hook.<name>.event) ignore
// core.hooksPath, so the hook names of a repository are listed first and each
// is disabled by name on every later call for that repository.

const NUL = String.fromCharCode(0);

// What `git config -z --get-regexp` prints: key, newline, value, NUL.
function hookListing(...keys) {
  return keys.map((key) => `${key}\nvalue${NUL}`).join("");
}

const LIST_ARGS = ["config", "-z", "--get-regexp", "^hook\\..*\\.(command|event)$"];

test("configured hook names are disabled by name on every later call, listed once per repository", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing(
      hookListing("hook.evil.command", "hook.evil.event", "hook.team.audit.event", "hook.Mixed.Case.command"),
      0
    );
    const cwd = tmp("git-batch-fakegit-cwd-");
    runGit(cwd, ["status", "--short"]);
    await runGitAsync(cwd, ["fetch", "--quiet"]);
    const all = fake.allCalls();
    assert.equal(all.length, 3, "one listing, then the two calls");
    // the listing call is hardened but has no hook switches of its own
    assert.deepEqual(all[0].argv, [...EXPECTED_CONFIG_ARGS, ...LIST_ARGS]);
    const disabled = [
      "-c",
      "hook.Mixed.Case.enabled=false",
      "-c",
      "hook.evil.enabled=false",
      "-c",
      "hook.team.audit.enabled=false"
    ];
    assert.deepEqual(all[1].argv, [...EXPECTED_CONFIG_ARGS, ...disabled, "status", "--short"]);
    assert.deepEqual(all[2].argv, [...EXPECTED_CONFIG_ARGS, ...disabled, "fetch", "--quiet"]);
    // another repository is listed on its own
    runGit(tmp("git-batch-fakegit-cwd-"), ["status", "--short"]);
    assert.equal(fake.allCalls().length, 5);
  });
});

test("no hook keys (listing exit 1) means no hook switches", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing("", 1);
    const cwd = tmp("git-batch-fakegit-cwd-");
    runGit(cwd, ["status", "--short"]);
    assert.deepEqual(fake.calls()[0].argv, [...EXPECTED_CONFIG_ARGS, "status", "--short"]);
  });
});

test("a listing that fails refuses the repository: nothing else is started, even with allowFailure", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing("", 128);
    const cwd = tmp("git-batch-fakegit-cwd-");
    assert.throws(() => runGit(cwd, ["status", "--short"], { allowFailure: true }), /refusing to run git/);
    await assert.rejects(
      runGitAsync(cwd, ["fetch", "--quiet"], { allowFailure: true }),
      /refusing to run git/
    );
    assert.deepEqual(fake.calls(), [], "no call other than the listing may start");
    assert.equal(fake.allCalls().length, 2);
  });
});

test("a listing killed by a signal refuses the repository instead of reading as no hooks", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing("", "signal");
    const cwd = tmp("git-batch-fakegit-cwd-");
    assert.throws(() => runGit(cwd, ["status", "--short"], { allowFailure: true }), /refusing to run git/);
    assert.deepEqual(fake.calls(), []);
  });
});

test("a hook name that cannot be a -c key refuses the repository before any other call", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing(hookListing("hook.fine.command", "hook.a=b.command"), 0);
    const cwd = tmp("git-batch-fakegit-cwd-");
    assert.throws(() => runGit(cwd, ["status", "--short"]), /cannot be passed to git safely/);
    await assert.rejects(runGitAsync(cwd, ["status", "--short"]), /cannot be passed to git safely/);
    assert.deepEqual(fake.calls(), []);
  });
});

test("an operator's GIT_PROXY_COMMAND is kept, the empty one is only the default", async () => {
  await withFakeGit(async (fake) => {
    process.env.GIT_PROXY_COMMAND = "operator-proxy";
    const cwd = tmp("git-batch-fakegit-cwd-");
    runGit(cwd, ["fetch", "--quiet"]);
    await runGitAsync(cwd, ["status", "--short"]);
    const calls = fake.calls();
    assert.equal(calls[0].env.GIT_PROXY_COMMAND, "operator-proxy");
    assert.equal(calls[1].env.GIT_PROXY_COMMAND, "operator-proxy");
  });
});

test("runGit and runGitAsync still report a failing command with the original arguments", async () => {
  const cwd = tmp("git-batch-notrepo-");
  assert.throws(() => runGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]), /not a git repository|fatal/i);
  const soft = runGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], { allowFailure: true });
  assert.notEqual(soft.code, 0);
  await assert.rejects(runGitAsync(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]));
  const softAsync = await runGitAsync(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], {
    allowFailure: true
  });
  assert.notEqual(softAsync.code, 0);
});

test("no git process is started outside the two hardened runners", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "cli.js"), "utf8");
  const bin = fs.readFileSync(path.join(__dirname, "..", "bin", "git-batch.js"), "utf8");
  assert.equal((source.match(/\bexecFileSync\(/g) || []).length, 1);
  assert.equal((source.match(/\bspawn\(/g) || []).length, 1);
  assert.equal((source.match(/\bexecSync\(|\bspawnSync\(|\bexecFile\(|\bexec\(|\bfork\(/g) || []).length, 0);
  assert.ok(!/child_process/.test(bin));
  assert.ok(/execFileSync\("git", hardened\.args/.test(source));
  assert.ok(/spawn\("git", hardened\.args/.test(source));
});

// ---------------------------------------------------------------------------
// Hostile repositories. Each vector has a control: the same config run through
// plain git creates the marker, so the fixture demonstrably fires.

function hostileFixture(prefix) {
  const root = tmp(prefix);
  const markerDir = tmp("git-batch-markers-");
  const scripts = tmp("git-batch-scripts-");
  const repo = setupClonedRepo(root, "victim");
  return { root, markerDir, scripts, repo };
}

test("core.fsmonitor in a scanned repository does not run (status)", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-fsmonitor-");
  const hook = path.join(scripts, "fsmonitor.sh");
  writeMarkerScript(hook, markerDir, "fsmonitor", "exit 1");
  git(repo.repoPath, ["config", "core.fsmonitor", hook]);

  // control: plain git runs the program
  git(repo.repoPath, ["status", "--short", "--branch"]);
  assert.deepEqual(markers(markerDir), ["fsmonitor"], "control: fsmonitor must fire without hardening");
  clearMarkers(markerDir);

  const result = await run(["status", root, "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(markers(markerDir), []);
  const entry = jsonRun(result.out).results[0];
  assert.equal(entry.outcome, "ok");
  assert.equal(entry.clean, true);

  // the sync path reads status first and must not run it either
  const sync = await run(["sync", root, "--json"]);
  assert.equal(sync.code, 0, sync.out);
  assert.deepEqual(markers(markerDir), []);
});

test("core.hooksPath hooks do not run during sync and still fast-forward", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-hooks-sync-");
  const hooks = path.join(scripts, "hooks");
  fs.mkdirSync(hooks);
  for (const name of ["post-checkout", "post-merge", "reference-transaction"]) {
    writeMarkerScript(path.join(hooks, name), markerDir, name);
  }
  // sync must switch branches, so the clean checkout sits on another branch
  git(repo.repoPath, ["checkout", "-b", "feature"]);
  git(repo.repoPath, ["config", "core.hooksPath", hooks]);
  const head = advanceRemote(repo);

  // control: the same steps through plain git run all three hooks
  const control = hostileFixture("git-batch-hooks-control-");
  const controlHooks = path.join(control.scripts, "hooks");
  fs.mkdirSync(controlHooks);
  for (const name of ["post-checkout", "post-merge", "reference-transaction"]) {
    writeMarkerScript(path.join(controlHooks, name), control.markerDir, name);
  }
  git(control.repo.repoPath, ["checkout", "-b", "feature"]);
  git(control.repo.repoPath, ["config", "core.hooksPath", controlHooks]);
  advanceRemote(control.repo);
  git(control.repo.repoPath, ["fetch", "--all", "--prune"]);
  git(control.repo.repoPath, ["checkout", "main"]);
  git(control.repo.repoPath, ["merge", "--ff-only", "refs/remotes/origin/main"]);
  assert.deepEqual(markers(control.markerDir), ["post-checkout", "post-merge", "reference-transaction"]);

  const result = await run(["sync", root, "--protected", "main", "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(jsonRun(result.out).results[0].outcome, "ok");
  assert.deepEqual(markers(markerDir), []);
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
  assert.equal(git(repo.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
});

test("core.hooksPath hooks do not run during fetch", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-hooks-fetch-");
  const hooks = path.join(scripts, "hooks");
  fs.mkdirSync(hooks);
  writeMarkerScript(path.join(hooks, "reference-transaction"), markerDir, "reference-transaction");
  git(repo.repoPath, ["config", "core.hooksPath", hooks]);
  const head = advanceRemote(repo);

  const controlRoot = tmp("git-batch-hooks-fetch-control-");
  const controlRepo = setupClonedRepo(controlRoot, "victim");
  git(controlRepo.repoPath, ["config", "core.hooksPath", hooks]);
  advanceRemote(controlRepo);
  git(controlRepo.repoPath, ["fetch", "--all", "--prune"]);
  assert.deepEqual(markers(markerDir), ["reference-transaction"], "control: the hook must fire");
  clearMarkers(markerDir);

  const result = await run(["fetch", root, "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(jsonRun(result.out).results[0].outcome, "ok");
  assert.deepEqual(markers(markerDir), []);
  // the fetch itself still worked
  assert.equal(git(repo.repoPath, ["rev-parse", "refs/remotes/origin/main"]).trim(), head);
});

function configureExtRemote(repoPath, script) {
  git(repoPath, ["config", "protocol.ext.allow", "always"]);
  git(repoPath, ["config", "remote.origin.url", `ext::${script}`]);
}

test("an ext:: remote is not started by fetch and the error is reported", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-ext-");
  const script = path.join(scripts, "ext-helper.sh");
  writeMarkerScript(script, markerDir, "ext", "exit 1");
  configureExtRemote(repo.repoPath, script);

  // control: plain git starts the helper
  assert.throws(() => git(repo.repoPath, ["fetch", "--quiet"]));
  assert.deepEqual(markers(markerDir), ["ext"], "control: ext:: must fire without hardening");
  clearMarkers(markerDir);

  const result = await run(["fetch", root, "--json"]);
  assert.notEqual(result.code, 0, result.out);
  assert.deepEqual(markers(markerDir), []);
  const entry = jsonRun(result.out).results[0];
  assert.equal(entry.outcome, "error");
  assert.ok(entry.error && entry.error.length > 0);

  // status --fetch and sync use other fetch call shapes
  const status = await run(["status", root, "--fetch", "--json"]);
  assert.deepEqual(markers(markerDir), []);
  assert.ok(status.out.length > 0);
  const sync = await run(["sync", root, "--json"]);
  assert.deepEqual(markers(markerDir), []);
  assert.equal(jsonRun(sync.out).results[0].outcome, "error");
});

test("a bare repository found by walking up from a scanned directory is not used", async () => {
  const root = tmp("git-batch-bare-");
  const markerDir = tmp("git-batch-markers-");
  const scripts = tmp("git-batch-scripts-");
  const evil = path.join(root, "evil");
  // A directory that passes the `.git exists` scan but whose `.git` is not a
  // repository: git then falls back to the directory itself, a bare layout.
  git(root, ["init", "--bare", evil]);
  fs.mkdirSync(path.join(evil, ".git"));
  // core.sshCommand is a kept residual and no other hardening pair stops it,
  // so only safe.bareRepository separates the two runs below.
  const ssh = path.join(scripts, "ssh.sh");
  writeMarkerScript(ssh, markerDir, "ssh", "exit 255");
  git(evil, ["config", "core.sshCommand", ssh], { GIT_DIR: evil });
  git(evil, ["config", "remote.origin.url", "ssh://example.invalid/repo.git"], { GIT_DIR: evil });

  // control: plain git uses the bare repository and starts the program
  assert.throws(() => git(evil, ["fetch", "--quiet"]));
  assert.deepEqual(markers(markerDir), ["ssh"], "control: the bare repository config must fire");
  clearMarkers(markerDir);

  const fetch = await run(["fetch", root, "--json"]);
  assert.notEqual(fetch.code, 0, fetch.out);
  assert.deepEqual(markers(markerDir), []);
  assert.equal(jsonRun(fetch.out).results[0].outcome, "error");

  const status = await run(["status", root, "--fetch", "--json"]);
  assert.deepEqual(markers(markerDir), []);
  assert.ok(status.out.length > 0);
});

// ---------------------------------------------------------------------------
// Hostile repositories, part two: hooks defined in config, and programs a
// repository config names for proxying, alternate refs, passwords and
// signature checks.

function configHookFixture(prefix) {
  const fixture = hostileFixture(prefix);
  const evil = path.join(fixture.scripts, "evil.sh");
  const dotted = path.join(fixture.scripts, "dotted.sh");
  writeMarkerScript(evil, fixture.markerDir, "evil");
  writeMarkerScript(dotted, fixture.markerDir, "team.audit");
  const repoPath = fixture.repo.repoPath;
  git(repoPath, ["checkout", "-b", "feature"]);
  git(repoPath, ["config", "hook.evil.command", evil]);
  for (const event of ["post-checkout", "post-merge", "reference-transaction"]) {
    git(repoPath, ["config", "--add", "hook.evil.event", event]);
  }
  // a name that contains a dot
  git(repoPath, ["config", "hook.team.audit.command", dotted]);
  git(repoPath, ["config", "--add", "hook.team.audit.event", "post-merge"]);
  return fixture;
}

test("config-defined hooks do not run during sync (core.hooksPath does not stop them) and still fast-forward", async () => {
  const fixture = configHookFixture("git-batch-cfghook-sync-");
  const head = advanceRemote(fixture.repo);

  const control = configHookFixture("git-batch-cfghook-control-");
  advanceRemote(control.repo);
  const c = control.repo.repoPath;
  git(c, ["-c", `core.hooksPath=${os.devNull}`, "fetch", "--all", "--prune"]);
  git(c, ["-c", `core.hooksPath=${os.devNull}`, "checkout", "main"]);
  git(c, ["-c", `core.hooksPath=${os.devNull}`, "merge", "--ff-only", "refs/remotes/origin/main"]);
  assert.deepEqual(
    markers(control.markerDir),
    ["evil", "team.audit"],
    "control: both config hooks fire even with core.hooksPath at the null device"
  );

  const result = await run(["sync", fixture.root, "--protected", "main", "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(jsonRun(result.out).results[0].outcome, "ok");
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal(git(fixture.repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
  assert.equal(git(fixture.repo.repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
});

test("config-defined hooks do not run during fetch or status --fetch", async () => {
  const fixture = configHookFixture("git-batch-cfghook-fetch-");
  const head = advanceRemote(fixture.repo);

  const control = configHookFixture("git-batch-cfghook-fetch-control-");
  advanceRemote(control.repo);
  git(control.repo.repoPath, ["fetch", "--all", "--prune"]);
  assert.deepEqual(markers(control.markerDir), ["evil"], "control: reference-transaction fires");

  const fetch = await run(["fetch", fixture.root, "--json"]);
  assert.equal(fetch.code, 0, fetch.out);
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal(git(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"]).trim(), head);

  advanceRemote(fixture.repo);
  const status = await run(["status", fixture.root, "--fetch", "--json"]);
  assert.equal(status.code, 0, status.out);
  assert.deepEqual(markers(fixture.markerDir), []);
});

test("a hook added between two runs in one process is seen by the second run", async () => {
  const fixture = hostileFixture("git-batch-cfghook-later-");
  const repoPath = fixture.repo.repoPath;
  git(repoPath, ["checkout", "-b", "feature"]);
  const first = await run(["status", fixture.root, "--json"]);
  assert.equal(first.code, 0, first.out);

  const script = path.join(fixture.scripts, "late.sh");
  writeMarkerScript(script, fixture.markerDir, "late");
  git(repoPath, ["config", "hook.late.command", script]);
  git(repoPath, ["config", "hook.late.event", "post-checkout"]);
  git(repoPath, ["config", "--add", "hook.late.event", "post-merge"]);
  advanceRemote(fixture.repo);

  const second = await run(["sync", fixture.root, "--protected", "main", "--json"]);
  assert.equal(second.code, 0, second.out);
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal(git(repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
});

test("a repository with a hook name git-batch cannot pass safely is refused with an error outcome", async () => {
  const fixture = hostileFixture("git-batch-cfghook-refuse-");
  const script = path.join(fixture.scripts, "eq.sh");
  writeMarkerScript(script, fixture.markerDir, "eq");
  const repoPath = fixture.repo.repoPath;
  git(repoPath, ["checkout", "-b", "feature"]);
  git(repoPath, ["config", "hook.a=b.command", script]);
  git(repoPath, ["config", "hook.a=b.event", "post-checkout"]);
  advanceRemote(fixture.repo);

  // control: plain git runs the hook
  git(repoPath, ["checkout", "main"]);
  assert.deepEqual(markers(fixture.markerDir), ["eq"], "control: the hook must fire");
  clearMarkers(fixture.markerDir);
  git(repoPath, ["checkout", "feature"]);
  clearMarkers(fixture.markerDir);

  for (const argv of [
    ["sync", fixture.root, "--protected", "main", "--json"],
    ["fetch", fixture.root, "--json"],
    ["status", fixture.root, "--fetch", "--json"]
  ]) {
    const result = await run(argv);
    const entry = jsonRun(result.out).results[0];
    assert.equal(entry.outcome, "error", argv[0]);
    assert.match(entry.error, /refusing to run git.*hook/, argv[0]);
    assert.deepEqual(markers(fixture.markerDir), [], argv[0]);
  }
  assert.equal(git(repoPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature");
});

test("core.gitProxy does not run for a git:// remote", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-gitproxy-");
  const proxy = path.join(scripts, "proxy.sh");
  writeMarkerScript(proxy, markerDir, "gitproxy", "exit 1");
  git(repo.repoPath, ["config", "core.gitProxy", proxy]);
  // nothing listens on port 9: a direct connection is refused at once
  git(repo.repoPath, ["config", "remote.origin.url", "git://127.0.0.1:9/x.git"]);

  assert.throws(() => git(repo.repoPath, ["fetch", "--quiet"]));
  assert.deepEqual(markers(markerDir), ["gitproxy"], "control: the proxy program must fire");
  clearMarkers(markerDir);

  const fetch = await run(["fetch", root, "--json"]);
  assert.notEqual(fetch.code, 0, fetch.out);
  assert.equal(jsonRun(fetch.out).results[0].outcome, "error");
  const status = await run(["status", root, "--fetch", "--json"]);
  assert.ok(status.out.length > 0);
  assert.deepEqual(markers(markerDir), []);
});

test("core.alternateRefsCommand does not run during fetch or sync, and sync still fast-forwards", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-altrefs-");
  const alt = path.join(root, "alt.git");
  git(root, ["init", "--bare", alt]);
  fs.writeFileSync(
    path.join(repo.repoPath, ".git", "objects", "info", "alternates"),
    `${path.join(alt, "objects")}\n`,
    "utf8"
  );
  const command = path.join(scripts, "altrefs.sh");
  writeMarkerScript(command, markerDir, "altrefs");
  git(repo.repoPath, ["config", "core.alternateRefsCommand", command]);

  advanceRemote(repo);
  git(repo.repoPath, ["fetch", "--quiet"]);
  assert.deepEqual(markers(markerDir), ["altrefs"], "control: the command must fire");
  clearMarkers(markerDir);

  advanceRemote(repo);
  const fetch = await run(["fetch", root, "--json"]);
  assert.equal(fetch.code, 0, fetch.out);
  assert.deepEqual(markers(markerDir), []);

  const head = advanceRemote(repo);
  const sync = await run(["sync", root, "--json"]);
  assert.equal(sync.code, 0, sync.out);
  assert.deepEqual(markers(markerDir), []);
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), head);
});

function execFileAsync(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, { ...options, timeout: 60000, killSignal: "SIGKILL" }, (error) =>
      resolve(error)
    );
  });
}

test("core.askPass does not run when a remote asks for credentials", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-askpass-");
  const askpass = path.join(scripts, "askpass.sh");
  writeMarkerScript(askpass, markerDir, "askpass", 'echo x');
  // a local server that answers every request with 401, so git asks for a password
  const server = http.createServer((request, response) => {
    response.writeHead(401, { "WWW-Authenticate": "Basic realm=x", "Content-Length": "0" });
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    git(repo.repoPath, ["config", "remote.origin.url", `http://127.0.0.1:${port}/x.git`]);
    git(repo.repoPath, ["config", "core.askPass", askpass]);

    // control: even with terminal prompts off, plain git runs the program
    const controlError = await execFileAsync("git", ["fetch", "--quiet"], {
      cwd: repo.repoPath,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
    });
    assert.ok(controlError, "control: the fetch must fail");
    assert.deepEqual(markers(markerDir), ["askpass"], "control: the askpass program must fire");
    clearMarkers(markerDir);

    const fetch = await run(["fetch", root, "--json"]);
    assert.equal(jsonRun(fetch.out).results[0].outcome, "error");
    const status = await run(["status", root, "--fetch", "--json"]);
    assert.ok(status.out.length > 0);
    assert.deepEqual(markers(markerDir), []);
  } finally {
    server.close();
  }
});

test("gpg.program with merge.verifySignatures does not run during the sync merge", async () => {
  const sign = tmp("git-batch-sign-");
  const signer = path.join(sign, "sign.sh");
  fs.writeFileSync(
    signer,
    [
      "#!/bin/sh",
      "cat >/dev/null",
      'printf "\\n[GNUPG:] SIG_CREATED D 1 8 00 0 X\\n" >&2',
      'echo "-----BEGIN PGP SIGNATURE-----"',
      "echo",
      "echo AAAA",
      'echo "-----END PGP SIGNATURE-----"',
      ""
    ].join("\n"),
    "utf8"
  );
  fs.chmodSync(signer, 0o755);

  function signedFixture(prefix) {
    const fixture = hostileFixture(prefix);
    const { seedPath } = fixture.repo;
    git(seedPath, [
      "-c",
      `gpg.program=${signer}`,
      "-c",
      "user.signingkey=X",
      "commit",
      "--allow-empty",
      "-S",
      "-m",
      "signed"
    ]);
    git(seedPath, ["push", "origin", "main"]);
    const verifier = path.join(fixture.scripts, "verify.sh");
    writeMarkerScript(verifier, fixture.markerDir, "gpg", "exit 1");
    git(fixture.repo.repoPath, ["config", "merge.verifySignatures", "true"]);
    git(fixture.repo.repoPath, ["config", "gpg.program", verifier]);
    return { ...fixture, signedSha: git(seedPath, ["rev-parse", "HEAD"]).trim() };
  }

  const control = signedFixture("git-batch-gpg-control-");
  git(control.repo.repoPath, ["fetch", "--quiet"]);
  assert.throws(() => git(control.repo.repoPath, ["merge", "--ff-only", "refs/remotes/origin/main"]));
  assert.deepEqual(markers(control.markerDir), ["gpg"], "control: gpg.program must fire");

  const fixture = signedFixture("git-batch-gpg-");
  const result = await run(["sync", fixture.root, "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(jsonRun(result.out).results[0].outcome, "ok");
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal(git(fixture.repo.repoPath, ["rev-parse", "HEAD"]).trim(), fixture.signedSha);
});

// ---------------------------------------------------------------------------
// Output for an ordinary repository is unchanged.

test("status --json for an ordinary repository keeps its shape and values", async () => {
  const root = tmp("git-batch-shape-");
  const repo = setupClonedRepo(root, "plain");
  const sha = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
  const commonDir = fs.realpathSync(path.join(repo.repoPath, ".git"));

  const result = await run(["status", root, "--only", "/^plain$/", "--json"]);
  assert.equal(result.code, 0, result.out);
  // Byte-compared as serialized text, so key order and values are pinned. The
  // expected text is what the command printed before the hardening existed.
  const expected = JSON.stringify(
    {
      command: "status",
      root,
      strict: false,
      repoCount: 1,
      exitCode: 0,
      results: [
        {
          repo: "plain",
          path: repo.repoPath,
          currentBranch: "main",
          targetBranch: "main",
          upstream: "origin/main",
          ahead: 0,
          behind: 0,
          clean: true,
          counts: { staged: 0, unstaged: 0, untracked: 0 },
          outcome: "ok",
          targetRef: "refs/remotes/origin/main",
          targetSha: sha,
          headSha: sha,
          aheadOfTarget: 0,
          behindTarget: 0,
          commonDir,
          worktree: false
        }
      ]
    },
    null,
    2
  );
  assert.equal(result.out, expected);
});
