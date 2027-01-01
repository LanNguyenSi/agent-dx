import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runBounded } from "../canonical/helpers.js";
import {
  compareVersions,
  ledgerFilesOf,
  ledgerInvariantProblems,
  ledgerSectionsOf,
  LEDGER_SCHEMA,
  loadAssets,
  loadLedger,
  packagedLedgerFile,
  parseLedger,
  planAgentsMd,
  planFiles,
  recordOutput,
  releaseOfDigest,
  releaseOfSectionDigest,
  releaseProblems,
  type Ledger,
  type LedgerFiles,
  type LedgerSections,
} from "../../src/init/index.js";
import { MAX_LEDGER_BYTES, sha256Hex } from "../../src/init/ledger.js";
import { ASSETS, HARNESSES, PKG_DIR, scratch } from "./helpers.js";
import { oldAssetsDir, OLD_VERSIONS } from "./old-releases.js";

const SCRIPT = path.join(PKG_DIR, "scripts", "init-ledger.mjs");
const shipped = (): Ledger =>
  parseLedger(fs.readFileSync(packagedLedgerFile(), "utf8"));
const rendered = (assetsDir: string): LedgerFiles =>
  ledgerFilesOf(planFiles(loadAssets(assetsDir), HARNESSES));

const renderedSections = (assetsDir: string): LedgerSections | undefined =>
  ledgerSectionsOf(planAgentsMd(loadAssets(assetsDir)));

const D = (n: number): string => n.toString(16).padStart(64, "0");
const files = (n: number): LedgerFiles => ({ claude: { "a/b.md": D(n) } });
const ledgerOf = (...entries: [string, number][]): Ledger => ({
  schema: LEDGER_SCHEMA,
  entries: entries.map(([version, n]) => ({ version, files: files(n) })),
});

/**
 * Whether a shipped ledger may sit above the package version: only when
 * exactly one entry is above it (the ledger is ordered, so that is the last
 * one and the entry before is released) and the run is not the build of a
 * release tag of this package. `ref` is the `GITHUB_REF` of the run;
 * `workflowRef` is its `GITHUB_WORKFLOW_REF`, which names the publish
 * workflow on a tag push and on a manual dispatch alike.
 */
function pendingStateAllowed(
  versions: string[],
  pkg: string,
  ref: string | undefined,
  workflowRef?: string,
): boolean {
  if (ref !== undefined && /^refs\/tags\/spec-gate\/v/.test(ref)) return false;
  if (workflowRef?.includes("/.github/workflows/publish-npm.yml@"))
    return false;
  const above = versions.filter((v) => compareVersions(v, pkg) > 0);
  return above.length === 1;
}

describe("the shipped ledger", { timeout: 60_000 }, () => {
  it("is valid and keeps its own rules", () => {
    const ledger = shipped();
    expect(ledger.schema).toBe("spec-gate-init-ledger/1");
    expect(ledgerInvariantProblems(ledger)).toEqual([]);
    expect(ledger.entries.map((e) => e.version)).toContain("0.2.0");
  });

  it("ends in the output of the assets in the tree (run `npm run init-ledger` when this fails)", () => {
    const last = shipped().entries.at(-1)!;
    expect(last.files).toEqual(rendered(ASSETS));
    expect(last.sections).toEqual(renderedSections(ASSETS));
  });

  it("records the section text of the last entry, and no entry of an earlier release holds one", () => {
    const { entries } = shipped();
    expect(entries.at(-1)!.sections).toEqual({
      "AGENTS.md": sha256Hex(loadAssets(ASSETS).section!),
    });
    // The two entries that record the section are the released 0.11.0 and
    // the last one.
    for (const entry of entries.slice(0, -2)) {
      expect(entry.sections, entry.version).toBeUndefined();
    }
  });

  it.each(HARNESSES)(
    "%s: every installed path has a digest in every entry",
    (harness) => {
      const paths = Object.keys(rendered(ASSETS)[harness]!).sort();
      for (const entry of shipped().entries) {
        expect(
          Object.keys(entry.files[harness] ?? {}).sort(),
          entry.version,
        ).toEqual(paths);
      }
    },
  );

  it.each(OLD_VERSIONS)(
    "the entry of %s is what the assets of that release render",
    (version) => {
      const entry = shipped().entries.find((e) => e.version === version);
      expect(entry?.files).toEqual(rendered(oldAssetsDir(version)));
    },
  );

  it("has an entry only for the releases that changed the output (0.1.1 rendered what 0.1.0 did)", () => {
    expect(shipped().entries.map((e) => e.version)).toEqual([
      "0.1.0",
      "0.1.2",
      "0.2.0",
      "0.3.0",
      "0.6.0",
      "0.8.0",
      "0.10.0",
      "0.11.0",
      "0.13.0",
    ]);
  });

  // 0.12.0 rendered what 0.11.0 did, and no copy of those assets is kept
  // under `history/`: the released entry is held by its digest instead.
  it("keeps the released entry of 0.11.0 as it shipped", () => {
    const entry = shipped().entries.find((e) => e.version === "0.11.0");
    expect(sha256Hex(JSON.stringify(entry))).toBe(
      "94f83efb9146dd6348b8537150cf9689c28b0ddd94e7831ea1e634392ed4994a",
    );
  });

  it("is listed by npm pack", async () => {
    const run = await runBounded(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts"],
      { cwd: PKG_DIR, timeoutMs: 60_000 },
    );
    expect(run.timedOut).toBe(false);
    expect(run.code).toBe(0);
    const [pack] = JSON.parse(run.stdout) as { files: { path: string }[] }[];
    const packed = new Set((pack?.files ?? []).map((f) => f.path));
    expect(packed.has("assets/init-ledger.json")).toBe(true);
  });
});

describe("the generator script", { timeout: 120_000 }, () => {
  const run = (args: string[]) =>
    runBounded(process.execPath, [SCRIPT, ...args], {
      cwd: PKG_DIR,
      timeoutMs: 60_000,
    });

  it("rebuilds the shipped ledger from the assets of each release, oldest first", async () => {
    const file = path.join(scratch(), "ledger.json");
    for (const [version, assets] of [
      ["0.1.0", oldAssetsDir("0.1.0")],
      ["0.1.2", oldAssetsDir("0.1.2")],
      ["0.2.0", oldAssetsDir("0.2.0")],
      ["0.3.0", oldAssetsDir("0.3.0")],
      ["0.6.0", oldAssetsDir("0.6.0")],
      ["0.8.0", oldAssetsDir("0.8.0")],
      ["0.10.0", oldAssetsDir("0.10.0")],
      ["0.13.0", ASSETS],
    ] as const) {
      // 0.11.0 has no copy of its assets: its entry, held by digest above,
      // is put in before the tree's output is recorded.
      if (assets === ASSETS) {
        const built = parseLedger(fs.readFileSync(file, "utf8"));
        built.entries.push(
          shipped().entries.find((e) => e.version === "0.11.0")!,
        );
        fs.writeFileSync(file, JSON.stringify(built));
      }
      const r = await run([
        "--version",
        version,
        "--assets",
        assets,
        "--file",
        file,
      ]);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
    }
    expect(fs.readFileSync(file, "utf8")).toBe(
      fs.readFileSync(packagedLedgerFile(), "utf8"),
    );
  });

  it("--check passes on the shipped ledger and fails when one byte of the last entry is changed", async () => {
    expect((await run(["--check"])).code).toBe(0);
    const file = path.join(scratch(), "ledger.json");
    const text = fs.readFileSync(packagedLedgerFile(), "utf8");
    const at = text.lastIndexOf('"');
    const digestAt = at - 1;
    const flipped = text[digestAt] === "0" ? "1" : "0";
    fs.writeFileSync(
      file,
      text.slice(0, digestAt) + flipped + text.slice(at - 0),
    );
    const r = await run(["--check", "--file", file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "the last entry is not the output of the assets",
    );
  });

  it("--check fails when the section text changes without a new record, and a record makes it pass again", async () => {
    const assets = path.join(scratch(), "assets");
    fs.cpSync(ASSETS, assets, { recursive: true });
    const sectionFile = path.join(assets, "agents-md", "section.md");
    fs.appendFileSync(sectionFile, "One more sentence.\n");
    const stale = await run(["--check", "--assets", assets]);
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain(
      "the last entry is not the output of the assets",
    );

    const file = path.join(scratch(), "ledger.json");
    fs.copyFileSync(packagedLedgerFile(), file);
    // a version above every release, so the record is allowed both while the
    // last entry is pending and once it has shipped
    const record = await run([
      "--version",
      "99.0.0",
      "--assets",
      assets,
      "--file",
      file,
    ]);
    expect(record.code).toBe(0);
    const entry = parseLedger(fs.readFileSync(file, "utf8")).entries.at(-1)!;
    expect(entry.sections).toEqual(renderedSections(assets));
    expect(entry.files).toEqual(rendered(ASSETS));
    expect(
      (await run(["--check", "--assets", assets, "--file", file])).code,
    ).toBe(0);
  });

  it("--check fails on a broken rule in an earlier entry even when the last entry is current", async () => {
    const file = path.join(scratch(), "ledger.json");
    const ledger = shipped();
    ledger.entries[1]!.version = ledger.entries[0]!.version;
    fs.writeFileSync(file, JSON.stringify(ledger));
    const r = await run(["--check", "--file", file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("0.1.0 does not come after 0.1.0");
    expect(r.stderr).not.toContain("not the output of the assets");
  });

  describe("--check --release", () => {
    // The last entry relabelled to `version`; an earlier entry at or above it
    // is dropped, so the order of the versions still holds.
    const relabelled = (version: string): string => {
      const file = path.join(scratch(), "ledger.json");
      const ledger = shipped();
      ledger.entries = ledger.entries.filter(
        (e, i) =>
          i === ledger.entries.length - 1 ||
          compareVersions(e.version, version) < 0,
      );
      ledger.entries.at(-1)!.version = version;
      fs.writeFileSync(file, JSON.stringify(ledger));
      return file;
    };
    const pkgVersion = (
      JSON.parse(
        fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"),
      ) as { version: string }
    ).version;

    it("fails when the last entry is above the package version, and --check alone passes", async () => {
      const file = relabelled("99.0.0");
      expect((await run(["--check", "--file", file])).code).toBe(0);
      const r = await run(["--check", "--release", "--file", file]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        `the last entry is 99.0.0, above the package version ${pkgVersion}`,
      );
    });
    it("passes when the last entry equals the package version", async () => {
      const r = await run([
        "--check",
        "--release",
        "--file",
        relabelled(pkgVersion),
      ]);
      expect(r.code).toBe(0);
    });
    it("passes when the last entry is below the package version", async () => {
      // a version above the newest entry that is below the package version,
      // so the order still holds
      const [major, minor, patch] = shipped()
        .entries.filter((e) => compareVersions(e.version, pkgVersion) < 0)
        .at(-1)!
        .version.split(".")
        .map(Number);
      const between = `${major}.${minor}.${patch! + 1}`;
      expect(compareVersions(between, pkgVersion)).toBeLessThan(0);
      const r = await run([
        "--check",
        "--release",
        "--file",
        relabelled(between),
      ]);
      expect(r.code).toBe(0);
    });
    it("on the shipped ledger passes up to the package version, and fails above it only in the one pending state outside a release build", async () => {
      const versions = shipped().entries.map((e) => e.version);
      const last = versions.at(-1)!;
      const r = await run(["--check", "--release"]);
      if (compareVersions(last, pkgVersion) <= 0) {
        expect(r.code).toBe(0);
      } else {
        expect(
          pendingStateAllowed(
            versions,
            pkgVersion,
            process.env["GITHUB_REF"],
            process.env["GITHUB_WORKFLOW_REF"],
          ),
          `the shipped ledger is above the package version ${pkgVersion} in a state a release build may not publish`,
        ).toBe(true);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(
          `the last entry is ${last}, above the package version ${pkgVersion}`,
        );
      }
    });
    describe("the pending state a shipped ledger may be in", () => {
      const tag = "refs/tags/spec-gate/v0.3.0";
      it.each([
        {
          name: "exactly the last entry above the package version, no release ref",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.2.0",
          ref: undefined,
          allowed: true,
        },
        {
          name: "exactly the last entry above, a branch ref",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.2.0",
          ref: "refs/heads/master",
          allowed: true,
        },
        {
          name: "exactly the last entry above, another package's tag",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.2.0",
          ref: "refs/tags/agent-primitives/v0.3.0",
          allowed: true,
        },
        {
          name: "exactly the last entry above, the release ref of this package",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.2.0",
          ref: tag,
          allowed: false,
        },
        {
          name: "exactly the last entry above, a manual dispatch of the publish workflow",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.2.0",
          ref: "refs/heads/master",
          workflowRef:
            "owner/repo/.github/workflows/publish-npm.yml@refs/heads/master",
          allowed: false,
        },
        {
          name: "exactly the last entry above, another workflow on a branch",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.2.0",
          ref: "refs/heads/master",
          workflowRef: "owner/repo/.github/workflows/ci.yml@refs/heads/master",
          allowed: true,
        },
        {
          name: "two entries above the package version, no release ref",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.1.0",
          ref: undefined,
          allowed: false,
        },
        {
          name: "no entry above the package version, no release ref",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.3.0",
          ref: undefined,
          allowed: false,
        },
        {
          name: "no entry above the package version, the release ref",
          versions: ["0.1.0", "0.2.0", "0.3.0"],
          pkg: "0.3.0",
          ref: tag,
          allowed: false,
        },
      ])("$name: pending state allowed is $allowed", (c) => {
        expect(
          pendingStateAllowed(c.versions, c.pkg, c.ref, c.workflowRef),
        ).toBe(c.allowed);
      });
    });
    it("is refused without --check", async () => {
      const r = await run(["--release"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("--release goes with --check");
    });
  });

  it("relabels a pending entry through --version when the output is unchanged", async () => {
    // Both labels are above the package version, whatever it is, so the test
    // holds after a bump: the entry is pending, and the script accepts the
    // version of the release being prepared.
    const pkgVersion = (
      JSON.parse(
        fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"),
      ) as { version: string }
    ).version;
    const [major, minor, patch] = pkgVersion.split(".").map(Number);
    const next = `${major}.${minor}.${patch + 1}`;
    const file = path.join(scratch(), "ledger.json");
    const ledger = shipped();
    ledger.entries.at(-1)!.version = `${major}.${minor! + 1}.0`;
    fs.writeFileSync(file, JSON.stringify(ledger));
    const r = await run(["--version", next, "--file", file]);
    expect(r.code).toBe(0);
    expect(shipped().entries.at(-1)!.version).toBe("0.13.0");
    const written = parseLedger(fs.readFileSync(file, "utf8"));
    expect(written.entries.map((e) => e.version)).toEqual([
      "0.1.0",
      "0.1.2",
      "0.2.0",
      "0.3.0",
      "0.6.0",
      "0.8.0",
      "0.10.0",
      "0.11.0",
      next,
    ]);
  });

  it("refuses to rewrite the entry of the released version, and says so", async () => {
    const file = path.join(scratch(), "ledger.json");
    fs.writeFileSync(file, fs.readFileSync(packagedLedgerFile(), "utf8"));
    const r = await run([
      "--version",
      "0.2.0",
      "--assets",
      oldAssetsDir("0.1.2"),
      "--file",
      file,
    ]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("has shipped");
  });

  it("leaves the file alone when the last entry already holds the output", async () => {
    const file = path.join(scratch(), "ledger.json");
    const text = fs.readFileSync(packagedLedgerFile(), "utf8");
    fs.writeFileSync(file, text);
    const r = await run(["--version", "0.13.0", "--file", file]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("already holds");
    expect(fs.readFileSync(file, "utf8")).toBe(text);
  });

  it("needs --version or --check, and knows no other option", async () => {
    expect((await run([])).code).toBe(1);
    const r = await run(["--bogus"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("unknown option");
  });
});

describe("compareVersions", () => {
  it.each([
    ["0.1.0", "0.1.2", -1],
    ["0.2.0", "0.1.2", 1],
    ["1.0.0", "0.9.9", 1],
    ["0.10.0", "0.9.0", 1],
    ["0.2.0", "0.2.0", 0],
  ])("%s against %s", (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b))).toBe(sign);
  });

  it("refuses what is not x.y.z", () => {
    expect(() => compareVersions("0.2", "0.2.0")).toThrow();
    expect(() => compareVersions("0.2.0-rc.1", "0.2.0")).toThrow();
  });
});

describe("parseLedger", () => {
  const good = JSON.stringify(ledgerOf(["0.1.0", 1]));
  const withSections = (sections: string): string =>
    good.replace(/\}\]\}$/, `,"sections":${sections}}]}`);

  it("takes a well formed ledger", () => {
    expect(parseLedger(good).entries).toHaveLength(1);
  });

  it.each<[string, string]>([
    ["text that is not JSON", "{"],
    ["an array", "[]"],
    ["another schema", good.replace("init-ledger/1", "init-ledger/2")],
    ["no entries", JSON.stringify({ schema: LEDGER_SCHEMA, entries: [] })],
    ["a version that is not x.y.z", good.replace("0.1.0", "0.1")],
    ["an unknown harness", good.replace('"claude"', '"cursor"')],
    ["a digest of the wrong length", good.replace(D(1), "abc")],
    ["an upper case digest", good.replace(D(1), "A".repeat(64))],
    [
      "a harness without paths",
      good.replace(/"claude":\{[^}]*\}/, '"claude":{}'),
    ],
    ["sections without paths", withSections("{}")],
    [
      "a section digest of the wrong length",
      withSections('{"AGENTS.md":"abc"}'),
    ],
    [
      "an upper case section digest",
      withSections(`{"AGENTS.md":"${"A".repeat(64)}"}`),
    ],
    ["sections that are not an object", withSections("[]")],
  ])("refuses %s", (_name, text) => {
    expect(() => parseLedger(text)).toThrow();
  });

  it("takes an entry with sections and an entry without", () => {
    const ledger = parseLedger(
      withSections(`{"AGENTS.md":"${D(7)}"}`).replace(
        "]}",
        `,{"version":"0.2.0","files":{"claude":{"a/b.md":"${D(2)}"}}}]}`,
      ),
    );
    expect(ledger.entries.map((e) => e.sections)).toEqual([
      { "AGENTS.md": D(7) },
      undefined,
    ]);
  });
});

describe("ledgerInvariantProblems", () => {
  it("accepts ascending entries that differ", () => {
    expect(
      ledgerInvariantProblems(ledgerOf(["0.1.0", 1], ["0.1.2", 2])),
    ).toEqual([]);
  });
  it("names a version that does not ascend", () => {
    expect(
      ledgerInvariantProblems(ledgerOf(["0.2.0", 1], ["0.1.2", 2])),
    ).toEqual(["0.1.2 does not come after 0.2.0"]);
  });
  it("names an entry with the same version as its predecessor", () => {
    expect(
      ledgerInvariantProblems(ledgerOf(["0.2.0", 1], ["0.2.0", 2])),
    ).toEqual(["0.2.0 does not come after 0.2.0"]);
  });
  it("accepts neighbours whose files are equal and whose sections differ, and names equal sections", () => {
    const entry = (version: string, section: number) => ({
      version,
      files: files(1),
      sections: { "AGENTS.md": D(section) },
    });
    const ledger = (...entries: ReturnType<typeof entry>[]): Ledger => ({
      schema: LEDGER_SCHEMA,
      entries,
    });
    expect(
      ledgerInvariantProblems(ledger(entry("0.1.0", 1), entry("0.2.0", 2))),
    ).toEqual([]);
    expect(
      ledgerInvariantProblems(ledger(entry("0.1.0", 1), entry("0.2.0", 1))),
    ).toEqual(["0.2.0 renders the same as 0.1.0, so it adds nothing"]);
  });
  it("names an entry equal to its predecessor", () => {
    expect(
      ledgerInvariantProblems(ledgerOf(["0.1.0", 1], ["0.1.2", 1])),
    ).toEqual(["0.1.2 renders the same as 0.1.0, so it adds nothing"]);
  });
});

describe("releaseOfDigest", () => {
  const ledger: Ledger = {
    schema: LEDGER_SCHEMA,
    entries: [
      { version: "0.1.0", files: { claude: { "a.md": D(1), "b.md": D(5) } } },
      { version: "0.1.2", files: { claude: { "a.md": D(2), "b.md": D(5) } } },
      { version: "0.3.0", files: { claude: { "a.md": D(3), "b.md": D(6) } } },
    ],
  };
  it("names the release whose entry holds the digest, not the first or last entry", () => {
    expect(releaseOfDigest(ledger, "claude", "a.md", D(2))).toBe("0.1.2");
    expect(releaseOfDigest(ledger, "claude", "a.md", D(3))).toBe("0.3.0");
    expect(releaseOfDigest(ledger, "claude", "a.md", D(1))).toBe("0.1.0");
  });
  it("names the first release when later entries hold the same bytes", () => {
    expect(releaseOfDigest(ledger, "claude", "b.md", D(5))).toBe("0.1.0");
  });
  it("is independent of the order of the entries", () => {
    const reversed = { ...ledger, entries: [...ledger.entries].reverse() };
    expect(releaseOfDigest(reversed, "claude", "b.md", D(5))).toBe("0.1.0");
  });
  it("knows nothing for another path, another harness or another digest", () => {
    expect(releaseOfDigest(ledger, "claude", "c.md", D(2))).toBeUndefined();
    expect(releaseOfDigest(ledger, "codex", "a.md", D(2))).toBeUndefined();
    expect(releaseOfDigest(ledger, "claude", "a.md", D(9))).toBeUndefined();
  });
});

describe("releaseOfSectionDigest", () => {
  const ledger: Ledger = {
    schema: LEDGER_SCHEMA,
    entries: [
      { version: "0.1.0", files: files(1) },
      { version: "0.2.0", files: files(2), sections: { "AGENTS.md": D(5) } },
      { version: "0.3.0", files: files(3), sections: { "AGENTS.md": D(6) } },
      { version: "0.4.0", files: files(4), sections: { "AGENTS.md": D(5) } },
    ],
  };
  it.each<[string, string, string, string | undefined]>([
    ["names the first release that held the text", "AGENTS.md", D(5), "0.2.0"],
    ["names a release in the middle", "AGENTS.md", D(6), "0.3.0"],
    ["knows no other digest", "AGENTS.md", D(9), undefined],
    ["knows no other path", "docs/AGENTS.md", D(5), undefined],
  ])("%s", (_name, path_, digest, expected) => {
    expect(releaseOfSectionDigest(ledger, path_, digest)).toBe(expected);
  });
});

describe("recordOutput", () => {
  it("starts a ledger", () => {
    expect(
      recordOutput(
        { schema: LEDGER_SCHEMA, entries: [] },
        "0.1.0",
        files(1),
        "0.1.0",
      ),
    ).toEqual(ledgerOf(["0.1.0", 1]));
  });
  it("leaves the ledger alone when the last entry already holds the output", () => {
    const ledger = ledgerOf(["0.1.0", 1], ["0.2.0", 2]);
    expect(recordOutput(ledger, "0.3.0", files(2), "0.2.0")).toBe(ledger);
  });
  describe("with sections", () => {
    const sec = (n: number): LedgerSections => ({ "AGENTS.md": D(n) });
    const entry = (version: string, n: number, section?: number) => ({
      version,
      files: files(n),
      ...(section !== undefined ? { sections: sec(section) } : {}),
    });
    const ledger = (...entries: ReturnType<typeof entry>[]): Ledger => ({
      schema: LEDGER_SCHEMA,
      entries,
    });

    it("a change of the sections alone is a new output, appended after a release", () => {
      expect(
        recordOutput(
          ledger(entry("0.2.0", 2, 1)),
          "0.3.0",
          files(2),
          "0.2.0",
          sec(2),
        ),
      ).toEqual(ledger(entry("0.2.0", 2, 1), entry("0.3.0", 2, 2)));
    });
    it("the first section is a new output, appended after a release without one", () => {
      expect(
        recordOutput(
          ledger(entry("0.2.0", 2)),
          "0.3.0",
          files(2),
          "0.2.0",
          sec(1),
        ),
      ).toEqual(ledger(entry("0.2.0", 2), entry("0.3.0", 2, 1)));
    });
    it("dropping the section is a new output as well", () => {
      expect(
        recordOutput(ledger(entry("0.2.0", 2, 1)), "0.3.0", files(2), "0.2.0"),
      ).toEqual(ledger(entry("0.2.0", 2, 1), entry("0.3.0", 2)));
    });
    it("the same files and sections leave the ledger alone", () => {
      const held = ledger(entry("0.2.0", 2, 1));
      expect(recordOutput(held, "0.3.0", files(2), "0.2.0", sec(1))).toBe(held);
    });
    it("a pending entry is replaced when only the sections changed", () => {
      expect(
        recordOutput(
          ledger(entry("0.2.0", 2, 1), entry("0.3.0", 3, 1)),
          "0.3.0",
          files(3),
          "0.2.0",
          sec(2),
        ),
      ).toEqual(ledger(entry("0.2.0", 2, 1), entry("0.3.0", 3, 2)));
    });
    it("a pending entry is dropped when the output goes back to the one before it, sections included", () => {
      expect(
        recordOutput(
          ledger(entry("0.2.0", 2, 1), entry("0.3.0", 2, 2)),
          "0.3.0",
          files(2),
          "0.2.0",
          sec(1),
        ),
      ).toEqual(ledger(entry("0.2.0", 2, 1)));
    });
  });
  it("appends after a release", () => {
    expect(
      recordOutput(ledgerOf(["0.2.0", 2]), "0.3.0", files(3), "0.2.0"),
    ).toEqual(ledgerOf(["0.2.0", 2], ["0.3.0", 3]));
  });
  it("replaces an entry above the released version", () => {
    expect(
      recordOutput(
        ledgerOf(["0.2.0", 2], ["0.3.0", 3]),
        "0.3.0",
        files(4),
        "0.2.0",
      ),
    ).toEqual(ledgerOf(["0.2.0", 2], ["0.3.0", 4]));
  });
  it("relabels a pending entry for another release above the released one", () => {
    expect(
      recordOutput(
        ledgerOf(["0.2.0", 2], ["0.3.0", 3]),
        "0.2.1",
        files(4),
        "0.2.0",
      ),
    ).toEqual(ledgerOf(["0.2.0", 2], ["0.2.1", 4]));
  });
  it("relabels a pending entry whose output did not change", () => {
    expect(
      recordOutput(
        ledgerOf(["0.2.0", 2], ["0.3.0", 3]),
        "0.2.1",
        files(3),
        "0.2.0",
      ),
    ).toEqual(ledgerOf(["0.2.0", 2], ["0.2.1", 3]));
  });
  it("leaves a pending entry alone when the output and the version are the same", () => {
    const ledger = ledgerOf(["0.2.0", 2], ["0.3.0", 3]);
    expect(recordOutput(ledger, "0.3.0", files(3), "0.2.0")).toBe(ledger);
  });
  it("refuses to relabel a pending entry with unchanged output to a shipped version", () => {
    expect(() =>
      recordOutput(
        ledgerOf(["0.2.0", 2], ["0.3.0", 3]),
        "0.2.0",
        files(3),
        "0.2.0",
      ),
    ).toThrow(/has shipped/);
  });
  it("refuses to relabel a pending entry with unchanged output at or below the entry before it", () => {
    expect(() =>
      recordOutput(
        ledgerOf(["0.2.0", 2], ["0.4.0", 3]),
        "0.2.0",
        files(3),
        "0.1.0",
      ),
    ).toThrow(/does not come after 0.2.0/);
  });
  it("drops the pending entry when the output goes back to the one before it", () => {
    expect(
      recordOutput(
        ledgerOf(["0.2.0", 2], ["0.3.0", 3]),
        "0.3.0",
        files(2),
        "0.2.0",
      ),
    ).toEqual(ledgerOf(["0.2.0", 2]));
  });
  it("refuses to rewrite a released entry", () => {
    expect(() =>
      recordOutput(ledgerOf(["0.2.0", 2]), "0.2.0", files(3), "0.2.0"),
    ).toThrow(/has shipped|does not come after/);
  });
  it("refuses a version for a pending entry that is not above the released one", () => {
    expect(() =>
      recordOutput(
        ledgerOf(["0.2.0", 2], ["0.3.0", 3]),
        "0.2.0",
        files(4),
        "0.2.0",
      ),
    ).toThrow(/has shipped/);
  });
  it("refuses to relabel a pending entry as the released version itself", () => {
    expect(() =>
      recordOutput(
        ledgerOf(["0.1.0", 1], ["0.3.0", 3]),
        "0.2.0",
        files(4),
        "0.2.0",
      ),
    ).toThrow(/has shipped/);
  });
  it("refuses a version below the last released entry", () => {
    expect(() =>
      recordOutput(ledgerOf(["0.2.0", 2]), "0.1.5", files(3), "0.2.0"),
    ).toThrow(/does not come after 0.2.0/);
  });
  it("refuses a version that is not x.y.z", () => {
    expect(() =>
      recordOutput(ledgerOf(["0.2.0", 2]), "next", files(3), "0.2.0"),
    ).toThrow();
  });
});

describe("releaseProblems", () => {
  const ledger = ledgerOf(["0.1.0", 1], ["0.3.0", 2]);
  it("names a last entry above the package version", () => {
    const problems = releaseProblems(ledger, "0.2.1");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(
      "the last entry is 0.3.0, above the package version 0.2.1",
    );
  });
  it("passes when the last entry equals the package version", () => {
    expect(releaseProblems(ledger, "0.3.0")).toEqual([]);
  });
  it("passes when the last entry is below the package version", () => {
    expect(releaseProblems(ledger, "0.3.1")).toEqual([]);
    expect(releaseProblems(ledger, "1.0.0")).toEqual([]);
  });
});

describe("loadLedger", () => {
  const warns = (file: string): string => {
    const load = loadLedger(file);
    expect(load.ledger).toBeUndefined();
    expect(load.warning).toContain("init ledger (assets/init-ledger.json)");
    expect(load.warning).toContain("conflicted");
    return load.warning ?? "";
  };

  it("reads the shipped ledger without a warning", () => {
    const load = loadLedger();
    expect(load.warning).toBeUndefined();
    expect(load.ledger).toEqual(shipped());
  });
  it("a missing file is a warning", () => {
    expect(warns(path.join(scratch(), "nope.json"))).toContain(
      "could not be read",
    );
  });
  it("a directory is a warning", () => {
    expect(warns(scratch())).toContain("not a regular file");
  });
  it("a link is a warning, and is not followed", () => {
    const dir = scratch();
    fs.symlinkSync(packagedLedgerFile(), path.join(dir, "link.json"));
    expect(warns(path.join(dir, "link.json"))).toContain("not a regular file");
  });
  it("a file above the bound is a warning, one at the bound is read", () => {
    const dir = scratch();
    const text = JSON.stringify(ledgerOf(["0.1.0", 1]));
    const pad = (n: number): string => text + " ".repeat(n - text.length);
    fs.writeFileSync(path.join(dir, "at.json"), pad(MAX_LEDGER_BYTES));
    expect(loadLedger(path.join(dir, "at.json")).warning).toBeUndefined();
    fs.writeFileSync(path.join(dir, "over.json"), pad(MAX_LEDGER_BYTES + 1));
    expect(warns(path.join(dir, "over.json"))).toContain("too large");
  });
  it("text that is not JSON, and JSON of another shape, are warnings", () => {
    const dir = scratch();
    fs.writeFileSync(path.join(dir, "a.json"), "{ not json");
    fs.writeFileSync(
      path.join(dir, "b.json"),
      '{"schema":"other","entries":[]}',
    );
    expect(warns(path.join(dir, "a.json"))).toContain(
      "not usable (not valid JSON)",
    );
    expect(warns(path.join(dir, "b.json"))).toContain(
      "not usable (unknown schema)",
    );
  });
  it("the warning never names a path", () => {
    const dir = scratch();
    expect(warns(path.join(dir, "gone.json"))).not.toContain(dir);
  });
});

describe("sha256Hex", () => {
  it("is the SHA-256 of the bytes", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex(Buffer.from("abc"))).toBe(sha256Hex("abc"));
  });
});
