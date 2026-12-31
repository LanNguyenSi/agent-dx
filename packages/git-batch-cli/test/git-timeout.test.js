const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
// `test`, `afterEach` and `vi` are provided as Vitest globals (see vitest.config.mjs).

// The hanging-remote cases wait for a time limit of one second, several times.
vi.setConfig({ testTimeout: 40000 });

const {
  GIT_MAX_BUFFER,
  gitLimits,
  main,
  parseArgs,
  runGit,
  runGitAsync
} = require("../src/cli");

const CLI = path.join(__dirname, "..", "bin", "git-batch.js");

// Plain git for fixtures: never through the hardening.
function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
    killSignal: "SIGKILL"
  });
}

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(predicate, limitMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < limitMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await sleep(25);
  }
  return null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function setupClonedRepo(root, repoName) {
  const originPath = path.join(root, `${repoName}-origin.git`);
  const seedPath = path.join(root, `${repoName}-seed`);
  // only <root>/ws is scanned: seeds and origins stay outside it
  fs.mkdirSync(path.join(root, "ws"), { recursive: true });
  const repoPath = path.join(root, "ws", repoName);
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

function scan(root) {
  return path.join(root, "ws");
}

function advanceRemote(repo) {
  fs.writeFileSync(path.join(repo.seedPath, "next.txt"), `next ${Math.random()}\n`, "utf8");
  git(repo.seedPath, ["add", "next.txt"]);
  git(repo.seedPath, ["commit", "-m", "advance"]);
  git(repo.seedPath, ["push", "origin", "main"]);
  return git(repo.seedPath, ["rev-parse", "HEAD"]).trim();
}

// Things a case started that must not outlive it.
// pidFiles: files a stand-in program writes its pid to. They are registered
// when the fixture is made, so a case that fails before it reads the pid still
// has its stand-in killed.
// groups: the process group of every stand-in, taken while it runs. A fetch
// that a case leaves behind lives in a group of its own with its stand-in, so
// the whole group is killed, not only the pid the stand-in wrote.
const cleanup = { pids: [], pidFiles: [], groups: new Set(), servers: [], sockets: [] };

// The process group of a live pid, or null. Never the group of this process:
// a kill of that would end the test run itself.
function groupOf(pid) {
  try {
    const own = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });
    const text = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
    const group = /^\s*(\d+)\s*$/.test(text) ? Number(text) : null;
    return group && group !== Number(own) ? group : null;
  } catch (error) {
    return null;
  }
}

function trackStandIn(pid) {
  cleanup.pids.push(pid);
  const group = groupOf(pid);
  if (group) {
    cleanup.groups.add(group);
  }
}

afterEach(async () => {
  for (const pidFile of cleanup.pidFiles.splice(0)) {
    const pid = readPid(pidFile);
    if (pid) {
      trackStandIn(pid);
    }
  }
  for (const group of cleanup.groups) {
    try {
      process.kill(-group, "SIGKILL");
    } catch (error) {
      // already gone
    }
  }
  cleanup.groups.clear();
  for (const pid of cleanup.pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      // already gone
    }
  }
  for (const socket of cleanup.sockets.splice(0)) {
    socket.destroy();
  }
  for (const server of cleanup.servers.splice(0)) {
    await new Promise((resolve) => server.close(resolve));
  }
});

// A server that accepts a connection and never writes. resume() reads and
// drops what git sends, so that the close of the connection is observed.
async function startSilentServer() {
  const state = { open: 0, accepted: 0 };
  const server = net.createServer((socket) => {
    state.open += 1;
    state.accepted += 1;
    cleanup.sockets.push(socket);
    socket.resume();
    socket.on("error", () => {});
    socket.on("close", () => {
      state.open -= 1;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.servers.push(server);
  state.port = server.address().port;
  return state;
}

// Fixture (a): the remote is a git:// server that never answers.
function hangViaSilentServer(repo, server) {
  git(repo.repoPath, ["remote", "set-url", "origin", `git://127.0.0.1:${server.port}/x.git`]);
  return { pidFile: null, server };
}

// Fixture (b): the remote is local, and its upload-pack is a program that
// writes its pid and becomes a long sleep. Killing only git leaves it behind.
function hangViaUploadPack(root, repo) {
  const pidFile = path.join(root, `${path.basename(repo.repoPath)}.pid`);
  const script = path.join(root, `${path.basename(repo.repoPath)}-uploadpack.sh`);
  fs.writeFileSync(script, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, "utf8");
  fs.chmodSync(script, 0o755);
  git(repo.repoPath, ["config", "remote.origin.uploadpack", script]);
  cleanup.pidFiles.push(pidFile);
  return { pidFile, server: null };
}

// Like hangViaUploadPack, but the stand-in leaves a holder in a group of its
// own that keeps git's output pipes open. A kill of the fetch's group cannot
// reach the holder, so the fetch's child does not close until the holder is
// ended: a window of any length, not a race against the close event.
function hangWithPipeHolder(root, repo) {
  const name = path.basename(repo.repoPath);
  const pidFile = path.join(root, `${name}.pid`);
  const holderPidFile = path.join(root, `${name}-holder.pid`);
  const holderScript = path.join(root, `${name}-holder.js`);
  const script = path.join(root, `${name}-uploadpack.sh`);
  fs.writeFileSync(
    holderScript,
    [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'const holder = spawn("sleep", ["60"], { detached: true, stdio: "inherit" });',
      `fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid));`,
      "setInterval(() => {}, 1000);",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(script, `#!/bin/sh\nexec "${process.execPath}" "${holderScript}"\n`, "utf8");
  fs.chmodSync(script, 0o755);
  git(repo.repoPath, ["config", "remote.origin.uploadpack", script]);
  cleanup.pidFiles.push(pidFile, holderPidFile);
  return { pidFile, holderPidFile };
}

function readPid(pidFile) {
  try {
    const text = fs.readFileSync(pidFile, "utf8").trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch (error) {
    return null;
  }
}

async function waitForPid(pidFile) {
  const pid = await until(() => readPid(pidFile));
  assert.ok(pid > 0, "the stand-in program did not start");
  trackStandIn(pid);
  return pid;
}

async function inProcess(argv, extraIo = {}) {
  const lines = [];
  const code = await main(argv, {
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    ...extraIo
  });
  return { code, out: lines.join("\n") };
}

const FIXTURES = ["silent server (git://)", "upload-pack program"];

// A workspace with one repository whose remote hangs (a-hang) and an ordinary
// one (b-ok) whose remote has moved on.
async function hangingWorkspace(kind) {
  const root = tmp("git-batch-timeout-");
  const hang = setupClonedRepo(root, "a-hang");
  const ok = setupClonedRepo(root, "b-ok");
  const newSha = advanceRemote(ok);
  const stand =
    kind === FIXTURES[0] ? hangViaSilentServer(hang, await startSilentServer()) : hangViaUploadPack(root, hang);
  return { root, hang, ok, newSha, stand };
}

async function expectNothingLeft(stand) {
  if (stand.pidFile) {
    const pid = readPid(stand.pidFile);
    assert.ok(pid > 0, "the stand-in program must have started");
    const gone = await until(() => !alive(pid));
    assert.ok(gone, `the stand-in program ${pid} must be gone`);
  } else {
    assert.ok(stand.server.accepted > 0, "git must have connected");
    const closed = await until(() => stand.server.open === 0);
    assert.ok(closed, "the connection to the silent server must be closed");
  }
}

const NOT_FINISHED = /a-hang: git fetch did not finish within 1 s and was stopped/;

for (const kind of FIXTURES) {
  test(`sync stops a fetch that never answers (${kind}) and syncs the other repository`, async () => {
    const ws = await hangingWorkspace(kind);
    const result = await inProcess(["sync", scan(ws.root), "--git-timeout", "1", "--json"]);
    const parsed = JSON.parse(result.out);
    assert.equal(result.code, 1);
    const [hang, ok] = parsed.results;
    assert.equal(hang.repo, "a-hang");
    assert.equal(hang.outcome, "error");
    assert.equal(hang.reason, "timeout");
    assert.match(hang.error, NOT_FINISHED);
    assert.equal(ok.repo, "b-ok");
    assert.equal(ok.outcome, "ok");
    assert.equal(git(ws.ok.repoPath, ["rev-parse", "HEAD"]).trim(), ws.newSha);
    await expectNothingLeft(ws.stand);
  });

  test(`fetch stops a fetch that never answers (${kind}) and fetches the other repository`, async () => {
    const ws = await hangingWorkspace(kind);
    const result = await inProcess(["fetch", scan(ws.root), "--git-timeout", "1", "--json"]);
    const parsed = JSON.parse(result.out);
    assert.equal(result.code, 1);
    const [hang, ok] = parsed.results;
    assert.equal(hang.outcome, "error");
    assert.equal(hang.reason, "timeout");
    assert.match(hang.error, NOT_FINISHED);
    assert.equal(ok.outcome, "ok");
    assert.equal(git(ws.ok.repoPath, ["rev-parse", "refs/remotes/origin/main"]).trim(), ws.newSha);
    await expectNothingLeft(ws.stand);
  });

  test(`status --fetch reports a fetch that never answers (${kind}) as fetch_failed with reason timeout`, async () => {
    const ws = await hangingWorkspace(kind);
    const result = await inProcess(["status", scan(ws.root), "--fetch", "--git-timeout", "1", "--json"]);
    const parsed = JSON.parse(result.out);
    // fetch_failed does not change the exit code
    assert.equal(result.code, 0);
    const [hang, ok] = parsed.results;
    assert.equal(hang.repo, "a-hang");
    assert.equal(hang.outcome, "fetch_failed");
    assert.equal(hang.reason, "timeout");
    assert.equal(ok.outcome, "ok");
    assert.equal(ok.reason, undefined);
    assert.equal(ok.targetSha, ws.newSha);
    await expectNothingLeft(ws.stand);
  });
}

test("status --fetch text row names the reason of a stopped fetch", async () => {
  const ws = await hangingWorkspace(FIXTURES[1]);
  const result = await inProcess(["status", scan(ws.root), "--fetch", "--git-timeout", "1", "--only", "a-hang"]);
  assert.match(result.out, /^a-hang: .* outcome=fetch_failed reason=timeout /);
});

test("a fetch that fails without a time limit is an ordinary fetch_failed with no reason", async () => {
  const root = tmp("git-batch-timeout-plain-");
  const repo = setupClonedRepo(root, "broken");
  git(repo.repoPath, ["remote", "set-url", "origin", path.join(root, "does-not-exist.git")]);
  const status = await inProcess(["status", scan(root), "--fetch", "--json"]);
  const entry = JSON.parse(status.out).results[0];
  assert.equal(entry.outcome, "fetch_failed");
  assert.equal("reason" in entry, false);
  const fetched = await inProcess(["fetch", scan(root), "--json"]);
  const failed = JSON.parse(fetched.out).results[0];
  assert.equal(failed.outcome, "error");
  assert.equal("reason" in failed, false);
});

// A script the stand-in upload-pack runs: the first call serves the fetch
// like git does, every later call writes its pid and hangs.
function hangFromSecondCall(root, repo) {
  const name = path.basename(repo.repoPath);
  const pidFile = path.join(root, `${name}.pid`);
  const countFile = path.join(root, `${name}.count`);
  const script = path.join(root, `${name}-uploadpack.sh`);
  fs.writeFileSync(
    script,
    `#!/bin/sh\nif [ ! -e "${countFile}" ]; then : > "${countFile}"; exec git upload-pack "$@"; fi\necho $$ > "${pidFile}"\nexec sleep 300\n`,
    "utf8"
  );
  fs.chmodSync(script, 0o755);
  git(repo.repoPath, ["config", "remote.origin.uploadpack", script]);
  cleanup.pidFiles.push(pidFile);
  return { pidFile, server: null };
}

test("status --fetch stops the second fetch (a branch that tracks another remote)", async () => {
  const root = tmp("git-batch-timeout-second-");
  const repo = setupClonedRepo(root, "fork-tracker");
  const forkPath = path.join(root, "fork.git");
  git(root, ["clone", "--bare", repo.originPath, forkPath]);
  git(repo.repoPath, ["remote", "add", "fork", forkPath]);
  git(repo.repoPath, ["fetch", "-q", "fork"]);
  git(repo.repoPath, ["config", "branch.main.remote", "fork"]);
  git(repo.repoPath, ["config", "branch.main.merge", "refs/heads/main"]);
  // the plain fetch goes to the fork; only `fetch origin` reaches the program
  const stand = hangViaUploadPack(root, repo);
  const result = await inProcess(["status", scan(root), "--fetch", "--git-timeout", "1", "--json"]);
  const entry = JSON.parse(result.out).results[0];
  assert.equal(entry.outcome, "fetch_failed");
  assert.equal(entry.reason, "timeout");
  await expectNothingLeft(stand);
});

test("status --fetch stops the targeted fetch (origin's refspec does not map the target)", async () => {
  const root = tmp("git-batch-timeout-third-");
  const repo = setupClonedRepo(root, "narrow");
  git(repo.seedPath, ["push", "-q", "origin", "main:other"]);
  git(repo.repoPath, ["config", "--unset-all", "remote.origin.fetch"]);
  git(repo.repoPath, ["config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"]);
  // the plain fetch is served; the explicit fetch of the target hangs
  const stand = hangFromSecondCall(root, repo);
  const result = await inProcess(["status", scan(root), "--fetch", "--git-timeout", "1", "--json"]);
  const entry = JSON.parse(result.out).results[0];
  assert.equal(entry.outcome, "fetch_failed");
  assert.equal(entry.reason, "timeout");
  await expectNothingLeft(stand);
});

test("sync stops the targeted fetch of a repository whose refspec does not map the target", async () => {
  const root = tmp("git-batch-timeout-targeted-");
  const repo = setupClonedRepo(root, "narrow");
  git(repo.seedPath, ["push", "-q", "origin", "main:other"]);
  git(repo.repoPath, ["config", "--unset-all", "remote.origin.fetch"]);
  git(repo.repoPath, ["config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"]);
  const stand = hangFromSecondCall(root, repo);
  const result = await inProcess(["sync", scan(root), "--git-timeout", "1", "--json"]);
  const entry = JSON.parse(result.out).results[0];
  assert.equal(result.code, 1);
  assert.equal(entry.outcome, "error");
  assert.equal(entry.reason, "timeout");
  assert.match(entry.error, /narrow: git fetch did not finish within 1 s and was stopped/);
  // the error row keeps what the fetch phase collected: the plain fetch that
  // completed is an action, the targeted fetch that was stopped is not, and
  // the fields read before it are there
  assert.deepEqual(entry.actions, [{ command: "git fetch --all --prune", dryRun: false }]);
  assert.equal(entry.currentBranch, "main");
  assert.equal(entry.targetBranch, "main");
  assert.equal(entry.clean, true);
  assert.deepEqual(entry.counts, { staged: 0, unstaged: 0, untracked: 0 });
  await expectNothingLeft(stand);
});

test("a program that left the process group and keeps git's pipes open does not keep git-batch running", async () => {
  const root = tmp("git-batch-timeout-escaped-");
  const repo = setupClonedRepo(root, "escape");
  const pidFile = path.join(root, "escape.pid");
  const escapedFile = path.join(root, "escaped.pid");
  cleanup.pidFiles.push(pidFile, escapedFile);
  const script = path.join(root, "escape-uploadpack.js");
  fs.writeFileSync(
    script,
    [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      // its own session, stderr (git's pipe) inherited
      'const escaped = spawn("sleep", ["300"], { detached: true, stdio: ["ignore", "ignore", "inherit"] });',
      `fs.writeFileSync(${JSON.stringify(escapedFile)}, String(escaped.pid));`,
      "escaped.unref();",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
      ""
    ].join("\n"),
    "utf8"
  );
  git(repo.repoPath, ["config", "remote.origin.uploadpack", `"${process.execPath}" "${script}"`]);
  const { done } = runChild([CLI, "fetch", scan(root), "--git-timeout", "1", "--json"]);
  const result = await done;
  const escapedPid = await waitForPid(escapedFile);
  assert.equal(result.signal, null, "git-batch must end on its own");
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.out).results[0].reason, "timeout");
  assert.ok(alive(escapedPid), "the program outside the group is not git-batch's to kill");
});

test("library callers without a gitTimeout get the default limit", async () => {
  const ws = setupNeedsCheckout("git-batch-timeout-library-");
  const { runFetch } = require("../src/cli");
  const calls = [];
  await runFetch([{ name: "work", path: ws.repo.repoPath }], { gitRunner: spyRunner(calls) });
  assert.deepEqual(calls.map((call) => call.extra.timeoutMs), [120000]);
});

test("runGitAsync: a stopped call rejects, or with allowFailure reports timedOut", async () => {
  const root = tmp("git-batch-timeout-runner-");
  const repo = setupClonedRepo(root, "hang");
  const stand = hangViaUploadPack(root, repo);
  await assert.rejects(
    runGitAsync(repo.repoPath, ["fetch", "--quiet"], { timeoutMs: 700 }),
    (error) => error.reason === "timeout" && /hang: git fetch did not finish within 0.7 s/.test(error.message)
  );
  await expectNothingLeft(stand);
  fs.unlinkSync(stand.pidFile);
  const result = await runGitAsync(repo.repoPath, ["fetch", "--quiet"], {
    allowFailure: true,
    timeoutMs: 700
  });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.code, 0);
  await expectNothingLeft(stand);
});

test("control: killing only git leaves the upload-pack program running", async () => {
  const root = tmp("git-batch-timeout-control-");
  const repo = setupClonedRepo(root, "hang");
  const stand = hangViaUploadPack(root, repo);
  const child = spawn("git", ["fetch", "--quiet"], { cwd: repo.repoPath, stdio: "ignore" });
  const closed = new Promise((resolve) => child.on("close", resolve));
  const pid = await waitForPid(stand.pidFile);
  child.kill("SIGKILL");
  await closed;
  await sleep(300);
  assert.equal(alive(pid), true, "the stand-in program outlives its parent git");
});

// ---------------------------------------------------------------------------
// --git-timeout

test("parseArgs --git-timeout: default, off, values, forms", () => {
  assert.equal(parseArgs(["sync", "/tmp/ws"]).gitTimeout, 120);
  assert.equal(parseArgs(["sync", "/tmp/ws", "--git-timeout", "0"]).gitTimeout, 0);
  assert.equal(parseArgs(["sync", "/tmp/ws", "--git-timeout", "5"]).gitTimeout, 5);
  assert.equal(parseArgs(["sync", "/tmp/ws", "--git-timeout=5"]).gitTimeout, 5);
  assert.equal(parseArgs(["sync", "/tmp/ws", "--git-timeout=2147483"]).gitTimeout, 2147483);
  // every command accepts it
  assert.equal(parseArgs(["list", "/tmp/ws", "--git-timeout=9"]).gitTimeout, 9);
});

test("parseArgs --git-timeout refuses a bare flag and every value that is not whole seconds in range", () => {
  assert.throws(() => parseArgs(["sync", "/tmp/ws", "--git-timeout"]), /Missing value for --git-timeout/);
  assert.throws(() => parseArgs(["sync", "/tmp/ws", "--git-timeout", ""]), /Missing value for --git-timeout/);
  for (const bad of ["-1", "abc", "1.5", "", "2147484", "99999999999999999999", "1e3", "0x10"]) {
    assert.throws(
      () => parseArgs(["sync", "/tmp/ws", `--git-timeout=${bad}`]),
      new RegExp(`Invalid value for --git-timeout: ${bad.replace(/[.+*?^${}()|[\]\\]/g, "\\$&")}$`),
      bad
    );
  }
  assert.throws(
    () => parseArgs(["sync", "/tmp/ws", "--git-timeout", "-1"]),
    /Invalid value for --git-timeout: -1/
  );
});

// Records the third argument of every runner call and runs the real runner.
function spyRunner(calls) {
  return async (repoPath, args, extra) => {
    calls.push({ sub: args[0], extra });
    return runGitAsync(repoPath, args, extra);
  };
}

// A repository that is on another branch and behind: sync fetches, checks out
// and merges.
function setupNeedsCheckout(prefix) {
  const root = tmp(prefix);
  const repo = setupClonedRepo(root, "work");
  git(repo.repoPath, ["checkout", "-q", "-b", "feature"]);
  const newSha = advanceRemote(repo);
  return { root: scan(root), repo, newSha };
}

test("the time limit reaches the fetch calls of sync and fetch, and only them", async () => {
  for (const [argv, expected] of [
    [[], 120000],
    [["--git-timeout", "5"], 5000],
    [["--git-timeout=7"], 7000],
    [["--git-timeout", "0"], 0]
  ]) {
    const ws = setupNeedsCheckout("git-batch-timeout-reach-");
    const calls = [];
    const result = await inProcess(["sync", ws.root, "--json", ...argv], { gitRunner: spyRunner(calls) });
    assert.equal(result.code, 0, result.out);
    assert.equal(git(ws.repo.repoPath, ["rev-parse", "HEAD"]).trim(), ws.newSha);
    const subs = calls.map((call) => call.sub);
    assert.deepEqual(subs, ["fetch", "checkout", "merge"]);
    assert.equal(calls[0].extra.timeoutMs, expected, argv.join(" "));
    for (const call of calls.slice(1)) {
      assert.equal("timeoutMs" in call.extra, false, `${call.sub} is never limited`);
    }

    const fetchCalls = [];
    await inProcess(["fetch", ws.root, "--json", ...argv], { gitRunner: spyRunner(fetchCalls) });
    assert.deepEqual(
      fetchCalls.map((call) => [call.sub, call.extra.timeoutMs]),
      [["fetch", expected]]
    );
  }
});

test("the time limit reaches the fetch of status --fetch", async () => {
  const ws = setupNeedsCheckout("git-batch-timeout-status-reach-");
  for (const [argv, expected] of [
    [[], 120],
    [["--git-timeout", "9"], 9],
    [["--git-timeout", "0"], 0]
  ]) {
    const seen = [];
    await inProcess(["status", ws.root, "--fetch", "--json", ...argv], {
      fetchRepo: async (repoPath, options) => {
        seen.push(options.gitTimeout);
        return true;
      }
    });
    assert.deepEqual(seen, [expected], argv.join(" "));
  }
});

test("with --git-timeout 0 no timer runs: an ordinary fetch finishes in sync, fetch and status", async () => {
  const ws = setupNeedsCheckout("git-batch-timeout-off-");
  const status = await inProcess(["status", ws.root, "--fetch", "--git-timeout", "0", "--json"]);
  assert.equal(JSON.parse(status.out).results[0].outcome, "ok");
  const fetched = await inProcess(["fetch", ws.root, "--git-timeout", "0", "--json"]);
  assert.equal(JSON.parse(fetched.out).results[0].outcome, "ok");
  const synced = await inProcess(["sync", ws.root, "--git-timeout", "0", "--json"]);
  assert.equal(JSON.parse(synced.out).results[0].outcome, "ok");
  assert.equal(git(ws.repo.repoPath, ["rev-parse", "HEAD"]).trim(), ws.newSha);
});

test("the largest accepted limit is armed without an overflow warning", async () => {
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning.name);
  process.on("warning", onWarning);
  try {
    const ws = setupNeedsCheckout("git-batch-timeout-max-");
    const result = await inProcess(["fetch", ws.root, "--git-timeout", "2147483", "--json"]);
    assert.equal(JSON.parse(result.out).results[0].outcome, "ok");
    await sleep(50);
  } finally {
    process.off("warning", onWarning);
  }
  assert.deepEqual(warnings.filter((name) => name === "TimeoutOverflowWarning"), []);
});

// ---------------------------------------------------------------------------
// Interrupts and process lifetime

test("signal handlers exist only while a limited fetch is live", async () => {
  const before = ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => process.listenerCount(name));
  const ws = setupNeedsCheckout("git-batch-timeout-listeners-");
  let during = null;
  await inProcess(["fetch", ws.root, "--json"], {
    gitRunner: async (repoPath, args, extra) => {
      const pending = runGitAsync(repoPath, args, extra);
      during = ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => process.listenerCount(name));
      return pending;
    }
  });
  const after = ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => process.listenerCount(name));
  assert.deepEqual(during, before.map((count) => count + 1));
  assert.deepEqual(after, before);
});

function runChild(args, { env = {} } = {}) {
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk) => {
    err += chunk;
  });
  const done = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal, out, err }));
  });
  // hang guard: the whole group goes when a case runs away
  const guard = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      // gone
    }
  }, 30000);
  done.then(() => clearTimeout(guard));
  return { child, done };
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`${signal} to git-batch stops the fetch in progress with everything it started and ends by that signal`, async () => {
    const root = tmp("git-batch-timeout-signal-");
    const hang = setupClonedRepo(root, "a-hang");
    const stand = hangViaUploadPack(root, hang);
    const { child, done } = runChild([CLI, "fetch", scan(root), "--only", "a-hang"]);
    const pid = await waitForPid(stand.pidFile);
    // to git-batch itself, not to its group: what a terminal's Ctrl-C no
    // longer does for a git in a group of its own
    child.kill(signal);
    const result = await done;
    // a signal death, not an ordinary exit with 128 + n: a parent shell sees
    // the signal and its loop stops
    assert.equal(result.signal, signal, `code ${result.code}`);
    assert.equal(result.code, null);
    const gone = await until(() => !alive(pid));
    assert.ok(gone, "the stand-in program must be gone");
  });

  test(`${signal} reaches an embedding caller's own listener once and does not end the process`, async () => {
    const names = ["SIGINT", "SIGTERM", "SIGHUP"];
    const before = names.map((name) => process.listenerCount(name));
    const root = tmp("git-batch-timeout-embedded-");
    const hang = setupClonedRepo(root, "a-hang");
    const stand = hangViaUploadPack(root, hang);
    let delivered = 0;
    const callerListener = () => {
      delivered += 1;
    };
    // installed before the fetch starts: a real signal never reaches this
    // process without a listener
    process.on(signal, callerListener);
    let during = null;
    let after = null;
    try {
      await inProcess(["fetch", scan(root), "--only", "a-hang", "--json"], {
        gitRunner: async (repoPath, args, extra) => {
          const pending = runGitAsync(repoPath, args, extra);
          during = process.listenerCount(signal);
          const pid = await waitForPid(stand.pidFile);
          process.kill(process.pid, signal);
          const outcome = await pending.catch((error) => error);
          assert.ok(await until(() => !alive(pid)), "the stand-in program must be gone");
          after = names.map((name) => process.listenerCount(name));
          return outcome;
        }
      });
      // the signal is delivered asynchronously: give a wrong re-raise time to
      // show, then count the caller's deliveries
      await sleep(200);
    } finally {
      process.off(signal, callerListener);
    }
    assert.equal(delivered, 1);
    assert.equal(during, before[names.indexOf(signal)] + 2, "caller's listener and git-batch's own");
    // git-batch's handlers are gone, the caller's one is the only one left
    assert.deepEqual(
      after,
      before.map((count, index) => (names[index] === signal ? count + 1 : count))
    );
    assert.deepEqual(names.map((name) => process.listenerCount(name)), before);
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`${signal}: a limited fetch started before the stopped groups have closed is guarded again`, async () => {
    const names = ["SIGINT", "SIGTERM", "SIGHUP"];
    const before = names.map((name) => process.listenerCount(name));
    const base = before[names.indexOf(signal)];
    const root = tmp("git-batch-timeout-window-");
    const first = setupClonedRepo(root, "a-first");
    const second = setupClonedRepo(root, "b-second");
    const firstStand = hangWithPipeHolder(root, first);
    const secondStand = hangViaUploadPack(root, second);
    let delivered = 0;
    let secondPending = null;
    let countAtStart = null;
    // Window guarantee: the first stand-in leaves a holder in a group of its
    // own that keeps git's pipes open, so the first child's close event does
    // not arrive while the test runs; the flag turns true only when the first
    // fetch settles, and the test asserts it is still false at every step.
    let firstSettled = false;
    let firstSettledAtStart = null;
    // negative pids that process.kill was asked to signal, in order
    const groupKills = [];
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, sig) => {
      if (typeof pid === "number" && pid < 0) {
        groupKills.push(pid);
      }
      return realKill(pid, sig);
    });
    const callerListener = () => {
      delivered += 1;
      if (delivered > 1) {
        return;
      }
      // A microtask runs after every listener of this delivery (git-batch's
      // handler has killed the first group by then) and before any I/O, so
      // the first child's close event cannot have arrived: the first group
      // is still in the live set when the second fetch starts.
      queueMicrotask(() => {
        firstSettledAtStart = firstSettled;
        secondPending = runGitAsync(second.repoPath, ["fetch", "--quiet"], { timeoutMs: 60000 });
        secondPending.catch(() => {});
        countAtStart = process.listenerCount(signal);
      });
    };
    // installed before the fetch starts: a real signal never reaches this
    // process without a listener
    process.on(signal, callerListener);
    let secondDelivered = null;
    try {
      const firstPending = runGitAsync(first.repoPath, ["fetch", "--quiet"], { timeoutMs: 60000 });
      firstPending.catch(() => {}).finally(() => {
        firstSettled = true;
      });
      const firstPid = await waitForPid(firstStand.pidFile);
      // The holder must exist before the signal: without it the first
      // child's pipes close at once and the window this test needs is gone.
      await waitForPid(firstStand.holderPidFile);
      process.kill(process.pid, signal);
      assert.ok(await until(() => delivered === 1), "the first signal reaches the caller");
      assert.ok(secondPending, "the second fetch started in the window");
      assert.equal(firstSettledAtStart, false, "the first child had not closed when the second fetch started");
      const firstKills = groupKills.splice(0);
      assert.equal(firstKills.length, 1, "the first delivery stops the one live group");
      // caller's listener and git-batch's own, installed again at once
      assert.equal(countAtStart, base + 2);
      assert.ok(await until(() => !alive(firstPid)), "the first stand-in program must be gone");
      assert.equal(firstSettled, false, "the first child had still not closed before the second signal");
      const secondPid = await waitForPid(secondStand.pidFile);
      process.kill(process.pid, signal);
      assert.ok(await until(() => !alive(secondPid)), "the second stand-in program must be gone");
      // the second delivery stops the second fetch's group only, not the
      // group the first delivery already stopped
      assert.equal(groupKills.length, 1, `second delivery targeted ${JSON.stringify(groupKills)}`);
      assert.ok(!firstKills.includes(groupKills[0]), "the stopped first group is not killed again");
      await secondPending.catch(() => {});
      await sleep(200);
      secondDelivered = delivered;
    } finally {
      killSpy.mockRestore();
      process.off(signal, callerListener);
      // After a failed step the second fetch may be live with a stand-in that
      // has not written its pid yet. Wait for it, so that the cleanup after
      // the case finds the pid and kills the whole group.
      if (secondPending) {
        await until(() => readPid(secondStand.pidFile), 5000);
      }
      const holderPid = readPid(firstStand.holderPidFile);
      if (holderPid) {
        try {
          process.kill(holderPid, "SIGKILL");
        } catch (error) {
          // gone
        }
      }
    }
    assert.equal(secondDelivered, 2);
    assert.deepEqual(names.map((name) => process.listenerCount(name)), before);
  });
}

test("a run without a time limit keeps git in the group of git-batch", async () => {
  const root = tmp("git-batch-timeout-nogroup-");
  const hang = setupClonedRepo(root, "a-hang");
  const stand = hangViaUploadPack(root, hang);
  const { child, done } = runChild([CLI, "fetch", scan(root), "--only", "a-hang", "--git-timeout", "0"]);
  const pid = await waitForPid(stand.pidFile);
  // git-batch leads a group of its own (the test started it detached). The
  // stand-in program is in that group, so a kill of the group reaches it; it
  // would survive if git had been started in a group of its own.
  process.kill(-child.pid, "SIGKILL");
  await done;
  assert.ok(await until(() => !alive(pid)), "the stand-in program shares the group of git-batch");
});

// ---------------------------------------------------------------------------
// Output bound

function withMaxBuffer(bytes, fn) {
  const saved = gitLimits.maxBuffer;
  gitLimits.maxBuffer = bytes;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      gitLimits.maxBuffer = saved;
    });
}

test("the output bound of an ordinary git call is 64 MiB", () => {
  assert.equal(GIT_MAX_BUFFER, 64 * 1024 * 1024);
  assert.equal(gitLimits.maxBuffer, GIT_MAX_BUFFER);
});

test("a git call that prints more than the bound ends as an error that says so", async () => {
  const root = tmp("git-batch-timeout-enobufs-");
  const big = setupClonedRepo(root, "big");
  setupClonedRepo(root, "small");
  for (let index = 0; index < 400; index += 1) {
    fs.writeFileSync(path.join(big.repoPath, `untracked-${String(index).padStart(4, "0")}.txt`), "x\n", "utf8");
  }
  await withMaxBuffer(4096, async () => {
    for (const argv of [["status", scan(root), "--json"], ["dirty", scan(root), "--json"], ["sync", scan(root), "--include-dirty", "--json"]]) {
      const result = await inProcess(argv);
      assert.equal(result.code, 1, argv[0]);
      const entry = JSON.parse(result.out).results.find((candidate) => candidate.repo === "big");
      assert.equal(entry.outcome, "error", argv[0]);
      assert.equal(
        entry.error,
        "big: git status printed more than 4096 bytes; git-batch stops reading there",
        argv[0]
      );
      assert.ok(!entry.error.includes("untracked-0001"), "no cut-off output in the message");
    }
    // the repository that stays under the bound is unchanged
    const status = await inProcess(["status", scan(root), "--only", "small", "--json"]);
    const small = JSON.parse(status.out).results[0];
    assert.equal(small.outcome, "ok");
    assert.equal(small.clean, true);
  });
});

test("a cut-off output is an error with allowFailure too, and the bound reads in MiB when it is whole", async () => {
  const root = tmp("git-batch-timeout-enobufs-direct-");
  const repo = setupClonedRepo(root, "big");
  for (let index = 0; index < 400; index += 1) {
    fs.writeFileSync(path.join(repo.repoPath, `untracked-${String(index).padStart(4, "0")}.txt`), "x\n", "utf8");
  }
  await withMaxBuffer(2048, async () => {
    assert.throws(
      () => runGit(repo.repoPath, ["status", "--short"], { allowFailure: true }),
      /^Error: big: git status printed more than 2048 bytes; git-batch stops reading there$/
    );
  });
  await withMaxBuffer(1024 * 1024, async () => {
    // not cut off: no error, the whole output
    const out = runGit(repo.repoPath, ["status", "--short"], { allowFailure: true });
    assert.equal(out.code, 0);
    assert.equal(out.stdout.split("\n").filter(Boolean).length, 400);
  });
});

test("the bound reads in MiB when it is whole", async () => {
  const root = tmp("git-batch-timeout-mib-");
  const repo = setupClonedRepo(root, "wide");
  // a commit message above 1 MiB
  const message = path.join(root, "message.txt");
  fs.writeFileSync(message, `${"long line of a long message\n".repeat(40000)}`, "utf8");
  git(repo.repoPath, ["commit", "--allow-empty", "-q", "-F", message]);
  await withMaxBuffer(1024 * 1024, async () => {
    assert.throws(
      () => runGit(repo.repoPath, ["log", "-1", "--format=%B"]),
      /^Error: wide: git log printed more than 1 MiB; git-batch stops reading there$/
    );
  });
});

// An upload-pack that floods stderr with more than the bound, then sleeps:
// only ending its process group stops it, as at the time limit.
function floodViaUploadPack(root, repo) {
  const pidFile = path.join(root, `${path.basename(repo.repoPath)}.pid`);
  const script = path.join(root, `${path.basename(repo.repoPath)}-uploadpack.sh`);
  fs.writeFileSync(
    script,
    `#!/bin/sh\necho $$ > "${pidFile}"\nhead -c 16384 /dev/zero | tr '\\0' 'x' >&2\nexec sleep 60\n`,
    "utf8"
  );
  fs.chmodSync(script, 0o755);
  git(repo.repoPath, ["config", "remote.origin.uploadpack", script]);
  cleanup.pidFiles.push(pidFile);
  return { pidFile, server: null };
}

test("runGitAsync stops at the bound on stdout and on stderr, with or without allowFailure", async () => {
  const root = tmp("git-batch-timeout-async-bound-");
  const repo = setupClonedRepo(root, "big");
  for (let index = 0; index < 400; index += 1) {
    fs.writeFileSync(path.join(repo.repoPath, `untracked-${String(index).padStart(4, "0")}.txt`), "x\n", "utf8");
  }
  await withMaxBuffer(4096, async () => {
    await assert.rejects(
      runGitAsync(repo.repoPath, ["status", "--short"]),
      /^Error: big: git status printed more than 4096 bytes; git-batch stops reading there$/
    );
    await assert.rejects(
      runGitAsync(repo.repoPath, ["status", "--short"], { allowFailure: true }),
      /^Error: big: git status printed more than 4096 bytes; git-batch stops reading there$/
    );
  });

  const flood = setupClonedRepo(root, "flood");
  const stand = floodViaUploadPack(root, flood);
  await withMaxBuffer(4096, async () => {
    await assert.rejects(
      runGitAsync(flood.repoPath, ["fetch", "--quiet"], { timeoutMs: 30000 }),
      /^Error: flood: git fetch printed more than 4096 bytes; git-batch stops reading there$/
    );
  });
  await expectNothingLeft(stand);
});

test("fetch stops a remote that floods stderr at the bound and fetches the other repository", async () => {
  const root = tmp("git-batch-timeout-async-fetch-");
  const flood = setupClonedRepo(root, "a-flood");
  const ok = setupClonedRepo(root, "b-ok");
  advanceRemote(ok);
  const stand = floodViaUploadPack(root, flood);
  await withMaxBuffer(4096, async () => {
    const result = await inProcess(["fetch", scan(root), "--json"]);
    assert.equal(result.code, 1);
    const [flooded, other] = JSON.parse(result.out).results;
    assert.equal(flooded.outcome, "error");
    assert.equal(
      flooded.error,
      "a-flood: git fetch printed more than 4096 bytes; git-batch stops reading there"
    );
    assert.equal(other.outcome, "ok");
  });
  await expectNothingLeft(stand);
});

test("runGitAsync output up to the bound is unchanged, counted in bytes", async () => {
  const root = tmp("git-batch-timeout-async-bytes-");
  const repo = setupClonedRepo(root, "bytes");
  const message = path.join(root, "message.txt");
  fs.writeFileSync(message, "café — naïve\n", "utf8");
  git(repo.repoPath, ["commit", "--allow-empty", "-q", "-F", message]);
  const full = await runGitAsync(repo.repoPath, ["log", "-1", "--format=%B"]);
  assert.equal(full.code, 0);
  assert.ok(full.stdout.includes("café — naïve"), JSON.stringify(full.stdout));
  const byteLength = Buffer.byteLength(full.stdout, "utf8");
  assert.ok(byteLength > full.stdout.length, "the message holds multi-byte characters");
  await withMaxBuffer(byteLength, async () => {
    const atLimit = await runGitAsync(repo.repoPath, ["log", "-1", "--format=%B"]);
    assert.equal(atLimit.stdout, full.stdout);
  });
  // The character count is below the byte count: a character count would pass
  // this one, the byte count stops it.
  await withMaxBuffer(full.stdout.length, async () => {
    await assert.rejects(
      runGitAsync(repo.repoPath, ["log", "-1", "--format=%B"]),
      /^Error: bytes: git log printed more than \d+ bytes; git-batch stops reading there$/
    );
  });
});

// A fake `git` on PATH that writes its output in pieces separated by a
// pause, so each piece arrives as its own chunk. The hook listing call
// answers empty; every other call follows the mode file.
function installChunkGit() {
  const dir = tmp("git-batch-chunk-git-");
  const pidFile = path.join(dir, "git.pid");
  const modeFile = path.join(dir, "mode");
  const script = [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    'if (process.argv.includes("--name-only")) process.exit(0);',
    `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
    'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
    'const write = (stream, buffer) => new Promise((resolve) => stream.write(buffer, resolve));',
    "async function main() {",
    '  const piece = (n) => Buffer.alloc(n, "a");',
    '  if (mode === "stdout-sum" || mode === "stderr-sum") {',
    '    const stream = mode === "stdout-sum" ? process.stdout : process.stderr;',
    "    await write(stream, piece(3000));",
    "    await sleep(50);",
    "    await write(stream, piece(3000));",
    "    return;",
    "  }",
    '  if (mode === "stderr-exact") {',
    "    await write(process.stderr, piece(2048));",
    "    await sleep(50);",
    "    await write(process.stderr, piece(2048));",
    "    return;",
    "  }",
    '  if (mode === "stdout-split" || mode === "stderr-split") {',
    '    const stream = mode === "stdout-split" ? process.stdout : process.stderr;',
    "    await write(stream, Buffer.from([0xc3]));",
    "    await sleep(50);",
    "    await write(stream, Buffer.from([0xa9]));",
    "    return;",
    "  }",
    '  if (mode === "flood-kill") {',
    `    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "    await write(process.stdout, piece(3000));",
    "    await sleep(50);",
    "    await write(process.stdout, piece(3000));",
    "    setInterval(() => {}, 1000);",
    "    return;",
    "  }",
    "  process.exit(2);",
    "}",
    "main();",
    ""
  ].join("\n");
  fs.writeFileSync(path.join(dir, "git"), script, "utf8");
  fs.chmodSync(path.join(dir, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
  cleanup.pidFiles.push(pidFile);
  return {
    pidFile,
    setMode(mode) {
      fs.writeFileSync(modeFile, mode, "utf8");
    },
    restore() {
      process.env.PATH = savedPath;
    }
  };
}

test("runGitAsync counts the sum of chunks, keeps exactly the bound, and joins split characters", async () => {
  const root = tmp("git-batch-timeout-chunk-");
  const repo = setupClonedRepo(root, "chunk");
  const fake = installChunkGit();
  try {
    await withMaxBuffer(4096, async () => {
      // Each piece is below the bound; only the sum passes it.
      for (const mode of ["stdout-sum", "stderr-sum"]) {
        fake.setMode(mode);
        await assert.rejects(
          runGitAsync(repo.repoPath, ["status", "--short"]),
          /^Error: chunk: git status printed more than 4096 bytes; git-batch stops reading there$/
        );
      }
      // Exactly the bound on stderr is ordinary output, not a cut-off.
      fake.setMode("stderr-exact");
      const exact = await runGitAsync(repo.repoPath, ["status", "--short"]);
      assert.equal(exact.code, 0);
      assert.equal(exact.stderr.length, 4096);
      // A multi-byte character split over two chunks decodes whole.
      fake.setMode("stdout-split");
      assert.equal((await runGitAsync(repo.repoPath, ["status", "--short"])).stdout, "é");
      fake.setMode("stderr-split");
      assert.equal((await runGitAsync(repo.repoPath, ["status", "--short"])).stderr, "é");
    });
  } finally {
    fake.restore();
  }
});

test("runGitAsync without a time limit ends git itself at the output bound", async () => {
  const root = tmp("git-batch-timeout-kill-");
  const repo = setupClonedRepo(root, "flooded");
  const fake = installChunkGit();
  try {
    fake.setMode("flood-kill");
    await withMaxBuffer(4096, async () => {
      await assert.rejects(
        runGitAsync(repo.repoPath, ["status", "--short"]),
        /^Error: flooded: git status printed more than 4096 bytes; git-batch stops reading there$/
      );
    });
    const pid = await waitForPid(fake.pidFile);
    assert.ok(await until(() => !alive(pid), 10000), "the git process must be gone");
  } finally {
    fake.restore();
  }
});

// Like hangWithPipeHolder, but the stand-in floods stderr past the default
// 64 MiB bound first: the output limit, not the default time limit, must end
// git-batch while the holder outside the group still holds the pipes.
function floodWithPipeHolder(root, repo) {
  const name = path.basename(repo.repoPath);
  const pidFile = path.join(root, `${name}.pid`);
  const holderPidFile = path.join(root, `${name}-holder.pid`);
  const holderScript = path.join(root, `${name}-holder.js`);
  const script = path.join(root, `${name}-uploadpack.sh`);
  fs.writeFileSync(
    holderScript,
    [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'const holder = spawn("sleep", ["60"], { detached: true, stdio: "inherit" });',
      `fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid));`,
      // 64 MiB + 4096 bytes on stderr, then stay: the holder keeps the pipes
      // open after the upload-pack is killed.
      'spawn("sh", ["-c", "head -c 67112960 /dev/zero | tr \'\\\\0\' \'x\' >&2"], { stdio: ["ignore", "ignore", "inherit"] });',
      "setInterval(() => {}, 1000);",
      ""
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(script, `#!/bin/sh\nexec "${process.execPath}" "${holderScript}"\n`, "utf8");
  fs.chmodSync(script, 0o755);
  git(repo.repoPath, ["config", "remote.origin.uploadpack", script]);
  cleanup.pidFiles.push(pidFile, holderPidFile);
  return { pidFile, holderPidFile };
}

test("fetch ends at the output bound while a pipe holder outside the group still lives", async () => {
  const root = tmp("git-batch-timeout-flood-holder-");
  const repo = setupClonedRepo(root, "a-flood");
  const stand = floodWithPipeHolder(root, repo);
  const { done } = runChild([CLI, "fetch", scan(root), "--only", "a-flood", "--json"]);
  let finished = false;
  done.then(() => {
    finished = true;
  });
  const holderPid = await waitForPid(stand.holderPidFile);
  try {
    assert.ok(
      await until(() => finished, 30000),
      "git-batch must end long before the default time limit"
    );
    const result = await done;
    assert.equal(result.code, 1);
    assert.match(
      JSON.parse(result.out).results[0].error,
      /a-flood: git fetch printed more than 64 MiB; git-batch stops reading there/
    );
    assert.ok(alive(holderPid), "the holder outside the group still lives");
  } finally {
    try {
      process.kill(holderPid, "SIGKILL");
    } catch (error) {
      // gone
    }
  }
});

// ---------------------------------------------------------------------------
// Option given twice, shared fetches, and the terminal of a limited git

test("parseArgs --git-timeout given twice: the later one wins, in either form", () => {
  assert.equal(parseArgs(["sync", "/tmp/ws", "--git-timeout", "5", "--git-timeout=7"]).gitTimeout, 7);
  assert.equal(parseArgs(["sync", "/tmp/ws", "--git-timeout=7", "--git-timeout", "0"]).gitTimeout, 0);
  assert.equal(parseArgs(["sync", "/tmp/ws", "--git-timeout=0", "--git-timeout", "5"]).gitTimeout, 5);
});

// a-hang has a linked worktree, a-hang-wt: both share one fetch
async function hangingWorkspaceWithWorktree() {
  const ws = await hangingWorkspace(FIXTURES[1]);
  git(ws.hang.repoPath, ["worktree", "add", "-q", path.join(scan(ws.root), "a-hang-wt"), "-b", "wt-branch"]);
  return ws;
}

test("sync: a linked worktree that shares the stopped fetch fails with reason timeout too", async () => {
  const ws = await hangingWorkspaceWithWorktree();
  const result = await inProcess(["sync", scan(ws.root), "--git-timeout", "1", "--json"]);
  const byRepo = Object.fromEntries(JSON.parse(result.out).results.map((entry) => [entry.repo, entry]));
  assert.equal(result.code, 1);
  for (const name of ["a-hang", "a-hang-wt"]) {
    assert.equal(byRepo[name].outcome, "error", name);
    assert.equal(byRepo[name].reason, "timeout", name);
    assert.match(byRepo[name].error, NOT_FINISHED, name);
  }
  assert.equal(byRepo["b-ok"].outcome, "ok");
  await expectNothingLeft(ws.stand);
});

test("status --fetch: a linked worktree that shares the stopped fetch is fetch_failed with reason timeout too", async () => {
  const ws = await hangingWorkspaceWithWorktree();
  const result = await inProcess(["status", scan(ws.root), "--fetch", "--git-timeout", "1", "--json"]);
  const byRepo = Object.fromEntries(JSON.parse(result.out).results.map((entry) => [entry.repo, entry]));
  for (const name of ["a-hang", "a-hang-wt"]) {
    assert.equal(byRepo[name].outcome, "fetch_failed", name);
    assert.equal(byRepo[name].reason, "timeout", name);
  }
  assert.equal(byRepo["b-ok"].outcome, "ok");
  await expectNothingLeft(ws.stand);

  // the owner stopped in a local call between its fetches: the worktree reads
  // its own status and still says why the fetch it shares did not finish
  const root = tmp("git-batch-local-worktree-");
  const owner = setupClonedRepo(root, "a-hang");
  git(owner.repoPath, ["worktree", "add", "-q", path.join(scan(root), "a-hang-wt"), "-b", "wt-branch"]);
  const shim = gitShim(root, { repoPath: owner.repoPath, words: "config --get remote.origin.url" });
  const local = await cliRows(["status", scan(root), "--fetch"], shim.env);
  assert.equal(local.byRepo["a-hang"].outcome, "error");
  assert.equal(local.byRepo["a-hang-wt"].outcome, "fetch_failed");
  assert.equal(local.byRepo["a-hang-wt"].reason, "timeout");
});

function canOpenTerminal() {
  try {
    fs.closeSync(fs.openSync("/dev/tty", "r"));
    return true;
  } catch (error) {
    return false;
  }
}

// GIT_SSH_COMMAND reaches the git the runner starts (the hardening sets none
// of the ssh variables) and wins over core.sshCommand and GIT_SSH.
async function fetchThroughFakeSsh(root, argv) {
  const resultFile = path.join(root, "tty-result");
  const script = path.join(root, "fake-ssh.sh");
  fs.writeFileSync(
    script,
    `#!/bin/sh\nif ( : < /dev/tty ) 2>/dev/null; then echo open > "${resultFile}"; else echo closed > "${resultFile}"; fi\nexit 255\n`,
    "utf8"
  );
  fs.chmodSync(script, 0o755);
  const saved = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = script;
  try {
    const result = await inProcess(["fetch", scan(root), "--json", ...argv]);
    assert.equal(JSON.parse(result.out).results[0].outcome, "error");
  } finally {
    if (saved === undefined) {
      delete process.env.GIT_SSH_COMMAND;
    } else {
      process.env.GIT_SSH_COMMAND = saved;
    }
  }
  const text = fs.readFileSync(resultFile, "utf8").trim();
  fs.unlinkSync(resultFile);
  return text;
}

test("a git with a time limit has no controlling terminal; with --git-timeout 0 it keeps the one of git-batch", async () => {
  const root = tmp("git-batch-timeout-tty-");
  const repo = setupClonedRepo(root, "ssh-repo");
  git(repo.repoPath, ["remote", "set-url", "origin", "ssh://git-batch-test.invalid/x.git"]);
  assert.equal(await fetchThroughFakeSsh(root, ["--git-timeout", "30"]), "closed");
  assert.equal(await fetchThroughFakeSsh(root, []), "closed", "the default limit applies too");
  if (canOpenTerminal()) {
    assert.equal(await fetchThroughFakeSsh(root, ["--git-timeout", "0"]), "open");
  } else {
    // a CI job has no terminal: the unlimited half cannot be observed there
    console.log("[git-timeout] no controlling terminal here: the --git-timeout 0 half is skipped");
  }
});

// ---------------------------------------------------------------------------
// The limit of the local git calls. Every case runs git-batch in a child with
// a wall-clock limit: a call that is not limited blocks its process for good.

// Opening this config blocks git until a writer comes, which none does.
function hangOnConfig(repo) {
  const config = path.join(repo.repoPath, ".git", "config");
  fs.rmSync(config);
  execFileSync("mkfifo", [config], { timeout: 10000 });
}

// A `git` for a git-batch child's PATH. It logs each argument list, and a call
// that matches `stall` (repository and leading words, or a list of those)
// writes its pid and becomes a long sleep; every other call is the real git.
// An entry's `then` replaces the pid and the sleep.
function gitShim(root, stall = null) {
  const binDir = fs.mkdtempSync(path.join(root, "shim-"));
  const logFile = path.join(binDir, "calls.log");
  const pidFile = path.join(binDir, "stalled.pid");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = path.join(binDir, "git");
  fs.writeFileSync(
    script,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${logFile}"`,
      ...[stall || []]
        .flat()
        .map(
          ({ repoPath, words, then = `echo $$ > "${pidFile}"; exec sleep 60` }) =>
            `case " $* " in *" -C ${repoPath} "*" ${words} "*) ${then};; esac`
        ),
      `exec "${realGit}" "$@"`,
      ""
    ].join("\n"),
    "utf8"
  );
  fs.chmodSync(script, 0o755);
  cleanup.pidFiles.push(pidFile);
  return {
    env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
    pidFile,
    callsFor: (repoPath) =>
      (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "")
        .split("\n")
        .filter((line) => line.startsWith(`-C ${repoPath} `))
  };
}

async function cliRows(argv, env, limit = 1) {
  const result = await runChild([CLI, ...argv, "--git-timeout", String(limit), "--json"], { env }).done;
  assert.equal(result.signal, null, `${argv.join(" ")} did not end by itself`);
  const rows = JSON.parse(result.out).results;
  return { code: result.code, byRepo: Object.fromEntries(rows.map((row) => [row.repo, row])) };
}

test("a repository whose config never opens is an error row in every command, asked once, and the other one is read", async () => {
  const root = tmp("git-batch-local-fifo-");
  const hang = setupClonedRepo(root, "a-hang");
  const ok = setupClonedRepo(root, "b-ok");
  const newSha = advanceRemote(ok);
  fs.writeFileSync(path.join(ok.repoPath, "untracked.txt"), "x\n", "utf8");
  hangOnConfig(hang);

  // sync last: it is the one that moves b-ok
  for (const argv of [
    ["status"],
    ["status", "--fetch"],
    ["dirty"],
    ["branches"],
    ["fetch"],
    ["fetch", "--dry-run"],
    ["sync", "--include-dirty"]
  ]) {
    const label = argv.join(" ");
    const shim = gitShim(root);
    const { code, byRepo } = await cliRows([argv[0], scan(root), ...argv.slice(1)], shim.env);
    assert.equal(code, 1, label);
    assert.equal(byRepo["a-hang"].outcome, "error", label);
    assert.equal(byRepo["a-hang"].reason, "timeout", label);
    assert.equal(
      byRepo["a-hang"].error,
      "a-hang: git config did not finish within 1 s and was stopped",
      label
    );
    assert.equal(byRepo["b-ok"].outcome, "ok", label);
    assert.equal(shim.callsFor(hang.repoPath).length, 1, `${label}: git starts for a-hang`);
  }
  assert.equal(git(ok.repoPath, ["rev-parse", "HEAD"]).trim(), newSha);
});

test("a local call stopped at the limit is an error that names it, never an answer", async () => {
  const root = tmp("git-batch-local-stall-");
  const hang = setupClonedRepo(root, "a-hang");
  const ok = setupClonedRepo(root, "b-ok");
  fs.writeFileSync(path.join(ok.repoPath, "untracked.txt"), "x\n", "utf8");
  // a sync that read on past the stopped call would merge this
  advanceRemote(hang);
  const before = git(hang.repoPath, ["rev-parse", "HEAD"]).trim();

  for (const [argv, words, subcommand] of [
    [["dirty"], "status --porcelain", "status"],
    // calls whose ordinary failure is an answer: no upstream, no target
    [["status"], "rev-parse --abbrev-ref", "rev-parse"],
    [["branches"], "symbolic-ref --quiet --short refs/remotes/origin/HEAD", "symbolic-ref"],
    // the git directory lookup, whose failure otherwise falls back
    [["status"], "rev-parse --absolute-git-dir", "rev-parse"],
    [["fetch", "--dry-run"], "rev-parse --absolute-git-dir", "rev-parse"],
    // between two fetches of status --fetch
    [["status", "--fetch"], "config --get remote.origin.url", "config"],
    [["sync", "--include-dirty"], "config --type=bool --get remote.origin.skipFetchAll", "config"]
  ]) {
    const label = `${argv.join(" ")}: ${words}`;
    const shim = gitShim(root, { repoPath: hang.repoPath, words });
    const { code, byRepo } = await cliRows([argv[0], scan(root), ...argv.slice(1)], shim.env);
    assert.equal(code, 1, label);
    assert.equal(byRepo["a-hang"].outcome, "error", label);
    assert.equal(byRepo["a-hang"].reason, "timeout", label);
    assert.equal(
      byRepo["a-hang"].error,
      `a-hang: git ${subcommand} did not finish within 1 s and was stopped`,
      label
    );
    assert.equal(byRepo["b-ok"].outcome, "ok", label);
  }
  assert.equal(git(hang.repoPath, ["rev-parse", "HEAD"]).trim(), before);
});

test("a fetch that ended in time is not reported as stopped because a local call of another repository held the loop", async () => {
  const root = tmp("git-batch-local-order-");
  // the healthy one first: its fetch is started before the other one blocks
  const ok = setupClonedRepo(root, "a-ok");
  const hang = setupClonedRepo(root, "b-hang");

  for (const [argv, words] of [
    [["fetch"], "rev-parse --absolute-git-dir"],
    [["status", "--fetch"], "rev-parse --absolute-git-dir"],
    [["sync"], "status --porcelain"]
  ]) {
    const label = argv.join(" ");
    // news to fetch: git then writes output, which is still unread when it ends
    advanceRemote(ok);
    const shim = gitShim(root, { repoPath: hang.repoPath, words });
    const { byRepo } = await cliRows([argv[0], scan(root), ...argv.slice(1)], shim.env);
    assert.equal(byRepo["b-hang"].reason, "timeout", label);
    assert.equal(byRepo["a-ok"].outcome, "ok", `${label}: ${JSON.stringify(byRepo["a-ok"])}`);
  }
});

test("every synchronous git call gets the limit of its run, else the default, and SIGKILL", async () => {
  const root = tmp("git-batch-local-options-");
  const repo = setupClonedRepo(root, "work");
  const script = path.join(root, "record.js");
  // records what reaches child_process, before the module takes its reference
  fs.writeFileSync(
    script,
    `const childProcess = require("node:child_process");
const real = childProcess.execFileSync;
let seen = new Set();
childProcess.execFileSync = (file, args, options) => {
  seen.add(options.timeout + " " + options.killSignal);
  return real(file, args, options);
};
const cli = require(${JSON.stringify(path.join(__dirname, "..", "src", "cli.js"))});
const repoPath = ${JSON.stringify(repo.repoPath)};
const ws = ${JSON.stringify(scan(root))};
const repos = [{ name: "work", path: repoPath }];
const io = { out() {}, err() {} };
const options = { protectedBranches: ["main"], gitTimeout: 7 };
(async () => {
  const result = {};
  for (const [name, step] of [
    ["runGit", () => cli.runGit(repoPath, ["status", "--porcelain"])],
    ["main", () => cli.main(["status", ws], io)],
    ["main 5", () => cli.main(["status", ws, "--git-timeout", "5"], io)],
    ["main 0", () => cli.main(["status", ws, "--git-timeout", "0"], io)],
    ["runGit after a run", () => cli.runGit(repoPath, ["status", "--porcelain"])],
    ["runStatus", () => cli.runStatus(repos, { protectedBranches: ["main"] })],
    ["runStatus 7", () => cli.runStatus(repos, options)],
    ["main branches 7", () => cli.main(["branches", ws, "--git-timeout", "7"], io)],
    ["runFetch 7", () => cli.runFetch(repos, options)],
    ["runSync 7", () => cli.runSync(repos, options)],
    ["runDirty 7", () => cli.runDirty(repos, options)],
    ["runDirty without options", () => cli.runDirty(repos)]
  ]) {
    seen = new Set();
    await step();
    result[name] = [...seen];
  }
  console.log(JSON.stringify(result));
})();
`,
    "utf8"
  );
  const result = await runChild([script]).done;
  assert.equal(result.code, 0, result.err);
  const limit = (ms) => [`${ms} SIGKILL`];
  assert.deepEqual(JSON.parse(result.out), {
    runGit: limit(120000),
    main: limit(120000),
    "main 5": limit(5000),
    "main 0": limit(0),
    "runGit after a run": limit(120000),
    runStatus: limit(120000),
    "runStatus 7": limit(7000),
    "main branches 7": limit(7000),
    "runFetch 7": limit(7000),
    "runSync 7": limit(7000),
    "runDirty 7": limit(7000),
    "runDirty without options": limit(120000)
  });
});

test("SIGTERM sent while one repository hangs in a local call ends the run, although the only fetch hits its limit meanwhile", async () => {
  const root = tmp("git-batch-local-signal-");
  const fetching = setupClonedRepo(root, "a-fetch");
  const local = setupClonedRepo(root, "b-local");
  const stand = hangViaUploadPack(root, fetching);
  const shim = gitShim(root, { repoPath: local.repoPath, words: "status --porcelain" });
  const { child, done } = runChild([CLI, "sync", scan(root), "--git-timeout", "3"], { env: shim.env });
  const fetchPid = await waitForPid(stand.pidFile);
  await waitForPid(shim.pidFile);
  const sent = Date.now();
  child.kill("SIGTERM");
  const result = await done;
  assert.equal(result.signal, "SIGTERM", `code ${result.code}: ${result.out}`);
  assert.ok(Date.now() - sent < 10000, "the signal waits for one limit at most");
  assert.ok(await until(() => !alive(fetchPid)), "the stand-in program must be gone");
});

test("a fetch stopped at the limit whose git does not end does not keep the run alive", async () => {
  const root = tmp("git-batch-local-unkillable-");
  const repo = setupClonedRepo(root, "a-hang");
  const shim = gitShim(root, { repoPath: repo.repoPath, words: "fetch --all" });
  // a group that SIGKILL does not end, as git in uninterruptible I/O
  const preload = path.join(root, "nokill.js");
  fs.writeFileSync(
    preload,
    'const real = process.kill.bind(process);\nprocess.kill = (pid, signal) => (pid < 0 ? true : real(pid, signal));\n',
    "utf8"
  );
  const result = await runChild(["-r", preload, CLI, "fetch", scan(root), "--git-timeout", "1", "--json"], {
    env: shim.env
  }).done;
  assert.equal(result.code, 1, `ended by ${result.signal}`);
  assert.equal(JSON.parse(result.out).results[0].reason, "timeout");
  const pid = await waitForPid(shim.pidFile);
  assert.ok(alive(pid), "the case needs a git that is still there");
});

// Each row: the case, then what the stand-in git does for [a-first and
// b-second in their fetch, c-local in its fetch, c-local in the call that holds
// the loop]. An empty entry leaves the call alone.
for (const [label, fetchEnd, localFetch, localCall] of [
  ["with their output still unread", "", "", { words: "status --porcelain" }],
  // the fetches end with nothing left to read: both ends come from one poll
  ["having closed their output before", "exec >/dev/null 2>&1; sleep 1.5", "sleep 0.4", { words: "symbolic-ref --quiet", then: "sleep 2.5" }]
]) {
  test(`SIGTERM is not lost when the last two fetches end in one loop turn ${label} and the first one goes on to block`, async () => {
    const root = tmp("git-batch-local-lastfetch-");
    const fetching = ["a-first", "b-second"].map((name) => setupClonedRepo(root, name));
    const local = setupClonedRepo(root, "c-local");
    // behind their remotes: a run that went on would merge them
    const heads = () => fetching.map((repo) => git(repo.repoPath, ["rev-parse", "HEAD"]).trim());
    fetching.forEach(advanceRemote);
    const before = heads();
    // c blocks the loop while both fetches end; then whichever of the two goes
    // on first blocks it again, with the other one's end still unread
    const shim = gitShim(root, [
      ...(localFetch ? [{ repoPath: local.repoPath, words: "fetch --all", then: localFetch }] : []),
      { repoPath: local.repoPath, ...localCall },
      ...fetching.flatMap((repo) => [
        ...(fetchEnd ? [{ repoPath: repo.repoPath, words: "fetch --all", then: fetchEnd }] : []),
        { repoPath: repo.repoPath, words: "symbolic-ref --quiet" }
      ])
    ]);
    const { child, done } = runChild([CLI, "sync", scan(root), "--git-timeout", "4"], { env: shim.env });
    const blocked = await until(() =>
      fetching.some((repo) => shim.callsFor(repo.repoPath).some((line) => line.includes(" symbolic-ref ")))
    );
    assert.ok(blocked, "one of the two must have gone on after its fetch");
    child.kill("SIGTERM");
    const result = await done;
    assert.equal(result.signal, "SIGTERM", `code ${result.code}: ${result.out}`);
    assert.deepEqual(heads(), before, "nothing is merged after the signal");
  });
}

// Each row: how the fetch of a-fetch ends, what the stand-in git does before
// the real one, and the row the repository gets. The local call of b-local
// starts after that fetch and holds the loop until its limit, past the one of
// the fetch.
for (const [label, then, expected] of [
  // more news than a pipe holds: git waits for a reader while the loop is
  // held, and has work of its own left once it is read
  [
    "still writing more news than a pipe holds",
    "head -c 1048576 /dev/zero | tr '\\0' x >&2; sleep 0.5",
    { outcome: "ok", error: undefined, reason: undefined }
  ],
  [
    "that exited non-zero",
    "echo 'fatal: its own failure' >&2; exit 3",
    { outcome: "error", error: "fatal: its own failure", reason: undefined }
  ],
  [
    "that a signal ended",
    "echo 'fatal: ended by a signal' >&2; kill -TERM $$",
    { outcome: "error", error: "fatal: ended by a signal", reason: undefined }
  ]
]) {
  test(`a fetch ${label} keeps its own result when a local call of another repository held the loop past its limit`, async () => {
    const root = tmp("git-batch-local-held-past-");
    const fetching = setupClonedRepo(root, "a-fetch");
    const local = setupClonedRepo(root, "b-local");
    const newSha = advanceRemote(fetching);
    const shim = gitShim(root, [
      { repoPath: fetching.repoPath, words: "fetch --all", then },
      { repoPath: local.repoPath, words: "rev-parse --absolute-git-dir" }
    ]);
    const { byRepo } = await cliRows(["fetch", scan(root)], shim.env, 2);
    assert.equal(byRepo["b-local"].reason, "timeout");
    const { outcome, error, reason } = byRepo["a-fetch"];
    assert.deepEqual({ outcome, error, reason }, expected);
    if (expected.outcome === "ok") {
      assert.equal(git(fetching.repoPath, ["rev-parse", "refs/remotes/origin/main"]).trim(), newSha);
    }
  });
}

// Each row: the case, the repository whose fetch hangs, the one whose local
// call hangs until the limit, and the bounds in ms of the time from the start
// of the hanging fetch to the end of the run, with a limit of 2 s. Repositories
// are taken in name order, so the names set which of the two calls starts
// first.
for (const [label, fetchName, localName, atLeast, below] of [
  ["a local call held the loop before it started: at the limit", "b-fetch", "a-local", 1500, 3500],
  ["a local call held the loop while it ran: at the limit plus that time", "a-fetch", "b-local", 3500, 5500]
]) {
  test(`a fetch that hangs is stopped, when ${label}`, async () => {
    const root = tmp("git-batch-local-hang-both-");
    const fetching = setupClonedRepo(root, fetchName);
    const local = setupClonedRepo(root, localName);
    const fetchPidFile = path.join(root, "fetch.pid");
    cleanup.pidFiles.push(fetchPidFile);
    const shim = gitShim(root, [
      { repoPath: fetching.repoPath, words: "fetch --all", then: `echo $$ > "${fetchPidFile}"; exec sleep 60` },
      { repoPath: local.repoPath, words: "rev-parse --absolute-git-dir" }
    ]);
    const run = cliRows(["fetch", scan(root)], shim.env, 2);
    await waitForPid(fetchPidFile);
    const started = Date.now();
    const { byRepo } = await run;
    const elapsed = Date.now() - started;
    assert.equal(byRepo[localName].reason, "timeout");
    assert.equal(byRepo[fetchName].reason, "timeout");
    assert.ok(elapsed >= atLeast && elapsed < below, `ended ${elapsed} ms after the fetch started`);
  });
}

// The time limit of a fetch, read from the one thing that shows it: when a
// fetch that hangs is stopped, with a limit of 2 s. A script starts that fetch
// and then makes local calls in a second repository; the stand-in git slows
// some of them, which holds the loop. Each row: the case, the slowed calls
// (leading words, seconds), the calls the script makes (ms after the fetch
// started, arguments), and the window in ms after that start in which the
// fetch has to be stopped. A lower end is the limit plus the time held.
for (const [label, slowed, calls, atLeast, below] of [
  ["one short hold", [["status --porcelain", 0.4]], [[0, ["status", "--porcelain"]]], 2400, 3400],
  // the first call on a repository lists the hooks of its config first
  ["a quick call whose hook listing is slow", [["config --list", 1]], [[0, ["status", "--porcelain"]]], 3000, 3900],
  // the second call starts in the time granted for the first one
  [
    "a hold before the limit and a second one in the time granted for it",
    [["status --porcelain", 1.5], ["rev-parse HEAD", 0.8]],
    [[0, ["status", "--porcelain"]], [2500, ["rev-parse", "HEAD"]]],
    4300,
    5500
  ]
]) {
  test(`a hanging fetch is stopped within its window after ${label}`, async () => {
    const root = tmp("git-batch-local-window-");
    const fetching = setupClonedRepo(root, "a-fetch");
    const local = setupClonedRepo(root, "b-local");
    const fetchPidFile = path.join(root, "fetch.pid");
    cleanup.pidFiles.push(fetchPidFile);
    const shim = gitShim(root, [
      { repoPath: fetching.repoPath, words: "fetch", then: `echo $$ > "${fetchPidFile}"; exec sleep 60` },
      ...slowed.map(([words, seconds]) => ({ repoPath: local.repoPath, words, then: `sleep ${seconds}` }))
    ]);
    const script = path.join(root, "timeline.js");
    fs.writeFileSync(
      script,
      `const cli = require(${JSON.stringify(path.join(__dirname, "..", "src", "cli.js"))});
const started = performance.now();
cli
  .runGitAsync(${JSON.stringify(fetching.repoPath)}, ["fetch", "--quiet"], { timeoutMs: 2000, allowFailure: true })
  .then((result) => console.log(result.timedOut ? performance.now() - started : "not stopped"));
for (const [at, args] of ${JSON.stringify(calls)}) {
  setTimeout(() => cli.runGit(${JSON.stringify(local.repoPath)}, args), at);
}
`,
      "utf8"
    );
    const result = await runChild([script], { env: shim.env }).done;
    const stoppedAfter = Number.parseFloat(result.out);
    assert.ok(
      stoppedAfter >= atLeast && stoppedAfter < below,
      `stopped after ${result.out.trim()} ms, expected ${atLeast} to ${below} ${result.err}`
    );
  });
}

test("a fetch whose git has ended is still stopped when something else keeps its output open", async () => {
  const root = tmp("git-batch-local-held-");
  const repo = setupClonedRepo(root, "a-hang");
  // git ends at once and leaves a program in its group that holds the pipes
  const shim = gitShim(root, { repoPath: repo.repoPath, words: "fetch --all", then: "sleep 20 & exit 0" });
  const { code, byRepo } = await cliRows(["fetch", scan(root)], shim.env);
  assert.equal(code, 1);
  assert.equal(byRepo["a-hang"].reason, "timeout", JSON.stringify(byRepo["a-hang"]));
});

test("a limited call that starts before the last one's handlers are removed keeps exactly one set of them", async () => {
  const names = ["SIGINT", "SIGTERM", "SIGHUP"];
  const counts = () => names.map((name) => process.listenerCount(name));
  const before = counts();
  const oneSet = before.map((count) => count + 1);
  const root = tmp("git-batch-local-overlap-");
  const [first, second] = ["a-first", "b-second"].map((name) => setupClonedRepo(root, name));
  hangViaUploadPack(root, first);
  hangViaUploadPack(root, second);
  const fetch = (repo, timeoutMs) =>
    runGitAsync(repo.repoPath, ["fetch", "--quiet"], { allowFailure: true, timeoutMs });
  const realKill = process.kill.bind(process);
  let secondPending = null;
  let groupKilled = false;
  // The kill of the first group is where its call ends, with the removal still
  // to come: the second call starts there.
  const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (!groupKilled && pid < 0) {
      groupKilled = true;
      queueMicrotask(() => {
        secondPending = fetch(second, 3000);
      });
    }
    return realKill(pid, signal);
  });
  try {
    await fetch(first, 1000);
    // the first call has settled, so its removal has had its turn
    assert.deepEqual(counts(), oneSet, "while the second call is live");
    assert.equal((await secondPending).timedOut, true);
  } finally {
    killSpy.mockRestore();
  }
  assert.deepEqual(counts(), before);
});

test("a second run in the same process asks a repository again that the first one stopped at", async () => {
  const root = tmp("git-batch-local-again-");
  const repo = setupClonedRepo(root, "work");
  const config = path.join(repo.repoPath, ".git", "config");
  const saved = path.join(root, "config.saved");
  fs.copyFileSync(config, saved);
  hangOnConfig(repo);
  const script = path.join(root, "twice.js");
  fs.writeFileSync(
    script,
    `const fs = require("node:fs");
const cli = require(${JSON.stringify(path.join(__dirname, "..", "src", "cli.js"))});
const repos = [{ name: "work", path: ${JSON.stringify(repo.repoPath)} }];
const run = async () => {
  const [row] = await cli.runStatus(repos, { protectedBranches: ["main"], gitTimeout: 1 });
  return [row.outcome, row.reason ?? null];
};
(async () => {
  const first = await run();
  fs.rmSync(${JSON.stringify(config)});
  fs.copyFileSync(${JSON.stringify(saved)}, ${JSON.stringify(config)});
  console.log(JSON.stringify([first, await run()]));
})();
`,
    "utf8"
  );
  const result = await runChild([script]).done;
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), [
    ["error", "timeout"],
    ["ok", null]
  ]);
});
