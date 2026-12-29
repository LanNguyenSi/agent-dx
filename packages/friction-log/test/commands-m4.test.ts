import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig, mergeSinkOpts, parseSinkOpts } from "../src/config.js";
import { FrictionDb } from "../src/db.js";
import { runFile } from "../src/commands/file.js";
import { runLog } from "../src/commands/log.js";
import {
  availableSinks,
  loadSink,
  registerSinkFactory,
} from "../src/sinks/index.js";
import { AgentTasksSink } from "../src/sinks/agent-tasks.js";
import { GithubIssuesSink } from "../src/sinks/github-issues.js";
import { LinearSink } from "../src/sinks/linear.js";
import { StdoutJsonSink } from "../src/sinks/stdout-json.js";
import type { FileResult, Friction, RenderedTemplate } from "../src/types.js";

let workDir: string;
let dbPath: string;
let configPath: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "friction-log-m4-"));
  dbPath = join(workDir, "db.sqlite");
  configPath = join(workDir, "config.yml");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const fakeFriction: Friction = {
  id: 42,
  sessionId: "sess",
  toolSurface: "mcp:foo/bar",
  title: "something broke",
  description: "longer description",
  capturedAt: "2026-05-18T10:00:00.000Z",
  severity: "high",
  category: "tool-error",
  status: "open",
  recurrenceOfId: null,
  source: "manual",
};

const fakeRendered: RenderedTemplate = {
  title: "something broke",
  body: "a body",
  labels: ["friction", "agent-dx"],
  priority: "MEDIUM",
};

describe("config loader", () => {
  it("returns an empty config when the file is missing", () => {
    expect(loadConfig(configPath)).toEqual({ sinks: {} });
  });

  it("reads sinks.* mappings from YAML", () => {
    writeFileSync(
      configPath,
      "sinks:\n  github-issues:\n    repo: o/r\n    labels: [bug, friction]\n",
    );
    const cfg = loadConfig(configPath);
    expect(cfg.sinks["github-issues"]).toEqual({
      repo: "o/r",
      labels: ["bug", "friction"],
    });
  });

  it("throws on YAML at top level that is not a mapping", () => {
    writeFileSync(configPath, "- a\n- b\n");
    expect(() => loadConfig(configPath)).toThrow(/mapping at the top level/);
  });

  it("throws on a non-mapping sinks value", () => {
    writeFileSync(configPath, "sinks: hello\n");
    expect(() => loadConfig(configPath)).toThrow(/non-mapping "sinks"/);
  });
});

describe("config loader: sync_export block", () => {
  const ENV_KEYS = [
    "FRICTION_LOG_SYNC_EXPORT_PATH",
    "FRICTION_LOG_SYNC_EXPORT_ORIGIN",
  ] as const;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("is undefined when absent, and does not affect the sinks-only shape", () => {
    writeFileSync(configPath, "sinks:\n  markdown-file: {}\n");
    expect(loadConfig(configPath).syncExport).toBeUndefined();
  });

  it("reads path, origin, and peer_paths", () => {
    writeFileSync(
      configPath,
      "sync_export:\n  path: /tmp/export.json\n  origin: macbook\n  peer_paths:\n    - /tmp/peer-a.json\n    - /tmp/peer-b.json\n",
    );
    expect(loadConfig(configPath).syncExport).toEqual({
      path: "/tmp/export.json",
      origin: "macbook",
      peerPaths: ["/tmp/peer-a.json", "/tmp/peer-b.json"],
    });
  });

  it("defaults peerPaths to [] when omitted, and is readable with no sinks key at all", () => {
    writeFileSync(
      configPath,
      "sync_export:\n  path: /tmp/export.json\n  origin: macbook\n",
    );
    const cfg = loadConfig(configPath);
    expect(cfg.sinks).toEqual({});
    expect(cfg.syncExport).toEqual({
      path: "/tmp/export.json",
      origin: "macbook",
      peerPaths: [],
    });
  });

  it("throws when path or origin is missing from an otherwise-present block", () => {
    writeFileSync(configPath, "sync_export:\n  origin: macbook\n");
    expect(() => loadConfig(configPath)).toThrow(/sync_export\.path/);
    writeFileSync(configPath, "sync_export:\n  path: /tmp/export.json\n");
    expect(() => loadConfig(configPath)).toThrow(/sync_export\.origin/);
  });

  it("throws on a non-mapping sync_export value", () => {
    writeFileSync(configPath, "sync_export: hello\n");
    expect(() => loadConfig(configPath)).toThrow(/non-mapping "sync_export"/);
  });

  it("env vars activate sync-export even with no config file at all", () => {
    process.env.FRICTION_LOG_SYNC_EXPORT_PATH = "/tmp/env-export.json";
    process.env.FRICTION_LOG_SYNC_EXPORT_ORIGIN = "env-origin";
    expect(loadConfig(configPath).syncExport).toEqual({
      path: "/tmp/env-export.json",
      origin: "env-origin",
      peerPaths: [],
    });
  });

  it("env vars override individual fields of an existing config block, preserving peer_paths", () => {
    writeFileSync(
      configPath,
      "sync_export:\n  path: /tmp/config-export.json\n  origin: config-origin\n  peer_paths:\n    - /tmp/peer.json\n",
    );
    process.env.FRICTION_LOG_SYNC_EXPORT_ORIGIN = "env-origin";
    expect(loadConfig(configPath).syncExport).toEqual({
      path: "/tmp/config-export.json",
      origin: "env-origin",
      peerPaths: ["/tmp/peer.json"],
    });
  });

  it("throws when only one env var is set and the config has no counterpart", () => {
    writeFileSync(configPath, "sinks: {}\n");
    process.env.FRICTION_LOG_SYNC_EXPORT_PATH = "/tmp/env-export.json";
    expect(() => loadConfig(configPath)).toThrow(
      /FRICTION_LOG_SYNC_EXPORT_PATH/,
    );
  });
});

describe("mergeSinkOpts + parseSinkOpts", () => {
  it("CLI overrides win over config defaults", () => {
    const merged = mergeSinkOpts({ repo: "a/b", extra: 1 }, { repo: "c/d" });
    expect(merged).toEqual({ repo: "c/d", extra: 1 });
  });

  it("coerces key=value pairs through cheap heuristics", () => {
    const out = parseSinkOpts([
      "repo=o/r",
      "labels=bug,friction",
      "count=3",
      "flag=true",
      "note=s:literal,1,2",
    ]);
    expect(out).toEqual({
      repo: "o/r",
      labels: ["bug", "friction"],
      count: 3,
      flag: true,
      note: "literal,1,2",
    });
  });

  // The argument may hold a credential, so a rejection names at most the key.
  it.each([
    ["no =", "ghp_SECRET", null],
    ["no = after an option name and one letter", "tokens", null],
    ["no key", "=SECRET", null],
    ["a padded key", "token =SECRET", "token"],
    ["a header pasted as a pair", "Authorization: Bearer SECRET==", null],
    ["a padded base64 value", " SECRET==", null],
  ])("rejects a pair with %s without its value", (_name, pair, key) => {
    let message = "";
    try {
      parseSinkOpts([pair]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("expected key=value");
    expect(message).not.toContain("SECRET");
    expect(message.includes("for key")).toBe(key !== null);
    if (key !== null) expect(message).toContain(`for key "${key}"`);
  });
});

describe("sink registry", () => {
  it("exposes all five sink names", () => {
    expect([...availableSinks].sort()).toEqual(
      [
        "agent-tasks",
        "github-issues",
        "linear",
        "markdown-file",
        "stdout-json",
      ].sort(),
    );
  });

  it("lazy-loads modules on first request and caches via factory swap", async () => {
    const fake = {
      name: "agent-tasks",
      file: vi.fn(async () => ({ ok: true, sinkTarget: "stub" })),
    };
    const restore = registerSinkFactory(
      "agent-tasks",
      async () => fake as unknown as InstanceType<typeof AgentTasksSink>,
    );
    try {
      const sink = await loadSink("agent-tasks");
      expect(sink).toBe(fake);
    } finally {
      restore();
    }
  });

  it("rejects unknown sink names", async () => {
    await expect(loadSink("whatever")).rejects.toThrow(/unknown sink/);
  });
});

describe("stdout-json sink", () => {
  it("writes a single JSON line with friction + rendered fields", async () => {
    const lines: string[] = [];
    const sink = new StdoutJsonSink((line) => lines.push(line));
    const result = await sink.file(fakeFriction, fakeRendered, {});
    expect(result.ok).toBe(true);
    expect(result.sinkTarget).toBe("stdout");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.sink).toBe("stdout-json");
    expect((parsed.friction as Record<string, unknown>).id).toBe(42);
    expect((parsed.rendered as Record<string, unknown>).body).toBe("a body");
  });
});

describe("github-issues sink", () => {
  it("builds gh args from sinkOpts + rendered labels, passes body on stdin", async () => {
    const runner = vi.fn(
      () =>
        ({
          status: 0,
          signal: null,
          output: [],
          pid: 0,
          stdout: "https://github.com/o/r/issues/123\n",
          stderr: "",
        }) as never,
    );
    const sink = new GithubIssuesSink(runner as never);
    const result = await sink.file(fakeFriction, fakeRendered, {
      sinkOpts: { repo: "o/r", labels: ["bug"], assignee: "lavaclawdbot" },
    });
    expect(runner).toHaveBeenCalledTimes(1);
    const firstCall = runner.mock.calls[0] as unknown as [string[], string];
    const callArgs = firstCall[0];
    const callInput = firstCall[1];
    expect(callArgs).toEqual([
      "issue",
      "create",
      "--repo",
      "o/r",
      "--title",
      "something broke",
      "--body-file",
      "-",
      "--label",
      "bug",
      "--label",
      "friction",
      "--label",
      "agent-dx",
      "--assignee",
      "lavaclawdbot",
    ]);
    expect(callInput).toContain("a body");
    expect(callInput).toContain("friction-log id 42");
    expect(result.externalRef).toBe("https://github.com/o/r/issues/123");
    expect(result.sinkTarget).toBe("o/r");
  });

  it('throws a friendly error when "repo" is missing', async () => {
    const sink = new GithubIssuesSink((() => {
      throw new Error("runner should not have been called");
    }) as never);
    await expect(
      sink.file(fakeFriction, fakeRendered, { sinkOpts: {} }),
    ).rejects.toThrow(/requires "repo"/);
  });

  it("surfaces gh stderr when it exits non-zero", async () => {
    const runner = vi.fn(
      () =>
        ({
          status: 1,
          signal: null,
          output: [],
          pid: 0,
          stdout: "",
          stderr: "gh: bad credentials\n",
        }) as never,
    );
    const sink = new GithubIssuesSink(runner as never);
    await expect(
      sink.file(fakeFriction, fakeRendered, { sinkOpts: { repo: "o/r" } }),
    ).rejects.toThrow(/gh issue create failed.*bad credentials/);
  });

  // A stub `gh` first on PATH, started by the sink's own default runner.
  async function fileWithStubGh(
    script: string,
    sinkOpts: Record<string, unknown>,
    rendered = fakeRendered,
  ): Promise<FileResult> {
    const bin = join(workDir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      return await new GithubIssuesSink().file(fakeFriction, rendered, {
        sinkOpts: { repo: "o/r", ...sinkOpts },
      });
    } finally {
      process.env.PATH = oldPath;
    }
  }

  // The second stub ignores SIGTERM: only a SIGKILL ends it at the deadline.
  // Without it spawnSync waits for the stub, which lives 15 s here, longer
  // than the elapsed-time bound of every deadline below, so that bound fails.
  // The pid file proves the kill only when the stub got to write it before
  // the deadline. A loaded machine can delay the stub's first line past a
  // short deadline, so a run that left no pid is repeated with a longer one.
  it.each([
    ["a gh that never returns", "exec sleep 20"],
    [
      "a gh that ignores SIGTERM",
      "trap '' TERM; i=0; while [ $i -lt 75 ]; do sleep 0.2 </dev/null >/dev/null 2>&1; i=$((i+1)); done",
    ],
  ])(
    "stops %s and says the issue may exist",
    async (_label, script) => {
      const pidFile = join(workDir, "gh.pid");
      let pid = 0;
      for (const timeoutMs of [300, 1500, 6000]) {
        rmSync(pidFile, { force: true });
        const started = Date.now();
        const run = fileWithStubGh(`echo $$ > '${pidFile}'; ${script}`, {
          timeoutMs,
        });
        await expect(run).rejects.toThrow(
          new RegExp(
            `gh issue create timed out after ${timeoutMs} ms; the issue may have been created: check github before filing again`,
          ),
        );
        expect(Date.now() - started).toBeLessThan(timeoutMs + 3700);
        const written = existsSync(pidFile)
          ? Number(readFileSync(pidFile, "utf8"))
          : 0;
        if (Number.isInteger(written) && written > 0) {
          pid = written;
          break;
        }
      }
      expect(
        pid,
        "the stub never wrote its pid before a deadline",
      ).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      // Above the sum of the deadlines: the default would cut off the last one.
    },
    30_000,
  );

  it.each([
    ["gh exits non-zero", "echo 'gh: nope' >&2; exit 1", /exit 1.*gh: nope/],
    ["gh prints no issue URL", "echo hello", /did not contain an issue URL/],
  ])(
    "a failure that is not a timeout carries no warning: %s",
    async (_label, script, message) => {
      const run = fileWithStubGh(script, { timeoutMs: 5000 });
      await expect(run).rejects.toThrow(message);
      await expect(run).rejects.not.toThrow(/may have been created/);
    },
  );

  // The stubs exit without reading stdin. The body is larger than any pipe
  // buffer, so the write to the closed pipe fails with EPIPE on every run.
  describe("a gh that exits before it reads the body", () => {
    const long = { ...fakeRendered, body: "x".repeat(1 << 20) };

    it("reports the created issue", async () => {
      const result = await fileWithStubGh(
        "echo https://github.com/o/r/issues/7",
        {},
        long,
      );
      expect(result.externalRef).toBe("https://github.com/o/r/issues/7");
    });

    it.each([
      [
        "its stderr and exit code",
        "echo 'not logged in' >&2; exit 4",
        /issue create failed \(exit 4\): not logged in/,
      ],
      ["the missing issue URL", "echo hello", /did not contain an issue URL/],
      ["a signal as not runnable", "kill -9 $$", /gh CLI not runnable/],
    ])("reports %s", async (_label, script, message) => {
      await expect(fileWithStubGh(script, {}, long)).rejects.toThrow(message);
    });
  });

  it.each([
    ["repo", { repo: "o/SECRET\0r" }],
    ["labels", { repo: "o/r", labels: ["SECRET\0"] }],
    ["assignee", { repo: "o/r", assignee: "SECRET\0" }],
    ["milestone", { repo: "o/r", milestone: "SECRET\0" }],
  ])("refuses a NUL byte in %s without its value", async (_name, sinkOpts) => {
    await expect(
      new GithubIssuesSink().file(fakeFriction, fakeRendered, { sinkOpts }),
    ).rejects.toThrow(
      /^friction-log: github-issues cannot pass a NUL byte to gh: check "repo", "labels", "assignee", "milestone" and the title$/,
    );
  });

  it("a gh that is not installed keeps its own message without the warning", async () => {
    const oldPath = process.env.PATH;
    process.env.PATH = join(workDir, "empty");
    try {
      const run = new GithubIssuesSink().file(fakeFriction, fakeRendered, {
        sinkOpts: { repo: "o/r" },
      });
      await expect(run).rejects.toThrow(/gh CLI not runnable/);
      await expect(run).rejects.not.toThrow(/may have been created/);
    } finally {
      process.env.PATH = oldPath;
    }
  });

  async function ghTimeoutReached(opts: {
    configTimeoutMs?: number;
    cliTimeoutMs?: number;
  }): Promise<number> {
    const cfg = ["sinks:", "  github-issues:", "    repo: o/r"];
    if (opts.configTimeoutMs !== undefined) {
      cfg.push(`    timeoutMs: ${opts.configTimeoutMs}`);
    }
    writeFileSync(configPath, cfg.join("\n") + "\n");
    const runner = vi.fn(
      () =>
        ({
          status: 0,
          stdout: "https://github.com/o/r/issues/1\n",
          stderr: "",
        }) as never,
    );
    const restore = registerSinkFactory(
      "github-issues",
      async () => new GithubIssuesSink(runner as never),
    );
    try {
      const logged = runLog({ title: "to-file", dbPath });
      await runFile({
        frictionId: logged.id,
        sink: "github-issues",
        sinkOpts:
          opts.cliTimeoutMs !== undefined
            ? parseSinkOpts([`timeoutMs=${opts.cliTimeoutMs}`])
            : {},
        configPath,
        dbPath,
      });
      expect(runner).toHaveBeenCalledTimes(1);
      return (runner.mock.calls[0] as unknown as [string[], string, number])[2];
    } finally {
      restore();
    }
  }

  it.each([
    ["neither config nor CLI set it: the default", {}, 30000],
    ["only config sets it", { configTimeoutMs: 7000 }, 7000],
    ["only --sink-opt sets it", { cliTimeoutMs: 8000 }, 8000],
    [
      "both set it: --sink-opt wins over config",
      { configTimeoutMs: 10000, cliTimeoutMs: 500 },
      500,
    ],
  ])("timeoutMs reaches gh: %s", async (_label, opts, expected) => {
    expect(await ghTimeoutReached(opts)).toBe(expected);
  });

  it.each([
    ["zero", 0],
    ["negative one", -1],
    ["non-numeric string", "abc"],
    ["above the 32-bit timer limit", 2_147_483_648],
  ] as Array<[string, unknown]>)(
    "timeoutMs %s throws the option error before gh runs",
    async (_label, bad) => {
      const runner = vi.fn();
      await expect(
        new GithubIssuesSink(runner as never).file(fakeFriction, fakeRendered, {
          sinkOpts: { repo: "o/r", timeoutMs: bad },
        }),
      ).rejects.toThrow(
        'friction-log: github-issues "timeoutMs" must be a positive integer of at most 2147483647',
      );
      expect(runner).not.toHaveBeenCalled();
    },
  );
});

describe("agent-tasks sink", () => {
  it("emits an MCP intent JSON when mode=mcp-emit, no network call", async () => {
    const lines: string[] = [];
    const fetchSpy = vi.fn(async () => new Response("", { status: 500 }));
    const sink = new AgentTasksSink(fetchSpy, (line) => lines.push(line));
    const result = await sink.file(fakeFriction, fakeRendered, {
      sinkOpts: { mode: "mcp-emit", projectId: "proj-uuid" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    const intent = JSON.parse(lines[0]) as {
      tool: string;
      params: { projectId: string; title: string };
    };
    expect(intent.tool).toBe("mcp__agent-tasks__task_create");
    expect(intent.params.projectId).toBe("proj-uuid");
    expect(intent.params.title).toBe("something broke");
    expect(result.message).toContain("MCP task_create intent");
    expect(result.sinkTarget).toContain("mcp-emit");
  });

  it("POSTs to the REST endpoint with bearer auth and returns the new task id", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ task: { id: "task-uuid-1" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    const sink = new AgentTasksSink(fetchSpy, () => {});
    const result = await sink.file(fakeFriction, fakeRendered, {
      sinkOpts: {
        mode: "rest",
        projectId: "proj-uuid",
        apiBase: "https://api.example.test",
        token: "TOKEN",
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const restCall = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(restCall[0]).toBe(
      "https://api.example.test/api/projects/proj-uuid/tasks",
    );
    expect((restCall[1].headers as Record<string, string>).authorization).toBe(
      "Bearer TOKEN",
    );
    const body = JSON.parse(restCall[1].body as string) as {
      title: string;
      priority: string;
    };
    expect(body.title).toBe("something broke");
    expect(body.priority).toBe("MEDIUM");
    expect(result.externalRef).toBe("task-uuid-1");
  });

  it("rejects without projectId regardless of mode", async () => {
    const sink = new AgentTasksSink(vi.fn(), () => {});
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: { mode: "rest", apiBase: "x", token: "y" },
      }),
    ).rejects.toThrow(/requires "projectId"/);
  });

  it("rejects an unknown mode rather than silently defaulting to rest", async () => {
    const sink = new AgentTasksSink(vi.fn(), () => {});
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: { mode: "rst", projectId: "p" },
      }),
    ).rejects.toThrow(/"mode" must be "rest" or "mcp-emit"$/);
  });

  it("surfaces REST error bodies on non-2xx", async () => {
    const fetchSpy = vi.fn(
      async () => new Response("upstream said no", { status: 502 }),
    );
    const sink = new AgentTasksSink(fetchSpy, () => {});
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: {
          mode: "rest",
          projectId: "p",
          apiBase: "https://x.test",
          token: "T",
        },
      }),
    ).rejects.toThrow(/returned 502.*upstream said no/);
  });
});

describe("linear sink", () => {
  it("skips the state lookup when no state is given and posts a minimal issueCreate", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              issueCreate: {
                success: true,
                issue: {
                  id: "iid",
                  identifier: "TEAM-1",
                  url: "https://linear.app/.../TEAM-1",
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const sink = new LinearSink(fetchSpy);
    const result = await sink.file(fakeFriction, fakeRendered, {
      sinkOpts: { teamId: "team-uuid", apiKey: "lin_xxx" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const linearCall = fetchSpy.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    const body = JSON.parse(linearCall[1].body as string) as {
      query: string;
      variables: { input: Record<string, unknown> };
    };
    expect(body.query).toContain("issueCreate");
    expect(body.variables.input.teamId).toBe("team-uuid");
    expect(body.variables.input.stateId).toBeUndefined();
    expect(result.externalRef).toBe("https://linear.app/.../TEAM-1");
  });

  it("resolves a named state via a workflow-states lookup, then posts with stateId", async () => {
    const fetchSpy = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body as string) as { query: string };
      if (body.query.includes("WorkflowStates")) {
        return new Response(
          JSON.stringify({
            data: {
              team: {
                states: {
                  nodes: [
                    { id: "state-1", name: "Backlog" },
                    { id: "state-2", name: "In Progress" },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            issueCreate: {
              success: true,
              issue: {
                id: "iid",
                identifier: "TEAM-7",
                url: "https://linear.app/x/TEAM-7",
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const sink = new LinearSink(fetchSpy);
    await sink.file(fakeFriction, fakeRendered, {
      sinkOpts: { teamId: "team-uuid", state: "backlog", apiKey: "k" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const createCall = fetchSpy.mock.calls[1] as unknown as [
      string,
      RequestInit,
    ];
    const createBody = JSON.parse(createCall[1].body as string) as {
      variables: { input: Record<string, unknown> };
    };
    expect(createBody.variables.input.stateId).toBe("state-1");
  });

  it("fails fast when LINEAR_API_KEY is not set and no apiKey opt provided", async () => {
    const previous = process.env.LINEAR_API_KEY;
    delete process.env.LINEAR_API_KEY;
    try {
      const sink = new LinearSink(vi.fn());
      await expect(
        sink.file(fakeFriction, fakeRendered, { sinkOpts: { teamId: "t" } }),
      ).rejects.toThrow(/requires an API key/);
    } finally {
      if (previous !== undefined) process.env.LINEAR_API_KEY = previous;
    }
  });

  it("skips the workflow-states lookup when state is already a UUID", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              issueCreate: {
                success: true,
                issue: {
                  id: "i",
                  identifier: "TEAM-2",
                  url: "https://linear.app/x/TEAM-2",
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const sink = new LinearSink(fetchSpy);
    await sink.file(fakeFriction, fakeRendered, {
      sinkOpts: {
        teamId: "t",
        state: "01234567-1234-1234-1234-123456789abc",
        apiKey: "k",
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const onlyCall = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(onlyCall[1].body as string) as {
      variables: { input: Record<string, unknown> };
    };
    expect(body.variables.input.stateId).toBe(
      "01234567-1234-1234-1234-123456789abc",
    );
  });

  it("surfaces a named state that does not exist on the team", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { team: { states: { nodes: [{ id: "s", name: "Done" }] } } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const sink = new LinearSink(fetchSpy);
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: { teamId: "t", state: "Backlog", apiKey: "k" },
      }),
    ).rejects.toThrow(
      /^friction-log: linear "state" matches no state of the team in "teamId"\. Known: Done$/,
    );
  });
});

describe("runFile integration with widened sinkOpts", () => {
  it("merges config-file defaults with CLI overrides and routes to the sink", async () => {
    writeFileSync(
      configPath,
      "sinks:\n  stdout-json: {}\n  github-issues:\n    repo: from-config/repo\n",
    );
    const stdoutLines: string[] = [];
    const restore = registerSinkFactory(
      "stdout-json",
      async () => new StdoutJsonSink((line) => stdoutLines.push(line)),
    );
    try {
      const logged = runLog({ title: "wired-through", dbPath });
      const out = await runFile({
        frictionId: logged.id,
        sink: "stdout-json",
        configPath,
        dbPath,
      });
      expect(out.sinkName).toBe("stdout-json");
      expect(stdoutLines).toHaveLength(1);
      expect(JSON.parse(stdoutLines[0])).toMatchObject({ sink: "stdout-json" });
    } finally {
      restore();
    }
  });

  it("CLI --sink-opt key=value wins over config defaults inside runFile", async () => {
    writeFileSync(
      configPath,
      "sinks:\n  github-issues:\n    repo: config-default/repo\n",
    );
    const seen: Array<{ args: string[]; input: string }> = [];
    const fakeRunner = vi.fn((args: string[], input: string) => {
      seen.push({ args, input });
      return {
        status: 0,
        signal: null,
        output: [],
        pid: 0,
        stdout: "https://github.com/cli-override/repo/issues/9\n",
        stderr: "",
      } as never;
    });
    const restore = registerSinkFactory(
      "github-issues",
      async () => new GithubIssuesSink(fakeRunner as never),
    );
    try {
      const logged = runLog({ title: "override", dbPath });
      const out = await runFile({
        frictionId: logged.id,
        sink: "github-issues",
        sinkOpts: { repo: "cli-override/repo" },
        configPath,
        dbPath,
      });
      expect(out.externalRef).toBe(
        "https://github.com/cli-override/repo/issues/9",
      );
      const repoArgIdx = seen[0].args.indexOf("--repo");
      expect(seen[0].args[repoArgIdx + 1]).toBe("cli-override/repo");
    } finally {
      restore();
    }
  });
});

describe("HTTP sink timeout (linear + agent-tasks)", () => {
  // A fetch that never settles on its own: it rejects with the request
  // signal's reason the moment the signal aborts. Covers the "headers never
  // arrive" case, where the only way out is the per-request timeout.
  function fetchRejectsOnAbort() {
    return vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal as AbortSignal;
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    );
  }

  // A fetch that returns a 2xx Response whose body stream stays open until
  // the signal aborts, then errors. Covers the "body never finishes" case,
  // proving the one signal created for the request also aborts the read.
  function fetchHangsBodyOnAbort() {
    return vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
      const signal = init.signal as AbortSignal;
      return new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener(
              "abort",
              () => controller.error(signal.reason),
              { once: true },
            );
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
  }

  it("linear create aborts on timeout and warns the issue may have been created", async () => {
    const fetchSpy = fetchRejectsOnAbort();
    const sink = new LinearSink(fetchSpy);
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: { teamId: "t", apiKey: "k", timeoutMs: 50 },
      }),
    ).rejects.toThrow(
      /linear request timed out after 50 ms; the issue may have been created: check linear before filing again/,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("linear state lookup timeout aborts before any create call", async () => {
    const fetchSpy = fetchRejectsOnAbort();
    const sink = new LinearSink(fetchSpy);
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: { teamId: "t", apiKey: "k", state: "Backlog", timeoutMs: 50 },
      }),
    ).rejects.toThrow(/linear state lookup timed out after 50 ms/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    ) as { query: string };
    expect(body.query).toContain("WorkflowStates");
  });

  it("agent-tasks create aborts on timeout and warns the task may have been created", async () => {
    const fetchSpy = fetchRejectsOnAbort();
    const sink = new AgentTasksSink(fetchSpy, () => {});
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: {
          mode: "rest",
          projectId: "p",
          apiBase: "https://x.test",
          token: "T",
          timeoutMs: 50,
        },
      }),
    ).rejects.toThrow(
      /agent-tasks request timed out after 50 ms; the task may have been created: check agent-tasks before filing again/,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("linear create times out when the response body never resolves until abort", async () => {
    const fetchSpy = fetchHangsBodyOnAbort();
    const sink = new LinearSink(fetchSpy);
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: { teamId: "t", apiKey: "k", timeoutMs: 50 },
      }),
    ).rejects.toThrow(/linear request timed out after 50 ms/);
  });

  it("agent-tasks create times out when the response body never resolves until abort", async () => {
    const fetchSpy = fetchHangsBodyOnAbort();
    const sink = new AgentTasksSink(fetchSpy, () => {});
    await expect(
      sink.file(fakeFriction, fakeRendered, {
        sinkOpts: {
          mode: "rest",
          projectId: "p",
          apiBase: "https://x.test",
          token: "T",
          timeoutMs: 50,
        },
      }),
    ).rejects.toThrow(/agent-tasks request timed out after 50 ms/);
  });

  // A non-2xx answer whose body stream stays open until the signal aborts:
  // the status is known, the body is not, so the sink only learns what this
  // failure is after the deadline had already passed.
  function fetchStatusWithHangingBody(status: number) {
    return vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
      const signal = init.signal as AbortSignal;
      return new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener(
              "abort",
              () => controller.error(signal.reason),
              { once: true },
            );
          },
        }),
        { status, headers: { "content-type": "application/json" } },
      );
    });
  }

  // A 2xx answer that only arrives once the signal has aborted, with a body
  // that cannot be parsed: the abort is a fact by the time the real failure
  // (a parse error) is what the sink has to report.
  function fetchUnparseableBodyAfterAbort() {
    return vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
      const signal = init.signal as AbortSignal;
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return new Response("[[[broken", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
  }

  function fileAt(
    site: "agent-tasks" | "linear" | "linear-state",
    fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  ): Promise<unknown> {
    if (site === "agent-tasks") {
      return new AgentTasksSink(fetchImpl, () => {}).file(
        fakeFriction,
        fakeRendered,
        {
          sinkOpts: {
            mode: "rest",
            projectId: "p",
            apiBase: "https://x.test",
            token: "T",
            timeoutMs: 50,
          },
        },
      );
    }
    const sinkOpts =
      site === "linear-state"
        ? { teamId: "t", apiKey: "k", state: "Backlog", timeoutMs: 50 }
        : { teamId: "t", apiKey: "k", timeoutMs: 50 };
    return new LinearSink(fetchImpl).file(fakeFriction, fakeRendered, {
      sinkOpts,
    });
  }

  // What counts as a timeout is the deadline's own TimeoutError, never the
  // signal being aborted on its own: an aborted signal plus a different
  // failure is that failure, and only the warning that something may have
  // been created is reserved for a real timeout.
  interface SinkAbortClassRow {
    label: string;
    site: "agent-tasks" | "linear" | "linear-state";
    fetch: () => (url: string, init: RequestInit) => Promise<Response>;
    rejects: RegExp;
    never?: RegExp;
  }
  it.each([
    {
      label: "agent-tasks answers 400 and its body hangs until the abort",
      site: "agent-tasks",
      fetch: () => fetchStatusWithHangingBody(400),
      rejects: /agent-tasks REST returned 400: \(no body\)/,
      never: /timed out/,
    },
    {
      label: "linear create answers 400 and its body hangs until the abort",
      site: "linear",
      fetch: () => fetchStatusWithHangingBody(400),
      rejects: /linear API returned 400: \(no body\)/,
      never: /timed out/,
    },
    {
      label:
        "linear state lookup answers 404 and its body hangs until the abort",
      site: "linear-state",
      fetch: () => fetchStatusWithHangingBody(404),
      rejects: /linear state lookup 404: \(no body\)/,
      never: /timed out/,
    },
    {
      label: "agent-tasks gets a body it cannot parse after the abort",
      site: "agent-tasks",
      fetch: fetchUnparseableBodyAfterAbort,
      rejects: /is not valid JSON|Unexpected token/,
      never: /timed out/,
    },
    {
      label: "linear create gets a body it cannot parse after the abort",
      site: "linear",
      fetch: fetchUnparseableBodyAfterAbort,
      rejects: /is not valid JSON|Unexpected token/,
      never: /timed out/,
    },
    {
      label: "linear state lookup gets a body it cannot parse after the abort",
      site: "linear-state",
      fetch: fetchUnparseableBodyAfterAbort,
      rejects: /is not valid JSON|Unexpected token/,
      never: /timed out/,
    },
    {
      label: "linear state lookup with a body that never finishes is a timeout",
      site: "linear-state",
      fetch: fetchHangsBodyOnAbort,
      rejects: /linear state lookup timed out after 50 ms/,
    },
  ] satisfies SinkAbortClassRow[])(
    "sink failure after an abort is classified by its own error: $label",
    async (row) => {
      const run = fileAt(row.site, row.fetch());
      await expect(run).rejects.toThrow(row.rejects);
      if (row.never) await expect(run).rejects.not.toThrow(row.never);
    },
  );

  it("agent-tasks passes the 30000 ms default as an AbortSignal on the create request", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    const fetchSpy = vi.fn(
      async (_url: string, init: RequestInit): Promise<Response> => {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return new Response(JSON.stringify({ task: { id: "t1" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    );
    const sink = new AgentTasksSink(fetchSpy, () => {});
    const result = await sink.file(fakeFriction, fakeRendered, {
      sinkOpts: {
        mode: "rest",
        projectId: "p",
        apiBase: "https://x.test",
        token: "T",
      },
    });
    expect(result.externalRef).toBe("t1");
    expect(spy).toHaveBeenCalledWith(30000);
    spy.mockRestore();
  });

  async function linearTimeoutReached(opts: {
    configTimeoutMs?: number;
    cliTimeoutMs?: number;
  }): Promise<number> {
    const cfg = ["sinks:", "  linear:", "    teamId: t", "    apiKey: k"];
    if (opts.configTimeoutMs !== undefined) {
      cfg.push(`    timeoutMs: ${opts.configTimeoutMs}`);
    }
    writeFileSync(configPath, cfg.join("\n") + "\n");
    const spy = vi.spyOn(AbortSignal, "timeout");
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              issueCreate: {
                success: true,
                issue: {
                  id: "i",
                  identifier: "TEAM-1",
                  url: "https://linear.app/x/TEAM-1",
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const restore = registerSinkFactory(
      "linear",
      async () => new LinearSink(fetchSpy),
    );
    try {
      const logged = runLog({ title: "to-file", dbPath });
      const cliOpts =
        opts.cliTimeoutMs !== undefined
          ? parseSinkOpts([`timeoutMs=${opts.cliTimeoutMs}`])
          : {};
      await runFile({
        frictionId: logged.id,
        sink: "linear",
        sinkOpts: cliOpts,
        configPath,
        dbPath,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledTimes(1);
      return spy.mock.calls[0][0] as number;
    } finally {
      restore();
      spy.mockRestore();
    }
  }

  it("linear passes the 30000 ms default when neither config nor CLI set timeoutMs", async () => {
    expect(await linearTimeoutReached({})).toBe(30000);
  });

  it("linear reads timeoutMs from config when only config sets it", async () => {
    expect(await linearTimeoutReached({ configTimeoutMs: 7000 })).toBe(7000);
  });

  it("linear reads timeoutMs from --sink-opt when only the CLI sets it", async () => {
    expect(await linearTimeoutReached({ cliTimeoutMs: 8000 })).toBe(8000);
  });

  it("linear CLI --sink-opt timeoutMs wins over the config value through mergeSinkOpts", async () => {
    expect(
      await linearTimeoutReached({ configTimeoutMs: 10000, cliTimeoutMs: 500 }),
    ).toBe(500);
  });

  describe.each([
    ["zero", 0],
    ["negative one", -1],
    ["non-numeric string", "abc"],
    ["above the 32-bit timer limit", 2_147_483_648],
  ] as Array<[string, unknown]>)("linear timeoutMs %s", (_label, bad) => {
    it("throws the option error before any fetch", async () => {
      const fetchSpy = vi.fn();
      const sink = new LinearSink(fetchSpy);
      await expect(
        sink.file(fakeFriction, fakeRendered, {
          sinkOpts: { teamId: "t", apiKey: "k", timeoutMs: bad },
        }),
      ).rejects.toThrow(
        'friction-log: linear "timeoutMs" must be a positive integer of at most 2147483647',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ["zero", 0],
    ["negative one", -1],
    ["non-numeric string", "abc"],
    ["above the 32-bit timer limit", 2_147_483_648],
  ] as Array<[string, unknown]>)("agent-tasks timeoutMs %s", (_label, bad) => {
    it("throws the option error before any fetch", async () => {
      const fetchSpy = vi.fn();
      const sink = new AgentTasksSink(fetchSpy, () => {});
      await expect(
        sink.file(fakeFriction, fakeRendered, {
          sinkOpts: {
            mode: "rest",
            projectId: "p",
            apiBase: "https://x.test",
            token: "T",
            timeoutMs: bad,
          },
        }),
      ).rejects.toThrow(
        'friction-log: agent-tasks "timeoutMs" must be a positive integer of at most 2147483647',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});

describe("sink URL policy: plain http refusal (linear + agent-tasks)", () => {
  function linearOkFetch() {
    return vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              issueCreate: {
                success: true,
                issue: {
                  id: "i",
                  identifier: "TEAM-1",
                  url: "https://linear.app/x/TEAM-1",
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
  }

  function agentOkFetch() {
    return vi.fn(
      async () =>
        new Response(JSON.stringify({ task: { id: "t1" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
  }

  async function captureError(
    run: Promise<unknown>,
  ): Promise<{ message: string }> {
    try {
      await run;
    } catch (err) {
      return { message: (err as Error).message };
    }
    throw new Error("expected the sink to refuse, but it filed");
  }

  // Each row drives the sink through file() with an OK fetch, so a pass is
  // observed as one fetch and a refusal as zero fetches plus the message.
  interface UrlRow {
    label: string;
    sink: "linear" | "agent-tasks";
    opts: Record<string, unknown>;
    outcome: "pass" | "refuse";
    /** For refusals: substrings the message must name. */
    names?: string[];
    /** For refusals: substrings the message must never print. */
    never?: string[];
  }

  function optsFor(
    sink: "linear" | "agent-tasks",
    url: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return sink === "linear"
      ? { teamId: "t", apiKey: "k", endpoint: url, ...extra }
      : { mode: "rest", projectId: "p", token: "T", apiBase: url, ...extra };
  }

  async function runRow(row: UrlRow) {
    const fetchSpy = row.sink === "linear" ? linearOkFetch() : agentOkFetch();
    const sink =
      row.sink === "linear"
        ? new LinearSink(fetchSpy)
        : new AgentTasksSink(fetchSpy, () => {});
    if (row.outcome === "pass") {
      const result = await sink.file(fakeFriction, fakeRendered, {
        sinkOpts: row.opts,
      });
      expect(result.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      return;
    }
    const err = await captureError(
      sink.file(fakeFriction, fakeRendered, { sinkOpts: row.opts }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const text of row.names ?? []) expect(err.message).toContain(text);
    for (const text of row.never ?? []) expect(err.message).not.toContain(text);
  }

  it.each([
    {
      label: "linear http to a non-loopback host",
      sink: "linear",
      opts: optsFor("linear", "http://example.com/graphql", {
        state: "Backlog",
      }),
      outcome: "refuse",
      names: ["linear", "endpoint", "https", "allowHttp"],
    },
    {
      label: "agent-tasks http to a non-loopback host",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "http://example.com"),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase", "https", "allowHttp"],
    },
    {
      label: "linear http://localhost:3000 passes",
      sink: "linear",
      opts: optsFor("linear", "http://localhost:3000/graphql"),
      outcome: "pass",
    },
    {
      label: "linear http://LOCALHOST:3000 passes",
      sink: "linear",
      opts: optsFor("linear", "http://LOCALHOST:3000/graphql"),
      outcome: "pass",
    },
    {
      label: "linear http://127.1 passes (parser normalises to 127.0.0.1)",
      sink: "linear",
      opts: optsFor("linear", "http://127.1/graphql"),
      outcome: "pass",
    },
    {
      label: "linear http://127.0.0.2 passes (127.0.0.0/8)",
      sink: "linear",
      opts: optsFor("linear", "http://127.0.0.2/graphql"),
      outcome: "pass",
    },
    {
      label: "linear http://127.0.0.0 passes (first address of 127.0.0.0/8)",
      sink: "linear",
      opts: optsFor("linear", "http://127.0.0.0/graphql"),
      outcome: "pass",
    },
    {
      label:
        "linear http://127.255.255.255 passes (last address of 127.0.0.0/8)",
      sink: "linear",
      opts: optsFor("linear", "http://127.255.255.255/graphql"),
      outcome: "pass",
    },
    {
      label: "linear http://[::1]:8080 passes",
      sink: "linear",
      opts: optsFor("linear", "http://[::1]:8080/graphql"),
      outcome: "pass",
    },
    {
      label: "agent-tasks http://127.0.0.1:3000 passes",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "http://127.0.0.1:3000"),
      outcome: "pass",
    },
    {
      label: "agent-tasks https to a non-loopback host passes",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "https://example.com"),
      outcome: "pass",
    },
    {
      label: "linear allowHttp: true lets http through",
      sink: "linear",
      opts: optsFor("linear", "http://example.com/graphql", {
        allowHttp: true,
      }),
      outcome: "pass",
    },
    {
      label: "agent-tasks allowHttp: true lets http through",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "http://example.com", { allowHttp: true }),
      outcome: "pass",
    },
    {
      label: "agent-tasks allowHttp: false refuses http",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "http://example.com", {
        allowHttp: false,
      }),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase", "https", "allowHttp"],
    },
    {
      label: 'linear allowHttp: "true" (string) is an error',
      sink: "linear",
      opts: optsFor("linear", "http://example.com/graphql", {
        allowHttp: "true",
      }),
      outcome: "refuse",
      names: ['linear "allowHttp" must be a boolean'],
    },
    {
      label: "agent-tasks allowHttp: 1 is an error",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "https://example.com", { allowHttp: 1 }),
      outcome: "refuse",
      names: ['agent-tasks "allowHttp" must be a boolean'],
    },
    {
      label: "linear empty endpoint refused even with allowHttp",
      sink: "linear",
      opts: optsFor("linear", "", { allowHttp: true }),
      outcome: "refuse",
      names: ["linear", "endpoint"],
    },
    {
      label: "linear unparseable endpoint refused even with allowHttp",
      sink: "linear",
      opts: optsFor("linear", "not a url", { allowHttp: true }),
      outcome: "refuse",
      names: ["linear", "endpoint"],
    },
    {
      label: "linear unparseable endpoint with user info does not print it",
      sink: "linear",
      opts: optsFor("linear", "http://user:PASSWD@exa mple", {
        allowHttp: true,
      }),
      outcome: "refuse",
      names: ["linear", "endpoint"],
      never: ["PASSWD", "user:"],
    },
    {
      label: "linear ftp endpoint refused even with allowHttp",
      sink: "linear",
      opts: optsFor("linear", "ftp://example.com/graphql", {
        allowHttp: true,
      }),
      outcome: "refuse",
      names: ["linear", "endpoint"],
    },
    {
      label: "agent-tasks unparseable apiBase refused even with allowHttp",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "x", { allowHttp: true }),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase"],
    },
    {
      label: "agent-tasks ws apiBase refused even with allowHttp",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "ws://example.com", { allowHttp: true }),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase"],
    },
    {
      label: "linear http refusal does not print user info",
      sink: "linear",
      opts: optsFor(
        "linear",
        "http://user:secret-password@example.com/graphql",
      ),
      outcome: "refuse",
      names: ["linear", "endpoint", "https", "allowHttp"],
      never: ["secret-password", "user:", "@example.com"],
    },
    {
      label: "agent-tasks http refusal does not print user info",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "http://user:secret-password@example.com"),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase", "https", "allowHttp"],
      never: ["secret-password", "user:", "@example.com"],
    },
    {
      label: "agent-tasks ftp refusal does not print user info",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "ftp://user:secret-password@example.com", {
        allowHttp: true,
      }),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase"],
      never: ["secret-password", "user:"],
    },
    // A user name or a password in the URL is refused even over https,
    // where the http rule cannot fire, so only the user info rule can.
    {
      label: "linear https user name refused",
      sink: "linear",
      opts: optsFor("linear", "https://aliceuser@example.com/graphql"),
      outcome: "refuse",
      names: ["linear", "endpoint", "user name"],
      never: ["aliceuser", "@example.com"],
    },
    {
      label: "linear https password refused",
      sink: "linear",
      opts: optsFor("linear", "https://:s3cretToken@example.com/graphql"),
      outcome: "refuse",
      names: ["linear", "endpoint", "password"],
      never: ["s3cretToken", "@example.com"],
    },
    {
      label: "linear https user name and password refused",
      sink: "linear",
      opts: optsFor(
        "linear",
        "https://aliceuser:s3cretToken@example.com/graphql",
      ),
      outcome: "refuse",
      names: ["linear", "endpoint", "user name", "password"],
      never: ["aliceuser", "s3cretToken", "@example.com"],
    },
    {
      label: "agent-tasks https user name refused",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "https://aliceuser@example.com"),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase", "user name"],
      never: ["aliceuser", "@example.com"],
    },
    {
      label: "agent-tasks https password refused",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "https://:s3cretToken@example.com"),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase", "password"],
      never: ["s3cretToken", "@example.com"],
    },
    {
      label: "agent-tasks https user name and password refused",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "https://aliceuser:s3cretToken@example.com"),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase", "user name", "password"],
      never: ["aliceuser", "s3cretToken", "@example.com"],
    },
    // allowHttp lifts the http rule only: with it set, the http host is
    // allowed and the user info rule is the one that refuses.
    {
      label:
        "linear http user name with allowHttp is refused for the user info",
      sink: "linear",
      opts: optsFor("linear", "http://aliceuser@example.com/graphql", {
        allowHttp: true,
      }),
      outcome: "refuse",
      names: ["linear", "endpoint", "user name", "password"],
      never: ["aliceuser", "@example.com"],
    },
    {
      label:
        "agent-tasks http password with allowHttp is refused for the user info",
      sink: "agent-tasks",
      opts: optsFor("agent-tasks", "http://:s3cretToken@example.com", {
        allowHttp: true,
      }),
      outcome: "refuse",
      names: ["agent-tasks", "apiBase", "user name", "password"],
      never: ["s3cretToken", "@example.com"],
    },
    {
      label: "linear http user info on a loopback host is refused",
      sink: "linear",
      opts: optsFor("linear", "http://aliceuser:s3cretToken@127.0.0.1/graphql"),
      outcome: "refuse",
      names: ["linear", "endpoint", "user name", "password"],
      never: ["aliceuser", "s3cretToken", "127.0.0.1"],
    },
  ] as UrlRow[])("$label", runRow);

  // Lookalike hosts are judged on the parsed hostname, never on a prefix.
  // A parsed host is a domain, an IPv6 or an IPv4 address. What passes is one
  // name, one IPv6 address and the block 127.0.0.0/8; the rows stand on both
  // sides of each edge, plus one per way a host can look like one of them.
  it.each([
    ["linear", "http://localhost.evil.com/graphql"],
    ["linear", "http://localhost./graphql"],
    ["linear", "http://a.localhost/graphql"],
    ["linear", "http://local/graphql"],
    ["linear", "http://host/graphql"],
    ["linear", "http://127.0.0.1@evil.com/graphql"],
    ["linear", "http://10.0.0.1/graphql"],
    ["linear", "http://0.0.0.0/graphql"],
    ["linear", "http://127.0.0.1.evil.com/graphql"],
    ["linear", "http://127.0.evil.com/graphql"],
    ["linear", "http://127.0.0.1e0/graphql"],
    ["linear", "http://[2001:db8::1]/graphql"],
    ["linear", "http://126.255.255.255/graphql"],
    ["linear", "http://128.0.0.0/graphql"],
    ["linear", "http://128.127.0.1/graphql"],
    ["linear", "http://[::10]/graphql"],
    ["linear", "http://[::ffff:127.0.0.1]/graphql"],
    ["agent-tasks", "http://localhost.evil.com"],
    ["agent-tasks", "http://localhost."],
    ["agent-tasks", "http://a.localhost"],
    ["agent-tasks", "http://127.0.0.1@evil.com"],
    ["agent-tasks", "http://10.0.0.1"],
    ["agent-tasks", "http://0.0.0.0"],
    ["agent-tasks", "http://127.0.0.1.evil.com"],
    ["agent-tasks", "http://127.0.evil.com"],
    ["agent-tasks", "http://127.0.0.1e0"],
    ["agent-tasks", "http://[2001:db8::1]"],
  ] as Array<["linear" | "agent-tasks", string]>)(
    "%s refuses lookalike loopback host %s",
    async (sinkName, url) => {
      const fetchSpy = sinkName === "linear" ? linearOkFetch() : agentOkFetch();
      const sink =
        sinkName === "linear"
          ? new LinearSink(fetchSpy)
          : new AgentTasksSink(fetchSpy, () => {});
      const option = sinkName === "linear" ? "endpoint" : "apiBase";
      const err = await captureError(
        sink.file(fakeFriction, fakeRendered, {
          sinkOpts: optsFor(sinkName, url),
        }),
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(err.message).toContain(sinkName);
      expect(err.message).toContain(option);
      expect(err.message).toContain("https");
      expect(err.message).toContain("allowHttp");
    },
  );

  it("--sink-opt allowHttp=false wins over config allowHttp: true", async () => {
    const merged = mergeSinkOpts(
      {
        mode: "rest",
        projectId: "p",
        apiBase: "http://example.com",
        token: "T",
        allowHttp: true,
      },
      parseSinkOpts(["allowHttp=false"]),
    );
    expect(merged.allowHttp).toBe(false);
    const fetchSpy = agentOkFetch();
    const err = await captureError(
      new AgentTasksSink(fetchSpy, () => {}).file(fakeFriction, fakeRendered, {
        sinkOpts: merged,
      }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(err.message).toContain("apiBase");
    expect(err.message).toContain("allowHttp");
  });

  it("keeps the existing missing-field order ahead of the URL check", async () => {
    const linearFetch = vi.fn();
    await expect(
      new LinearSink(linearFetch).file(fakeFriction, fakeRendered, {
        sinkOpts: { teamId: "t", endpoint: "http://example.com/graphql" },
      }),
    ).rejects.toThrow(/requires an API key/);
    await expect(
      new LinearSink(linearFetch).file(fakeFriction, fakeRendered, {
        sinkOpts: { apiKey: "k", endpoint: "http://example.com/graphql" },
      }),
    ).rejects.toThrow(/requires "teamId"/);
    expect(linearFetch).not.toHaveBeenCalled();

    const agentFetch = vi.fn();
    await expect(
      new AgentTasksSink(agentFetch, () => {}).file(
        fakeFriction,
        fakeRendered,
        {
          sinkOpts: {
            mode: "rest",
            projectId: "p",
            apiBase: "http://example.com",
          },
        },
      ),
    ).rejects.toThrow(/requires a token/);
    await expect(
      new AgentTasksSink(agentFetch, () => {}).file(
        fakeFriction,
        fakeRendered,
        { sinkOpts: { mode: "rest", projectId: "p", token: "T" } },
      ),
    ).rejects.toThrow(/requires "apiBase"/);
    expect(agentFetch).not.toHaveBeenCalled();
  });

  it("runFile refusal leaves the friction unfiled and makes no request", async () => {
    writeFileSync(
      configPath,
      "sinks:\n  linear:\n    teamId: t\n    apiKey: k\n    endpoint: http://example.com/graphql\n    state: Backlog\n",
    );
    const fetchSpy = linearOkFetch();
    const restore = registerSinkFactory(
      "linear",
      async () => new LinearSink(fetchSpy),
    );
    try {
      const logged = runLog({ title: "http-refusal", dbPath });
      await expect(
        runFile({ frictionId: logged.id, sink: "linear", configPath, dbPath }),
      ).rejects.toThrow(/linear.*"endpoint".*https.*allowHttp/);
      expect(fetchSpy).not.toHaveBeenCalled();
      const db = new FrictionDb(dbPath);
      try {
        expect(db.getFriction(logged.id)?.status).toBe("open");
      } finally {
        db.close();
      }
    } finally {
      restore();
    }
  });

  it("mcp-emit makes no request and applies no URL check", async () => {
    const lines: string[] = [];
    const fetchSpy = vi.fn(async () => new Response("", { status: 500 }));
    const result = await new AgentTasksSink(fetchSpy, (line) =>
      lines.push(line),
    ).file(fakeFriction, fakeRendered, {
      sinkOpts: {
        mode: "mcp-emit",
        projectId: "proj-uuid",
        apiBase: "http://example.com",
        allowHttp: "not-a-boolean",
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(result.message).toContain("MCP task_create intent");
  });
});

describe("sink redirects are refused (linear + agent-tasks)", () => {
  // Two real local servers. A answers every request with the redirect under
  // test and points at B; B answers with the body that would make the sink
  // file successfully. B counts requests and must stay at zero: a followed
  // redirect sends the credential and the friction text to it, so its count
  // is what proves that no second request was sent to any server. Only the
  // default fetch can show that, so these rows build the sinks without an
  // injected fetch.
  const LINEAR_OK = JSON.stringify({
    data: {
      team: { states: { nodes: [{ id: "s1", name: "Backlog" }] } },
      issueCreate: {
        success: true,
        issue: {
          id: "i",
          identifier: "TEAM-1",
          url: "https://linear.app/x/TEAM-1",
        },
      },
    },
  });
  const TASK_OK = JSON.stringify({ task: { id: "t1" } });

  type RedirectSite = "linear-create" | "linear-state" | "agent-tasks";

  const SITE_WORDS: Record<RedirectSite, string> = {
    "linear-create": "linear issue create",
    "linear-state": "linear state lookup",
    "agent-tasks": "agent-tasks task create",
  };

  function listen(server: ReturnType<typeof createServer>): Promise<number> {
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  async function startScene(
    status: number,
    okBody: string,
  ): Promise<{
    url: string;
    targetPort: number;
    hits: () => { a: number; b: number };
    close: () => Promise<void>;
  }> {
    let aHits = 0;
    let bHits = 0;
    const b = createServer((_req, res) => {
      bHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(okBody);
    });
    const targetPort = await listen(b);
    const a = createServer((_req, res) => {
      aHits += 1;
      res.writeHead(status, {
        location: `http://127.0.0.1:${targetPort}/final-step`,
      });
      res.end("moved");
    });
    const redirectPort = await listen(a);
    return {
      url: `http://127.0.0.1:${redirectPort}`,
      targetPort,
      hits: () => ({ a: aHits, b: bHits }),
      close: async () => {
        a.closeAllConnections();
        b.closeAllConnections();
        await Promise.all([
          new Promise<void>((resolve) => a.close(() => resolve())),
          new Promise<void>((resolve) => b.close(() => resolve())),
        ]);
      },
    };
  }

  function sinkFor(
    site: RedirectSite,
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>,
  ) {
    return site === "agent-tasks"
      ? new AgentTasksSink(fetchImpl, () => {})
      : new LinearSink(fetchImpl);
  }

  function optsForSite(
    site: RedirectSite,
    url: string,
  ): Record<string, unknown> {
    if (site === "agent-tasks") {
      return { mode: "rest", projectId: "p", token: "T", apiBase: url };
    }
    const base = { teamId: "t", apiKey: "k", endpoint: `${url}/graphql` };
    return site === "linear-state" ? { ...base, state: "Backlog" } : base;
  }

  async function captureRejection(run: Promise<unknown>): Promise<string> {
    try {
      await run;
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("expected the sink to refuse the redirect, but it filed");
  }

  function expectRefusal(message: string, site: RedirectSite, status: number) {
    const option = site === "agent-tasks" ? "apiBase" : "endpoint";
    expect(message).toContain(
      `${SITE_WORDS[site]} got a ${status} redirect, which was not followed`,
    );
    expect(message).toContain(`set "${option}" to the final URL`);
    if (site === "linear-state") {
      expect(message).not.toContain("before filing again");
    } else {
      const word = site === "agent-tasks" ? "task" : "issue";
      const sinkName = site === "agent-tasks" ? "agent-tasks" : "linear";
      expect(message).toContain(
        `The ${word} may have been created: check ${sinkName} before filing again`,
      );
    }
  }

  it.each([
    // 300 and 399 are the edges of the refused range.
    ["linear-create", 300],
    ["linear-create", 301],
    ["linear-create", 399],
    ["linear-create", 302],
    ["linear-create", 307],
    ["linear-create", 308],
    ["linear-state", 302],
    ["linear-state", 307],
    ["linear-state", 308],
    ["agent-tasks", 302],
    ["agent-tasks", 307],
    ["agent-tasks", 308],
  ] as Array<[RedirectSite, number]>)(
    "%s refuses the %i redirect of the configured server and follows none of it",
    async (site, status) => {
      const scene = await startScene(
        status,
        site === "agent-tasks" ? TASK_OK : LINEAR_OK,
      );
      try {
        const message = await captureRejection(
          sinkFor(site).file(fakeFriction, fakeRendered, {
            sinkOpts: optsForSite(site, scene.url),
          }),
        );
        expectRefusal(message, site, status);
        // The Location target is never printed.
        expect(message).not.toContain(String(scene.targetPort));
        expect(message).not.toContain("final-step");
        expect(scene.hits()).toEqual({ a: 1, b: 0 });
      } finally {
        await scene.close();
      }
    },
  );

  // An injected fetch must not bypass either half: it receives the request
  // with redirect manual, and its 302 answer is refused the same way,
  // without quoting the Location.
  it.each([["linear-create"], ["linear-state"], ["agent-tasks"]] as Array<
    [RedirectSite]
  >)(
    "%s passes redirect manual to an injected fetch and refuses its 302 without the Location",
    async (site) => {
      let captured: RequestInit | undefined;
      const fetchSpy = vi.fn(
        async (_url: string, init: RequestInit): Promise<Response> => {
          captured = init;
          return new Response("moved", {
            status: 302,
            headers: { location: "https://final.example.com/somewhere" },
          });
        },
      );
      const message = await captureRejection(
        sinkFor(site, fetchSpy).file(fakeFriction, fakeRendered, {
          sinkOpts: optsForSite(site, "https://configured.example"),
        }),
      );
      expect(captured?.redirect).toBe("manual");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expectRefusal(message, site, 302);
      expect(message).not.toContain("final.example.com");
      expect(message).not.toContain("somewhere");
    },
  );

  it.each([
    ["cancels the body", () => undefined],
    [
      "reports the redirect although the cancel fails",
      () => Promise.reject(new Error("cancel failed")),
    ],
  ])("%s of a refused redirect", async (_name, outcome) => {
    const cancel = vi.fn(outcome);
    const body = new ReadableStream({ cancel });
    const fetchSpy = async (): Promise<Response> =>
      new Response(body, { status: 302 });
    const message = await captureRejection(
      sinkFor("agent-tasks", fetchSpy).file(fakeFriction, fakeRendered, {
        sinkOpts: optsForSite("agent-tasks", "https://configured.example"),
      }),
    );
    expectRefusal(message, "agent-tasks", 302);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  // What a header can carry: blanks at the end are dropped by fetch, Latin-1
  // passes, control characters and code points above 255 do not.
  it.each([
    ["a trailing line break", "T\n", true],
    ["a Latin-1 letter", "T\u00e9", true],
    ["a control character", "T\u0001x", false],
    ["a code point above 255", "T\u0100", false],
  ])("a token with %s", async (_name, token, sent) => {
    const fetchSpy = vi.fn(
      async (): Promise<Response> => new Response(TASK_OK, { status: 200 }),
    );
    const run = sinkFor("agent-tasks", fetchSpy).file(
      fakeFriction,
      fakeRendered,
      {
        sinkOpts: {
          ...optsForSite("agent-tasks", "https://configured.example"),
          token,
        },
      },
    );
    if (sent) await run;
    else await expect(run).rejects.toThrow('agent-tasks "token" holds');
    expect(fetchSpy).toHaveBeenCalledTimes(sent ? 1 : 0);
  });

  it("runFile against a redirecting server refuses and leaves the friction unfiled", async () => {
    const scene = await startScene(302, LINEAR_OK);
    writeFileSync(
      configPath,
      `sinks:\n  linear:\n    teamId: t\n    apiKey: k\n    endpoint: ${scene.url}/graphql\n    state: Backlog\n`,
    );
    try {
      const logged = runLog({ title: "redirect-refusal", dbPath });
      await expect(
        runFile({ frictionId: logged.id, sink: "linear", configPath, dbPath }),
      ).rejects.toThrow(
        /linear state lookup got a 302 redirect, which was not followed: set "endpoint" to the final URL/,
      );
      expect(scene.hits()).toEqual({ a: 1, b: 0 });
      const db = new FrictionDb(dbPath);
      try {
        expect(db.getFriction(logged.id)?.status).toBe("open");
      } finally {
        db.close();
      }
    } finally {
      await scene.close();
    }
  });
});

describe("a blank credential counts as unset (linear + agent-tasks)", () => {
  // Loopback targets: no row can reach a real remote even if the stub fetch
  // below were bypassed by a mutant. `http` to loopback passes the URL policy.
  const TARGET = {
    linear: "http://127.0.0.1:9/graphql",
    "agent-tasks": "http://127.0.0.1:9",
  } as const;

  const ENVS = {
    linear: "LINEAR_API_KEY",
    "agent-tasks": "AGENT_TASKS_TOKEN",
  } as const;

  const REFUSE = "REFUSE";

  function okFetch(sink: keyof typeof TARGET) {
    return vi.fn(async () =>
      sink === "linear"
        ? new Response(
            JSON.stringify({
              data: {
                issueCreate: {
                  success: true,
                  issue: {
                    id: "i",
                    identifier: "TEAM-1",
                    url: "https://linear.app/x/TEAM-1",
                  },
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        : new Response(JSON.stringify({ task: { id: "t1" } }), {
            status: 201,
            headers: { "content-type": "application/json" },
          }),
    );
  }

  interface CredRow {
    label: string;
    sink: keyof typeof TARGET;
    /** The config value: undefined leaves the option out, null writes the
     * bare `token:` / `apiKey:` of a YAML file, a string is the value. */
    configCred?: string | null;
    /** undefined leaves the environment variable unset. */
    envCred?: string;
    /** REFUSE: the sink gives its "requires" error without a request.
     * Otherwise the credential the request must carry, byte for byte. */
    expected: string;
  }

  const BLANKS = ["", "   ", "\t\n"];

  const ROWS: CredRow[] = [
    // A blank value on either side is no credential: refuse, send nothing.
    ...BLANKS.flatMap((blank, i): CredRow[] =>
      (["linear", "agent-tasks"] as const).flatMap((sink): CredRow[] => [
        {
          label: `blank config ${i} in ${sink} (env unset) refuses`,
          sink,
          configCred: blank,
          expected: REFUSE,
        },
        {
          label: `blank environment ${i} in ${sink} (no config) refuses`,
          sink,
          envCred: blank,
          expected: REFUSE,
        },
      ]),
    ),
    {
      label: "blank config and blank environment refuse",
      sink: "agent-tasks",
      configCred: "  ",
      envCred: "",
      expected: REFUSE,
    },
    {
      label: "neither side set refuses (agent-tasks)",
      sink: "agent-tasks",
      expected: REFUSE,
    },
    // A blank config value falls back to the environment.
    {
      label: "blank config falls back to the environment",
      sink: "linear",
      configCred: "",
      envCred: "ENVKEY",
      expected: "ENVKEY",
    },
    {
      label: "whitespace config falls back to the environment",
      sink: "agent-tasks",
      configCred: "   ",
      envCred: "ENVTOKEN",
      expected: "ENVTOKEN",
    },
    {
      label: "a null config value falls back to the environment",
      sink: "linear",
      configCred: null,
      envCred: "ENVKEY",
      expected: "ENVKEY",
    },
    // A value that is not blank wins, unchanged and untrimmed.
    {
      label: "config wins over the environment",
      sink: "linear",
      configCred: "CFGKEY",
      envCred: "ENVKEY",
      expected: "CFGKEY",
    },
    {
      label: "config wins over the environment",
      sink: "agent-tasks",
      configCred: "CFGTOKEN",
      envCred: "ENVTOKEN",
      expected: "CFGTOKEN",
    },
    {
      label: "config wins over a blank environment",
      sink: "agent-tasks",
      configCred: "CFGTOKEN",
      envCred: "   ",
      expected: "CFGTOKEN",
    },
    {
      label: "a blank environment does not stop a config value",
      sink: "linear",
      envCred: "",
      configCred: "CFGKEY",
      expected: "CFGKEY",
    },
    {
      label: "a config value with spaces is sent unchanged",
      sink: "agent-tasks",
      configCred: "  CFG TOKEN  ",
      expected: "  CFG TOKEN  ",
    },
    {
      label: "an environment value with spaces is sent unchanged",
      sink: "linear",
      envCred: "  ENV KEY  ",
      expected: "  ENV KEY  ",
    },
  ];

  function sinkOptsFor(row: CredRow): Record<string, unknown> {
    const opts: Record<string, unknown> =
      row.sink === "linear"
        ? { teamId: "team-uuid", endpoint: TARGET.linear }
        : { mode: "rest", projectId: "proj", apiBase: TARGET["agent-tasks"] };
    if (row.configCred !== undefined) {
      opts[row.sink === "linear" ? "apiKey" : "token"] = row.configCred;
    }
    return opts;
  }

  it.each(ROWS)("$sink: $label", async (row) => {
    const envKey = ENVS[row.sink];
    const previous = process.env[envKey];
    if (row.envCred === undefined) delete process.env[envKey];
    else process.env[envKey] = row.envCred;
    try {
      const fetchSpy = okFetch(row.sink);
      const sink =
        row.sink === "linear"
          ? new LinearSink(fetchSpy)
          : new AgentTasksSink(fetchSpy, () => {});
      const file = sink.file(fakeFriction, fakeRendered, {
        sinkOpts: sinkOptsFor(row),
      });
      if (row.expected === REFUSE) {
        await expect(file).rejects.toThrow(
          row.sink === "linear"
            ? /linear sink requires an API key/
            : /agent-tasks REST mode requires a token/,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
        return;
      }
      const result = await file;
      expect(result.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const call = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
      const headers = call[1].headers as Record<string, string>;
      expect(headers.authorization).toBe(
        row.sink === "linear" ? row.expected : `Bearer ${row.expected}`,
      );
    } finally {
      if (previous === undefined) delete process.env[envKey];
      else process.env[envKey] = previous;
    }
  });
});
