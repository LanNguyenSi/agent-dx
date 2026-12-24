import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBundle } from "../src/bundle.js";
import { citationsResolveRule } from "../src/rules/citations-resolve.js";
import { frontmatterRefsResolveRule } from "../src/rules/frontmatter-refs-resolve.js";
import { linksResolveRule } from "../src/rules/links-resolve.js";
import { proseLineReferencesRule } from "../src/rules/prose-line-references.js";
import { sourcesFreshRule } from "../src/rules/sources-fresh.js";
import { sourcesShapeRule } from "../src/rules/sources-shape.js";
import type { BundleContext, Finding, Rule } from "../src/types.js";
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
   * Runs `rule` over a bundle holding `files` (paths relative to the bundle),
   * with spies on every lookup function. `touched` is every path string the
   * spied functions saw after the spies were installed. `prepare` adjusts the
   * loaded context (a companion map, an opt-in flag) before the rule runs.
   */
  function runRule(
    rule: Rule,
    files: Record<string, string>,
    repoRoot: string | null = repo,
    prepare?: (ctx: BundleContext) => void,
    bundleDir: string = bundle,
  ) {
    for (const [rel, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(bundle, rel), content);
    }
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
    const ctx = loadBundle(bundleDir, repoRoot ?? undefined);
    prepare?.(ctx);
    const findings = rule.run(ctx);
    vi.restoreAllMocks();
    return { findings, touched };
  }

  /** `runRule` for the link rule over a doc.md holding `body`. */
  function run(body: string, repoRoot: string | null = repo) {
    return runRule(
      linksResolveRule,
      { "doc.md": `# doc\n\n${body}\n` },
      repoRoot,
    );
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

  // The other rules that look a repository path up on disk share the walk.
  // A symlink inside the bundle that leads out of the repository is a warning
  // (never an error) and its target is not looked at; one that stays inside
  // is followed, with the findings a plain file gets. The rows differ only in
  // the rule, the doc that names the link, and what that rule says.
  interface OtherRule {
    name: string;
    rule: Rule;
    files: (target: string) => Record<string, string>;
    prepare?: (ctx: BundleContext) => void;
    /** Extra fixture, run before the rule: files only this row needs. */
    setup?: (target: string) => void;
    outside: (target: string) => Finding[];
    inside: (target: string) => Finding[];
  }

  const frontmatter = (fields: string, body = "# doc\n") =>
    `---\ntype: reference\n${fields}---\n\n${body}`;
  const finding = (
    ruleId: string,
    severity: Finding["severity"],
    message: string,
  ): Finding => ({ ruleId, severity, file: "doc.md", message });
  const enableProse = (ctx: BundleContext) => {
    ctx.proseLineReferences = { strict: false };
  };

  const OTHER_RULES: OtherRule[] = [
    {
      name: "citations-resolve",
      rule: citationsResolveRule,
      files: (t) => ({ "doc.md": `# doc\n\nSee \`${t}:1\`.\n` }),
      outside: (t) => [
        finding(
          "citations-resolve",
          "warning",
          `\`${t}:1\`: ${t} leaves the repository, not checked [target-outside-repository]`,
        ),
      ],
      inside: () => [],
    },
    {
      // The citation names the link through a `sources` entry (the
      // `sources` lookup runs before the other candidates).
      name: "citations-resolve (plain citation through a sources entry)",
      rule: citationsResolveRule,
      files: (t) => ({
        "doc.md": frontmatter(
          `sources:\n  - docs/okf/${t}\n`,
          `# doc\n\nSee \`${t}:1\`.\n`,
        ),
      }),
      outside: (t) => [
        finding(
          "citations-resolve",
          "warning",
          `\`${t}:1\`: ${t} leaves the repository, not checked [target-outside-repository]`,
        ),
      ],
      inside: () => [],
    },
    {
      name: "citations-resolve (heading-section citation)",
      rule: citationsResolveRule,
      files: (t) => ({ "doc.md": `# doc\n\nSee \`${t}:#a\`.\n` }),
      outside: (t) => [
        finding(
          "citations-resolve",
          "warning",
          `\`${t}:#a\`: ${t} leaves the repository, not checked [target-outside-repository]`,
        ),
      ],
      // The file behind the link is read like a plain file's: a.md is a
      // lone heading, so its section is empty.
      inside: (t) => [
        {
          ...finding(
            "citations-resolve",
            "warning",
            `\`${t}:#a\`: section under heading "a" (line 1) has no non-blank content before the next heading [heading-section-empty]`,
          ),
          detail: `resolvedTo: docs/okf/${t}`,
        },
      ],
    },
    {
      name: "citations-resolve (short-form citation)",
      rule: citationsResolveRule,
      files: (t) => ({ "doc.md": `# doc\n\nSee \`${t}:1\` and :1-1.\n` }),
      outside: (t) => [
        finding(
          "citations-resolve",
          "warning",
          `\`${t}:1\`: ${t} leaves the repository, not checked [target-outside-repository]`,
        ),
        finding(
          "citations-resolve",
          "warning",
          `\`${t}:1-1 (short-form)\`: ${t} leaves the repository, not checked [target-outside-repository]`,
        ),
      ],
      inside: () => [],
    },
    {
      name: "citations-resolve (footnote line citation)",
      rule: citationsResolveRule,
      files: (t) => ({
        "index.md": '---\nokf_version: "0.2"\n---\n\n# idx\n',
        "doc.md": frontmatter(
          `sources:\n  - id: s\n    resource: docs/okf/${t}\n`,
          "# doc\n\nCited.[^s]\n\n[^s]: Lines, `L99`.\n",
        ),
      }),
      // The footnote form skips what sources-shape reports; behind the link
      // (one line long) line 99 would otherwise be drift.
      outside: () => [],
      inside: (t) => [
        {
          ...finding(
            "citations-resolve",
            "warning",
            `\`docs/okf/${t}:99 (footnote [^s])\`: citation exceeds file length (1 line(s)) [range-exceeds-file]`,
          ),
          detail: `resolvedTo: docs/okf/${t}`,
        },
      ],
    },
    {
      name: "prose-line-references",
      rule: proseLineReferencesRule,
      files: (t) => ({
        "doc.md": frontmatter("", `# doc\n\nSee \`${t}\` line 1 here.\n`),
      }),
      prepare: enableProse,
      outside: (t) => [
        finding(
          "prose-line-references",
          "warning",
          `\`line 1\` (doc line 7): nearest file mention \`${t}\` leaves the repository, not checked [unresolvable]`,
        ),
      ],
      inside: () => [],
    },
    {
      name: "frontmatter-refs-resolve",
      rule: frontmatterRefsResolveRule,
      files: (t) => ({ "doc.md": frontmatter(`derived_from:\n  - ${t}\n`) }),
      outside: (t) => [
        finding(
          "frontmatter-refs-resolve",
          "warning",
          `\`derived_from[0]\` reference leaves the repository, not checked: \`${t}\``,
        ),
      ],
      inside: () => [],
    },
    {
      name: "frontmatter-refs-resolve (companion ref)",
      rule: frontmatterRefsResolveRule,
      files: (t) => ({
        "doc.md": frontmatter(`derived_from:\n  - comp:${t}\n`),
      }),
      prepare: (ctx) => {
        ctx.companions = new Map([["comp", path.join(repo, "comp")]]);
      },
      setup: () => fs.mkdirSync(path.join(repo, "comp")),
      outside: (t) => [
        finding(
          "frontmatter-refs-resolve",
          "warning",
          `\`derived_from[0]\` reference leaves the repository, not checked: \`comp:${t}\``,
        ),
      ],
      inside: () => [],
    },
    {
      name: "sources-shape",
      rule: sourcesShapeRule,
      files: (t) => ({
        "doc.md": frontmatter(`sources:\n  - docs/okf/${t}\n`),
      }),
      outside: (t) => [
        finding(
          "sources-shape",
          "warning",
          `Source path leaves the repository, not checked: \`docs/okf/${t}\``,
        ),
      ],
      inside: () => [],
    },
    {
      name: "sources-fresh",
      rule: sourcesFreshRule,
      files: (t) => ({
        "doc.md": frontmatter(
          `timestamp: "2026-01-01T00:00:00Z"\nsources:\n  - docs/okf/${t}\n`,
        ),
      }),
      // An outside source is skipped like a missing one (sources-shape owns
      // the report); an inside one is looked up in git like a plain file,
      // and this fixture is not under version control.
      outside: () => [],
      inside: (t) => [
        finding(
          "sources-fresh",
          "notice",
          `untracked by git, staleness unknown: \`docs/okf/${t}\``,
        ),
      ],
    },
  ];

  describe.each(OTHER_RULES)("$name", (row) => {
    // Where the row's link lives: the bundle, or the companion dir.
    const linkDir = () =>
      row.name.includes("companion") ? path.join(repo, "comp") : bundle;
    const place = (target: string) => {
      row.setup?.(target);
      const dir = linkDir();
      fs.mkdirSync(dir, { recursive: true });
      return (name: string, to: string) =>
        fs.symlinkSync(to, path.join(dir, name));
    };
    const relOutside = () => path.relative(linkDir(), outside);

    it("warns for a symlink that leaves the repository and does not look at its target", () => {
      const mk = place("leak.md");
      mk("leak.md", path.join(relOutside(), "secret.md"));
      const { findings, touched } = runRule(
        row.rule,
        row.files("leak.md"),
        repo,
        row.prepare,
      );
      expect(findings).toEqual(row.outside("leak.md"));
      expectNoOutsideAccess(touched);
    });

    it("warns for a symlinked directory in the middle of the path", () => {
      const mk = place("dir/x.md");
      mk("dir", path.join(relOutside(), "deep"));
      const { findings, touched } = runRule(
        row.rule,
        row.files("dir/x.md"),
        repo,
        row.prepare,
      );
      expect(findings).toEqual(row.outside("dir/x.md"));
      expectNoOutsideAccess(touched);
    });

    it("follows a symlink that stays inside the repository like a plain file", () => {
      const mk = place("alias.md");
      fs.writeFileSync(path.join(linkDir(), "a.md"), "# a\n");
      mk("alias.md", "a.md");
      const { findings } = runRule(
        row.rule,
        row.files("alias.md"),
        repo,
        row.prepare,
      );
      expect(findings).toEqual(row.inside("alias.md"));
    });
  });

  describe("frontmatter-refs-resolve: the bound is the repository when one is known", () => {
    const derivedFrom = {
      "doc.md": frontmatter("derived_from:\n  - readme.md\n"),
    };

    it("follows a symlink that leaves the bundle but stays inside the repository", () => {
      link("readme.md", "../../README.md");
      const { findings } = runRule(frontmatterRefsResolveRule, derivedFrom);
      expect(findings).toEqual([]);
    });

    it("judges the same symlink against the bundle when no repo root is known", () => {
      link("readme.md", "../../README.md");
      const { findings, touched } = runRule(
        frontmatterRefsResolveRule,
        derivedFrom,
        null,
      );
      expect(findings).toEqual([
        finding(
          "frontmatter-refs-resolve",
          "warning",
          "`derived_from[0]` reference leaves the bundle, not checked: `readme.md`",
        ),
      ]);
      expectNoOutsideAccess(touched, bundle);
    });
  });

  describe("frontmatter-refs-resolve: a companion dir inside the repository", () => {
    const companion = (ctx: BundleContext) => {
      ctx.companions = new Map([["comp", path.join(repo, "comp")]]);
    };
    const compRef = (name: string) => ({
      "doc.md": frontmatter(`derived_from:\n  - comp:${name}\n`),
    });

    it("follows a symlink that leaves the companion dir but stays inside the repository", () => {
      fs.mkdirSync(path.join(repo, "comp"));
      fs.symlinkSync("../README.md", path.join(repo, "comp", "alias.md"));
      const { findings } = runRule(
        frontmatterRefsResolveRule,
        compRef("alias.md"),
        repo,
        companion,
      );
      expect(findings).toEqual([]);
    });

    it("follows a symlink that stays inside the repository when the companion dir is spelled through an alias of it", () => {
      const aliasHome = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-alias-")),
      );
      try {
        fs.symlinkSync(tmp, path.join(aliasHome, "tmp"));
        fs.mkdirSync(path.join(repo, "comp"));
        fs.symlinkSync("../README.md", path.join(repo, "comp", "alias.md"));
        const { findings } = runRule(
          frontmatterRefsResolveRule,
          compRef("alias.md"),
          repo,
          (ctx) => {
            ctx.companions = new Map([
              ["comp", path.join(aliasHome, "tmp", "repo", "comp")],
            ]);
          },
        );
        expect(findings).toEqual([]);
      } finally {
        fs.rmSync(aliasHome, { recursive: true, force: true });
      }
    });

    it("keeps the companion dir as the bound when it is an ancestor of the repository", () => {
      // The symlink leaves the repository but stays inside the companion dir,
      // which is the bound the user declared.
      fs.symlinkSync(
        path.join("..", "..", "..", "outside", "secret.md"),
        path.join(bundle, "x.md"),
      );
      const { findings } = runRule(
        frontmatterRefsResolveRule,
        {
          "doc.md": frontmatter("derived_from:\n  - comp:repo/docs/okf/x.md\n"),
        },
        repo,
        (ctx) => {
          ctx.companions = new Map([["comp", tmp]]);
        },
      );
      expect(findings).toEqual([]);
    });

    it("keeps the companion dir as the bound when no repo root is known", () => {
      fs.mkdirSync(path.join(repo, "comp"));
      fs.symlinkSync("../README.md", path.join(repo, "comp", "alias.md"));
      const { findings } = runRule(
        frontmatterRefsResolveRule,
        compRef("alias.md"),
        null,
        companion,
      );
      expect(findings).toEqual([
        finding(
          "frontmatter-refs-resolve",
          "warning",
          "`derived_from[0]` reference leaves companion `comp`, not checked: `comp:alias.md`",
        ),
      ]);
    });

    it("keeps the companion dir as the bound when it lies outside the repository", () => {
      fs.mkdirSync(path.join(outside, "comp"));
      fs.symlinkSync("../secret.md", path.join(outside, "comp", "alias.md"));
      const { findings, touched } = runRule(
        frontmatterRefsResolveRule,
        compRef("alias.md"),
        repo,
        (ctx) => {
          ctx.companions = new Map([["comp", path.join(outside, "comp")]]);
        },
      );
      expect(findings).toEqual([
        finding(
          "frontmatter-refs-resolve",
          "warning",
          "`derived_from[0]` reference leaves companion `comp`, not checked: `comp:alias.md`",
        ),
      ]);
      expect(touched).not.toContain(path.join(outside, "secret.md"));
    });
  });

  // The bundle path or --repo-root may be spelled through an alias of the
  // repository (`/tmp` for `/private/tmp`, a symlinked checkout) while git
  // reports the root physically. Candidates built from the spelled path must
  // still never reach outside the repository.
  describe("a bundle spelled through an alias of the repository", () => {
    let aliasHome: string;
    let aliasBundle: string;
    let aliasRepo: string;

    beforeEach(() => {
      aliasHome = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-alias-")),
      );
      fs.symlinkSync(tmp, path.join(aliasHome, "tmp"));
      aliasRepo = path.join(aliasHome, "tmp", "repo");
      aliasBundle = path.join(aliasRepo, "docs", "okf");
    });

    afterEach(() => {
      fs.rmSync(aliasHome, { recursive: true, force: true });
    });

    // Looking up the ancestors of the repository (to learn it is the same
    // directory) is the only access above it that is allowed.
    const expectNothingOutsideTheRepository = (touched: string[]) => {
      expect(touched.length).toBeGreaterThan(0);
      const physical = (p: string) => {
        const abs = path.resolve(p);
        return abs === aliasHome || abs.startsWith(aliasHome + path.sep)
          ? path.join(tmp, path.relative(path.join(aliasHome, "tmp"), abs))
          : abs;
      };
      for (const p of touched.map(physical)) {
        const rel = path.relative(repo, p);
        const inside = rel !== ".." && !rel.startsWith(".." + path.sep);
        const ancestor = path.relative(p, repo).split(path.sep)[0] !== "..";
        expect(inside || ancestor).toBe(true);
      }
    };

    const ROWS = OTHER_RULES.filter((row) =>
      [
        "citations-resolve",
        "citations-resolve (short-form citation)",
        "prose-line-references",
      ].includes(row.name),
    );

    describe.each(ROWS)("$name", (row) => {
      it("warns for a symlink that leaves the repository and does not look at its target", () => {
        fs.symlinkSync(
          path.join("..", "..", "..", "outside", "secret.md"),
          path.join(bundle, "leak.md"),
        );
        const { findings, touched } = runRule(
          row.rule,
          row.files("leak.md"),
          repo,
          row.prepare,
          aliasBundle,
        );
        expect(findings).toEqual(row.outside("leak.md"));
        expectNothingOutsideTheRepository(touched);
      });

      it("follows a symlink that stays inside the repository like a plain file", () => {
        fs.symlinkSync("a.md", path.join(bundle, "alias.md"));
        const { findings } = runRule(
          row.rule,
          row.files("alias.md"),
          repo,
          row.prepare,
          aliasBundle,
        );
        expect(findings).toEqual(row.inside("alias.md"));
      });

      it("warns for a directory link that leads out of the repository and does not look at its target", () => {
        // Line 1 of the file behind the link is blank: following it would
        // report that, refusing it reports not checked.
        fs.writeFileSync(path.join(outside, "secret.ts"), "\nsecret\n");
        fs.symlinkSync(outside, path.join(bundle, "linkdir"));
        const { findings, touched } = runRule(
          row.rule,
          row.files("linkdir/secret.ts"),
          repo,
          row.prepare,
          aliasBundle,
        );
        expect(findings).toEqual(row.outside("linkdir/secret.ts"));
        expectNothingOutsideTheRepository(touched);
      });
    });

    describe.each(ROWS)(
      "$name, bundle reached through a link to a subdirectory of the repository",
      (row) => {
        it("warns for a directory link that leads out of the repository and does not look at its target", () => {
          const subHome = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-subalias-")),
          );
          try {
            fs.symlinkSync(path.join(repo, "docs"), path.join(subHome, "docs"));
            const subBundle = path.join(subHome, "docs", "okf");
            fs.writeFileSync(path.join(outside, "secret.ts"), "\nsecret\n");
            fs.symlinkSync(outside, path.join(bundle, "linkdir"));
            const { findings, touched } = runRule(
              row.rule,
              row.files("linkdir/secret.ts"),
              repo,
              row.prepare,
              subBundle,
            );
            expect(findings).toEqual(row.outside("linkdir/secret.ts"));
            // The only access above the repository is resolving the
            // ancestors of the repository; spellings through the
            // subdirectory link count as their physical paths.
            expect(touched.length).toBeGreaterThan(0);
            for (const p of touched) {
              const abs = path.resolve(p);
              const docs = path.join(subHome, "docs");
              const physical =
                abs === docs || abs.startsWith(docs + path.sep)
                  ? path.join(path.join(repo, "docs"), path.relative(docs, abs))
                  : abs;
              const rel = path.relative(repo, physical);
              const inside = rel !== ".." && !rel.startsWith(".." + path.sep);
              const ancestor =
                path.relative(physical, repo).split(path.sep)[0] !== "..";
              expect(inside || ancestor).toBe(true);
            }
          } finally {
            fs.rmSync(subHome, { recursive: true, force: true });
          }
        });
      },
    );

    describe("frontmatter-refs-resolve", () => {
      const derivedFrom = {
        "doc.md": frontmatter("derived_from:\n  - readme.md\n"),
      };

      it("follows a symlink that leaves the bundle but stays inside the repository", () => {
        fs.symlinkSync("../../README.md", path.join(bundle, "readme.md"));
        const { findings } = runRule(
          frontmatterRefsResolveRule,
          derivedFrom,
          repo,
          undefined,
          aliasBundle,
        );
        expect(findings).toEqual([]);
      });

      it("follows a symlink that stays inside the repository when --repo-root is spelled as the alias", () => {
        fs.symlinkSync("../../README.md", path.join(bundle, "readme.md"));
        const { findings } = runRule(
          frontmatterRefsResolveRule,
          derivedFrom,
          aliasRepo,
          undefined,
          bundle,
        );
        expect(findings).toEqual([]);
      });

      it("warns for a symlink that leaves the repository and does not look at its target", () => {
        fs.symlinkSync(
          path.join("..", "..", "..", "outside", "secret.md"),
          path.join(bundle, "readme.md"),
        );
        const { findings, touched } = runRule(
          frontmatterRefsResolveRule,
          derivedFrom,
          repo,
          undefined,
          aliasBundle,
        );
        expect(findings).toEqual([
          finding(
            "frontmatter-refs-resolve",
            "warning",
            "`derived_from[0]` reference leaves the repository, not checked: `readme.md`",
          ),
        ]);
        expectNothingOutsideTheRepository(touched);
      });
    });

    it("judges a --repo-root spelled as the alias the same way", () => {
      fs.symlinkSync(
        path.join("..", "..", "..", "outside", "secret.md"),
        path.join(bundle, "leak.md"),
      );
      const row = ROWS[0];
      const { findings, touched } = runRule(
        row.rule,
        row.files("leak.md"),
        aliasRepo,
        row.prepare,
        bundle,
      );
      expect(findings).toEqual(row.outside("leak.md"));
      expectNothingOutsideTheRepository(touched);
    });

    it("counts an absolute symlink target spelled through the alias as leaving, as links-resolve does", () => {
      fs.symlinkSync(
        path.join(aliasRepo, "README.md"),
        path.join(bundle, "abs.md"),
      );
      const row = ROWS[0];
      const { findings } = runRule(
        row.rule,
        row.files("abs.md"),
        repo,
        row.prepare,
        aliasBundle,
      );
      expect(findings).toEqual(row.outside("abs.md"));
    });
  });

  describe("frontmatter-refs-resolve for a bundle outside the repository root", () => {
    it("follows a symlink that stays inside the bundle, without the repository's bound", () => {
      const detached = path.join(tmp, "detached");
      fs.mkdirSync(detached);
      fs.writeFileSync(path.join(detached, "a.md"), "# a\n");
      fs.symlinkSync("a.md", path.join(detached, "alias.md"));
      fs.writeFileSync(
        path.join(detached, "doc.md"),
        frontmatter("derived_from:\n  - alias.md\n"),
      );
      const { findings } = runRule(
        frontmatterRefsResolveRule,
        {},
        repo,
        undefined,
        detached,
      );
      expect(findings).toEqual([]);
    });
  });

  describe("citations-resolve for a bundle outside the repository root", () => {
    it("still resolves a citation relative to the bundle, without the repository's bound", () => {
      // The bundle sits next to the repository, not in it: its candidates
      // are not under the repo root and are looked up as they always were,
      // a symlink in it that points anywhere included.
      const detached = path.join(tmp, "detached");
      fs.mkdirSync(detached);
      fs.writeFileSync(path.join(outside, "lines.ts"), "one\ntwo\nthree\n");
      fs.symlinkSync(
        path.join("..", "outside", "lines.ts"),
        path.join(detached, "lines.ts"),
      );
      fs.writeFileSync(
        path.join(detached, "doc.md"),
        frontmatter("", "# doc\n\nSee `lines.ts:9`.\n"),
      );
      const { findings } = runRule(
        citationsResolveRule,
        {},
        repo,
        undefined,
        detached,
      );
      expect(findings).toEqual([
        {
          ...finding(
            "citations-resolve",
            "warning",
            "`lines.ts:9`: citation exceeds file length (3 line(s)) [range-exceeds-file]",
          ),
          detail: "resolvedTo: ../detached/lines.ts",
        },
      ]);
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
