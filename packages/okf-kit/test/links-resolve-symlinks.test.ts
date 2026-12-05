import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { linksResolveRule } from "../src/rules/links-resolve.js";
import { runCli } from "./helpers.js";

// Every `fs` function the rule (or the bundle loader) could use to look a
// path up. A symlink inside the bound must never make any of them see a path
// outside it.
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

describe("links-resolve and symlinks", () => {
  let tmp: string;
  let outside: string;
  let repo: string;
  let bundle: string;

  // <tmp>/outside/secret.md      (outside the repository)
  // <tmp>/outside/deep/x.md
  // <tmp>/repo/README.md
  // <tmp>/repo/docs/okf/         (the bundle: a.md, sub/b.md, doc.md)
  beforeEach(() => {
    tmp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-symlinks-")),
    );
    outside = path.join(tmp, "outside");
    repo = path.join(tmp, "repo");
    bundle = path.join(repo, "docs", "okf");
    fs.mkdirSync(path.join(outside, "deep"), { recursive: true });
    fs.writeFileSync(path.join(outside, "secret.md"), "# secret\n");
    fs.writeFileSync(path.join(outside, "deep", "x.md"), "# x\n");
    fs.mkdirSync(path.join(bundle, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# readme\n");
    fs.writeFileSync(path.join(bundle, "a.md"), "# a\n");
    fs.writeFileSync(path.join(bundle, "sub", "b.md"), "# b\n");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const link = (name: string, target: string) =>
    fs.symlinkSync(target, path.join(bundle, name));

  /**
   * Runs the rule over a bundle whose doc.md holds `body`, with spies on every
   * lookup function. `touched` is every path string the spied functions saw
   * after the spies were installed.
   */
  function run(body: string, repoRoot: string | null = repo) {
    fs.writeFileSync(path.join(bundle, "doc.md"), `# doc\n\n${body}\n`);
    const touched: string[] = [];
    for (const name of LOOKUPS) {
      const table = fs as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      const original = table[name];
      vi.spyOn(table, name).mockImplementation((...args: unknown[]) => {
        // A walk that does not stop must fail the test, not hang it.
        if (touched.length > 2_000) throw new Error("runaway lookups");
        if (typeof args[0] === "string") touched.push(args[0]);
        return original.apply(fs, args);
      });
    }
    const findings = linksResolveRule.run(
      loadBundle(bundle, repoRoot ?? undefined),
    );
    vi.restoreAllMocks();
    return { findings, touched };
  }

  function expectNoOutsideAccess(touched: string[], root: string = repo) {
    expect(touched.length).toBeGreaterThan(0);
    for (const p of touched) {
      const rel = path.relative(root, path.resolve(p));
      expect(rel === ".." || rel.startsWith(".." + path.sep)).toBe(false);
    }
  }

  const warning = (target: string, what = "repository") => ({
    ruleId: "links-resolve",
    severity: "warning",
    file: "doc.md",
    message: `Link leaves the ${what}, not checked: \`${target}\``,
  });
  const error = (target: string) => ({
    ruleId: "links-resolve",
    severity: "error",
    file: "doc.md",
    message: `Link target does not resolve: \`${target}\``,
  });

  describe("a symlink that leads out of the repository", () => {
    it("warns for a symlinked file and does not look at its target", () => {
      link("leak.md", "../../../outside/secret.md");
      const { findings, touched } = run("[l](leak.md)");
      expect(findings).toEqual([warning("leak.md")]);
      expectNoOutsideAccess(touched);
    });

    it("warns for a symlinked directory in the middle of the path", () => {
      link("dir", "../../../outside/deep");
      const { findings, touched } = run("[l](dir/x.md) [m](dir/nope.md)");
      expect(findings).toEqual([warning("dir/x.md"), warning("dir/nope.md")]);
      expectNoOutsideAccess(touched);
    });

    it("warns for a chain inside -> outside", () => {
      link("first.md", "second.md");
      link("second.md", "../../../outside/secret.md");
      const { findings, touched } = run("[l](first.md)");
      expect(findings).toEqual([warning("first.md")]);
      expectNoOutsideAccess(touched);
    });

    it("warns for a dangling symlink that points outside, without a lookup", () => {
      link("gone.md", "../../../outside/nope.md");
      const { findings, touched } = run("[l](gone.md)");
      expect(findings).toEqual([warning("gone.md")]);
      expectNoOutsideAccess(touched);
    });

    it("warns for an absolute symlink target, existing or not", () => {
      link("abs.md", path.join(outside, "secret.md"));
      link("etc.md", "/etc/okf-kit-links-resolve-test.md");
      const { findings, touched } = run("[a](abs.md) [e](etc.md)");
      expect(findings).toEqual([warning("abs.md"), warning("etc.md")]);
      expectNoOutsideAccess(touched);
    });

    it("judges a `..` that follows a symlinked directory in the symlink's own target by the real directory", () => {
      // `dir/../secret.md` is outside/secret.md for the kernel; read as text
      // it would be the bundle's own `secret.md`, which does exist here.
      fs.writeFileSync(path.join(bundle, "secret.md"), "# decoy\n");
      link("dir", "../../../outside/deep");
      link("via.md", "dir/../secret.md");
      const { findings, touched } = run("[v](via.md)");
      expect(findings).toEqual([warning("via.md")]);
      expectNoOutsideAccess(touched);
    });

    it("warns for an absolute target that starts inside the repository and climbs out", () => {
      link("climb.md", `${repo}/../outside/secret.md`);
      const { findings, touched } = run("[c](climb.md)");
      expect(findings).toEqual([warning("climb.md")]);
      expectNoOutsideAccess(touched);
    });

    it("warns for a symlink to the directory above the repository", () => {
      link("up", "../../..");
      const { findings, touched } = run("[u](up/outside/secret.md)");
      expect(findings).toEqual([warning("up/outside/secret.md")]);
      expectNoOutsideAccess(touched);
    });

    it("says `bundle` when no repo root is known and the symlink leaves the bundle", () => {
      link("readme.md", "../../README.md");
      const { findings, touched } = run("[r](readme.md)", null);
      expect(findings).toEqual([warning("readme.md", "bundle")]);
      expectNoOutsideAccess(touched, bundle);
    });
  });

  describe("a symlink that stays inside the repository", () => {
    it("accepts a symlinked file that points at an existing file", () => {
      link("alias.md", "a.md");
      link("readme.md", "../../README.md");
      const { findings } = run("[a](alias.md) [r](readme.md)");
      expect(findings).toEqual([]);
    });

    it("accepts a symlinked directory in the middle of the path", () => {
      link("alias", "sub");
      fs.symlinkSync("docs", path.join(repo, "linkdir"));
      const { findings } = run("[b](alias/b.md) [a](../../linkdir/okf/a.md)");
      expect(findings).toEqual([]);
    });

    it("accepts a chain inside -> inside -> existing file", () => {
      link("first.md", "second.md");
      link("second.md", "a.md");
      const { findings } = run("[l](first.md)");
      expect(findings).toEqual([]);
    });

    it("accepts an absolute target spelled with the repository's physical path", () => {
      link("abs.md", path.join(repo, "README.md"));
      expect(run("[a](abs.md)").findings).toEqual([]);
    });

    it("accepts a symlink whose target climbs and comes back inside", () => {
      link("back.md", "../okf/sub/b.md");
      expect(run("[b](back.md)").findings).toEqual([]);
    });

    it("flags a dangling symlink that points to a missing file inside as an error", () => {
      link("dangling.md", "missing.md");
      const { findings } = run("[d](dangling.md)");
      expect(findings).toEqual([error("dangling.md")]);
    });

    it("flags a symlink with an empty target as an error (where the OS allows one)", (ctx) => {
      try {
        link("empty.md", "");
      } catch {
        ctx.skip();
      }
      expect(run("[e](empty.md)").findings).toEqual([error("empty.md")]);
    });

    it("flags a symlink to a missing file in a symlinked directory as an error", () => {
      link("alias", "sub");
      expect(run("[x](alias/nope.md)").findings).toEqual([
        error("alias/nope.md"),
      ]);
    });

    it("flags a link through a regular file as an error", () => {
      expect(run("[x](a.md/b.md)").findings).toEqual([error("a.md/b.md")]);
    });
  });

  describe("a symlink loop", () => {
    it("ends with the unresolved error after a bounded number of lookups", () => {
      link("one.md", "two.md");
      link("two.md", "one.md");
      link("self.md", "self.md");
      const { findings, touched } = run("[o](one.md) [s](self.md)");
      expect(findings).toEqual([error("one.md"), error("self.md")]);
      expect(touched.length).toBeLessThan(500);
    }, 5_000);
  });

  describe("without a repo root", () => {
    it("accepts a symlink inside the bundle and flags a dangling one", () => {
      link("alias.md", "a.md");
      link("dangling.md", "missing.md");
      const { findings } = run("[a](alias.md) [d](dangling.md)", null);
      expect(findings).toEqual([error("dangling.md")]);
    });

    it("never looks outside the bundle for a chain that leaves it", () => {
      link("first.md", "second.md");
      link("second.md", "../../../outside/secret.md");
      const { findings, touched } = run("[l](first.md)", null);
      expect(findings).toEqual([warning("first.md", "bundle")]);
      expectNoOutsideAccess(touched, bundle);
    });
  });

  describe("the check command, read the way its consumer does", () => {
    it("reports the symlink leaving the repository as a warning and not as an error", () => {
      link("leak.md", "../../../outside/secret.md");
      link("ok.md", "a.md");
      link("dangling.md", "missing.md");
      fs.writeFileSync(
        path.join(bundle, "doc.md"),
        "# doc\n\n[l](leak.md) [o](ok.md) [d](dangling.md)\n",
      );
      const result = runCli(["check", bundle, "--repo-root", repo, "--json"]);
      const parsed = JSON.parse(result.stdout) as {
        findings: Array<{ ruleId: string; severity: string; message: string }>;
      };
      const links = parsed.findings
        .filter((f) => f.ruleId === "links-resolve")
        .map((f) => [f.severity, f.message]);
      expect(links).toEqual([
        ["warning", "Link leaves the repository, not checked: `leak.md`"],
        ["error", "Link target does not resolve: `dangling.md`"],
      ]);
    });
  });
});
