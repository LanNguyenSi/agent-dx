import { homedir } from "node:os";

import { describe, expect, it } from "vitest";

import {
  detectProvider,
  loadOpencodeCatalog,
  parseOpencodeCatalog,
  providerOf,
  resolveAlias,
  resolveClassWithFallback,
  resolveOpencodeModels,
} from "../src/opencode.js";
import { DEFAULT_MODELS } from "../src/models.js";

// ---------------------------------------------------------------------------
// parseOpencodeCatalog
// ---------------------------------------------------------------------------

describe("parseOpencodeCatalog", () => {
  it("splits stdout into trimmed non-empty lines", () => {
    const stdout =
      "github-copilot/claude-sonnet-4.6\ngithub-copilot/claude-opus-4.8\n\n  openrouter/anthropic/claude-sonnet-4.6  \n";
    expect(parseOpencodeCatalog(stdout)).toEqual([
      "github-copilot/claude-sonnet-4.6",
      "github-copilot/claude-opus-4.8",
      "openrouter/anthropic/claude-sonnet-4.6",
    ]);
  });

  it("returns an empty array for empty or whitespace-only input", () => {
    expect(parseOpencodeCatalog("")).toEqual([]);
    expect(parseOpencodeCatalog("   \n\n  ")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// providerOf
// ---------------------------------------------------------------------------

describe("providerOf", () => {
  it("returns substring before first /", () => {
    expect(providerOf("github-copilot/claude-sonnet-4.6")).toBe(
      "github-copilot",
    );
    expect(providerOf("openrouter/anthropic/claude-sonnet-4.6")).toBe(
      "openrouter",
    );
    expect(providerOf("anthropic/claude-opus-4-8")).toBe("anthropic");
  });
});

// ---------------------------------------------------------------------------
// detectProvider
// ---------------------------------------------------------------------------

const FAKE_CATALOG = [
  "github-copilot/claude-sonnet-4.6",
  "github-copilot/claude-opus-4.8",
  "github-copilot/claude-haiku-4.5",
  "github-copilot/gpt-4o",
  "openrouter/anthropic/claude-sonnet-4.6",
  "google/gemini-pro",
];

describe("detectProvider — explicit override", () => {
  it("returns the explicit provider without scanning the catalog", () => {
    expect(
      detectProvider({ catalog: FAKE_CATALOG, explicit: "my-provider" }),
    ).toEqual({ provider: "my-provider", ambiguous: false });
  });
});

describe("detectProvider — single provider", () => {
  it("returns the sole provider that has claude- models", () => {
    const catalog = [
      "github-copilot/claude-sonnet-4.6",
      "github-copilot/claude-opus-4.8",
      "github-copilot/gpt-4o",
      // openrouter model-id does NOT start with claude-
      "openrouter/anthropic/claude-sonnet-4.6",
      "google/gemini-pro",
    ];
    expect(detectProvider({ catalog })).toEqual({
      provider: "github-copilot",
      ambiguous: false,
    });
  });
});

describe("detectProvider — multiple providers", () => {
  it("returns ambiguous: true when two providers have claude- models", () => {
    const catalog = [
      "github-copilot/claude-sonnet-4.6",
      "anthropic/claude-opus-4-8",
    ];
    expect(detectProvider({ catalog })).toEqual({
      provider: undefined,
      ambiguous: true,
    });
  });
});

describe("detectProvider — no claude provider", () => {
  it("returns ambiguous: false when no provider has claude- models", () => {
    const catalog = [
      "openrouter/anthropic/claude-sonnet-4.6",
      "google/gemini-pro",
    ];
    expect(detectProvider({ catalog })).toEqual({
      provider: undefined,
      ambiguous: false,
    });
  });

  it("returns ambiguous: false for an empty catalog", () => {
    expect(detectProvider({ catalog: [] })).toEqual({
      provider: undefined,
      ambiguous: false,
    });
  });
});

// ---------------------------------------------------------------------------
// resolveAlias
// ---------------------------------------------------------------------------

const COPILOT_CATALOG = [
  "github-copilot/claude-haiku-4.5",
  "github-copilot/claude-haiku-4",
  "github-copilot/claude-sonnet-4.6",
  "github-copilot/claude-sonnet-4-5",
  "github-copilot/claude-opus-4.8",
  "github-copilot/claude-opus-4.8-thinking",
  "github-copilot/claude-sonnet-4.6-fast",
  "github-copilot/gpt-4o",
];

describe("resolveAlias — picks the highest version", () => {
  it("picks claude-sonnet-4.6 over 4-5 (dot vs dash formats)", () => {
    expect(resolveAlias("github-copilot", "sonnet", COPILOT_CATALOG)).toBe(
      "github-copilot/claude-sonnet-4.6",
    );
  });

  it("picks claude-haiku-4.5 over claude-haiku-4", () => {
    expect(resolveAlias("github-copilot", "haiku", COPILOT_CATALOG)).toBe(
      "github-copilot/claude-haiku-4.5",
    );
  });

  it("picks claude-opus-4.8 and skips -thinking variant", () => {
    expect(resolveAlias("github-copilot", "opus", COPILOT_CATALOG)).toBe(
      "github-copilot/claude-opus-4.8",
    );
  });
});

describe("resolveAlias — skips non-canonical variants", () => {
  it("skips -fast when canonical options exist", () => {
    // COPILOT_CATALOG has both 4.6 and 4.6-fast for sonnet.
    // Should pick 4.6 (canonical), not 4.6-fast.
    expect(resolveAlias("github-copilot", "sonnet", COPILOT_CATALOG)).toBe(
      "github-copilot/claude-sonnet-4.6",
    );
  });

  it("falls back to non-canonical when there are no canonical candidates", () => {
    const catalog = [
      "myprovider/claude-sonnet-4.6-fast",
      "myprovider/claude-sonnet-4.5-fast",
    ];
    expect(resolveAlias("myprovider", "sonnet", catalog)).toBe(
      "myprovider/claude-sonnet-4.6-fast",
    );
  });
});

describe("resolveAlias — returns undefined when absent", () => {
  it("returns undefined when provider has no matching family", () => {
    expect(
      resolveAlias("github-copilot", "haiku", ["github-copilot/gpt-4o"]),
    ).toBeUndefined();
  });

  it("returns undefined for an unknown provider", () => {
    expect(resolveAlias("unknown", "sonnet", COPILOT_CATALOG)).toBeUndefined();
  });
});

describe("resolveAlias — handles dot vs dash separators in version numbers", () => {
  it("treats 4.6 and 4-6 as the same numeric version", () => {
    const catalog = [
      "myprovider/claude-sonnet-4-6",
      "myprovider/claude-sonnet-4-5",
    ];
    expect(resolveAlias("myprovider", "sonnet", catalog)).toBe(
      "myprovider/claude-sonnet-4-6",
    );
  });
});

// ---------------------------------------------------------------------------
// resolveOpencodeModels
// ---------------------------------------------------------------------------

const GH_CATALOG = [
  "github-copilot/claude-sonnet-4.6",
  "github-copilot/claude-opus-4.8",
  "github-copilot/claude-haiku-4.5",
];

describe("resolveOpencodeModels — FQ ids pass through", () => {
  it("returns FQ ids unchanged without touching the catalog", () => {
    const models = {
      explorer: "github-copilot/claude-sonnet-4.6",
      "task-slicer": "github-copilot/claude-sonnet-4.6",
      implementer: "github-copilot/claude-sonnet-4.6",
      reviewer: "github-copilot/claude-opus-4.8",
      advisor: "github-copilot/claude-opus-4.8",
    };
    const { resolved, warnings } = resolveOpencodeModels(models, {
      catalog: [],
    });
    expect(resolved.explorer).toBe("github-copilot/claude-sonnet-4.6");
    expect(resolved.reviewer).toBe("github-copilot/claude-opus-4.8");
    expect(warnings).toHaveLength(0);
  });
});

// The default advisor alias is fable; these catalogs carry no fable model.
const MODELS_WITHOUT_FABLE = { ...DEFAULT_MODELS, advisor: "opus" };

describe("resolveOpencodeModels — alias resolution", () => {
  it("resolves known aliases via the catalog", () => {
    const { resolved, warnings } = resolveOpencodeModels(MODELS_WITHOUT_FABLE, {
      catalog: GH_CATALOG,
    });
    expect(resolved.explorer).toBe("github-copilot/claude-sonnet-4.6");
    expect(resolved.reviewer).toBe("github-copilot/claude-opus-4.8");
    expect(resolved.implementer).toBe("github-copilot/claude-sonnet-4.6");
    expect(warnings).toHaveLength(0);
  });

  it("uses explicitProvider instead of auto-detection", () => {
    const catalog = [
      "provider-a/claude-sonnet-4.6",
      "provider-a/claude-opus-4.8",
      "provider-b/claude-sonnet-4.6",
      "provider-b/claude-opus-4.8",
      "provider-b/claude-haiku-4.5",
    ];
    const { resolved, warnings } = resolveOpencodeModels(MODELS_WITHOUT_FABLE, {
      catalog,
      explicitProvider: "provider-b",
    });
    expect(resolved.explorer).toBe("provider-b/claude-sonnet-4.6");
    expect(resolved.reviewer).toBe("provider-b/claude-opus-4.8");
    expect(warnings).toHaveLength(0);
  });
});

describe("resolveOpencodeModels — ambiguous provider", () => {
  it("returns undefined + one combined warning for all alias roles", () => {
    const catalog = [
      "provider-a/claude-sonnet-4.6",
      "provider-b/claude-sonnet-4.6",
    ];
    const { resolved, warnings } = resolveOpencodeModels(DEFAULT_MODELS, {
      catalog,
    });
    expect(resolved.explorer).toBeUndefined();
    expect(resolved.reviewer).toBeUndefined();
    // One combined warning, not one per role
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("--opencode-provider");
  });
});

describe("resolveOpencodeModels — no claude provider in catalog", () => {
  it("returns undefined + one combined warning", () => {
    const { resolved, warnings } = resolveOpencodeModels(DEFAULT_MODELS, {
      catalog: ["google/gemini-pro"],
    });
    expect(resolved.explorer).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("--opencode-provider");
  });
});

describe("resolveOpencodeModels — unknown bare string", () => {
  it("returns undefined + per-role warning for non-alias bare values", () => {
    const models = {
      ...DEFAULT_MODELS,
      implementer: "my-unknown-model",
    };
    const { resolved, warnings } = resolveOpencodeModels(models, {
      catalog: GH_CATALOG,
    });
    expect(resolved.implementer).toBeUndefined();
    expect(warnings.some((w) => w.includes('"implementer"'))).toBe(true);
    // Other aliases should still resolve
    expect(resolved.explorer).toBe("github-copilot/claude-sonnet-4.6");
  });
});

describe("resolveOpencodeModels — empty catalog (opencode not available)", () => {
  it("returns all undefined for aliases + one combined warning", () => {
    const { resolved, warnings } = resolveOpencodeModels(DEFAULT_MODELS, {
      catalog: [],
    });
    for (const v of Object.values(resolved)) {
      expect(v).toBeUndefined();
    }
    expect(warnings).toHaveLength(1);
  });
});

describe("fable alias and class fallback", () => {
  const FABLE_CATALOG = [
    "github-copilot/claude-haiku-4.5",
    "github-copilot/claude-sonnet-4.6",
    "github-copilot/claude-opus-4.8",
    "github-copilot/claude-fable-5",
  ];

  it("resolveAlias matches the claude-fable family token", () => {
    expect(resolveAlias("github-copilot", "fable", FABLE_CATALOG)).toBe(
      "github-copilot/claude-fable-5",
    );
    expect(
      resolveAlias("github-copilot", "fable", [
        "github-copilot/claude-fable-4",
        "github-copilot/claude-fable-5",
        "github-copilot/claude-opus-4.8",
      ]),
    ).toBe("github-copilot/claude-fable-5");
    expect(resolveAlias("github-copilot", "fable", GH_CATALOG)).toBeUndefined();
  });

  it("detectProvider counts a fable-only provider as a Claude provider", () => {
    expect(
      detectProvider({ catalog: ["github-copilot/claude-fable-5"] }),
    ).toEqual({ provider: "github-copilot", ambiguous: false });
  });

  it("resolveClassWithFallback: class resolved uses its own model", () => {
    expect(
      resolveClassWithFallback("github-copilot", "xlarge", FABLE_CATALOG),
    ).toEqual({ model: "github-copilot/claude-fable-5", usedClass: "xlarge" });
  });

  it("resolveClassWithFallback: class missing uses the next lower class that resolved", () => {
    expect(
      resolveClassWithFallback("github-copilot", "xlarge", GH_CATALOG),
    ).toEqual({ model: "github-copilot/claude-opus-4.8", usedClass: "large" });
    expect(
      resolveClassWithFallback("github-copilot", "xlarge", [
        "github-copilot/claude-haiku-4.5",
      ]),
    ).toEqual({ model: "github-copilot/claude-haiku-4.5", usedClass: "small" });
  });

  it("resolveClassWithFallback: nothing at or below resolves", () => {
    expect(
      resolveClassWithFallback("github-copilot", "xlarge", ["other/model"]),
    ).toBeUndefined();
    expect(
      resolveClassWithFallback("github-copilot", "small", [
        "github-copilot/claude-sonnet-4.6",
      ]),
    ).toBeUndefined();
  });

  it("resolveOpencodeModels: the advisor default resolves to fable when the catalog has it, with no warning", () => {
    const { resolved, warnings } = resolveOpencodeModels(DEFAULT_MODELS, {
      catalog: FABLE_CATALOG,
    });
    expect(resolved.advisor).toBe("github-copilot/claude-fable-5");
    expect(resolved["task-slicer"]).toBe("github-copilot/claude-opus-4.8");
    expect(warnings).toEqual([]);
  });

  it.each(["advisor", "reviewer", "explorer"] as const)(
    "resolveOpencodeModels: a default-tier alias that does not resolve omits the model and warns, with no class fallback (%s)",
    (role) => {
      // Only a haiku model exists: a class fallback would pin every role to it.
      const { resolved, warnings } = resolveOpencodeModels(
        { ...DEFAULT_MODELS, [role]: "fable" },
        { catalog: ["github-copilot/claude-haiku-4.5"] },
      );
      expect(resolved[role]).toBeUndefined();
      expect(warnings).toContain(
        `Role "${role}": provider "github-copilot" has no "fable" model in the catalog; model: will be omitted.`,
      );
    },
  );

  it("resolveOpencodeModels: a default-tier alias given explicitly is never replaced by another model", () => {
    const { resolved } = resolveOpencodeModels(
      { ...DEFAULT_MODELS, reviewer: "opus" },
      {
        catalog: [
          "github-copilot/claude-haiku-4.5",
          "github-copilot/claude-sonnet-4.6",
        ],
      },
    );
    expect(resolved.reviewer).toBeUndefined();
    expect(resolved.explorer).toBe("github-copilot/claude-sonnet-4.6");
  });

  it("resolveOpencodeModels: nothing resolves for the class keeps the omitted-model warning", () => {
    const { resolved, warnings } = resolveOpencodeModels(
      { ...DEFAULT_MODELS, advisor: "fable" },
      {
        catalog: ["github-copilot/claude-opus-4.8"],
        explicitProvider: "other-provider",
      },
    );
    expect(resolved.advisor).toBeUndefined();
    expect(warnings.some((w) => w.includes('"fable"'))).toBe(true);
  });

  it("resolveOpencodeModels: reportRoles limits the warnings to the roles whose value is used", () => {
    // Neither opus (reviewer) nor fable (advisor) exists; only the explorer's
    // value is used by the caller.
    const catalog = [
      "github-copilot/claude-haiku-4.5",
      "github-copilot/claude-sonnet-4.6",
    ];
    const { resolved, warnings } = resolveOpencodeModels(DEFAULT_MODELS, {
      catalog,
      reportRoles: ["explorer"],
    });
    expect(resolved.explorer).toBe("github-copilot/claude-sonnet-4.6");
    expect(resolved.reviewer).toBeUndefined();
    expect(warnings).toEqual([]);
    const all = resolveOpencodeModels(DEFAULT_MODELS, { catalog });
    expect(all.warnings.some((w) => w.includes('Role "reviewer"'))).toBe(true);
    expect(all.warnings.some((w) => w.includes('Role "advisor"'))).toBe(true);
  });

  it("resolveOpencodeModels: the combined provider warning needs a reported role", () => {
    const catalog = ["a/claude-sonnet-4.6", "b/claude-sonnet-4.6"];
    expect(
      resolveOpencodeModels(DEFAULT_MODELS, {
        catalog,
        reportRoles: ["reviewer"],
      }).warnings,
    ).toHaveLength(1);
    expect(
      resolveOpencodeModels(DEFAULT_MODELS, { catalog, reportRoles: [] })
        .warnings,
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// loadOpencodeCatalog (spawn injected, no real binary)
// ---------------------------------------------------------------------------

type SpawnCall = { command: string; args: unknown; options: unknown };

function recordingSpawn(stdout: string | Error): {
  calls: SpawnCall[];
  execFile: NonNullable<Parameters<typeof loadOpencodeCatalog>[0]>["execFile"];
} {
  const calls: SpawnCall[] = [];
  const execFile = ((command: string, args: unknown, options: unknown) => {
    calls.push({ command, args, options });
    if (stdout instanceof Error) throw stdout;
    return stdout;
  }) as unknown as NonNullable<
    Parameters<typeof loadOpencodeCatalog>[0]
  >["execFile"];
  return { calls, execFile };
}

describe("loadOpencodeCatalog", () => {
  const NEUTRAL = "/neutral/home";
  const CATALOG = "github-copilot/claude-sonnet-4.6\n";

  it("spawns the bare name on POSIX, from the neutral directory, with the same timeout and stdio", () => {
    for (const platform of ["linux", "darwin"]) {
      const { calls, execFile } = recordingSpawn(CATALOG);
      const out = loadOpencodeCatalog({
        platform,
        pathEnv: ".:/usr/bin",
        isFile: () => {
          throw new Error("POSIX must not probe the file system");
        },
        env: {},
        cwd: () => NEUTRAL,
        execFile,
      });
      expect(out).toEqual({ models: ["github-copilot/claude-sonnet-4.6"] });
      expect(calls).toEqual([
        {
          command: "opencode",
          args: ["models"],
          options: {
            encoding: "utf8",
            timeout: 10_000,
            maxBuffer: 8 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
            cwd: NEUTRAL,
          },
        },
      ]);
    }
  });

  it("spawns the resolved absolute path on win32, from the neutral directory", () => {
    const hit = "C:\\tools\\opencode.exe";
    const { calls, execFile } = recordingSpawn(CATALOG);
    const out = loadOpencodeCatalog({
      platform: "win32",
      pathEnv: ".;C:\\tools",
      isFile: (p) => p === hit || p === "opencode.exe",
      env: {},
      cwd: () => NEUTRAL,
      execFile,
    });
    expect(out).toEqual({ models: ["github-copilot/claude-sonnet-4.6"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe(hit);
    expect(calls[0]?.options).toMatchObject({
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      cwd: NEUTRAL,
    });
  });

  const NOT_FOUND_WIN32 =
    "program not found: no opencode.exe or opencode.com on PATH";

  it("reports the program as not found, without spawning, when the win32 name does not resolve", () => {
    for (const pathEnv of [".", "", undefined, "C:\\npm"]) {
      const { calls, execFile } = recordingSpawn(CATALOG);
      const out = loadOpencodeCatalog({
        platform: "win32",
        pathEnv,
        isFile: (p) => p === "opencode.exe" || p === "C:\\npm\\opencode.cmd",
        env: {},
        cwd: () => NEUTRAL,
        execFile,
      });
      expect(out).toEqual({ models: [], failure: NOT_FOUND_WIN32 });
      expect(calls).toEqual([]);
    }
  });

  it("defaults the working directory to the home directory", () => {
    for (const platform of ["linux", "darwin"]) {
      const { calls, execFile } = recordingSpawn(CATALOG);
      loadOpencodeCatalog({ platform, execFile });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.options).toMatchObject({ cwd: homedir() });
    }
  });

  it("checks the real file system by default on win32: a path that is not a file does not spawn", () => {
    const { calls, execFile } = recordingSpawn(CATALOG);
    const out = loadOpencodeCatalog({
      platform: "win32",
      pathEnv: "C:\\opencode-test-no-such-directory",
      env: {},
      execFile,
    });
    expect(out).toEqual({ models: [], failure: NOT_FOUND_WIN32 });
    expect(calls).toEqual([]);
  });

  it("reports a failure when the spawn fails or the neutral directory cannot be determined", () => {
    const failing = recordingSpawn(new Error("ENOENT"));
    expect(
      loadOpencodeCatalog({
        platform: "linux",
        env: {},
        cwd: () => NEUTRAL,
        execFile: failing.execFile,
      }),
    ).toEqual({ models: [], failure: "it could not be started: ENOENT" });
    expect(failing.calls).toHaveLength(1);

    const never = recordingSpawn(CATALOG);
    expect(
      loadOpencodeCatalog({
        platform: "linux",
        env: {},
        cwd: () => {
          throw new Error("no home");
        },
        execFile: never.execFile,
      }),
    ).toEqual({ models: [], failure: "it could not be started: no home" });
    expect(never.calls).toEqual([]);
  });

  it("takes the time limit from OW_OPENCODE_TIMEOUT_MS only when it is a positive whole number", () => {
    const rows: [string | undefined, number, boolean][] = [
      [undefined, 10_000, false],
      ["250", 250, false],
      ["60000", 60_000, false],
      ["", 10_000, true],
      ["0", 10_000, true],
      ["-5", 10_000, true],
      ["1.5", 10_000, true],
      ["1e3", 10_000, true],
      [" 250", 10_000, true],
      ["250ms", 10_000, true],
      ["9007199254740993", 10_000, true],
    ];
    for (const [value, limit, warns] of rows) {
      const { calls, execFile } = recordingSpawn(CATALOG);
      const out = loadOpencodeCatalog({
        platform: "linux",
        env: { OW_OPENCODE_TIMEOUT_MS: value },
        cwd: () => NEUTRAL,
        execFile,
      });
      expect(calls[0]?.options, String(value)).toMatchObject({
        timeout: limit,
      });
      expect(out.warning, String(value)).toBe(
        warns
          ? "OW_OPENCODE_TIMEOUT_MS is not a positive whole number of milliseconds; ignored, the default limit of 10000 ms applies"
          : undefined,
      );
      expect(out.failure, String(value)).toBeUndefined();
    }
  });
});
