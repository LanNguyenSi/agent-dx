import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ledgerFilesOf,
  LEDGER_SCHEMA,
  loadAssets,
  planFiles,
  runInit,
  type InitOptions,
  type Ledger,
} from "../../src/init/index.js";
import { MAX_HASHED_BYTES, installFiles } from "../../src/init/install.js";
import { sha256Hex } from "../../src/init/ledger.js";
import { runBounded } from "../canonical/helpers.js";
import {
  ASSETS,
  expectedPaths,
  HARNESSES,
  PKG_DIR,
  scratch,
  type Harness,
} from "./helpers.js";
import { installOld, type OldVersion } from "./old-releases.js";

const assets = loadAssets(ASSETS);
const current = (harness: Harness): Map<string, string> =>
  new Map(
    planFiles(assets, [harness]).map((f) => [f.segments.join("/"), f.content]),
  );

function ok(result: ReturnType<typeof runInit>) {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.report;
}

const isRoot = process.getuid?.() === 0;
const read = (dir: string, rel: string): string =>
  fs.readFileSync(path.join(dir, rel), "utf8");

/** Every path of `harness` whose text of release `version` is not the current one. */
function changedSince(version: OldVersion, harness: Harness): string[] {
  const old = new Map(
    planFiles(loadAssets(path.join(PKG_DIR, "test/init/history", version)), [
      harness,
    ]).map((f) => [f.segments.join("/"), f.content]),
  );
  return expectedPaths(harness).filter(
    (p) => old.get(p) !== current(harness).get(p),
  );
}

describe.each(HARNESSES)("%s: a file of an earlier release", (harness) => {
  const paths = expectedPaths(harness);

  it("unchanged: the current files are unchanged, ok, and carry no from_version or warning", () => {
    const dir = scratch();
    ok(runInit({ harness, targetDir: dir }));
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report).toMatchObject({ ok: true, status: "unchanged" });
    expect(report.warnings).toBeUndefined();
    for (const t of report.targets)
      expect(t).not.toHaveProperty("from_version");
  });

  it("0.1.0 (and 0.1.1, which rendered the same): every file outdated, from 0.1.0, and nothing written", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", harness);
    const before = paths.map((p) => read(dir, p));
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report.status).toBe("outdated");
    expect(report.ok).toBe(false);
    expect(report.warnings).toBeUndefined();
    expect(report.targets).toEqual(
      paths.map((p) => ({
        path: p,
        harness,
        status: "outdated",
        from_version: "0.1.0",
      })),
    );
    expect(paths.map((p) => read(dir, p))).toEqual(before);
  });

  it.each([
    // from_version names the first release that rendered the text, so the
    // translator of 0.10.0 reports 0.3.0, the release whose text it repeats.
    // The skill of 0.10.0 rewrote its steps, so a 0.10.0 SKILL.md first
    // rendered at 0.10.0; with the skill changed again since, that file is
    // outdated too and reports 0.10.0 rather than the shared 0.3.0. The
    // cold-reader of 0.10.0 repeats the text first rendered at 0.6.0, and so
    // does that of 0.11.0. The translator of 0.13.0 repeats the text of
    // 0.11.0. Only the skill and the cold-reader changed between 0.13.1 and
    // this release, so for a 0.13.1 install the rest are unchanged and the
    // rest column is never read. Columns: release, SKILL.md, cold-reader, the
    // rest.
    ["0.1.2", "0.1.2", "0.1.2", "0.1.2"],
    ["0.10.0", "0.10.0", "0.6.0", "0.3.0"],
    ["0.11.0", "0.11.0", "0.6.0", "0.11.0"],
    ["0.13.0", "0.13.0", "0.13.0", "0.11.0"],
    ["0.13.1", "0.13.1", "0.13.1", "0.13.1"],
  ] as const)(
    "%s: only the files that changed since are outdated, SKILL.md from %s, the cold-reader from %s, the rest from %s",
    (version, skill, coldReader, rest) => {
      const dir = scratch();
      installOld(dir, version, harness);
      const stale = changedSince(version, harness);
      expect(stale.length).toBeGreaterThan(0);
      const report = ok(runInit({ harness, targetDir: dir }));
      expect(report.status).toBe("outdated");
      expect(report.targets).toEqual(
        paths.map((p) =>
          stale.includes(p)
            ? {
                path: p,
                harness,
                status: "outdated",
                from_version: p.endsWith("/SKILL.md")
                  ? skill
                  : p.includes("cold-reader")
                    ? coldReader
                    : rest,
              }
            : { path: p, harness, status: "unchanged" },
        ),
      );
    },
  );

  it("a file of this release among files of an older one is unchanged: each file is looked up on its own", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", harness);
    const kept = paths[0]!;
    fs.writeFileSync(path.join(dir, kept), current(harness).get(kept)!);
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report.status).toBe("outdated");
    expect(report.targets).toEqual(
      paths.map((p) =>
        p === kept
          ? { path: p, harness, status: "unchanged" }
          : { path: p, harness, status: "outdated", from_version: "0.1.0" },
      ),
    );
  });

  it("an old file with an edit is conflicted, with no from_version", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", harness);
    const file = paths[0]!;
    fs.appendFileSync(path.join(dir, file), "\nmine\n");
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report.status).toBe("conflicted");
    expect(report.targets[0]).toEqual({
      path: file,
      harness,
      status: "conflicted",
    });
    expect(report.targets.slice(1).every((t) => t.status === "outdated")).toBe(
      true,
    );
  });

  it("a file of this release with an edit is conflicted", () => {
    const dir = scratch();
    ok(runInit({ harness, targetDir: dir }));
    fs.appendFileSync(path.join(dir, paths[1]!), "\nmine\n");
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report.status).toBe("conflicted");
    expect(report.targets[1]!.status).toBe("conflicted");
  });

  it("the bytes of an old release at another path are conflicted: the lookup is by path", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", harness);
    const [, a, b] = paths as [string, string, string];
    fs.copyFileSync(path.join(dir, a), path.join(dir, b));
    const report = ok(runInit({ harness, targetDir: dir }));
    expect(report.targets.find((t) => t.path === b)).toMatchObject({
      status: "conflicted",
    });
    expect(report.targets.find((t) => t.path === a)).toMatchObject({
      status: "outdated",
    });
  });

  it("--force replaces an outdated file like a conflicted one, and reports written", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", harness);
    const report = ok(runInit({ harness, targetDir: dir, force: true }));
    expect(report).toMatchObject({ ok: true, status: "written" });
    for (const t of report.targets) {
      expect(t).toEqual({ path: t.path, harness, status: "written" });
    }
    for (const [rel, text] of current(harness)) {
      expect(read(dir, rel)).toBe(text);
    }
    expect(ok(runInit({ harness, targetDir: dir })).status).toBe("unchanged");
  });

  it("--force replaces an outdated file even when there is no ledger, with no warning", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", harness);
    const report = ok(
      runInit({
        harness,
        targetDir: dir,
        force: true,
        ledgerFile: path.join(scratch(), "gone.json"),
      }),
    );
    expect(report.status).toBe("written");
    expect(report.warnings).toBeUndefined();
  });
});

describe("when the ledger cannot be used", () => {
  const WARNING = /init ledger \(assets\/init-ledger\.json\)/;

  const cases: [string, () => string | undefined][] = [
    ["missing", () => path.join(scratch(), "gone.json")],
    [
      "not JSON",
      () => {
        const f = path.join(scratch(), "ledger.json");
        fs.writeFileSync(f, "{ broken");
        return f;
      },
    ],
    [
      "of another shape",
      () => {
        const f = path.join(scratch(), "ledger.json");
        fs.writeFileSync(f, JSON.stringify({ schema: LEDGER_SCHEMA }));
        return f;
      },
    ],
    ["a directory", () => scratch()],
  ];

  const matrix = HARNESSES.flatMap((harness) =>
    cases.map(([name, make]) => [harness, name, make] as const),
  );

  it.each(matrix)(
    "%s, ledger %s: a file that differs is conflicted, with one warning",
    (harness, _n, make) => {
      const dir = scratch();
      installOld(dir, "0.1.0", harness);
      const report = ok(
        runInit({ harness, targetDir: dir, ledgerFile: make()! }),
      );
      expect(report.status).toBe("conflicted");
      expect(report.ok).toBe(false);
      expect(report.targets.every((t) => t.status === "conflicted")).toBe(true);
      expect(report.targets.some((t) => "from_version" in t)).toBe(false);
      expect(report.warnings).toHaveLength(1);
      expect(report.warnings![0]).toMatch(WARNING);
    },
  );

  it.skipIf(isRoot)("unreadable: the same", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", "claude");
    const f = path.join(scratch(), "ledger.json");
    fs.writeFileSync(f, "{}");
    fs.chmodSync(f, 0o000);
    const report = ok(
      runInit({ harness: "claude", targetDir: dir, ledgerFile: f }),
    );
    expect(report.status).toBe("conflicted");
    expect(report.warnings).toHaveLength(1);
  });

  it("no differing file, no warning: a fresh tree and a current tree", () => {
    const missing = path.join(scratch(), "gone.json");
    const dir = scratch();
    const first = ok(runInit({ targetDir: dir, ledgerFile: missing }));
    expect(first).toMatchObject({ ok: true, status: "written" });
    expect(first.warnings).toBeUndefined();
    const second = ok(runInit({ targetDir: dir, ledgerFile: missing }));
    expect(second).toMatchObject({ ok: true, status: "unchanged" });
    expect(second.warnings).toBeUndefined();
  });

  it("an unusable ledger does not turn an outdated tree into an error", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", "claude");
    const kept = expectedPaths("claude")[0]!;
    fs.writeFileSync(path.join(dir, kept), current("claude").get(kept)!);
    const report = ok(
      runInit({
        harness: "claude",
        targetDir: dir,
        ledgerFile: path.join(scratch(), "gone.json"),
      }),
    );
    expect(report.status).toBe("conflicted");
    expect(
      report.targets.filter((t) => t.status === "unchanged").length,
    ).toBeGreaterThan(0);
  });
});

describe("the size bound on a file that is hashed", () => {
  const harness: Harness = "claude";
  const rel = expectedPaths(harness)[0]!;

  function ledgerFor(text: string): string {
    const ledger: Ledger = {
      schema: LEDGER_SCHEMA,
      entries: [
        {
          version: "0.0.1",
          files: { claude: { [rel]: sha256Hex(Buffer.from(text, "utf8")) } },
        },
        {
          version: "0.0.2",
          files: ledgerFilesOf(planFiles(assets, [harness])),
        },
      ],
    };
    const f = path.join(scratch(), "ledger.json");
    fs.writeFileSync(f, JSON.stringify(ledger));
    return f;
  }

  function runWith(size: number) {
    const dir = scratch();
    const text = "x".repeat(size);
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
    return ok(
      runInit({
        harness,
        targetDir: dir,
        ledgerFile: ledgerFor(text),
      } satisfies InitOptions),
    );
  }

  it("a file of exactly the bound is hashed", () => {
    expect(runWith(MAX_HASHED_BYTES).targets[0]).toMatchObject({
      status: "outdated",
      from_version: "0.0.1",
    });
  });

  it("a file one byte over the bound is conflicted without being hashed", () => {
    const report = runWith(MAX_HASHED_BYTES + 1);
    expect(report.targets[0]).toEqual({
      path: rel,
      harness,
      status: "conflicted",
    });
    expect(report.warnings).toBeUndefined();
  });

  it.skipIf(isRoot)(
    "an unreadable file of another size is conflicted, the ledger does not make it a refusal",
    () => {
      const dir = scratch();
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "short");
      fs.chmodSync(file, 0o000);
      const report = ok(runInit({ harness, targetDir: dir }));
      expect(report.targets[0]).toMatchObject({ status: "conflicted" });
    },
  );
});

describe("the overall status and ok, one row per mix that changes it", () => {
  /**
   * A tree for `-H all`, one part per harness: files of an old release or of
   * this one, either with a line added to the first file, or none.
   */
  type Part = "old" | "edited-old" | "edited-current" | "absent" | "current";
  function build(parts: Record<Harness, Part>) {
    const dir = scratch();
    for (const harness of HARNESSES) {
      const part = parts[harness];
      if (part === "absent") continue;
      if (part === "current" || part === "edited-current") {
        ok(runInit({ harness, targetDir: dir }));
      } else {
        installOld(dir, "0.1.0", harness);
      }
      if (part === "edited-old" || part === "edited-current") {
        fs.appendFileSync(
          path.join(dir, expectedPaths(harness)[0]!),
          "\nmine\n",
        );
      }
    }
    return ok(runInit({ harness: "all", targetDir: dir }));
  }

  const statuses = (r: ReturnType<typeof build>): Set<string> =>
    new Set(r.targets.map((t) => t.status));

  it("conflicted, outdated and written: conflicted", () => {
    const r = build({ claude: "edited-old", codex: "old", opencode: "absent" });
    expect(statuses(r)).toEqual(new Set(["conflicted", "outdated", "written"]));
    expect(r).toMatchObject({ status: "conflicted", ok: false });
  });
  it("conflicted and unchanged: conflicted", () => {
    const r = build({
      claude: "edited-current",
      codex: "current",
      opencode: "current",
    });
    expect(statuses(r)).toEqual(new Set(["conflicted", "unchanged"]));
    expect(r).toMatchObject({ status: "conflicted", ok: false });
  });
  it("outdated and written: outdated, not ok", () => {
    const r = build({ claude: "old", codex: "absent", opencode: "absent" });
    expect(statuses(r)).toEqual(new Set(["outdated", "written"]));
    expect(r).toMatchObject({ status: "outdated", ok: false });
  });
  it("outdated and unchanged: outdated, not ok", () => {
    const r = build({ claude: "old", codex: "current", opencode: "current" });
    expect(statuses(r)).toEqual(new Set(["outdated", "unchanged"]));
    expect(r).toMatchObject({ status: "outdated", ok: false });
  });
  it("written and unchanged: written, ok", () => {
    const r = build({
      claude: "current",
      codex: "absent",
      opencode: "current",
    });
    expect(statuses(r)).toEqual(new Set(["written", "unchanged"]));
    expect(r).toMatchObject({ status: "written", ok: true });
  });
  it("unchanged only: unchanged, ok", () => {
    const r = build({
      claude: "current",
      codex: "current",
      opencode: "current",
    });
    expect(r).toMatchObject({ status: "unchanged", ok: true });
  });
  it("a file written in the same run is not touched by the files that are outdated", () => {
    const r = build({ claude: "old", codex: "absent", opencode: "absent" });
    expect(r.targets.filter((t) => t.status === "written").length).toBe(
      expectedPaths("codex").length + expectedPaths("opencode").length,
    );
  });
});

describe("installFiles without a ledger", () => {
  it("reports a differing file as conflicted, as before the ledger existed", () => {
    const dir = scratch();
    installOld(dir, "0.1.0", "claude");
    const files = planFiles(assets, ["claude"]);
    const results = installFiles(dir, files, false);
    expect(results.every((r) => r.status === "conflicted")).toBe(true);
  });
});

describe(
  "spec-gate init, the report of an outdated tree",
  { timeout: 60_000 },
  () => {
    const CLI = path.join(PKG_DIR, "dist/cli.js");

    it("exits 1, says outdated with from_version, writes nothing, and --force exits 0", async () => {
      const dir = scratch();
      installOld(dir, "0.1.0", "claude");
      const before = expectedPaths("claude").map((p) => read(dir, p));
      const run = await runBounded(process.execPath, [CLI, "init", "-t", dir], {
        timeoutMs: 30_000,
      });
      expect(run.code).toBe(1);
      expect(run.stderr).toBe("");
      const report = JSON.parse(run.stdout) as Record<string, unknown>;
      expect(report).toMatchObject({
        schema: "spec-gate-init/1",
        ok: false,
        status: "outdated",
      });
      expect(Object.keys(report).at(-1)).toBe("gate_version");
      expect(
        (report["targets"] as { from_version?: string }[]).map(
          (t) => t.from_version,
        ),
      ).toEqual(["0.1.0", "0.1.0", "0.1.0", "0.1.0"]);
      expect(expectedPaths("claude").map((p) => read(dir, p))).toEqual(before);

      const forced = await runBounded(
        process.execPath,
        [CLI, "init", "-t", dir, "--force"],
        { timeoutMs: 30_000 },
      );
      expect(forced.code).toBe(0);
      expect(JSON.parse(forced.stdout)).toMatchObject({
        ok: true,
        status: "written",
      });
    });
  },
);
