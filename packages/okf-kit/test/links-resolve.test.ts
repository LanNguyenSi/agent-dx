import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { renderText } from "../src/report.js";
import { linksResolveRule } from "../src/rules/links-resolve.js";
import { loadFixture } from "./helpers.js";

describe("links-resolve", () => {
  it("finds zero violations in valid-bundle, including the cross-directory relative link", () => {
    const ctx = loadFixture("valid-bundle");
    expect(linksResolveRule.run(ctx)).toEqual([]);
  });

  it("flags a link target that does not resolve", () => {
    const findings = linksResolveRule.run(loadFixture("broken-link"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "links-resolve",
      severity: "error",
      file: "doc.md",
    });
  });

  it("resolves a leading-slash target against the bundle root", () => {
    // other.md exists at the bundle root, so /other.md resolves even though
    // it starts with a slash. no-absolute-links.test.ts covers the warning.
    const findings = linksResolveRule.run(loadFixture("absolute-link"));
    expect(findings).toEqual([]);
  });

  it("flags a broken link that carries a quoted title", () => {
    const findings = linksResolveRule.run(loadFixture("broken-link-titled"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "links-resolve",
      severity: "error",
      file: "doc.md",
    });
  });

  it("flags a broken link written in angle-bracket form", () => {
    const findings = linksResolveRule.run(loadFixture("broken-link-angle"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      ruleId: "links-resolve",
      severity: "error",
      file: "doc.md",
    });
  });
});

describe("links-resolve bounds", () => {
  let repo: string;
  let bundle: string;

  // <tmp>/outer.md            (outside the repository)
  // <tmp>/repo/README.md      (inside the repository, outside the bundle)
  // <tmp>/repo/docs/okf/      (the bundle: a.md, sub/b.md, doc.md)
  beforeEach(() => {
    const tmp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-links-")),
    );
    repo = path.join(tmp, "repo");
    bundle = path.join(repo, "docs", "okf");
    fs.mkdirSync(path.join(bundle, "sub"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "outer.md"), "# outer\n");
    fs.writeFileSync(path.join(repo, "README.md"), "# readme\n");
    fs.writeFileSync(path.join(bundle, "a.md"), "# a\n");
    fs.writeFileSync(path.join(bundle, "sub", "b.md"), "# b\n");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(path.dirname(repo), { recursive: true, force: true });
  });

  // `null` means no repo root is known (an omitted argument would take the default).
  function run(body: string, repoRoot: string | null = repo) {
    fs.writeFileSync(path.join(bundle, "doc.md"), `# doc\n\n${body}\n`);
    return linksResolveRule.run(loadBundle(bundle, repoRoot ?? undefined));
  }

  for (const [label, known] of [
    ["with a repo root", true],
    ["without a repo root", false],
  ] as const) {
    describe(label, () => {
      const root = () => (known ? repo : null);

      it("accepts a link to an existing file in the bundle", () => {
        expect(
          run("[a](a.md) [b](sub/b.md) [up](sub/../a.md)", root()),
        ).toEqual([]);
      });

      it("flags a link to a missing file in the bundle as an error", () => {
        const findings = run("[x](nope.md)", root());
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          ruleId: "links-resolve",
          severity: "error",
          file: "doc.md",
          message: "Link target does not resolve: `nope.md`",
        });
      });

      it("resolves a leading-slash link against the bundle root", () => {
        expect(run("[a](/a.md) [b](/sub/b.md)", root())).toEqual([]);
        const findings = run("[x](/nope.md)", root());
        expect(findings).toHaveLength(1);
        expect(findings[0].severity).toBe("error");
      });
    });
  }

  describe("with a repo root", () => {
    it("accepts an existing file outside the bundle but inside the repository", () => {
      expect(run("[readme](../../README.md)")).toEqual([]);
    });

    it("flags a missing file outside the bundle but inside the repository as an error", () => {
      const findings = run("[x](../../MISSING.md)");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        severity: "error",
        message: "Link target does not resolve: `../../MISSING.md`",
      });
    });

    it("warns about a link that leaves the repository and does not look it up", () => {
      const spy = vi.spyOn(fs, "existsSync");
      // `outer.md` exists, so a lookup would have found it.
      const findings = run("[o](../../../outer.md)");
      expect(findings).toEqual([
        {
          ruleId: "links-resolve",
          severity: "warning",
          file: "doc.md",
          message:
            "Link leaves the repository, not checked: `../../../outer.md`",
        },
      ]);
      expect(spy).not.toHaveBeenCalled();
    });

    it("warns, without a lookup, for a leading-slash link that climbs out of the repository", () => {
      const spy = vi.spyOn(fs, "existsSync");
      const findings = run("[o](/../../../outer.md)");
      expect(findings).toHaveLength(1);
      expect(findings[0].severity).toBe("warning");
      expect(spy).not.toHaveBeenCalled();
    });

    it("does not treat a sibling directory that shares the repository's name prefix as inside", () => {
      const sibling = `${repo}-other`;
      fs.mkdirSync(sibling);
      fs.writeFileSync(path.join(sibling, "x.md"), "# x\n");
      const spy = vi.spyOn(fs, "existsSync");
      const findings = run("[x](../../../repo-other/x.md)");
      expect(findings).toHaveLength(1);
      expect(findings[0].severity).toBe("warning");
      expect(spy).not.toHaveBeenCalled();
    });

    it("still checks every in-repository link when one link leaves it", () => {
      const findings = run("[o](../../../outer.md) [x](nope.md) [a](a.md)");
      expect(findings.map((f) => f.severity)).toEqual(["warning", "error"]);
    });

    it("still checks the bundle's own links when the bundle sits outside the given root", () => {
      const other = path.join(path.dirname(repo), "repo2");
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, "x.md"), "# x\n");
      expect(
        run("[a](a.md) [x](../../../repo2/x.md) [m](nope.md)", other).map(
          (f) => f.message,
        ),
      ).toEqual(["Link target does not resolve: `nope.md`"]);
    });
  });

  describe("without a repo root", () => {
    it("warns about an existing file outside the bundle and does not look it up", () => {
      const spy = vi.spyOn(fs, "existsSync");
      const findings = run("[readme](../../README.md)", null);
      expect(findings).toEqual([
        {
          ruleId: "links-resolve",
          severity: "warning",
          file: "doc.md",
          message: "Link leaves the bundle, not checked: `../../README.md`",
        },
      ]);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("a name that starts with two dots", () => {
    // `..draft.md` is a file name, not a parent directory.
    it("checks an existing file in the bundle and finds nothing", () => {
      fs.writeFileSync(path.join(bundle, "..draft.md"), "# draft\n");
      expect(run("[d](..draft.md)")).toEqual([]);
      expect(run("[d](..draft.md)", null)).toEqual([]);
    });

    it("flags a missing one in the bundle as an error, not as a link that leaves it", () => {
      for (const root of [repo, null]) {
        const findings = run("[d](..gone.md)", root);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          severity: "error",
          message: "Link target does not resolve: `..gone.md`",
        });
      }
    });
  });

  describe("symlinked spellings of the bundle and the repository root", () => {
    // git reports the repository root as a physical path; the bundle argument
    // keeps whatever spelling the operator typed.
    let alias: string;

    beforeEach(() => {
      alias = path.join(path.dirname(repo), "alias");
      fs.symlinkSync(repo, alias);
    });

    const spellings: Array<[string, () => [string, string]]> = [
      ["physical bundle, physical root", () => [bundle, repo]],
      ["aliased bundle, physical root", () => [bundleVia(), repo]],
      ["physical bundle, aliased root", () => [bundle, alias]],
      ["aliased bundle, aliased root", () => [bundleVia(), alias]],
    ];

    function bundleVia(): string {
      return path.join(alias, "docs", "okf");
    }

    function check(body: string, bundleArg: string, root: string) {
      fs.writeFileSync(path.join(bundle, "doc.md"), `# doc\n\n${body}\n`);
      return linksResolveRule.run(loadBundle(bundleArg, root));
    }

    for (const [label, spelling] of spellings) {
      describe(label, () => {
        it("accepts a link to an existing file in the bundle and in the repository", () => {
          const [bundleArg, root] = spelling();
          expect(
            check("[a](a.md) [readme](../../README.md)", bundleArg, root),
          ).toEqual([]);
        });

        it("flags a missing file in the repository as an error", () => {
          const [bundleArg, root] = spelling();
          const findings = check("[x](../../MISSING.md)", bundleArg, root);
          expect(findings.map((f) => [f.severity, f.message])).toEqual([
            ["error", "Link target does not resolve: `../../MISSING.md`"],
          ]);
        });

        it("warns about a link that leaves the repository and does not look it up", () => {
          const [bundleArg, root] = spelling();
          const spy = vi.spyOn(fs, "existsSync");
          const findings = check("[o](../../../outer.md)", bundleArg, root);
          expect(findings.map((f) => f.severity)).toEqual(["warning"]);
          expect(spy).not.toHaveBeenCalled();
        });
      });
    }

    it("treats a symlinked bundle argument without a repo root as the bundle bound", () => {
      fs.writeFileSync(
        path.join(bundle, "doc.md"),
        "# doc\n\n[a](a.md) [x](nope.md) [r](../../README.md)\n",
      );
      const findings = linksResolveRule.run(loadBundle(bundleVia()));
      expect(findings.map((f) => [f.severity, f.message])).toEqual([
        ["error", "Link target does not resolve: `nope.md`"],
        ["warning", "Link leaves the bundle, not checked: `../../README.md`"],
      ]);
    });
  });

  it("echoes the link target raw in the finding and prints it escaped", () => {
    // `%1B` and `%0A` percent-decode to ESC and LF inside the target.
    const findings = run("[x](nope%1B%0Aforged.md)");
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("nope\u001b\nforged.md");
    const text = renderText(bundle, findings);
    expect(text).toContain("`nope\\x1b\\x0aforged.md`");
    expect(text.split("\n")).toHaveLength(3);
  });
});
