/**
 * No output of spec-gate shows the value of GITHUB_TOKEN. The writers of
 * `src/cli.ts` see to it, so this holds the built command to it, one row per
 * call that prints a path or a name nobody typed, and holds the lint rule
 * that keeps every write on those writers. A file of its own: the rows need
 * the repositories of several verb suites.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { proposeSpecDir } from "../src/state/index.js";
import { git, runBounded } from "./canonical/helpers.js";
import { makeDriftRepo } from "./drift/helpers.js";
import { GATE_VERSION } from "./gate-version.js";
import {
  REMOTE_MAIN,
  Repo,
  plainHistory,
  specFiles,
} from "./lint/git-helpers.js";
import { scratch, validFiles } from "./lint/helpers.js";
import { ID, rooted } from "./specs-root/helpers.js";
import { commitSpec, draftRepo, gitOf } from "./state/helpers.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const TOKEN = "madeUpToken0123";
/** A token with a character outside ASCII, as a path of a repository can hold it. */
const UMLAUT = "madeÜpToken0123";
const HELD = "(withheld: it holds GITHUB_TOKEN)";
const FLAGS = ["--default-ref", REMOTE_MAIN];
/** The flags of a run from a spec directory two levels below the top. */
const FROM_SPEC = ["--repo", "../..", ...FLAGS];
const FROM_TOP = ["--repo", ".", ...FLAGS];

interface Call {
  args: string[];
  cwd?: string;
  /** The value of GITHUB_TOKEN; `TOKEN` without one. */
  token?: string;
}

async function run(call: Call) {
  const result = await runBounded(process.execPath, [cliPath, ...call.args], {
    ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
    env: { ...process.env, GITHUB_TOKEN: call.token ?? TOKEN },
    timeoutMs: 60_000,
  });
  expect(result.timedOut).toBe(false);
  return result;
}

/** An empty directory named with the token. */
function tokenDir(): string {
  const dir = path.join(scratch(), TOKEN);
  fs.mkdirSync(dir);
  return dir;
}

/** The repository at `from`, moved below a directory named with the token. */
function underToken(from: string): string {
  const to = path.join(tokenDir(), "repo");
  fs.renameSync(from, to);
  return to;
}

/** A draft repository whose spec directory is named with the token, uncommitted. */
async function renamedSpec(): Promise<{ repo: Repo; spec: string }> {
  const { repo } = await draftRepo();
  const spec = path.join(repo.dir, "specs", TOKEN);
  fs.renameSync(repo.spec, spec);
  return { repo, spec };
}

/** A spec of the working tree off the layout of a spec root named with the token. */
async function offLayout(): Promise<string> {
  const s = await rooted(TOKEN, { at: `specs/${ID}`, propose: false });
  return s.dir;
}

/** A spec directory named with the token in a repository with the default root. */
async function tokenSpec() {
  return rooted(null, { at: `specs/${TOKEN}`, propose: false });
}

// Each row: the call, its exit code, and what the output says in place of the
// token. The exit code is that of the same call without the withholding.
const calls: [string, () => Promise<Call>, number, string | RegExp][] = [
  [
    "digest: a commands_ref that is no commit, below a directory of the top level",
    async () => {
      const { repo } = await draftRepo();
      const spec = path.join(repo.spec, "spec.md");
      fs.writeFileSync(
        spec,
        fs
          .readFileSync(spec, "utf8")
          .replace(/^commands_ref: .*$/m, `commands_ref: ${"a".repeat(40)}`),
      );
      return { args: ["digest", "specs/s1"], cwd: underToken(repo.dir) };
    },
    2,
    `${HELD}\n`,
  ],
  [
    "digest: a spec.md that cannot be read",
    async () => {
      const { repo } = await draftRepo();
      fs.chmodSync(path.join(repo.spec, "spec.md"), 0o000);
      return { args: ["digest", "specs/s1"], cwd: underToken(repo.dir) };
    },
    2,
    `${HELD}\n`,
  ],
  [
    "digest: a directory without spec.md",
    async () => ({ args: ["digest", "."], cwd: tokenDir() }),
    2,
    `${HELD}\n`,
  ],
  [
    "digest: a spec directory outside a work tree",
    async () => {
      const cwd = tokenDir();
      for (const name of ["spec.md", "testplan.yaml"]) {
        fs.writeFileSync(path.join(cwd, name), validFiles()[name]!);
      }
      return { args: ["digest", "."], cwd };
    },
    2,
    `${HELD}\n`,
  ],
  [
    "propose: a bindings.log that git ignores, under the spec root",
    async () => {
      const s = await rooted(TOKEN, { propose: false });
      fs.writeFileSync(path.join(s.dir, ".gitignore"), "*.log\n");
      return { args: ["propose", ".", ...FROM_SPEC], cwd: s.spec };
    },
    2,
    `${HELD}\n`,
  ],
  [
    "propose: a spec directory off the layout of the spec root",
    async () => ({
      args: ["propose", `specs/${ID}`, ...FROM_TOP],
      cwd: await offLayout(),
    }),
    2,
    `${HELD}\n`,
  ],
  [
    "bind: off the layout",
    async () => ({
      args: ["bind", `specs/${ID}`, "TP-1", "--status", "new"],
      cwd: await offLayout(),
    }),
    2,
    `${HELD}\n`,
  ],
  [
    "answer: off the layout",
    async () => ({
      args: [
        "answer",
        `specs/${ID}`,
        "QN-1",
        "--answer",
        "yes",
        "--channel",
        "chat",
        "--author",
        "alice",
      ],
      cwd: await offLayout(),
    }),
    2,
    `${HELD}\n`,
  ],
  [
    "coldread archive: off the layout",
    async () => ({
      args: ["coldread", "archive", `specs/${ID}`],
      cwd: await offLayout(),
    }),
    2,
    `${HELD}\n`,
  ],
  [
    "the lock message of a held spec directory",
    async () => {
      const s = await tokenSpec();
      fs.writeFileSync(
        path.join(s.dir, "specs", `.${TOKEN}.spec-gate-lock`),
        "",
      );
      return { args: ["propose", ".", ...FROM_SPEC], cwd: s.spec };
    },
    2,
    `${HELD}\n`,
  ],
  [
    "export: a spec that is not merged",
    async () => ({
      args: ["export", ".", "--format", "ow", ...FROM_SPEC],
      cwd: (await renamedSpec()).spec,
    }),
    2,
    `${HELD}\n`,
  ],
  [
    "drift: a spec that is not merged",
    async () => {
      const { repo, spec } = await renamedSpec();
      const to = await repo.sh("rev-parse", REMOTE_MAIN);
      return { args: ["drift", ".", ...FROM_SPEC, "--to", to], cwd: spec };
    },
    2,
    `${HELD}\n`,
  ],
  [
    "closure: a spec that is not merged, without --github-repo",
    async () => {
      const { repo, spec } = await renamedSpec();
      const start = await repo.sh("rev-parse", REMOTE_MAIN);
      return {
        args: ["closure", ".", ...FROM_SPEC, "--start", start],
        cwd: spec,
      };
    },
    2,
    `${HELD}\n`,
  ],
  [
    "lint: a changed path under .spec-gate/",
    async () => {
      const { repo, c1 } = await plainHistory();
      await repo.commit(
        { [`.spec-gate/${TOKEN}`]: "x\n", ...specFiles({ base: c1, ref: c1 }) },
        "spec and config",
      );
      return { args: ["lint", "specs/s1", ...FROM_TOP], cwd: repo.dir };
    },
    1,
    `"rule":"spec-changes-config","level":"error","file":"${HELD}"`,
  ],
  [
    "lint: the other spec directory of the diff base",
    async () => {
      const { repo } = await draftRepo();
      const proposed = proposeSpecDir(repo.spec, gitOf(repo));
      if (proposed.kind !== "written") throw new Error("not proposed");
      await repo.sh("mv", "specs/s1", `specs/${TOKEN}`);
      await commitSpec(repo, "the directory holds the token");
      const merged = await repo.head();
      await repo.setRef(REMOTE_MAIN, merged);
      await repo.checkout("move", merged);
      await repo.sh("mv", `specs/${TOKEN}`, "specs/s2");
      await repo.sh("rm", "-q", "-f", "specs/s2/bindings.log");
      await commitSpec(repo, "move and drop the log");
      return { args: ["lint", "specs/s2", ...FROM_TOP], cwd: repo.dir };
    },
    1,
    `"code":"spec-moved","message":"${HELD}"`,
  ],
  [
    "lint: an entry of evidence/",
    async () => {
      const { repo } = await draftRepo({ [`evidence/${TOKEN}.txt`]: "x\n" });
      return { args: ["lint", "specs/s1"], cwd: repo.dir };
    },
    1,
    `"file":"${HELD}"`,
  ],
  [
    "lint: the spec root",
    async () => ({
      args: ["lint", `specs/${ID}`, "--final", ...FROM_TOP],
      cwd: await offLayout(),
    }),
    1,
    `"message":"${HELD}"`,
  ],
  [
    "lint: a bindings.log that git ignores",
    async () => {
      const s = await rooted(TOKEN, { propose: false });
      fs.writeFileSync(path.join(s.dir, ".gitignore"), "*.log\n");
      fs.writeFileSync(path.join(s.spec, "bindings.log"), "a log line\n");
      return { args: ["lint", ".", "--final", ...FROM_SPEC], cwd: s.spec };
    },
    1,
    `"message":"${HELD}"`,
  ],
  [
    "drift: a hit path",
    async () => {
      const r = await makeDriftRepo({
        steps: [{ [`src/auth/${TOKEN}.ts`]: "t\n" }],
      });
      return {
        args: ["drift", "specs/s1", ...FROM_TOP, "--to", r.default],
        cwd: r.dir,
      };
    },
    1,
    `"path":"${HELD}","nongoals":["NG-1"]`,
  ],
  [
    "repo-check: a removed spec and its log",
    async () => {
      const repo = await repoCheckBase({
        [`${TOKEN}/spec.md`]: proposedSpec(),
        [`${TOKEN}/bindings.log`]: "a log line\n",
      });
      await repo.commit(
        { [`${TOKEN}/spec.md`]: null, [`${TOKEN}/bindings.log`]: null },
        "remove",
      );
      return { args: ["repo-check", ...FROM_TOP], cwd: repo.dir };
    },
    1,
    `"path":"${HELD}","code":"spec-removed"`,
  ],
  [
    "repo-check: a token outside ASCII in the path of a removed spec",
    async () => {
      const repo = await repoCheckBase({
        [`${UMLAUT}/spec.md`]: proposedSpec(),
        [`${UMLAUT}/bindings.log`]: "a log line\n",
      });
      await repo.commit(
        { [`${UMLAUT}/spec.md`]: null, [`${UMLAUT}/bindings.log`]: null },
        "remove",
      );
      return {
        args: ["repo-check", ...FROM_TOP],
        cwd: repo.dir,
        token: UMLAUT,
      };
    },
    1,
    `"path":"${HELD}","code":"log-removed"`,
  ],
  [
    "repo-check: a token outside ASCII in the path of a spec without a log",
    async () => {
      const repo = await repoCheckBase({ "x.txt": "x\n" });
      await repo.commit({ [`specs/${UMLAUT}/spec.md`]: proposedSpec() }, "add");
      return {
        args: ["repo-check", ...FROM_TOP],
        cwd: repo.dir,
        token: UMLAUT,
      };
    },
    1,
    `"path":"${HELD}","code":"log-missing"`,
  ],
  [
    "repo-check: a moved spec root",
    async () => {
      const repo = await repoCheckBase({
        ".spec-gate/config.yaml": `specs_root: ${TOKEN}\n`,
        [`${TOKEN}/a/spec.md`]: proposedSpec(),
        [`${TOKEN}/a/bindings.log`]: "a log line\n",
      });
      await repo.commit(
        { ".spec-gate/config.yaml": `specs_root: x/${TOKEN}\n` },
        "move the root",
      );
      return { args: ["repo-check", ...FROM_TOP], cwd: repo.dir };
    },
    1,
    `"path":"${HELD}","code":"specs-root-moved","message":"${HELD}"`,
  ],
  [
    "a message with one line that holds it keeps the other lines",
    async () => {
      const { repo } = await draftRepo();
      const spec = path.join(repo.spec, "spec.md");
      fs.writeFileSync(
        spec,
        fs
          .readFileSync(spec, "utf8")
          .replace(/^status: draft$/m, `status: draft\n${TOKEN}: 1`),
      );
      return { args: ["digest", "specs/s1"], cwd: repo.dir };
    },
    1,
    new RegExp(
      `^spec-gate digest: error \\[spec-invalid\\]: .*\\n\\(withheld: it holds GITHUB_TOKEN\\)\\n$`,
    ),
  ],
  [
    "a token with a line break inside withholds the message as a whole",
    async () => ({
      args: ["madeUp\nToken0123"],
      token: "madeUp\nToken0123",
    }),
    1,
    new RegExp(`^\\(withheld: it holds GITHUB_TOKEN\\)\\n\\nUsage: spec-gate `),
  ],
  [
    "a line the parser prints on stdout",
    async () => ({ args: ["--version"], token: GATE_VERSION }),
    0,
    `${HELD}\n`,
  ],
  [
    "a line on stdout",
    async () => {
      const dir = path.join(scratch(), "specs", "s1");
      fs.mkdirSync(dir, { recursive: true });
      for (const name of ["spec.md", "testplan.yaml"]) {
        fs.writeFileSync(path.join(dir, name), validFiles()[name]!);
      }
      const returned = path.join(scratch(), "return.yaml");
      fs.writeFileSync(returned, "tasks: []\n");
      return {
        args: ["export", dir, "--check", returned],
        token: "tiny-valid",
      };
    },
    1,
    `${HELD}\n${HELD}\n`,
  ],
];

/** A `spec.md` that parses, with status proposed. */
function proposedSpec(): string {
  return validFiles()["spec.md"]!.replace(/^status: .*$/m, "status: proposed");
}

/** A repository whose default branch holds `files`, and a branch `pr` on it. */
async function repoCheckBase(files: Record<string, string>): Promise<Repo> {
  const repo = await Repo.create();
  const base = await repo.commit(files, "base");
  await repo.setRef(REMOTE_MAIN, base);
  await repo.checkout("pr", base);
  return repo;
}

describe("no output shows GITHUB_TOKEN", { timeout: 120_000 }, () => {
  it.each(calls)("%s", async (_name, make, code, shown) => {
    const call = await make();
    const result = await run(call);
    const output = result.stdout + result.stderr;
    expect(result.code).toBe(code);
    if (typeof shown === "string") expect(output).toContain(shown);
    else expect(output).toMatch(shown);
    expect(output).not.toContain(call.token ?? TOKEN);
  });

  it("a token that a key of a report holds is withheld in the key, and the report stays whole", async () => {
    const { repo } = await draftRepo();
    const result = await run({
      args: ["status", repo.spec],
      // Both keys of `bindings.by_status`, `new` and `existing`, hold it.
      token: "n",
    });
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.values(report)).toContainEqual({
      by_status: { [HELD]: 1, [`${HELD} 2`]: 1 },
    });
  });

  it("export prints the text of the spec as it is and withholds the paths it puts in", async () => {
    const r = await makeDriftRepo({ steps: [{ "src/app.ts": "t\n" }] });
    const spec = path.join(r.dir, "specs", TOKEN);
    fs.renameSync(r.spec, spec);
    const file = path.join(spec, "spec.md");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace(/^- GOAL: /m, `- GOAL: ${TOKEN} `),
    );
    await git(r.dir, ["add", "-A"]);
    await git(r.dir, ["commit", "-q", "-m", "rename"]);
    await git(r.dir, ["update-ref", REMOTE_MAIN, "HEAD"]);
    const result = await run({
      args: ["export", ".", "--format", "ow", ...FROM_SPEC],
      cwd: spec,
    });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`goal: ${TOKEN} `);
    // The goal is the one place the token still stands.
    expect(result.stdout.split(TOKEN)).toHaveLength(2);
    expect(result.stdout).toContain(`spec_ref: "${HELD}@`);
    expect(result.stdout).toContain(`  - "${HELD}"`);
  });

  it.each([[[]], [["--json"]]])(
    "source-lines %j prints the text of the ticket as it is",
    async (flags) => {
      const spec = fileURLToPath(
        new URL(
          "../examples/truncate-ellipsis/specs/truncate-ellipsis",
          import.meta.url,
        ),
      );
      const result = await run({
        args: ["source-lines", spec, ...flags],
        token: "ellipsis",
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("ellipsis");
      expect(result.stdout).not.toContain(HELD);
    },
  );
});

describe("a write to a stream outside the writers fails the lint", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));

  async function rules(code: string, file: string): Promise<string[]> {
    const eslint = new ESLint({ cwd: root });
    const [result] = await eslint.lintText(code, { filePath: file });
    return result!.messages.map((m) => m.ruleId ?? m.message);
  }

  it.each([
    ['process.stdout.write("x");'],
    ['process.stderr.write("x");'],
    ['process["stdout"].write("x");'],
    ['globalThis.process.stdout.write("x");'],
    ['const { stdout } = process; stdout.write("x");'],
    ['import { stdout } from "node:process"; stdout.write("x");'],
    ['console.log("x");'],
    ['import { log } from "node:console"; log("x");'],
    ['import fs from "node:fs"; fs.writeSync(1, "x");'],
    ['import { writeSync } from "node:fs"; writeSync(1, "x");'],
    ['import { appendFileSync } from "node:fs"; appendFileSync(2, "x");'],
    ['import fs from "node:fs"; fs.writeFileSync("/dev/stderr", "x");'],
    ['process.emitWarning("x");'],
    [
      'import { spawnSync } from "node:child_process"; spawnSync("x", [], { stdio: "inherit" });',
    ],
  ])("%s", async (code) => {
    for (const file of ["src/probe.ts", "src/lint/probe.ts"]) {
      expect(await rules(`${code}\n`, file), file).not.toEqual([]);
    }
  });
});
