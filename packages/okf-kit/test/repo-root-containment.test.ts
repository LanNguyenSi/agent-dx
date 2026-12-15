import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { runDocsFor } from "../src/docs-for.js";
import { sourcesShapeRule } from "../src/rules/sources-shape.js";
import { isWithinRepoRoot } from "../src/util.js";
import { writeDoc } from "./git-helpers.js";

// Every `fs` function a lookup could go through.
const LOOKUPS = [
  "lstatSync",
  "readlinkSync",
  "existsSync",
  "statSync",
  "realpathSync",
  "accessSync",
  "openSync",
  "readFileSync",
  "readdirSync",
] as const;

describe("repo-root containment of sources and applies_to", () => {
  let base: string;
  let repoRoot: string;

  beforeEach(() => {
    base = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "okf-contain-")),
    );
    repoRoot = path.join(base, "repo");
    fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "src", "a.ts"), "a\n");
    // Files that exist outside the repo root, one in a sibling directory
    // whose name starts with the root's name.
    fs.writeFileSync(path.join(base, "outside.txt"), "x\n");
    fs.mkdirSync(path.join(base, "repo-evil"));
    fs.writeFileSync(path.join(base, "repo-evil", "b.ts"), "b\n");
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  const bundleDir = () => path.join(repoRoot, "bundle");
  const run = () => sourcesShapeRule.run(loadBundle(bundleDir(), repoRoot));

  for (const field of ["sources", "applies_to"] as const) {
    describe(field, () => {
      it.each(["../outside.txt", "../repo-evil/b.ts", "src/../../outside.txt"])(
        "flags an existing escaping entry %s, naming the field",
        (entry) => {
          writeDoc(repoRoot, "bundle/d.md", {
            type: "note",
            timestamp: "2025-06-01T00:00:00Z",
            [field]: [entry],
          });
          const findings = run();
          expect(findings).toHaveLength(1);
          expect(findings[0].severity).toBe("error");
          expect(findings[0].message).toBe(
            `\`${field}\` path escapes the repo root: \`${entry}\``,
          );
        },
      );

      it("accepts an in-root entry, including a leading-slash one", () => {
        writeDoc(repoRoot, "bundle/d.md", {
          type: "note",
          timestamp: "2025-06-01T00:00:00Z",
          [field]: ["src/a.ts", "/src/a.ts", "src/../src"],
        });
        expect(run()).toEqual([]);
      });

      it("flags a nonexistent escaping entry with the escape message, not the missing-path one", () => {
        writeDoc(repoRoot, "bundle/d.md", {
          type: "note",
          timestamp: "2025-06-01T00:00:00Z",
          [field]: ["../does-not-exist.txt"],
        });
        const findings = run();
        expect(findings.map((f) => f.message)).toEqual([
          `\`${field}\` path escapes the repo root: \`../does-not-exist.txt\``,
        ]);
      });
    });
  }

  it("docs-for never matches an escaping entry", () => {
    // `..` resolves to the directory holding the repo, which lexically
    // contains the given in-repo path, so only the containment filter keeps
    // these from matching.
    writeDoc(repoRoot, "bundle/d.md", {
      type: "note",
      timestamp: "2025-06-01T00:00:00Z",
      sources: ["../outside.txt", ".."],
      applies_to: ["..", "../outside.txt"],
    });
    expect(runDocsFor(bundleDir(), ["src/a.ts"], { repoRoot }).matches).toEqual(
      [],
    );
    // An in-root entry still matches, so the filter is not dropping everything.
    writeDoc(repoRoot, "bundle/e.md", {
      type: "note",
      timestamp: "2025-06-01T00:00:00Z",
      applies_to: ["src"],
    });
    expect(
      runDocsFor(bundleDir(), ["src/a.ts"], { repoRoot }).matches.map(
        (m) => m.doc,
      ),
    ).toEqual(["e.md"]);
  });

  // `docs-for` decides whether an entry is a directory with the bounded walk,
  // not `statSync`, so a symlink that leaves the repository makes no entry a
  // directory and nothing behind it is examined. Matching is by exact
  // equality then; an inside link is followed, also through an alias root.
  describe("docs-for and symlinks", () => {
    let alias: string;

    beforeEach(() => {
      fs.mkdirSync(path.join(base, "elsewhere", "sub"), { recursive: true });
      fs.symlinkSync(
        path.join(base, "elsewhere"),
        path.join(repoRoot, "out-link"),
      );
      fs.symlinkSync("src", path.join(repoRoot, "in-link"));
      fs.symlinkSync(
        path.join(repoRoot, "src"),
        path.join(repoRoot, "in-abs-link"),
      );
      alias = path.join(base, "alias");
      fs.symlinkSync(repoRoot, alias);
      fs.symlinkSync(
        path.join(alias, "src"),
        path.join(repoRoot, "in-alias-link"),
      );
    });

    afterEach(() => vi.restoreAllMocks());

    const matched = (root: string, entry: string, given: string) => {
      writeDoc(repoRoot, "bundle/d.md", {
        type: "note",
        timestamp: "2025-06-01T00:00:00Z",
        sources: [entry],
        applies_to: [entry],
      });
      const touched: Array<[string, string]> = [];
      for (const name of LOOKUPS) {
        const table = fs as unknown as Record<
          string,
          (...args: unknown[]) => unknown
        >;
        const original = table[name];
        vi.spyOn(table, name).mockImplementation((...args: unknown[]) => {
          if (typeof args[0] === "string") touched.push([name, args[0]]);
          return original.apply(fs, args);
        });
      }
      const docs = runDocsFor(path.join(root, "bundle"), [given], {
        repoRoot: root,
      }).matches.map((m) => m.doc);
      vi.restoreAllMocks();
      expectNoOutsideLookup(touched);
      return docs;
    };

    // No lookup may see a path that physically lies outside the repository:
    // a call that follows links (everything but lstat and readlink, which
    // read a link itself) is judged by its own path, those two by the
    // directory that holds it.
    const expectNoOutsideLookup = (touched: Array<[string, string]>) => {
      expect(touched.length).toBeGreaterThan(0);
      for (const [name, p] of touched) {
        const target =
          name === "lstatSync" || name === "readlinkSync"
            ? path.dirname(path.resolve(p))
            : path.resolve(p);
        let real: string;
        try {
          real = fs.realpathSync(target);
        } catch {
          continue;
        }
        const rel = path.relative(fs.realpathSync(repoRoot), real);
        expect(rel === ".." || rel.startsWith(".." + path.sep)).toBe(false);
      }
    };

    it.each([
      // [description, entry, given path, matches]
      ["link out of the repository", "out-link", "out-link/sub/x.ts", false],
      [
        "link out, through a parent",
        "out-link/sub",
        "out-link/sub/x.ts",
        false,
      ],
      ["link out, exact equality", "out-link/sub", "out-link/sub", true],
      ["link to a directory inside", "in-link", "in-link/a.ts", true],
      ["real directory", "src", "src/a.ts", true],
      ["file entry, given path underneath", "src/a.ts", "src/a.ts/x", false],
      // Counts as leaving, as for sources-shape: the target is spelled
      // through an alias of the repository root.
      [
        "absolute link spelled through an alias",
        "in-alias-link",
        "in-alias-link/a.ts",
        false,
      ],
    ])("%s", (_name, entry, given, expected) => {
      expect(matched(repoRoot, entry, given)).toEqual(expected ? ["d.md"] : []);
    });

    it.each([
      ["link out of the repository", "out-link", "out-link/sub/x.ts", false],
      ["link to a directory inside", "in-link", "in-link/a.ts", true],
      [
        "absolute link to a directory inside",
        "in-abs-link",
        "in-abs-link/a.ts",
        true,
      ],
      ["real directory", "src", "src/a.ts", true],
    ])(
      "with the repository given through an alias: %s",
      (_n, entry, given, expected) => {
        expect(matched(alias, entry, given)).toEqual(expected ? ["d.md"] : []);
      },
    );
  });

  it("isWithinRepoRoot accepts the root itself", () => {
    expect(isWithinRepoRoot(repoRoot, ".")).toBe(true);
    expect(isWithinRepoRoot(repoRoot, "..")).toBe(false);
  });
});
