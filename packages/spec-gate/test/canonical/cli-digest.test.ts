/** `spec-gate digest`, through the built CLI. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  COMMANDS_FILE,
  git,
  makeRepo,
  runBounded,
  tempDir,
} from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const fixtures = fileURLToPath(
  new URL("../fixtures/golden-digest/", import.meta.url),
);
const expected = JSON.parse(
  fs.readFileSync(path.join(fixtures, "expected.json"), "utf8"),
) as { base: string };
const baseCommands = fs.readFileSync(
  path.join(fixtures, "repo", COMMANDS_FILE),
  "utf8",
);
const laterCommands = fs.readFileSync(
  path.join(fixtures, "alt/commands.later.yaml"),
  "utf8",
);
const baseSpec = fs.readFileSync(path.join(fixtures, "base/spec.md"), "utf8");
const baseRef = /^commands_ref: ([0-9a-f]+)$/m.exec(baseSpec)![1]!;

const cli = (args: string[], cwd: string) =>
  runBounded(process.execPath, [cliPath, ...args], { cwd });

let scratch = "";
/** A repository whose first commit is `commands_ref` and whose head is a later commit. */
let repo = "";
/** A spec directory inside that repository, untracked. */
let inside = "";
/** The same spec directory outside any repository. */
let outside = "";

beforeAll(async () => {
  scratch = tempDir("spec-gate-cli-");
  const made = await makeRepo(scratch, [
    [{ path: COMMANDS_FILE, content: baseCommands }],
    [{ path: COMMANDS_FILE, content: laterCommands }],
  ]);
  repo = made.dir;
  expect(made.shas[0]).toBe(baseRef);
  inside = path.join(repo, "specs", "golden-sample");
  fs.mkdirSync(path.dirname(inside), { recursive: true });
  fs.cpSync(path.join(fixtures, "base"), inside, { recursive: true });
  outside = path.join(scratch, "elsewhere");
  fs.cpSync(path.join(fixtures, "base"), outside, { recursive: true });
}, 60_000);

afterAll(() => {
  if (scratch !== "") fs.rmSync(scratch, { recursive: true, force: true });
});

describe("spec-gate digest", () => {
  it("is listed by --help, with its arguments and --repo", async () => {
    const top = await cli(["--help"], scratch);
    expect(top.code).toBe(0);
    expect(top.stdout).toMatch(/^\s+digest\b/m);
    const own = await cli(["digest", "--help"], scratch);
    expect(own.code).toBe(0);
    expect(own.stdout).toContain("<spec-dir>");
    expect(own.stdout).toContain("--repo <path>");
    expect(own.stdout).toContain("--probe-commands <path>");
  });

  it("prints the digest and nothing else, and exits 0", async () => {
    const run = await cli(["digest", "specs/golden-sample"], repo);
    expect(run.timedOut).toBe(false);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(`${expected.base}\n`);
    expect(run.stderr).toBe("");
  });

  it("reads commands_ref, not the later head commit that changed the commands", async () => {
    // The head of the repository holds a different typecheck argv.
    const head = fs.readFileSync(path.join(repo, COMMANDS_FILE), "utf8");
    expect(head).toBe(laterCommands);
    const run = await cli(["digest", inside], scratch);
    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe(expected.base);
  });

  it("takes the repository from the git top level of the spec directory when --repo is absent", async () => {
    // `outside` has no repository: this is the only difference.
    const without = await cli(["digest", outside], scratch);
    expect(without.code).toBe(2);
    expect(without.stderr).toContain("[repo-not-found]");
    const within = await cli(["digest", inside], scratch);
    expect(within.code).toBe(0);
  });

  it("takes --repo when it is given, and it wins over the top level", async () => {
    const run = await cli(["digest", outside, "--repo", repo], scratch);
    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe(expected.base);
    // A --repo without the commit wins too: the top level would have worked.
    const empty = (
      await makeRepo(scratch, [[{ path: "README.md", content: "x\n" }]])
    ).dir;
    const lost = await cli(["digest", inside, "--repo", empty], scratch);
    expect(lost.code).toBe(2);
    expect(lost.stderr).toContain("[commands-ref-unresolvable]");
  });

  it("prints no digest and exits 1 on a format error, and says which file", async () => {
    const dir = path.join(scratch, "bad-spec");
    fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "spec.md"), "no frontmatter\n");
    const run = await cli(["digest", dir, "--repo", repo], scratch);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[spec-invalid]");
    expect(run.stderr).toContain("[missing-frontmatter] spec.md");
  });

  it("prints no digest on an unresolvable commands_ref", async () => {
    const dir = path.join(scratch, "bad-ref");
    fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
    const spec = path.join(dir, "spec.md");
    fs.writeFileSync(spec, baseSpec.replace(baseRef, `${"3".repeat(39)}c`));
    const run = await cli(["digest", dir, "--repo", repo], scratch);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[commands-ref-unresolvable]");
  });

  it("prints no digest when the commands file is missing at commands_ref", async () => {
    const bare = await makeRepo(scratch, [
      [{ path: "README.md", content: "x\n" }],
    ]);
    const dir = path.join(scratch, "no-commands");
    fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "spec.md"),
      baseSpec.replace(baseRef, bare.shas[0]!),
    );
    const run = await cli(["digest", dir, "--repo", bare.dir], scratch);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[commands-file-missing]");
  });

  it("prints no digest when the spec directory is missing", async () => {
    const run = await cli(["digest", path.join(scratch, "nope")], scratch);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[spec-dir-invalid]");
  });

  it("rejects a missing argument, an unknown option and an extra argument as usage errors that exit 2, with no digest", async () => {
    const none = await cli(["digest"], scratch);
    expect(none.code).toBe(2);
    expect(none.stdout).toBe("");
    expect(none.stderr).toContain("missing required argument");
    const unknown = await cli(["digest", inside, "--nope"], scratch);
    expect(unknown.code).toBe(2);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toContain("unknown option");
    const extra = await cli(["digest", inside, outside], scratch);
    expect(extra.code).toBe(2);
    expect(extra.stdout).toBe("");
  });

  it("gives the same digest on every run", async () => {
    const a = await cli(["digest", inside], scratch);
    const b = await cli(["digest", inside], scratch);
    expect(a.stdout).toBe(b.stdout);
  });
});

describe("spec-gate digest: the exit code", () => {
  /** A copy of the base spec with `files` replacing or adding inputs; `ref` replaces commands_ref. */
  const specWith = (
    name: string,
    files: Record<string, string | Buffer>,
    ref?: string,
  ): string => {
    const dir = path.join(scratch, name);
    fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
    if (ref !== undefined) {
      fs.writeFileSync(
        path.join(dir, "spec.md"),
        baseSpec.replace(baseRef, ref),
      );
    }
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, file), content);
    }
    return dir;
  };

  it("0: a clean run prints the digest", async () => {
    const run = await cli(["digest", inside], scratch);
    expect([run.code, run.stdout.trim(), run.stderr]).toEqual([
      0,
      expected.base,
      "",
    ]);
  });

  it("1: a testplan.yaml that does not parse is a content error", async () => {
    const dir = specWith("exit-testplan", { "testplan.yaml": "not: a list\n" });
    const run = await cli(["digest", dir, "--repo", repo], scratch);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[testplan-invalid]");
  });

  it("1: a commands file that does not parse is a content error", async () => {
    const made = await makeRepo(scratch, [
      [
        {
          path: COMMANDS_FILE,
          content: 'commands:\n  typecheck: "npm run x"\n',
        },
      ],
    ]);
    const dir = specWith("exit-commands-invalid", {}, made.shas[0]!);
    const run = await cli(["digest", dir, "--repo", made.dir], scratch);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[commands-file-invalid]");
  });

  it("1: a row that names a command the commands file lacks is a content error", async () => {
    const made = await makeRepo(scratch, [
      [
        {
          path: COMMANDS_FILE,
          content: 'commands:\n  other:\n    argv: ["true"]\n',
        },
      ],
    ]);
    const dir = specWith("exit-command-unknown", {}, made.shas[0]!);
    const run = await cli(["digest", dir, "--repo", made.dir], scratch);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[command-ref-unknown]");
  });

  it("2: an input that does not exist cannot be read", async () => {
    const dir = specWith("exit-missing-input", {});
    fs.rmSync(path.join(dir, "testplan.yaml"));
    const run = await cli(["digest", dir, "--repo", repo], scratch);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[input-missing]");
  });

  it("2: an input that is not UTF-8 cannot be read", async () => {
    const dir = specWith("exit-not-utf8", {
      "spec.md": Buffer.concat([
        fs.readFileSync(path.join(fixtures, "base/spec.md")),
        Buffer.from([0xff, 0xfe]),
      ]),
    });
    const run = await cli(["digest", dir, "--repo", repo], scratch);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[input-not-utf8]");
  });

  // Each row makes `spec.md` itself unusable. The shared reader decides
  // both on the descriptor: the link is refused by the open itself
  // (`O_NOFOLLOW`), the size before the first byte is read.
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  type MakeInput = (target: string) => void;
  const inputRefusals: [string, MakeInput, string][] = [
    [
      "a link, refused at the open",
      (dir) => {
        fs.writeFileSync(path.join(dir, "real.md"), baseSpec);
        fs.rmSync(path.join(dir, "spec.md"));
        fs.symlinkSync("real.md", path.join(dir, "spec.md"));
      },
      "input-not-regular",
    ],
    [
      "a directory in place of the file",
      (dir) => {
        fs.rmSync(path.join(dir, "spec.md"));
        fs.mkdirSync(path.join(dir, "spec.md"));
      },
      "input-not-regular",
    ],
    [
      "over the size limit",
      (dir) =>
        fs.appendFileSync(
          path.join(dir, "spec.md"),
          `${"#".repeat(4 * 1024 * 1024)}\n`,
        ),
      "input-too-large",
    ],
  ];
  inputRefusals.forEach(([what, make, code], i) => {
    it(`2: a spec.md that is ${what} cannot be read`, async () => {
      const dir = specWith(`exit-input-${i}`, {});
      make(dir);
      const run = await cli(["digest", dir, "--repo", repo], scratch);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(`[${code}]`);
    });
  });

  // Without read permission the open fails before the descriptor can tell what
  // the name is.
  const closedInputs: [string, MakeInput, string][] = [
    [
      "a directory",
      (file) => {
        fs.rmSync(file);
        fs.mkdirSync(file);
      },
      "[input-not-regular]",
    ],
    [
      "over the size limit",
      (file) => fs.truncateSync(file, 4 * 1024 * 1024 + 1),
      "[input-too-large]",
    ],
    [
      "a regular file",
      () => {},
      "[input-unreadable]: spec.md cannot be read: EACCES",
    ],
  ];
  closedInputs.forEach(([what, make, says], i) => {
    it.skipIf(process.getuid?.() === 0)(
      `2: a spec.md without read permission that is ${what} is named as what it is`,
      async () => {
        const dir = specWith(`exit-closed-${i}`, {});
        const file = path.join(dir, "spec.md");
        make(file);
        fs.chmodSync(file, 0o000);
        try {
          const run = await cli(["digest", dir, "--repo", repo], scratch);
          expect(run.code).toBe(2);
          expect(run.stderr).toContain(says);
        } finally {
          fs.chmodSync(file, 0o700);
        }
      },
    );
  });

  it("2: a spec directory outside a repository without --repo is a git failure", async () => {
    const run = await cli(["digest", outside], scratch);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("[repo-not-found]");
  });

  it("2: a --repo that is not a git work tree is a repository failure", async () => {
    const run = await cli(
      ["digest", inside, "--repo", path.join(scratch, "no-such-repo")],
      scratch,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[repo-invalid]");
  });
});

describe("spec-gate digest: where the commands file is looked up", () => {
  /** A copy of the base spec whose commands_ref is `ref`. */
  const specAt = (name: string, ref: string): string => {
    const dir = path.join(scratch, name);
    fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "spec.md"), baseSpec.replace(baseRef, ref));
    return dir;
  };

  it("resolves the commands file from the repository root, whatever subdirectory --repo names", async () => {
    // A decoy file with other argv lists sits in a subdirectory and in a
    // second one; the real file is at the top.
    const made = await makeRepo(scratch, [
      [
        { path: COMMANDS_FILE, content: baseCommands },
        { path: `decoy/${COMMANDS_FILE}`, content: laterCommands },
      ],
    ]);
    fs.mkdirSync(path.join(made.dir, "plain"));
    const spec = specAt("spec-decoy", made.shas[0]!);
    const top = await cli(["digest", spec, "--repo", made.dir], scratch);
    expect(top.code).toBe(0);
    for (const sub of ["decoy", "plain"]) {
      const run = await cli(
        ["digest", spec, "--repo", path.join(made.dir, sub)],
        scratch,
      );
      expect(run.stderr, sub).toBe("");
      expect(run.stdout, sub).toBe(top.stdout);
    }
  });

  it("refuses a bare repository and a git directory: only a work tree is read", async () => {
    const bare = path.join(scratch, "bare.git");
    await git(scratch, ["clone", "-q", "--bare", repo, bare]);
    for (const target of [bare, path.join(repo, ".git")]) {
      const run = await cli(["digest", outside, "--repo", target], scratch);
      expect(run.code, target).toBe(2);
      expect(run.stdout, target).toBe("");
      expect(run.stderr, target).toContain("[repo-invalid]");
    }
  });

  it("refuses a 40-digit prefix of a SHA-256 commit id", async (ctx) => {
    const dir = path.join(scratch, "sha256-repo");
    fs.mkdirSync(dir);
    try {
      await git(dir, ["init", "-q", "--object-format=sha256"]);
    } catch {
      // The installed git cannot make a SHA-256 repository.
      ctx.skip();
    }
    fs.mkdirSync(path.join(dir, ".spec-gate"));
    fs.writeFileSync(path.join(dir, COMMANDS_FILE), baseCommands);
    await git(dir, ["add", "-A"]);
    await git(dir, ["commit", "-q", "-m", "commands"]);
    const full = await git(dir, ["rev-parse", "HEAD"]);
    expect(full).toMatch(/^[0-9a-f]{64}$/);
    const whole = await cli(
      ["digest", specAt("spec-sha256-full", full), "--repo", dir],
      scratch,
    );
    expect(whole.stderr).toBe("");
    expect(whole.code).toBe(0);
    const prefix = await cli(
      [
        "digest",
        specAt("spec-sha256-prefix", full.slice(0, 40)),
        "--repo",
        dir,
      ],
      scratch,
    );
    expect(prefix.code).toBe(2);
    expect(prefix.stdout).toBe("");
    expect(prefix.stderr).toContain("[commands-ref-unresolvable]");
  });

  it("refuses a branch whose name looks like a 64-digit commit id", async () => {
    // Works on every git: the name passes the commit-id pattern and resolves
    // to a commit, but it is a moving ref, not the object id itself.
    const made = await makeRepo(scratch, [
      [{ path: COMMANDS_FILE, content: baseCommands }],
    ]);
    const name = "a".repeat(64);
    await git(made.dir, ["branch", name, made.shas[0]!]);
    const run = await cli(
      ["digest", specAt("spec-hex-branch", name), "--repo", made.dir],
      scratch,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("[commands-ref-unresolvable]");
  });
});

describe("spec-gate digest --probe-commands", () => {
  const stamp = (file: string, bytes: string | Buffer) =>
    `spec-gate digest: probe mode: the command set was read from ${file} ` +
    `(sha256:${createHash("sha256").update(bytes).digest("hex")}), ` +
    "not from .spec-gate/commands.yaml at commands_ref; this digest is not valid " +
    "for propose, approve-check, export or closure\n";

  /** Writes `content` to `rel` below `dir`, creating its directory. */
  const put = (dir: string, rel: string, content: string | Buffer): string => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  it("reads the probe file instead of commands_ref: the committed set gives the committed digest, another set another one", async () => {
    // `repo` holds baseCommands at commands_ref; the probe files are untracked.
    put(repo, "probe/same.yaml", baseCommands);
    put(repo, "probe/later.yaml", laterCommands);
    // An absolute path through the temporary directory (a link on some
    // systems above the work tree) is read like a relative one.
    const same = await cli(
      [
        "digest",
        inside,
        "--probe-commands",
        path.join(repo, "probe/same.yaml"),
      ],
      scratch,
    );
    expect([same.code, same.stdout, same.stderr]).toEqual([
      0,
      `${expected.base}\n`,
      stamp("probe/same.yaml", baseCommands),
    ]);
    const later = await cli(
      ["digest", "specs/golden-sample", "--probe-commands", "probe/later.yaml"],
      repo,
    );
    expect(later.code).toBe(0);
    expect(later.stderr).toBe(stamp("probe/later.yaml", laterCommands));
    expect(later.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    expect(later.stdout).not.toBe(`${expected.base}\n`);
  });

  it("reads a probe path spelled in another case than the one on disk, on a volume that folds case", async (ctx) => {
    /** Whether `dir`'s volume folds case: make `CaseProbe`, read `caseprobe`. */
    const foldsCase = (dir: string): boolean => {
      const made = path.join(dir, "CaseProbe");
      fs.mkdirSync(made);
      const folds = fs.existsSync(path.join(dir, "caseprobe"));
      fs.rmSync(made, { recursive: true, force: true });
      return folds;
    };
    put(repo, "casefold/later.yaml", laterCommands);
    if (!foldsCase(repo)) ctx.skip();
    // The path of the work tree itself in another case, and a component below
    // it in another case: the containment test compares real paths with the
    // case the file system gives, so both are the one file. The stamp names
    // the file as it was given, below the work tree.
    const top = path.basename(repo);
    const givenAbove = path.join(repo.toUpperCase(), "casefold/later.yaml");
    expect(givenAbove).not.toBe(path.join(repo, "casefold/later.yaml"));
    const fromAbove = await cli(
      ["digest", inside, "--probe-commands", givenAbove],
      scratch,
    );
    expect([fromAbove.code, fromAbove.stderr]).toEqual([
      0,
      stamp("casefold/later.yaml", laterCommands),
    ]);
    expect(fromAbove.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    expect(top).not.toBe(top.toUpperCase());
    const fromBelow = await cli(
      [
        "digest",
        "specs/golden-sample",
        "--probe-commands",
        "CASEFOLD/later.yaml",
      ],
      repo,
    );
    expect([fromBelow.code, fromBelow.stderr]).toEqual([
      0,
      stamp("CASEFOLD/later.yaml", laterCommands),
    ]);
    expect(fromBelow.stdout).toBe(fromAbove.stdout);
  });

  it("gives a digest where .spec-gate/commands.yaml is missing at commands_ref", async () => {
    const bare = await makeRepo(scratch, [
      [{ path: "README.md", content: "x\n" }],
    ]);
    const dir = path.join(bare.dir, "specs", "probe-only");
    fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "spec.md"),
      baseSpec.replace(baseRef, bare.shas[0]!),
    );
    put(bare.dir, "draft/commands.yaml", baseCommands);
    const without = await cli(["digest", dir], scratch);
    expect(without.code).toBe(2);
    expect(without.stderr).toContain("[commands-file-missing]");
    const probe = await cli(
      ["digest", dir, "--probe-commands", "draft/commands.yaml"],
      bare.dir,
    );
    expect(probe.code).toBe(0);
    expect(probe.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    expect(probe.stderr).toBe(stamp("draft/commands.yaml", baseCommands));
  });

  it("reads the probe file for a spec without static rows: a valid one is stamped, a missing one is refused", async () => {
    const made = await makeRepo(scratch, [
      [{ path: COMMANDS_FILE, content: baseCommands }],
    ]);
    const dir = path.join(made.dir, "specs", "no-static");
    fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "spec.md"),
      baseSpec.replace(baseRef, made.shas[0]!),
    );
    const plan = fs.readFileSync(path.join(dir, "testplan.yaml"), "utf8");
    const withoutStatic = plan.replace(/- id: TP-4\n(?: {2}.*\n)+/, "");
    expect(withoutStatic).not.toContain("check_command_ref");
    fs.writeFileSync(path.join(dir, "testplan.yaml"), withoutStatic);
    put(made.dir, "draft/commands.yaml", laterCommands);

    const bare = await cli(["digest", dir], made.dir);
    expect(bare.code).toBe(0);
    const probe = await cli(
      ["digest", dir, "--probe-commands", "draft/commands.yaml"],
      made.dir,
    );
    expect([probe.code, probe.stdout, probe.stderr]).toEqual([
      0,
      bare.stdout,
      stamp("draft/commands.yaml", laterCommands),
    ]);

    const missing = await cli(
      ["digest", dir, "--probe-commands", "draft/none.yaml"],
      made.dir,
    );
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("[input-missing]");
  });

  // Each row: the probe file set up below the work tree, the path given
  // (relative to it), the exit code and the error code. Nothing is printed
  // on stdout for any of them.
  const refusals: [
    string,
    // The base no-unused-vars rule reads the names in a signature as variables.
    // eslint-disable-next-line no-unused-vars
    (top: string) => void,
    string,
    1 | 2,
    string,
  ][] = [
    ["missing", () => {}, "refuse/none.yaml", 2, "input-missing"],
    [
      "a link to a regular file",
      (top) => {
        put(top, "refuse/real.yaml", baseCommands);
        fs.symlinkSync("real.yaml", path.join(top, "refuse/link.yaml"));
      },
      "refuse/link.yaml",
      2,
      "input-not-regular",
    ],
    [
      "a file below a directory that is a link",
      (top) => {
        put(top, "refuse/real/commands.yaml", baseCommands);
        fs.symlinkSync("real", path.join(top, "refuse/linked"));
      },
      "refuse/linked/commands.yaml",
      2,
      "input-not-regular",
    ],
    [
      "a file below a link back to the top level",
      (top) => {
        put(top, "refuse/back/commands.yaml", baseCommands);
        fs.symlinkSync(top, path.join(top, "refuse/self"));
      },
      "refuse/self/refuse/back/commands.yaml",
      2,
      "input-not-regular",
    ],
    [
      "a directory",
      (top) =>
        fs.mkdirSync(path.join(top, "refuse/dir.yaml"), { recursive: true }),
      "refuse/dir.yaml",
      2,
      "input-not-regular",
    ],
    [
      "not UTF-8",
      (top) =>
        put(
          top,
          "refuse/latin1.yaml",
          Buffer.concat([Buffer.from(baseCommands), Buffer.from([0xff])]),
        ),
      "refuse/latin1.yaml",
      2,
      "input-not-utf8",
    ],
    [
      "over 4 MiB",
      (top) => put(top, "refuse/big.yaml", `#${"x".repeat(4 * 1024 * 1024)}\n`),
      "refuse/big.yaml",
      2,
      "input-too-large",
    ],
    [
      "outside the work tree",
      () => put(scratch, "outside.yaml", baseCommands),
      "../outside.yaml",
      2,
      "probe-outside-work-tree",
    ],
    [
      "a command set that does not parse",
      (top) =>
        put(top, "refuse/bad.yaml", 'commands:\n  typecheck: "npm run x"\n'),
      "refuse/bad.yaml",
      1,
      "commands-file-invalid",
    ],
    [
      "a command set without the command a row names",
      (top) =>
        put(
          top,
          "refuse/other.yaml",
          'commands:\n  other:\n    argv: ["true"]\n',
        ),
      "refuse/other.yaml",
      1,
      "command-ref-unknown",
    ],
  ];

  it.each(refusals)(
    "refuses a probe file that is %s",
    async (_what, setUp, given, exit, code) => {
      const made = await makeRepo(scratch, [
        [{ path: COMMANDS_FILE, content: baseCommands }],
      ]);
      const dir = path.join(made.dir, "specs", "s");
      fs.cpSync(path.join(fixtures, "base"), dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "spec.md"),
        baseSpec.replace(baseRef, made.shas[0]!),
      );
      setUp(made.dir);
      const run = await cli(
        ["digest", dir, "--probe-commands", given],
        made.dir,
      );
      expect(run.code).toBe(exit);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(`[${code}]`);
      expect(run.stderr).not.toContain("probe mode");
    },
  );
});
