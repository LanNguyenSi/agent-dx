// No existing test covers the per-file size limit: the read in `_checkFiles`
// and the corpus read in `buildCorpus`, the `binary` skip, the size warning
// and the silence of the cross-file rules that a left-out file forces. Everything
// here is driven through the public `checkFiles`/`buildCorpus` entry points,
// with `loadConfig` (public config API) for the config read.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { checkFiles, buildCorpus } from "../src/engine.js";
import { defaultConfig, loadConfig, mergeConfig } from "../src/config.js";
import { allPacks, packsByFilter } from "../src/packs/registry.js";
import { codeSlopPack } from "../src/packs/code-slop.js";
import { MAX_FILE_BYTES } from "../src/util/bounded-read.js";
import { ensureBuilt } from "./built-cli.js";
import type { ResolvedConfig } from "../src/types.js";

// A buffer just over the limit; its content never matters because an
// oversized file is never read or scanned.
const OVER = Buffer.alloc(MAX_FILE_BYTES + 4096, 0x61);
// A buffer of exactly the limit; a file this size is read, not skipped.
const EXACT = Buffer.alloc(MAX_FILE_BYTES, 0x61);

function codeConfig(ruleId?: string): ResolvedConfig {
  return mergeConfig({
    packs: { "code-slop": true },
    ...(ruleId ? { rules: { [ruleId]: { enabled: true } } } : {}),
  });
}

describe("scan size limit (bounded reads of repository files)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "slop-size-limit-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // An oversized file is not scanned, yields one warning naming the
  // file, its size and the limit, and is not counted as scanned.
  // A binary file is never read and draws no size warning, but still
  // counts as scanned; its size is irrelevant.
  describe("checkFiles", () => {
    const cases: Array<{
      name: string;
      file: string; // name to write
      content: Buffer | string;
      expectWarn: boolean;
      scanned: number;
      // `notScanned` reason for this one-file list, or null when the field is
      // absent because the file was scanned (the binary and exact cases).
      notScanned: string | null;
    }> = [
      {
        name: "oversized text file is warned about and not scanned",
        file: "big.txt",
        content: OVER,
        expectWarn: true,
        scanned: 0,
        notScanned: "too-large",
      },
      {
        name: "a file of exactly the limit is read and scanned",
        file: "exact.txt",
        content: EXACT,
        expectWarn: false,
        scanned: 1,
        notScanned: null,
      },
      {
        name: "an oversized binary is not read and draws no warning",
        file: "big.png",
        content: OVER,
        expectWarn: false,
        scanned: 1,
        notScanned: null,
      },
    ];
    for (const c of cases) {
      it(c.name, () => {
        const path = join(dir, c.file);
        writeFileSync(path, c.content);
        const summary = checkFiles([path], {
          packs: allPacks,
          config: defaultConfig(),
        });
        const sizeWarnings = (summary.warnings ?? []).filter((w) =>
          w.includes("scan limit"),
        );
        expect(sizeWarnings.length).toBe(c.expectWarn ? 1 : 0);
        expect(summary.filesScanned).toBe(c.scanned);
        // The list this caller handed in is accounted for: the one oversized
        // file is named once, and a scanned file (read or never-opened binary)
        // leaves the field absent (AC9).
        expect(summary.notScanned).toEqual(
          c.notScanned === null ? undefined : [{ path, reason: c.notScanned }],
        );
        if (c.expectWarn) {
          expect(sizeWarnings[0]).toContain(path);
          expect(sizeWarnings[0]).toContain(String(OVER.length));
          expect(sizeWarnings[0]).toContain(String(MAX_FILE_BYTES));
          expect(sizeWarnings[0]).toContain("5 MiB");
        }
      });
    }

    // The corpus and the file loop both meet the file, and a caller can give
    // it twice. The two spellings name one file, by the first spelling handed
    // in (in the warning and in the `notScanned` entry).
    it.each([
      ["absolute", (p: string) => [p]],
      ["relative", (p: string) => [relative(process.cwd(), p)]],
      ["both", (p: string) => [relative(process.cwd(), p), p]],
      ["absolute, twice", (p: string) => [p, p]],
    ])("names an oversized file once: %s path", (_name, spell) => {
      const big = join(dir, "big.ts");
      writeFileSync(big, OVER);
      const small = join(dir, "a.ts");
      writeFileSync(small, "export const x = 1;\n");
      const bigArgs = spell(big);
      const summary = checkFiles([small, ...bigArgs], {
        packs: [codeSlopPack],
        config: codeConfig(),
        corpusEnabled: true,
      });
      const sizeWarnings = (summary.warnings ?? []).filter((w) =>
        w.includes("big.ts"),
      );
      expect(sizeWarnings).toHaveLength(1);
      expect(summary.filesScanned).toBe(1); // only a.ts counted
      // Named once, by the first spelling handed in: a file given twice as
      // `big.txt` and `./big.txt` reads `big.txt`, so the `notScanned` entry
      // and the warning both carry the argument the caller saw first.
      expect(summary.notScanned).toEqual([
        { path: bigArgs[0], reason: "too-large" },
      ]);
      expect(sizeWarnings[0]).toContain(bigArgs[0]);
    });

    it("rethrows a file it cannot read, as the base scan did", () => {
      // `_checkFiles` has no catch around the read; an unreadable file
      // (here, missing) throws out of checkFiles exactly as base did.
      const missing = join(dir, "gone.txt");
      expect(() =>
        checkFiles([missing], {
          packs: allPacks,
          config: defaultConfig(),
        }),
      ).toThrow();
    });
  });

  // When the corpus leaves out an oversized file, `unused-export` must
  // not report an export as unused only because its reference sits in that
  // file. The smallest correct behaviour is to report nothing for an
  // incomplete corpus.
  describe("unused-export with a corpus left incomplete by size", () => {
    let pkgDir: string;
    beforeEach(() => {
      pkgDir = mkdtempSync(join(tmpdir(), "slop-size-corp-"));
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "p" }),
      );
    });
    afterEach(() => {
      rmSync(pkgDir, { recursive: true, force: true });
    });

    function runUnused(): { xFlagged: boolean; yFlagged: boolean } {
      const summary = checkFiles(
        [
          join(pkgDir, "a.ts"),
          join(pkgDir, "consumer.ts"),
          join(pkgDir, "b.ts"),
        ],
        {
          packs: packsByFilter(["code-slop"]),
          config: codeConfig("code-slop/unused-export"),
          corpusEnabled: true,
          scanRoot: pkgDir,
        },
      );
      const flagged = new Set(
        summary.violations
          .filter((v) => v.ruleId === "code-slop/unused-export")
          .map((v) => v.message.match(/`(\w+)`/)?.[1]),
      );
      return { xFlagged: flagged.has("x"), yFlagged: flagged.has("y") };
    }

    it("reports nothing when the only reference to an export sits in a file left out for size", () => {
      // `x` is exported by a.ts and imported ONLY by consumer.ts, which is
      // oversized and so never enters the corpus. Without the guard `x` would
      // look unused. `y` is a genuinely unused export, present to show the
      // whole rule goes quiet for an incomplete corpus.
      writeFileSync(
        join(pkgDir, "a.ts"),
        "export function x() { return 1; }\n",
      );
      writeFileSync(join(pkgDir, "consumer.ts"), OVER);
      writeFileSync(
        join(pkgDir, "b.ts"),
        "export function y() { return 2; }\n",
      );
      const { xFlagged, yFlagged } = runUnused();
      expect(xFlagged).toBe(false); // not a false positive on an unread reference
      expect(yFlagged).toBe(false); // rule suppressed for an incomplete corpus
    });

    it("still reports a genuinely unused export when no file is left out", () => {
      // Control proving the rule is live: consumer.ts is now a small, valid
      // importer of `x`, so `x` is used and `y` is the only unused export.
      writeFileSync(
        join(pkgDir, "a.ts"),
        "export function x() { return 1; }\n",
      );
      writeFileSync(
        join(pkgDir, "consumer.ts"),
        'import { x } from "./a.js";\nexport const z = x;\n',
      );
      writeFileSync(
        join(pkgDir, "b.ts"),
        "export function y() { return 2; }\n",
      );
      const { xFlagged, yFlagged } = runUnused();
      expect(xFlagged).toBe(false); // referenced by a real, read importer
      expect(yFlagged).toBe(true); // still reported when the corpus is complete
    });
  });

  // The second cross-file rule draws the same conclusion from the call count.
  it.each([
    ["a small file holds no second call", "export const z = 1;\n", 1],
    ["the file with the second call may be the one left out", OVER, 0],
  ])("single-callsite-helper: %s", (_name, other, expected) => {
    const files = [join(dir, "a.ts"), join(dir, "other.ts")];
    writeFileSync(
      files[0],
      "function helper() { return 1; }\nexport const v = helper();\n",
    );
    writeFileSync(files[1], other);
    const summary = checkFiles(files, {
      packs: packsByFilter(["code-slop"]),
      config: codeConfig("code-slop/single-callsite-helper"),
      corpusEnabled: true,
      scanRoot: dir,
    });
    const hits = summary.violations.filter(
      (v) => v.ruleId === "code-slop/single-callsite-helper",
    );
    expect(hits).toHaveLength(expected);
  });

  // The other repository-controlled reads go through the bounded reader
  // where their failure path already exists.
  describe("other bounded reads (config, package.json)", () => {
    let r: string;
    beforeEach(() => {
      r = mkdtempSync(join(tmpdir(), "slop-size-other-"));
    });
    afterEach(() => {
      rmSync(r, { recursive: true, force: true });
    });

    it("throws a size error for a config file over the limit", () => {
      const cfg = join(r, "huge.yml");
      writeFileSync(cfg, OVER);
      // Asserts the size limit is what rejects it (not a downstream parse
      // error), so an unbounded read that let it through would differ.
      expect(() => loadConfig(cfg)).toThrow(/read limit/);
    });

    // A device reports size 0 and never ends, like a file that grows while it
    // is read: only the bound on the read itself can stop it.
    // In a child process, because an endless read could not be interrupted here.
    it.skipIf(process.platform === "win32")(
      "stops reading at the limit when the size said less",
      () => {
        ensureBuilt();
        const file = join(r, "a.md");
        writeFileSync(file, "text\n");
        const run = spawnSync(
          process.execPath,
          ["dist/cli.js", "check", file, "--config", "/dev/zero"],
          { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" },
        );
        expect(run.status).toBe(2);
        expect(run.stderr).toMatch(/read limit/);
      },
      240_000,
    );

    // A pipe has no size and no positions, and hands out its content in
    // pieces. The three-byte characters cross every boundary between them.
    // In a child process, because a blocked read could not be interrupted here.
    it.skipIf(process.platform === "win32")(
      "loads a config from a pipe whole, like `--config <(...)`",
      () => {
        const file = join(r, "config.yml");
        const globs = Array.from(
          { length: 300 },
          (_, i) => `${"\u20ac".repeat(300)}${i}`,
        );
        writeFileSync(file, JSON.stringify({ entrypointGlobs: globs }));
        const pipe = join(r, "config.pipe");
        execFileSync("mkfifo", [pipe]);
        ensureBuilt();
        const writer = spawn("sh", ["-c", 'cat "$1" > "$2"', "sh", file, pipe]);
        try {
          const script =
            'import { loadConfig } from "./dist/config.js";' +
            "const config = loadConfig(process.argv[1]);" +
            "process.stdout.write(JSON.stringify(config.entrypointGlobs));";
          const run = spawnSync(
            process.execPath,
            ["--input-type=module", "-e", script, pipe],
            { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" },
          );
          expect(run.stderr).toBe("");
          expect(JSON.parse(run.stdout)).toEqual(globs);
        } finally {
          writer.kill("SIGKILL");
        }
      },
      240_000,
    );

    it("closes every file it opens, read or left out", () => {
      const big = join(r, "big.txt");
      writeFileSync(big, OVER);
      const small = join(r, "a.txt");
      writeFileSync(small, "text\n");
      const open = vi.spyOn(fs, "openSync");
      const close = vi.spyOn(fs, "closeSync");
      try {
        checkFiles([small, big], { packs: allPacks, config: defaultConfig() });
        expect(open.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(close.mock.calls.map(([fd]) => fd)).toEqual(
          open.mock.results.map((result) => result.value),
        );
      } finally {
        open.mockRestore();
        close.mockRestore();
      }
    });

    // `src/index.ts` is an entrypoint only through the package.json above the
    // scanned directory. Padded past the limit, the manifest is not read, so
    // whether the export is public is unknown.
    it.each([
      ["a small manifest", 0],
      ["a manifest over the limit", MAX_FILE_BYTES],
    ])("unused-export and the entrypoints: %s", (_name, pad) => {
      const manifest = join(r, "package.json");
      const pkg = { name: "p", main: "./src/index.ts", pad: "x".repeat(pad) };
      writeFileSync(manifest, JSON.stringify(pkg));
      mkdirSync(join(r, "src"));
      const entry = join(r, "src", "index.ts");
      writeFileSync(entry, "export const x = 1;\n");
      const summary = checkFiles([entry], {
        packs: packsByFilter(["code-slop"]),
        config: codeConfig("code-slop/unused-export"),
        corpusEnabled: true,
      });
      expect(summary.violations).toEqual([]);
      expect(
        (summary.warnings ?? []).filter((w) => w.includes(manifest)),
      ).toHaveLength(pad > 0 ? 1 : 0);
    });

    // An import is undeclared only when every manifest that could declare it
    // was read. `sibling` is declared by a workspace package; `ghost` by none.
    describe("phantom-import and the workspace manifests", () => {
      const own = "packages/app/package.json";
      const sibling = "packages/lib/package.json";
      const workspace = "pnpm-workspace.yaml";
      it.each([
        ["every manifest is read", undefined, ["ghost"]],
        ["the own package.json is over the limit", own, []],
        ["a sibling package.json is over the limit", sibling, []],
        ["pnpm-workspace.yaml is over the limit", workspace, []],
      ])("%s", (_name, padded, expected) => {
        const files: Record<string, string> = {
          [own]: '{"name":"app"}',
          [sibling]: '{"name":"sibling"}',
          [workspace]: 'packages: ["packages/*"]\n',
        };
        mkdirSync(join(r, "packages/app"), { recursive: true });
        mkdirSync(join(r, "packages/lib"), { recursive: true });
        for (const [name, text] of Object.entries(files)) {
          // Trailing blank lines keep the JSON and the YAML valid.
          const pad = name === padded ? "\n".repeat(MAX_FILE_BYTES) : "";
          writeFileSync(join(r, name), text + pad);
        }
        const file = join(r, "packages/app/a.ts");
        writeFileSync(file, 'import "sibling";\nimport "ghost";\n');
        const summary = checkFiles([file], {
          packs: packsByFilter(["code-slop"]),
          config: codeConfig(),
        });
        const named = summary.violations
          .filter((v) => v.ruleId === "code-slop/phantom-import")
          .map((v) => /`([^`]+)`/.exec(v.message)?.[1]);
        expect(named).toEqual(expected);
      });
    });

    // Without a readable version the rule does not judge the marker.
    it.each([
      ["a small manifest", 0, 1],
      ["a manifest over the limit", MAX_FILE_BYTES, 0],
    ])("backcompat-shim-unreleased: %s", (_name, pad, expected) => {
      const pkg = { version: "1.0.0", pad: "x".repeat(pad) };
      writeFileSync(join(r, "package.json"), JSON.stringify(pkg));
      const file = join(r, "a.ts");
      writeFileSync(
        file,
        "/** @deprecated since v2.0.0 */\nexport function legacy() { return 1; }\n",
      );
      const summary = checkFiles([file], {
        packs: packsByFilter(["code-slop"]),
        config: codeConfig("code-slop/backcompat-shim-unreleased"),
      });
      expect(
        summary.violations.filter(
          (v) => v.ruleId === "code-slop/backcompat-shim-unreleased",
        ),
      ).toHaveLength(expected);
    });

    it.each([
      ["a small workflow without it", "name: ci\n", "text\n", 1],
      ["a workflow over the limit may hold it", OVER, "text\n", 0],
      ["another file over the limit cannot hold it", "name: ci\n", OVER, 1],
    ])(
      "unmatched allowExpressions entry: %s",
      (_name, content, other, expected) => {
        mkdirSync(join(r, ".github/workflows"), { recursive: true });
        const file = join(r, ".github/workflows/ci.yml");
        writeFileSync(file, content);
        writeFileSync(join(r, "notes.md"), other);
        const summary = checkFiles([file, join(r, "notes.md")], {
          packs: allPacks,
          config: mergeConfig({
            packs: { "workflow-slop": true },
            workflow: { allowExpressions: ["github.ref_name"] },
          }),
        });
        expect(
          (summary.warnings ?? []).filter((w) =>
            w.includes("allowExpressions"),
          ),
        ).toHaveLength(expected);
      },
    );

    it("skips an unreadable file in buildCorpus without throwing", () => {
      // The corpus pass keeps its "skip a file that cannot be read"
      // behaviour for an unreadable file.
      const missing = join(r, "gone.ts");
      const corpus = buildCorpus([missing], defaultConfig(), r);
      expect(corpus.exportsByFile.size).toBe(0);
    });
  });
});
