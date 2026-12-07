/**
 * What the runner hands to the operating system: the program is an absolute
 * path (never the bare name `git`), the child's directory is the one of the
 * node binary, and `-C` names the repository by an absolute path. Read off
 * the `spawn` and `spawnSync` calls themselves, so it holds on every system,
 * whatever the shim of a test does with its `$0`.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn(real.spawn),
    spawnSync: vi.fn(real.spawnSync),
  };
});

import { spawn, spawnSync } from "node:child_process";
import { assertCommit } from "../../src/canonical/git.js";
import { runGit as intakeRunGit } from "../../src/intake/git.js";
import { resolveHead } from "../../src/lint/git/index.js";
import { plainHistory } from "../lint/git-helpers.js";
import { scratch } from "../lint/helpers.js";

const saved = { ...process.env };
const savedCwd = process.cwd();

beforeEach(() => {
  vi.mocked(spawn).mockClear();
  vi.mocked(spawnSync).mockClear();
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
});

/** A `git` that is the real one under another name, first on PATH. */
function gitDir(): { dir: string; program: string } {
  const dir = fs.mkdtempSync(path.join(scratch(), "bin-"));
  const real = fs.realpathSync(
    ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].find((p) =>
      fs.existsSync(p),
    )!,
  );
  const program = path.join(dir, "git");
  fs.writeFileSync(program, `#!/bin/sh\nexec "${real}" "$@"\n`, {
    mode: 0o755,
  });
  process.env["PATH"] = `${dir}${path.delimiter}${saved["PATH"] ?? ""}`;
  return { dir, program };
}

interface Spawned {
  program: unknown;
  args: readonly string[];
  cwd: unknown;
}

function spawned(mock: typeof spawn | typeof spawnSync): Spawned[] {
  return vi.mocked(mock).mock.calls.map((call) => {
    const [program, args, options] = call as unknown as [
      unknown,
      readonly string[],
      { cwd?: unknown },
    ];
    return { program, args, cwd: options.cwd };
  });
}

describe("the arguments of the spawn calls", () => {
  interface Entry {
    name: string;
    mock: typeof spawn | typeof spawnSync;
    // eslint-disable-next-line no-unused-vars
    call: (repo: string, commit: string) => Promise<unknown>;
  }
  const entries: Entry[] = [
    {
      name: "a lint read",
      mock: spawnSync,
      call: async (repo) => resolveHead(repo),
    },
    {
      name: "a digest read",
      mock: spawnSync,
      call: async (repo, commit) => assertCommit(repo, commit),
    },
    {
      name: "an intake call",
      mock: spawn,
      call: (repo) => intakeRunGit(repo, ["rev-parse", "HEAD"]),
    },
  ];

  for (const entry of entries) {
    it(`${entry.name}: an absolute program, the node binary's directory, -C with an absolute path`, async () => {
      const { repo, c1 } = await plainHistory();
      const { program } = gitDir();
      // a relative spelling of the repository, from its parent
      process.chdir(path.dirname(repo.dir));
      vi.mocked(entry.mock as typeof spawn).mockClear();
      await entry.call(path.basename(repo.dir), c1);
      const calls = spawned(entry.mock).filter((c) => c.program === program);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(path.isAbsolute(String(call.program))).toBe(true);
        expect(call.cwd).toBe(path.dirname(process.execPath));
        expect(call.args[0]).toBe("-C");
        expect(path.isAbsolute(call.args[1]!)).toBe(true);
        expect(call.args[1]).toBe(path.resolve(path.basename(repo.dir)));
      }
      // no call of the entry point used the bare name
      for (const call of spawned(entry.mock)) {
        expect(call.program).not.toBe("git");
      }
    });
  }
});
