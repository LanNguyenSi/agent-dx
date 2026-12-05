import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runFile } from "../src/commands/file.js";
import { runLog } from "../src/commands/log.js";
import {
  InitRefusalError,
  mergeConfigYaml,
  mergeStopHook,
  runInit,
} from "../src/commands/init.js";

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
    expect(out.nextSteps.join("\n")).toContain("--sink linear");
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
