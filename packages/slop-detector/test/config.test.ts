import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig, loadConfig, mergeConfig } from "../src/config.js";
import { checkPath, checkText } from "../src/engine.js";
import { allPacks } from "../src/packs/registry.js";

describe("config", () => {
  it("default config enables agent-tics + prose-slop", () => {
    const cfg = defaultConfig();
    expect(cfg.packs["agent-tics"]).toBe(true);
    expect(cfg.packs["prose-slop"]).toBe(true);
    expect(cfg.packs["comment-slop"]).toBe(false);
  });

  it("config can disable an entire pack", () => {
    const cfg = mergeConfig({ packs: { "prose-slop": false } });
    const v = checkText("seamless — cutting-edge.", "x.md", {
      packs: allPacks,
      config: cfg,
    });
    expect(v.filter((x) => x.pack === "prose-slop")).toHaveLength(0);
  });

  it("config can promote a rule from warn to block", () => {
    const cfg = mergeConfig({
      rules: { "prose-slop/em-dash": { severity: "block" } },
    });
    const v = checkText("hi — there", "x.md", { packs: allPacks, config: cfg });
    const m = v.find((x) => x.ruleId === "prose-slop/em-dash");
    expect(m?.severity).toBe("block");
  });

  it("config can disable a single rule via override", () => {
    const cfg = mergeConfig({
      rules: { "prose-slop/em-dash": { enabled: false } },
    });
    const v = checkText("hi — there seamless", "x.md", {
      packs: allPacks,
      config: cfg,
    });
    expect(v.find((x) => x.ruleId === "prose-slop/em-dash")).toBeUndefined();
    expect(
      v.find((x) => x.ruleId === "prose-slop/marketing-adjectives"),
    ).toBeDefined();
  });

  it("config can enable an off-by-default rule", () => {
    const cfg = mergeConfig({
      rules: { "prose-slop/redundant-note": { enabled: true } },
    });
    const v = checkText("Note: hello", "x.md", {
      packs: allPacks,
      config: cfg,
    });
    expect(
      v.find((x) => x.ruleId === "prose-slop/redundant-note"),
    ).toBeDefined();
  });

  it("loadConfig parses a YAML file", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `packs:\n  prose-slop: false\nrules:\n  agent-tics/stray-result-tag:\n    severity: warn\n`,
    );
    const cfg = loadConfig(file);
    expect(cfg.packs["prose-slop"]).toBe(false);
    expect(cfg.ruleOverrides["agent-tics/stray-result-tag"].severity).toBe(
      "warn",
    );
  });

  // A config the YAML parser rejects keeps the parser's own error, not the
  // refusal of a parse that ran out of time or failed some other way.
  it.each([
    ["a syntax error", "packs: [\n", "YAMLParseError", /Flow sequence/],
    [
      "an alias with no anchor",
      "packs: *nope\n",
      "ReferenceError",
      /Unresolved alias/,
    ],
  ])("loadConfig throws the parser's error for %s", (_name, text, name, re) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, text);
    let thrown: unknown;
    try {
      loadConfig(file);
    } catch (err) {
      thrown = err;
    }
    expect((thrown as Error).name).toBe(name);
    expect((thrown as Error).message).toMatch(re);
    expect((thrown as Error).message).not.toContain("parse bound");
  });

  // The parser's own warnings about a config file reach stderr as one
  // sanitized line naming the file. The default warning printer writes them
  // with the offending line of the file quoted below them, raw, which put a
  // line the GitHub runner reads as a workflow command into the job log; the
  // warning is still said either way. The file then loads when every key in it
  // is one this tool knows, and is refused when it is not (see the unknown-key
  // rows below), but the warning above that verdict is already written.
  const MANY_BAD_TAGS = Array.from(
    { length: 40 },
    (_, i) => `  - !tag${i} "v${i}"`,
  ).join("\n");

  it.each([
    [
      "an unresolved tag on a value that opens with the :: command form",
      `ignorePaths:\n  - "**/x/**"\n  - !foo "::error::hi"\n`,
      "Unresolved tag: !foo",
      1,
      true,
    ],
    [
      "a key whose value is a collection, quoted into the warning",
      `ignorePaths:\n  - "**/x/**"\n? [ ::k::1, "##[warn]" ]\n: v\n`,
      "Keys with collection values will be stringified",
      1,
      false,
    ],
    [
      "40 unresolved tags, of which the first five are named",
      `ignorePaths:\n  - "**/x/**"\n${MANY_BAD_TAGS}\n`,
      "further warning(s) not shown",
      6,
      true,
    ],
    ["nothing to warn about", `ignorePaths:\n  - "**/x/**"\n`, "", 0, true],
  ])(
    "loadConfig says the parser warning for %s as one escaped line",
    (_name, text, shown, lineCount, loads) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
      const file = path.join(tmp, "slop.config.yml");
      fs.writeFileSync(file, text);
      const writes: string[] = [];
      const spy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((chunk) => {
          writes.push(String(chunk));
          return true;
        });
      let cfg: ReturnType<typeof loadConfig> | undefined;
      let thrown: unknown;
      try {
        cfg = loadConfig(file);
      } catch (err) {
        thrown = err;
      } finally {
        spy.mockRestore();
      }
      const stderr = writes.join("");
      const stderrLines = stderr === "" ? [] : stderr.trimEnd().split("\n");
      if (loads) {
        expect(thrown).toBeUndefined();
        expect(cfg?.ignorePaths).toContain("**/x/**");
      } else {
        // A collection is never a key of this file's schema, so the config is
        // refused as well, and the refusal names it: the warning above is
        // unaffected, and the file is not loaded.
        expect((thrown as Error).message).toMatch(/unknown key "/);
        expect(cfg).toBeUndefined();
      }
      expect(stderrLines).toHaveLength(lineCount);
      if (lineCount === 0) return;
      expect(stderr).toContain(
        `slop-detector: warning: ${file}: the YAML parser: `,
      );
      expect(stderr).toContain(shown);
      expect(stderr).not.toMatch(
        /^[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*::/m,
      );
      expect(stderr).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      // The parser's excerpt of the file, the line and the caret under it, is
      // left out: it is what carries the scanned text raw, and it is what the
      // warning would otherwise put at the start of a line.
      expect(stderr).not.toContain("^^");
      // Nor the colon that led into it.
      expect(stderr).not.toMatch(/:$/m);
      expect(stderr).not.toContain("##[");
      expect(stderr).not.toContain('!foo "::error::hi"');
    },
  );

  // A parse error is still the parser's own error, thrown for the caller to
  // report as its error line; nothing is said about it on stderr here.
  it("loadConfig throws a parse error of the parser without a warning line", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `ignorePaths:\n  - "**/x/**"\n::error::hi: [\n`);
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });
    let thrown: unknown;
    try {
      loadConfig(file);
    } catch (err) {
      thrown = err;
    } finally {
      spy.mockRestore();
    }
    expect((thrown as Error).name).toBe("YAMLParseError");
    expect(writes).toEqual([]);
  });

  it("loadConfig accepts a scan-root-relative entrypointGlobs pattern", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `entrypointGlobs:\n  - "src/index.ts"\n`);
    const cfg = loadConfig(file);
    expect(cfg.entrypointGlobs).toEqual(["src/index.ts"]);
  });

  it("loadConfig rejects an entrypointGlobs pattern with a leading slash", () => {
    // entrypointGlobs is matched against a path already made relative to
    // the scan root — a leading "/" can never match, so it's always a
    // misconfiguration (someone assuming absolute-path matching), not a
    // valid pattern. Reject it at parse time instead of silently matching
    // nothing.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `entrypointGlobs:\n  - "/src/index.ts"\n`);
    expect(() => loadConfig(file)).toThrow(/entrypointGlobs/);
  });

  it("defaultConfig and mergeConfig default placement to empty arrays", () => {
    expect(defaultConfig().placement).toEqual({
      markers: [],
      instructionGlobs: [],
      allow: [],
    });
    expect(mergeConfig({}).placement).toEqual({
      markers: [],
      instructionGlobs: [],
      allow: [],
    });
  });

  it("mergeConfig parses a placement block", () => {
    const cfg = mergeConfig({
      placement: {
        markers: ["example-org"],
        instructionGlobs: ["**/PLAYBOOK.md"],
        allow: ["github\\.com/example-org/"],
      },
    });
    expect(cfg.placement).toEqual({
      markers: ["example-org"],
      instructionGlobs: ["**/PLAYBOOK.md"],
      allow: ["github\\.com/example-org/"],
    });
  });

  it("loadConfig rejects an unknown pack name under packs:", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `packs:\n  ui-slp: true\n`);
    expect(() => loadConfig(file)).toThrow(/ui-slp/);
  });

  it("loadConfig names every valid pack id when a pack id is unknown", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `packs:\n  ui-slp: true\n`);
    let message = "";
    try {
      loadConfig(file);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("ui-slp");
    expect(message).toContain("packs");
    const ids = Object.keys(defaultConfig().packs);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(message).toContain(id);
  });

  it("loadConfig names every unknown pack id when several are given", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `packs:\n  ui-slp: true\n  prose-slp: false\n`);
    let message = "";
    try {
      loadConfig(file);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("ui-slp");
    expect(message).toContain("prose-slp");
    for (const id of Object.keys(defaultConfig().packs)) {
      expect(message).toContain(id);
    }
  });

  it("loadConfig accepts every known pack id with true or false", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    const ids = Object.keys(defaultConfig().packs);
    fs.writeFileSync(
      file,
      "packs:\n" + ids.map((id, i) => `  ${id}: ${i % 2 === 0}\n`).join(""),
    );
    const cfg = loadConfig(file);
    ids.forEach((id, i) => {
      expect((cfg.packs as Record<string, boolean>)[id]).toBe(i % 2 === 0);
    });
  });

  it("loadConfig accepts a partial packs map (omitted keys keep their defaults)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `packs:\n  prose-slop: false\n`);
    const cfg = loadConfig(file);
    expect(cfg.packs["prose-slop"]).toBe(false);
    expect(cfg.packs["agent-tics"]).toBe(true);
    expect(cfg.packs["workflow-slop"]).toBe(false);
  });

  it("loadConfig accepts an empty packs map", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `packs: {}\n`);
    const cfg = loadConfig(file);
    expect(cfg.packs["agent-tics"]).toBe(true);
    expect(cfg.packs["prose-slop"]).toBe(true);
  });

  // A key this tool does not know is a setting the operator believes they made
  // and which changes nothing, so every level of the file refuses it: the top
  // level, each of the three pack blocks, one entry of the one block that is a
  // list, and the per-rule override block. The refusal names the key, says
  // where it sits, and lists the keys that do belong there.
  const refusals: Array<[string, string, string[]]> = [
    [
      "a key at the top level",
      `ignorePaths:\n  - "docs/**"\nnovel: 1\n`,
      [
        'unknown key "novel" at the top level of the config file',
        "valid keys: packs, rules, ignorePaths, treatAsProse, treatAsCode, corpus, entrypointGlobs, placement, workflow, review",
      ],
    ],
    [
      "two keys at the top level",
      `novel: 1\nnoveler: 2\n`,
      ['unknown keys "novel", "noveler" at the top level of the config file'],
    ],
    [
      "a key under placement",
      `placement:\n  markerss:\n    - example\n`,
      [
        'unknown key "markerss" in placement',
        "(valid keys: markers, instructionGlobs, allow)",
      ],
    ],
    [
      "a key under workflow",
      `workflow:\n  allowExpression:\n    - matrix.node\n`,
      [
        'unknown key "allowExpression" in workflow',
        "(valid keys: allowExpressions, node20Majors, node20MajorsIgnore, auditGateTemplates, executedActionInputs)",
      ],
    ],
    [
      "a key under review",
      `review:\n  allowPath:\n    - docs/**\n`,
      ['unknown key "allowPath" in review', "(valid keys: allow, allowPaths)"],
    ],
    [
      "a key inside one workflow.auditGateTemplates entry",
      `workflow:\n  auditGateTemplates:\n    - name: canonical\n      sha265: abc\n`,
      [
        'unknown key "sha265" in workflow.auditGateTemplates[0]',
        "(valid keys: name, sha256, statements)",
      ],
    ],
    [
      "a key inside one rules entry",
      `rules:\n  prose-slop/em-dash:\n    sev: block\n`,
      [
        'unknown key "sev" in rules."prose-slop/em-dash"',
        "(valid keys: severity, enabled)",
      ],
    ],
    [
      "a rule id this tool does not know",
      `rules:\n  prose-slop/em-dsh:\n    severity: block\n`,
      [
        'unknown rule id "prose-slop/em-dsh"',
        'run "slop-detector list-rules" to list every valid rule id',
      ],
    ],
    [
      "a rule id of a pack this tool does not know",
      `rules:\n  my-pack/my-rule:\n    severity: block\n`,
      ['unknown rule id "my-pack/my-rule"'],
    ],
    [
      "two unknown rule ids",
      `rules:\n  prose-slop/em-dsh: {}\n  prose-slop/hedging-openr: {}\n`,
      ['unknown rule ids "prose-slop/em-dsh", "prose-slop/hedging-openr"'],
    ],
    [
      "`__proto__` as a rule id",
      `rules:\n  __proto__:\n    severity: block\n`,
      ['unknown rule id "__proto__"'],
    ],
    [
      "`__proto__` as a pack id",
      `packs:\n  __proto__: true\n`,
      ['Unknown pack id "__proto__"'],
    ],
  ];

  it.each(refusals)("loadConfig refuses %s", (_label, text, expected) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, text);
    expect(() => loadConfig(file)).toThrow(/Invalid config at /);
    let message = "";
    try {
      loadConfig(file);
    } catch (err) {
      message = (err as Error).message;
    }
    for (const part of expected) expect(message).toContain(part);
    // One line, naming the file: every caller of `loadConfig` prints the
    // message as one line (stderr, an annotation, a tool result).
    expect(message.split("\n")).toHaveLength(1);
  });

  it("loadConfig names the first five problems and counts the rest", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `ignorePaths: [1, 2, 3, 4, 5, 6, 7]\n`);
    let message = "";
    try {
      loadConfig(file);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("ignorePaths[4]:");
    expect(message).not.toContain("ignorePaths[5]");
    expect(message).toMatch(/; and 2 more issues$/);
  });

  it("loadConfig accepts every key the refusal message lists", () => {
    // The guard against a refusal message that names a key the schema does
    // not actually take, and against strictness reaching one level too deep:
    // this file uses every listed key and loads.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      [
        "packs:",
        "  prose-slop: true",
        "rules:",
        "  prose-slop/em-dash:",
        "    severity: block",
        "    enabled: true",
        "ignorePaths:",
        '  - "docs/**"',
        "treatAsProse: []",
        "treatAsCode: []",
        "corpus: true",
        "entrypointGlobs: []",
        "placement:",
        "  markers: []",
        "  instructionGlobs: []",
        "  allow: []",
        "workflow:",
        "  allowExpressions: []",
        "  node20Majors: []",
        "  node20MajorsIgnore: []",
        "  auditGateTemplates:",
        "    - name: canonical",
        `      sha256: ${"b".repeat(64)}`,
        "  executedActionInputs: []",
        "review:",
        "  allow: []",
        "  allowPaths: []",
        "",
      ].join("\n"),
    );
    expect(() => loadConfig(file)).not.toThrow();
  });

  it("mergeConfig validates nothing, so a library caller's own packs pass", () => {
    // `loadConfig` refuses the rule id above because it is the loader of a
    // config file for this tool's own registry; a library caller that passes a
    // `ConfigFile` it built itself may carry rule packs of its own, and
    // `mergeConfig` must not second-guess those ids.
    const cfg = mergeConfig({
      rules: { "my-pack/my-rule": { severity: "block", enabled: true } },
    });
    expect(cfg.ruleOverrides["my-pack/my-rule"]).toEqual({
      severity: "block",
      enabled: true,
    });
  });

  it("loadConfig rejects a packs value that is not a boolean", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `packs:\n  prose-slop: nope\n`);
    expect(() => loadConfig(file)).toThrow(/expected boolean/);
  });

  it("loadConfig rejects a node20Majors entry that is not owner/repo@vN", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  node20Majors:\n    - "actions/checkout"\n`,
    );
    expect(() => loadConfig(file)).toThrow(/owner\/repo@vN/);
  });

  it("loadConfig reports the exact invalid-regex message for placement.markers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `placement:\n  markers:\n    - "("\n`);
    // One readable line naming the entry the refusal is about, not a dump of
    // the issue list (whose JSON would have escaped the quotes here).
    expect(() => loadConfig(file)).toThrow(
      'placement.markers[0]: Invalid regular expression in placement config: "("',
    );
  });

  it("loadConfig rejects an invalid regex in placement.markers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `placement:\n  markers:\n    - "("\n`);
    expect(() => loadConfig(file)).toThrow(/Invalid regular expression/);
  });

  it("loadConfig rejects an invalid regex in placement.allow", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `placement:\n  allow:\n    - "["\n`);
    expect(() => loadConfig(file)).toThrow(/Invalid regular expression/);
  });

  it("loadConfig omitting placement entirely yields [] defaults", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `packs:\n  prose-slop: false\n`);
    const cfg = loadConfig(file);
    expect(cfg.placement).toEqual({
      markers: [],
      instructionGlobs: [],
      allow: [],
    });
  });

  it("loadConfig rejects a placement.markers pattern that matches the empty string", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `placement:\n  markers:\n    - "a*"\n`);
    expect(() => loadConfig(file)).toThrow(/matches the empty string/);
  });

  it("loadConfig rejects a placement.allow pattern that matches the empty string", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `placement:\n  allow:\n    - ".*"\n`);
    expect(() => loadConfig(file)).toThrow(/matches the empty string/);
  });

  it("loadConfig rejects a placement.instructionGlobs pattern with a leading slash", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `placement:\n  instructionGlobs:\n    - "/SKILL.md"\n`,
    );
    expect(() => loadConfig(file)).toThrow(/instructionGlobs/);
  });

  it("mergeConfig normalizes a leading './' in placement.instructionGlobs", () => {
    const cfg = mergeConfig({
      placement: { instructionGlobs: ["./sub/**/*.md"] },
    });
    expect(cfg.placement?.instructionGlobs).toEqual(["sub/**/*.md"]);
  });

  it("loadConfig rejects a review.allowPaths pattern with a leading slash", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `review:\n  allowPaths:\n    - "/CHANGELOG.md"\n`);
    expect(() => loadConfig(file)).toThrow(/allowPaths/);
  });

  it("mergeConfig normalizes a leading './' in review.allowPaths", () => {
    const cfg = mergeConfig({
      review: { allowPaths: ["./sub/CHANGELOG.md"] },
    });
    expect(cfg.review?.allowPaths).toEqual(["sub/CHANGELOG.md"]);
  });

  it("loadConfig rejects a workflow.allowExpressions entry that still carries the \\${{ }} wrapper", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  allowExpressions:\n    - "\${{ matrix.node }}"\n`,
    );
    expect(() => loadConfig(file)).toThrow(/bare expression body only/);
  });

  it("loadConfig accepts a bare workflow.allowExpressions entry", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  allowExpressions:\n    - "matrix.node"\n`,
    );
    const cfg = loadConfig(file);
    expect(cfg.workflow?.allowExpressions).toEqual(["matrix.node"]);
  });

  it("workflow.auditGateTemplates defaults to [] (the package ships no org template)", () => {
    expect(defaultConfig().workflow?.auditGateTemplates).toEqual([]);
    expect(mergeConfig({}).workflow?.auditGateTemplates).toEqual([]);
  });

  it("loadConfig accepts a workflow.auditGateTemplates entry with a sha256", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    const sha = "a".repeat(64);
    fs.writeFileSync(
      file,
      `workflow:\n  auditGateTemplates:\n    - name: canonical\n      sha256: ${sha}\n`,
    );
    expect(loadConfig(file).workflow?.auditGateTemplates).toEqual([
      { name: "canonical", sha256: sha },
    ]);
  });

  it("loadConfig rejects a workflow.auditGateTemplates entry with neither sha256 nor statements", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  auditGateTemplates:\n    - name: canonical\n`,
    );
    expect(() => loadConfig(file)).toThrow(
      /entries carry exactly one of .*got neither for "canonical"/,
    );
  });

  it("loadConfig rejects a workflow.auditGateTemplates entry carrying both", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  auditGateTemplates:\n    - name: canonical\n      sha256: ${"b".repeat(64)}\n      statements: ["set +e"]\n`,
    );
    expect(() => loadConfig(file)).toThrow(
      /entries carry exactly one of .*got both for "canonical"/,
    );
  });

  it("loadConfig rejects a workflow.auditGateTemplates sha256 that is not a 64-char hex digest", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  auditGateTemplates:\n    - name: canonical\n      sha256: deadbeef\n`,
    );
    expect(() => loadConfig(file)).toThrow(/64-character hex sha256 digest/);
  });

  it("workflow.executedActionInputs defaults to []", () => {
    expect(defaultConfig().workflow?.executedActionInputs).toEqual([]);
    expect(mergeConfig({}).workflow?.executedActionInputs).toEqual([]);
  });

  it("loadConfig accepts a bare workflow.executedActionInputs entry", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  executedActionInputs:\n    - "acme/run-code:code"\n`,
    );
    const cfg = loadConfig(file);
    expect(cfg.workflow?.executedActionInputs).toEqual(["acme/run-code:code"]);
  });

  it("loadConfig rejects a workflow.executedActionInputs entry carrying an @ref (matching is ref-independent)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  executedActionInputs:\n    - "acme/run-code@v1:code"\n`,
    );
    expect(() => loadConfig(file)).toThrow(/ref-independent/);
  });

  it("loadConfig rejects a workflow.executedActionInputs entry with no owner/repo separator", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  executedActionInputs:\n    - "run-code:code"\n`,
    );
    expect(() => loadConfig(file)).toThrow(/owner\/repo:input/);
  });

  it("loadConfig rejects a workflow.executedActionInputs entry with no input name", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  executedActionInputs:\n    - "acme/run-code"\n`,
    );
    expect(() => loadConfig(file)).toThrow(/owner\/repo:input/);
  });

  it("loadConfig rejects a workflow.executedActionInputs entry whose input name carries a colon (the first colon after owner/repo is the separator, so a colon can never be part of the input name)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  executedActionInputs:\n    - "acme/run-code:my:input"\n`,
    );
    expect(() => loadConfig(file)).toThrow(
      /the input name cannot itself contain a colon/,
    );
  });

  it("loadConfig rejects a workflow.executedActionInputs entry whose input name carries a literal space (written as an underscore instead)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `workflow:\n  executedActionInputs:\n    - "acme/run-code:my input"\n`,
    );
    expect(() => loadConfig(file)).toThrow(/for a literal space/);
  });

  // The pattern-anchor pointer moved out of README.md into
  // docs/configuration.md; these three schemas each report the same
  // "leading /" rejection and must each point at the doc that now holds
  // the "Path pattern anchor" section, not the retired README location.
  it("loadConfig rejects an entrypointGlobs pattern with a leading slash and points at docs/configuration.md's pattern anchor section", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `entrypointGlobs:\n  - "/src/index.ts"\n`);
    expect(() => loadConfig(file)).toThrow(
      /see docs\/configuration\.md.*Path pattern anchor/,
    );
  });

  it("loadConfig rejects a placement.instructionGlobs pattern with a leading slash and points at docs/configuration.md's pattern anchor section", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(
      file,
      `placement:\n  instructionGlobs:\n    - "/AGENTS.md"\n`,
    );
    expect(() => loadConfig(file)).toThrow(
      /see docs\/configuration\.md.*Path pattern anchor/,
    );
  });

  it("loadConfig rejects a review.allowPaths pattern with a leading slash and points at docs/configuration.md's pattern anchor section", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-"));
    const file = path.join(tmp, "slop.config.yml");
    fs.writeFileSync(file, `review:\n  allowPaths:\n    - "/test/**"\n`);
    expect(() => loadConfig(file)).toThrow(
      /see docs\/configuration\.md.*Path pattern anchor/,
    );
  });

  it("default ignores name the pnpm and bun lockfiles", () => {
    expect(defaultConfig().ignorePaths).toContain("**/pnpm-lock.yaml");
    expect(defaultConfig().ignorePaths).toContain("**/bun.lockb");
  });

  it("a directory scan skips pnpm-lock.yaml and bun.lockb but reports the same slop in another YAML file", () => {
    // The fixture carries two default-pack tells: an escaped em-dash
    // (prose-slop/em-dash: a `.lockb` name has no entry in the extension
    // tables, so an unignored `bun.lockb` would be scanned as prose and
    // flagged) and a `</result>` tag (agent-tics/stray-result-tag applies
    // to every text kind, so the `.yaml` code kind of `pnpm-lock.yaml`
    // would flag it too). `other.yaml` is the positive control: the same
    // text in a non-ignored name must still be reported, proving the two
    // lockfile names are skipped by the ignore, not by file-kind routing.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-lockfile-"));
    const flagged = "# lockfile \\u2014 seamless </result>\n";
    for (const name of ["pnpm-lock.yaml", "bun.lockb", "other.yaml"]) {
      fs.writeFileSync(path.join(tmp, name), flagged);
    }
    try {
      const summary = checkPath(tmp, {
        packs: allPacks,
        config: defaultConfig(),
      });
      expect(summary.filesScanned).toBe(1);
      expect(summary.violations).toHaveLength(1);
      expect(summary.violations[0].path).toContain("other.yaml");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
