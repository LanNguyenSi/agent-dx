import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The environment of a child of this test: no `GIT_*`, no vitest state. */
function childEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_") || key.startsWith("VITEST")) continue;
    if (key === "XDG_CONFIG_HOME" || key === "NO_COLOR") continue;
    env[key] = value;
  }
  return { ...env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
}

describe("the suite does not read the machine's global git ignore", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the setup file points HOME and XDG_CONFIG_HOME at an empty directory", () => {
    const home = process.env["HOME"] ?? "";
    expect(path.basename(home)).toMatch(/^spec-gate-suite-home-/);
    expect(process.env["XDG_CONFIG_HOME"]).toBe(path.join(home, "config"));
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("existing propose flows pass while a global *.log ignore exists outside the isolated home", () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-outer-"));
    scratch.push(outer);
    fs.mkdirSync(path.join(outer, ".config", "git"), { recursive: true });
    fs.writeFileSync(path.join(outer, ".config", "git", "ignore"), "*.log\n");
    const env = childEnv(outer);

    // The control: with this HOME a git really ignores a .log file, so a
    // pass below is not a pass for want of a rule.
    const repo = path.join(outer, "repo");
    fs.mkdirSync(repo);
    const init = spawnSync("git", ["init", "-q", repo], {
      env,
      timeout: 20_000,
    });
    expect(init.status).toBe(0);
    const control = spawnSync("git", ["check-ignore", "-q", "--", "a.log"], {
      cwd: repo,
      env,
      timeout: 20_000,
    });
    expect(control.status).toBe(0);

    // The whole configuration of this package, setup file included, runs two
    // propose flows with that HOME in the child's environment.
    const child = spawnSync(
      process.execPath,
      [
        path.join(PACKAGE_ROOT, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "test/state/propose.test.ts",
        "-t",
        "a clean final lint|after propose and a commit",
      ],
      { cwd: PACKAGE_ROOT, env, timeout: 150_000, encoding: "utf8" },
    );
    const output = `${child.stdout}\n${child.stderr}`;
    expect(output).toMatch(/2 passed/);
    expect(output).not.toMatch(/would be ignored by git/);
    expect(child.status).toBe(0);
  }, 170_000);
});
