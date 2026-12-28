import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
} from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBuilt } from "./built-cli.js";
import { MAX_FILE_BYTES } from "../src/util/bounded-read.js";

// Exercises the real CLI end to end: `node --import tsx src/cli.ts`,
// not the built `dist/cli.js`, so most of the suite doesn't depend on a
// prior `npm run build` having run. `--import tsx` is the same mechanism
// the package's own `npm run dev` script already uses. The pipe tests at the
// end spawn the built `dist/cli.js` and rebuild it first when it is missing
// or stale (`./built-cli.ts`).
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cliEntry = path.join(packageRoot, "src", "cli.ts");
// The early-close stress test took about 6 s for its 100 runs on an idle
// macOS machine; the limit leaves a wide margin for a loaded one.
const STRESS_TIMEOUT_MS = 180_000;

function runCli(
  args: string[],
  opts: {
    input?: string;
    stdinFromDevNull?: boolean;
    stdinFromFile?: string;
  } = {},
): { stdout: string; stderr: string; status: number | null } {
  // `stdinFromDevNull` is the `< /dev/null` shape: `stdio: "ignore"` on fd 0
  // is exactly that redirect, and it is NOT the same as an empty pipe
  // (`input: ""`), which is why both are pinned separately below.
  // `stdinFromFile` is the `< <file>` shape: fd 0 is the opened file itself.
  const fileFd =
    opts.stdinFromFile === undefined
      ? undefined
      : fs.openSync(opts.stdinFromFile, "r");
  try {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", cliEntry, ...args],
      {
        cwd: packageRoot,
        encoding: "utf8",
        ...(fileFd !== undefined
          ? { stdio: [fileFd, "pipe", "pipe"] as const }
          : opts.stdinFromDevNull
            ? { stdio: ["ignore", "pipe", "pipe"] as const }
            : { input: opts.input ?? "" }),
      },
    );
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      status: result.status,
    };
  } finally {
    if (fileFd !== undefined) fs.closeSync(fileFd);
  }
}

/**
 * Runs the CLI with an stdin pipe that is opened and then never written to
 * and never closed -- the inherited-non-TTY-stdin-with-no-writer shape a CI
 * step or an agent harness hands it. `spawnSync` cannot express it (it
 * always ends stdin), so this one is async.
 */
function runCliWithOpenStdin(
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", cliEntry, ...args],
      {
        cwd: packageRoot,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          SLOP_DETECTOR_STDIN_TIMEOUT_MS: String(timeoutMs),
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ stdout, stderr, status }));
  });
}

/**
 * Sibling of `runCliWithOpenStdin` that drives stdin with a `script`
 * callback instead of leaving it untouched, so a caller can pin the
 * data-then-stall shape: write something, wait past the first-byte bound,
 * then end stdin. `script` gets `write`/`end` once the child is spawned; nothing
 * here waits for it, so a script that itself awaits a `setTimeout` before
 * calling `end` is what actually produces the stall.
 */
function runCliWithStdinScript(
  args: string[],
  timeoutMs: number,
  script: (write: (chunk: string) => void, end: () => void) => void,
): Promise<{ stdout: string; stderr: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", cliEntry, ...args],
      {
        cwd: packageRoot,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          SLOP_DETECTOR_STDIN_TIMEOUT_MS: String(timeoutMs),
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ stdout, stderr, status }));
    script(
      (chunk) => child.stdin.write(chunk),
      () => child.stdin.end(),
    );
  });
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cli-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("cli check [paths...]", () => {
  it("exits 2 for an unknown --pack, naming it and the known packs", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "plain text\n");
    const { stderr, stdout, status } = runCli([
      "check",
      path.join(tmp, "a.md"),
      "--pack",
      "ui-slp",
    ]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain('unknown pack "ui-slp"');
    expect(stderr).toContain("ui-slop");
    expect(stderr).toContain("review-slop");
  });

  it("exits 2 for an unknown pack id in the config, listing the valid ids", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "plain text\n");
    const cfg = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(cfg, "packs:\n  ui-slp: true\n");
    const { stderr, stdout, status } = runCli([
      "check",
      path.join(tmp, "a.md"),
      "--config",
      cfg,
    ]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("ui-slp");
    expect(stderr).toContain("ui-slop");
    expect(stderr).toContain("review-slop");
  });

  it("scans two positional paths, both counted", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "F1 landed in review round 2.\n");
    fs.writeFileSync(path.join(tmp, "b.md"), "F2a fixed per review.\n");
    const { stdout, status } = runCli([
      "check",
      path.join(tmp, "a.md"),
      path.join(tmp, "b.md"),
      "--pack",
      "review-slop",
    ]);
    expect(stdout).toMatch(/2 files scanned/);
    expect(stdout).toContain("F1");
    expect(stdout).toContain("F2a");
    expect(status).toBe(1); // block findings present
  });

  it("scans two positional paths when --pack comes first (pack-first ordering)", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "F1 landed in review round 2.\n");
    fs.writeFileSync(path.join(tmp, "b.md"), "F2a fixed per review.\n");
    const { stdout, status } = runCli([
      "check",
      "--pack",
      "review-slop",
      path.join(tmp, "a.md"),
      path.join(tmp, "b.md"),
    ]);
    expect(stdout).toMatch(/2 files scanned/);
    expect(stdout).toContain("F1");
    expect(stdout).toContain("F2a");
    expect(status).toBe(1);
  });

  it("a single positional path still works (pre-existing behavior)", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "no tokens here.\n");
    const { stdout, status } = runCli([
      "check",
      path.join(tmp, "a.md"),
      "--pack",
      "review-slop",
    ]);
    expect(stdout).toMatch(/1 files scanned/);
    expect(status).toBe(0);
  });

  it("errors with exit 2 when --stdin-path is given alongside a real path", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "no tokens here.\n");
    const { stderr, status } = runCli([
      "check",
      path.join(tmp, "a.md"),
      "--stdin-path",
      "COMMIT_MSG",
      "--pack",
      "review-slop",
    ]);
    expect(status).toBe(2);
    expect(stderr).toMatch(/--stdin-path only applies when reading stdin/);
  });

  it("reads stdin and scans it when no path is given", () => {
    const { stdout, status } = runCli(
      ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
      { input: "Fixes F1 and F2a from review round 2.\n" },
    );
    expect(stdout).toMatch(/1 files scanned/);
    expect(stdout).toContain("F1");
    expect(status).toBe(1);
  });

  it("de-duplicates the same file listed twice instead of doubling its counts", () => {
    const file = path.join(tmp, "a.md");
    fs.writeFileSync(file, "F1 landed in review round 2.\n");
    const once = runCli(["check", file, "--pack", "review-slop"]);
    const twice = runCli(["check", file, file, "--pack", "review-slop"]);
    expect(once.stdout).toMatch(/1 files scanned/);
    expect(twice.stdout).toMatch(/1 files scanned/);
    // The repeated path is still scanned once (same counts and status); it is
    // now additionally named once as a duplicate, on one line above the report.
    expect(twice.stdout).toBe(
      "slop-detector: 1 path(s) not scanned (duplicate 1)\n" + once.stdout,
    );
    expect(twice.status).toBe(once.status);
  });

  it("de-duplicates two spellings of one path (`a.md` and `./a.md`)", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "F1 landed in review round 2.\n");
    const { stdout } = runCli([
      "check",
      path.join(tmp, "a.md"),
      `${tmp}${path.sep}.${path.sep}a.md`,
      "--pack",
      "review-slop",
    ]);
    expect(stdout).toMatch(/1 files scanned/);
  });
});

// Nothing piped in used to be a green no-op: `check --stdin-path COMMIT_MSG`
// with an empty or absent stdin printed a clean report and exited 0, which
// reads as "checked, no findings" rather than "nothing was checked". The
// predicate is emptiness, not TTY-ness -- none of the four shapes below is a
// TTY, and every one of them must be a loud usage error naming
// `--stdin-path`.
describe("cli check with nothing piped in on stdin", () => {
  const STDIN_CASES: Array<{
    label: string;
    opts: { input?: string; stdinFromDevNull?: boolean };
  }> = [
    {
      label: "stdin redirected from /dev/null",
      opts: { stdinFromDevNull: true },
    },
    { label: "an empty pipe", opts: { input: "" } },
    { label: "a whitespace-only pipe", opts: { input: "  \n\t\n" } },
  ];

  for (const { label, opts } of STDIN_CASES) {
    it(`${label} is a usage error (exit 2) naming --stdin-path, not a clean report`, () => {
      const { stdout, stderr, status } = runCli(
        ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
        opts,
      );
      expect(status).toBe(2);
      expect(stderr).toContain("--stdin-path");
      expect(stderr).toMatch(/nothing was scanned/);
      expect(stdout).not.toMatch(/files scanned/);
    });
  }

  it("the same holds with no --stdin-path at all (bare `check` on a closed non-TTY stdin)", () => {
    const { stdout, stderr, status } = runCli(
      ["check", "--pack", "review-slop"],
      {
        stdinFromDevNull: true,
      },
    );
    expect(status).toBe(2);
    expect(stderr).toContain("--stdin-path");
    expect(stdout).not.toMatch(/files scanned/);
  });

  it("a stdin that is opened but never written to and never closed is bounded, not a hang", async () => {
    const { stderr, status } = await runCliWithOpenStdin(
      ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
      400,
    );
    expect(status).toBe(2);
    expect(stderr).toMatch(/produced no data for 400ms and never ended/);
    expect(stderr).toContain("--stdin-path");
  }, 20_000);

  it("data then a stall past the bound is still scanned once stdin ends (arm-once, not re-armed on every chunk)", async () => {
    const { stdout, status } = await runCliWithStdinScript(
      ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
      300,
      (write, end) => {
        // The stall (3000ms) needs a wide margin over the bound (300ms) so
        // this still discriminates re-arm-on-every-chunk on a loaded
        // runner, where the child's startup and first `readStdin` call can
        // themselves eat a few hundred ms.
        write("Fixed per finding F5 in review round 2.\n");
        setTimeout(end, 3000);
      },
    );
    expect(stdout).toMatch(/1 files scanned/);
    expect(stdout).toContain("F5");
    expect(status).toBe(1);
  }, 20_000);

  it("whitespace-only data then a stall past the bound is still a usage error, not a scan (disarm needs real data)", async () => {
    const { stderr, status } = await runCliWithStdinScript(
      ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
      300,
      (write, end) => {
        // Same wide margin as the sibling data-then-stall case above: the
        // written chunk is whitespace-only, so it must not disarm the
        // bound (disarm needs real data, per the emptiness predicate), and
        // the read should still end in the usual "no content" usage error
        // once stdin closes, not hang or scan an empty document.
        write(" \n");
        setTimeout(end, 3000);
      },
    );
    expect(status).toBe(2);
    expect(stderr).toContain("--stdin-path");
    expect(stderr).toMatch(/non-whitespace content/);
    expect(stderr).toMatch(/nothing was scanned/);
  }, 20_000);

  it("a non-empty pipe is still scanned (the bound never truncates real input)", () => {
    const { stdout, status } = runCli(
      ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
      { input: "Fixed per finding F5 in review round 2.\n" },
    );
    expect(stdout).toMatch(/1 files scanned/);
    expect(stdout).toContain("F5");
    expect(status).toBe(1);
  });
});

// Piped content is size-capped like a scanned file: the same
// `MAX_FILE_BYTES`, counted in BYTES, and the same usage-error path and
// exit code as the "nothing piped in" cases above. Through a real pipe the
// stream decoder reassembles each `€` that a 64 KiB pipe boundary split
// across reads, so the multi-byte rows below pin the byte counting
// end-to-end, at the size a character count would pass.
describe("cli check with an over-limit stdin", () => {
  // floor(MAX/3) `€` are 3 bytes each; 2 `a` complete exactly the limit.
  const EXACT_MULTIBYTE = "€".repeat(Math.floor(MAX_FILE_BYTES / 3)) + "aa";
  // Over the limit in bytes (3 bytes per character), far under it counted
  // as characters: a reader that counted characters would scan this.
  const OVER_MULTIBYTE = "€".repeat(Math.floor(MAX_FILE_BYTES / 3) + 1);

  for (const [label, input] of [
    ["ASCII one byte over the limit", "x".repeat(MAX_FILE_BYTES + 1)],
    [
      "multi-byte over the limit in bytes, under it in characters",
      OVER_MULTIBYTE,
    ],
  ] as const) {
    it(`${label} is a usage error (exit 2) naming the limit, and nothing is scanned`, () => {
      const { stdout, stderr, status } = runCli(
        ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
        { input },
      );
      expect(status).toBe(2);
      expect(stderr).toContain(`${MAX_FILE_BYTES}-byte`);
      expect(stderr).toContain("(5 MiB) read limit");
      expect(stderr).toMatch(/nothing was scanned/);
      // Its own advice: passing the same content as a path does not lift
      // the limit (an oversized file is skipped by the same rule), so the
      // "pipe it in or pass a path" advice of the empty-stdin error must
      // not appear here.
      expect(stderr).toMatch(/same limit/);
      expect(stderr).not.toContain("Pipe content in");
      expect(stdout).not.toMatch(/files scanned/);
    }, 60_000);
  }

  for (const [label, input] of [
    ["ASCII", "x".repeat(MAX_FILE_BYTES)],
    ["multi-byte, exactly the limit in bytes", EXACT_MULTIBYTE],
  ] as const) {
    it(`stdin of exactly the limit (${label}) is scanned`, () => {
      const { stdout, status } = runCli(
        ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
        { input },
      );
      expect(stdout).toMatch(/1 files scanned/);
      expect(status).toBe(0);
    }, 60_000);
  }
});

// The argv shapes `orchestrator-workflow`'s installed implementer prompt
// (`assets/agents/implementer.md`, its pre-return review-slop bullet)
// prescribes verbatim, run here end to end so a change to this CLI's arity or
// flags fails a test in this package instead of only leaving that prompt
// stale in another one. The prompt passes `--config <repo config>` when the
// repository has a slop config and leaves it out otherwise, so both forms of
// each shape run here.
describe("the argv shapes the orchestrator-workflow implementer prompt prescribes", () => {
  const allowConfig = (allow: string[]): string => {
    const cfg = path.join(tmp, "repo-slop.config.yml");
    fs.writeFileSync(
      cfg,
      `review:\n  allow:\n${allow.map((a) => `    - "${a}"\n`).join("")}`,
    );
    return cfg;
  };

  it("`check <changed file> [<changed file> ...] --pack review-slop` scans every named file", () => {
    const changed = ["one.md", "two.md", "three.ts"];
    fs.writeFileSync(path.join(tmp, "one.md"), "Fixed per finding F5 above.\n");
    fs.writeFileSync(path.join(tmp, "two.md"), "Landed in review round 2.\n");
    fs.writeFileSync(
      path.join(tmp, "three.ts"),
      'it("F2a: keeps the earlier fix", () => {});\n',
    );
    const { stdout, status } = runCli([
      "check",
      ...changed.map((f) => path.join(tmp, f)),
      "--pack",
      "review-slop",
    ]);
    expect(stdout).toMatch(/3 files scanned/);
    expect(stdout).toContain("F5");
    expect(stdout).toContain("round 2");
    expect(stdout).toContain("F2a");
    expect(status).toBe(1);
  });

  it("`check <changed file> --pack review-slop --config <repo config>` reads the config: its review.allow clears the finding the bare shape reports", () => {
    const changed = path.join(tmp, "one.md");
    fs.writeFileSync(changed, "Fixed per finding F5 above.\n");
    const bare = runCli(["check", changed, "--pack", "review-slop"]);
    expect(bare.stdout).toContain("F5");
    expect(bare.status).toBe(1);

    const withConfig = runCli([
      "check",
      changed,
      "--pack",
      "review-slop",
      "--config",
      allowConfig(["F5"]),
    ]);
    expect(withConfig.stdout).not.toContain("F5");
    expect(withConfig.status).toBe(0);
  });

  it("`check --stdin-path COMMIT_MSG --pack review-slop < <message file>` scans the draft message read from a file", () => {
    const message = path.join(tmp, "msg.txt");
    fs.writeFileSync(
      message,
      "fix(pack): address F1 and F2a\n\nCarried over from review round 2.\n",
    );
    const { stdout, status } = runCli(
      ["check", "--stdin-path", "COMMIT_MSG", "--pack", "review-slop"],
      { stdinFromFile: message },
    );
    expect(stdout).toMatch(/^COMMIT_MSG$/m);
    expect(stdout).toMatch(/1 files scanned/);
    expect(stdout).toContain("F1");
    expect(stdout).toContain("round 2");
    expect(status).toBe(1);
  });

  it("`check --stdin-path COMMIT_MSG --pack review-slop --config <repo config> < <message file>` reads the config: its review.allow clears the finding the bare shape reports", () => {
    const message = path.join(tmp, "msg.txt");
    fs.writeFileSync(message, "fix(pack): address F1\n");
    const args = [
      "check",
      "--stdin-path",
      "COMMIT_MSG",
      "--pack",
      "review-slop",
    ];
    const bare = runCli(args, { stdinFromFile: message });
    expect(bare.stdout).toContain("F1");
    expect(bare.status).toBe(1);

    const withConfig = runCli([...args, "--config", allowConfig(["F1"])], {
      stdinFromFile: message,
    });
    expect(withConfig.stdout).not.toContain("F1");
    expect(withConfig.status).toBe(0);
  });

  it("`check --stdin-path COMMIT_MSG < <message file>` reports a leaked tool-call tag that the `--pack review-slop` shape misses", () => {
    const message = path.join(tmp, "msg.txt");
    fs.writeFileSync(message, "fix(pack): tidy the scan\n\n</invoke>\n");
    const args = ["check", "--stdin-path", "COMMIT_MSG"];
    const all = runCli(args, { stdinFromFile: message });
    expect(all.stdout).toContain("agent-tics/stray-invoke-tag");
    expect(all.status).toBe(1);

    const limited = runCli([...args, "--pack", "review-slop"], {
      stdinFromFile: message,
    });
    expect(limited.stdout).not.toContain("agent-tics");
    expect(limited.status).toBe(0);
  });

  it("`check --stdin-path COMMIT_MSG --config <repo config> < <message file>` runs the packs the config enables", () => {
    const message = path.join(tmp, "msg.txt");
    fs.writeFileSync(message, "fix(pack): address F1\n\n</invoke>\n");
    const cfg = path.join(tmp, "repo-slop.config.yml");
    fs.writeFileSync(cfg, "packs:\n  review-slop: true\n");
    const { stdout, status } = runCli(
      ["check", "--stdin-path", "COMMIT_MSG", "--config", cfg],
      { stdinFromFile: message },
    );
    expect(stdout).toContain("agent-tics/stray-invoke-tag");
    expect(stdout).toContain("F1");
    expect(status).toBe(1);
  });
});

// `check --fail-on <block|warn>` chooses the severity that ends the run
// with exit 1. `block` (the default, and the explicit value) keeps
// today's verdict: only `block` findings fail the run. `warn` also fails
// a run whose findings are all warnings. Each row of the verdict table
// below is one input combination (finding severity x option value) and
// pins the exit code plus the summary counts in the same JSON run, so a
// row cannot silently gain a second finding and still pass. A refused
// value (unknown, differently cased, empty, or `info`, which only the
// action's `severity-threshold` accepts) ends as a usage error with exit
// 2 and nothing scanned, like the unknown `--pack` cases above.
describe("cli check --fail-on", () => {
  function warnOnlyArgs(): string[] {
    const file = path.join(tmp, "warn-only.md");
    fs.writeFileSync(file, "It is important to note that this fails.\n");
    return ["check", file, "--pack", "prose-slop"];
  }
  function infoOnlyArgs(): string[] {
    const file = path.join(tmp, "info-only.txt");
    fs.writeFileSync(file, "Co-Authored-By: Claude <noreply@anthropic.com>\n");
    const cfg = path.join(tmp, "info.config.yml");
    fs.writeFileSync(
      cfg,
      "rules:\n  agent-tics/coauthored-by-claude:\n    enabled: true\n",
    );
    return ["check", file, "--pack", "agent-tics", "--config", cfg];
  }
  function blockOnlyArgs(): string[] {
    const file = path.join(tmp, "block-only.md");
    fs.writeFileSync(file, "F1 landed in review round 2.\n");
    return ["check", file, "--pack", "review-slop"];
  }
  // A workflow file over `MAX_WORKFLOW_PARSE_BYTES` (1 MiB in
  // src/packs/workflow-slop.ts): its parse is refused on size before the
  // text is parsed, so it lands in `overBound` and the run exits 2 at the
  // over-bound branch, ahead of the `--fail-on` verdict. The header keeps
  // it a workflow file (`.github/workflows/*.yml`); the padding only has
  // to push the byte count past the limit, which is checked before the
  // parse. Written here, never committed as a fixture.
  function overBoundWorkflowPath(): string {
    const dir = path.join(tmp, ".github", "workflows");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "big.yml");
    const header =
      "name: big\non:\n  workflow_dispatch: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: []\n";
    fs.writeFileSync(file, `${header}# ${"x".repeat(1024 * 1024 + 1024)}\n`);
    return file;
  }

  type Summary = {
    blockCount: number;
    warnCount: number;
    infoCount: number;
    warnings?: string[];
  };

  const OPTION_FORMS: Array<{ label: string; argv: string[] }> = [
    { label: "without the option", argv: [] },
    { label: "with --fail-on block", argv: ["--fail-on", "block"] },
    { label: "with --fail-on warn", argv: ["--fail-on", "warn"] },
  ];

  const verdictRows: Array<{
    label: string;
    args: () => string[];
    counts: Pick<Summary, "blockCount" | "warnCount" | "infoCount">;
    exit: [number, number, number];
  }> = [
    {
      label: "warn-only finding exits 0 by default and 1 under --fail-on warn",
      args: warnOnlyArgs,
      counts: { blockCount: 0, warnCount: 1, infoCount: 0 },
      exit: [0, 0, 1],
    },
    {
      label: "info-only finding exits 0 whatever the option says",
      args: infoOnlyArgs,
      counts: { blockCount: 0, warnCount: 0, infoCount: 1 },
      exit: [0, 0, 0],
    },
    {
      label: "block findings exit 1 whatever the option says",
      args: blockOnlyArgs,
      counts: { blockCount: 2, warnCount: 0, infoCount: 0 },
      exit: [1, 1, 1],
    },
  ];

  for (const row of verdictRows) {
    OPTION_FORMS.forEach((form, i) => {
      it(`${row.label} (${form.label})`, () => {
        const { stdout, stderr, status } = runCli([
          ...row.args(),
          ...form.argv,
          "-f",
          "json",
        ]);
        expect(stderr).toBe("");
        const summary = JSON.parse(stdout) as Summary;
        expect(summary.blockCount).toBe(row.counts.blockCount);
        expect(summary.warnCount).toBe(row.counts.warnCount);
        expect(summary.infoCount).toBe(row.counts.infoCount);
        expect(status).toBe(row.exit[i]);
      });
    });
  }

  for (const value of ["bogus", "info", "info,warn", "WARN", ""]) {
    it(`--fail-on ${value === "" ? "(empty)" : `"${value}"`} is a usage error (exit 2) naming the option, nothing scanned`, () => {
      const { stdout, stderr, status } = runCli([
        ...warnOnlyArgs(),
        "--fail-on",
        value,
      ]);
      expect(status).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain(`--fail-on "${value}"`);
      expect(stderr).toMatch(/expected one of block, warn/);
      expect(stderr.trimEnd().split("\n")).toHaveLength(1);
    });
  }

  it("a summary warning (unmatched glob) is not a finding: exit 0 under --fail-on warn", () => {
    const file = path.join(tmp, "quiet.md");
    fs.writeFileSync(file, "A plain sentence.\n");
    const cfg = path.join(tmp, "globs.config.yml");
    fs.writeFileSync(
      cfg,
      'placement:\n  instructionGlobs:\n    - "NOSUCH-*.md"\n',
    );
    const { stdout, status } = runCli([
      "check",
      file,
      "--pack",
      "placement-slop",
      "--config",
      cfg,
      "--fail-on",
      "warn",
      "-f",
      "json",
    ]);
    const summary = JSON.parse(stdout) as Summary;
    expect(summary.warnCount).toBe(0);
    expect(
      (summary.warnings ?? []).some((w) => w.includes("matched no scanned")),
    ).toBe(true);
    expect(status).toBe(0);
  });

  it("the usage-error exit 2 wins over the option: unknown --pack alongside --fail-on warn", () => {
    const file = path.join(tmp, "warn-only.md");
    fs.writeFileSync(file, "It is important to note that this fails.\n");
    const { stderr, status } = runCli([
      "check",
      file,
      "--pack",
      "ui-slp",
      "--fail-on",
      "warn",
    ]);
    expect(status).toBe(2);
    expect(stderr).toContain('unknown pack "ui-slp"');
  });

  // The over-bound / refused-parse exit 2 (the branch above the verdict in
  // src/cli.ts) is decided before the verdict and must win over the
  // option: an over-bound workflow file exits 2 under --fail-on warn
  // whether or not the run also carries a warn finding (which on its own
  // would be a 1).
  it("an over-bound workflow file exits 2 under --fail-on warn (over-bound wins over the verdict)", () => {
    const { stderr, status } = runCli([
      "check",
      overBoundWorkflowPath(),
      "--pack",
      "workflow-slop",
      "--fail-on",
      "warn",
    ]);
    expect(status).toBe(2);
    expect(stderr).toContain(
      "over the 1048576-byte (1 MiB) parse limit for a workflow file",
    );
  });

  it("an over-bound workflow file still exits 2 under --fail-on warn when the run also has a warn finding", () => {
    const warnFile = path.join(tmp, "warn-alongside.md");
    fs.writeFileSync(warnFile, "It is important to note that this fails.\n");
    const { stdout, stderr, status } = runCli([
      "check",
      overBoundWorkflowPath(),
      warnFile,
      "--pack",
      "workflow-slop",
      "--pack",
      "prose-slop",
      "--fail-on",
      "warn",
    ]);
    // The run does hold a warn finding, so exit 1 is a real alternative.
    expect(stdout).toContain("warn-alongside.md");
    expect(stdout).toContain("prose-slop/");
    expect(status).toBe(2);
    expect(stderr).toContain(
      "over the 1048576-byte (1 MiB) parse limit for a workflow file",
    );
  });

  // The report text is what a human or a log reader sees; the option only
  // scales the exit code, so a warn-only run prints the identical report
  // with and without --fail-on warn, and the report is not empty.
  it("a warn-only text report is identical with and without --fail-on warn, and not empty", () => {
    const without = runCli(warnOnlyArgs());
    const withWarn = runCli([...warnOnlyArgs(), "--fail-on", "warn"]);
    expect(without.stdout).not.toBe("");
    expect(withWarn.stdout).toBe(without.stdout);
    expect(withWarn.stderr).toBe(without.stderr);
  });

  // The verdict (and so the option) is computed the same way for stdin as
  // for a file path: warn-only text on stdin fails under --fail-on warn.
  it("warn-only text on stdin fails under --fail-on warn (the verdict counts stdin too)", () => {
    const args = [
      "check",
      "--stdin-path",
      "COMMIT_MSG",
      "--pack",
      "prose-slop",
    ];
    const input = "It is important to note that this fails.\n";
    const without = runCli(args, { input });
    const withWarn = runCli([...args, "--fail-on", "warn"], { input });
    expect(without.status).toBe(0);
    expect(withWarn.status).toBe(1);
  });
});

// `--format` takes exactly `text` (the default) or `json`, on both commands
// that carry it. Any other value, the empty string and another letter case
// included, is a usage error like `--fail-on`'s: exit 2, one stderr line that
// names the option and its value, and nothing on stdout (in particular no
// report in the format the caller did not ask for, and no scan at all for
// `check`). It is refused by the CLI's own normaliser rather than by
// commander's `choices()`, whose rejection is a parse error and would exit 1.
describe("cli --format", () => {
  const commands: Array<[string, () => string[]]> = [
    [
      "check",
      () => {
        const file = path.join(tmp, "format-case.md");
        fs.writeFileSync(file, "A plain sentence.\n");
        return ["check", file];
      },
    ],
    ["list-rules", () => ["list-rules"]],
  ];

  for (const value of ["bogus", "TEXT", "Json", "yaml", ""]) {
    for (const [name, args] of commands) {
      it(`--format ${value === "" ? "(empty)" : `"${value}"`} is a usage error (exit 2) for ${name}, nothing printed`, () => {
        const { stdout, stderr, status } = runCli([
          ...args(),
          "--format",
          value,
        ]);
        expect(status).toBe(2);
        expect(stdout).toBe("");
        expect(stderr).toContain(`--format "${value}"`);
        expect(stderr).toMatch(/expected one of text, json/);
        expect(stderr.trimEnd().split("\n")).toHaveLength(1);
      });
    }
  }

  for (const [name, args] of commands) {
    for (const value of ["text", "json"]) {
      it(`--format ${value} runs ${name}`, () => {
        const { stdout, stderr, status } = runCli([
          ...args(),
          "--format",
          value,
        ]);
        expect(stderr).toBe("");
        expect(status).toBe(0);
        if (value === "json") {
          expect(() => JSON.parse(stdout)).not.toThrow();
        } else {
          expect(stdout.length).toBeGreaterThan(0);
          expect(() => JSON.parse(stdout)).toThrow();
        }
      });
    }
  }
});

// A payload larger than the pipe buffer, written to a real pipe whose reader
// starts late, is delivered whole: the CLI must not exit before its stdout
// has drained. Runs the built `dist/cli.js`, since the cut-off comes from the
// process exiting right after the write, which `--import tsx` also does but
// which the shipped entry point is the contract for.
describe("cli check -f json into a pipe", () => {
  const builtEntry = path.join(packageRoot, "dist", "cli.js");

  beforeAll(() => {
    ensureBuilt();
  }, 180_000);

  function runBuiltIntoPipe(
    args: string[],
  ): Promise<{ stdout: string; status: number | null }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [builtEntry, ...args], {
        cwd: packageRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      // Hold the reader back so the child fills the pipe buffer first.
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 500);
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.on("error", reject);
      child.on("close", (status) =>
        resolve({ stdout: Buffer.concat(chunks).toString("utf8"), status }),
      );
    });
  }

  it("delivers the full JSON output when it exceeds 64 KiB", async () => {
    const file = path.join(tmp, "big.md");
    const count = 1000;
    fs.writeFileSync(file, "F1 landed in review round 2.\n".repeat(count));
    const { stdout, status } = await runBuiltIntoPipe([
      "check",
      file,
      "--pack",
      "review-slop",
      "-f",
      "json",
    ]);
    expect(Buffer.byteLength(stdout)).toBeGreaterThan(65536);
    const parsed = JSON.parse(stdout);
    expect(parsed.violations.length).toBeGreaterThanOrEqual(count);
    expect(status).toBe(1);
  }, 30_000);

  // A reader that closes right after its first chunk (`| head -c 10`) is not
  // a failure of the scan: the CLI exits with the verdict code and prints
  // nothing on stderr. Which errno the write to the gone reader raises
  // (EPIPE, ENOTCONN, ECONNRESET) depends on the platform and on what the
  // reader is; a Node parent gets a socketpair on macOS, so this spawn shape
  // is the one that exercises that family.
  const warnConfig = () => {
    const configPath = path.join(tmp, "warn.yml");
    fs.writeFileSync(
      configPath,
      "rules:\n  review-slop/finding-id:\n    severity: warn\n  review-slop/round-reference:\n    severity: warn\n",
    );
    return configPath;
  };

  function runEarlyClose(
    configPath: string | null,
  ): Promise<{ stderr: string; status: number | null }> {
    const file = path.join(tmp, "big-early-close.md");
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, "F1 landed in review round 2.\n".repeat(1000));
    }
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          builtEntry,
          "check",
          file,
          "--pack",
          "review-slop",
          ...(configPath === null ? [] : ["-c", configPath]),
          "-f",
          "json",
        ],
        { cwd: packageRoot, stdio: ["ignore", "pipe", "pipe"] },
      );
      const errChunks: Buffer[] = [];
      child.stderr.on("data", (c: Buffer) => errChunks.push(c));
      child.stdout.once("data", () => child.stdout.destroy());
      child.on("error", reject);
      child.on("close", (status) =>
        resolve({ stderr: Buffer.concat(errChunks).toString("utf8"), status }),
      );
    });
  }

  it("exits 0 with empty stderr when the reader closes early on a warn verdict", async () => {
    const result = await runEarlyClose(warnConfig());
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  }, 30_000);

  it("exits 1 with empty stderr when the reader closes early on a block verdict", async () => {
    const result = await runEarlyClose(null);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(1);
  }, 30_000);

  // The errno of a write to a gone reader is a race between the reader's
  // close and the child's write, so one clean run proves little: every one of
  // the runs must be clean, in batches so that the load varies.
  it(
    "stays clean over repeated early closes",
    async () => {
      const configPath = warnConfig();
      const runs = 100;
      const batch = 10;
      const bad: string[] = [];
      for (let done = 0; done < runs; done += batch) {
        const results = await Promise.all(
          Array.from({ length: batch }, () => runEarlyClose(configPath)),
        );
        for (const r of results) {
          if (r.status !== 0 || r.stderr !== "") {
            bad.push(`status=${r.status} stderr=${r.stderr.slice(0, 200)}`);
          }
        }
      }
      expect(bad).toEqual([]);
    },
    STRESS_TIMEOUT_MS,
  );

  // A stdout error that is not the reader going away is a failure of this
  // run: one stderr line naming the code, no stack, exit 2. A descriptor
  // opened read-only and handed over as stdout makes every write fail with
  // EBADF on Linux and macOS alike, with no test-only hook in the CLI.
  it("reports a non-reader stdout error on one stderr line and exits 2", async () => {
    const file = path.join(tmp, "small.md");
    fs.writeFileSync(file, "F1 landed in review round 2.\n");
    const readOnly = path.join(tmp, "read-only-stdout.txt");
    fs.writeFileSync(readOnly, "");
    const fd = fs.openSync(readOnly, "r");
    try {
      const result = spawnSync(
        process.execPath,
        [builtEntry, "check", file, "--pack", "review-slop", "-f", "json"],
        { cwd: packageRoot, encoding: "utf8", stdio: ["ignore", fd, "pipe"] },
      );
      expect(result.status).toBe(2);
      expect(result.stderr.trimEnd().split("\n")).toEqual([
        "slop-detector: could not write the report to stdout (EBADF)",
      ]);
    } finally {
      fs.closeSync(fd);
    }
  }, 30_000);
});

describe("cli check escapes terminal control characters in text output", () => {
  let dir: string;
  let file: string;
  const raw = '<invoke name="a\x1b]52;c;aGk=\x07">';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cli-esc-"));
    file = path.join(dir, "note.md");
    fs.writeFileSync(file, `${raw}\n`);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("text output carries a visible escape, no ESC or BEL byte", () => {
    const r = runCli(["check", file, "--pack", "agent-tics"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("\\x1b]52;c;aGk=\\x07");
    expect(r.stdout).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it("a line feed in the file name stays inside the path line; json keeps the raw path", () => {
    const named = path.join(dir, "evil\nBLOCK 1:1 forged.md");
    fs.writeFileSync(named, `${raw}\n`);
    const r = runCli(["check", named, "--pack", "agent-tics"]);
    expect(r.status).toBe(1);
    const lines = r.stdout.split("\n");
    expect(lines.filter((l) => l.startsWith("BLOCK 1:1"))).toEqual([]);
    expect(
      lines.filter((l) => l.endsWith("evil\\nBLOCK 1:1 forged.md")),
    ).toHaveLength(1);
    const j = runCli(["check", named, "--pack", "agent-tics", "-f", "json"]);
    const parsed = JSON.parse(j.stdout) as {
      violations: Array<{ path: string }>;
    };
    expect(parsed.violations[0]!.path).toContain("evil\nBLOCK");
  });

  it("json output keeps the raw match", () => {
    const r = runCli(["check", file, "--pack", "agent-tics", "-f", "json"]);
    expect(r.status).toBe(1);
    const parsed = JSON.parse(r.stdout) as {
      violations: Array<{ matched: string; message: string }>;
    };
    expect(parsed.violations[0]!.matched).toBe(raw);
    expect(parsed.violations[0]!.message).toContain(raw);
  });
});

// The stderr error lines of the built CLI are one sanitized line: a path
// carrying terminal control characters (the two vectors below are the ones
// the 0.9.0 release reproduced) reaches the terminal only as visible
// escapes, and a newline inside the path cannot start a forged second line.
describe("cli check stderr error lines are one sanitized line", () => {
  const builtEntry = path.join(packageRoot, "dist", "cli.js");
  // ESC + SGR payload, BEL, and a newline, raw on one side of the CLI and
  // visible-escape on stderr after sanitizing plus the one-line escape.
  const hostile = "ghost\x1b[31m\x07\nforged\nagain.md";
  const visible = "ghost\\x1b[31m\\x07\\nforged\\nagain.md";

  beforeAll(() => {
    ensureBuilt();
  }, 180_000);

  function runBuilt(args: string[]): {
    stdout: string;
    stderr: string;
    status: number | null;
  } {
    const r = spawnSync(process.execPath, [builtEntry, ...args], {
      cwd: packageRoot,
      encoding: "utf8",
      input: "",
    });
    return { stdout: r.stdout, stderr: r.stderr, status: r.status };
  }

  it("a nonexistent path with ESC, BEL and a newline: one visible-escape stderr line, exit 2", () => {
    const target = path.join(tmp, hostile);
    const r = runBuilt(["check", target]);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      `slop-detector: Path does not exist: ${path.join(tmp, visible)}\n`,
    );
    expect(r.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(r.stderr).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it("a --config path with ESC, BEL and a newline: one visible-escape stderr line, exit 2", () => {
    fs.writeFileSync(path.join(tmp, "a.md"), "plain text\n");
    const config = path.join(tmp, hostile);
    const r = runBuilt(["check", path.join(tmp, "a.md"), "--config", config]);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      `slop-detector: Config file not found: ${path.join(tmp, visible)}\n`,
    );
    expect(r.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(r.stderr).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });
});

// Explicit targets and symbolic links, through the built CLI with a working
// directory under os.tmpdir(): on macOS that directory is spelled
// /var/folders/... while the process working directory (and every real
// path) starts with /private, so containment must compare real paths.
describe("cli check explicit targets and symbolic links", () => {
  const builtEntry = path.join(packageRoot, "dist", "cli.js");
  const marker = "The checkout lives at /Users/someone/git/repo for now.\n";
  let base: string;
  let work: string;
  let outside: string;

  beforeAll(() => {
    ensureBuilt();
    base = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cli-link-"));
    work = path.join(base, "work");
    outside = path.join(base, "outside");
    fs.mkdirSync(path.join(work, "real"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "AGENTS.md"), `# Out\n\n${marker}`);
    fs.writeFileSync(path.join(work, "AGENTS.md"), `# In\n\n${marker}`);
    fs.writeFileSync(path.join(work, "real", "AGENTS.md"), `# In\n\n${marker}`);
    fs.symlinkSync(
      path.join(outside, "AGENTS.md"),
      path.join(work, "out-file.md"),
    );
    fs.symlinkSync(outside, path.join(work, "out-dir"));
    fs.symlinkSync("AGENTS.md", path.join(work, "CLAUDE.md"));
    fs.symlinkSync("real", path.join(work, "in-dir"));
  }, 180_000);

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  function runBuilt(args: string[]): {
    summary: {
      filesScanned: number;
      blockCount: number;
      warnings?: string[];
      notScanned?: { path: string; reason: string }[];
      violations: { path: string }[];
    };
    status: number | null;
    stderr: string;
  } {
    const r = spawnSync(
      process.execPath,
      [
        builtEntry,
        "check",
        "--format",
        "json",
        "--pack",
        "placement-slop",
        ...args,
      ],
      { cwd: work, encoding: "utf8" },
    );
    return {
      summary: JSON.parse(r.stdout),
      status: r.status,
      stderr: r.stderr,
    };
  }

  it("a file spelled inside that resolves outside is skipped with a warning, exit 0", () => {
    const r = runBuilt(["out-file.md"]);
    expect(r.status).toBe(0);
    expect(r.summary.filesScanned).toBe(0);
    expect(r.summary.violations).toEqual([]);
    expect(r.summary.warnings).toEqual([
      "skipped out-file.md: resolves outside the working directory (symbolic link)",
    ]);
    // The warning is joined by a `notScanned` entry naming the argument, so a
    // fail-closed caller accounts for the skipped path.
    expect(r.summary.notScanned).toEqual([
      { path: "out-file.md", reason: "outside-working-directory" },
    ]);
  });

  it("a directory spelled inside that resolves outside is skipped with a warning, exit 0", () => {
    const r = runBuilt(["out-dir"]);
    expect(r.status).toBe(0);
    expect(r.summary.filesScanned).toBe(0);
    expect(r.summary.warnings).toEqual([
      "skipped out-dir: resolves outside the working directory (symbolic link)",
    ]);
    expect(r.summary.notScanned).toEqual([
      { path: "out-dir", reason: "outside-working-directory" },
    ]);
  });

  it("a file below a symlinked directory that leads outside is skipped", () => {
    const r = runBuilt(["out-dir/AGENTS.md"]);
    expect(r.status).toBe(0);
    expect(r.summary.filesScanned).toBe(0);
    expect(r.summary.warnings).toEqual([
      "skipped out-dir/AGENTS.md: resolves outside the working directory (symbolic link)",
    ]);
    expect(r.summary.notScanned).toEqual([
      { path: "out-dir/AGENTS.md", reason: "outside-working-directory" },
    ]);
  });

  it("a skipped target leaves the other targets and their verdict alone", () => {
    const r = runBuilt(["out-file.md", "AGENTS.md"]);
    expect(r.status).toBe(1);
    expect(r.summary.filesScanned).toBe(1);
    expect(r.summary.blockCount).toBe(1);
    expect(r.summary.warnings).toEqual([
      "skipped out-file.md: resolves outside the working directory (symbolic link)",
    ]);
    expect(r.summary.notScanned).toEqual([
      { path: "out-file.md", reason: "outside-working-directory" },
    ]);
  });

  it("the same resolved path handed in twice is scanned once and named as a duplicate", () => {
    const r = runBuilt(["AGENTS.md", "./AGENTS.md"]);
    expect(r.summary.filesScanned).toBe(1);
    expect(r.summary.notScanned).toEqual([
      { path: "./AGENTS.md", reason: "duplicate" },
    ]);
  });

  it("a file spelled inside that resolves inside (AGENTS.md -> CLAUDE.md style) is scanned", () => {
    const r = runBuilt(["CLAUDE.md"]);
    expect(r.status).toBe(1);
    expect(r.summary.filesScanned).toBe(1);
    expect(r.summary.warnings).toBeUndefined();
    expect(r.summary.notScanned).toBeUndefined();
  });

  it("a directory spelled inside that resolves inside is scanned", () => {
    const r = runBuilt(["in-dir"]);
    expect(r.status).toBe(1);
    expect(r.summary.filesScanned).toBe(1);
    expect(r.summary.warnings).toBeUndefined();
  });

  it("a file spelled outside (absolute or `..`) is the caller's choice and is scanned", () => {
    for (const target of [
      path.join(outside, "AGENTS.md"),
      path.join("..", "outside", "AGENTS.md"),
    ]) {
      const r = runBuilt([target]);
      expect(r.status).toBe(1);
      expect(r.summary.filesScanned).toBe(1);
      expect(r.summary.warnings).toBeUndefined();
    }
  });

  it("a directory spelled outside (absolute or `..`) is the caller's choice and is scanned", () => {
    for (const target of [outside, path.join("..", "outside")]) {
      const r = runBuilt([target]);
      expect(r.status).toBe(1);
      expect(r.summary.filesScanned).toBe(1);
      expect(r.summary.warnings).toBeUndefined();
    }
  });

  it("a directory walk still never follows a symlink entry", () => {
    const r = runBuilt(["."]);
    // AGENTS.md and real/AGENTS.md; CLAUDE.md, out-file.md, out-dir and
    // in-dir are symlink entries the walk skips, as before.
    expect(r.summary.filesScanned).toBe(2);
    expect(r.summary.warnings).toBeUndefined();
    expect(r.summary.violations.every((v) => !v.path.includes("outside"))).toBe(
      true,
    );
  });
});

// The notScanned accounting through the built CLI: a handed-in path that is not
// scanned names itself with a reason, `filesScanned` plus `notScanned` accounts
// for every FILE argument, a directory never lists what is below it, and a run
// that scans everything prints no field at all. Benign content keeps the two
// default packs quiet, so the only signal in a run is the accounting.
describe("cli check notScanned reasons and accounting", () => {
  const builtEntry = path.join(packageRoot, "dist", "cli.js");
  let base: string;
  let work: string;

  beforeAll(() => {
    ensureBuilt();
    base = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cli-notscanned-"));
    work = path.join(base, "work");
    for (const d of [
      "dist",
      "vendor",
      "empty",
      "hasfiles",
      "onlybig",
      "mixdir",
    ]) {
      fs.mkdirSync(path.join(work, d), { recursive: true });
    }
    expect(spawnSync("mkfifo", [path.join(work, "yarn.lock")]).status).toBe(0);
    fs.writeFileSync(path.join(work, "keep.md"), "A plain sentence.\n");
    fs.writeFileSync(path.join(work, "dist", "x.js"), "// vendored\n");
    fs.writeFileSync(path.join(work, "vendor", "v.md"), "# Vendored\n");
    fs.writeFileSync(
      path.join(work, "hasfiles", "a.md"),
      "A plain sentence.\n",
    );
    fs.writeFileSync(
      path.join(work, "big.md"),
      Buffer.alloc(MAX_FILE_BYTES + 4096, 0x61),
    );
    fs.writeFileSync(
      path.join(work, "onlybig", "big.md"),
      Buffer.alloc(MAX_FILE_BYTES + 4096, 0x61),
    );
    fs.writeFileSync(path.join(work, "mixdir", "ok.md"), "A plain sentence.\n");
    fs.writeFileSync(
      path.join(work, "mixdir", "huge.md"),
      Buffer.alloc(MAX_FILE_BYTES + 4096, 0x61),
    );
    fs.writeFileSync(
      path.join(work, "cfg.yml"),
      'ignorePaths:\n  - "vendor/**"\n',
    );
    fs.writeFileSync(
      path.join(work, "both.yml"),
      'ignorePaths:\n  - "**/dist/**"\n',
    );
  }, 180_000);

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  function run(
    args: string[],
    format: "json" | "text" = "json",
  ): {
    status: number | null;
    stdout: string;
    summary: {
      filesScanned: number;
      notScanned?: { path: string; reason: string }[];
      warnings?: string[];
    };
  } {
    const r = spawnSync(
      process.execPath,
      [builtEntry, "check", "--format", format, ...args],
      { cwd: work, encoding: "utf8" },
    );
    return {
      status: r.status,
      stdout: r.stdout,
      summary:
        format === "json" && r.stdout ? JSON.parse(r.stdout) : ({} as never),
    };
  }

  const reasonCases: Array<{
    name: string;
    args: string[];
    scanned: number;
    notScanned: { path: string; reason: string }[];
  }> = [
    {
      name: "ignored-by-default for a file under a built-in ignore directory",
      args: ["dist/x.js"],
      scanned: 0,
      notScanned: [{ path: "dist/x.js", reason: "ignored-by-default" }],
    },
    {
      name: "no-files for a directory a built-in entry matches itself",
      args: ["dist"],
      scanned: 0,
      notScanned: [{ path: "dist", reason: "no-files" }],
    },
    {
      name: "ignored-by-config when only the config ignores it",
      args: ["-c", "cfg.yml", "vendor/v.md"],
      scanned: 0,
      notScanned: [{ path: "vendor/v.md", reason: "ignored-by-config" }],
    },
    {
      name: "no-files for an empty directory",
      args: ["empty"],
      scanned: 0,
      notScanned: [{ path: "empty", reason: "no-files" }],
    },
    {
      // Named like a built-in ignore entry: a special file never asks the lists.
      name: "no-files for a FIFO, whatever its name matches",
      args: ["yarn.lock"],
      scanned: 0,
      notScanned: [{ path: "yarn.lock", reason: "no-files" }],
    },
    {
      name: "too-large for an oversized file argument",
      args: ["big.md"],
      scanned: 0,
      notScanned: [{ path: "big.md", reason: "too-large" }],
    },
    {
      name: "ignored-by-default wins when the config also matches",
      args: ["-c", "both.yml", "dist/x.js"],
      scanned: 0,
      notScanned: [{ path: "dist/x.js", reason: "ignored-by-default" }],
    },
  ];
  for (const c of reasonCases) {
    it(c.name, () => {
      const r = run(c.args);
      expect(r.status).toBe(0);
      expect(r.summary.filesScanned).toBe(c.scanned);
      expect(r.summary.notScanned).toEqual(c.notScanned);
    });
  }

  it("accounts for every file argument: scanned plus notScanned equals the count", () => {
    // keep.md scanned; dist default-ignored; vendor config-ignored; big oversized.
    const r = run([
      "-c",
      "cfg.yml",
      "keep.md",
      "dist/x.js",
      "vendor/v.md",
      "big.md",
    ]);
    expect(r.summary.filesScanned).toBe(1);
    expect(r.summary.notScanned).toEqual([
      { path: "dist/x.js", reason: "ignored-by-default" },
      { path: "vendor/v.md", reason: "ignored-by-config" },
      { path: "big.md", reason: "too-large" },
    ]);
    expect(r.summary.filesScanned + (r.summary.notScanned?.length ?? 0)).toBe(
      4,
    );
  });

  it("a directory that scans at least one file yields no entry", () => {
    const r = run(["hasfiles"]);
    expect(r.summary.filesScanned).toBe(1);
    expect(r.summary.notScanned).toBeUndefined();
  });

  it("a directory of only oversized files names the directory, not the file", () => {
    const r = run(["onlybig"]);
    expect(r.summary.filesScanned).toBe(0);
    expect(r.summary.notScanned).toEqual([
      { path: "onlybig", reason: "no-files" },
    ]);
    // The oversized file below is named only by its existing size warning.
    expect(
      (r.summary.warnings ?? []).some(
        (w) => w.includes("onlybig/big.md") && w.includes("scan limit"),
      ),
    ).toBe(true);
  });

  it("a directory that scans one file but holds another oversized one lists no file", () => {
    // A scanned file plus an oversized file below the same directory: the
    // directory scanned, so it yields no entry, and the oversized file below
    // is named only by its warning (never as its own `notScanned` entry).
    const r = run(["mixdir"]);
    expect(r.summary.filesScanned).toBe(1);
    expect(r.summary.notScanned).toBeUndefined();
    expect(
      (r.summary.warnings ?? []).some(
        (w) => w.includes("mixdir/huge.md") && w.includes("scan limit"),
      ),
    ).toBe(true);
  });

  it("a run that scans every argument prints no notScanned field", () => {
    const r = run(["keep.md", "hasfiles/a.md"]);
    expect(r.summary.filesScanned).toBe(2);
    expect("notScanned" in r.summary).toBe(false);
  });

  it("text output adds one tally line only when a path was not scanned", () => {
    expect(run(["keep.md"], "text").stdout).not.toContain("not scanned");
    const skipped = run(["dist/x.js"], "text");
    expect(skipped.stdout).toContain(
      "slop-detector: 1 path(s) not scanned (ignored-by-default 1)",
    );
  });
});

// `--config` through a symbolic link, built CLI, working directory under
// os.tmpdir() (an alias of its real path on macOS).
describe("cli check --config and symbolic links", () => {
  const builtEntry = path.join(packageRoot, "dist", "cli.js");
  const fragment = "SECRET-FRAGMENT-QX7";
  let base: string;
  let work: string;
  let outside: string;

  beforeAll(() => {
    ensureBuilt();
    base = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cli-cfg-"));
    work = path.join(base, "work");
    outside = path.join(base, "outside");
    fs.mkdirSync(work);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(work, "a.md"), "# A\n\nPlain text.\n");
    fs.writeFileSync(
      path.join(work, "real.yml"),
      "packs:\n  agent-tics: true\n",
    );
    fs.writeFileSync(path.join(outside, "secret.yml"), `packs: [${fragment}\n`);
    fs.writeFileSync(path.join(outside, "secret.json"), `{"${fragment}": `);
    fs.writeFileSync(
      path.join(outside, "ok.yml"),
      "packs:\n  agent-tics: true\n",
    );
    fs.symlinkSync(
      path.join(outside, "secret.yml"),
      path.join(work, "slop.config.yml"),
    );
    fs.symlinkSync(
      path.join(outside, "secret.json"),
      path.join(work, "slop.config.json"),
    );
    fs.symlinkSync("real.yml", path.join(work, "alias.yml"));
  }, 180_000);

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  function runBuilt(args: string[]) {
    return spawnSync(
      process.execPath,
      [builtEntry, "check", "--format", "json", ...args, "a.md"],
      { cwd: work, encoding: "utf8" },
    );
  }

  for (const name of ["slop.config.yml", "slop.config.json"]) {
    it(`a ${name} spelled inside that resolves outside is refused (exit 2) without quoting it`, () => {
      const r = runBuilt(["--config", name]);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe(
        `slop-detector: refusing --config ${name}: resolves outside the working directory (symbolic link)\n`,
      );
      expect(r.stderr).not.toContain(fragment);
    });
  }

  it("an in-tree config symlink is loaded as before", () => {
    const r = runBuilt(["--config", "alias.yml"]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).filesScanned).toBe(1);
  });

  it("a config spelled outside the working directory is the caller's choice and is read", () => {
    const ok = runBuilt(["--config", path.join("..", "outside", "ok.yml")]);
    expect(ok.status).toBe(0);
    const bad = runBuilt(["--config", path.join(outside, "secret.yml")]);
    expect(bad.status).toBe(2);
    expect(bad.stderr).not.toContain("refusing");
  });

  it("a missing config still reports not found", () => {
    const r = runBuilt(["--config", "nope.yml"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("Config file not found");
  });

  // A key or a rule id the loader does not know is a setting that has no
  // effect, so the run ends as a usage error: exit 2, one stderr line that
  // names it with its place, and nothing scanned or printed on stdout.
  for (const [label, file, text, named] of [
    [
      "an unknown key",
      "typo-key.yml",
      'ignorePaths:\n  - "docs/**"\nnovel: 1\n',
      'unknown key "novel" at the top level',
    ],
    [
      "an unknown rule id",
      "typo-rule.yml",
      "rules:\n  prose-slop/em-dsh:\n    severity: block\n",
      'unknown rule id "prose-slop/em-dsh"',
    ],
  ] as const) {
    it(`a config with ${label} exits 2 with one stderr line and nothing scanned`, () => {
      fs.writeFileSync(path.join(work, file), text);
      const r = runBuilt(["--config", file]);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(named);
      expect(r.stderr.trimEnd().split("\n")).toHaveLength(1);
    });
  }
});
