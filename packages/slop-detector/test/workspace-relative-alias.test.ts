/**
 * Tests for `workspaceRelative`, the spelling rule the GitHub Action uses to
 * hand `path` and `config` inputs to the CLI. Beyond the workspace spelled as
 * given or through its real path, any third alias of the workspace (or of one
 * of its subdirectories) must map a path inside it, while a symlink that sits
 * inside the checkout stays unresolved (the CLI's to judge) and a dot-dot
 * inside the spelling is folded against that spelling, never against the tree
 * the symlinks lead to. Real symlinks under a scratch directory are used.
 * Control points are not involved here.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  runAction,
  workspaceRelative,
  type ActionDeps,
  type SpawnResult,
} from "../src/action/run.js";
import { ensureBuilt } from "./built-cli.js";

let base: string;
let repo: string;
let realRepo: string;
let alias: string;
let subAlias: string;
let outside: string;
let outsideAlias: string;

function fresh(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "slop-wsalias-"));
}

function makeTree(b: string): void {
  repo = path.join(b, "repo");
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  fs.writeFileSync(path.join(repo, "sub", "f.md"), "# sub\n");
  fs.writeFileSync(path.join(repo, "a.md"), "# a\n");
  fs.writeFileSync(path.join(repo, "cfg.yml"), "packs: [prose-slop]\n");
  outside = path.join(b, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.md"), "outside secret\n");
  // A symlink that lives inside the checkout but points outside it.
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(repo, "link"));
  // A directory symlink inside the checkout that points at a directory
  // outside it, plus the file a physical reading of `<dirlink>/..` lands on.
  // The file has to exist so that resolving the path physically succeeds and
  // reports a location, instead of failing and falling back to the spelling.
  fs.mkdirSync(path.join(outside, "x"), { recursive: true });
  fs.writeFileSync(path.join(outside, "a.md"), "# outside a\n");
  fs.symlinkSync(path.join(outside, "x"), path.join(repo, "dirlink"));
  alias = `${b}-alias`;
  fs.symlinkSync(repo, alias);
  subAlias = `${b}-subalias`;
  fs.symlinkSync(path.join(repo, "sub"), subAlias);
  // An alias whose target is outside the workspace: it must never count as a
  // way in, so a path spelled through it is handed to the CLI as given.
  outsideAlias = `${b}-outsidealias`;
  fs.symlinkSync(outside, outsideAlias);
  realRepo = fs.realpathSync.native(repo);
}

beforeAll(() => {
  base = fresh();
  makeTree(base);
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("workspaceRelative maps every alias of the workspace", () => {
  it("root spelled as given maps inside, including the root itself", () => {
    expect(workspaceRelative(path.join(repo, "sub", "f.md"), repo)).toBe(
      path.join("sub", "f.md"),
    );
    expect(workspaceRelative(repo, repo)).toBe(".");
  });

  it("root spelled through its real path maps inside", () => {
    expect(workspaceRelative(path.join(realRepo, "sub", "f.md"), repo)).toBe(
      path.join("sub", "f.md"),
    );
  });

  it("a third alias to a file and to the root maps inside", () => {
    expect(workspaceRelative(path.join(alias, "sub", "f.md"), repo)).toBe(
      path.join("sub", "f.md"),
    );
    expect(workspaceRelative(alias, repo)).toBe(".");
  });

  it("an alias of a subdirectory maps through that subdirectory", () => {
    expect(workspaceRelative(path.join(subAlias, "f.md"), repo)).toBe(
      path.join("sub", "f.md"),
    );
  });

  it("a path under an in-tree symlink is mapped by the alias prefix, not resolved", () => {
    // `alias/link/x` enters the workspace at `alias`; `link` is a symlink
    // inside the checkout that leads out, and must stay as written so the
    // CLI, not this function, decides it is outside.
    expect(workspaceRelative(path.join(alias, "link", "x"), repo)).toBe(
      path.join("link", "x"),
    );
    expect(workspaceRelative(path.join(alias, "link"), repo)).toBe("link");
  });

  it("a dot-dot after an in-tree directory symlink folds against the spelling", () => {
    // The path is spelled raw, with the dot-dot still inside it, so what the
    // answer reports is how `workspaceRelative` settles that dot-dot. The two
    // readings differ: folded against the spelling, `dirlink/..` cancels out
    // and the answer is the workspace-relative spelling of the in-tree file,
    // `a.md`; resolved against the tree, the path is taken into `dirlink`
    // first, and the dot-dot comes back out under `outside`, where a file of
    // the same name was planted so that reading succeeds and names a
    // location. The answer `a.md` pins the lexical reading: the directory
    // symlink is never opened to find where the dot-dot would lead.
    expect(workspaceRelative(`${alias}/dirlink/../a.md`, repo)).toBe("a.md");
  });

  it("a path outside every alias is passed as given", () => {
    const target = path.join(outside, "secret.md");
    expect(workspaceRelative(target, repo)).toBe(target);
  });

  it("an alias that itself points outside the workspace is passed as given", () => {
    // Unlike `alias` (a symlink into the checkout), `outsideAlias` leads out.
    // Its real path is not inside the workspace, so no prefix of the path is
    // the alias prefix and the workspace-relative map must not open through
    // it; the path stays as spelled for the CLI to judge.
    const target = path.join(outsideAlias, "secret.md");
    expect(workspaceRelative(target, repo)).toBe(target);
  });

  it("a non-existent path under an alias is mapped by its existing prefix", () => {
    expect(workspaceRelative(path.join(alias, "missing", "deep"), repo)).toBe(
      path.join("missing", "deep"),
    );
  });

  it("the workspace as given wins over the alias walk (precedence)", () => {
    // The same file is reachable both under `repo` (the workspace as given)
    // and under `alias`; the lexical check against the workspace as given
    // runs first, so the spelling of the result never depends on the alias.
    expect(workspaceRelative(path.join(repo, "sub", "f.md"), repo)).toBe(
      workspaceRelative(path.join(alias, "sub", "f.md"), repo),
    );
  });
});

describe("runAction passes alias-spelled inputs to the CLI workspace-relative", () => {
  function depsCapturing(cli: Partial<SpawnResult>): {
    deps: ActionDeps;
    cliArgs: string[];
  } {
    const cliArgs: string[] = [];
    const deps: ActionDeps = {
      cliPath: "/cli.js",
      write: () => {},
      classify: () => "file",
      readFile: () => "{}",
      spawn: (_cmd, args) => {
        cliArgs.push(...args);
        return {
          status: 0,
          stdout: JSON.stringify({
            filesScanned: 0,
            blockCount: 0,
            warnCount: 0,
            infoCount: 0,
            violations: [],
          }),
          stderr: "",
          ...cli,
        };
      },
    };
    return { deps, cliArgs };
  }

  it("maps a `path` and `config` spelled through a third alias", () => {
    const { deps, cliArgs } = depsCapturing({});
    const code = runAction(
      {
        GITHUB_WORKSPACE: repo,
        INPUT_PATH: path.join(alias, "sub", "f.md"),
        INPUT_CONFIG: path.join(alias, "cfg.yml"),
      },
      deps,
    );
    expect(code).toBe(0);
    const dashDash = cliArgs.indexOf("--");
    expect(cliArgs.slice(dashDash + 1)).toEqual([path.join("sub", "f.md")]);
    const configFlag = cliArgs.indexOf("--config");
    expect(cliArgs[configFlag + 1]).toBe("cfg.yml");
    expect(cliArgs).not.toContain(alias);
    expect(cliArgs.some((a) => a.startsWith(alias + path.sep))).toBe(false);
  });

  it("omits --config when the input is absent, and again when it is empty", () => {
    for (const env of [
      { GITHUB_WORKSPACE: repo, INPUT_PATH: "sub" },
      { GITHUB_WORKSPACE: repo, INPUT_PATH: "sub", INPUT_CONFIG: "" },
    ]) {
      const { deps, cliArgs } = depsCapturing({});
      runAction(env, deps);
      expect(cliArgs).not.toContain("--config");
    }
  });
});

describe("the built CLI never follows an alias into an out-of-tree symlink", () => {
  const packageRoot = path.dirname(import.meta.dirname);
  const entry = path.join(packageRoot, "dist", "action", "run.js");
  const marker = "outside secret";

  beforeAll(() => {
    ensureBuilt();
  });

  it("INPUT_PATH through a third alias lands on the in-tree symlink and is skipped", () => {
    const aliasDir = `${base}-e2e-alias`;
    fs.symlinkSync(repo, aliasDir);
    try {
      const env: NodeJS.ProcessEnv = {};
      for (const k of ["PATH", "HOME", "SYSTEMROOT"]) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
      }
      const r = spawnSync(process.execPath, [entry], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...env,
          GITHUB_WORKSPACE: repo,
          INPUT_PACK: "placement-slop",
          INPUT_PATH: path.join(aliasDir, "link"),
        },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(
        "::warning title=slop-detector::skipped link: resolves outside the working directory (symbolic link)\n",
      );
      expect(r.stdout).toMatch(/^slop-detector: 0 file\(s\) scanned,/m);
      expect(r.stdout).not.toContain(marker);
      expect(r.stderr).not.toContain(marker);
    } finally {
      fs.unlinkSync(aliasDir);
    }
  });
});
