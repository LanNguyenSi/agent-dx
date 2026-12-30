import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runFile } from "../src/commands/file.js";
import { runLog } from "../src/commands/log.js";
import {
  InitRefusalError,
  mergeConfigYaml,
  mergeStopHook,
  runInit,
} from "../src/commands/init.js";
import { sanitizeForTerminal, sanitizeForTerminalLine } from "../src/term.js";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "friction-log-init-safe-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const HOOK_CMD = "friction-log scan --silent --stdin-payload";

describe("mergeStopHook refusals", () => {
  const refused: Array<[string, string]> = [
    ["JSONC with a // comment", '{\n  // my notes\n  "model": "opus"\n}\n'],
    ["JSONC with a trailing comma", '{ "model": "opus", }\n'],
    ["a top-level array", "[1, 2]\n"],
    ["a top-level null", "null\n"],
    ["hooks as a string", '{ "hooks": "mine" }\n'],
    ["hooks as null", '{ "hooks": null }\n'],
    ["hooks as an array", '{ "hooks": [] }\n'],
    ["hooks.Stop as an object", '{ "hooks": { "Stop": { "a": 1 } } }\n'],
    ["hooks.Stop as null", '{ "hooks": { "Stop": null } }\n'],
    [
      "a Stop group whose hooks is a string",
      '{ "hooks": { "Stop": [ { "matcher": "", "hooks": "x" } ] } }\n',
    ],
  ];
  for (const [name, text] of refused) {
    it(`throws for ${name}`, () => {
      expect(() => mergeStopHook(text)).toThrow(InitRefusalError);
    });
  }

  it("names the file and shows the snippet to add by hand", () => {
    let message = "";
    try {
      mergeStopHook("{ // c\n}", "/home/u/.claude/settings.json");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("/home/u/.claude/settings.json");
    expect(message).toContain("by hand");
    expect(message).toContain(HOOK_CMD);
  });
});

describe("mergeStopHook refusal message is terminal-safe", () => {
  const ESC = "\u001b";
  const BEL = "\u0007";

  it("reports a position only: no control byte, no quoted excerpt of the file", () => {
    const text = `{"a": x${ESC}]0;pwn${BEL}secret-token}`;
    let message = "";
    try {
      mergeStopHook(text, `/h/${ESC}[31m/settings.json`);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("refusing to change");
    expect(sanitizeForTerminal(message)).toBe(message);
    expect(message).not.toContain("pwn");
    expect(message).not.toContain("secret-token");
    expect(message).toContain("settings.json");
  });

  it("names a real parse failure by line and column or offset, never by quoted text", () => {
    let message = "";
    try {
      mergeStopHook('{"a": 1,}');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(
      /invalid JSON at (line \d+, column \d+|offset \d+)/,
    );
  });

  describe("position wording, with a controlled parser message", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });
    const refuseWith = (parserMessage: string): string => {
      vi.spyOn(JSON, "parse").mockImplementation(() => {
        throw new SyntaxError(parserMessage);
      });
      try {
        mergeStopHook("{ not json");
      } catch (err) {
        return (err as Error).message;
      }
      return "";
    };

    it("line and column when the parser gives them", () => {
      expect(
        refuseWith("Expected x in JSON at position 8 (line 1 column 9)"),
      ).toContain("invalid JSON at line 1, column 9)");
    });

    it("an offset when the parser gives only a position", () => {
      expect(refuseWith("Unexpected token } in JSON at position 8")).toContain(
        "invalid JSON at offset 8)",
      );
    });

    it("no position when the parser gives none", () => {
      expect(
        refuseWith("Unexpected token 'x', \"{x\" is not valid JSON"),
      ).toContain("(invalid JSON)");
    });
  });

  it("a single-line label stays on one line even with a newline in the path", () => {
    let message = "";
    try {
      mergeStopHook("[1]", "/h/a\nfake: line/settings.json");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.split("\n")[0]).toContain("settings.json");
  });
});

describe("mergeStopHook accepted inputs", () => {
  it("starts from an empty document for empty and whitespace-only text", () => {
    for (const text of ["", "  \n\t"]) {
      const out = JSON.parse(mergeStopHook(text)) as {
        hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
      };
      expect(Object.keys(out)).toEqual(["hooks"]);
      expect(out.hooks.Stop[0].hooks.map((h) => h.command)).toEqual([HOOK_CMD]);
    }
  });

  it("keeps every other key, hook and Stop group, and adds the hook once", () => {
    const existing = JSON.stringify({
      model: "opus",
      permissions: { allow: ["Bash(ls)"] },
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "a" }] },
        ],
        Stop: [
          { matcher: "Edit", hooks: [{ type: "command", command: "b" }] },
          { matcher: "", hooks: [{ type: "command", command: "c" }] },
        ],
      },
    });
    const once = mergeStopHook(existing);
    const twice = mergeStopHook(once);
    expect(twice).toBe(once);
    const out = JSON.parse(once) as Record<string, any>;
    expect(out.model).toBe("opus");
    expect(out.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(out.hooks.PreToolUse).toHaveLength(1);
    expect(out.hooks.Stop).toHaveLength(2);
    expect(out.hooks.Stop[0].hooks.map((h: any) => h.command)).toEqual(["b"]);
    expect(out.hooks.Stop[1].hooks.map((h: any) => h.command)).toEqual([
      "c",
      HOOK_CMD,
    ]);
  });
});

describe("mergeStopHook leaves what it must not touch", () => {
  it("a Stop entry that is an array is not used as the group; the hook still lands", () => {
    const out = JSON.parse(mergeStopHook('{ "hooks": { "Stop": [[]] } }')) as {
      hooks: { Stop: unknown[] };
    };
    expect(out.hooks.Stop).toHaveLength(2);
    expect(out.hooks.Stop[0]).toEqual([]);
    expect(JSON.stringify(out.hooks.Stop[1])).toContain(HOOK_CMD);
  });

  it("returns a 4-space settings.json that already has the hook byte-for-byte", () => {
    const existing = JSON.stringify(
      {
        model: "opus",
        hooks: {
          Stop: [
            { matcher: "", hooks: [{ type: "command", command: HOOK_CMD }] },
          ],
        },
      },
      null,
      4,
    );
    expect(mergeStopHook(existing)).toBe(existing);
  });

  it("runInit does not rewrite such a file", async () => {
    const settings = join(workDir, "settings.json");
    const existing = JSON.stringify(
      {
        hooks: {
          Stop: [
            { matcher: "", hooks: [{ type: "command", command: HOOK_CMD }] },
          ],
        },
      },
      null,
      4,
    );
    writeFileSync(settings, existing);
    await runInit({
      configPath: join(workDir, "config.yml"),
      sink: "markdown-file",
      yes: true,
      installStopHook: true,
      detect: detectFor(settings),
    });
    expect(readFileSync(settings, "utf8")).toBe(existing);
  });
});

describe("mergeConfigYaml refusals and merges", () => {
  const refused: Array<[string, string]> = [
    ["invalid YAML", "foo: [\n"],
    ["duplicate keys", "a: 1\na: 2\n"],
    ["a YAML list", "- a\n- b\n"],
    ["a scalar document", "just text\n"],
    ["sinks as a list", "sinks: [a]\n"],
    ["sinks as a string", "sinks: nope\n"],
  ];
  for (const [name, text] of refused) {
    it(`throws for ${name}`, () => {
      expect(() => mergeConfigYaml(text, "markdown-file")).toThrow(
        InitRefusalError,
      );
    });
  }

  it("names the file in the refusal", () => {
    expect(() =>
      mergeConfigYaml("- a\n", "markdown-file", undefined, "/x/config.yml"),
    ).toThrow(/\/x\/config\.yml/);
  });

  it("scaffolds for empty and whitespace-only text", () => {
    for (const text of ["", "  \n"]) {
      expect(mergeConfigYaml(text, "github-issues")).toBe(
        "sinks:\n  github-issues:\n    repo: owner/repo\n    labels:\n      - friction\n",
      );
    }
  });

  it("treats a bare `sinks:` as empty and keeps a comment-only file's comments", () => {
    expect(mergeConfigYaml("sinks:\n", "markdown-file")).toContain(
      "markdown-file: {}",
    );
    const out = mergeConfigYaml("# keep me\n", "markdown-file");
    expect(out).toContain("# keep me");
    expect(out).toContain("markdown-file: {}");
  });

  it("keeps comments and key order of a commented mapping", () => {
    const existing = [
      "# my friction-log config",
      "sinks:",
      "  # the real tracker",
      "  agent-tasks:",
      "    mode: rest # keep rest",
      "    apiBase: https://agent-tasks.example.com",
      "    projectId: 00000000-0000-0000-0000-000000000000",
      "    # token: # set AGENT_TASKS_TOKEN env var instead in production",
      "",
      "other_key: kept # trailing",
      "",
    ].join("\n");
    const out = mergeConfigYaml(existing, "markdown-file");
    for (const line of existing.split("\n").filter((l) => l.includes("#"))) {
      expect(out).toContain(line.trim());
    }
    expect(out.indexOf("agent-tasks:")).toBeLessThan(out.indexOf("other_key:"));
    expect(out).toContain("markdown-file: {}");
  });

  it("returns the input unchanged when nothing is added", () => {
    const existing =
      "# c\nsinks:\n  markdown-file:   {}   # odd spacing\nz:   1\n";
    expect(mergeConfigYaml(existing, "markdown-file")).toBe(existing);
  });

  it("does not write default_sink for any sink", () => {
    for (const sink of [
      "markdown-file",
      "stdout-json",
      "github-issues",
      "agent-tasks",
      "linear",
    ] as const) {
      expect(mergeConfigYaml("", sink)).not.toContain("default_sink");
    }
  });

  it("leaves an existing default_sink key untouched", () => {
    const existing = "default_sink: github-issues\n";
    const out = mergeConfigYaml(existing, "markdown-file");
    expect(out).toContain("default_sink: github-issues");
    expect(out).toContain("markdown-file: {}");
  });

  it("YAML refusal reports a code and position only, with no control byte or excerpt", () => {
    const text = "foo: [\u001b]0;pwn\u0007\n";
    let message = "";
    try {
      mergeConfigYaml(text, "markdown-file", undefined, "/x/\u001b[31mc.yml");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("refusing to change");
    expect(sanitizeForTerminal(message)).toBe(message);
    expect(message).not.toContain("pwn");
  });

  it("YAML refusal names the error code and its exact position", () => {
    expect(() => mergeConfigYaml("a: 1\na: 2\n", "markdown-file")).toThrow(
      /\(DUPLICATE_KEY at line 2, column 1\)/,
    );
  });

  describe("comments on null nodes survive", () => {
    const cases: Array<
      [string, string, Parameters<typeof mergeConfigYaml>[1]]
    > = [
      [
        "sinks:\n  # a:\n  #   b: 1\nother: 1\n",
        "markdown-file",
        "markdown-file",
      ],
      ["sinks: # c\nother: 1\n", "github-issues", "github-issues"],
      ["sinks: ~ # x\n", "markdown-file", "markdown-file"],
      ["sinks:\n  markdown-file: # d\n", "markdown-file", "markdown-file"],
      ["sinks:\n  github-issues: # d\n", "github-issues", "github-issues"],
      [
        "sinks:\n  markdown-file:\n    # x\n    ~\n",
        "markdown-file",
        "markdown-file",
      ],
      ["sinks:\n  # a\n  ~ # b\n", "markdown-file", "markdown-file"],
      [
        "# my config\nsinks:\n  # agent-tasks:\n  #   mode: rest\n  #   apiBase: https://agent-tasks.example.com\nother: 1\n",
        "agent-tasks",
        "agent-tasks",
      ],
    ];
    for (const [input, , sink] of cases) {
      it(`keeps every comment of ${JSON.stringify(input)}`, () => {
        const out = mergeConfigYaml(input, sink);
        for (const line of input.split("\n").filter((l) => l.includes("#"))) {
          const comment = line.slice(line.indexOf("#")).trim();
          expect(out).toContain(comment);
        }
        // The result is still a mapping that holds the sink and the other keys.
        const parsed = parseYaml(out) as Record<string, any>;
        expect(Object.keys(parsed.sinks)).toContain(sink);
        if (input.includes("other: 1")) expect(parsed.other).toBe(1);
      });
    }
  });

  it("fills a null sink value with the scaffold", () => {
    const out = mergeConfigYaml("sinks:\n  linear:\n", "linear");
    const parsed = parseYaml(out) as Record<string, any>;
    expect(parsed.sinks.linear).toEqual({
      teamId: "<team-uuid>",
      state: "Backlog",
    });
  });

  it("keeps an existing line over 80 characters byte-for-byte when a section is added", () => {
    const long = `description: ${"word ".repeat(40).trim()}`;
    expect(long.length).toBeGreaterThan(120);
    const out = mergeConfigYaml(`${long}\nsinks: {}\n`, "markdown-file");
    expect(out).toContain(`${long}\n`);
  });

  it("sync_export equal to the requested block is left byte-for-byte, comments included", () => {
    const existing =
      "sinks:\n  markdown-file: {}\nsync_export:\n  # where the export lands\n  path:   /p.json\n  origin: a   # this machine\n";
    expect(
      mergeConfigYaml(existing, "markdown-file", {
        path: "/p.json",
        origin: "a",
      }),
    ).toBe(existing);
  });

  it("sync_export: written when asked, unchanged when already equal, replaced when different", () => {
    const input = { path: "/p.json", origin: "a", peerPaths: ["/q.json"] };
    const first = mergeConfigYaml("", "markdown-file", input);
    expect(first).toContain("sync_export:");
    expect(mergeConfigYaml(first, "markdown-file", input)).toBe(first);
    const changed = mergeConfigYaml(first, "markdown-file", {
      path: "/p.json",
      origin: "b",
    });
    expect(changed).toContain("origin: b");
    expect(changed).not.toContain("peer_paths");
  });

  // Field-wise comparison (path, origin, peer_paths), not of the block as a
  // whole: what decides is the value of each field, never how the block is
  // spelled. A whole-block compare calls a re-ordered or commented block
  // "different" and rewrites it, which is what these rows guard against.
  interface SyncExportFieldRow {
    label: string;
    existing: string;
    request: { path: string; origin: string; peerPaths?: string[] };
    byteIdentical?: boolean;
    origin?: string;
    keeps?: string[];
    drops?: string[];
  }
  const commentedBlock =
    "sinks:\n  markdown-file: {}\nsync_export:\n  # where the export lands\n  path: /p.json   # the file\n  origin: a   # this machine\n  retention_days: 30\n  peer_paths:\n    - /q.json\n";
  it.each([
    {
      label:
        "same values in another key order, with comments and a foreign key",
      existing:
        "sinks:\n  markdown-file: {}\nsync_export:\n  # trailing note\n  origin: a\n  retention_days: 30\n  path: /p.json   # the file\n  peer_paths:\n    - /q.json\n",
      request: { path: "/p.json", origin: "a", peerPaths: ["/q.json"] },
      byteIdentical: true,
    },
    {
      label: "peer_paths given in the order the file already has",
      existing: commentedBlock,
      request: { path: "/p.json", origin: "a", peerPaths: ["/q.json"] },
      byteIdentical: true,
    },
    {
      label: "changed origin keeps the comments and the foreign key",
      existing: commentedBlock,
      request: { path: "/p.json", origin: "b", peerPaths: ["/q.json"] },
      origin: "b",
      keeps: [
        "# where the export lands",
        "# the file",
        "# this machine",
        "retention_days: 30",
        "- /q.json",
      ],
    },
    {
      label: "peer_paths missing from the request drops only that key",
      existing: commentedBlock,
      request: { path: "/p.json", origin: "a" },
      keeps: ["# where the export lands", "origin: a", "retention_days: 30"],
      drops: ["peer_paths"],
    },
    {
      label: "an empty peer_paths list drops only that key, like an absent one",
      existing: commentedBlock,
      request: { path: "/p.json", origin: "a", peerPaths: [] },
      keeps: ["# where the export lands", "origin: a", "retention_days: 30"],
      drops: ["peer_paths"],
    },
    {
      label: "a replaced peer_paths list keeps the comment inside the list",
      existing:
        "sinks:\n  markdown-file: {}\nsync_export:\n  path: /p.json\n  origin: a\n  peer_paths:\n    # which peers\n    - /q.json\n",
      request: {
        path: "/p.json",
        origin: "a",
        peerPaths: ["/q.json", "/r.json"],
      },
      keeps: ["# which peers", "- /q.json", "- /r.json"],
    },
    {
      label: "a longer peer_paths list replaces only that key",
      existing: commentedBlock,
      request: {
        path: "/p.json",
        origin: "a",
        peerPaths: ["/q.json", "/r.json"],
      },
      keeps: ["# where the export lands", "origin: a", "- /r.json"],
    },
    {
      label: "a null block keeps its comment and gains the fields",
      existing: "sinks:\n  markdown-file: {}\nsync_export: # note\n",
      request: { path: "/p.json", origin: "a" },
      keeps: ["# note", "path: /p.json", "origin: a"],
    },
    {
      label: "a block that is not a mapping is replaced",
      existing: "sinks:\n  markdown-file: {}\nsync_export: 7\n",
      request: { path: "/p.json", origin: "a" },
      keeps: ["path: /p.json", "origin: a"],
      drops: ["sync_export: 7"],
    },
  ] satisfies SyncExportFieldRow[])(
    "sync_export is merged field by field: $label",
    (row) => {
      const out = mergeConfigYaml(row.existing, "markdown-file", row.request);
      if (row.byteIdentical) {
        expect(out).toBe(row.existing);
      } else {
        expect(out).not.toBe(row.existing);
      }
      for (const kept of row.keeps ?? []) expect(out).toContain(kept);
      for (const dropped of row.drops ?? []) expect(out).not.toContain(dropped);
      if (row.origin !== undefined) {
        const parsed = parseYaml(out) as Record<string, any>;
        expect(parsed.sync_export.origin).toBe(row.origin);
        expect(parsed.sync_export.retention_days).toBe(30);
        expect(parsed.sync_export.path).toBe("/p.json");
      }
    },
  );
});

const detectFor = (settings: string | null) => () => ({
  claudeCodeSettingsPath: settings,
  ghAvailable: false,
  linearKeyPresent: false,
  agentTasksTokenPresent: false,
});

describe("runInit leaves both files alone on a refusal", () => {
  it("JSONC settings.json: both files stay byte-identical, config.yml stays absent", async () => {
    const settings = join(workDir, "claude", "settings.json");
    const configPath = join(workDir, "config.yml");
    const jsonc = '{\n  // my notes\n  "model": "opus",\n}\n';
    mkdirSync(join(workDir, "claude"));
    writeFileSync(settings, jsonc);
    const before = readFileSync(settings);
    await expect(
      runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: true,
        detect: detectFor(settings),
      }),
    ).rejects.toThrow(InitRefusalError);
    expect(readFileSync(settings).equals(before)).toBe(true);
    expect(existsSync(configPath)).toBe(false);
  });

  it("JSONC settings.json with an existing config.yml: config.yml is byte-identical too", async () => {
    const settings = join(workDir, "settings.json");
    const configPath = join(workDir, "config.yml");
    writeFileSync(settings, '{ "a": 1, }\n');
    writeFileSync(configPath, "# mine\nsome_key: 1\n");
    const sBefore = readFileSync(settings);
    const cBefore = readFileSync(configPath);
    await expect(
      runInit({
        configPath,
        sink: "linear",
        yes: true,
        installStopHook: true,
        detect: detectFor(settings),
      }),
    ).rejects.toThrow(/refusing to change/);
    expect(readFileSync(settings).equals(sBefore)).toBe(true);
    expect(readFileSync(configPath).equals(cBefore)).toBe(true);
  });

  it("broken config.yml with a valid settings.json: both unchanged", async () => {
    const settings = join(workDir, "settings.json");
    const configPath = join(workDir, "config.yml");
    writeFileSync(settings, '{ "model": "opus" }\n');
    writeFileSync(configPath, "foo: [\n");
    const sBefore = readFileSync(settings);
    const cBefore = readFileSync(configPath);
    await expect(
      runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: true,
        detect: detectFor(settings),
      }),
    ).rejects.toThrow(InitRefusalError);
    expect(readFileSync(settings).equals(sBefore)).toBe(true);
    expect(readFileSync(configPath).equals(cBefore)).toBe(true);
  });

  it("a broken settings.json is not read when the hook is not requested", async () => {
    const settings = join(workDir, "settings.json");
    const configPath = join(workDir, "config.yml");
    writeFileSync(settings, "{ // c\n}");
    const out = await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: detectFor(settings),
    });
    expect(out.configWritten).toBe(true);
    expect(readFileSync(settings, "utf8")).toBe("{ // c\n}");
  });
});

describe("runInit keeps comments under a null sinks", () => {
  it("every comment line of a commented-out sinks section is still in the written file", async () => {
    const configPath = join(workDir, "config.yml");
    const input =
      "# my config\nsinks:\n  # agent-tasks:\n  #   mode: rest\n  #   apiBase: https://agent-tasks.example.com\nother: 1\n";
    writeFileSync(configPath, input);
    const out = await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    expect(out.configWritten).toBe(true);
    const written = readFileSync(configPath, "utf8");
    for (const line of input.split("\n").filter((l) => l.includes("#"))) {
      expect(written).toContain(line.trim());
    }
  });
});

describe("runInit keeps config comments and ignores default_sink", () => {
  const COMMENTED = [
    "# my config",
    "sinks:",
    "  agent-tasks:",
    "    mode: rest",
    "    apiBase: https://agent-tasks.example.com",
    "    projectId: 00000000-0000-0000-0000-000000000000",
    "    # token: # set AGENT_TASKS_TOKEN env var instead in production",
    "",
  ].join("\n");

  it("every comment line survives, and a second run changes nothing", async () => {
    const configPath = join(workDir, "config.yml");
    writeFileSync(configPath, COMMENTED);
    const first = await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    expect(first.configWritten).toBe(true);
    const written = readFileSync(configPath, "utf8");
    for (const line of COMMENTED.split("\n").filter((l) => l.includes("#"))) {
      expect(written).toContain(line);
    }
    const second = await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    expect(second.configWritten).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(written);
  });

  it("keeps the chosen sink for display and does not write default_sink", async () => {
    const configPath = join(workDir, "config.yml");
    const out = await runInit({
      configPath,
      sink: "linear",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    expect(out.defaultSink).toBe("linear");
    expect(out.nextSteps.join("\n")).toContain(
      `Fill in sinks.linear in ${configPath} first.`,
    );
    expect(out.nextSteps.join("\n")).not.toContain(
      "friction-log file 1 --sink linear",
    );
    expect(readFileSync(configPath, "utf8")).not.toContain("default_sink");
  });

  it("an existing default_sink line stays, and `file` without --sink still uses markdown-file", async () => {
    const configPath = join(workDir, "config.yml");
    writeFileSync(configPath, "default_sink: github-issues\n");
    await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    expect(readFileSync(configPath, "utf8")).toContain(
      "default_sink: github-issues",
    );
    const logged = runLog({
      title: "t",
      tool: "x",
      dbPath: join(workDir, "db.sqlite"),
    });
    const res = await runFile({
      frictionId: logged.id,
      sinkTarget: join(workDir, "notes"),
      configPath,
      dbPath: join(workDir, "db.sqlite"),
    });
    expect(res.sinkName).toBe("markdown-file");
  });
});

describe("runInit writes config.yml and settings.json atomically", () => {
  const files = [
    {
      name: "config.yml",
      old: "# mine\nsome_key: 1\n",
      now: (r: string) => expect(readFileSync(r, "utf8")).toContain("sinks:"),
    },
    {
      name: "settings.json",
      old: '{ "model": "opus" }\n',
      now: (r: string) => expect(readFileSync(r, "utf8")).toContain(HOOK_CMD),
    },
  ];
  const run = (configPath: string, settings: string) =>
    runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: true,
      detect: detectFor(settings),
    });

  it.each(files)("keeps the mode of an existing $name", async (f) => {
    const configPath = join(workDir, "config.yml");
    const settings = join(workDir, "settings.json");
    writeFileSync(configPath, files[0].old);
    writeFileSync(settings, files[1].old);
    const target = f.name === "config.yml" ? configPath : settings;
    chmodSync(target, 0o664);
    await run(configPath, settings);
    f.now(target);
    expect(statSync(target).mode & 0o7777).toBe(0o664);
  });

  it.each(files)(
    "a symbolic link $name stays a link and its target gets the content",
    async (f) => {
      mkdirSync(join(workDir, "dotfiles"));
      const configPath = join(workDir, "config.yml");
      const settings = join(workDir, "settings.json");
      const real = join(workDir, "dotfiles", f.name);
      writeFileSync(real, f.old);
      const other = f.name === "config.yml" ? settings : configPath;
      writeFileSync(other, files[f.name === "config.yml" ? 1 : 0].old);
      const link = f.name === "config.yml" ? configPath : settings;
      rmSync(link, { force: true });
      symlinkSync(real, link);
      await run(configPath, settings);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      f.now(real);
      f.now(link);
    },
  );

  it.each([
    ["config.yml", "dotfiles/config.yml"],
    ["settings.json", "dotfiles/not-yet/settings.json"],
  ])(
    "a dangling symbolic link %s stays a link and its target is created",
    async (name, rel) => {
      mkdirSync(join(workDir, "dotfiles"));
      const configPath = join(workDir, "config.yml");
      const settings = join(workDir, "settings.json");
      const link = name === "config.yml" ? configPath : settings;
      const real = join(workDir, rel);
      symlinkSync(real, link);
      await run(configPath, settings);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      (name === "config.yml" ? files[0] : files[1]).now(real);
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "a write that fails leaves the old file and no temporary file",
    async () => {
      // A directory that cannot take a new entry, holding a file that could
      // still be written to in place: only a temporary-file write fails here.
      const dir = join(workDir, "locked");
      mkdirSync(dir);
      const configPath = join(dir, "config.yml");
      writeFileSync(configPath, "# mine\nsome_key: 1\n");
      chmodSync(dir, 0o500);
      try {
        const failed = runInit({
          configPath,
          sink: "markdown-file",
          yes: true,
          installStopHook: false,
          detect: detectFor(null),
        });
        // Names the file the user knows, not the hidden temporary file, and
        // keeps the system error as the cause.
        await expect(failed).rejects.toThrow(
          `init: could not write ${realpathSync(configPath)} (EACCES)`,
        );
        await expect(failed).rejects.not.toThrow(/\.tmp/);
        await expect(failed).rejects.toMatchObject({
          cause: expect.objectContaining({ code: "EACCES" }),
        });
        expect(readFileSync(configPath, "utf8")).toBe("# mine\nsome_key: 1\n");
        expect(readdirSync(dir)).toEqual(["config.yml"]);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );
});

describe("runInit creates a private config.yml", () => {
  let savedUmask: number;
  beforeEach(() => {
    savedUmask = process.umask(0o022);
  });
  afterEach(() => {
    process.umask(savedUmask);
  });
  const modeOf = (path: string) => statSync(path).mode & 0o777;

  it.each([0o022, 0o077, 0o277])(
    "a new config.yml in new directories is 0600 inside 0700 under umask %o",
    async (umask) => {
      process.umask(umask);
      const rootMode = modeOf(workDir);
      const configPath = join(workDir, "a", "b", "config.yml");
      await runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: false,
        detect: detectFor(null),
      });
      expect(modeOf(configPath)).toBe(0o600);
      expect(modeOf(join(workDir, "a"))).toBe(0o700);
      expect(modeOf(join(workDir, "a", "b"))).toBe(0o700);
      expect(modeOf(workDir)).toBe(rootMode);
    },
  );

  it("leaves an existing directory and an existing config.yml at their mode", async () => {
    const dir = join(workDir, "already");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const configPath = join(dir, "config.yml");
    writeFileSync(configPath, "# mine\nsome_key: 1\n");
    chmodSync(configPath, 0o644);
    await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    expect(modeOf(dir)).toBe(0o755);
    expect(modeOf(configPath)).toBe(0o644);
  });

  it("does not re-model an existing 0755 directory reached through ..", async () => {
    const existing = join(workDir, "existing");
    mkdirSync(existing);
    chmodSync(existing, 0o755);
    const configPath = `${existing}/new/../config.yml`;
    await runInit({
      configPath,
      sink: "markdown-file",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    expect(modeOf(existing)).toBe(0o755);
    expect(modeOf(join(existing, "new"))).toBe(0o700);
    expect(modeOf(join(existing, "config.yml"))).toBe(0o600);
  });

  it("refuses when a config.yml appears through .. after its directories are created", async () => {
    const existing = join(workDir, "existing");
    mkdirSync(existing);
    const real = join(existing, "config.yml");
    writeFileSync(real, "# mine\nsome_key: 1\n");
    chmodSync(real, 0o644);
    const configPath = `${existing}/new/../config.yml`;
    await expect(
      runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: false,
        detect: detectFor(null),
      }),
    ).rejects.toThrow(/refusing to change/);
    expect(readFileSync(real, "utf8")).toBe("# mine\nsome_key: 1\n");
    expect(modeOf(real)).toBe(0o644);
  });

  it("refuses when a config link's target exists although the link read as dangling", async () => {
    const real = join(workDir, "real.yml");
    writeFileSync(real, "# mine\n");
    const configPath = join(workDir, "config.yml");
    symlinkSync(`${workDir}/missing/../real.yml`, configPath);
    await expect(
      runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: false,
        detect: detectFor(null),
      }),
    ).rejects.toThrow(/refusing to change/);
    expect(readFileSync(real, "utf8")).toBe("# mine\n");
  });

  it.skipIf(process.getuid?.() === 0)(
    "reports the mkdir that failed when a parent is not writable",
    async () => {
      const locked = join(workDir, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o500);
      try {
        await expect(
          runInit({
            configPath: join(locked, "new", "config.yml"),
            sink: "markdown-file",
            yes: true,
            installStopHook: false,
            detect: detectFor(null),
          }),
        ).rejects.toMatchObject({ code: "EACCES", syscall: "mkdir" });
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  it("a dangling config.yml link into missing directories creates 0700 dirs and a 0600 target", async () => {
    const previous = process.umask(0o022);
    try {
      const configPath = join(workDir, "config.yml");
      const target = join(workDir, "missing", "deep", "config.yml");
      symlinkSync(target, configPath);
      await runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: false,
        detect: detectFor(null),
      });
      expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
      expect(modeOf(join(workDir, "missing"))).toBe(0o700);
      expect(modeOf(join(workDir, "missing", "deep"))).toBe(0o700);
      expect(modeOf(target)).toBe(0o600);
      expect(readFileSync(target, "utf8")).toContain("sinks:");
    } finally {
      process.umask(previous);
    }
  });

  it("a new settings.json keeps the mode a plain create gives under umask 022", async () => {
    process.umask(0o022);
    const settings = join(workDir, "claude", "settings.json");
    await runInit({
      configPath: join(workDir, "config.yml"),
      sink: "markdown-file",
      yes: true,
      installStopHook: true,
      detect: detectFor(settings),
    });
    expect(modeOf(settings)).toBe(0o644);
    expect(modeOf(join(workDir, "claude"))).toBe(0o755);
  });
});

describe("runInit next steps for a scaffold placeholder", () => {
  const rows: Array<{
    label: string;
    sink:
      | "markdown-file"
      | "stdout-json"
      | "github-issues"
      | "agent-tasks"
      | "linear";
    existing?: string;
    fillIn: boolean;
  }> = [
    { label: "fresh github-issues", sink: "github-issues", fillIn: true },
    { label: "fresh agent-tasks", sink: "agent-tasks", fillIn: true },
    { label: "fresh linear", sink: "linear", fillIn: true },
    { label: "fresh markdown-file", sink: "markdown-file", fillIn: false },
    { label: "fresh stdout-json", sink: "stdout-json", fillIn: false },
    {
      label: "github-issues already filled in",
      sink: "github-issues",
      existing: "sinks:\n  github-issues:\n    repo: real-org/real-repo\n",
      fillIn: false,
    },
    {
      label: "agent-tasks with only projectId still a placeholder",
      sink: "agent-tasks",
      existing:
        "sinks:\n  agent-tasks:\n    mode: rest\n    apiBase: https://tasks.example.org\n    projectId: <uuid>\n",
      fillIn: true,
    },
    {
      label: "linear already filled in",
      sink: "linear",
      existing:
        "sinks:\n  linear:\n    teamId: 11111111-2222-3333-4444-555555555555\n    state: Backlog\n",
      fillIn: false,
    },
    {
      label: "agent-tasks with only the example apiBase still a placeholder",
      sink: "agent-tasks",
      existing:
        "sinks:\n  agent-tasks:\n    mode: rest\n    apiBase: https://agent-tasks.example.test\n    projectId: 11111111-2222-3333-4444-555555555555\n",
      fillIn: true,
    },
    {
      label: "filled chosen section next to a placeholder of another sink",
      sink: "github-issues",
      existing:
        "sinks:\n  github-issues:\n    repo: real-org/real-repo\n  linear:\n    teamId: <team-uuid>\n    state: Backlog\n",
      fillIn: false,
    },
    {
      label: "repo through an alias to a placeholder",
      sink: "github-issues",
      existing:
        "placeholder: &p owner/repo\nsinks:\n  github-issues:\n    repo: *p\n",
      fillIn: true,
    },
    {
      label: "section through an alias holding a placeholder",
      sink: "github-issues",
      existing:
        "section: &sec\n  repo: owner/repo\nsinks:\n  github-issues: *sec\n",
      fillIn: true,
    },
    {
      label: "a merge key to a placeholder next to a filled repo",
      sink: "github-issues",
      existing:
        "base: &b\n  repo: owner/repo\nsinks:\n  github-issues:\n    <<: *b\n    repo: real-org/real-repo\n",
      fillIn: false,
    },
    {
      label: "a filled section with an alias to itself",
      sink: "github-issues",
      existing:
        "sinks:\n  github-issues: &a\n    repo: real-org/real-repo\n    self: *a\n",
      fillIn: false,
    },
    {
      label: "a comment equal to a placeholder is not a placeholder",
      sink: "github-issues",
      existing:
        "sinks:\n  github-issues:\n    repo: real-org/real-repo # owner/repo\n",
      fillIn: false,
    },
  ];

  it.each(rows)("$label", async (row) => {
    const configPath = join(workDir, "config.yml");
    if (row.existing !== undefined) writeFileSync(configPath, row.existing);
    const out = await runInit({
      configPath,
      sink: row.sink,
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    const steps = out.nextSteps.join("\n");
    if (row.fillIn) {
      expect(steps).toContain(
        `Fill in sinks.${row.sink} in ${configPath} first.`,
      );
      expect(steps).not.toContain(`friction-log file 1 --sink ${row.sink}`);
    } else {
      expect(steps).toContain(`friction-log file 1 --sink ${row.sink}`);
      expect(steps).not.toContain(`Fill in sinks.${row.sink}`);
    }
  });

  it("does not print the text of an unsupported tag from the config", async () => {
    const configPath = join(workDir, "config.yml");
    writeFileSync(
      configPath,
      "sinks:\n  github-issues:\n    repo: real-org/real-repo\n  linear:\n    apiKey: !vault s3cret\n",
    );
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on("warning", onWarning);
    try {
      await runInit({
        configPath,
        sink: "github-issues",
        yes: true,
        installStopHook: false,
        detect: detectFor(null),
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("warning", onWarning);
    }
    expect(warnings.join("\n")).not.toContain("s3cret");
  });

  it("escapes control characters in the config path of both path lines", async () => {
    const configPath = join(workDir, "con\u001b[31mfig.yml");
    const out = await runInit({
      configPath,
      sink: "linear",
      yes: true,
      installStopHook: false,
      detect: detectFor(null),
    });
    const escaped = configPath.replace("\u001b", "\\x1b");
    expect(out.nextSteps[0]).toBe(`Configuration written to ${escaped}.`);
    expect(out.nextSteps.join("\n")).toContain(
      `Fill in sinks.linear in ${escaped} first.`,
    );
    for (const line of out.nextSteps) {
      expect(line).not.toContain("\u001b");
      expect(sanitizeForTerminalLine(line)).toBe(line);
    }
  });
});

describe("runInit names what it already wrote when the Stop-hook write fails", () => {
  const failedInit = async (
    configPath: string,
    settings: string | null,
  ): Promise<Error | null> => {
    try {
      await runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: true,
        detect: detectFor(settings),
      });
      return null;
    } catch (err) {
      return err as Error;
    }
  };

  const asRoot = process.getuid?.() === 0;

  it.skipIf(asRoot)(
    "config.yml was written: the cause stays, config.yml is named as written, settings.json as not, a second run completes it",
    async () => {
      const claudeDir = join(workDir, "claude");
      mkdirSync(claudeDir);
      const settings = join(claudeDir, "settings.json");
      const configPath = join(workDir, "config.yml");
      chmodSync(claudeDir, 0o500);
      try {
        const err = await failedInit(configPath, settings);
        expect(err).not.toBeNull();
        const message = err!.message;
        // The cause is still in front: the file the user knows, its error
        // code, and no hidden temporary file.
        expect(message).toMatch(
          /init: could not write \S+settings\.json \(EACCES\)/,
        );
        expect(message).not.toContain(".tmp");
        expect((err!.cause as NodeJS.ErrnoException).code).toBe("EACCES");
        expect(message).toContain(`${configPath} was already written`);
        expect(message).toContain(`${settings} was not written`);
        expect(message).toContain(
          `Fix the cause, then run "init --install-stop-hook" again to complete it.`,
        );
        // What the message claims: config.yml is there, settings.json is not,
        // and the locked directory holds no leftover temporary file.
        expect(readFileSync(configPath, "utf8")).toContain("sinks:");
        expect(existsSync(settings)).toBe(false);
      } finally {
        chmodSync(claudeDir, 0o700);
      }
      expect(readdirSync(claudeDir)).toEqual([]);
    },
  );

  it.skipIf(asRoot)(
    "config.yml already had its final content: it is not claimed as written",
    async () => {
      const claudeDir = join(workDir, "claude");
      mkdirSync(claudeDir);
      const settings = join(claudeDir, "settings.json");
      const configPath = join(workDir, "config.yml");
      // First run writes both files; config.yml now has its final content.
      await runInit({
        configPath,
        sink: "markdown-file",
        yes: true,
        installStopHook: true,
        detect: detectFor(settings),
      });
      const configContent = readFileSync(configPath);
      // settings.json asks for a write again (the hook is gone), and its
      // directory cannot take the temporary file.
      writeFileSync(settings, '{ "model": "opus" }\n');
      chmodSync(claudeDir, 0o500);
      try {
        const err = await failedInit(configPath, settings);
        expect(err).not.toBeNull();
        const message = err!.message;
        expect(message).toContain("(EACCES)");
        expect(message).toContain(
          `${configPath} already had its final content`,
        );
        expect(message).not.toContain(`${configPath} was already written`);
        expect(message).toContain(`${settings} was not written`);
        expect(message).toContain(
          `Fix the cause, then run "init --install-stop-hook" again to complete it.`,
        );
        expect(readFileSync(configPath).equals(configContent)).toBe(true);
      } finally {
        chmodSync(claudeDir, 0o700);
      }
    },
  );

  it.skipIf(asRoot)(
    "a first-write failure keeps its own message and claims nothing was written",
    async () => {
      const dir = join(workDir, "locked");
      mkdirSync(dir);
      const configPath = join(dir, "config.yml");
      writeFileSync(configPath, "# mine\nsome_key: 1\n");
      const settings = join(workDir, "settings.json");
      writeFileSync(settings, '{ "model": "opus" }\n');
      chmodSync(dir, 0o500);
      try {
        const err = await failedInit(configPath, settings);
        expect(err).not.toBeNull();
        // Byte-identical to the message a run without --install-stop-hook
        // gives for the same failure (see the atomic-write test above).
        expect(err!.message).toBe(
          `init: could not write ${realpathSync(configPath)} (EACCES); its directory must be writable. The file was left as it was.`,
        );
        expect(err!.message).not.toContain("settings.json");
        expect(err!.message).not.toContain("already written");
        expect(err!.message).not.toContain("was not written");
        expect(err!.message).not.toContain("again to complete it");
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it.skipIf(asRoot)(
    "both paths of the new message go through the terminal sanitiser",
    async () => {
      const claudeDir = join(workDir, "claude\u001b[31m");
      mkdirSync(claudeDir);
      const settings = join(claudeDir, "settings.json");
      const configPath = join(workDir, "con\u001b[31mfig.yml");
      chmodSync(claudeDir, 0o500);
      try {
        const err = await failedInit(configPath, settings);
        expect(err).not.toBeNull();
        const message = err!.message;
        expect(message).toContain("con\\x1b[31mfig.yml was already written");
        expect(message).toContain(
          "claude\\x1b[31m/settings.json was not written",
        );
        expect(sanitizeForTerminalLine(message)).toBe(message);
      } finally {
        chmodSync(claudeDir, 0o700);
      }
    },
  );

  it.skipIf(asRoot)(
    "a directory that cannot be created: the system error is sanitised and ends its sentence",
    async () => {
      const locked = join(workDir, "locked");
      mkdirSync(locked);
      const claudeDir = join(workDir, "claude");
      mkdirSync(claudeDir);
      const settings = join(claudeDir, "settings.json");
      symlinkSync(join(locked, "x\u001b[31m", "settings.json"), settings);
      const configPath = join(workDir, "config.yml");
      chmodSync(locked, 0o500);
      try {
        const err = await failedInit(configPath, settings);
        expect(err).not.toBeNull();
        const message = err!.message;
        expect(message).toContain("EACCES");
        expect(message).toContain("x\\x1b[31m");
        expect(sanitizeForTerminalLine(message)).toBe(message);
        expect(message).toContain(`. ${configPath} was already written; `);
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  it.skipIf(asRoot)(
    "the CLI exits 1 and its stderr carries the cause and the three facts",
    () => {
      const PKG = join(import.meta.dirname, "..");
      const claudeHome = join(workDir, "claude");
      mkdirSync(claudeHome);
      const configPath = join(workDir, "config.yml");
      chmodSync(claudeHome, 0o500);
      let r;
      try {
        r = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            join(PKG, "src", "cli.ts"),
            "init",
            "--yes",
            "--sink",
            "markdown-file",
            "--install-stop-hook",
            "--config",
            configPath,
          ],
          {
            cwd: PKG,
            env: { ...process.env, CLAUDE_HOME: claudeHome },
            encoding: "utf8",
            timeout: 30_000,
          },
        );
      } finally {
        chmodSync(claudeHome, 0o700);
      }
      expect(r.status).toBe(1);
      // settings.json does not exist yet, so the error names the path init
      // was asked to write (resolveLinkTarget keeps a missing path as it is).
      expect(r.stderr).toContain(
        `init: could not write ${join(claudeHome, "settings.json")} (EACCES)`,
      );
      expect(r.stderr).toContain(`${configPath} was already written`);
      expect(r.stderr).toContain(
        `${join(claudeHome, "settings.json")} was not written`,
      );
      expect(r.stderr).toContain(
        `Fix the cause, then run "init --install-stop-hook" again to complete it.`,
      );
      expect(readFileSync(configPath, "utf8")).toContain("sinks:");
      expect(existsSync(join(claudeHome, "settings.json"))).toBe(false);
    },
    60_000,
  );
});

describe("init --install-stop-hook without a Claude Code directory (real CLI)", () => {
  const PKG = join(import.meta.dirname, "..");
  const initCli = (args: string[]) => {
    const claudeHome = join(workDir, "no-such-claude");
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(PKG, "src", "cli.ts"), "init", "--yes", ...args],
      {
        cwd: PKG,
        env: { ...process.env, CLAUDE_HOME: claudeHome },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    return { r, claudeHome };
  };

  it("says why nothing was installed, exits 0 and still writes config.yml", () => {
    const configPath = join(workDir, "config.yml");
    const { r, claudeHome } = initCli([
      "--sink",
      "markdown-file",
      "--install-stop-hook",
      "--config",
      configPath,
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Stop-hook not installed");
    expect(r.stdout).toContain(claudeHome);
    expect(r.stdout).toContain("does not exist");
    expect(r.stdout).toContain("CLAUDE_HOME");
    expect(existsSync(configPath)).toBe(true);
    expect(existsSync(claudeHome)).toBe(false);
  }, 40_000);

  it("keeps the old output without the flag", () => {
    const { r, claudeHome } = initCli([
      "--sink",
      "markdown-file",
      "--config",
      join(workDir, "config.yml"),
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      'Stop-hook not installed. Run "friction-log scan" manually',
    );
    expect(r.stdout).not.toContain(claudeHome);
  }, 40_000);
});

describe("init with a blank CLAUDE_HOME (real CLI)", () => {
  const PKG = join(import.meta.dirname, "..");
  const initCli = (claudeHome: string) => {
    const configPath = join(workDir, "config.yml");
    const r = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(PKG, "src", "cli.ts"),
        "init",
        "--yes",
        "--sink",
        "markdown-file",
        "--install-stop-hook",
        "--config",
        configPath,
      ],
      {
        cwd: PKG,
        env: { ...process.env, HOME: workDir, CLAUDE_HOME: claudeHome },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    return { r, configPath };
  };

  it.each(["", "   "])(
    "CLAUDE_HOME %j counts as unset and installs into ~/.claude",
    (blank) => {
      mkdirSync(join(workDir, ".claude"));
      const { r } = initCli(blank);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Stop-hook installed");
      const settings = join(workDir, ".claude", "settings.json");
      expect(readFileSync(settings, "utf8")).toContain(HOOK_CMD);
    },
    40_000,
  );

  it("a set CLAUDE_HOME wins over ~/.claude", () => {
    const custom = join(workDir, "custom-claude");
    mkdirSync(join(workDir, ".claude"));
    mkdirSync(custom);
    const { r } = initCli(custom);
    expect(r.status).toBe(0);
    expect(readFileSync(join(custom, "settings.json"), "utf8")).toContain(
      HOOK_CMD,
    );
    expect(existsSync(join(workDir, ".claude", "settings.json"))).toBe(false);
  }, 40_000);
});

/** Every init spawn below sets CLAUDE_HOME to a path inside the test's own
 * workDir, so none of them can read or write the `~/.claude` of whoever runs
 * the suite. The sentinels are what `init` must leave byte-identical when it
 * gets no answer or handles only the Stop-hook. */
const SENTINEL_CONFIG = "default_sink: linear # sentinel\n";
const SENTINEL_SETTINGS = '{\n  "model": "sentinel"\n}\n';
const INSTALLED_SETTINGS =
  '{\n  "hooks": {\n    "Stop": [\n      {\n        "matcher": "",\n' +
  '        "hooks": [\n' +
  '          { "type": "command", "command": "friction-log scan --silent --stdin-payload" }\n' +
  "        ]\n      }\n    ]\n  }\n}\n";

type InitInput = NonNullable<Parameters<typeof runInit>[0]>;

const initArgs = (configPath: string, args: string[]): string[] => [
  "--import",
  "tsx",
  join(import.meta.dirname, "..", "src", "cli.ts"),
  "init",
  "--config",
  configPath,
  ...args,
];

describe("init when stdin ends before an answer (real CLI)", () => {
  const PKG = join(import.meta.dirname, "..");
  // readline runs in terminal mode only when its output is a TTY, and only
  // there does it read a control byte of its own: forcing the flag on the
  // child's stdout lets a pipe carry what a terminal user types as Ctrl+C or
  // Ctrl+D. No file is involved, and nothing outside the test's own workDir is.
  const FORCE_TTY = [
    "--import",
    "data:text/javascript,process.stdout.isTTY=true",
  ];
  const initCli = (args: string[], stdin: string, forcedTty = false) => {
    const claudeHome = join(workDir, "claude");
    mkdirSync(claudeHome);
    const configPath = join(workDir, "config.yml");
    const settingsPath = join(claudeHome, "settings.json");
    writeFileSync(configPath, SENTINEL_CONFIG);
    writeFileSync(settingsPath, SENTINEL_SETTINGS);
    const nodeArgs = initArgs(configPath, args);
    const r = spawnSync(
      process.execPath,
      forcedTty ? [...FORCE_TTY, ...nodeArgs] : nodeArgs,
      {
        cwd: PKG,
        env: { ...process.env, CLAUDE_HOME: claudeHome },
        encoding: "utf8",
        timeout: 15_000,
        input: stdin,
      },
    );
    return { r, configPath, settingsPath };
  };

  // The last row is the trap of two questions on one pipe: the interface of
  // the first consumes the whole input, so the second one ends with no answer.
  const noAnswerCases: Array<[string, string[], string]> = [
    ["with no flag", [], ""],
    [
      "with --install-stop-hook, which skips only the Stop-hook question",
      ["--install-stop-hook"],
      "",
    ],
    [
      "with --sink, which skips only the sink question",
      ["--sink", "markdown-file"],
      "",
    ],
    [
      "after one answer, when the piped input runs out before the second question",
      [],
      "1\n",
    ],
  ];

  it.each(noAnswerCases)(
    "%s: exit 1, one stderr line naming --yes and --stop-hook-only, nothing written",
    (_name, args, stdin) => {
      const { r, configPath, settingsPath } = initCli(args, stdin);
      expect(r.status).toBe(1);
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
      expect(r.stderr).toContain("no answer");
      expect(r.stderr).toContain("nothing was written");
      expect(r.stderr).toContain("--yes");
      expect(r.stderr).toContain("--stop-hook-only");
      expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
      expect(readFileSync(settingsPath, "utf8")).toBe(SENTINEL_SETTINGS);
    },
    40_000,
  );

  const answeredCases: Array<[string, string[], string, boolean]> = [
    ["the sink question", ["--install-stop-hook"], "1\n", true],
    ["the Stop-hook question", ["--sink", "markdown-file"], "n\n", false],
  ];

  it.each(answeredCases)(
    "%s answered: init goes on with that answer and finishes with exit 0, so the close that follows an answer is not a failure",
    (_name, args, stdin, hookInstalled) => {
      const { r, configPath, settingsPath } = initCli(args, stdin);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain("no answer");
      expect(readFileSync(configPath, "utf8")).toContain("markdown-file");
      expect(readFileSync(settingsPath, "utf8").includes(HOOK_CMD)).toBe(
        hookInstalled,
      );
    },
    40_000,
  );

  // A question that fails on its own is not one that got no answer: on Ctrl+C
  // or Ctrl+D the question rejects with its own message, and the interface
  // closes in the same turn. Only the close may be called an ended input, so
  // the question's own error has to win the race, and the user must not be
  // told that no answer came after they interrupted the prompt themselves.
  const interruptedCases: Array<[string, string, string]> = [
    ["Ctrl+C", "\u0003", "Aborted with Ctrl+C"],
    ["Ctrl+D", "\u0004", "Aborted with Ctrl+D"],
  ];

  it.each(interruptedCases)(
    "%s at the prompt: exit 1, one stderr line with the key's own message and no no-answer text, nothing written",
    (_name, stdin, phrase) => {
      const { r, configPath, settingsPath } = initCli([], stdin, true);
      expect(r.status).toBe(1);
      expect(r.stderr.trim().split("\n")).toHaveLength(1);
      expect(r.stderr).toContain(phrase);
      expect(r.stderr).not.toContain("no answer");
      expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
      expect(readFileSync(settingsPath, "utf8")).toBe(SENTINEL_SETTINGS);
    },
    40_000,
  );
});

describe("init --stop-hook-only", () => {
  const savedClaudeHome = process.env.CLAUDE_HOME;
  afterEach(() => {
    if (savedClaudeHome === undefined) delete process.env.CLAUDE_HOME;
    else process.env.CLAUDE_HOME = savedClaudeHome;
  });

  const setup = () => {
    const claudeHome = join(workDir, "claude");
    mkdirSync(claudeHome);
    const settingsPath = join(claudeHome, "settings.json");
    const configPath = join(workDir, "config.yml");
    writeFileSync(settingsPath, SENTINEL_SETTINGS);
    writeFileSync(configPath, SENTINEL_CONFIG);
    process.env.CLAUDE_HOME = claudeHome;
    return { configPath, settingsPath };
  };

  it("asks nothing, detects no sink, writes the hook and leaves config.yml byte-identical", async () => {
    const { configPath, settingsPath } = setup();
    const out = await runInit({ configPath, stopHookOnly: true });
    expect(out.stopHookOnly).toBe(true);
    expect(out.configWritten).toBe(false);
    expect(out.configExistedBefore).toBeUndefined();
    expect(out.defaultSink).toBeUndefined();
    expect(out.stopHookWrittenTo).toBe(settingsPath);
    expect(out.nextSteps.join("\n")).not.toContain("Configuration written");
    expect(out.nextSteps.join("\n")).toContain("Stop-hook installed at");
    expect(readFileSync(settingsPath, "utf8")).toContain(HOOK_CMD);
    expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
  });

  const refusedAlongside: Array<[string, InitInput]> = [
    ["--sink", { sink: "linear" }],
    [
      "a sync-export path and origin",
      { syncExport: { path: "/s/m.json", origin: "mac" } },
    ],
    [
      "a sync-export option that asks for no block",
      { syncExportRequested: true },
    ],
  ];

  it.each(refusedAlongside)(
    "refuses %s with --stop-hook-only and writes nothing",
    async (_name, alongside) => {
      const { configPath, settingsPath } = setup();
      await expect(
        runInit({ configPath, stopHookOnly: true, ...alongside }),
      ).rejects.toThrow(/--stop-hook-only cannot be combined with/);
      expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
      expect(readFileSync(settingsPath, "utf8")).toBe(SENTINEL_SETTINGS);
    },
  );
});

describe("init --stop-hook-only (real CLI)", () => {
  const PKG = join(import.meta.dirname, "..");
  const initCli = (
    args: string[],
    setup: {
      claudeHome?: string;
      createClaudeDir?: boolean;
      settings?: string;
      config?: string | null;
    } = {},
  ) => {
    const claudeHome = setup.claudeHome ?? join(workDir, "claude");
    if (setup.createClaudeDir !== false)
      mkdirSync(claudeHome, { recursive: true });
    if (setup.settings !== undefined) {
      writeFileSync(join(claudeHome, "settings.json"), setup.settings);
    }
    const configPath = join(workDir, "config.yml");
    if (setup.config !== null) {
      writeFileSync(configPath, setup.config ?? SENTINEL_CONFIG);
    }
    const r = spawnSync(process.execPath, initArgs(configPath, args), {
      cwd: PKG,
      env: { ...process.env, CLAUDE_HOME: claudeHome },
      encoding: "utf8",
      timeout: 15_000,
      // Closed, unanswered stdin in every row: a question here would end the
      // run with exit 1 instead of the Stop-hook being handled.
      input: "",
    });
    return { r, configPath, claudeHome };
  };

  it("installs the hook and says nothing about config.yml that it did not do", () => {
    const { r, configPath, claudeHome } = initCli(["--stop-hook-only"], {
      settings: SENTINEL_SETTINGS,
    });
    expect(r.status).toBe(0);
    expect(readFileSync(join(claudeHome, "settings.json"), "utf8")).toContain(
      HOOK_CMD,
    );
    expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
    expect(r.stdout).toContain("Stop-hook installed at");
    expect(r.stdout).toContain("config.yml was not read or written");
    expect(r.stdout).not.toContain("no change to");
    expect(r.stdout).not.toContain("Configuration written");
    expect(r.stdout).not.toContain("Default sink");
  }, 40_000);

  it("creates the settings.json of a Claude Code directory that has none yet", () => {
    const { r, configPath, claudeHome } = initCli(["--stop-hook-only"]);
    expect(r.status).toBe(0);
    const settingsPath = join(claudeHome, "settings.json");
    expect(existsSync(settingsPath)).toBe(true);
    expect(readFileSync(settingsPath, "utf8")).toContain(HOOK_CMD);
    expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
    expect(r.stdout).toContain("Stop-hook installed at");
  }, 40_000);

  it("exits 0 and keeps a settings.json that already has the hook", () => {
    const { r, claudeHome } = initCli(["--stop-hook-only"], {
      settings: INSTALLED_SETTINGS,
    });
    expect(r.status).toBe(0);
    expect(readFileSync(join(claudeHome, "settings.json"), "utf8")).toBe(
      INSTALLED_SETTINGS,
    );
    expect(r.stdout).toContain("already installed");
  }, 40_000);

  it("does not create a config.yml that is not there", () => {
    const { r, configPath } = initCli(["--stop-hook-only"], {
      settings: SENTINEL_SETTINGS,
      config: null,
    });
    expect(r.status).toBe(0);
    expect(existsSync(configPath)).toBe(false);
  }, 40_000);

  it("accepts --yes, which it would need no answer to honour either", () => {
    const { r, claudeHome } = initCli(["--stop-hook-only", "--yes"], {
      settings: SENTINEL_SETTINGS,
    });
    expect(r.status).toBe(0);
    expect(readFileSync(join(claudeHome, "settings.json"), "utf8")).toContain(
      HOOK_CMD,
    );
  }, 40_000);

  it("refuses a Claude Code directory that does not exist", () => {
    const claudeHome = join(workDir, "no-such-claude");
    const { r } = initCli(["--stop-hook-only"], {
      claudeHome,
      createClaudeDir: false,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(claudeHome);
    expect(r.stderr).toContain("does not exist or is not a directory");
    expect(r.stderr).toContain("CLAUDE_HOME");
    expect(r.stderr).toContain("--stop-hook-only");
    expect(existsSync(claudeHome)).toBe(false);
  }, 40_000);

  it("refuses a CLAUDE_HOME that is no directory with the same message", () => {
    const notADirectory = join(workDir, "claude-home-is-a-file");
    writeFileSync(notADirectory, "not a directory\n");
    const { r, configPath } = initCli(["--stop-hook-only"], {
      claudeHome: notADirectory,
      createClaudeDir: false,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(notADirectory);
    expect(r.stderr).toContain("does not exist or is not a directory");
    expect(r.stderr).toContain("CLAUDE_HOME");
    expect(r.stderr).toContain("--stop-hook-only");
    // Nothing is written while looking for the directory: neither the file
    // that stands in its place nor the config it does not touch.
    expect(readFileSync(notADirectory, "utf8")).toBe("not a directory\n");
    expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
  }, 40_000);

  // The full init path keeps its own report for the same CLAUDE_HOME: it wrote
  // config.yml before it reached the hook, so its error is the second write
  // that failed. --stop-hook-only writes no config, so it refuses up front.
  it("keeps --install-stop-hook reporting the failed write for that CLAUDE_HOME", () => {
    const notADirectory = join(workDir, "install-hook-home-is-a-file");
    writeFileSync(notADirectory, "not a directory\n");
    const { r, configPath } = initCli(
      ["--yes", "--sink", "markdown-file", "--install-stop-hook"],
      { claudeHome: notADirectory, createClaudeDir: false },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("EEXIST");
    expect(r.stderr).toContain(`${configPath} was already written`);
    expect(r.stderr).toContain(
      `${join(notADirectory, "settings.json")} was not written`,
    );
    expect(readFileSync(notADirectory, "utf8")).toBe("not a directory\n");
  }, 40_000);

  const refusedCases: Array<[string, string[]]> = [
    ["--sink", ["--sink", "markdown-file"]],
    ["--sync-export-peer", ["--sync-export-peer", "/s/peer.json"]],
    ["--sync-export-path with an empty value", ["--sync-export-path", ""]],
    ["--sync-export-origin with an empty value", ["--sync-export-origin", ""]],
  ];

  it.each(refusedCases)(
    "refuses --stop-hook-only together with %s on stderr with exit 1",
    (_name, extra) => {
      const { r, configPath, claudeHome } = initCli(
        ["--stop-hook-only", ...extra],
        { settings: SENTINEL_SETTINGS },
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--stop-hook-only cannot be combined with");
      expect(r.stderr).toContain("--stop-hook-only");
      expect(readFileSync(configPath, "utf8")).toBe(SENTINEL_CONFIG);
      expect(readFileSync(join(claudeHome, "settings.json"), "utf8")).toBe(
        SENTINEL_SETTINGS,
      );
    },
    40_000,
  );
});
