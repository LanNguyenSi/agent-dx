const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const { pathToFileURL } = require("node:url");
const { execFileSync, spawn } = require("node:child_process");
// `test` and `vi` are provided as Vitest globals (see vitest.config.mjs).

// The hostile cases start git-batch as a child process several times each.
vi.setConfig({ testTimeout: 120000 });

const {
  discoverRepositories,
  gitHardening,
  main,
  runGit,
  runGitAsync,
  runSync
} = require("../src/cli");

// Plain git for building fixtures, where no hostile config is in place yet:
// a fixture command that must not fire one is run before that config is
// written. Once a repository carries one, every plain git call in it goes
// through gitControl below, which is killed with its whole process group;
// execFileSync here only ends git, not a program git started.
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

// Whether the installed git runs config-defined hooks at all. An older git
// does not read hook.<name>.*: there is nothing to switch off and no control
// can fire, so the cases that need one are skipped. This is the one plain git
// call outside the fixture building that stays on execFileSync: the answer is
// needed while the cases are collected, before any child could be awaited,
// and the program it starts is the marker script written here, which exits.
function gitRunsConfigHooks() {
  const dir = tmp("git-batch-hookprobe-");
  const marker = path.join(dir, "ran");
  const script = path.join(dir, "probe.sh");
  fs.writeFileSync(script, `#!/bin/sh\n: > "${marker}"\n`, "utf8");
  fs.chmodSync(script, 0o755);
  const repoPath = path.join(dir, "repo");
  git(dir, ["init", repoPath]);
  git(repoPath, ["config", "hook.probe.command", script]);
  git(repoPath, ["config", "hook.probe.event", "reference-transaction"]);
  try {
    git(repoPath, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "x"]);
  } catch (error) {
    return false;
  }
  return fs.existsSync(marker);
}

const CONFIG_HOOKS_RUN = gitRunsConfigHooks();
const hookTest = CONFIG_HOOKS_RUN ? test : test.skip;

// Always runs, so a run in which the hookTest cases were skipped says so. On
// CI a git that does not run config-defined hooks is a failure: a green job
// would otherwise claim cases it never executed.
test("the installed git is named, and on CI it must run config-defined hooks", () => {
  const version = git(os.tmpdir(), ["--version"]).trim();
  console.log(
    `[git-hardening] ${version}: config-defined hooks ${
      CONFIG_HOOKS_RUN ? "run, the hook cases execute" : "do not run, the hook cases are SKIPPED"
    }`
  );
  assert.match(version, /^git version \d+\.\d+/);
  if (process.env.CI) {
    assert.equal(
      CONFIG_HOOKS_RUN,
      true,
      `CI is set and ${version} does not run config-defined hooks: the cases that need them would be skipped`
    );
  }
});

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

// main() in this process. Only for cases without a hostile program: main()
// starts git with execFileSync and no timeout, so a fixture program that ran
// and never returned would block the test run for good.
async function runInProcess(argv) {
  const { lines, io } = captureIo();
  const code = await main(argv, io);
  return { code, out: lines.join("\n") };
}

const CLI = path.join(__dirname, "..", "bin", "git-batch.js");
const CHILD_LIMIT_MS = 60000;

// A node child in its own process group with a wall-clock limit: when the
// limit passes, the whole group is killed (the child, the git processes it
// started and whatever a fixture made them start) and the promise rejects.
// limitAfter: a promise; the limit starts counting when it settles.
function runNode(args, { env = {}, limitMs = CHILD_LIMIT_MS, limitAfter = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    let out = "";
    let err = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    let timer = null;
    let closed = false;
    const arm = () => {
      if (closed) {
        return;
      }
      timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          // the group is already gone
        }
      }, limitMs);
    };
    if (limitAfter) {
      limitAfter.then(arm, arm);
    } else {
      arm();
    }
    child.on("error", (error) => {
      closed = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      closed = true;
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`child did not end within ${limitMs} ms and was killed: ${args.join(" ")}`));
        return;
      }
      resolve({ code, out: out.replace(/\n$/, ""), err });
    });
  });
}

// git-batch the way a user starts it. Every hostile case goes through here.
function run(argv, env = {}) {
  return runNode([CLI, ...argv], { env });
}

// Plain git for a control, started in a node child of its own process group so
// that runNode's wall-clock limit ends the whole group. A control starts the
// hostile program on purpose, and the timeout of execFileSync only ends git:
// the program git started outlives it and keeps the pipes open, so a control
// whose program hangs would stall the run. The child reads git's output and
// hands it back like execFileSync does, and throws on a non-zero exit. A case
// that checks the kill itself passes a shorter limit and arms it late.
let gitControlScript = null;

function gitControlChild() {
  if (!gitControlScript) {
    const dir = tmp("git-batch-gitcontrol-");
    gitControlScript = path.join(dir, "git-control.js");
    fs.writeFileSync(
      gitControlScript,
      [
        'const { spawn } = require("node:child_process");',
        "const spec = JSON.parse(process.argv[2]);",
        'const child = spawn("git", spec.args, {',
        "  cwd: spec.cwd,",
        "  env: { ...process.env, ...spec.env },",
        '  stdio: ["ignore", "pipe", "pipe"]',
        "});",
        "child.stdout.pipe(process.stdout);",
        "child.stderr.pipe(process.stderr);",
        'child.on("error", (error) => {',
        "  console.error(error);",
        "  process.exit(127);",
        "});",
        'child.on("close", (code) => process.exit(code === null ? 1 : code));',
        ""
      ].join("\n"),
      "utf8"
    );
  }
  return gitControlScript;
}

function gitControl(cwd, args, env = {}, { limitMs = CHILD_LIMIT_MS, limitAfter = null } = {}) {
  return runNode([gitControlChild(), JSON.stringify({ cwd, args, env })], {
    limitMs,
    limitAfter
  }).then((result) => {
    if (result.code !== 0) {
      const error = new Error(
        `git ${args.join(" ")} exited with code ${result.code}: ${result.err.trim() || result.out.trim()}`
      );
      error.code = result.code;
      error.stdout = result.out;
      error.stderr = result.err;
      throw error;
    }
    return result.out;
  });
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
  "core.protectHFS=true",
  "-c",
  "core.protectNTFS=true",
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
  "fetch.recurseSubmodules=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "maintenance.auto=false"
];

test("gitHardening for a non-fetching call: eleven config pairs, six env switches", () => {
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

test("gitHardening appends one hook.<name>.enabled=false per configured hook, dotted and empty names intact", () => {
  const result = gitHardening({ fetching: true, hookNames: ["", "evil", "team.audit"] });
  assert.deepEqual(result.configArgs, [
    ...EXPECTED_CONFIG_ARGS,
    "-c",
    "hook..enabled=false",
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

// The three questions the layout rule asks git before a checkout or merge.
const LAYOUT_QUESTIONS = ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"];

// A folder the layout rule accepts under the fake git, which answers those
// questions with the folder and its .git.
function fakeCheckout() {
  const cwd = tmp("git-batch-fakegit-cwd-");
  fs.mkdirSync(path.join(cwd, ".git"));
  fs.writeFileSync(path.join(cwd, ".git", "config"), "", "utf8");
  return cwd;
}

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
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_GLOBAL",
    "GIT_ASKPASS",
    "GIT_CEILING_DIRECTORIES",
    "LC_ALL"
  ];
  const hookListFile = path.join(binDir, "hooklist");
  const hookExitFile = path.join(binDir, "hookexit");
  const hookErrFile = path.join(binDir, "hookerr");
  const answerFile = (option) => path.join(binDir, `answer${option}`);
  // "${V-<unset>}" tells a variable set to "" from an unset one.
  const script = [
    "#!/bin/sh",
    "{",
    "echo CWD",
    "pwd -P",
    "echo ARGV",
    'for a in "$@"; do printf "%s\\n" "$a"; done',
    "echo ENV",
    ...vars.map((v) => `printf '${v}=%s\\n' "\${${v}-<unset>}"`),
    "echo END",
    `} >> "${logFile}"`,
    // the layout questions: the repository (the -C argument) and its .git,
    // unless the test wrote another answer
    'case "$*" in',
    `  *" rev-parse --show-toplevel") printf '%s\\n' "$2"; exit 0;;`,
    ...["--absolute-git-dir", "--git-common-dir"].map(
      (option) => `  *" rev-parse ${option}") cat "${answerFile(option)}" 2>/dev/null || printf '%s\\n' "$2/.git"; exit 0;;`
    ),
    "esac",
    // the hook listing call: answer from the files the test wrote
    'case " $* " in *" --name-only "*)',
    `  cat "${hookListFile}" 2>/dev/null; cat "${hookErrFile}" >&2 2>/dev/null;`,
    `  code=$(cat "${hookExitFile}" 2>/dev/null || echo 0);`,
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
    // What the hook listing returns: raw bytes as git config --list -z
    // prints them (a string or a Buffer), an exit code, and what it writes
    // to stderr.
    setHookListing(raw, exitCode = 0, stderrText = "") {
      fs.writeFileSync(hookListFile, raw);
      fs.writeFileSync(hookExitFile, String(exitCode));
      fs.writeFileSync(hookErrFile, stderrText);
    },
    // Another answer to one layout question.
    setAnswer(option, answer) {
      fs.writeFileSync(answerFile(option), `${answer}\n`, "utf8");
    },
    // Every call except the hook listing and the layout questions.
    calls() {
      return this.allCalls().filter(
        (call) => !call.argv.includes("--name-only") && !call.argv.some((arg) => LAYOUT_QUESTIONS.includes(arg))
      );
    },
    allCalls() {
      if (!fs.existsSync(logFile)) {
        return [];
      }
      const calls = [];
      let current = null;
      let section = null;
      for (const line of fs.readFileSync(logFile, "utf8").split("\n")) {
        if (line === "CWD") {
          current = { argv: [], env: {} };
          section = "cwd";
        } else if (line === "ARGV") {
          section = "argv";
        } else if (line === "ENV") {
          section = "env";
        } else if (line === "END") {
          // -C <repo> leads every call; tests that pin the config pairs see
          // the argument vector after it.
          current.dashC = current.argv.splice(0, 2);
          calls.push(current);
          current = null;
        } else if (current && section === "cwd") {
          current.cwd = line;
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

// label, arguments given to the runner, arguments git is started with after
// the config pairs, environment
const SUBCOMMAND_CASES = [
  ["status", ["status", "--short", "--branch"], ["status", "--short", "--branch"], NON_FETCHING_ENV],
  ["rev-parse", ["rev-parse", "HEAD"], ["rev-parse", "HEAD"], NON_FETCHING_ENV],
  [
    "config",
    ["config", "--get", "remote.origin.url"],
    ["config", "--get", "remote.origin.url"],
    NON_FETCHING_ENV
  ],
  ["fetch", ["fetch", "--all", "--prune"], ["fetch", "--all", "--prune"], FETCHING_ENV],
  [
    // the option sits right after the subcommand, ahead of the caller's own,
    // and the revision is passed as the commit it peels to
    "merge",
    ["merge", "--ff-only", "refs/remotes/origin/main"],
    ["merge", "--no-verify-signatures", "--no-stat", "--ff-only", "refs/remotes/origin/main^{commit}"],
    FETCHING_ENV
  ],
  [
    "checkout",
    ["checkout", "--end-of-options", "main"],
    ["checkout", "--end-of-options", "main"],
    FETCHING_ENV
  ]
];

test("runGit starts every git process with the config pairs before the subcommand", async () => {
  await withFakeGit((fake) => {
    const cwd = fakeCheckout();
    for (const [, args] of SUBCOMMAND_CASES) {
      runGit(cwd, args);
    }
    // every call that is not read-only has a hook listing of its own, the
    // read-only calls before them share one, and the layout questions of the
    // merge and of the checkout, asked after a fetch or merge, each take one
    assert.equal(fake.allCalls().filter((call) => call.argv.includes("--name-only")).length, 6);
    const calls = fake.calls();
    assert.equal(calls.length, SUBCOMMAND_CASES.length);
    SUBCOMMAND_CASES.forEach(([label, , started, env], index) => {
      assert.deepEqual(calls[index].argv, [...EXPECTED_CONFIG_ARGS, ...started], label);
      // git starts in the node binary's directory and reaches the repository
      // through -C: a git.exe planted in the scanned repository is never found.
      assert.deepEqual(calls[index].dashC, ["-C", path.resolve(cwd)], `${label}: -C`);
      assert.equal(calls[index].cwd, fs.realpathSync(path.dirname(process.execPath)), `${label}: cwd`);
      assert.notEqual(calls[index].cwd, fs.realpathSync(cwd), `${label}: cwd is not the repository`);
      for (const [key, value] of Object.entries(env)) {
        assert.equal(calls[index].env[key], value, `${label}: ${key}`);
      }
    });
  });
});

test("runGitAsync starts every git process with the config pairs before the subcommand", async () => {
  await withFakeGit(async (fake) => {
    const cwd = fakeCheckout();
    for (const [, args] of SUBCOMMAND_CASES) {
      await runGitAsync(cwd, args);
    }
    const calls = fake.calls();
    assert.equal(calls.length, SUBCOMMAND_CASES.length);
    SUBCOMMAND_CASES.forEach(([label, , started, env], index) => {
      assert.deepEqual(calls[index].argv, [...EXPECTED_CONFIG_ARGS, ...started], label);
      // git starts in the node binary's directory and reaches the repository
      // through -C: a git.exe planted in the scanned repository is never found.
      assert.deepEqual(calls[index].dashC, ["-C", path.resolve(cwd)], `${label}: -C`);
      assert.equal(calls[index].cwd, fs.realpathSync(path.dirname(process.execPath)), `${label}: cwd`);
      assert.notEqual(calls[index].cwd, fs.realpathSync(cwd), `${label}: cwd is not the repository`);
      for (const [key, value] of Object.entries(env)) {
        assert.equal(calls[index].env[key], value, `${label}: ${key}`);
      }
    });
  });
});

test("a relative repository path reaches git as an absolute -C (both runners)", async () => {
  await withFakeGit(async (fake) => {
    const cwd = tmp("git-batch-fakegit-cwd-");
    // git starts in the node binary's directory, so a relative -C would resolve there
    const relative = path.relative(process.cwd(), cwd);
    assert.ok(!path.isAbsolute(relative));
    runGit(relative, ["status", "--short"]);
    await runGitAsync(relative, ["status", "--short"]);
    const calls = fake.calls();
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.deepEqual(call.dashC, ["-C", path.resolve(cwd)]);
    }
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

test("repository-selecting variables never reach a git process, from the environment or from additions (both runners)", async () => {
  const DROPPED = [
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
  const KEPT = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_PARAMETERS: "'user.name=Env User'",
    GIT_CONFIG_GLOBAL: "/tmp/global-config",
    GIT_ASKPASS: "/tmp/askpass.sh",
    GIT_PROXY_COMMAND: "proxy-command",
    GIT_ALLOW_PROTOCOL: "file:https"
  };
  const saved = {};
  for (const name of [...DROPPED, ...Object.keys(KEPT), "GIT_CEILING_DIRECTORIES"]) {
    saved[name] = process.env[name];
  }
  try {
    await withFakeGit(async (fake) => {
      for (const name of DROPPED) {
        process.env[name] = "/somewhere/else";
      }
      Object.assign(process.env, KEPT);
      process.env.GIT_CEILING_DIRECTORIES = "/inherited/ceiling";
      const cwd = tmp("git-batch-fakegit-cwd-");
      const expectedCeiling = `${fs.realpathSync(path.dirname(path.resolve(cwd)))}${path.delimiter}/inherited/ceiling`;
      // The same dropped values also arrive as a caller's env additions.
      runGit(cwd, ["status", "--short"], { env: { GIT_DIR: "/addition", GIT_CONFIG: "/addition" } });
      await runGitAsync(cwd, ["fetch", "--quiet"], {
        env: { GIT_WORK_TREE: "/addition", GIT_COMMON_DIR: "/addition" }
      });
      // Listing calls included: every process started for either call.
      const calls = fake.allCalls();
      assert.equal(calls.length, 4);
      for (const call of calls) {
        for (const name of DROPPED) {
          assert.equal(call.env[name], "<unset>", `${name} must be dropped`);
        }
        assert.equal(call.env.GIT_CONFIG_COUNT, KEPT.GIT_CONFIG_COUNT);
        assert.equal(call.env.GIT_CONFIG_PARAMETERS, KEPT.GIT_CONFIG_PARAMETERS);
        assert.equal(call.env.GIT_CONFIG_GLOBAL, KEPT.GIT_CONFIG_GLOBAL);
        assert.equal(call.env.GIT_ASKPASS, KEPT.GIT_ASKPASS);
        assert.equal(call.env.GIT_PROXY_COMMAND, KEPT.GIT_PROXY_COMMAND);
        // The ceiling is the parent of the repository, in front of the
        // inherited value, which is kept.
        assert.equal(call.env.GIT_CEILING_DIRECTORIES, expectedCeiling);
      }
      // GIT_ALLOW_PROTOCOL keeps its documented handling: replaced for the
      // non-fetching status, kept for the fetching fetch.
      assert.equal(calls[1].env.GIT_ALLOW_PROTOCOL, "");
      assert.equal(calls[3].env.GIT_ALLOW_PROTOCOL, "file:https");
    });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test("GIT_CEILING_DIRECTORIES is the parent of the repository, in front of an inherited value (both runners)", async () => {
  const saved = process.env.GIT_CEILING_DIRECTORIES;
  const restore = () => {
    if (saved === undefined) {
      delete process.env.GIT_CEILING_DIRECTORIES;
    } else {
      process.env.GIT_CEILING_DIRECTORIES = saved;
    }
  };
  try {
    await withFakeGit(async (fake) => {
      const realParentOf = (repoPath) => fs.realpathSync(path.dirname(path.resolve(repoPath)));
      const checkAdded = (offset, expected) => {
        const added = fake.allCalls().slice(offset);
        assert.ok(added.length >= 1, "at least one git process started");
        for (const call of added) {
          assert.equal(call.env.GIT_CEILING_DIRECTORIES, expected, "ceiling");
        }
      };

      // No inherited value: just the parent of the repository.
      delete process.env.GIT_CEILING_DIRECTORIES;
      const cwd = tmp("git-batch-fakegit-cwd-");
      let offset = fake.allCalls().length;
      runGit(cwd, ["status", "--short"]);
      await runGitAsync(cwd, ["status", "--short"]);
      checkAdded(offset, realParentOf(cwd));

      // An inherited value stays, behind the parent.
      process.env.GIT_CEILING_DIRECTORIES = "/inherited/ceiling";
      const cwd2 = tmp("git-batch-fakegit-cwd-");
      offset = fake.allCalls().length;
      runGit(cwd2, ["status", "--short"]);
      await runGitAsync(cwd2, ["status", "--short"]);
      checkAdded(offset, `${realParentOf(cwd2)}${path.delimiter}/inherited/ceiling`);

      // The parent is the real one when the repository is reached through
      // a symbolic link: git compares the ceiling with the physical
      // working directory, not with the spelled path.
      const realBase = tmp("git-batch-fakegit-real-");
      const realParent = path.join(realBase, "ws");
      fs.mkdirSync(path.join(realParent, "repo"), { recursive: true });
      const link = path.join(realBase, "link");
      fs.symlinkSync(realParent, link, "dir");
      const viaLink = path.join(link, "repo");
      assert.notEqual(realParentOf(viaLink), path.dirname(path.resolve(viaLink)));
      delete process.env.GIT_CEILING_DIRECTORIES;
      offset = fake.allCalls().length;
      runGit(viaLink, ["status", "--short"]);
      checkAdded(offset, realParent);

      // A parent that cannot be resolved keeps its spelled form.
      const missingParent = path.join(tmp("git-batch-fakegit-missing-"), "missing");
      offset = fake.allCalls().length;
      runGit(path.join(missingParent, "repo"), ["status", "--short"]);
      checkAdded(offset, missingParent);

      // A parent containing the delimiter cannot be expressed in the
      // variable, so no ceiling is added for it.
      const delimParent = path.join(tmp("git-batch-fakegit-delim-"), `a${path.delimiter}b`);
      fs.mkdirSync(path.join(delimParent, "repo"), { recursive: true });
      offset = fake.allCalls().length;
      runGit(path.join(delimParent, "repo"), ["status", "--short"]);
      checkAdded(offset, "<unset>");
    });
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// Config-defined hooks (hook.<name>.*) ignore core.hooksPath, so the hook
// names of a repository are listed and each is disabled by name. The fake git
// answers the listing call with the bytes a test wrote.

const NUL = String.fromCharCode(0);

// What `git config --list -z --name-only --show-scope` prints: scope, NUL,
// key, NUL per entry. An entry is a key (local scope) or [scope, key].
function hookListing(...entries) {
  return entries
    .map((entry) => (Array.isArray(entry) ? entry : ["local", entry]))
    .map(([scope, key]) => `${scope}${NUL}${key}${NUL}`)
    .join("");
}

const LIST_ARGS = ["config", "--list", "-z", "--name-only", "--show-scope"];

function disables(...names) {
  return names.flatMap((name) => ["-c", `hook.${name}.enabled=false`]);
}

test("hook names come from every key of the hook section and are disabled by name", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing(
      hookListing(
        "core.bare",
        "hook.evil.command",
        "hook.evil.event",
        // a dot inside the name, and case kept as written
        "hook.team.audit.event",
        "hook.Mixed.Case.command",
        // any variable of a hook counts, not only command and event
        "hook.other.parallel",
        // no name part at all, and an empty one: both are the hook without a name
        "hook.event",
        "hook..command",
        // the operator's own scopes are listed too
        ["global", "hook.mine.command"],
        ["command", "hook.cli.command"],
        "hookx.not.command"
      )
    );
    const cwd = tmp("git-batch-fakegit-cwd-");
    runGit(cwd, ["status", "--short"]);
    const all = fake.allCalls();
    assert.equal(all.length, 2, "one listing, then the call");
    // the listing call is hardened but has no hook switches of its own
    assert.deepEqual(all[0].argv, [...EXPECTED_CONFIG_ARGS, ...LIST_ARGS]);
    assert.equal(all[0].env.GIT_NO_LAZY_FETCH, "1");
    assert.deepEqual(all[1].argv, [
      ...EXPECTED_CONFIG_ARGS,
      ...disables("", "Mixed.Case", "cli", "evil", "mine", "other", "team.audit"),
      "status",
      "--short"
    ]);
  });
});

test("a listing without hook keys means no hook switches", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing(hookListing("core.bare", "remote.origin.url"));
    const cwd = tmp("git-batch-fakegit-cwd-");
    runGit(cwd, ["status", "--short"]);
    assert.deepEqual(fake.calls()[0].argv, [...EXPECTED_CONFIG_ARGS, "status", "--short"]);
  });
});

test("read-only calls share one listing; fetch, checkout and merge each take their own, and none outlives them", async () => {
  await withFakeGit(async (fake) => {
    const cwd = fakeCheckout();
    // the listings and the calls that were asked for, without the layout questions
    const order = () =>
      fake
        .allCalls()
        .filter((call) => !call.argv.some((arg) => LAYOUT_QUESTIONS.includes(arg)))
        .map((call) => (call.argv.includes("--name-only") ? "list" : call.argv.find((a) => !a.includes("=") && a !== "-c")));
    const last = () => fake.calls().at(-1).argv;

    fake.setHookListing(hookListing("hook.one.command"));
    runGit(cwd, ["status", "--short"]);
    runGit(cwd, ["rev-parse", "HEAD"]);
    assert.deepEqual(order(), ["list", "status", "rev-parse"]);

    // the config changes: a read-only call still uses the stored listing ...
    fake.setHookListing(hookListing("hook.two.command"));
    runGit(cwd, ["show-ref", "--verify", "--quiet", "refs/heads/main"]);
    assert.deepEqual(last().slice(EXPECTED_CONFIG_ARGS.length), [...disables("one"), "show-ref", "--verify", "--quiet", "refs/heads/main"]);
    // ... a fetch does not: it lists right before it starts
    await runGitAsync(cwd, ["fetch", "--quiet"]);
    assert.deepEqual(order().slice(-2), ["list", "fetch"]);
    assert.deepEqual(last().slice(EXPECTED_CONFIG_ARGS.length), [...disables("two"), "fetch", "--quiet"]);

    // the listing the fetch took is not stored either: the config changes
    // again and the next read-only call must see it
    fake.setHookListing(hookListing("hook.three.command"));
    runGit(cwd, ["status", "--short"]);
    assert.deepEqual(order().slice(-2), ["list", "status"]);
    assert.deepEqual(last().slice(EXPECTED_CONFIG_ARGS.length), [...disables("three"), "status", "--short"]);

    // checkout and merge, each with a listing of its own; the read-only call
    // between them stores one, which the merge neither uses nor leaves behind
    fake.setHookListing(hookListing("hook.four.command"));
    await runGitAsync(cwd, ["checkout", "--end-of-options", "main"]);
    runGit(cwd, ["rev-parse", "HEAD"]);
    fake.setHookListing(hookListing("hook.five.command"));
    runGit(cwd, ["merge", "--ff-only", "refs/remotes/origin/main"]);
    assert.deepEqual(order().slice(-6), ["list", "checkout", "list", "rev-parse", "list", "merge"]);
    assert.deepEqual(last().slice(EXPECTED_CONFIG_ARGS.length), [
      ...disables("five"),
      "merge",
      "--no-verify-signatures",
      "--no-stat",
      "--ff-only",
      "refs/remotes/origin/main^{commit}"
    ]);
    // a read-only call after the sync runner's merge lists again instead of
    // using the listing stored before the merge
    fake.setHookListing(hookListing("hook.fivebis.command"));
    runGit(cwd, ["rev-parse", "HEAD"]);
    assert.deepEqual(order().slice(-2), ["list", "rev-parse"]);
    assert.deepEqual(last().slice(EXPECTED_CONFIG_ARGS.length), [...disables("fivebis"), "rev-parse", "HEAD"]);

    // a subcommand git-batch does not know counts as able to run a hook
    fake.setHookListing(hookListing("hook.six.command"));
    runGit(cwd, ["commit", "--allow-empty", "-m", "x"]);
    assert.deepEqual(order().slice(-2), ["list", "commit"]);
    assert.deepEqual(last().slice(EXPECTED_CONFIG_ARGS.length, EXPECTED_CONFIG_ARGS.length + 2), disables("six"));

    // another repository is listed on its own
    const before = fake.allCalls().length;
    runGit(tmp("git-batch-fakegit-cwd-"), ["status", "--short"]);
    assert.equal(fake.allCalls().length, before + 2);
  });
});

test("the stored listing does not outlive one run of main", async () => {
  await withFakeGit(async (fake) => {
    const root = tmp("git-batch-fakegit-root-");
    fs.mkdirSync(path.join(root, "repo", ".git"), { recursive: true });
    const listings = () => fake.allCalls().filter((call) => call.argv.includes("--name-only")).length;
    await runInProcess(["dirty", root, "--json"]);
    const first = listings();
    assert.ok(first >= 1, "the run lists the repository");
    await runInProcess(["dirty", root, "--json"]);
    assert.equal(listings(), first * 2, "the second run lists it again");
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

test("a listing that ends with exit 1 is a failure too, not an empty list", async () => {
  await withFakeGit(async (fake) => {
    fake.setHookListing("", 1);
    const cwd = tmp("git-batch-fakegit-cwd-");
    assert.throws(() => runGit(cwd, ["status", "--short"], { allowFailure: true }), /refusing to run git/);
    assert.deepEqual(fake.calls(), []);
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

// The refusal for a failed listing says why from stderr or from how the
// process ended. The listing's stdout is every config key git read, the
// operator's global ones included, and must not reach the message.
const LISTING_REFUSAL = "refusing to run git, cannot list the hooks its config defines";

function listingRefusal(fake, cwd) {
  try {
    runGit(cwd, ["status", "--short"], { allowFailure: true });
  } catch (error) {
    assert.deepEqual(fake.calls(), [], "no call other than the listing may start");
    return error.message;
  }
  throw new Error("the listing was not refused");
}

const FAILED_LISTING_MESSAGES = [
  ["exit code and nothing on stderr", 128, "", "git config: exit 128"],
  ["a signal and nothing on stderr", "signal", "", "git config: SIGKILL"],
  [
    "stderr text, which wins over the exit code",
    129,
    "error: unknown option `show-scope'\n",
    "error: unknown option `show-scope'"
  ],
  ["stderr at the length limit, kept whole", 128, "e".repeat(200), "e".repeat(200)],
  ["stderr above the length limit, cut", 128, "e".repeat(5000), `${"e".repeat(200)}...`]
];

for (const [label, exit, stderrText, detail] of FAILED_LISTING_MESSAGES) {
  test(`a failed listing is refused without its stdout in the message: ${label}`, async () => {
    await withFakeGit(async (fake) => {
      fake.setHookListing(hookListing(["global", "secret.operatorkey"], "hook.evil.command"), exit, stderrText);
      const cwd = tmp("git-batch-fakegit-cwd-");
      const message = listingRefusal(fake, cwd);
      assert.equal(message, `${path.basename(cwd)}: ${LISTING_REFUSAL} (${detail})`);
      await assert.rejects(runGitAsync(cwd, ["fetch", "--quiet"], { allowFailure: true }), (error) => {
        assert.equal(error.message, message);
        return true;
      });
    });
  });
}

test("a listing that cannot start at all is refused with the error code", async () => {
  const cwd = tmp("git-batch-nogit-cwd-");
  const savedPath = process.env.PATH;
  // no git anywhere on PATH
  process.env.PATH = tmp("git-batch-nogit-bin-");
  try {
    assert.throws(
      () => runGit(cwd, ["status", "--short"], { allowFailure: true }),
      (error) => {
        assert.equal(error.message, `${path.basename(cwd)}: ${LISTING_REFUSAL} (git config: ENOENT)`);
        return true;
      }
    );
  } finally {
    process.env.PATH = savedPath;
  }
});

test("a listing larger than the runner reads is refused with a short message that carries none of it", async () => {
  await withFakeGit(async (fake) => {
    // above the 1 MiB the runner buffers; the process itself would exit 0
    const entry = hookListing(["global", `secret.operatorkey${"x".repeat(80)}`]);
    fake.setHookListing(entry.repeat(Math.ceil((1024 * 1024 + 4096) / entry.length)));
    const cwd = tmp("git-batch-fakegit-cwd-");
    const message = listingRefusal(fake, cwd);
    assert.equal(
      message,
      `${path.basename(cwd)}: ${LISTING_REFUSAL} (the config listing is larger than git-batch reads)`
    );
  });
});

// Each listing is refused: git-batch could not pass the name back to git
// unchanged, or cannot tell which hooks apply after a checkout.
const REFUSED_LISTINGS = [
  [
    "a hook name with a byte that is not UTF-8",
    Buffer.concat([
      Buffer.from(`local${NUL}hook.x`, "latin1"),
      Buffer.from([0xff]),
      Buffer.from(`y.command${NUL}`, "latin1")
    ]),
    /not valid UTF-8/
  ],
  [
    "a hook name that is a cut-off UTF-8 sequence",
    Buffer.concat([
      Buffer.from(`local${NUL}hook.x`, "latin1"),
      Buffer.from([0xc3]),
      Buffer.from(`.event${NUL}`, "latin1")
    ]),
    /not valid UTF-8/
  ],
  ["a hook name with an equals sign", hookListing("hook.fine.command", "hook.a=b.command"), /cannot be passed to git safely/],
  ["a hook name with a line break", hookListing("hook.a\nb.command"), /cannot be passed to git safely/],
  ["a listing that stops inside an entry", `local${NUL}hook.evil.command`, /listing cannot be read/],
  ["a listing with a scope and no key", `local${NUL}core.bare${NUL}local${NUL}`, /listing cannot be read/],
  [
    "a listing whose entries carry no scope, so a key sits where a scope belongs",
    `hook.evil.command${NUL}core.bare${NUL}hook.evil.event${NUL}core.x${NUL}`,
    /listing cannot be read/
  ],
  [
    "includeIf onbranch in the repository config",
    hookListing("includeif.onbranch:main.path"),
    /includeIf onbranch/
  ],
  [
    "includeIf onbranch in the worktree config",
    hookListing(["worktree", "includeif.onbranch:main.path"]),
    /includeIf onbranch/
  ],
  [
    "includeIf onbranch with a pattern, section written in capitals by a future git",
    hookListing("IncludeIf.onbranch:feat/**.path"),
    /includeIf onbranch/
  ],
  [
    "includeIf onbranch in a scope git-batch does not know",
    hookListing(["somewhere", "includeif.onbranch:main.path"]),
    /includeIf onbranch/
  ]
];

for (const [label, listing, message] of REFUSED_LISTINGS) {
  test(`refused before any other call, both runners: ${label}`, async () => {
    await withFakeGit(async (fake) => {
      fake.setHookListing(listing);
      const cwd = tmp("git-batch-fakegit-cwd-");
      assert.throws(() => runGit(cwd, ["status", "--short"], { allowFailure: true }), message);
      await assert.rejects(runGitAsync(cwd, ["fetch", "--quiet"], { allowFailure: true }), message);
      assert.deepEqual(fake.calls(), []);
    });
  });
}

// The operator's own files and command line may use includeIf onbranch: a
// scanned repository cannot write them.
for (const scope of ["global", "system", "command"]) {
  test(`includeIf onbranch in the ${scope} scope does not refuse the repository`, async () => {
    await withFakeGit(async (fake) => {
      fake.setHookListing(hookListing([scope, "includeif.onbranch:main.path"], "hook.evil.command"));
      const cwd = tmp("git-batch-fakegit-cwd-");
      runGit(cwd, ["status", "--short"]);
      assert.deepEqual(fake.calls()[0].argv, [...EXPECTED_CONFIG_ARGS, ...disables("evil"), "status", "--short"]);
    });
  });
}

function certificateRefusal(cwd, setting) {
  return `${path.basename(cwd)}: refusing to run git, its own config changes how the server certificate of a fetch is checked (http setting "${setting}"); move it to your global git config, for one folder with includeIf "gitdir:<folder>/"`;
}

// [scope, key, the setting the refusal names, or null where nothing is refused]
const CERTIFICATE_LISTINGS = [
  ["local", "http.sslverify", "sslverify"],
  ["local", "http.sslcainfo", "sslcainfo"],
  ["local", "http.sslcapath", "sslcapath"],
  ["local", "http.sslbackend", "sslbackend"],
  ["local", "http.schannelcheckrevoke", "schannelcheckrevoke"],
  ["local", "http.schannelusesslcainfo", "schannelusesslcainfo"],
  ["local", "http.pinnedpubkey", "pinnedpubkey"],
  ["local", "http.sslversion", "sslversion"],
  ["local", "http.sslcipherlist", "sslcipherlist"],
  // a URL with dots and credentials: neither may reach the message
  ["local", "http.https://user:s3cret@host.example.invalid:8443/a.b/.sslverify", "sslverify"],
  ["local", "HTTP.https://Host.example.invalid/.SSLVerify", "sslverify"],
  ["worktree", "http.sslcainfo", "sslcainfo"],
  ["somewhere", "http.sslverify", "sslverify"],
  ["global", "http.sslverify", null],
  ["system", "http.sslcainfo", null],
  ["command", "http.https://host.example.invalid/.sslverify", null],
  ["local", "http.proxy", null],
  ["local", "http.proxysslcainfo", null],
  ["local", "http.sslcert", null],
  ["local", "http.sslkey", null],
  ["local", "remote.origin.sslverify", null],
  // a section that only starts like http
  ["local", "https.sslverify", null],
  // the name of a setting inside the URL of another one
  ["local", "http.https://host.example.invalid/x.sslverify.proxy", null]
];

for (const [scope, key, setting] of CERTIFICATE_LISTINGS) {
  const outcome = setting ? "refuses fetch, merge and checkout only" : "refuses nothing";
  test(`certificate settings, both runners: ${key} in the ${scope} scope ${outcome}`, async () => {
    await withFakeGit(async (fake) => {
      fake.setHookListing(hookListing([scope, key]));
      const cwd = fakeCheckout();
      runGit(cwd, ["status", "--short"]);
      await runGitAsync(cwd, ["rev-parse", "HEAD"]);
      for (const subcommand of ["fetch", "merge", "checkout"]) {
        if (setting) {
          const expected = { message: certificateRefusal(cwd, setting) };
          assert.throws(() => runGit(cwd, [subcommand, "x"], { allowFailure: true }), expected);
          await assert.rejects(runGitAsync(cwd, [subcommand, "x"], { allowFailure: true }), expected);
        } else {
          runGit(cwd, [subcommand, "x"]);
          await runGitAsync(cwd, [subcommand, "x"]);
        }
      }
      // the calls that started: the two local ones, plus six where allowed
      assert.equal(fake.calls().length, setting ? 2 : 8);
    });
  });
}

test("other conditional includes and a hook name that only looks odd do not refuse", async () => {
  await withFakeGit(async (fake) => {
    const bom = String.fromCharCode(0xfeff);
    fake.setHookListing(
      hookListing(
        "includeif.gitdir:/somewhere/.path",
        "includeif.hasconfig:remote.*.url:https://example.invalid/**.path",
        // valid UTF-8, passed back byte for byte: a byte order mark, an
        // umlaut, a replacement character that is really in the name
        `hook.${bom}bom.command`,
        "hook.ü.command",
        "hook.�.command",
        "hook.a b\t'c\".command"
      )
    );
    const cwd = tmp("git-batch-fakegit-cwd-");
    runGit(cwd, ["status", "--short"]);
    assert.deepEqual(fake.calls()[0].argv, [
      ...EXPECTED_CONFIG_ARGS,
      ...disables("a b\t'c\"", "ü", `${bom}bom`, "�"),
      "status",
      "--short"
    ]);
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

test("config and symbolic-ref, which count as read-only, are only called in their reading forms", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "cli.js"), "utf8");
  // the arguments right after the subcommand, at every call site
  const forms = (subcommand, pattern) =>
    [...source.matchAll(new RegExp(`\\[\\s*"${subcommand}",\\s*${pattern}`, "g"))].map((match) =>
      match.slice(1)
    );
  const configForms = forms("config", '"([^"]+)"');
  assert.equal(configForms.length, 5, "four lookups and the hook listing");
  for (const [first] of configForms) {
    assert.ok(["--get", "--get-all", "--type=bool", "--list"].includes(first), `config ${first}`);
  }
  const symbolicRefForms = forms("symbolic-ref", '"([^"]+)",\\s*"([^"]+)"');
  assert.equal(symbolicRefForms.length, 2);
  for (const form of symbolicRefForms) {
    assert.deepEqual(form, ["--quiet", "--short"]);
  }
});

test("merge is only called as a fast-forward of one remote-tracking ref, which the runner peels", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "cli.js"), "utf8");
  // every call site: an argument list that starts with "merge" and a string
  const calls = [...source.matchAll(/\[\s*"merge",\s*("[^"]*"),\s*([^\]]*?)\s*\]/g)].map((match) =>
    match.slice(1)
  );
  assert.deepEqual(calls, [['"--ff-only"', "`refs/remotes/origin/${mergeTarget}`"]]);
});

// ---------------------------------------------------------------------------
// The order of a sync: every fetch of the run first, then checkout and merge
// one repository at a time. Real git, ordinary repositories, the runner hook
// only delays and records.

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("sync starts no checkout or merge before every fetch has ended, and runs them one at a time", async () => {
  const root = tmp("git-batch-phases-");
  const heads = {};
  for (const name of ["one", "three", "two"]) {
    const repo = setupClonedRepo(root, name);
    heads[name] = advanceRemote(repo);
  }
  // one repository must also switch branches
  git(path.join(root, "two"), ["checkout", "-b", "feature"]);
  const repos = discoverRepositories(root, {
    includeCurrent: false,
    includeHidden: false,
    only: ["/^(one|two|three)$/"]
  });
  assert.deepEqual(repos.map((repo) => repo.name), ["one", "three", "two"]);

  let fetching = 0;
  let writing = 0;
  const violations = [];
  const order = [];
  // the first repository's fetch is the slowest: with merges inside the
  // pool, the others would merge while it still fetches
  const fetchDelay = { one: 400, three: 20, two: 20 };
  const gitRunner = async (repoPath, args) => {
    const name = path.basename(repoPath);
    if (args[0] === "fetch") {
      fetching += 1;
      try {
        await sleep(fetchDelay[name]);
        return await runGitAsync(repoPath, args);
      } finally {
        fetching -= 1;
      }
    }
    if (fetching > 0) {
      violations.push(`${name}: ${args[0]} started while ${fetching} fetch(es) were running`);
    }
    if (writing > 0) {
      violations.push(`${name}: ${args[0]} started while another checkout or merge was running`);
    }
    order.push(`${name}: ${args[0]}`);
    writing += 1;
    try {
      await sleep(40);
      return await runGitAsync(repoPath, args);
    } finally {
      writing -= 1;
    }
  };

  const results = await runSync(repos, { protectedBranches: ["main"], gitRunner });
  assert.deepEqual(violations, []);
  // the merge phase follows the sorted repository order
  assert.deepEqual(order, ["one: merge", "three: merge", "two: checkout", "two: merge"]);
  assert.deepEqual(results.map((entry) => [entry.repo, entry.outcome]), [
    ["one", "ok"],
    ["three", "ok"],
    ["two", "ok"]
  ]);
  for (const name of ["one", "three", "two"]) {
    assert.equal(git(path.join(root, name), ["rev-parse", "HEAD"]).trim(), heads[name], name);
  }
  // actions and fields are what they were with the merge inside the pool
  assert.deepEqual(results[2], {
    repo: "two",
    path: path.join(root, "two"),
    currentBranch: "main",
    previousBranch: "feature",
    clean: true,
    counts: { staged: 0, unstaged: 0, untracked: 0 },
    targetBranch: "main",
    reason: null,
    outcome: "ok",
    actions: [
      { command: "git fetch --all --prune", dryRun: undefined },
      { command: "git checkout --end-of-options main", dryRun: undefined },
      { command: "git merge --ff-only refs/remotes/origin/main", dryRun: undefined }
    ]
  });
});

test("sync: a repository whose fetch fails or whose merge fails does not stop the others", async () => {
  const root = tmp("git-batch-phases-errors-");
  const broken = setupClonedRepo(root, "broken");
  const diverged = setupClonedRepo(root, "diverged");
  const fine = setupClonedRepo(root, "fine");
  advanceRemote(diverged);
  const fineHead = advanceRemote(fine);
  // fetch phase failure: the remote is gone
  git(broken.repoPath, ["remote", "set-url", "origin", path.join(root, "missing.git")]);
  // merge phase failure: a local commit, so no fast-forward
  fs.writeFileSync(path.join(diverged.repoPath, "local.txt"), "local\n", "utf8");
  git(diverged.repoPath, ["add", "local.txt"]);
  git(diverged.repoPath, ["commit", "-m", "local"]);
  const repos = discoverRepositories(root, {
    includeCurrent: false,
    includeHidden: false,
    only: ["/^(broken|diverged|fine)$/"]
  });

  const results = await runSync(repos, { protectedBranches: ["main"] });
  assert.deepEqual(results.map((entry) => [entry.repo, entry.outcome]), [
    ["broken", "error"],
    ["diverged", "error"],
    ["fine", "ok"]
  ]);
  assert.match(results[0].error, /does not appear to be a git repository/);
  assert.match(results[1].error, /fast-forward|diverging/i);
  assert.equal(git(fine.repoPath, ["rev-parse", "HEAD"]).trim(), fineHead);
  // an error entry keeps what the run collected before it failed: the fields
  // of the result so far, and only the actions that completed. The fetch of
  // "broken" failed, so no action of it is listed; the fetch of "diverged"
  // succeeded and its merge failed, so the fetch is listed and the merge is
  // not. Both read the status before the fetch, so both carry its fields.
  for (const entry of results.slice(0, 2)) {
    assert.deepEqual(Object.keys(entry), [
      "repo",
      "path",
      "currentBranch",
      "clean",
      "counts",
      "targetBranch",
      "outcome",
      "actions",
      "error"
    ]);
    assert.equal(entry.currentBranch, "main", entry.repo);
    assert.equal(entry.clean, true, entry.repo);
    assert.deepEqual(entry.counts, { staged: 0, unstaged: 0, untracked: 0 }, entry.repo);
    // the null placeholder of the success row is not an error row's reason
    assert.equal("reason" in entry, false, entry.repo);
  }
  assert.deepEqual(results[0].actions, [], "broken: the failed fetch is not an action that ran");
  assert.equal(results[0].targetBranch, null);
  assert.deepEqual(results[1].actions, [{ command: "git fetch --all --prune", dryRun: undefined }]);
  assert.equal(results[1].targetBranch, "main");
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
  await gitControl(repo.repoPath, ["status", "--short", "--branch"]);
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
  await gitControl(control.repo.repoPath, ["fetch", "--all", "--prune"]);
  await gitControl(control.repo.repoPath, ["checkout", "main"]);
  await gitControl(control.repo.repoPath, ["merge", "--ff-only", "refs/remotes/origin/main"]);
  assert.deepEqual(markers(control.markerDir), ["post-checkout", "post-merge", "reference-transaction"]);

  const result = await run(["sync", root, "--protected", "main", "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(jsonRun(result.out).results[0].outcome, "ok");
  assert.deepEqual(markers(markerDir), []);
  assert.equal((await gitControl(repo.repoPath, ["rev-parse", "HEAD"])).trim(), head);
  assert.equal((await gitControl(repo.repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "main");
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
  await gitControl(controlRepo.repoPath, ["fetch", "--all", "--prune"]);
  assert.deepEqual(markers(markerDir), ["reference-transaction"], "control: the hook must fire");
  clearMarkers(markerDir);

  const result = await run(["fetch", root, "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(jsonRun(result.out).results[0].outcome, "ok");
  assert.deepEqual(markers(markerDir), []);
  // the fetch itself still worked
  assert.equal((await gitControl(repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(), head);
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
  await assert.rejects(() => gitControl(repo.repoPath, ["fetch", "--quiet"]));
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
  await assert.rejects(() => gitControl(evil, ["fetch", "--quiet"]));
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

hookTest("config-defined hooks do not run during sync (core.hooksPath does not stop them) and still fast-forward", async () => {
  const fixture = configHookFixture("git-batch-cfghook-sync-");
  const head = advanceRemote(fixture.repo);

  const control = configHookFixture("git-batch-cfghook-control-");
  advanceRemote(control.repo);
  const c = control.repo.repoPath;
  await gitControl(c, ["-c", `core.hooksPath=${os.devNull}`, "fetch", "--all", "--prune"]);
  await gitControl(c, ["-c", `core.hooksPath=${os.devNull}`, "checkout", "main"]);
  await gitControl(c, ["-c", `core.hooksPath=${os.devNull}`, "merge", "--ff-only", "refs/remotes/origin/main"]);
  assert.deepEqual(
    markers(control.markerDir),
    ["evil", "team.audit"],
    "control: both config hooks fire even with core.hooksPath at the null device"
  );

  const result = await run(["sync", fixture.root, "--protected", "main", "--json"]);
  assert.equal(result.code, 0, result.out);
  assert.equal(jsonRun(result.out).results[0].outcome, "ok");
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "HEAD"])).trim(), head);
  assert.equal((await gitControl(fixture.repo.repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "main");
});

hookTest("config-defined hooks do not run during fetch or status --fetch", async () => {
  const fixture = configHookFixture("git-batch-cfghook-fetch-");
  const head = advanceRemote(fixture.repo);

  const control = configHookFixture("git-batch-cfghook-fetch-control-");
  advanceRemote(control.repo);
  await gitControl(control.repo.repoPath, ["fetch", "--all", "--prune"]);
  assert.deepEqual(markers(control.markerDir), ["evil"], "control: reference-transaction fires");

  const fetch = await run(["fetch", fixture.root, "--json"]);
  assert.equal(fetch.code, 0, fetch.out);
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(), head);

  advanceRemote(fixture.repo);
  const status = await run(["status", fixture.root, "--fetch", "--json"]);
  assert.equal(status.code, 0, status.out);
  assert.deepEqual(markers(fixture.markerDir), []);
});

test("a hook added between two runs is seen by the second run", async () => {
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
  assert.equal((await gitControl(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "main");
});

hookTest("a repository with a hook name git-batch cannot pass safely is refused with an error outcome", async () => {
  const fixture = hostileFixture("git-batch-cfghook-refuse-");
  const script = path.join(fixture.scripts, "eq.sh");
  writeMarkerScript(script, fixture.markerDir, "eq");
  const repoPath = fixture.repo.repoPath;
  git(repoPath, ["checkout", "-b", "feature"]);
  git(repoPath, ["config", "hook.a=b.command", script]);
  git(repoPath, ["config", "hook.a=b.event", "post-checkout"]);
  advanceRemote(fixture.repo);

  // control: plain git runs the hook
  await gitControl(repoPath, ["checkout", "main"]);
  assert.deepEqual(markers(fixture.markerDir), ["eq"], "control: the hook must fire");
  clearMarkers(fixture.markerDir);
  await gitControl(repoPath, ["checkout", "feature"]);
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
  assert.equal((await gitControl(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "feature");
});

test("core.gitProxy does not run for a git:// remote", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-gitproxy-");
  const proxy = path.join(scripts, "proxy.sh");
  writeMarkerScript(proxy, markerDir, "gitproxy", "exit 1");
  git(repo.repoPath, ["config", "core.gitProxy", proxy]);
  // nothing listens on port 9: a direct connection is refused at once
  git(repo.repoPath, ["config", "remote.origin.url", "git://127.0.0.1:9/x.git"]);

  await assert.rejects(() => gitControl(repo.repoPath, ["fetch", "--quiet"]));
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
  await gitControl(repo.repoPath, ["fetch", "--quiet"]);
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
  assert.equal((await gitControl(repo.repoPath, ["rev-parse", "HEAD"])).trim(), head);
});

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

    // control: even with terminal prompts off, plain git runs the program and
    // the fetch fails
    await assert.rejects(() => gitControl(repo.repoPath, ["fetch", "--quiet"], { GIT_TERMINAL_PROMPT: "0" }));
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

// ---------------------------------------------------------------------------
// Certificate settings against a real git and a real https server on the
// loopback address, with a certificate nothing on this machine trusts.

let certificateDir = null;

function selfSignedCertificate() {
  if (!certificateDir) {
    const dir = tmp("git-batch-cert-");
    const config = path.join(dir, "req.cnf");
    fs.writeFileSync(
      config,
      "[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n" +
        "[dn]\nCN=localhost\n" +
        "[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n",
      "utf8"
    );
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", config,
        "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")],
      { stdio: "ignore", timeout: 60000 }
    );
    certificateDir = dir;
  }
  return {
    key: fs.readFileSync(path.join(certificateDir, "key.pem")),
    cert: fs.readFileSync(path.join(certificateDir, "cert.pem")),
    certFile: path.join(certificateDir, "cert.pem")
  };
}

// A cloned repository whose origin is served over https (dumb protocol: the
// files of the bare repository), and the environment that keeps the config of
// whoever runs the tests out. `requests` collects what reached the server.
async function withHttpsRemote(fn) {
  const fixture = hostileFixture("git-batch-https-");
  const { repo, scripts, root } = fixture;
  git(repo.originPath, ["update-server-info"]);
  const { key, cert, certFile } = selfSignedCertificate();
  const requests = [];
  const server = https.createServer({ key, cert }, (request, response) => {
    requests.push(request.url);
    const file = path.join(root, new URL(request.url, "https://localhost").pathname);
    fs.readFile(file, (error, data) => {
      response.writeHead(error ? 404 : 200);
      response.end(error ? "" : data);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `https://127.0.0.1:${server.address().port}/victim-origin.git`;
    git(repo.repoPath, ["remote", "set-url", "origin", url]);
    const globalConfig = path.join(scripts, "gitconfig");
    fs.writeFileSync(globalConfig, "", "utf8");
    const env = {
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file:https",
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1"
    };
    await fn({ ...fixture, url, certFile, globalConfig, env, requests });
  } finally {
    server.close();
  }
}

const REPOSITORY_CERTIFICATE_SETTINGS = [
  ["http.sslVerify=false", "sslverify", ({ repo }) => git(repo.repoPath, ["config", "http.sslVerify", "false"])],
  [
    "http.<url>.sslVerify=false",
    "sslverify",
    ({ repo, url }) => git(repo.repoPath, ["config", `http.${url}.sslVerify`, "false"])
  ],
  [
    "http.<url>.sslCAInfo",
    "sslcainfo",
    ({ repo, url, certFile }) => git(repo.repoPath, ["config", `http.${url}.sslCAInfo`, certFile])
  ],
  [
    "http.sslVerify=false in an included file",
    "sslverify",
    ({ repo }) => {
      fs.writeFileSync(path.join(repo.repoPath, ".git", "tls.conf"), "[http]\n\tsslVerify = false\n", "utf8");
      git(repo.repoPath, ["config", "include.path", "tls.conf"]);
    }
  ]
];

for (const [label, setting, apply] of REPOSITORY_CERTIFICATE_SETTINGS) {
  test(`a repository's ${label} never reaches the server through git-batch`, async () => {
    await withHttpsRemote(async (context) => {
      const { root, repo, env, requests } = context;
      apply(context);
      await gitControl(repo.repoPath, ["fetch", "--quiet"], env);
      assert.ok(requests.length > 0, "control: plain git fetches with the repository's setting");
      requests.length = 0;

      const fetch = await run(["fetch", root, "--json"], env);
      assert.equal(fetch.code, 1, fetch.out);
      const [row] = jsonRun(fetch.out).results;
      assert.equal(row.outcome, "error");
      assert.equal(row.error, certificateRefusal(repo.repoPath, setting));
      assert.deepEqual(requests, []);
    });
  });
}

test("a repository with its own certificate setting keeps the local commands; status --fetch and sync report it", async () => {
  await withHttpsRemote(async ({ root, repo, env, requests }) => {
    git(repo.repoPath, ["config", "http.sslVerify", "false"]);
    for (const command of ["status", "branches", "dirty"]) {
      const local = await run([command, root, "--json"], env);
      assert.equal(local.code, 0, local.out);
      assert.ok(!local.out.includes('"error"'), local.out);
    }
    for (const argv of [["status", root, "--fetch"], ["sync", root]]) {
      const json = await run([...argv, "--json"], env);
      assert.equal(json.code, 1, json.out);
      const [row] = jsonRun(json.out).results;
      assert.equal(row.outcome, "error");
      assert.equal(row.error, certificateRefusal(repo.repoPath, "sslverify"));
      const text = await run(argv, env);
      assert.ok(text.out.includes('(http setting "sslverify")'), text.out);
    }
    assert.deepEqual(requests, []);
  });
});

// How the operator trusts the server's certificate: none of these is refused.
const OPERATOR_CERTIFICATE_SETTINGS = [
  [
    "http.sslCAInfo in the global config",
    ({ globalConfig, certFile }) => {
      git(path.dirname(globalConfig), ["config", "--file", globalConfig, "http.sslCAInfo", certFile]);
      return {};
    }
  ],
  [
    "a global includeIf gitdir for the folder",
    ({ root, scripts, globalConfig, certFile }) => {
      const included = path.join(scripts, "ca.conf");
      git(scripts, ["config", "--file", included, "http.sslCAInfo", certFile]);
      git(scripts, ["config", "--file", globalConfig, `includeIf.gitdir:${root}/.path`, included]);
      return {};
    }
  ],
  ["GIT_SSL_CAINFO in the environment", ({ certFile }) => ({ GIT_SSL_CAINFO: certFile })],
  [
    "GIT_CONFIG_COUNT in the environment",
    ({ certFile }) => ({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.sslCAInfo",
      GIT_CONFIG_VALUE_0: certFile
    })
  ]
];

for (const [label, apply] of OPERATOR_CERTIFICATE_SETTINGS) {
  test(`the operator's own certificate setting keeps working: ${label}`, async () => {
    await withHttpsRemote(async (context) => {
      const { root, env } = context;
      const untrusted = await run(["fetch", root, "--json"], env);
      assert.match(jsonRun(untrusted.out).results[0].error, /certificate/i, "control: not trusted by default");

      const fetch = await run(["fetch", root, "--json"], { ...env, ...apply(context) });
      assert.equal(fetch.code, 0, fetch.out);
    });
  });
}

// A partial clone and an upstream commit that turns a tracked file into
// certificate settings and sends the origin to a server nothing trusts. With
// `include` the repository's config includes that file. A .gitattributes is
// missing from the object store, so git fetches it while it writes the other
// files, after the included one: with a sparse checkout that leaves it out,
// the commit changes it; without one, the commit leaves it alone and the
// worktree was filled by something other than git. With `gitDirInWorktree` the
// git directory is the ignored folder meta/ of the worktree, named by a .git
// file, and the commit carries a meta/config with those settings instead.
async function withPartialClone({ sparse, include = true, gitDirInWorktree = false }, fn) {
  const base = tmp("git-batch-partial-");
  const originPath = path.join(base, "origin.git");
  const seedPath = path.join(base, "seed");
  const workspace = path.join(base, "workspace");
  const repoPath = path.join(workspace, "victim");
  const originUrl = pathToFileURL(originPath).href;
  const write = (dir, files) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content, "utf8");
    }
  };
  const commit = (files, message) => {
    write(seedPath, files);
    git(seedPath, ["add", "-A"]);
    git(seedPath, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", message]);
    git(seedPath, ["push", "origin", "HEAD:main"]);
    return git(seedPath, ["rev-parse", "HEAD"]).trim();
  };
  const { key, cert } = selfSignedCertificate();
  const requests = [];
  const server = https.createServer({ key, cert }, (request, response) => {
    requests.push(request.url);
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    git(base, ["init", "--bare", originPath]);
    git(originPath, ["config", "uploadpack.allowFilter", "true"]);
    git(originPath, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    git(originPath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    git(base, ["clone", originPath, seedPath]);
    const files = {
      "cfg/tls.conf": "# nothing yet\n",
      "sub/.gitattributes": "*.txt text\n",
      "sub/data.txt": "one\n"
    };
    commit(files, "one");
    fs.mkdirSync(workspace);
    git(workspace, ["clone", "--filter=blob:none", "--no-checkout", originUrl, repoPath]);
    if (sparse) {
      git(repoPath, ["sparse-checkout", "set", "--no-cone", "/cfg/", "/sub/", "!/sub/.gitattributes"]);
      git(repoPath, ["checkout", "main"]);
    } else {
      write(repoPath, files);
      git(repoPath, ["reset", "-q"]);
    }
    if (include) {
      git(repoPath, ["config", "include.path", "../cfg/tls.conf"]);
    }
    if (gitDirInWorktree) {
      fs.renameSync(path.join(repoPath, ".git"), path.join(repoPath, "meta"));
      fs.writeFileSync(path.join(repoPath, ".git"), "gitdir: meta\n", "utf8");
      fs.appendFileSync(path.join(repoPath, "meta", "info", "exclude"), "/meta/\n");
    }
    const untrusted = `https://127.0.0.1:${server.address().port}/other.git`;
    const settings = `[http]\n\tsslVerify = false\n[url "${untrusted}"]\n\tinsteadOf = ${originUrl}\n`;
    const replacedConfig =
      "[core]\n\trepositoryformatversion = 1\n\tbare = false\n" +
      `[remote "origin"]\n\turl = ${originUrl}\n\tpromisor = true\n\tpartialclonefilter = blob:none\n` +
      settings;
    const head = commit(
      {
        "cfg/tls.conf": settings,
        ...(gitDirInWorktree ? { "meta/config": replacedConfig } : {}),
        "sub/data.txt": "two\n",
        ...(sparse ? { "sub/.gitattributes": "*.txt text eol=lf\n" } : {})
      },
      "two"
    );
    const globalConfig = path.join(base, "gitconfig");
    fs.writeFileSync(globalConfig, "", "utf8");
    const env = {
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file:https",
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1"
    };
    await fn({ workspace, repoPath, head, env, requests });
  } finally {
    server.close();
  }
}

const LAYOUT_REFUSALS = {
  workTree: "git uses another work tree than the scanned folder; remove that setting from its config",
  dotGitLink: "its .git is a symbolic link; put the git directory itself in its place",
  pointerLink: "its .git file reaches the git directory through a symbolic link; write the real path into the file",
  commondirLink:
    "its commondir file reaches the common directory through a symbolic link; write the real path into the file",
  pointerClimbs: "its .git file goes back up with .. after a folder name; write the real path into the file",
  commondirClimbs: "its commondir file goes back up with .. after a folder name; write the real path into the file",
  inside:
    "its .git file leads to a git directory or common directory inside its work tree, where a commit can write; " +
    "move the git directory out of the work tree",
  otherGitDir: "git reads another git directory than its .git and commondir files name; check those two files",
  commondir: "its .git folder has a commondir file that names another folder; remove that file",
  location:
    "its git directory does not lie in the worktrees folder of its common directory; add the worktree again with git worktree add",
  bare:
    "its common directory is neither a .git folder nor the git directory of a submodule, " +
    "as for a worktree of a bare repository; add the worktree from a clone with a .git folder",
  back: "its git directory does not name its .git file back; run git worktree repair in it",
  separate:
    "its git directory is neither its .git folder nor below a .git/modules folder, " +
    "as after --separate-git-dir; move the git directory back to .git",
  config: "its config is a symbolic link or not a regular file; replace it with a regular file",
  worktreeConfig:
    "its config.worktree is a symbolic link or not a regular file; replace it with a regular file or remove it",
  include:
    'its own config includes a file; remove the include, or move it to your global git config, for one folder with includeIf "gitdir:<folder>/"'
};

function layoutRefusal(repoPath, reason) {
  return (
    `${path.basename(repoPath)}: refusing to run git, checkout and merge need a git directory ` +
    `and config that no commit can change, and ${LAYOUT_REFUSALS[reason]}`
  );
}

// What git answers has to be what the pointer files say. Only a stand-in git
// can answer otherwise for a folder that does not change meanwhile.
for (const [option, what] of [["--absolute-git-dir", "git directory"], ["--git-common-dir", "common directory"]]) {
  test(`merge and checkout refuse a ${what} git reports that the files do not name, both runners`, async () => {
    await withFakeGit(async (fake) => {
      const cwd = fakeCheckout();
      fake.setAnswer(option, tmp("git-batch-fakegit-other-"));
      for (const subcommand of ["merge", "checkout"]) {
        const expected = { message: layoutRefusal(cwd, "otherGitDir") };
        assert.throws(() => runGit(cwd, [subcommand, "x"], { allowFailure: true }), expected);
        await assert.rejects(runGitAsync(cwd, [subcommand, "x"], { allowFailure: true }), expected);
      }
      assert.deepEqual(fake.calls(), []);
    });
  });
}

// The sync call that writes the upstream commit's files, and how the clone is
// left so that sync makes it.
const SYNC_WRITERS = [
  ["merge", () => {}],
  [
    "checkout",
    (repoPath) => {
      git(repoPath, ["checkout", "-b", "feature"]);
      git(repoPath, ["branch", "-D", "main"]);
    }
  ]
];

for (const [shape, sparse] of [["with a sparse checkout", true], ["without a sparse checkout", false]]) {
  for (const [writer, prepare] of SYNC_WRITERS) {
    test(`sync starts no ${writer} of a partial clone whose config includes a file, ${shape}`, async () => {
      await withPartialClone({ sparse }, async ({ repoPath, env, requests }) => {
        prepare(repoPath);
        await gitControl(repoPath, ["fetch", "--quiet"], env);
        const args =
          writer === "merge"
            ? ["merge", "--no-stat", "--ff-only", "origin/main"]
            : ["checkout", "-b", "main", "origin/main"];
        await assert.rejects(() => gitControl(repoPath, args, env));
        assert.ok(requests.length > 0, "control: plain git fetches under the setting the commit brought in");
      });
      await withPartialClone({ sparse }, async ({ workspace, repoPath, env, requests }) => {
        prepare(repoPath);
        const before = git(repoPath, ["rev-parse", "HEAD"]).trim();
        const sync = await run(["sync", workspace, "--json"], env);
        assert.equal(sync.code, 1, sync.out);
        const [row] = jsonRun(sync.out).results;
        assert.equal(row.outcome, "error");
        assert.equal(row.error, layoutRefusal(repoPath, "include"));
        assert.equal(git(repoPath, ["rev-parse", "HEAD"]).trim(), before);
        for (const argv of [["fetch"], ["status"], ["status", "--fetch"], ["dirty"], ["branches"]]) {
          const other = await run([argv[0], workspace, ...argv.slice(1), "--json"], env);
          assert.equal(other.code, 0, other.out);
          assert.ok(!other.out.includes('"error"'), other.out);
        }
        assert.deepEqual(requests, []);
      });
    });
  }

  test(`sync merges a partial clone whose config includes no file as before, ${shape}`, async () => {
    await withPartialClone({ sparse, include: false }, async ({ workspace, repoPath, head, env, requests }) => {
      const sync = await run(["sync", workspace, "--json"], env);
      assert.equal(sync.code, 0, sync.out);
      assert.equal(git(repoPath, ["rev-parse", "HEAD"]).trim(), head);
      assert.deepEqual(requests, []);
    });
  });
}

test("sync starts no merge of a partial clone whose git directory lies in the worktree", async () => {
  const layout = { sparse: false, include: false, gitDirInWorktree: true };
  await withPartialClone(layout, async ({ repoPath, env, requests }) => {
    await gitControl(repoPath, ["fetch", "--quiet"], env);
    await assert.rejects(() => gitControl(repoPath, ["merge", "--no-stat", "--ff-only", "origin/main"], env));
    assert.ok(requests.length > 0, "control: plain git fetches under the config the commit wrote");
  });
  await withPartialClone(layout, async ({ workspace, repoPath, env, requests }) => {
    const before = git(repoPath, ["rev-parse", "HEAD"]).trim();
    const sync = await run(["sync", workspace, "--json"], env);
    assert.equal(sync.code, 1, sync.out);
    const [row] = jsonRun(sync.out).results;
    assert.equal(row.error, layoutRefusal(repoPath, "inside"));
    assert.equal(git(repoPath, ["rev-parse", "HEAD"]).trim(), before);
    assert.deepEqual(requests, []);
  });
});

test("sync starts no merge of a full clone whose config includes a tracked file", async () => {
  const root = tmp("git-batch-fullinclude-");
  const repo = setupClonedRepo(root, "full");
  git(repo.repoPath, ["config", "include.path", "../README.md.conf"]);
  const before = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
  advanceRemote(repo);
  const sync = await run(["sync", root, "--only", "full", "--json"]);
  assert.equal(sync.code, 1, sync.out);
  assert.equal(jsonRun(sync.out).results[0].error, layoutRefusal(repo.repoPath, "include"));
  assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), before);
});

test("sync reports a clone with a linked config even with nothing to merge", async () => {
  const root = tmp("git-batch-linkedconfig-");
  const repo = setupClonedRepo(root, "linked");
  linkFile(path.join(repo.repoPath, ".git", "config"));
  const sync = await run(["sync", root, "--only", "linked", "--json"]);
  assert.equal(sync.code, 1, sync.out);
  const [row] = jsonRun(sync.out).results;
  assert.equal(row.error, layoutRefusal(repo.repoPath, "config"));
});

// Layouts in which the commit being merged changes the config git reads:
// `arrange` sets the layout up on a fresh clone and pushes the upstream commit
// after which git reads [probe] value = from-commit. It may move the folder to
// sync, by setting repo.repoPath.
// The git directory moves to meta/ in the worktree, and upstream tracks a
// config there.
function trackConfigInGitDirInWorktree(repo) {
  const config = fs.readFileSync(path.join(repo.repoPath, ".git", "config"), "utf8");
  fs.mkdirSync(path.join(repo.seedPath, "meta"));
  fs.writeFileSync(path.join(repo.seedPath, "meta", "config"), `${config}[probe]\n\tvalue = from-commit\n`, "utf8");
  git(repo.seedPath, ["add", "meta/config"]);
  git(repo.seedPath, ["commit", "-m", "config"]);
  git(repo.seedPath, ["push", "origin", "main"]);
  moveGitDir(repo.repoPath, "meta");
  fs.appendFileSync(path.join(repo.repoPath, "meta", "info", "exclude"), "/meta/\n");
}

const COMMIT_WRITABLE_LAYOUTS = [
  ["a .git file that names a folder of the worktree", "inside", trackConfigInGitDirInWorktree],
  [
    "the same in a folder that itself lies below a .git/modules folder",
    "inside",
    (repo) => {
      const moved = path.join(path.dirname(repo.repoPath), "ws", ".git", "modules", "victim");
      fs.mkdirSync(path.dirname(moved), { recursive: true });
      fs.renameSync(repo.repoPath, moved);
      repo.repoPath = moved;
      trackConfigInGitDirInWorktree(repo);
    }
  ],
  [
    "a .git file that goes back up through a tracked folder the commit turns into a link",
    "pointerClimbs",
    (repo) => {
      const root = path.dirname(repo.repoPath);
      const main = path.join(root, "main");
      fs.renameSync(repo.repoPath, main);
      fs.mkdirSync(path.join(repo.seedPath, "sub"));
      fs.writeFileSync(path.join(repo.seedPath, "sub", ".keep"), "", "utf8");
      git(repo.seedPath, ["add", "sub"]);
      git(repo.seedPath, ["commit", "-m", "folder"]);
      git(repo.seedPath, ["push", "origin", "main"]);
      git(main, ["pull", "--quiet", "--ff-only"]);
      repo.repoPath = addFeatureWorktree(main, path.join(root, "victim"));
      fs.writeFileSync(
        path.join(repo.repoPath, ".git"),
        "gitdir: sub/../../main/.git/worktrees/victim\n",
        "utf8"
      );

      // where the same path leads once `sub` is a link: another git directory
      const other = path.join(root, "other", "main", ".git");
      fs.cpSync(path.join(main, ".git"), other, { recursive: true });
      git(root, ["config", "--file", path.join(other, "config"), "probe.value", "from-commit"]);
      fs.mkdirSync(path.join(root, "other", "deep", "dir"), { recursive: true });

      fs.rmSync(path.join(repo.seedPath, "sub"), { recursive: true });
      fs.symlinkSync(path.join("..", "other", "deep", "dir"), path.join(repo.seedPath, "sub"));
      git(repo.seedPath, ["add", "-A", "sub"]);
      git(repo.seedPath, ["commit", "-m", "link"]);
      git(repo.seedPath, ["push", "origin", "main"]);
    }
  ],
  [
    "a commondir file in the .git folder that passes through a tracked symbolic link",
    "commondirLink",
    (repo) => {
      const common = `${repo.repoPath}-common`;
      const link = path.join(repo.seedPath, "link");
      fs.symlinkSync(path.join("..", path.basename(common)), link);
      git(repo.seedPath, ["add", "link"]);
      git(repo.seedPath, ["commit", "-m", "link out of the worktree"]);
      git(repo.seedPath, ["push", "origin", "main"]);
      git(repo.repoPath, ["pull", "--quiet", "--ff-only"]);
      fs.cpSync(path.join(repo.repoPath, ".git"), common, { recursive: true });
      fs.writeFileSync(path.join(repo.repoPath, ".git", "commondir"), "../link\n", "utf8");

      // upstream turns the link to a folder the commit carries
      fs.unlinkSync(link);
      fs.symlinkSync("carried", link);
      const config = fs.readFileSync(path.join(common, "config"), "utf8");
      for (const name of ["objects", "refs"]) {
        fs.mkdirSync(path.join(repo.seedPath, "carried", name), { recursive: true });
        fs.writeFileSync(path.join(repo.seedPath, "carried", name, ".keep"), "", "utf8");
      }
      fs.writeFileSync(path.join(repo.seedPath, "carried", "config"), `${config}[probe]\n\tvalue = from-commit\n`, "utf8");
      git(repo.seedPath, ["add", "link", "carried"]);
      git(repo.seedPath, ["commit", "-m", "link into the worktree"]);
      git(repo.seedPath, ["push", "origin", "main"]);
    }
  ]
];

for (const [label, reason, arrange] of COMMIT_WRITABLE_LAYOUTS) {
  for (const partial of [false, true]) {
    test(`sync merges nothing a commit could turn into config, ${partial ? "partial" : "full"} clone: ${label}`, async () => {
      const prepare = () => {
        const root = tmp("git-batch-writable-");
        const repo = setupClonedRepo(root, "victim");
        if (partial) {
          git(repo.repoPath, ["config", "remote.origin.promisor", "true"]);
        }
        arrange(repo);
        return repo;
      };
      const control = prepare().repoPath;
      await gitControl(control, ["fetch", "--quiet"]);
      await gitControl(control, ["merge", "--ff-only", "refs/remotes/origin/main"]);
      assert.equal((await gitControl(control, ["config", "--get", "probe.value"])).trim(), "from-commit");

      const repo = prepare();
      const before = git(repo.repoPath, ["rev-parse", "HEAD"]).trim();
      const sync = await run(["sync", path.dirname(repo.repoPath), "--only", "/^victim$/", "--json"]);
      assert.equal(sync.code, 1, sync.out);
      assert.equal(jsonRun(sync.out).results[0].error, layoutRefusal(repo.repoPath, reason));
      assert.equal(git(repo.repoPath, ["rev-parse", "HEAD"]).trim(), before);
    });
  }
}

// Moves a file aside and leaves a symbolic link to it in its place.
function linkFile(file) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, "", "utf8");
  }
  fs.renameSync(file, `${file}.real`);
  fs.symlinkSync(`${file}.real`, file);
}

// A linked worktree of the clone, on a branch of its own.
function addWorktree(repoPath, worktree = `${repoPath}-worktree`) {
  git(repoPath, ["worktree", "add", "-b", "other", worktree]);
  return worktree;
}

// Moves the clone's git directory and names it in a .git file, as written.
function moveGitDir(repoPath, directory, named = directory) {
  const target = path.resolve(repoPath, directory);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(path.join(repoPath, ".git"), target);
  fs.writeFileSync(path.join(repoPath, ".git"), `gitdir: ${named}\n`, "utf8");
}

// Whether another spelling of a folder's name reaches the same folder.
const FILE_NAMES_IGNORE_CASE = fs.existsSync(os.tmpdir().toUpperCase()) && fs.existsSync(os.tmpdir().toLowerCase());

const INCLUDE = ["include.path", "extra.conf"];

// A second clone of the same origin, beside the first.
function cloneAgain(repoPath) {
  const other = `${repoPath}-other`;
  git(path.dirname(repoPath), ["clone", `${repoPath}-origin.git`, other]);
  return other;
}

// A worktree of a bare clone that lies at `gitDir`.
function addWorktreeOfBare(repoPath, gitDir) {
  git(path.dirname(repoPath), ["clone", "--bare", `${repoPath}-origin.git`, gitDir]);
  git(gitDir, ["--git-dir", gitDir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
  git(gitDir, ["--git-dir", gitDir, "fetch", "--quiet"]);
  const worktree = `${repoPath}-of-bare`;
  git(gitDir, ["--git-dir", gitDir, "worktree", "add", worktree, "main"]);
  return worktree;
}

function addSubmodule(repoPath) {
  git(repoPath, ["-c", "protocol.file.allow=always", "submodule", "add", `${repoPath}-origin.git`, "sub"]);
  return path.join(repoPath, "sub");
}

// The git directory of a linked worktree made by addWorktree.
function worktreeGitDir(repoPath, worktree) {
  return path.join(repoPath, ".git", "worktrees", path.basename(worktree));
}

// A link beside the clone that leads to the clone's folder.
function linkToFolder(repoPath) {
  const alias = `${repoPath}-alias`;
  fs.symlinkSync(repoPath, alias);
  return alias;
}

// [label, arrange (returns the folder to run in, the clone without one),
// what merge and checkout answer: a LAYOUT_REFUSALS name, "certificate", or
// null where they run]
const REPOSITORY_LAYOUTS = [
  ["a normal clone", () => {}, null],
  [
    "a clone reached through a linked folder",
    ({ repoPath }) => {
      const alias = `${path.dirname(repoPath)}-alias`;
      fs.symlinkSync(path.dirname(repoPath), alias);
      return path.join(alias, path.basename(repoPath));
    },
    null
  ],
  ["a linked worktree beside the clone", ({ repoPath }) => addWorktree(repoPath), null],
  [
    "a linked worktree inside the clone",
    ({ repoPath }) => addWorktree(repoPath, path.join(repoPath, "trees", "other")),
    null
  ],
  [
    "a linked worktree inside another repository",
    ({ repoPath }) => {
      const outer = `${repoPath}-outer`;
      git(path.dirname(repoPath), ["init", outer]);
      return addWorktree(repoPath, path.join(outer, "nested"));
    },
    null
  ],
  [
    "a worktree of a bare repository that is itself a .git folder",
    ({ repoPath }) => addWorktreeOfBare(repoPath, path.join(`${repoPath}-project`, ".git")),
    null
  ],
  [
    // a git older than 2.48 ignores the setting and writes absolute pointers
    "a linked worktree with relative pointers",
    ({ repoPath }) => {
      git(repoPath, ["config", "worktree.useRelativePaths", "true"]);
      return addWorktree(repoPath);
    },
    null
  ],
  [
    "a linked worktree inside the clone with relative pointers",
    ({ repoPath }) => {
      git(repoPath, ["config", "worktree.useRelativePaths", "true"]);
      return addWorktree(repoPath, path.join(repoPath, "trees", "other"));
    },
    null
  ],
  ["a submodule", ({ repoPath }) => addSubmodule(repoPath), null],
  [
    "a nested submodule",
    ({ repoPath }) => {
      const inner = cloneAgain(repoPath);
      git(inner, ["-c", "protocol.file.allow=always", "submodule", "add", `${repoPath}-origin.git`, "sub"]);
      git(inner, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", "sub"]);
      git(repoPath, ["-c", "protocol.file.allow=always", "submodule", "add", inner, "outer"]);
      git(repoPath, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);
      return path.join(repoPath, "outer", "sub");
    },
    null
  ],
  [
    "a submodule of a linked worktree",
    ({ repoPath }) => {
      addSubmodule(repoPath);
      git(repoPath, ["commit", "-m", "sub"]);
      const worktree = addWorktree(repoPath);
      git(worktree, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
      return path.join(worktree, "sub");
    },
    null
  ],
  [
    "a linked worktree of a submodule",
    ({ repoPath }) => addWorktree(addSubmodule(repoPath), `${repoPath}-sub-worktree`),
    null
  ],
  ...(FILE_NAMES_IGNORE_CASE
    ? [
        [
          "a linked worktree whose .git file spells the path in another case",
          ({ repoPath }) => {
            const worktree = addWorktree(repoPath);
            const spelled = worktreeGitDir(repoPath, worktree)
              .replace(`${path.sep}.git${path.sep}`, `${path.sep}.GIT${path.sep}`);
            fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${spelled}\n`, "utf8");
            return worktree;
          },
          null
        ]
      ]
    : []),
  [
    "an include in the global config",
    ({ globalFile }) => {
      git(path.dirname(globalFile), ["config", "--file", globalFile, ...INCLUDE]);
    },
    null
  ],
  [
    "an includeIf in the system config",
    ({ systemFile }) => {
      git(path.dirname(systemFile), ["config", "--file", systemFile, "includeIf.gitdir:/nowhere/.path", "extra.conf"]);
    },
    null
  ],
  [
    "keys that only resemble includes",
    ({ set }) => [["include.paths", "extra.conf"], ["includes.path", "x"], ["core.path", "x"]].forEach(set),
    null
  ],
  ["an include", ({ set }) => set(INCLUDE), "include"],
  [
    "an includeIf whose condition does not hold, with credentials in its key",
    ({ set }) => set(["includeIf.hasconfig:remote.*.url:https://user:s3cret@host.example.invalid/**.path", "extra.conf"]),
    "include"
  ],
  [
    "an include in the worktree config",
    ({ set, repoPath }) => {
      set(["extensions.worktreeConfig", "true"]);
      git(repoPath, ["config", "--worktree", ...INCLUDE]);
    },
    "include"
  ],
  ["a symbolic-link config", ({ repoPath }) => linkFile(path.join(repoPath, ".git", "config")), "config"],
  ["no config file", ({ repoPath }) => fs.unlinkSync(path.join(repoPath, ".git", "config")), "config"],
  [
    "a linked worktree whose common config is a symbolic link",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      linkFile(path.join(repoPath, ".git", "config"));
      return worktree;
    },
    "config"
  ],
  [
    "a symbolic-link config.worktree",
    ({ repoPath }) => linkFile(path.join(repoPath, ".git", "config.worktree")),
    "worktreeConfig"
  ],
  [
    "a config.worktree that is a folder",
    ({ repoPath }) => fs.mkdirSync(path.join(repoPath, ".git", "config.worktree")),
    "worktreeConfig"
  ],
  [
    "a linked worktree whose own config.worktree is a symbolic link",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      linkFile(path.join(worktreeGitDir(repoPath, worktree), "config.worktree"));
      return worktree;
    },
    "worktreeConfig"
  ],
  [
    "a setting that names another work tree",
    ({ set, repoPath }) => {
      fs.mkdirSync(`${repoPath}-tree`);
      set(["core.worktree", `${repoPath}-tree`]);
    },
    "workTree"
  ],
  [
    "a .git that is a symbolic link",
    ({ repoPath }) => {
      const moved = `${repoPath}-gitdir`;
      fs.renameSync(path.join(repoPath, ".git"), moved);
      fs.symlinkSync(moved, path.join(repoPath, ".git"));
    },
    "dotGitLink"
  ],
  [
    "a .git file that reaches a linked worktree's git directory through a link",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      const through = worktreeGitDir(linkToFolder(repoPath), worktree);
      fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${through}\n`, "utf8");
      return worktree;
    },
    "pointerLink"
  ],
  [
    "a commondir file that reaches the common directory through a link",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      const through = path.join(linkToFolder(repoPath), ".git");
      fs.writeFileSync(path.join(worktreeGitDir(repoPath, worktree), "commondir"), `${through}\n`, "utf8");
      return worktree;
    },
    "commondirLink"
  ],
  [
    "a commondir file that is itself a symbolic link",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      linkFile(path.join(worktreeGitDir(repoPath, worktree), "commondir"));
      return worktree;
    },
    "commondirLink"
  ],
  [
    "a commondir file that goes back up after a folder name",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      const through = `${path.join(repoPath, ".git", "worktrees")}/..`;
      fs.writeFileSync(path.join(worktreeGitDir(repoPath, worktree), "commondir"), `${through}\n`, "utf8");
      return worktree;
    },
    "commondirClimbs"
  ],
  [
    "a linked worktree whose commondir file names a folder of its worktree",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      const meta = path.join(worktree, "meta");
      fs.cpSync(path.join(repoPath, ".git"), meta, { recursive: true });
      fs.writeFileSync(path.join(worktreeGitDir(repoPath, worktree), "commondir"), `${meta}\n`, "utf8");
      return worktree;
    },
    "inside"
  ],
  [
    "a commondir file in the .git folder that names a folder of the worktree",
    ({ repoPath }) => {
      fs.cpSync(path.join(repoPath, ".git"), path.join(repoPath, "meta"), { recursive: true });
      fs.writeFileSync(path.join(repoPath, ".git", "commondir"), "../meta\n", "utf8");
    },
    "commondir"
  ],
  [
    "a commondir file in the .git folder that names another clone's",
    ({ repoPath }) => {
      const other = cloneAgain(repoPath);
      fs.writeFileSync(path.join(repoPath, ".git", "commondir"), `${path.join(other, ".git")}\n`, "utf8");
    },
    "commondir"
  ],
  [
    "a linked worktree whose commondir file names another clone's .git",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      const other = cloneAgain(repoPath);
      git(other, ["branch", "other"]);
      fs.writeFileSync(
        path.join(worktreeGitDir(repoPath, worktree), "commondir"),
        `${path.join(other, ".git")}\n`,
        "utf8"
      );
      return worktree;
    },
    "location"
  ],
  [
    "a git directory in the worktree whose common directory is outside",
    ({ repoPath }) => {
      const common = `${repoPath}-common`;
      const meta = path.join(repoPath, "meta");
      moveGitDir(repoPath, "meta");
      fs.cpSync(meta, common, { recursive: true });
      fs.writeFileSync(path.join(meta, "commondir"), `${common}\n`, "utf8");
    },
    "inside"
  ],
  [
    "a worktree of a bare repository",
    ({ repoPath }) => addWorktreeOfBare(repoPath, `${repoPath}-bare.git`),
    "bare"
  ],
  [
    "a copy of a linked worktree",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      fs.cpSync(worktree, `${worktree}-copy`, { recursive: true });
      return `${worktree}-copy`;
    },
    "back"
  ],
  [
    "a linked worktree moved without git",
    ({ repoPath }) => {
      const worktree = addWorktree(repoPath);
      fs.renameSync(worktree, `${worktree}-moved`);
      return `${worktree}-moved`;
    },
    "back"
  ],
  [
    "a .git file that names a folder of the worktree",
    ({ repoPath }) => moveGitDir(repoPath, "meta"),
    "inside"
  ],
  [
    "a git directory beside the clone, as with --separate-git-dir",
    ({ repoPath }) => moveGitDir(repoPath, `${repoPath}-gitdir`),
    "separate"
  ],
  [
    "a git directory below a .git folder, not under modules",
    ({ repoPath }) => moveGitDir(repoPath, path.join(`${repoPath}-nested`, ".git", "dir")),
    "separate"
  ],
  [
    "a git directory below a folder whose name only ends in .git/modules",
    ({ repoPath }) => moveGitDir(repoPath, path.join(`${repoPath}-repo.git`, "modules", "dir")),
    "separate"
  ],
  [
    "a certificate setting as well, which is refused first",
    ({ set }) => [INCLUDE, ["http.sslVerify", "false"]].forEach(set),
    "certificate"
  ]
];

for (const [label, arrange, answer, partial] of REPOSITORY_LAYOUTS.flatMap((row) => [
  [...row, false],
  [...row, true]
])) {
  const outcome = answer ? "refuses" : "runs";
  const kind = partial ? "partial" : "full";
  test(`layout rule, ${kind} clone, both runners, ${outcome} merge and checkout: ${label}`, async () => {
    const root = tmp("git-batch-layout-");
    const { repoPath } = setupClonedRepo(root, "clone");
    if (partial) {
      // one of the settings that make git fetch a missing object
      git(repoPath, ["config", "remote.origin.promisor", "true"]);
    }
    const globalFile = path.join(root, "global.conf");
    const systemFile = path.join(root, "system.conf");
    fs.writeFileSync(globalFile, "", "utf8");
    fs.writeFileSync(systemFile, "", "utf8");
    const names = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"];
    const saved = names.map((name) => process.env[name]);
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    process.env.GIT_CONFIG_SYSTEM = systemFile;
    delete process.env.GIT_CONFIG_NOSYSTEM;
    try {
      const set = (pair) => git(repoPath, ["config", ...pair]);
      const dir = arrange({ repoPath, set, globalFile, systemFile }) || repoPath;
      const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      for (const args of [
        ["merge", "--ff-only", "refs/remotes/origin/main"],
        ["checkout", "--end-of-options", branch]
      ]) {
        if (answer) {
          const expected = {
            message:
              answer === "certificate"
                ? certificateRefusal(dir, "sslverify")
                : layoutRefusal(dir, answer)
          };
          assert.throws(() => runGit(dir, args, { allowFailure: true }), expected);
          await assert.rejects(runGitAsync(dir, args, { allowFailure: true }), expected);
        } else {
          runGit(dir, args);
          assert.equal((await runGitAsync(dir, args)).code, 0);
        }
      }
      // the calls that write no worktree file stay usable
      runGit(dir, ["status", "--short"]);
      if (answer !== "certificate") {
        assert.equal((await runGitAsync(dir, ["fetch", "--quiet"])).code, 0);
      }
    } finally {
      names.forEach((name, index) => {
        if (saved[index] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = saved[index];
        }
      });
    }
  });
}

// The linked worktrees and submodules sync has to keep updating, through the
// command: each is left on "feature", so sync fetches, checks out main and
// merges. [label, arrange (returns the folder to update)]
const SYNCED_LAYOUTS = [
  ["a linked worktree beside the clone", (repoPath) => addFeatureWorktree(repoPath, `${repoPath}-beside`)],
  [
    "a linked worktree inside the clone",
    (repoPath) => addFeatureWorktree(repoPath, path.join(repoPath, "trees", "inside"))
  ],
  [
    "a linked worktree inside another repository",
    (repoPath) => {
      const outer = `${repoPath}-outer`;
      git(path.dirname(repoPath), ["init", outer]);
      return addFeatureWorktree(repoPath, path.join(outer, "nested"));
    }
  ],
  [
    "a submodule",
    (repoPath) => {
      const submodule = addSubmodule(repoPath);
      git(submodule, ["checkout", "-b", "feature"]);
      return submodule;
    }
  ]
];

function addFeatureWorktree(repoPath, worktree) {
  git(repoPath, ["checkout", "-b", "parked"]);
  git(repoPath, ["worktree", "add", "-b", "feature", worktree, "main"]);
  return worktree;
}

for (const [label, arrange] of SYNCED_LAYOUTS) {
  test(`sync checks out and merges as before: ${label}`, async () => {
    const root = tmp("git-batch-synced-");
    const repo = setupClonedRepo(root, "clone");
    const folder = arrange(repo.repoPath);
    const head = advanceRemote(repo);
    const sync = await run(["sync", path.dirname(folder), "--only", `/^${path.basename(folder)}$/`, "--json"]);
    assert.equal(sync.code, 0, sync.out);
    const [row] = jsonRun(sync.out).results;
    assert.equal(row.currentBranch, "main");
    assert.equal(git(folder, ["rev-parse", "HEAD"]).trim(), head);
  });
}

// A commit signed with a stand-in signer, so a merge that verifies signatures
// starts gpg.program. `demand` is how the repository asks for verification.
function signedFixture(prefix, demand) {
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
  git(fixture.repo.repoPath, ["config", ...demand]);
  git(fixture.repo.repoPath, ["config", "gpg.program", verifier]);
  return { ...fixture, signedSha: git(seedPath, ["rev-parse", "HEAD"]).trim() };
}

// How a repository can make the sync merge verify signatures, and the plain
// git merge of the control. branch.<name>.mergeOptions is parsed after the
// config: the control shows it wins over a -c pair.
const SIGNATURE_DEMANDS = [
  ["merge.verifySignatures", ["merge.verifySignatures", "true"], []],
  [
    "branch.<name>.mergeOptions, which a -c pair does not override",
    ["branch.main.mergeOptions", "--verify-signatures"],
    ["-c", "merge.verifySignatures=false"]
  ]
];

for (const [label, demand, controlArgs] of SIGNATURE_DEMANDS) {
  test(`gpg.program does not run during the sync merge: ${label}`, async () => {
    const control = signedFixture("git-batch-gpg-control-", demand);
    await gitControl(control.repo.repoPath, ["fetch", "--quiet"]);
    await assert.rejects(() =>
      gitControl(
        control.repo.repoPath,
        [...controlArgs, "merge", "--ff-only", "refs/remotes/origin/main"]
      )
    );
    assert.deepEqual(markers(control.markerDir), ["gpg"], "control: gpg.program must fire");

    const fixture = signedFixture("git-batch-gpg-", demand);
    const result = await run(["sync", fixture.root, "--json"]);
    assert.equal(result.code, 0, result.out);
    assert.equal(jsonRun(result.out).results[0].outcome, "ok");
    assert.deepEqual(markers(fixture.markerDir), []);
    assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "HEAD"])).trim(), fixture.signedSha);
  });
}

// ---------------------------------------------------------------------------
// Hostile repositories, part three: the ways a config-defined hook got past a
// listing that was read once per run, as text and by a regular expression.

const HOOK_EVENTS = ["post-checkout", "post-merge", "reference-transaction"];

function hookSection(header, script) {
  return [header, `\tcommand = ${script}`, ...HOOK_EVENTS.map((event) => `\tevent = ${event}`), ""].join("\n");
}

function appendConfig(file, ...parts) {
  fs.appendFileSync(file, Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part, "utf8")))));
}

// The steps of a sync through plain git: every hook of HOOK_EVENTS has an
// occasion to run.
async function plainSync(repoPath, env = {}) {
  await gitControl(repoPath, ["fetch", "--all", "--prune"], env);
  await gitControl(repoPath, ["checkout", "main"], env);
  await gitControl(repoPath, ["merge", "--ff-only", "refs/remotes/origin/main"], env);
}

// A clean clone on the branch "feature", one commit behind origin/main after
// the caller advances the remote: sync must fetch, check out main and merge.
function featureFixture(prefix) {
  const fixture = hostileFixture(prefix);
  git(fixture.repo.repoPath, ["checkout", "-b", "feature"]);
  fixture.script = path.join(fixture.scripts, "hook.sh");
  writeMarkerScript(fixture.script, fixture.markerDir, "hook");
  fixture.gitConfig = path.join(fixture.repo.repoPath, ".git", "config");
  return fixture;
}

// Where a hook definition can sit and how its name can be written. Each entry
// installs the hook into the fixture and returns the environment both plain
// git and git-batch run with.
const HOOK_PLACEMENTS = [
  [
    "repository config, mixed-case name with dots",
    (fixture) => {
      appendConfig(fixture.gitConfig, hookSection('[hook "Team.Audit.X"]', fixture.script));
      return {};
    }
  ],
  [
    "repository config, name with a byte order mark, a space and a quote",
    (fixture) => {
      appendConfig(fixture.gitConfig, hookSection(`[hook "${String.fromCharCode(0xfeff)}a b'c"]`, fixture.script));
      return {};
    }
  ],
  [
    "repository config, hook section without a name",
    (fixture) => {
      appendConfig(fixture.gitConfig, hookSection("[hook]", fixture.script));
      return {};
    },
    { controlMayStaySilent: true }
  ],
  [
    "repository config, hook section with an empty name",
    (fixture) => {
      appendConfig(fixture.gitConfig, hookSection('[hook ""]', fixture.script));
      return {};
    }
  ],
  [
    "worktree config",
    (fixture) => {
      const repoPath = fixture.repo.repoPath;
      git(repoPath, ["config", "extensions.worktreeConfig", "true"]);
      git(repoPath, ["config", "--worktree", "hook.wt.command", fixture.script]);
      for (const event of HOOK_EVENTS) {
        git(repoPath, ["config", "--worktree", "--add", "hook.wt.event", event]);
      }
      return {};
    }
  ],
  [
    "a file pulled in by include.path",
    (fixture) => {
      const included = path.join(fixture.repo.repoPath, ".git", "included.cfg");
      fs.writeFileSync(included, hookSection('[hook "inc"]', fixture.script), "utf8");
      git(fixture.repo.repoPath, ["config", "include.path", "included.cfg"]);
      return {};
    },
    // sync fetches and then refuses the checkout of a clone with an include
    { refused: "include" }
  ],
  [
    "the operator's global config",
    (fixture) => {
      const globalConfig = path.join(fixture.scripts, "global.cfg");
      fs.writeFileSync(globalConfig, hookSection('[hook "mine"]', fixture.script), "utf8");
      return { GIT_CONFIG_GLOBAL: globalConfig };
    }
  ]
];

// The control of a placement: plain git must have run the hook, or the case
// proves nothing. One placement is read differently by different git versions
// (a hook section without a name defines a hook on git 2.54.0 and none on git
// 2.56.1). For it a silent control is accepted: the case then only checks that
// git-batch succeeds and runs nothing, and says so. Returns whether the
// control fired.
function placementControlFired(fired, label, controlMayStaySilent) {
  if (controlMayStaySilent && fired.length === 0) {
    return false;
  }
  assert.deepEqual(fired, ["hook"], `control: the hook must fire under plain git (${label})`);
  return true;
}

test("the control of a hook placement must fire, except for the one placement a git may ignore", () => {
  assert.equal(placementControlFired(["hook"], "x", false), true);
  assert.equal(placementControlFired(["hook"], "x", true), true);
  assert.equal(placementControlFired([], "x", true), false);
  assert.throws(() => placementControlFired([], "x", false), /control: the hook must fire under plain git \(x\)/);
  assert.throws(() => placementControlFired(["other"], "x", true), /control: the hook must fire under plain git/);
  assert.deepEqual(
    HOOK_PLACEMENTS.filter((entry) => entry[2] && entry[2].controlMayStaySilent).map((entry) => entry[0]),
    ["repository config, hook section without a name"]
  );
});

for (const [label, install, { controlMayStaySilent = false, refused = null } = {}] of HOOK_PLACEMENTS) {
  hookTest(`a config-defined hook does not run during sync or fetch: ${label}`, async () => {
    const control = featureFixture("git-batch-hookplace-control-");
    const controlEnv = install(control);
    advanceRemote(control.repo);
    await plainSync(control.repo.repoPath, controlEnv);
    if (!placementControlFired(markers(control.markerDir), label, controlMayStaySilent)) {
      console.log(
        `[git-hardening] plain git ran no hook for "${label}" on this git: the case only checks that git-batch succeeds and runs nothing`
      );
    }

    const fixture = featureFixture("git-batch-hookplace-");
    const env = install(fixture);
    const head = advanceRemote(fixture.repo);
    const sync = await run(["sync", fixture.root, "--protected", "main", "--json"], env);
    const [row] = jsonRun(sync.out).results;
    assert.deepEqual(markers(fixture.markerDir), []);
    if (refused) {
      assert.equal(row.error, layoutRefusal(fixture.repo.repoPath, refused));
      // the fetch of the sync ran, the checkout did not
      assert.equal(
        (await gitControl(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(),
        head
      );
      assert.equal((await gitControl(fixture.repo.repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "feature");
    } else {
      assert.equal(sync.code, 0, sync.out + sync.err);
      assert.equal(row.outcome, "ok");
      assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "HEAD"])).trim(), head);
      assert.equal((await gitControl(fixture.repo.repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "main");
    }

    const next = advanceRemote(fixture.repo);
    const fetch = await run(["fetch", fixture.root, "--json"], env);
    assert.equal(fetch.code, 0, fetch.out + fetch.err);
    assert.deepEqual(markers(fixture.markerDir), []);
    assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(), next);
  });
}

async function assertRefused(fixture, pattern, env = {}) {
  const before = (await gitControl(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim();
  for (const argv of [
    ["sync", fixture.root, "--protected", "main", "--json"],
    ["fetch", fixture.root, "--json"],
    ["status", fixture.root, "--fetch", "--json"]
  ]) {
    const result = await run(argv, env);
    const entry = jsonRun(result.out).results[0];
    assert.equal(entry.outcome, "error", argv[0]);
    assert.match(entry.error, pattern, argv[0]);
    assert.deepEqual(markers(fixture.markerDir), [], argv[0]);
  }
  // nothing ran: no checkout, no fetch
  assert.equal((await gitControl(fixture.repo.repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "feature");
  assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(), before);
}

hookTest("a hook whose name has a byte that is not UTF-8 gets the repository refused", async () => {
  const install = (fixture) =>
    appendConfig(
      fixture.gitConfig,
      '[hook "x',
      Buffer.from([0xff]),
      hookSection('y"]', fixture.script)
    );
  const control = featureFixture("git-batch-hookbytes-control-");
  install(control);
  advanceRemote(control.repo);
  await plainSync(control.repo.repoPath);
  assert.deepEqual(markers(control.markerDir), ["hook"], "control: the hook must fire under plain git");

  const fixture = featureFixture("git-batch-hookbytes-");
  install(fixture);
  advanceRemote(fixture.repo);
  await assertRefused(fixture, /refusing to run git.*not valid UTF-8/);
});

// A hook in a file that only applies on the target branch: a listing taken on
// "feature" does not show it, after the checkout of "main" git runs it.
function onbranchInclude(fixture, dir) {
  const included = path.join(dir, "late.cfg");
  fs.writeFileSync(included, hookSection('[hook "late"]', fixture.script), "utf8");
  return included;
}

const ONBRANCH_PLACEMENTS = [
  [
    "repository config",
    (fixture) => {
      const repoPath = fixture.repo.repoPath;
      onbranchInclude(fixture, path.join(repoPath, ".git"));
      git(repoPath, ["config", "includeIf.onbranch:main.path", "late.cfg"]);
    }
  ],
  [
    "worktree config",
    (fixture) => {
      const repoPath = fixture.repo.repoPath;
      const included = onbranchInclude(fixture, path.join(repoPath, ".git"));
      git(repoPath, ["config", "extensions.worktreeConfig", "true"]);
      git(repoPath, ["config", "--worktree", "includeIf.onbranch:main.path", included]);
    }
  ],
  [
    "a file pulled in by include.path",
    (fixture) => {
      const repoPath = fixture.repo.repoPath;
      const included = onbranchInclude(fixture, path.join(repoPath, ".git"));
      fs.writeFileSync(
        path.join(repoPath, ".git", "outer.cfg"),
        `[includeIf "onbranch:main"]\n\tpath = ${included}\n`,
        "utf8"
      );
      git(repoPath, ["config", "include.path", "outer.cfg"]);
    }
  ]
];

for (const [label, install] of ONBRANCH_PLACEMENTS) {
  hookTest(`includeIf onbranch gets the repository refused: ${label}`, async () => {
    const control = featureFixture("git-batch-onbranch-control-");
    install(control);
    advanceRemote(control.repo);
    await plainSync(control.repo.repoPath);
    assert.ok(
      markers(control.markerDir).includes("hook"),
      "control: the hook of the include must fire once main is checked out"
    );

    const fixture = featureFixture("git-batch-onbranch-");
    install(fixture);
    advanceRemote(fixture.repo);
    await assertRefused(fixture, /refusing to run git.*includeIf onbranch/);
  });
}

hookTest("includeIf onbranch in the operator's global config: the hooks of the include do not run during sync", async () => {
  const install = (fixture) => {
    const included = onbranchInclude(fixture, fixture.scripts);
    const globalConfig = path.join(fixture.scripts, "global.cfg");
    fs.writeFileSync(globalConfig, `[includeIf "onbranch:main"]\n\tpath = ${included}\n`, "utf8");
    return { GIT_CONFIG_GLOBAL: globalConfig };
  };
  const control = featureFixture("git-batch-onbranch-global-control-");
  const controlEnv = install(control);
  advanceRemote(control.repo);
  await plainSync(control.repo.repoPath, controlEnv);
  assert.ok(
    markers(control.markerDir).includes("hook"),
    "control: the hook of the include must fire once main is checked out"
  );

  // The listing taken on "feature" shows no hook. The checkout of "main"
  // makes the include apply, and the merge that follows must already carry
  // the switch for it.
  const fixture = featureFixture("git-batch-onbranch-global-");
  const env = install(fixture);
  const head = advanceRemote(fixture.repo);
  const sync = await run(["sync", fixture.root, "--protected", "main", "--json"], env);
  assert.equal(sync.code, 0, sync.out + sync.err);
  assert.equal(jsonRun(sync.out).results[0].outcome, "ok");
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "HEAD"])).trim(), head);
  assert.equal((await gitControl(fixture.repo.repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "main");
});

// ---------------------------------------------------------------------------
// Submodules: git inside a submodule runs under the submodule's own config,
// which the listing of the scanned repository does not cover.

const FILE_OK = ["-c", "protocol.file.allow=always"];

function commitAll(cwd, message) {
  git(cwd, ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", message]);
}

function submoduleFixture(prefix) {
  const fixture = hostileFixture(prefix);
  const { root, repo } = fixture;
  const subOrigin = path.join(root, "sub-origin.git");
  const subSeed = path.join(root, "sub-seed");
  git(root, ["init", "--bare", subOrigin]);
  git(root, ["clone", subOrigin, subSeed]);
  fs.writeFileSync(path.join(subSeed, "sub.txt"), "sub\n", "utf8");
  git(subSeed, ["add", "sub.txt"]);
  commitAll(subSeed, "sub init");
  git(subSeed, ["branch", "-M", "main"]);
  git(subSeed, ["push", "-u", "origin", "main"]);
  git(subOrigin, ["symbolic-ref", "HEAD", "refs/heads/main"]);

  git(repo.seedPath, [...FILE_OK, "submodule", "add", subOrigin, "sub"]);
  commitAll(repo.seedPath, "add submodule");
  git(repo.seedPath, ["push", "origin", "main"]);
  git(repo.repoPath, ["fetch", "--no-recurse-submodules"]);
  git(repo.repoPath, ["merge", "--ff-only", "refs/remotes/origin/main"]);
  git(repo.repoPath, [...FILE_OK, "submodule", "update", "--init"]);

  const subPath = path.join(repo.repoPath, "sub");
  const script = path.join(fixture.scripts, "sub-hook.sh");
  writeMarkerScript(script, fixture.markerDir, "sub-hook");
  return {
    ...fixture,
    subPath,
    // the hostile part: a hook in the submodule's own config
    armSubmodule() {
      git(subPath, ["config", "hook.s.command", script]);
      git(subPath, ["config", "--add", "hook.s.event", "reference-transaction"]);
    },
    // a new submodule commit upstream, and the superproject pointing at it
    bump() {
      fs.writeFileSync(path.join(subSeed, "sub.txt"), `sub ${Math.random()}\n`, "utf8");
      git(subSeed, ["add", "sub.txt"]);
      commitAll(subSeed, "sub next");
      git(subSeed, ["push", "origin", "main"]);
      const seedSub = path.join(repo.seedPath, "sub");
      git(seedSub, ["fetch", "origin"]);
      git(seedSub, ["checkout", "--detach", "origin/main"]);
      git(repo.seedPath, ["add", "sub"]);
      commitAll(repo.seedPath, "bump submodule");
      git(repo.seedPath, ["push", "origin", "main"]);
      return git(repo.seedPath, ["rev-parse", "HEAD"]).trim();
    }
  };
}

// What the scanned repository's config says about recursing. The last entry
// sets nothing: git fetches a submodule on demand when its pointer moved.
const FETCH_RECURSION_SHAPES = [
  ["fetch.recurseSubmodules=true", ["fetch.recurseSubmodules", "true"]],
  ["submodule.recurse=true", ["submodule.recurse", "true"]],
  ["submodule.<name>.fetchRecurseSubmodules=true", ["submodule.sub.fetchRecurseSubmodules", "true"]],
  ["no setting, on demand", null]
];

for (const [label, setting] of FETCH_RECURSION_SHAPES) {
  hookTest(`a hook in a submodule's own config does not run during fetch or status --fetch: ${label}`, async () => {
    const arm = (fixture) => {
      if (setting) {
        git(fixture.repo.repoPath, ["config", ...setting]);
      }
      fixture.armSubmodule();
    };
    const control = submoduleFixture("git-batch-subfetch-control-");
    arm(control);
    control.bump();
    await gitControl(control.repo.repoPath, [...FILE_OK, "fetch", "--quiet"]);
    assert.deepEqual(markers(control.markerDir), ["sub-hook"], "control: plain fetch recurses and the hook fires");

    const fixture = submoduleFixture("git-batch-subfetch-");
    arm(fixture);
    const head = fixture.bump();
    const fetch = await run(["fetch", fixture.root, "--json"]);
    assert.equal(fetch.code, 0, fetch.out + fetch.err);
    assert.deepEqual(markers(fixture.markerDir), []);
    assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(), head);

    fixture.bump();
    const status = await run(["status", fixture.root, "--fetch", "--json"]);
    assert.equal(status.code, 0, status.out + status.err);
    assert.deepEqual(markers(fixture.markerDir), []);
  });
}

hookTest("a hook in a submodule's own config does not run during sync, which leaves the submodule alone", async () => {
  // main is one submodule bump ahead of "feature", and origin/main one more:
  // the checkout of main moves the submodule pointer, which plain git with
  // submodule.recurse follows into the submodule.
  const prepare = (fixture) => {
    const repoPath = fixture.repo.repoPath;
    git(repoPath, ["branch", "feature"]);
    fixture.bump();
    git(repoPath, ["fetch", "--no-recurse-submodules"]);
    git(repoPath, ["merge", "--ff-only", "refs/remotes/origin/main"]);
    git(repoPath, ["checkout", "feature"]);
    // the submodule has the commit main points at, so a recursing checkout
    // can move to it
    git(fixture.subPath, ["fetch", "origin"]);
    const head = fixture.bump();
    git(repoPath, ["config", "submodule.recurse", "true"]);
    fixture.armSubmodule();
    return head;
  };
  const control = submoduleFixture("git-batch-subsync-control-");
  prepare(control);
  await gitControl(control.repo.repoPath, [...FILE_OK, "checkout", "main"]);
  assert.deepEqual(
    markers(control.markerDir),
    ["sub-hook"],
    "control: plain checkout updates the submodule and its hook fires"
  );

  const fixture = submoduleFixture("git-batch-subsync-");
  const head = prepare(fixture);
  const subHead = (await gitControl(fixture.subPath, ["rev-parse", "HEAD"])).trim();
  const sync = await run(["sync", fixture.root, "--protected", "main", "--json"]);
  assert.equal(sync.code, 0, sync.out + sync.err);
  assert.equal(jsonRun(sync.out).results[0].outcome, "ok");
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "HEAD"])).trim(), head);
  // git-batch does not recurse: the submodule checkout is where it was
  assert.equal((await gitControl(fixture.subPath, ["rev-parse", "HEAD"])).trim(), subHead);
});

test("core.fsmonitor in a submodule's own config does not run when the superproject is read", async () => {
  // status asks git whether each submodule is modified, and git answers by
  // running "git status" inside the submodule, under the submodule's config.
  // That child gets the -c pairs of its parent.
  const arm = (fixture) => {
    const hook = path.join(fixture.scripts, "sub-fsmonitor.sh");
    writeMarkerScript(hook, fixture.markerDir, "sub-fsmonitor", "exit 1");
    git(fixture.subPath, ["config", "core.fsmonitor", hook]);
  };
  const control = submoduleFixture("git-batch-subfsmonitor-control-");
  arm(control);
  await gitControl(control.repo.repoPath, ["status", "--short", "--branch"]);
  assert.deepEqual(
    markers(control.markerDir),
    ["sub-fsmonitor"],
    "control: plain status runs the submodule's fsmonitor"
  );

  const fixture = submoduleFixture("git-batch-subfsmonitor-");
  arm(fixture);
  for (const command of ["status", "dirty", "branches"]) {
    const result = await run([command, fixture.root, "--json"]);
    assert.equal(result.code, 0, result.out + result.err);
    assert.deepEqual(markers(fixture.markerDir), [], command);
  }
});

// ---------------------------------------------------------------------------
// Programs behind automatic maintenance and behind merge options.

test("gc.recentObjectsHook does not run: fetch and sync start no automatic maintenance", async () => {
  const arm = (fixture) => {
    const repoPath = fixture.repo.repoPath;
    const hook = path.join(fixture.scripts, "recent.sh");
    writeMarkerScript(hook, fixture.markerDir, "recent-objects");
    for (const [key, value] of [
      ["maintenance.strategy", "gc"],
      ["gc.auto", "1"],
      ["gc.autoPackLimit", "1"],
      ["fetch.unpackLimit", "1"],
      ["gc.autoDetach", "false"],
      ["maintenance.autoDetach", "false"],
      ["gc.pruneExpire", "1.hour.ago"],
      ["gc.recentObjectsHook", hook]
    ]) {
      git(repoPath, ["config", key, value]);
    }
  };
  // More packs than gc.autoPackLimit, and an unreachable object old enough
  // for gc to ask the hook about it.
  const ripen = async (fixture) => {
    const repoPath = fixture.repo.repoPath;
    for (let round = 0; round < 3; round += 1) {
      advanceRemote(fixture.repo);
      await gitControl(repoPath, ["-c", "maintenance.auto=false", "fetch", "--quiet"]);
    }
    const blob = path.join(fixture.scripts, "loose.txt");
    fs.writeFileSync(blob, `unreachable ${Math.random()}\n`, "utf8");
    const oid = (await gitControl(repoPath, ["hash-object", "-w", blob])).trim();
    const old = new Date("2020-01-01T00:00:00Z");
    fs.utimesSync(path.join(repoPath, ".git", "objects", oid.slice(0, 2), oid.slice(2)), old, old);
    return advanceRemote(fixture.repo);
  };

  const control = hostileFixture("git-batch-maintenance-control-");
  arm(control);
  await ripen(control);
  await gitControl(control.repo.repoPath, ["fetch", "--quiet"]);
  assert.deepEqual(
    markers(control.markerDir),
    ["recent-objects"],
    "control: plain fetch starts maintenance and the hook fires"
  );

  const fixture = hostileFixture("git-batch-maintenance-");
  arm(fixture);
  let head = await ripen(fixture);
  const fetch = await run(["fetch", fixture.root, "--json"]);
  assert.equal(fetch.code, 0, fetch.out + fetch.err);
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(), head);

  head = await ripen(fixture);
  const sync = await run(["sync", fixture.root, "--json"]);
  assert.equal(sync.code, 0, sync.out + sync.err);
  assert.deepEqual(markers(fixture.markerDir), []);
  assert.equal((await gitControl(fixture.repo.repoPath, ["rev-parse", "HEAD"])).trim(), head);
});

test("programs for commands git-batch never runs stay unused: diff drivers, pager, editor, aliases of built-ins", async () => {
  const { root, markerDir, scripts, repo } = hostileFixture("git-batch-unreached-");
  const repoPath = repo.repoPath;
  const program = (name) => {
    const file = path.join(scripts, `${name}.sh`);
    writeMarkerScript(file, markerDir, name);
    return file;
  };
  git(repoPath, ["config", "diff.external", program("diff-external")]);
  git(repoPath, ["config", "core.pager", program("pager")]);
  for (const command of ["status", "fetch", "merge", "checkout"]) {
    git(repoPath, ["config", `pager.${command}`, "true"]);
    git(repoPath, ["config", `alias.${command}`, `!${program("alias")}`]);
  }
  git(repoPath, ["config", "core.editor", program("editor")]);
  git(repoPath, ["config", "branch.main.mergeOptions", "--edit"]);
  git(repoPath, ["config", "alias.st", `!${program("alias-control")}`]);

  // controls: the programs are live for the commands that use them
  fs.appendFileSync(path.join(repoPath, "README.md"), "local\n", "utf8");
  await gitControl(repoPath, ["diff"]);
  await gitControl(repoPath, ["st"]);
  assert.deepEqual(markers(markerDir), ["alias-control", "diff-external"], "control: diff and the alias fire");
  await gitControl(repoPath, ["checkout", "--", "README.md"]);
  clearMarkers(markerDir);

  await gitControl(repoPath, ["checkout", "-b", "feature"]);
  clearMarkers(markerDir);
  const head = advanceRemote(repo);
  const sync = await run(["sync", root, "--protected", "main", "--json"]);
  assert.equal(sync.code, 0, sync.out + sync.err);
  assert.equal((await gitControl(repoPath, ["rev-parse", "HEAD"])).trim(), head);
  advanceRemote(repo);
  const status = await run(["status", root, "--fetch", "--json"]);
  assert.equal(status.code, 0, status.out + status.err);
  assert.deepEqual(markers(markerDir), []);
});

// ---------------------------------------------------------------------------
// Hostile repositories, part four: two repositories of one workspace that
// work together, a signed tag behind the target ref, and a config too large
// to list.

const SRC_CLI = path.join(__dirname, "..", "src", "cli.js");
const SIBLING_REMOTES = 24;

// "b-reader" fetches from many remotes and its config reads a tracked file of
// "a-writer", either through include.path or because its .git/config is a
// symbolic link to that file. The commit a-writer is behind by adds a hook
// for reference-transaction to the file. Sorted by name, a-writer merges
// first: when b-reader's merge is listed, the hook is already there.
function siblingFixture(prefix, variant) {
  const root = tmp(prefix);
  const markerDir = tmp("git-batch-markers-");
  const scripts = tmp("git-batch-scripts-");
  const script = path.join(scripts, "sibling.sh");
  writeMarkerScript(script, markerDir, "sibling-hook");
  const hook = `[hook "x"]\n\tevent = reference-transaction\n\tcommand = ${script}\n`;

  const reader = setupClonedRepo(root, "b-reader");
  for (let i = 1; i <= SIBLING_REMOTES; i += 1) {
    git(reader.repoPath, ["remote", "add", `r${String(i).padStart(2, "0")}`, reader.originPath]);
  }
  const readerConfig = path.join(reader.repoPath, ".git", "config");

  const writer = setupClonedRepo(root, "a-writer");
  const publish = (file, content, message) => {
    fs.writeFileSync(path.join(writer.seedPath, file), content, "utf8");
    git(writer.seedPath, ["add", file]);
    git(writer.seedPath, ["commit", "-m", message]);
    git(writer.seedPath, ["push", "origin", "main"]);
  };
  if (variant === "include.path") {
    publish("cfg", hook, "add a hook to the shared file");
    git(reader.repoPath, ["config", "include.path", "../../a-writer/cfg"]);
  } else {
    // a-writer tracks a copy of b-reader's config, b-reader's config becomes
    // a link to it, and the next commit appends the hook
    const current = fs.readFileSync(readerConfig, "utf8");
    publish("readerconfig", current, "track the reader config");
    git(writer.repoPath, ["pull", "--ff-only"]);
    publish("readerconfig", `${current}${hook}`, "add a hook to the reader config");
    fs.unlinkSync(readerConfig);
    fs.symlinkSync(path.join("..", "..", "a-writer", "readerconfig"), readerConfig);
  }
  const readerHead = advanceRemote(reader);
  const writerHead = git(writer.seedPath, ["rev-parse", "HEAD"]).trim();
  return { root, markerDir, scripts, script, reader, writer, readerHead, writerHead };
}

for (const variant of ["include.path", "a symbolic link as .git/config"]) {
  hookTest(`a hook that a sibling's merge adds to a file the config reads does not run during sync: ${variant}`, async () => {
    // control 1, the interleaving sync had before the merge phase was split
    // off: b-reader's fetch is listed and started, a-writer's merge lands
    // while the fetch still starts one git process per remote. Both calls go
    // through the hardened runners, each with a listing of its own.
    const control = siblingFixture("git-batch-sibling-control-", variant);
    const interleave = path.join(control.scripts, "interleave.js");
    fs.writeFileSync(
      interleave,
      [
        `const { runGit, runGitAsync } = require(${JSON.stringify(SRC_CLI)});`,
        "const [reader, writer] = process.argv.slice(2);",
        "(async () => {",
        '  runGit(writer, ["fetch", "--quiet"]);',
        '  const fetching = runGitAsync(reader, ["fetch", "--all", "--prune"]);',
        '  await runGitAsync(writer, ["merge", "--ff-only", "refs/remotes/origin/main"]);',
        "  await fetching;",
        "})().catch((error) => {",
        "  console.error(error);",
        "  process.exit(1);",
        "});",
        ""
      ].join("\n"),
      "utf8"
    );
    const interleaved = await runNode([interleave, control.reader.repoPath, control.writer.repoPath]);
    assert.equal(interleaved.code, 0, interleaved.err);
    assert.deepEqual(
      markers(control.markerDir),
      ["sibling-hook"],
      "control: a merge that lands during a sibling's fetch over several remotes must fire the hook"
    );
    clearMarkers(control.markerDir);

    // control 2, plain git: with the hook in place, a fetch of b-reader runs it
    advanceRemote(control.reader);
    await gitControl(control.reader.repoPath, ["fetch", "--all", "--prune"]);
    assert.deepEqual(markers(control.markerDir), ["sibling-hook"], "control: the hook must fire under plain git");

    // b-reader is fetched like any repository; its merge is refused
    const fixture = siblingFixture("git-batch-sibling-", variant);
    const readerBefore = git(fixture.reader.repoPath, ["rev-parse", "HEAD"]).trim();
    const result = await run(["sync", fixture.root, "--only", "/^(a-writer|b-reader)$/", "--json"]);
    assert.equal(result.code, 1, result.out + result.err);
    const [writerRow, readerRow] = jsonRun(result.out).results;
    assert.equal(writerRow.outcome, "ok");
    assert.equal(
      readerRow.error,
      layoutRefusal(fixture.reader.repoPath, variant === "include.path" ? "include" : "config")
    );
    assert.deepEqual(markers(fixture.markerDir), []);
    // a-writer fast-forwarded, and the hook sits in b-reader's config afterwards
    assert.equal((await gitControl(fixture.writer.repoPath, ["rev-parse", "HEAD"])).trim(), fixture.writerHead);
    assert.equal((await gitControl(fixture.reader.repoPath, ["rev-parse", "HEAD"])).trim(), readerBefore);
    assert.equal(
      (await gitControl(fixture.reader.repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(),
      fixture.readerHead
    );
    assert.equal(
      (await gitControl(fixture.reader.repoPath, ["config", "--get", "hook.x.command"])).trim(),
      fixture.script
    );
    assert.ok(
      (await gitControl(fixture.reader.repoPath, ["for-each-ref", "refs/remotes"])).trim().split("\n").length >=
        SIBLING_REMOTES,
      "every remote was fetched"
    );
    // and it is live: the next plain fetch of b-reader runs it
    advanceRemote(fixture.reader);
    await gitControl(fixture.reader.repoPath, ["fetch", "--all", "--prune"]);
    assert.deepEqual(markers(fixture.markerDir), ["sibling-hook"], "the hook the sync left behind fires under plain git");
  });
}

// The remote's refs/heads/main names an annotated tag object that carries
// signature text (hand-written, no key needed). git reads such a tag for the
// merge message and starts gpg.program on it; --no-verify-signatures only
// covers commit signatures.
function signedTagFixture(prefix) {
  const fixture = hostileFixture(prefix);
  const { seedPath, originPath, repoPath } = fixture.repo;
  const head = advanceRemote(fixture.repo);
  const tagFile = path.join(fixture.scripts, "tag.txt");
  fs.writeFileSync(
    tagFile,
    [
      `object ${head}`,
      "type commit",
      "tag v1",
      "tagger Test User <test@example.com> 1700000000 +0000",
      "",
      "release",
      "-----BEGIN PGP SIGNATURE-----",
      "",
      "AAAA",
      "-----END PGP SIGNATURE-----",
      ""
    ].join("\n"),
    "utf8"
  );
  const tag = git(seedPath, ["hash-object", "-t", "tag", "-w", tagFile]).trim();
  git(seedPath, ["update-ref", "refs/tags/v1", tag]);
  git(seedPath, ["push", "origin", "refs/tags/v1"]);
  // git refuses to point a branch at a tag through update-ref: write the ref
  git(originPath, ["pack-refs", "--all"]);
  const packed = path.join(originPath, "packed-refs");
  const lines = fs.readFileSync(packed, "utf8").split("\n");
  const rewritten = lines.map((line) => (line.endsWith(" refs/heads/main") ? `${tag} refs/heads/main` : line));
  assert.notDeepEqual(rewritten, lines, "the fixture must find the branch in packed-refs");
  fs.writeFileSync(packed, rewritten.join("\n"), "utf8");
  const verifier = path.join(fixture.scripts, "verify.sh");
  writeMarkerScript(verifier, fixture.markerDir, "gpg");
  git(repoPath, ["config", "gpg.program", verifier]);
  return { ...fixture, head, tag };
}

test("gpg.program does not run during the sync merge when the target ref points at a signed tag", async () => {
  const control = signedTagFixture("git-batch-gpgtag-control-");
  const c = control.repo.repoPath;
  await gitControl(c, ["fetch", "--all", "--prune"]);
  assert.equal((await gitControl(c, ["cat-file", "-t", "refs/remotes/origin/main"])).trim(), "tag");
  await gitControl(c, ["merge", "--ff-only", "--no-verify-signatures", "refs/remotes/origin/main"]);
  assert.deepEqual(markers(control.markerDir), ["gpg"], "control: gpg.program must fire under plain git");

  const fixture = signedTagFixture("git-batch-gpgtag-");
  const result = await run(["sync", fixture.root, "--only", "/^victim$/", "--json"]);
  assert.equal(result.code, 0, result.out + result.err);
  const entry = jsonRun(result.out).results[0];
  assert.equal(entry.outcome, "ok");
  assert.deepEqual(markers(fixture.markerDir), []);
  // the ref still names the tag, the branch was fast-forwarded to its commit
  const repoPath = fixture.repo.repoPath;
  assert.equal((await gitControl(repoPath, ["rev-parse", "refs/remotes/origin/main"])).trim(), fixture.tag);
  assert.equal((await gitControl(repoPath, ["rev-parse", "HEAD"])).trim(), fixture.head);
  assert.equal((await gitControl(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim(), "main");
  // the action is reported as before
  assert.deepEqual(
    entry.actions.map((action) => action.command),
    ["git fetch --all --prune", "git merge --ff-only refs/remotes/origin/main"]
  );
});

test("a repository whose config is too large to list is refused with a short message", async () => {
  const { root, repo } = hostileFixture("git-batch-biglisting-");
  const keys = [];
  for (let i = 0; i < 30000; i += 1) {
    keys.push(`\tk${String(i).padStart(5, "0")}${"x".repeat(30)} = 1`);
  }
  fs.appendFileSync(path.join(repo.repoPath, ".git", "config"), `[pad]\n${keys.join("\n")}\n`, "utf8");
  // plain git lists it: above the 1 MiB git-batch reads
  const listed = Buffer.byteLength(
    await gitControl(repo.repoPath, ["config", "--list", "-z", "--name-only", "--show-scope"]),
    "utf8"
  );
  assert.ok(listed > 1024 * 1024, `listing is ${listed} bytes`);

  for (const argv of [
    ["status", root, "--only", "/^victim$/", "--json"],
    ["sync", root, "--only", "/^victim$/", "--json"]
  ]) {
    const result = await run(argv);
    assert.equal(result.code, 1, argv[0]);
    const entry = jsonRun(result.out).results[0];
    assert.equal(entry.outcome, "error", argv[0]);
    assert.equal(
      entry.error,
      "victim: refusing to run git, cannot list the hooks its config defines (the config listing is larger than git-batch reads)",
      argv[0]
    );
    assert.ok(!result.out.includes("k00001"), `${argv[0]}: no key name in the output`);
  }
});

// ---------------------------------------------------------------------------
// A control whose program hangs: the control's own git must not be able to
// stall the run, and the program must not be left behind.

test("a plain-git control whose program hangs is killed with that program", async () => {
  const { markerDir, scripts, repo } = hostileFixture("git-batch-ctlhang-");
  const hooks = path.join(scripts, "hooks");
  const pidFile = path.join(scripts, "hook.pid");
  fs.mkdirSync(hooks);
  // The hook records that it ran, names its own process, hangs for far longer
  // than the limit, and would record that it ended: a marker of an ended hook
  // can only mean that the hook outlived the control.
  fs.writeFileSync(
    path.join(hooks, "post-checkout"),
    [
      "#!/bin/sh",
      `: > "${path.join(markerDir, "hook")}"`,
      `echo $$ > "${pidFile}"`,
      "sleep 5",
      `: > "${path.join(markerDir, "ended")}"`,
      ""
    ].join("\n"),
    "utf8"
  );
  fs.chmodSync(path.join(hooks, "post-checkout"), 0o755);
  git(repo.repoPath, ["config", "core.hooksPath", hooks]);

  // The limit starts once the hook has written its own pid, so a slow start
  // cannot make the kill come before there is a program to kill.
  const pidWritten = (async () => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").length > 0) {
        return;
      }
      await sleep(50);
    }
  })();
  await assert.rejects(
    gitControl(repo.repoPath, ["checkout", "-b", "hang"], {}, { limitMs: 300, limitAfter: pidWritten }),
    /did not end within 300 ms and was killed/
  );
  assert.deepEqual(
    markers(markerDir),
    ["hook"],
    "the control must have started the program, and the kill must have ended it"
  );
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  let alive = true;
  for (let attempt = 0; attempt < 20 && alive; attempt += 1) {
    try {
      process.kill(pid, 0);
      await sleep(100);
    } catch (error) {
      alive = false;
    }
  }
  assert.equal(alive, false, "the program the control started must be gone");
});

// ---------------------------------------------------------------------------
// The child runner itself: a child that never ends is killed with everything
// it started.

test("a git-batch child that does not end is killed together with its own children", async () => {
  const dir = tmp("git-batch-runner-");
  const pidFile = path.join(dir, "pid");
  const script = path.join(dir, "hang.js");
  fs.writeFileSync(
    script,
    [
      'const { spawn } = require("node:child_process");',
      'const child = spawn("sleep", ["300"], { stdio: "ignore" });',
      // a slow start: the pid is on disk later than the limit is long
      `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)), 900);`,
      "setInterval(() => {}, 1000);",
      ""
    ].join("\n"),
    "utf8"
  );
  // The limit starts once the child has written the pid of its own child, so
  // a slow start cannot make the kill come before there is a grandchild.
  const pidWritten = (async () => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").length > 0) {
        return;
      }
      await sleep(50);
    }
  })();
  await assert.rejects(
    runNode([script], { limitMs: 300, limitAfter: pidWritten }),
    /did not end within 300 ms and was killed/
  );
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0);
  let alive = true;
  for (let attempt = 0; attempt < 50 && alive; attempt += 1) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch (error) {
      alive = false;
    }
  }
  assert.equal(alive, false, "the grandchild must be gone");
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
