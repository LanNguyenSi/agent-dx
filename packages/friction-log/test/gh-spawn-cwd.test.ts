import { dirname } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// One file of its own: the module mock of node:child_process is file-wide and
// would replace the real spawn in the other sink and init tests.
vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

import { spawnSync } from "node:child_process";
import { runInit } from "../src/commands/init.js";
import { GithubIssuesSink } from "../src/sinks/github-issues.js";
import type { Friction, RenderedTemplate } from "../src/types.js";

const mocked = vi.mocked(spawnSync);

const friction = {
  id: 1,
  capturedAt: "2026-01-01T00:00:00Z",
} as unknown as Friction;
const rendered: RenderedTemplate = {
  title: "t",
  body: "b",
  labels: [],
} as RenderedTemplate;

interface Call {
  file: string;
  args: string[];
  cwd: string | undefined;
}

function lastCall(): Call {
  const c = mocked.mock.calls[mocked.mock.calls.length - 1];
  return {
    file: c[0] as string,
    args: c[1] as string[],
    cwd: (c[2] as { cwd?: string }).cwd,
  };
}

beforeEach(() => {
  mocked.mockReset();
});

describe("gh is not started from the caller's checkout", () => {
  it("the github-issues sink names the repo and runs from the runtime directory", async () => {
    mocked.mockReturnValue({
      status: 0,
      stdout: "https://github.com/o/r/issues/1\n",
      stderr: "",
    } as never);
    await new GithubIssuesSink().file(friction, rendered, {
      sinkOpts: { repo: "o/r" },
    });
    const call = lastCall();
    expect(call.file).toBe("gh");
    expect(call.args).toContain("--repo");
    expect(call.cwd).toBe(dirname(process.execPath));
    expect(call.cwd).not.toBe(process.cwd());
  });

  it("a gh that cannot be started keeps its error message", async () => {
    mocked.mockReturnValue({
      status: null,
      error: new Error("spawn gh ENOENT"),
    } as never);
    await expect(
      new GithubIssuesSink().file(friction, rendered, {
        sinkOpts: { repo: "o/r" },
      }),
    ).rejects.toThrow(/gh CLI not runnable: spawn gh ENOENT/);
  });

  it.each([
    { label: "gh found", status: 0, stdout: "/usr/bin/gh\n", available: true },
    { label: "gh missing", status: 1, stdout: "", available: false },
  ])(
    "init detection, $label: which runs from the runtime directory",
    async (row) => {
      mocked.mockReturnValue({
        status: row.status,
        stdout: row.stdout,
      } as never);
      const out = await runInit({
        yes: true,
        sink: "markdown-file",
        installStopHook: false,
        configPath: join(
          mkdtempSync(join(tmpdir(), "friction-log-gh-cwd-")),
          "config.yml",
        ),
      });
      const call = lastCall();
      expect(call.file).toBe("which");
      expect(call.args).toEqual(["gh"]);
      expect(call.cwd).toBe(dirname(process.execPath));
      expect(out.detected.ghAvailable).toBe(row.available);
    },
  );
});
