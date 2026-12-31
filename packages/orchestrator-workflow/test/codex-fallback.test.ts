import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  closeSync,
  constants,
  openSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "@iarna/toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  formatCodexFallbackRow,
  parseCodexFallbackMode,
  parseRoutingResolution,
  planCodexFallback,
} from "../src/codex-fallback.js";
import { runDoctor } from "../src/doctor.js";
import { MANIFEST_PATH, readInstalledManifest, runInit } from "../src/init.js";
import type { InitOptions } from "../src/init.js";
import { DEFAULT_MODELS, ROLES, ROLE_TIERS } from "../src/models.js";
import type { Role, Tier } from "../src/models.js";
import { OPERATOR_HOME_ENV } from "../src/operator-manifest.js";
import {
  codexModelCandidates,
  codexModelsRoutingPatch,
  defaultCodexRouting,
  mergeRouting,
  parseCodexModelCandidates,
  parseCodexModels,
} from "../src/routing.js";
import type { HarnessRouting, ModelSelection } from "../src/routing.js";
import { runUninstall } from "../src/uninstall.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

// The bundled intended model of each alias class.
const SMALL = "gpt-6-luna";
const BALANCED = "gpt-6.1-sol";
const STRONG = "gpt-6-astra";

const ALL_EFFORTS = ["low", "medium", "high", "xhigh"];

/** A catalog model; `efforts: null` leaves `supported_reasoning_levels` out. */
function model(slug: string, efforts: string[] | null = ALL_EFFORTS) {
  return efforts === null
    ? { slug }
    : {
        slug,
        supported_reasoning_levels: efforts.map((effort) => ({ effort })),
      };
}

function catalog(...models: ReturnType<typeof model>[]) {
  return { models };
}

let directory: string;
let target: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ow-codex-fallback-"));
  target = join(directory, "target");
  mkdirSync(target);
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** Every Codex leaf installed: all roles, default tiers and variants. */
function options(extra: Partial<InitOptions> = {}): InitOptions {
  return {
    targetDir: target,
    harnesses: ["codex"],
    models: { ...DEFAULT_MODELS },
    profile: "full",
    tiers: true,
    ...extra,
  };
}

function agent(name: string, dir = target) {
  const parsed = parse(
    readFileSync(join(dir, ".codex", "agents", `${name}.toml`), "utf8"),
  );
  return { model: parsed.model, effort: parsed.model_reasoning_effort };
}

function rawManifest(dir = target): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, MANIFEST_PATH), "utf8"));
}

/** Every file below `dir` with its content, to prove nothing changed. */
function snapshot(dir = target): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(dir, path)] = readFileSync(path, "utf8");
    }
  };
  walk(dir);
  return files;
}

function thrown(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the call to throw");
}

const fallbackNotes = (notes: string[]) =>
  notes.filter((note) => note.startsWith("Codex fallback:"));

describe("Codex alias candidates", () => {
  it("reads a string value as a list of one", () => {
    expect(parseCodexModelCandidates({ balanced: "gpt-a" })).toEqual({
      balanced: ["gpt-a"],
    });
    expect(parseCodexModels({ balanced: "gpt-a" })).toEqual({
      balanced: "gpt-a",
    });
  });

  it("reads an array value in order and takes its first entry as the intended model", () => {
    const value = { balanced: ["gpt-a", "gpt-b"], strong: ["gpt-c"] };
    expect(parseCodexModelCandidates(value)).toEqual(value);
    expect(parseCodexModels(value)).toEqual({
      balanced: "gpt-a",
      strong: "gpt-c",
    });
  });

  it("builds the same routing patch from an array as from its first entry", () => {
    expect(codexModelsRoutingPatch({ balanced: ["gpt-a", "gpt-b"] })).toEqual(
      codexModelsRoutingPatch({ balanced: "gpt-a" }),
    );
  });

  it.each([
    [{ balanced: [] }, /at least one model id/],
    [{ balanced: ["gpt-a", "gpt-a"] }, /more than once/],
    [{ balanced: ["gpt-a", 7] }, /non-empty trimmed string/],
    [{ balanced: ["gpt-a", "strong"] }, /internal Codex alias/],
    [{ balanced: ["gpt-a", "opus"] }, /not Claude alias/],
    [{ medium: ["gpt-a"] }, /Unknown Codex model alias/],
  ])("rejects the candidate map %j", (value, message) => {
    expect(() => parseCodexModelCandidates(value)).toThrow(message);
  });

  it("rejects one list that names a model twice, in every reader", () => {
    const value = { balanced: ["gpt-x", "gpt-y", "gpt-x"] };
    const message = /lists "gpt-x" more than once/;
    expect(() => parseCodexModelCandidates(value)).toThrow(message);
    expect(() => parseCodexModels(value)).toThrow(message);
    expect(() => codexModelsRoutingPatch(value)).toThrow(message);
    expect(() => codexModelCandidates(value)).toThrow(message);
  });

  describe("several lists may name the same model", () => {
    it.each([
      ["strong and small", { strong: ["gpt-a", "gpt-x"], small: ["gpt-x"] }],
      [
        "balanced and small",
        { balanced: ["gpt-a", "gpt-x"], small: ["gpt-x", "gpt-b"] },
      ],
      [
        "strong and balanced, as plain model ids",
        { strong: "gpt-x", balanced: "gpt-x" },
      ],
      [
        "all three lists, first entries coinciding",
        { small: "gpt-x", balanced: ["gpt-x", "gpt-a"], strong: ["gpt-x"] },
      ],
    ])("accepts %s in every reader", (_name, value) => {
      const lists = Object.fromEntries(
        Object.entries(value).map(([alias, models]) => [
          alias,
          Array.isArray(models) ? models : [models],
        ]),
      );
      expect(parseCodexModelCandidates(value)).toEqual(lists);
      expect(parseCodexModels(value)).toEqual(
        Object.fromEntries(
          Object.entries(lists).map(([alias, models]) => [alias, models[0]]),
        ),
      );
      expect(() => codexModelsRoutingPatch(value)).not.toThrow();
      expect(codexModelCandidates(value)).toEqual({
        ...codexModelCandidates(),
        ...lists,
      });
    });

    it("accepts a supplied list that names a model the bundled list of another alias keeps", () => {
      expect(codexModelCandidates({ small: [SMALL, BALANCED] })).toEqual({
        small: [SMALL, BALANCED],
        balanced: [BALANCED],
        strong: [STRONG],
      });
      expect(codexModelCandidates({ strong: [SMALL] })).toEqual({
        small: [SMALL],
        balanced: [BALANCED],
        strong: [SMALL],
      });
    });
  });

  it("keeps the bundled lists and replaces only a supplied alias, whole", () => {
    expect(codexModelCandidates()).toEqual({
      small: [SMALL],
      balanced: [BALANCED],
      strong: [STRONG],
    });
    expect(codexModelCandidates({ strong: ["gpt-x", "gpt-y"] })).toEqual({
      small: [SMALL],
      balanced: [BALANCED],
      strong: ["gpt-x", "gpt-y"],
    });
  });
});

describe("--codex-fallback values", () => {
  it.each(["stop", "degrade"])("accepts %s", (mode) => {
    expect(parseCodexFallbackMode(mode)).toBe(mode);
  });

  it.each(["", "omit", "Degrade", undefined])("rejects %j", (mode) => {
    expect(() => parseCodexFallbackMode(mode)).toThrow(/valid values/);
  });

  it("rejects an unknown mode passed to runInit before writing", () => {
    expect(() => runInit(options({ codexFallback: "omit" as never }))).toThrow(
      /valid values: stop, degrade/,
    );
    expect(readdirSync(target)).toEqual([]);
  });
});

describe("stop: the default with a catalog that lacks a selected model", () => {
  const lacksStrong = catalog(model(SMALL), model(BALANCED));

  it("stops before writing and prints the substitution table, one line per affected leaf", () => {
    const message = thrown(() =>
      runInit(options({ codexCatalog: lacksStrong })),
    );
    expect(message).toContain("unavailable in the supplied catalog");
    expect(message.split("\n").slice(2)).toEqual([
      `  implementer/xhigh: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
      `  reviewer/high: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
      `  reviewer/xhigh: ${STRONG} (xhigh) -> ${BALANCED} (xhigh) [lower-class]`,
      `  advisor/high: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
      `  advisor/xhigh: ${STRONG} (xhigh) -> ${BALANCED} (xhigh) [lower-class]`,
    ]);
    expect(readdirSync(target)).toEqual([]);
  });

  it("behaves the same when stop is passed explicitly", () => {
    const implicit = thrown(() =>
      runInit(options({ codexCatalog: lacksStrong })),
    );
    const explicit = thrown(() =>
      runInit(options({ codexCatalog: lacksStrong, codexFallback: "stop" })),
    );
    expect(explicit).toBe(implicit);
    expect(readdirSync(target)).toEqual([]);
  });

  it("names a leaf without a substitute and the reason in the table", () => {
    const message = thrown(() =>
      runInit(options({ codexCatalog: catalog(model(SMALL)), tiers: false })),
    );
    expect(message).toContain(
      `reviewer/high: ${STRONG} (high) -> no substitute: the catalog offers no usable candidate of the strong or balanced class (the reviewer is never substituted below the balanced class)`,
    );
    expect(message).toContain(
      `explorer/medium: ${BALANCED} (medium) -> ${SMALL} (high) [lower-class]`,
    );
    expect(readdirSync(target)).toEqual([]);
  });
});

describe("degrade: substitution by the fixed rule", () => {
  it("takes the first later candidate of the same class that the catalog offers", () => {
    const report = runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: {
          strong: [STRONG, "gpt-strong-b", "gpt-strong-c"],
        },
        codexCatalog: catalog(
          model(SMALL),
          model(BALANCED),
          model("gpt-strong-c"),
          model("gpt-strong-b"),
        ),
      }),
    );
    expect(agent("implementer-xhigh")).toEqual({
      model: "gpt-strong-b",
      effort: "high",
    });
    expect(agent("reviewer-xhigh")).toEqual({
      model: "gpt-strong-b",
      effort: "xhigh",
    });
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.reviewer?.high,
    ).toEqual({
      intended: { model: STRONG, effort: "high" },
      used: { model: "gpt-strong-b", effort: "high" },
      reason: "class-candidate",
    });
    expect(fallbackNotes(report.notes)).toContain(
      `Codex fallback: reviewer/high uses gpt-strong-b (high) instead of intended ${STRONG} (high) [class-candidate].`,
    );
  });

  it("skips a same-class candidate the catalog lacks and takes the next one", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: {
          strong: [STRONG, "gpt-strong-b", "gpt-strong-c"],
        },
        codexCatalog: catalog(
          model(SMALL),
          model(BALANCED),
          model("gpt-strong-c"),
        ),
      }),
    );
    expect(agent("advisor").model).toBe("gpt-strong-c");
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.advisor?.high
        ?.reason,
    ).toBe("class-candidate");
  });

  it("never substitutes a candidate listed before the intended model", () => {
    // The leaf is pinned to the second candidate; the first is offered, but
    // only later candidates and lower classes are substitutes.
    const message = thrown(() =>
      runInit(
        options({
          tiers: false,
          codexFallback: "degrade",
          codexModelCandidates: { balanced: ["gpt-first", "gpt-second"] },
          routing: {
            codex: {
              reviewer: { high: { model: "gpt-second", effort: "high" } },
            },
          },
          codexCatalog: catalog(
            model(SMALL),
            model(BALANCED),
            model("gpt-first"),
          ),
        }),
      ),
    );
    expect(message).toContain(
      "reviewer/high: gpt-second (high) -> no substitute",
    );
    expect(readdirSync(target)).toEqual([]);
  });

  it("steps to the next lower class when the own class has no offered candidate, and raises the effort to high", () => {
    const report = runInit(
      options({
        tiers: false,
        codexFallback: "degrade",
        codexCatalog: catalog(model(SMALL), model(STRONG)),
      }),
    );
    // The balanced default leaves run at medium; on the small class they run
    // at high.
    for (const role of ["explorer", "task-slicer", "implementer"]) {
      expect(agent(role)).toEqual({ model: SMALL, effort: "high" });
    }
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.explorer?.medium,
    ).toEqual({
      intended: { model: BALANCED, effort: "medium" },
      used: { model: SMALL, effort: "high" },
      reason: "lower-class",
    });
    expect(fallbackNotes(report.notes)).toHaveLength(3);
  });

  it("keeps an effort above high when a leaf drops a class", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexCatalog: catalog(model(SMALL), model(BALANCED)),
      }),
    );
    expect(agent("reviewer-xhigh")).toEqual({
      model: BALANCED,
      effort: "xhigh",
    });
    expect(agent("implementer-xhigh")).toEqual({
      model: BALANCED,
      effort: "high",
    });
  });

  it("keeps stepping down past a class without an offered candidate", () => {
    runInit(
      options({
        profile: "minimal",
        codexFallback: "degrade",
        routing: {
          // No floor applies to the implementer; the reviewer leaves stay
          // on an offered model so they do not block this install.
          codex: {
            reviewer: {
              medium: { model: "gpt-review", effort: "medium" },
              high: { model: "gpt-review", effort: "high" },
              xhigh: { model: "gpt-review", effort: "xhigh" },
            },
            implementer: {
              medium: { model: SMALL, effort: "medium" },
              high: { model: SMALL, effort: "high" },
            },
          },
        },
        codexCatalog: catalog(model(SMALL), model("gpt-review")),
      }),
    );
    expect(agent("implementer-xhigh")).toEqual({
      model: SMALL,
      effort: "high",
    });
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.implementer,
    ).toEqual({
      xhigh: {
        intended: { model: STRONG, effort: "high" },
        used: { model: SMALL, effort: "high" },
        reason: "lower-class",
      },
    });
  });

  it("prefers a same-class candidate over a lower class", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: { strong: [STRONG, "gpt-strong-b"] },
        codexCatalog: catalog(
          model(SMALL),
          model(BALANCED),
          model("gpt-strong-b"),
        ),
      }),
    );
    expect(agent("reviewer").model).toBe("gpt-strong-b");
  });

  it("takes the first offered candidate of the lower class, in list order", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: {
          balanced: [BALANCED, "gpt-bal-b", "gpt-bal-c"],
        },
        codexCatalog: catalog(
          model(SMALL),
          model("gpt-bal-c"),
          model("gpt-bal-b"),
        ),
      }),
    );
    // The catalog lists gpt-bal-c first; the candidate list decides.
    expect(agent("advisor")).toEqual({ model: "gpt-bal-b", effort: "high" });
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.advisor?.high
        ?.reason,
    ).toBe("lower-class");
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.implementer
        ?.medium,
    ).toEqual({
      intended: { model: BALANCED, effort: "medium" },
      used: { model: "gpt-bal-b", effort: "medium" },
      reason: "class-candidate",
    });
  });
});

describe("degrade: effort of a substituted leaf", () => {
  const candidates = { strong: [STRONG, "gpt-strong-b"] };

  it("clamps to the next lower level the catalog lists for the chosen model", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: candidates,
        codexCatalog: catalog(
          model(SMALL),
          model(BALANCED),
          model("gpt-strong-b", ["low", "medium", "high"]),
        ),
      }),
    );
    expect(agent("reviewer-xhigh")).toEqual({
      model: "gpt-strong-b",
      effort: "high",
    });
    expect(agent("reviewer")).toEqual({
      model: "gpt-strong-b",
      effort: "high",
    });
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.reviewer?.xhigh,
    ).toEqual({
      intended: { model: STRONG, effort: "xhigh" },
      used: { model: "gpt-strong-b", effort: "high" },
      reason: "class-candidate",
    });
  });

  it("skips a level the catalog does not list when clamping down", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: candidates,
        codexCatalog: catalog(
          model(SMALL),
          model(BALANCED),
          model("gpt-strong-b", ["low", "medium", "xhigh"]),
        ),
      }),
    );
    // Intended high is not listed: the next lower listed level is medium.
    expect(agent("reviewer")).toEqual({
      model: "gpt-strong-b",
      effort: "medium",
    });
    expect(agent("reviewer-xhigh").effort).toBe("xhigh");
  });

  it("takes the lowest listed level when the intended effort is below all of them", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: { balanced: [BALANCED, "gpt-bal-b"] },
        codexCatalog: catalog(
          model(SMALL),
          model(STRONG),
          model("gpt-bal-b", ["medium", "high"]),
        ),
      }),
    );
    // task-slicer/low intends the balanced model at low.
    expect(agent("task-slicer-low")).toEqual({
      model: "gpt-bal-b",
      effort: "medium",
    });
  });

  it("keeps the effort and warns when the catalog lists no levels for the chosen model", () => {
    const report = runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: candidates,
        codexCatalog: catalog(
          model(SMALL),
          model(BALANCED),
          model("gpt-strong-b", null),
        ),
      }),
    );
    expect(agent("reviewer-xhigh")).toEqual({
      model: "gpt-strong-b",
      effort: "xhigh",
    });
    expect(
      report.notes.filter((note) => note.includes("could not be validated")),
    ).toEqual([
      'Codex catalog: Codex catalog does not provide reasoning-effort support for "gpt-strong-b"; its selected effort could not be validated.',
    ]);
  });

  it("does not use a lower-class model that lists no effort of high or above", () => {
    const message = thrown(() =>
      runInit(
        options({
          tiers: false,
          codexFallback: "degrade",
          codexCatalog: catalog(
            model(SMALL),
            model(BALANCED, ["low", "medium"]),
          ),
        }),
      ),
    );
    expect(message).toContain(
      `advisor/high: ${STRONG} (high) -> no substitute: the catalog offers no usable candidate of the strong or balanced class (the advisor is never substituted below the balanced class); ${BALANCED} lists no effort of high or above, which a lower-class substitute needs`,
    );
    expect(readdirSync(target)).toEqual([]);
  });

  it("still rejects an unsupported effort on a model the catalog offers", () => {
    expect(() =>
      runInit(
        options({
          codexFallback: "degrade",
          codexCatalog: catalog(
            model(SMALL),
            model(BALANCED),
            model(STRONG, ["high"]),
          ),
        }),
      ),
    ).toThrow(/does not support reasoning effort "xhigh"/);
    expect(readdirSync(target)).toEqual([]);
  });
});

describe("degrade: leaves that are never substituted", () => {
  it("stops and names a leaf whose model is in no candidate list", () => {
    const message = thrown(() =>
      runInit(
        options({
          codexFallback: "degrade",
          routing: {
            codex: {
              implementer: {
                medium: { model: "gpt-custom", effort: "medium" },
              },
            },
          },
          codexCatalog: catalog(model(SMALL), model(BALANCED), model(STRONG)),
        }),
      ),
    );
    expect(message).toContain(
      "--codex-fallback degrade cannot proceed: 1 of 1 affected leaves have no substitute.",
    );
    expect(message).toContain(
      'implementer/medium: gpt-custom (medium) -> no substitute: "gpt-custom" is in no candidate list, and an explicitly selected model is never replaced',
    );
    expect(readdirSync(target)).toEqual([]);
  });

  it("substitutes a leaf set through --routing when its model is in a candidate list", () => {
    runInit(
      options({
        tiers: false,
        codexFallback: "degrade",
        routing: {
          codex: { implementer: { medium: { model: STRONG, effort: "high" } } },
        },
        codexCatalog: catalog(model(SMALL), model(BALANCED)),
      }),
    );
    expect(agent("implementer")).toEqual({ model: BALANCED, effort: "high" });
    expect(
      readInstalledManifest(target)?.routing?.codex?.implementer?.medium,
    ).toEqual({ model: STRONG, effort: "high" });
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.implementer
        ?.medium,
    ).toEqual({
      intended: { model: STRONG, effort: "high" },
      used: { model: BALANCED, effort: "high" },
      reason: "lower-class",
    });
  });

  it("writes no file and leaves the manifest alone when a leaf of an existing install has no substitute", () => {
    runInit(options());
    const before = snapshot();
    expect(() =>
      runInit(
        options({
          codexFallback: "degrade",
          codexCatalog: catalog(model(SMALL)),
        }),
      ),
    ).toThrow(/have no substitute/);
    expect(snapshot()).toEqual(before);
  });

  it.each(["reviewer", "advisor"] as const)(
    "never moves a %s leaf below the balanced class",
    (role) => {
      const message = thrown(() =>
        runInit(
          options({
            tiers: false,
            codexFallback: "degrade",
            // Only this role's leaf is on the missing strong model.
            routing: {
              codex: {
                [role === "reviewer" ? "advisor" : "reviewer"]: {
                  high: { model: SMALL, effort: "high" },
                },
                explorer: { medium: { model: SMALL, effort: "high" } },
                "task-slicer": { medium: { model: SMALL, effort: "high" } },
                implementer: { medium: { model: SMALL, effort: "high" } },
              },
            },
            codexCatalog: catalog(model(SMALL)),
          }),
        ),
      );
      expect(message).toContain(
        `--codex-fallback degrade cannot proceed: 1 of 1 affected leaves have no substitute.`,
      );
      expect(message).toContain(
        `${role}/high: ${STRONG} (high) -> no substitute:`,
      );
      expect(readdirSync(target)).toEqual([]);
    },
  );

  it("lets a role without a floor drop to the small class in the same catalog", () => {
    const plan = planCodexFallback(
      {
        codex: {
          implementer: { xhigh: { model: STRONG, effort: "high" } },
          reviewer: { high: { model: STRONG, effort: "high" } },
        },
      },
      catalog(model(SMALL)),
      codexModelCandidates(),
    );
    expect(plan.rows.map((row) => [row.role, row.used?.model])).toEqual([
      ["implementer", SMALL],
      ["reviewer", undefined],
    ]);
  });

  it("does not substitute a reviewer leaf that is itself on a class below the floor", () => {
    const plan = planCodexFallback(
      { codex: { reviewer: { medium: { model: SMALL, effort: "medium" } } } },
      catalog(model("gpt-small-b"), model(BALANCED)),
      codexModelCandidates({ small: [SMALL, "gpt-small-b"] }),
    );
    expect(plan.rows).toEqual([
      {
        role: "reviewer",
        tier: "medium",
        intended: { model: SMALL, effort: "medium" },
        problem:
          "the small class is below the balanced class, and the reviewer is never substituted below it",
      },
    ]);
  });

  describe("a substitute found in a lower list is of that list's class", () => {
    const leaf = (effort: "low" | "medium" | "high" | "xhigh") => ({
      model: STRONG,
      effort,
    });

    it.each([
      ["low", "high"],
      ["medium", "high"],
      ["high", "high"],
      ["xhigh", "xhigh"],
    ] as const)(
      "gives a strong leaf at %s the small model at effort %s, marked lower-class",
      (effort, expected) => {
        const plan = planCodexFallback(
          { codex: { implementer: { high: leaf(effort) } } },
          catalog(model(SMALL)),
          codexModelCandidates(),
        );
        expect(plan.rows[0].used).toEqual({ model: SMALL, effort: expected });
        expect(plan.rows[0].reason).toBe("lower-class");
      },
    );

    it.each(["reviewer", "advisor"] as const)(
      "gives a %s leaf the balanced model at least at high, marked lower-class",
      (role) => {
        const plan = planCodexFallback(
          { codex: { [role]: { high: leaf("low") } } },
          catalog(model(SMALL), model(BALANCED)),
          codexModelCandidates(),
        );
        expect(plan.rows[0].used).toEqual({ model: BALANCED, effort: "high" });
        expect(plan.rows[0].reason).toBe("lower-class");
      },
    );

    it.each(["reviewer", "advisor"] as const)(
      "stops the walk at the floor: a %s leaf gets no substitute from the small list",
      (role) => {
        const plan = planCodexFallback(
          { codex: { [role]: { high: leaf("high") } } },
          catalog(model(SMALL)),
          codexModelCandidates({ small: [SMALL, "gpt-small-b"] }),
        );
        expect(plan.rows).toEqual([
          {
            role,
            tier: "high",
            intended: leaf("high"),
            problem: `the catalog offers no usable candidate of the strong or balanced class (the ${role} is never substituted below the balanced class)`,
          },
        ]);
      },
    );

    it("stops an install whose reviewer and advisor leaves have only the small model, and writes nothing", () => {
      const message = thrown(() =>
        runInit(
          options({
            tiers: false,
            codexFallback: "degrade",
            codexCatalog: catalog(model(SMALL)),
          }),
        ),
      );
      expect(message).toContain(
        `reviewer/high: ${STRONG} (high) -> no substitute:`,
      );
      expect(message).toContain(
        `advisor/high: ${STRONG} (high) -> no substitute:`,
      );
      expect(readdirSync(target)).toEqual([]);
    });
  });

  it("lets a reviewer leaf drop from strong to balanced", () => {
    runInit(
      options({
        tiers: false,
        codexFallback: "degrade",
        codexCatalog: catalog(model(SMALL), model(BALANCED)),
      }),
    );
    expect(agent("reviewer")).toEqual({ model: BALANCED, effort: "high" });
  });
});

describe("the class of a model is the lowest list that names it", () => {
  const onlySmall = catalog(model(SMALL));
  const counts = `${SMALL} counts as small, the lowest class that lists it`;
  const outcome = (lists: Record<string, string[]>, offered = onlySmall) =>
    Object.fromEntries(
      planCodexFallback(
        defaultCodexRouting(),
        offered,
        codexModelCandidates(lists),
      ).rows.map((row) => [`${row.role}/${row.tier}`, row]),
    );

  it("a small model repeated in the balanced list never reaches a reviewer or advisor, and drops other leaves as lower-class at high", () => {
    const rows = outcome({ small: [SMALL], balanced: [BALANCED, SMALL] });
    expect(rows["reviewer/medium"]).toEqual({
      role: "reviewer",
      tier: "medium",
      intended: { model: BALANCED, effort: "medium" },
      problem: `the catalog offers no usable candidate of the balanced class (the reviewer is never substituted below the balanced class); ${counts}`,
    });
    for (const leaf of [
      "reviewer/high",
      "reviewer/xhigh",
      "advisor/high",
      "advisor/xhigh",
    ]) {
      expect(rows[leaf].used, leaf).toBeUndefined();
      expect(rows[leaf].reason, leaf).toBeUndefined();
      expect(rows[leaf].problem, leaf).toBe(
        `the catalog offers no usable candidate of the strong or balanced class (the ${leaf.split("/")[0]} is never substituted below the balanced class); ${counts}`,
      );
    }
    // The balanced list offered it, but it counts as small: the leaf dropped
    // a class, so it runs at high and is marked lower-class.
    expect(rows["task-slicer/low"]).toEqual({
      role: "task-slicer",
      tier: "low",
      intended: { model: BALANCED, effort: "low" },
      used: { model: SMALL, effort: "high" },
      reason: "lower-class",
    });
    expect(rows["implementer/medium"].used).toEqual({
      model: SMALL,
      effort: "high",
    });
    expect(rows["implementer/medium"].reason).toBe("lower-class");
  });

  it("a small model repeated in the strong list is a lower-class substitute for a strong leaf", () => {
    const rows = outcome({
      balanced: [BALANCED],
      strong: [STRONG, SMALL],
      small: [SMALL],
    });
    expect(rows["implementer/xhigh"]).toEqual({
      role: "implementer",
      tier: "xhigh",
      intended: { model: STRONG, effort: "high" },
      used: { model: SMALL, effort: "high" },
      reason: "lower-class",
    });
    expect(rows["reviewer/xhigh"].used).toBeUndefined();
    expect(rows["reviewer/xhigh"].problem).toContain(counts);
  });

  it("goes on to the next entry of a list after one that counts as a lower class", () => {
    const rows = outcome(
      { small: [SMALL], balanced: [BALANCED, SMALL, "gpt-bal-b"] },
      catalog(model(SMALL), model("gpt-bal-b")),
    );
    expect(rows["reviewer/medium"].used).toEqual({
      model: "gpt-bal-b",
      effort: "medium",
    });
    expect(rows["reviewer/medium"].reason).toBe("class-candidate");
    expect(rows["advisor/high"].used).toEqual({
      model: "gpt-bal-b",
      effort: "high",
    });
    expect(rows["advisor/high"].reason).toBe("lower-class");
  });

  it("a leaf whose model a lower list names too does not reach the later entries of the higher list", () => {
    const lists = { small: ["gpt-shared"], balanced: ["gpt-shared", "gpt-b"] };
    const plan = planCodexFallback(
      codexModelsRoutingPatch(lists),
      catalog(model("gpt-b"), model(STRONG)),
      codexModelCandidates(lists),
    );
    // Every leaf on the shared model counts as small, where nothing follows it.
    expect(plan.rows.map((row) => row.used)).toEqual(
      plan.rows.map(() => undefined),
    );
    expect(plan.rows.map((row) => `${row.role}/${row.tier}`)).toContain(
      "explorer/medium",
    );
    expect(
      plan.rows.find((row) => row.role === "explorer" && row.tier === "medium")
        ?.problem,
    ).toBe("the catalog offers no usable candidate of the small class");
    expect(
      plan.rows.find((row) => row.role === "reviewer" && row.tier === "medium")
        ?.problem,
    ).toBe(
      "the small class is below the balanced class, and the reviewer is never substituted below it",
    );
  });

  it("stops an install whose reviewer has only a model that counts as small, names it, and writes nothing", () => {
    const message = thrown(() =>
      runInit(
        options({
          codexFallback: "degrade",
          codexModelCandidates: { balanced: [BALANCED, SMALL] },
          codexCatalog: onlySmall,
        }),
      ),
    );
    expect(message).toContain(
      `  reviewer/medium: ${BALANCED} (medium) -> no substitute: the catalog offers no usable candidate of the balanced class (the reviewer is never substituted below the balanced class); ${counts}`,
    );
    expect(message).toContain(
      `  task-slicer/low: ${BALANCED} (low) -> ${SMALL} (high) [lower-class]`,
    );
    expect(readdirSync(target)).toEqual([]);
  });
});

describe("generated: overlapping candidate lists, catalogs and leaves", () => {
  const UNIVERSE = ["gpt-a", "gpt-b", "gpt-c", "gpt-d", "gpt-e"];
  const CLASSES = ["small", "balanced", "strong"] as const;
  type Class = (typeof CLASSES)[number];
  type Lists = Record<Class, string[]>;
  type Levels = readonly Tier[] | null;
  const LEVELS: readonly Tier[] = ["low", "medium", "high", "xhigh"];
  const level = (effort: Tier) => LEVELS.indexOf(effort);
  const HIGH = level("high");
  /** The levels a `limited` catalog lists for a model no leaf intends. */
  const LIMITED: Record<string, readonly Tier[]> = {
    "gpt-a": ["low", "medium"],
    "gpt-b": ["medium", "high"],
    "gpt-c": ["low", "xhigh"],
    "gpt-d": ["high"],
    "gpt-e": LEVELS,
  };
  const FLOORED: readonly Role[] = ["reviewer", "advisor"];

  /** Every ordered list of distinct ids with one to `length` entries. */
  function listsUpTo(length: number): string[][] {
    const all: string[][] = [];
    let grown: string[][] = [[]];
    for (let size = 1; size <= length; size += 1) {
      grown = grown.flatMap((list) =>
        UNIVERSE.filter((id) => !list.includes(id)).map((id) => [...list, id]),
      );
      all.push(...grown);
    }
    return all;
  }

  /** Every subset of the universe, as the ids a catalog offers. */
  const SUBSETS = Array.from({ length: 2 ** UNIVERSE.length }, (_, mask) =>
    UNIVERSE.filter((_id, bit) => (mask & (1 << bit)) !== 0),
  );

  // The class of a model, written out here on its own: the lowest list.
  const classOf = (id: string, lists: Lists): number =>
    CLASSES.findIndex((name) => lists[name].includes(id));

  const clamp = (wanted: Tier, levels: Levels): Tier | undefined => {
    if (levels === null) return wanted;
    const atOrBelow = levels.filter((entry) => level(entry) <= level(wanted));
    return atOrBelow.at(-1) ?? levels[0];
  };

  /**
   * The rule as a statement instead of a walk: of the offered models that
   * may serve the leaf, the one of the highest class, and in that class the
   * one its list names first.
   */
  function expected(
    lists: Lists,
    role: Role,
    intended: ModelSelection,
    offered: Map<string, Levels>,
  ): { model: string; effort: Tier; reason: string } | undefined {
    const leafClass = classOf(intended.model, lists);
    const floor = FLOORED.includes(role) ? 1 : 0;
    let best:
      { model: string; effort: Tier; reason: string; key: number } | undefined;
    for (const [id, levels] of offered) {
      const own = classOf(id, lists);
      if (own === -1 || own > leafClass || own < floor) continue;
      const position = lists[CLASSES[own]].indexOf(id);
      const lower = own < leafClass;
      if (!lower && position <= lists[CLASSES[own]].indexOf(intended.model)) {
        continue;
      }
      const wanted =
        lower && level(intended.effort) < HIGH ? "high" : intended.effort;
      const effort = clamp(wanted, levels);
      if (effort === undefined || (lower && level(effort) < HIGH)) continue;
      const key = own * 100 - position;
      if (best === undefined || key > best.key) {
        best = {
          model: id,
          effort,
          reason: lower ? "lower-class" : "class-candidate",
          key,
        };
      }
    }
    return (
      best && { model: best.model, effort: best.effort, reason: best.reason }
    );
  }

  interface Tally {
    plans: number;
    rows: number;
    substituted: number;
    sameClass: number;
    lowerClass: number;
    violations: string[];
  }

  /** Plans one routing against one catalog and checks every row. */
  function check(
    tally: Tally,
    lists: Lists,
    routing: HarnessRouting,
    offered: Map<string, Levels>,
  ): void {
    const fail = (leaf: string, what: string) => {
      if (tally.violations.length < 5) {
        tally.violations.push(
          `${what}: ${leaf} with lists ${JSON.stringify(lists)} and catalog ${JSON.stringify([...offered])}`,
        );
      }
    };
    let plan: ReturnType<typeof planCodexFallback>;
    try {
      plan = planCodexFallback(
        routing,
        catalog(
          ...[...offered].map(([id, levels]) =>
            model(id, levels === null ? null : [...levels]),
          ),
        ),
        lists,
      );
    } catch (error) {
      fail("the plan", `threw ${String(error)}`);
      return;
    }
    tally.plans += 1;
    let next = 0;
    for (const role of ROLES) {
      for (const tier of ROLE_TIERS[role]) {
        const intended = routing.codex?.[role]?.[tier];
        if (intended === undefined || offered.has(intended.model)) continue;
        const leaf = `${role}/${tier} on ${intended.model} (${intended.effort})`;
        const row = plan.rows[next];
        next += 1;
        if (row?.role !== role || row.tier !== tier) {
          fail(leaf, "no row for a leaf whose model the catalog lacks");
          continue;
        }
        tally.rows += 1;
        const want = expected(lists, role, intended, offered);
        if (row.used === undefined) {
          if (row.reason !== undefined || !row.problem) {
            fail(leaf, "a row without a substitute lacks its problem");
          }
          if (
            !formatCodexFallbackRow(row).endsWith(
              `-> no substitute: ${row.problem}`,
            )
          ) {
            fail(leaf, "a row without a substitute renders a model");
          }
          if (want !== undefined) {
            fail(leaf, `no substitute although ${want.model} may serve`);
          }
          continue;
        }
        tally.substituted += 1;
        const usedClass = classOf(row.used.model, lists);
        const intendedClass = classOf(intended.model, lists);
        if (row.problem !== undefined || !offered.has(row.used.model)) {
          fail(leaf, "a substitute the catalog lacks, or with a problem");
          continue;
        }
        if (usedClass === -1 || usedClass > intendedClass) {
          fail(leaf, `class of ${row.used.model} is above the intended class`);
        }
        const lower = usedClass !== intendedClass;
        if (lower) tally.lowerClass += 1;
        else tally.sameClass += 1;
        if (row.reason !== (lower ? "lower-class" : "class-candidate")) {
          fail(leaf, `reason ${row.reason} for ${row.used.model}`);
        }
        const wanted =
          lower && level(intended.effort) < HIGH ? "high" : intended.effort;
        if (
          row.used.effort !== clamp(wanted, offered.get(row.used.model)!) ||
          (lower && level(row.used.effort) < HIGH)
        ) {
          fail(leaf, `effort ${row.used.effort} on ${row.used.model}`);
        }
        if (FLOORED.includes(role) && usedClass < 1) {
          fail(leaf, `${row.used.model} is below the balanced class`);
        }
        if (
          want?.model !== row.used.model ||
          want.effort !== row.used.effort ||
          want.reason !== row.reason
        ) {
          fail(
            leaf,
            `used ${row.used.model} (${row.used.effort}) [${row.reason}], the rule gives ${JSON.stringify(want)}`,
          );
        }
      }
    }
    if (next !== plan.rows.length) fail("the plan", "rows for offered leaves");
  }

  const tally = (): Tally => ({
    plans: 0,
    rows: 0,
    substituted: 0,
    sameClass: 0,
    lowerClass: 0,
    violations: [],
  });

  /** The default table with the first entry of each list as its model. */
  const tableRouting = (lists: Lists) => codexModelsRoutingPatch(lists);

  /** The catalogs of one subset: all levels, no level data, limited levels. */
  function catalogsOf(subset: string[], lists: Lists): Map<string, Levels>[] {
    const intended = new Set(CLASSES.map((name) => lists[name][0]));
    return [
      new Map(subset.map((id) => [id, LEVELS])),
      new Map(subset.map((id) => [id, null])),
      // A leaf whose own model is offered must find its effort listed, so
      // only the models no leaf intends get the limited levels.
      new Map(
        subset.map((id) => [id, intended.has(id) ? LEVELS : LIMITED[id]]),
      ),
    ];
  }

  it("has one Codex leaf per role and tier in the table routing", () => {
    const routing = tableRouting({
      small: ["gpt-a"],
      balanced: ["gpt-b"],
      strong: ["gpt-c"],
    });
    expect(
      ROLES.flatMap((role) =>
        ROLE_TIERS[role].map((tier) => routing.codex?.[role]?.[tier]?.model),
      ),
    ).toEqual([
      ...["gpt-a", "gpt-b", "gpt-b"],
      ...["gpt-b", "gpt-b", "gpt-b"],
      ...["gpt-a", "gpt-b", "gpt-b", "gpt-c"],
      ...["gpt-b", "gpt-c", "gpt-c"],
      ...["gpt-c", "gpt-c"],
    ]);
  });

  it("every list assignment up to two entries, every catalog subset, every leaf of the table: the invariant holds and no plan throws", () => {
    const lists = listsUpTo(2);
    const result = tally();
    let assignments = 0;
    for (const small of lists) {
      for (const balanced of lists) {
        for (const strong of lists) {
          const assignment = { small, balanced, strong };
          const routing = tableRouting(assignment);
          // Every leaf pinned to one model of the universe, as --routing
          // can do: also models that are not a first entry, or in no list.
          const pinned: HarnessRouting = { codex: {} };
          let leafIndex = assignments;
          for (const role of ROLES) {
            pinned.codex![role] = {};
            for (const tier of ROLE_TIERS[role]) {
              pinned.codex![role]![tier] = {
                model: UNIVERSE[leafIndex % UNIVERSE.length],
                effort: routing.codex![role]![tier]!.effort,
              };
              leafIndex += 1;
            }
          }
          assignments += 1;
          for (const subset of SUBSETS) {
            for (const offered of catalogsOf(subset, assignment)) {
              check(result, assignment, routing, offered);
            }
            check(
              result,
              assignment,
              pinned,
              new Map(subset.map((id) => [id, LEVELS])),
            );
          }
        }
      }
    }
    expect(result.violations).toEqual([]);
    expect({
      lists: lists.length,
      assignments,
      catalogs: SUBSETS.length,
    }).toEqual({ lists: 25, assignments: 15_625, catalogs: 32 });
    expect(result.plans).toBe(assignments * SUBSETS.length * 4);
    expect(result.substituted).toBeGreaterThan(0);
    expect(result.sameClass).toBeGreaterThan(0);
    expect(result.lowerClass).toBeGreaterThan(0);
    expect(result.rows).toBeGreaterThan(result.substituted);
  }, 120_000);

  it("a seeded sample of list assignments up to three entries: the invariant holds and no plan throws", () => {
    const lists = listsUpTo(3);
    const result = tally();
    let seed = 20_231;
    const pick = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return lists[seed % lists.length];
    };
    const SAMPLE = 3000;
    for (let index = 0; index < SAMPLE; index += 1) {
      const assignment = { small: pick(), balanced: pick(), strong: pick() };
      const routing = tableRouting(assignment);
      for (const subset of SUBSETS) {
        for (const offered of catalogsOf(subset, assignment)) {
          check(result, assignment, routing, offered);
        }
      }
    }
    expect(result.violations).toEqual([]);
    expect(lists).toHaveLength(85);
    expect(result.plans).toBe(SAMPLE * SUBSETS.length * 3);
    expect(result.sameClass).toBeGreaterThan(0);
    expect(result.lowerClass).toBeGreaterThan(0);
  }, 120_000);
});

describe("alias maps that name one model for several classes", () => {
  const A = "gpt-acct-a";
  const B = "gpt-acct-b";
  const SHAPES: [string, Record<string, string>, Record<string, string>][] = [
    [
      "balanced and strong share a model",
      { small: A, balanced: B, strong: B },
      { small: A, balanced: B, strong: B },
    ],
    [
      "small and balanced share a model",
      { small: A, balanced: A, strong: B },
      { small: A, balanced: A, strong: B },
    ],
    [
      "one model for every class",
      { small: A, balanced: A, strong: A },
      { small: A, balanced: A, strong: A },
    ],
    [
      "a sparse map naming the bundled small model as balanced",
      { balanced: SMALL },
      { small: SMALL, balanced: SMALL, strong: STRONG },
    ],
  ];

  const rendered = (dir = target) => ({
    small: agent("explorer-low", dir).model,
    balanced: agent("implementer", dir).model,
    strong: agent("reviewer", dir).model,
  });

  it.each(SHAPES)(
    "installs %s without a catalog and renders the given models",
    (_name, aliases, models) => {
      const report = runInit(
        options({
          routing: codexModelsRoutingPatch(aliases),
          codexModelCandidates: aliases,
        }),
      );
      expect(rendered()).toEqual(models);
      expect(agent("advisor-xhigh").model).toBe(models.strong);
      expect("routingResolution" in rawManifest()).toBe(false);
      expect(fallbackNotes(report.notes)).toEqual([]);
    },
  );

  it.each(SHAPES)(
    "installs %s with a catalog that offers the named models, without a substitution or a record",
    (_name, aliases, models) => {
      for (const codexFallback of ["stop", "degrade"] as const) {
        const dir = join(directory, codexFallback);
        mkdirSync(dir);
        const report = runInit(
          options({
            targetDir: dir,
            routing: codexModelsRoutingPatch(aliases),
            codexModelCandidates: aliases,
            codexFallback,
            codexCatalog: catalog(
              ...[...new Set(Object.values(models))].map((id) => model(id)),
            ),
          }),
        );
        expect(rendered(dir)).toEqual(models);
        expect("routingResolution" in rawManifest(dir)).toBe(false);
        expect(fallbackNotes(report.notes)).toEqual([]);
      }
    },
  );

  const table = (aliases: Record<string, string>, ...offered: string[]) =>
    planCodexFallback(
      mergeRouting(defaultCodexRouting(), codexModelsRoutingPatch(aliases)),
      catalog(...offered.map((id) => model(id))),
      codexModelCandidates(aliases),
    ).rows.map(formatCodexFallbackRow);

  it("balanced and strong share a model the catalog lacks: the leaves count as balanced, drop to small where the role allows it", () => {
    const none = `no substitute: the catalog offers no usable candidate of the balanced class`;
    expect(table({ small: A, balanced: B, strong: B }, A)).toEqual([
      `explorer/medium: ${B} (medium) -> ${A} (high) [lower-class]`,
      `explorer/high: ${B} (high) -> ${A} (high) [lower-class]`,
      `task-slicer/low: ${B} (low) -> ${A} (high) [lower-class]`,
      `task-slicer/medium: ${B} (medium) -> ${A} (high) [lower-class]`,
      `task-slicer/high: ${B} (high) -> ${A} (high) [lower-class]`,
      `implementer/medium: ${B} (medium) -> ${A} (high) [lower-class]`,
      `implementer/high: ${B} (high) -> ${A} (high) [lower-class]`,
      `implementer/xhigh: ${B} (high) -> ${A} (high) [lower-class]`,
      `reviewer/medium: ${B} (medium) -> ${none} (the reviewer is never substituted below the balanced class)`,
      `reviewer/high: ${B} (high) -> ${none} (the reviewer is never substituted below the balanced class)`,
      `reviewer/xhigh: ${B} (xhigh) -> ${none} (the reviewer is never substituted below the balanced class)`,
      `advisor/high: ${B} (high) -> ${none} (the advisor is never substituted below the balanced class)`,
      `advisor/xhigh: ${B} (xhigh) -> ${none} (the advisor is never substituted below the balanced class)`,
    ]);
  });

  it("small and balanced share a model: its leaves count as small and have no substitute, and it serves a strong leaf only as a small model", () => {
    const aliases = { small: A, balanced: A, strong: B };
    const lacksShared = table(aliases, B);
    expect(lacksShared).toHaveLength(10);
    expect(
      lacksShared.filter((line) => !line.includes("-> no substitute: ")),
    ).toEqual([]);
    expect(lacksShared).toContain(
      `implementer/medium: ${A} (medium) -> no substitute: the catalog offers no usable candidate of the small class`,
    );
    expect(lacksShared).toContain(
      `reviewer/medium: ${A} (medium) -> no substitute: the small class is below the balanced class, and the reviewer is never substituted below it`,
    );
    const counts = `${A} counts as small, the lowest class that lists it`;
    expect(table(aliases, A)).toEqual([
      `implementer/xhigh: ${B} (high) -> ${A} (high) [lower-class]`,
      ...[
        "reviewer/high",
        "reviewer/xhigh",
        "advisor/high",
        "advisor/xhigh",
      ].map(
        (leaf) =>
          `${leaf}: ${B} (${leaf.split("/")[1]}) -> no substitute: the catalog offers no usable candidate of the strong or balanced class (the ${leaf.split("/")[0]} is never substituted below the balanced class); ${counts}`,
      ),
    ]);
  });

  it("one model for every class that the catalog lacks: no leaf has a substitute", () => {
    const lines = table({ small: A, balanced: A, strong: A }, B);
    expect(lines).toHaveLength(15);
    expect(
      lines.filter((line) => !line.includes("-> no substitute: ")),
    ).toEqual([]);
  });
});

describe("the routingResolution record", () => {
  const lacksStrong = catalog(model(SMALL), model(BALANCED));
  const complete = catalog(model(SMALL), model(BALANCED), model(STRONG));

  it("is written only for the degraded leaves, and routing stays the intended routing", () => {
    runInit(options({ codexFallback: "degrade", codexCatalog: lacksStrong }));
    const manifest = rawManifest();
    expect(Object.keys(manifest)).toEqual([
      "kit",
      "version",
      "harnesses",
      "models",
      "profile",
      "tiers",
      "routing",
      "routingResolution",
      "files",
      "installedAt",
    ]);
    expect(manifest.routing).toEqual(defaultCodexRouting());
    const lowerClass = (effort: string) => ({
      intended: { model: STRONG, effort },
      used: { model: BALANCED, effort },
      reason: "lower-class",
    });
    expect(manifest.routingResolution).toEqual({
      codex: {
        implementer: { xhigh: lowerClass("high") },
        reviewer: { high: lowerClass("high"), xhigh: lowerClass("xhigh") },
        advisor: { high: lowerClass("high"), xhigh: lowerClass("xhigh") },
      },
    });
    // A leaf on an offered model renders its intended routing.
    expect(agent("implementer")).toEqual({ model: BALANCED, effort: "medium" });
    expect(agent("advisor")).toEqual({ model: BALANCED, effort: "high" });
  });

  it("is not written when degrade is allowed but nothing is degraded", () => {
    runInit(options({ codexCatalog: complete }));
    const before = snapshot();
    const report = runInit(
      options({ codexFallback: "degrade", codexCatalog: complete }),
    );
    expect(snapshot()).toEqual(before);
    expect("routingResolution" in rawManifest()).toBe(false);
    expect(fallbackNotes(report.notes)).toEqual([]);
  });

  it("changes nothing without a catalog, whatever the fallback mode", () => {
    const plain = join(directory, "plain");
    mkdirSync(plain);
    const plainReport = runInit(options({ targetDir: plain }));
    const report = runInit(options({ codexFallback: "degrade" }));
    const files = snapshot();
    const plainFiles = snapshot(plain);
    const withoutTime = (text: string) =>
      text.replace(/"installedAt": "[^"]+"/, '"installedAt": ""');
    files[MANIFEST_PATH] = withoutTime(files[MANIFEST_PATH]);
    plainFiles[MANIFEST_PATH] = withoutTime(plainFiles[MANIFEST_PATH]);
    expect(files).toEqual(plainFiles);
    expect(report.notes).toEqual(plainReport.notes);
    expect(
      report.notes.filter((note) =>
        note.includes("no capability catalog supplied"),
      ),
    ).toHaveLength(1);
  });

  it("is read strictly: a malformed record stops the read", () => {
    runInit(options({ codexFallback: "degrade", codexCatalog: lacksStrong }));
    const manifest = rawManifest();
    const write = (routingResolution: unknown) =>
      writeFileSync(
        join(target, MANIFEST_PATH),
        JSON.stringify({ ...manifest, routingResolution }),
      );
    const entry = {
      intended: { model: STRONG, effort: "high" },
      used: { model: BALANCED, effort: "high" },
      reason: "lower-class",
    };
    for (const [value, message] of [
      [[], /routingResolution must be an object/],
      [{ claude: {} }, /Unknown routingResolution harness "claude"/],
      [{ codex: { nobody: { high: entry } } }, /intended is invalid/],
      [
        { codex: { advisor: { low: entry } } },
        /not allowed for role "advisor"/,
      ],
      [
        { codex: { advisor: { high: { ...entry, reason: "omitted" } } } },
        /reason must be one of class-candidate, lower-class/,
      ],
      [
        {
          codex: { advisor: { high: { ...entry, used: { model: BALANCED } } } },
        },
        /used is invalid/,
      ],
      [
        { codex: { advisor: { high: { ...entry, note: "x" } } } },
        /Unknown routingResolution.codex.advisor.high field "note"/,
      ],
    ] as const) {
      write(value);
      expect(() => readInstalledManifest(target)).toThrow(message);
    }
    write({ codex: { advisor: { high: entry } } });
    expect(readInstalledManifest(target)?.routingResolution).toEqual({
      codex: { advisor: { high: entry } },
    });
  });

  it("reads a record without entries as no record", () => {
    expect(parseRoutingResolution({})).toBeUndefined();
    expect(parseRoutingResolution({ codex: {} })).toBeUndefined();
    expect(parseRoutingResolution({ codex: { reviewer: {} } })).toBeUndefined();
  });
});

describe("re-install of a degraded target", () => {
  const lacksStrong = catalog(model(SMALL), model(BALANCED));
  const complete = catalog(model(SMALL), model(BALANCED), model(STRONG));
  const degraded = () =>
    runInit(options({ codexFallback: "degrade", codexCatalog: lacksStrong }));

  it("keeps the record and every file without a catalog, and says which substitutes it kept", () => {
    degraded();
    const before = snapshot();
    const report = runInit(options());
    expect(snapshot()).toEqual(before);
    expect(fallbackNotes(report.notes)).toEqual([
      `Codex fallback: implementer/xhigh keeps the recorded substitute ${BALANCED} (high) for intended ${STRONG} (high) [lower-class]; no catalog was supplied, so availability was not checked again.`,
      `Codex fallback: reviewer/high keeps the recorded substitute ${BALANCED} (high) for intended ${STRONG} (high) [lower-class]; no catalog was supplied, so availability was not checked again.`,
      `Codex fallback: reviewer/xhigh keeps the recorded substitute ${BALANCED} (xhigh) for intended ${STRONG} (xhigh) [lower-class]; no catalog was supplied, so availability was not checked again.`,
      `Codex fallback: advisor/high keeps the recorded substitute ${BALANCED} (high) for intended ${STRONG} (high) [lower-class]; no catalog was supplied, so availability was not checked again.`,
      `Codex fallback: advisor/xhigh keeps the recorded substitute ${BALANCED} (xhigh) for intended ${STRONG} (xhigh) [lower-class]; no catalog was supplied, so availability was not checked again.`,
    ]);
  });

  it("returns to the intended model and removes the record when the catalog offers it again", () => {
    degraded();
    const report = runInit(options({ codexCatalog: complete }));
    expect(agent("reviewer")).toEqual({ model: STRONG, effort: "high" });
    expect(agent("implementer-xhigh")).toEqual({
      model: STRONG,
      effort: "high",
    });
    expect("routingResolution" in rawManifest()).toBe(false);
    expect(rawManifest().routing).toEqual(defaultCodexRouting());
    expect(fallbackNotes(report.notes)).toContain(
      `Codex fallback: reviewer/high returns to its intended model ${STRONG} (high), which the catalog offers again; the substitute ${BALANCED} (high) is no longer used.`,
    );
    expect(fallbackNotes(report.notes)).toHaveLength(5);
    // The result equals an install that never degraded.
    const fresh = join(directory, "fresh");
    mkdirSync(fresh);
    runInit(options({ targetDir: fresh, codexCatalog: complete }));
    expect(agent("reviewer")).toEqual(agent("reviewer", fresh));
    expect(Object.keys(rawManifest())).toEqual(Object.keys(rawManifest(fresh)));
  });

  it("stops with the table when the model is still missing and degrade is not passed again", () => {
    degraded();
    const before = snapshot();
    const message = thrown(() =>
      runInit(options({ codexCatalog: lacksStrong })),
    );
    expect(message).toContain(
      "--codex-fallback degrade would apply these substitutions:",
    );
    expect(message).toContain(
      `reviewer/high: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
    );
    expect(snapshot()).toEqual(before);
  });

  it("is a no-op when degrade is passed again with the same catalog", () => {
    degraded();
    const before = snapshot();
    const report = degraded();
    expect(snapshot()).toEqual(before);
    expect(fallbackNotes(report.notes)).toHaveLength(5);
  });

  it("recomputes from the intended routing when the catalog changes", () => {
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: { strong: [STRONG, "gpt-strong-b"] },
        codexCatalog: lacksStrong,
      }),
    );
    expect(agent("reviewer").model).toBe(BALANCED);
    // The same-class candidate is offered now: the leaf moves up to it
    // instead of staying on the lower class it was recorded with.
    runInit(
      options({
        codexFallback: "degrade",
        codexModelCandidates: { strong: [STRONG, "gpt-strong-b"] },
        codexCatalog: catalog(
          model(SMALL),
          model(BALANCED),
          model("gpt-strong-b"),
        ),
      }),
    );
    expect(agent("reviewer").model).toBe("gpt-strong-b");
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.reviewer?.high,
    ).toEqual({
      intended: { model: STRONG, effort: "high" },
      used: { model: "gpt-strong-b", effort: "high" },
      reason: "class-candidate",
    });
  });

  it("drops the record of a leaf whose intended routing changed, and says so", () => {
    degraded();
    const report = runInit(
      options({
        routing: {
          codex: { reviewer: { high: { model: BALANCED, effort: "high" } } },
        },
      }),
    );
    const resolution = readInstalledManifest(target)?.routingResolution;
    expect(resolution?.codex?.reviewer).toEqual({
      xhigh: {
        intended: { model: STRONG, effort: "xhigh" },
        used: { model: BALANCED, effort: "xhigh" },
        reason: "lower-class",
      },
    });
    expect(fallbackNotes(report.notes)).toContain(
      `Codex fallback: the recorded substitution of reviewer/high (${BALANCED} (high) for intended ${STRONG} (high)) is dropped, because the intended routing of that leaf changed to ${BALANCED} (high).`,
    );
    expect(
      readInstalledManifest(target)?.routing?.codex?.reviewer?.high,
    ).toEqual({ model: BALANCED, effort: "high" });
  });

  it("drops the record of a leaf whose intended effort alone changed, and renders the intended model", () => {
    degraded();
    const report = runInit(
      options({
        routing: {
          codex: { reviewer: { high: { model: STRONG, effort: "medium" } } },
        },
      }),
    );
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.reviewer?.high,
    ).toBeUndefined();
    expect(agent("reviewer")).toEqual({ model: STRONG, effort: "medium" });
    expect(fallbackNotes(report.notes)).toContain(
      `Codex fallback: the recorded substitution of reviewer/high (${BALANCED} (high) for intended ${STRONG} (high)) is dropped, because the intended routing of that leaf changed to ${STRONG} (medium).`,
    );
    // The other leaves keep their records.
    expect(
      readInstalledManifest(target)?.routingResolution?.codex?.reviewer?.xhigh,
    ).toBeDefined();
  });

  describe("a leaf that is not installed in this run", () => {
    const uninstalled = [
      "implementer/xhigh",
      "reviewer/xhigh",
      "advisor/xhigh",
    ];
    const noteFor = (notes: string[], leaf: string) =>
      fallbackNotes(notes).filter((note) => note.includes(leaf));

    it("drops its record with a note when the catalog offers its intended model at the intended effort", () => {
      degraded();
      // Variants off: only the default tiers are installed and re-checked.
      const report = runInit(options({ tiers: false, codexCatalog: complete }));
      expect(agent("reviewer").model).toBe(STRONG);
      expect(rawManifest().routingResolution).toBeUndefined();
      expect(
        fallbackNotes(report.notes).filter((note) =>
          note.includes("returns to"),
        ),
      ).toHaveLength(2);
      for (const leaf of uninstalled) {
        const [dropped, ...others] = noteFor(report.notes, leaf);
        expect(others).toEqual([]);
        expect(dropped).toContain(`the recorded substitution of ${leaf} (`);
        expect(dropped).toContain(
          "is dropped, because this run's catalog offers the intended model, and",
        );
        expect(dropped).toContain("is not installed in this run");
      }
    });

    it("counts a catalog model without listed levels as offering the intended effort", () => {
      degraded();
      const report = runInit(
        options({
          tiers: false,
          codexCatalog: catalog(
            model(SMALL),
            model(BALANCED),
            model(STRONG, null),
          ),
        }),
      );
      expect(rawManifest().routingResolution).toBeUndefined();
      for (const leaf of uninstalled) {
        const [dropped, ...others] = noteFor(report.notes, leaf);
        expect(others).toEqual([]);
        expect(dropped).toContain(
          "is dropped, because this run's catalog offers the intended model, and",
        );
      }
    });

    it("carries its record, with one note per carried record, when the catalog does not offer the intended model", () => {
      degraded();
      const report = runInit(
        options({
          tiers: false,
          codexFallback: "degrade",
          codexCatalog: lacksStrong,
        }),
      );
      const codex = readInstalledManifest(target)?.routingResolution?.codex;
      expect(Object.keys(codex ?? {})).toEqual([
        "implementer",
        "reviewer",
        "advisor",
      ]);
      expect(Object.keys(codex?.reviewer ?? {})).toEqual(["high", "xhigh"]);
      for (const leaf of uninstalled) {
        expect(noteFor(report.notes, leaf)).toEqual([
          expect.stringMatching(
            new RegExp(
              `^Codex fallback: ${leaf} is not installed in this run; its recorded substitute .* is carried unchecked\\.$`,
            ),
          ),
        ]);
      }
      expect(
        fallbackNotes(report.notes).filter((note) =>
          note.includes("carried unchecked"),
        ),
      ).toHaveLength(uninstalled.length);
    });

    it("carries its record when the catalog offers the model but not the intended effort", () => {
      degraded();
      const report = runInit(
        options({
          tiers: false,
          codexCatalog: catalog(
            model(SMALL),
            model(BALANCED),
            model(STRONG, ["low", "medium", "high"]),
          ),
        }),
      );
      const codex = readInstalledManifest(target)?.routingResolution?.codex;
      expect(Object.keys(codex?.reviewer ?? {})).toEqual(["xhigh"]);
      expect(noteFor(report.notes, "reviewer/xhigh")).toEqual([
        expect.stringContaining("is carried unchecked"),
      ]);
      // Variants on again without a catalog: the carried record is rendered.
      runInit(options());
      expect(agent("reviewer-xhigh")).toEqual({
        model: BALANCED,
        effort: "xhigh",
      });
      expect(agent("reviewer")).toEqual({ model: STRONG, effort: "high" });
    });
  });

  it("keeps the record when Codex is not among the harnesses of a run", () => {
    degraded();
    const resolution = rawManifest().routingResolution;
    const report = runInit(
      options({ harnesses: ["claude"], codexCatalog: { malformed: true } }),
    );
    expect(rawManifest().routingResolution).toEqual(resolution);
    expect(fallbackNotes(report.notes)).toEqual([]);
  });

  it("uninstalls the degraded files through the ledger", () => {
    degraded();
    expect(runUninstall({ targetDir: target }).kept).toEqual([]);
    expect(existsSync(join(target, ".codex", "agents"))).toBe(false);
    expect(existsSync(join(target, MANIFEST_PATH))).toBe(false);
  });
});

describe("--codex-fallback on the command line", () => {
  let home: string;
  const lacksStrong = catalog(model(SMALL), model(BALANCED));

  beforeEach(() => {
    home = join(directory, "operator");
  });

  function run(...args: string[]) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, [OPERATOR_HOME_ENV]: home },
      },
    );
  }

  function jsonFile(name: string, data: unknown): string {
    const path = join(directory, `${name}.json`);
    writeFileSync(path, `${JSON.stringify(data)}\n`);
    return path;
  }

  const codexInit = ["--yes", "--harness", "codex", "--tiers"];

  /** The stop table for a catalog that lacks only the strong model, exactly
   * as printed: one line for the models, one heading, one line per leaf. */
  const STOP_TABLE = [
    `Codex model "${STRONG}" selected for 5 installed leaves is unavailable in the supplied catalog. Nothing was written.`,
    "--codex-fallback degrade would apply these substitutions:",
    `  implementer/xhigh: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
    `  reviewer/high: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
    `  reviewer/xhigh: ${STRONG} (xhigh) -> ${BALANCED} (xhigh) [lower-class]`,
    `  advisor/high: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
    `  advisor/xhigh: ${STRONG} (xhigh) -> ${BALANCED} (xhigh) [lower-class]`,
  ];
  const stderrLines = (stderr: string) => stderr.trimEnd().split("\n");

  it("setup stops by default and prints the table as separate lines", () => {
    const result = run(
      "setup",
      "--yes",
      "--harness",
      "codex",
      "--tiers",
      "--codex-catalog",
      jsonFile("lacking", lacksStrong),
    );
    expect(result.status).toBe(2);
    expect(stderrLines(result.stderr)).toEqual(STOP_TABLE);
  });

  /**
   * A supplied catalog that cannot serve the selected Codex leaves: an
   * invalid shape, a missing model (under `stop`, and under `degrade` when a
   * leaf has no substitute), and an effort a model does not list.
   */
  const catalogFailures: {
    name: string;
    catalog: unknown;
    message: string;
    args?: string[];
  }[] = [
    {
      name: "invalid-shape",
      catalog: { malformed: true },
      message:
        "Codex catalog must be an array of models or an object with a models array",
    },
    {
      name: "empty-slug",
      catalog: catalog(model("")),
      message: "Codex catalog model at index 0 must have a non-empty slug",
    },
    {
      // The control character must reach the terminal escaped.
      name: "duplicate-slug",
      catalog: catalog(model("twice\u001b[31m"), model("twice\u001b[31m")),
      message: 'Codex catalog contains duplicate model slug "twice\\u001b[31m"',
    },
    {
      name: "malformed-effort-list",
      catalog: [{ slug: SMALL, supported_reasoning_levels: "high" }],
      message: `Codex catalog model "${SMALL}" has malformed supported_reasoning_levels`,
    },
    {
      name: "malformed-effort-entry",
      catalog: [{ slug: SMALL, supported_reasoning_levels: ["high"] }],
      message: `Codex catalog model "${SMALL}" has malformed reasoning-effort support`,
    },
    {
      name: "missing-model",
      catalog: lacksStrong,
      message: STOP_TABLE[0],
    },
    {
      name: "missing-model-without-substitute",
      catalog: catalog(model(SMALL)),
      args: ["--codex-fallback", "degrade"],
      message: "--codex-fallback degrade cannot proceed:",
    },
    {
      name: "missing-effort",
      catalog: catalog(
        model(SMALL, ["low"]),
        model(BALANCED, ["low"]),
        model(STRONG, ["low"]),
      ),
      message: `Codex model "${SMALL}" does not support reasoning effort "high" selected for explorer/low`,
    },
  ];

  /** Every command that installs or stores defaults; `apply --sync` is
   * `apply` with its `--sync` option, sourcing the operator defaults. */
  const catalogCommands: { name: string; argv: (dir: string) => string[] }[] = [
    { name: "init", argv: (dir) => ["init", dir, ...codexInit] },
    { name: "setup", argv: () => ["setup", ...codexInit] },
    { name: "apply", argv: (dir) => ["apply", "--target", dir, "--yes"] },
    {
      name: "apply-sync",
      argv: (dir) => ["apply", "--target", dir, "--yes", "--sync"],
    },
  ];

  it.each(
    catalogCommands.flatMap(({ name: command, argv }) =>
      catalogFailures.map((failure) => ({
        command,
        argv,
        id: `${command}-${failure.name}`,
        ...failure,
      })),
    ),
  )(
    "$command with a catalog that is $name exits 2 and writes nothing",
    ({ command, argv, id, args, catalog: catalogValue, message }) => {
      home = join(directory, `operator-${id}`);
      // `apply` and `apply --sync` project the operator defaults, so they
      // need a stored default set to fail against; the failure itself must
      // leave it untouched.
      if (command.startsWith("apply")) {
        expect(run("setup", ...codexInit).status).toBe(0);
      }
      const manifestPath = join(home, "manifest.json");
      const before = existsSync(manifestPath)
        ? readFileSync(manifestPath, "utf8")
        : undefined;
      const result = run(
        ...argv(target),
        ...(args ?? []),
        "--codex-catalog",
        jsonFile(id, catalogValue),
      );
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain(message);
      expect(readdirSync(target)).toEqual([]);
      const after = existsSync(manifestPath)
        ? readFileSync(manifestPath, "utf8")
        : undefined;
      expect(after).toBe(before);
      if (command === "setup") expect(after).toBeUndefined();
    },
    60_000,
  );

  it.each(["init", "setup", "apply"])(
    "%s with Codex not selected is not ended by a catalog that lacks every model",
    (command) => {
      home = join(directory, `operator-no-codex-${command}`);
      const claudeOnly = ["--yes", "--harness", "claude"];
      if (command === "apply") {
        expect(run("setup", ...claudeOnly).status).toBe(0);
      }
      const result = run(
        ...(command === "init"
          ? ["init", target, ...claudeOnly]
          : command === "setup"
            ? ["setup", ...claudeOnly]
            : ["apply", "--target", target, "--yes"]),
        "--codex-catalog",
        jsonFile(`${command}-empty-catalog`, catalog()),
      );
      expect(result.status, result.stderr).toBe(0);
    },
  );

  /** Every failure that is not a catalog failure keeps exit 1, and a catalog
   * file that is not JSON at all keeps exit 2. */
  it.each([
    {
      case: "a missing target directory",
      status: 1,
      message: "Target is not a directory",
      argv: () => ["init", join(directory, "no-such-dir"), ...codexInit],
    },
    {
      case: "an unknown harness",
      status: 1,
      message: 'Unknown harness "bogus"',
      argv: () => ["init", target, ...codexInit, "--harness", "bogus"],
    },
    {
      case: "a symbolic link at the target's harness directory",
      status: 1,
      message: "Refusing to follow the symbolic link",
      // Thrown out of `runInit` itself: the wrapper must let it through.
      argv: () => {
        const outside = join(directory, "outside");
        mkdirSync(outside);
        symlinkSync(outside, join(target, ".claude"));
        return ["init", target, "--yes", "--harness", "claude"];
      },
    },
    {
      case: "a symbolic link at the target's install record",
      status: 1,
      message: "Refusing to follow the symbolic link",
      // Thrown while the command reads the previous install, before any
      // catalog check runs.
      argv: () => {
        const linked = join(directory, "linked-target");
        const outside = join(directory, "outside");
        mkdirSync(linked);
        mkdirSync(outside);
        symlinkSync(outside, join(linked, ".ai"));
        return ["init", linked, ...codexInit];
      },
    },
    {
      case: "a missing operator manifest for apply",
      status: 1,
      message: "No operator setup found",
      argv: () => ["apply", "--target", target, "--yes"],
    },
    {
      case: "a catalog file that is not JSON",
      status: 2,
      message: "Could not read --codex-catalog JSON file",
      argv: () => {
        const path = join(directory, "not-json.json");
        writeFileSync(path, "not JSON");
        return ["init", target, ...codexInit, "--codex-catalog", path];
      },
    },
    {
      case: "a catalog file over the read limit",
      status: 2,
      message: "big.json is over the read limit of 8388608 bytes (8 MiB)",
      argv: () => {
        const path = join(directory, "big.json");
        writeFileSync(path, `{}${" ".repeat(8 * 1024 * 1024)}`);
        return ["init", target, ...codexInit, "--codex-catalog", path];
      },
    },
  ])(
    "$case keeps exit $status",
    ({ status, message, argv }) => {
      const result = run(...argv());
      expect(result.status, result.stderr).toBe(status);
      expect(result.stderr).toContain(message);
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "reads an option file from a pipe the operator names",
    () => {
      const routing = jsonFile("piped", {
        claude: {
          implementer: { medium: { model: "piped-model", effort: "medium" } },
        },
      });
      const result = spawnSync(
        "sh",
        [
          "-c",
          `mkfifo "$1.pipe" || exit 9
           cat "$1" > "$1.pipe" &
           shift; exec "$@"`,
          "sh",
          routing,
          process.execPath,
          ...["--import", "tsx", "src/cli.ts", "init", target, "--yes"],
          ...["--harness", "claude", "--routing", `${routing}.pipe`],
        ],
        { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 30_000 },
      );
      // Lets a writer go whose pipe the command did not open.
      closeSync(
        openSync(`${routing}.pipe`, constants.O_RDONLY | constants.O_NONBLOCK),
      );
      expect(result.status, result.stderr).toBe(0);
      expect(
        readFileSync(join(target, ".claude/agents/implementer.md"), "utf8"),
      ).toContain("model: piped-model");
    },
    40_000,
  );

  it.each(["init", "setup", "apply"])(
    "%s prints an option error whose path holds a line feed as one escaped line",
    (command) => {
      const missing = join(directory, "evil\u001b[31m\nname.json");
      const result = run(
        command,
        ...(command === "init"
          ? [target]
          : command === "apply"
            ? ["--target", target]
            : []),
        "--yes",
        "--harness",
        "codex",
        "--codex-models",
        missing,
      );
      expect(result.status).toBe(2);
      const lines = stderrLines(result.stderr);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(
        `Could not read --codex-models JSON file ${directory}/evil\\u001b[31m\\nname.json: `,
      );
    },
  );

  it.each(["init", "setup", "apply"])(
    "%s --help lists the option",
    (command) => {
      const help = run(command, "--help").stdout.replace(/\s+/g, " ");
      expect(help).toContain("--codex-fallback <mode>");
      expect(help).toContain("(stop, degrade)");
      expect(help).toContain("stop (default)");
    },
  );

  it("init stops by default, degrades on request, and returns when the model is offered again", () => {
    const lacking = jsonFile("lacking", lacksStrong);
    const stopped = run(
      "init",
      target,
      ...codexInit,
      "--codex-catalog",
      lacking,
    );
    expect(stopped.status).toBe(2);
    expect(stderrLines(stopped.stderr)).toEqual(STOP_TABLE);
    expect(readdirSync(target)).toEqual([]);

    const degraded = run(
      "init",
      target,
      ...codexInit,
      "--codex-catalog",
      lacking,
      "--codex-fallback",
      "degrade",
    );
    expect(degraded.status, degraded.stderr).toBe(0);
    expect(degraded.stdout).toContain(
      `Codex fallback: reviewer/high uses ${BALANCED} (high) instead of intended ${STRONG} (high) [lower-class].`,
    );
    expect(agent("reviewer").model).toBe(BALANCED);
    expect(rawManifest().routing).toEqual(defaultCodexRouting());

    const before = snapshot();
    const kept = run("init", target, "--yes");
    expect(kept.status, kept.stderr).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(kept.stdout).toContain(
      "reviewer/high keeps the recorded substitute",
    );

    const complete = jsonFile(
      "complete",
      catalog(model(SMALL), model(BALANCED), model(STRONG)),
    );
    const returned = run("init", target, "--yes", "--codex-catalog", complete);
    expect(returned.status, returned.stderr).toBe(0);
    expect(returned.stdout).toContain(
      `Codex fallback: reviewer/high returns to its intended model ${STRONG} (high)`,
    );
    expect(agent("reviewer").model).toBe(STRONG);
    expect("routingResolution" in rawManifest()).toBe(false);
  });

  it("init takes same-class candidates from --codex-models arrays", () => {
    const result = run(
      "init",
      target,
      ...codexInit,
      "--codex-models",
      jsonFile("aliases", { strong: [STRONG, "gpt-strong-b"] }),
      "--codex-catalog",
      jsonFile(
        "catalog",
        catalog(model(SMALL), model(BALANCED), model("gpt-strong-b")),
      ),
      "--codex-fallback",
      "degrade",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(agent("reviewer")).toEqual({
      model: "gpt-strong-b",
      effort: "high",
    });
    expect(
      readInstalledManifest(target)?.routing?.codex?.reviewer?.high?.model,
    ).toBe(STRONG);
  });

  it.each(["init", "setup", "apply"])(
    "%s rejects an unknown mode before doing anything",
    (command) => {
      const result = run(
        command,
        ...(command === "init"
          ? [target]
          : command === "apply"
            ? ["--target", target]
            : []),
        "--yes",
        "--harness",
        "codex",
        "--codex-fallback",
        "omit",
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("valid values: stop, degrade");
      expect(readdirSync(target)).toEqual([]);
      expect(existsSync(home)).toBe(false);
    },
  );

  it.each(["init", "setup", "apply"])(
    "%s rejects a --codex-models list that names a model twice before doing anything",
    (command) => {
      const result = run(
        command,
        ...(command === "init"
          ? [target]
          : command === "apply"
            ? ["--target", target]
            : []),
        "--yes",
        "--harness",
        "codex",
        "--codex-models",
        jsonFile("twice", { balanced: [BALANCED, "gpt-x", "gpt-x"] }),
      );
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('lists "gpt-x" more than once');
      expect(readdirSync(target)).toEqual([]);
      expect(existsSync(home)).toBe(false);
    },
  );

  describe("alias maps that name one model for several classes", () => {
    const A = "gpt-acct-a";
    const B = "gpt-acct-b";
    const leaves = (dir: string) => ({
      small: agent("explorer-low", dir).model,
      balanced: agent("implementer", dir).model,
      strong: agent("reviewer", dir).model,
    });

    it.each([
      [
        "balanced and strong share a model",
        { small: A, balanced: B, strong: B },
        { small: A, balanced: B, strong: B },
      ],
      [
        "small and balanced share a model",
        { small: A, balanced: A, strong: B },
        { small: A, balanced: A, strong: B },
      ],
      [
        "one model for every class",
        { small: A, balanced: A, strong: A },
        { small: A, balanced: A, strong: A },
      ],
      [
        "a sparse map naming the bundled small model as balanced",
        { balanced: SMALL },
        { small: SMALL, balanced: SMALL, strong: STRONG },
      ],
    ])(
      "init, setup and apply accept %s, with and without a catalog that offers the models",
      (_name, aliases, models) => {
        const file = jsonFile("aliases", aliases);
        const offered = jsonFile(
          "offered",
          catalog(
            ...[...new Set(Object.values(models))].map((id) => model(id)),
          ),
        );
        const variants = [[], ["--codex-catalog", offered]];
        const fresh = (name: string) => {
          const dir = join(directory, name);
          mkdirSync(dir);
          return dir;
        };

        for (const [index, withCatalog] of variants.entries()) {
          const dir = fresh(`init-${index}`);
          const result = run(
            "init",
            dir,
            ...codexInit,
            "--codex-models",
            file,
            ...withCatalog,
          );
          expect(result.status, result.stderr).toBe(0);
          expect(leaves(dir)).toEqual(models);
          expect("routingResolution" in rawManifest(dir)).toBe(false);
          expect(result.stdout).not.toContain("Codex fallback:");
        }

        for (const [index, withCatalog] of variants.entries()) {
          home = join(directory, `operator-setup-${index}`);
          const result = run(
            "setup",
            ...codexInit,
            "--codex-models",
            file,
            ...withCatalog,
          );
          expect(result.status, result.stderr).toBe(0);
          expect(result.stderr).not.toContain("Codex fallback:");
          const stored = JSON.parse(
            readFileSync(join(home, "manifest.json"), "utf8"),
          );
          const codex = stored.defaults.routing.codex;
          expect({
            small: codex.explorer.low.model,
            balanced: codex.implementer.medium.model,
            strong: codex.reviewer.high.model,
          }).toEqual(models);
          expect(JSON.stringify(stored)).not.toContain("routingResolution");
        }

        home = join(directory, "operator-apply");
        expect(run("setup", ...codexInit).status).toBe(0);
        for (const [index, withCatalog] of variants.entries()) {
          const dir = fresh(`apply-${index}`);
          const result = run(
            "apply",
            "--target",
            dir,
            "--yes",
            "--codex-models",
            file,
            ...withCatalog,
          );
          expect(result.status, result.stderr).toBe(0);
          expect(leaves(dir)).toEqual(models);
          expect("routingResolution" in rawManifest(dir)).toBe(false);
          expect(result.stdout).not.toContain("Codex fallback:");
        }
      },
      120_000,
    );
  });

  it("setup stops by default and, with degrade, stores the intended routing without a resolution", () => {
    const lacking = jsonFile("lacking", lacksStrong);
    const setup = ["setup", "--yes", "--harness", "codex", "--tiers"];
    const stopped = run(...setup, "--codex-catalog", lacking);
    expect(stopped.status).toBe(2);
    expect(stopped.stderr).toContain(
      `  advisor/high: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]`,
    );
    expect(existsSync(join(home, "manifest.json"))).toBe(false);

    const saved = run(
      ...setup,
      "--codex-catalog",
      lacking,
      "--codex-fallback",
      "degrade",
    );
    expect(saved.status, saved.stderr).toBe(0);
    expect(saved.stderr).toContain(
      `Warning: Codex fallback: advisor/high: ${STRONG} (high) -> ${BALANCED} (high) [lower-class]. The stored defaults keep the intended model ${STRONG}; an install substitutes ${BALANCED} only with a catalog and --codex-fallback degrade.`,
    );
    const stored = JSON.parse(
      readFileSync(join(home, "manifest.json"), "utf8"),
    );
    expect(stored.defaults.routing).toEqual(defaultCodexRouting());
    expect(JSON.stringify(stored)).not.toContain("routingResolution");

    const blocked = run(
      ...setup,
      "--codex-catalog",
      jsonFile("small-only", catalog(model(SMALL))),
      "--codex-fallback",
      "degrade",
    );
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain("have no substitute");
  });

  it("setup with --codex-models names the condition, and an apply without the file chooses from the bundled lists", () => {
    const lists = jsonFile("lists", {
      balanced: [BALANCED, "gpt-bal-b"],
      strong: [STRONG, "gpt-strong-b"],
    });
    const offered = jsonFile(
      "offered",
      catalog(model(SMALL), model("gpt-bal-b"), model("gpt-strong-b")),
    );
    const saved = run(
      "setup",
      "--yes",
      "--harness",
      "codex",
      "--tiers",
      "--codex-models",
      lists,
      "--codex-catalog",
      offered,
      "--codex-fallback",
      "degrade",
    );
    expect(saved.status, saved.stderr).toBe(0);
    expect(saved.stderr).toContain(
      `Codex fallback: advisor/high: ${STRONG} (high) -> gpt-strong-b (high) [class-candidate]. The stored defaults keep the intended model ${STRONG}; an install substitutes gpt-strong-b only with a catalog, --codex-fallback degrade and the same --codex-models file.`,
    );

    // The same catalog without the file: the bundled lists have no substitute
    // for the strong leaves, and the apply prints its own table.
    const applied = run(
      "apply",
      "--target",
      target,
      "--yes",
      "--codex-catalog",
      offered,
      "--codex-fallback",
      "degrade",
    );
    expect(applied.status).toBe(2);
    expect(applied.stderr).toContain(
      "--codex-fallback degrade cannot proceed:",
    );
    expect(applied.stderr).toContain(
      `  advisor/high: ${STRONG} (high) -> no substitute:`,
    );
    expect(readdirSync(target)).toEqual([]);
  });

  it("apply degrades a target, doctor reports it clean, and apply --sync keeps the record", () => {
    expect(run("setup", "--yes", "--harness", "codex", "--tiers").status).toBe(
      0,
    );
    const lacking = jsonFile("lacking", lacksStrong);
    const stopped = run(
      "apply",
      "--target",
      target,
      "--yes",
      "--codex-catalog",
      lacking,
    );
    expect(stopped.status).toBe(2);
    expect(stderrLines(stopped.stderr)).toEqual(STOP_TABLE);
    expect(readdirSync(target)).toEqual([]);

    const applied = run(
      "apply",
      "--target",
      target,
      "--yes",
      "--codex-catalog",
      lacking,
      "--codex-fallback",
      "degrade",
    );
    expect(applied.status, applied.stderr).toBe(0);
    expect(agent("advisor-xhigh")).toEqual({
      model: BALANCED,
      effort: "xhigh",
    });

    // The comparison with the operator defaults uses the intended routing,
    // and the ledger holds the hashes of the rendered files.
    const report = runDoctor(home, {});
    expect(report.targets[0]).toMatchObject({
      status: "clean",
      driftFiles: null,
      divergence: { profile: false, tiers: false, models: false },
    });
    expect(report.targets[0].divergence?.routing).toBeUndefined();
    const operator = readFileSync(join(home, "manifest.json"), "utf8");
    expect(operator).not.toContain("routingResolution");

    const before = snapshot();
    const synced = run("apply", "--target", target, "--yes", "--sync");
    expect(synced.status, synced.stderr).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(synced.stdout).toContain(
      "advisor/xhigh keeps the recorded substitute",
    );
  });
});
