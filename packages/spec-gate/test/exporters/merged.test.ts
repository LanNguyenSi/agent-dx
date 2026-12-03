/**
 * `spec-gate export --format ow` over temporary git repositories: merged,
 * not merged, changed after the merge (a byte order mark and a line ending
 * included), draft, a symbolic link in the work tree, a linked repository
 * directory; the golden output, its determinism and the rule that a
 * forbidden path never enters `allowed_changes_hint`.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../lint/helpers.js";
import {
  FIXTURES,
  POISONED_BINDINGS,
  REMOTE_MAIN,
  REVERSED_BINDINGS,
  SPEC_REL,
  exportArgs,
  fixtureText,
  makeMergedRepo,
  type MergedRepoOptions,
} from "./repo.js";

vi.setConfig({ testTimeout: 60_000 });

const GOLDEN = fs.readFileSync(path.join(FIXTURES, "golden.yaml"), "utf8");

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function mergedRepo(options: MergedRepoOptions = {}) {
  const repo = await makeMergedRepo(options);
  roots.push(repo.dir);
  return repo;
}

const EXPORT_TIMEOUT_MS = 60_000;

/** The briefing without its `spec_ref` line: the commit id is not part of it. */
const dropRef = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !line.startsWith("spec_ref:"))
    .join("\n");

describe("spec-gate export --format ow and a symlinked spec directory", () => {
  it("refuses a spec directory that is a link even when it points inside the repository", async () => {
    const repo = await mergedRepo();
    const link = path.join(repo.dir, "specs", "s1-link");
    fs.symlinkSync(repo.spec, link);
    for (const suffix of ["", "/", "/."]) {
      const run = await runCli(
        [
          "export",
          ...exportArgs(repo).map((a) =>
            a === repo.spec ? `${link}${suffix}` : a,
          ),
        ],
        EXPORT_TIMEOUT_MS,
      );
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("spec-dir-invalid");
      expect(run.stderr).toContain(
        `${link}${suffix} is a symlink, refusing to read it`,
      );
    }
    const real = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(real.code).toBe(0);
  });
});

describe("spec-gate export --format ow and a missing or non-directory spec path", () => {
  it("keeps the outcome for a missing path and a regular file", async () => {
    const repo = await mergedRepo();
    const swap = (to: string) =>
      exportArgs(repo).map((a) => (a === repo.spec ? to : a));
    const missing = path.join(repo.dir, "specs", "nope");
    const first = await runCli(["export", ...swap(missing)], EXPORT_TIMEOUT_MS);
    expect(first.code).toBe(2);
    expect(first.stdout).toBe("");
    expect(first.stderr).toContain("spec-dir-invalid");
    expect(first.stderr).toContain(`${missing} does not exist`);
    const file = path.join(repo.dir, "specs", "plain-file");
    fs.writeFileSync(file, "x");
    const second = await runCli(["export", ...swap(file)], EXPORT_TIMEOUT_MS);
    expect(second.code).toBe(2);
    expect(second.stdout).toBe("");
    expect(second.stderr).toContain("not-merged");
    expect(second.stderr).toContain("specs/plain-file/spec.md is not merged");
  });
});

describe("spec-gate export --format ow", () => {
  it("prints the golden briefing of a spec merged unchanged on the default branch", async () => {
    const repo = await mergedRepo();
    const run = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(GOLDEN);
    expect(run.stdout).toContain("digest: sha256:");
    expect(run.stdout).toContain(`spec_ref: specs/s1@${repo.commit}\n`);
  });

  it("prints byte-identical output twice in a row", async () => {
    const repo = await mergedRepo();
    const first = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    const second = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(second.stdout).toBe(first.stdout);
  });

  it("does not see the insertion order of bindings.yaml", async () => {
    const plain = await mergedRepo();
    const shuffled = await mergedRepo({ bindings: REVERSED_BINDINGS });
    const a = await runCli(["export", ...exportArgs(plain)], EXPORT_TIMEOUT_MS);
    const b = await runCli(
      ["export", ...exportArgs(shuffled)],
      EXPORT_TIMEOUT_MS,
    );
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    // The merge commit id differs (the committed bindings differ); the
    // briefing itself must not see the order.
    expect(dropRef(b.stdout)).toBe(dropRef(a.stdout));
  });

  it("keeps forbidden paths out of the hint when a binding names them", async () => {
    const repo = await mergedRepo({ bindings: POISONED_BINDINGS });
    const run = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    // The hint is the last key: the block runs to the end of the document.
    const hint = (text: string): string =>
      text.split("allowed_changes_hint:\n")[1] ?? "";
    expect(hint(run.stdout)).toContain("  - test/auth.test.ts\n");
    expect(hint(run.stdout)).not.toContain("spec.md");
    expect(hint(run.stdout)).not.toContain("testplan.yaml");
    expect(hint(run.stdout)).not.toContain("src/legacy.ts");
    // The whole hint is the golden one: the three poisoned paths are gone
    // and every clean binding path is still there.
    expect(hint(run.stdout)).toBe(hint(GOLDEN));
    // And nothing else in the briefing changed either.
    expect(dropRef(run.stdout)).toBe(dropRef(GOLDEN));
  });

  // Each of the three files is compared on its own: a check that skips
  // one of them would let that file differ from the default branch.
  const CHANGES = [
    [
      "that only adds a byte order mark",
      (file: string) => {
        fs.writeFileSync(
          file,
          Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            fs.readFileSync(file),
          ]),
        );
      },
    ],
    [
      "that only changes line endings",
      (file: string) => {
        const text = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, text.split("\n").join("\r\n"));
      },
    ],
    [
      "changed after the merge",
      (file: string) => {
        fs.appendFileSync(file, "\n");
      },
    ],
  ] as const;

  for (const name of ["spec.md", "testplan.yaml", "bindings.yaml"]) {
    for (const [what, change] of CHANGES) {
      it(`refuses a work tree ${name} ${what}`, async () => {
        const repo = await mergedRepo();
        change(path.join(repo.spec, name));
        const run = await runCli(
          ["export", ...exportArgs(repo)],
          EXPORT_TIMEOUT_MS,
        );
        expect(run.code).toBe(2);
        expect(run.stderr).toContain(
          `export: not-merged: specs/s1/${name} is not merged unchanged`,
        );
        expect(run.stdout).toBe("");
      });
    }
  }

  it("exports a spec reached through a linked repository directory", async () => {
    const repo = await mergedRepo();
    const link = `${repo.dir}-link`;
    fs.symlinkSync(repo.dir, link);
    try {
      const run = await runCli(
        [
          "export",
          path.join(link, SPEC_REL),
          "--format",
          "ow",
          "--repo",
          link,
          "--default-ref",
          REMOTE_MAIN,
        ],
        EXPORT_TIMEOUT_MS,
      );
      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      // git resolves the link, so the export works through the real path
      // and the briefing is the golden one.
      expect(run.stdout).toBe(GOLDEN);
    } finally {
      fs.rmSync(link);
    }
  });

  it("refuses a spec that is not on the default branch", async () => {
    const repo = await mergedRepo({ merge: false });
    const run = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("export: not-merged");
    expect(run.stderr).toContain("specs/s1/spec.md");
    expect(run.stdout).toBe("");
  });

  it("refuses a spec directory file that is a symbolic link", async () => {
    const repo = await mergedRepo();
    const file = path.join(repo.spec, "testplan.yaml");
    const text = fs.readFileSync(file);
    fs.writeFileSync(path.join(repo.dir, "kept-testplan.yaml"), text);
    fs.rmSync(file);
    fs.symlinkSync(path.join(repo.dir, "kept-testplan.yaml"), file);
    const run = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("export: not-regular");
    expect(run.stdout).toBe("");
  });

  it("refuses a draft spec", async () => {
    const repo = await mergedRepo({ draft: true });
    const run = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("export: not-proposed");
    expect(run.stderr).toContain("draft");
    expect(run.stdout).toBe("");
  });

  it("refuses a superseded spec merged on the default branch", async () => {
    const repo = await mergedRepo({
      spec: fixtureText("spec.md").replace(
        "status: proposed",
        "status: superseded\nsuperseded_by: other-spec",
      ),
    });
    const run = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      "export: not-proposed: specs/s1/spec.md has status superseded",
    );
    expect(run.stdout).toBe("");
  });
});

/**
 * On a case-insensitive volume a directory can be named in another case
 * than the one on disk. The containment test must compare the case on
 * disk, so such a spelling exports; a directory that really lies outside
 * is still refused. On a case-sensitive volume (Linux CI) the folded
 * spelling does not exist and the tests say so instead of passing
 * silently.
 */
describe("spec-gate export --format ow with a spelling in another case", () => {
  /** Whether `dir`'s volume folds case: make `CaseProbe`, read `caseprobe`. */
  function foldsCase(dir: string): boolean {
    const made = path.join(dir, "CaseProbe");
    fs.mkdirSync(made);
    const folds = fs.existsSync(path.join(dir, "caseprobe"));
    fs.rmSync(made, { recursive: true, force: true });
    return folds;
  }

  it("takes a spec directory spelled in another case", async (ctx) => {
    const repo = await mergedRepo();
    if (!foldsCase(repo.dir)) ctx.skip();
    // Folded both at a component of the repository's own path and below
    // it: the containment test and the git reads must see the case on disk.
    const original = path.join(repo.dir, "Specs", "s1");
    const folded = original.replace("spec-gate-export", "SPEC-GATE-EXPORT");
    expect(folded).not.toBe(original);
    const run = await runCli(
      [
        "export",
        folded,
        "--format",
        "ow",
        "--repo",
        repo.dir,
        "--default-ref",
        REMOTE_MAIN,
      ],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(dropRef(run.stdout)).toBe(dropRef(GOLDEN));
  });

  it("takes a --repo spelled in another case", async (ctx) => {
    const repo = await mergedRepo();
    if (!foldsCase(repo.dir)) ctx.skip();
    const folded = repo.dir.replace("spec-gate-export", "SPEC-GATE-EXPORT");
    expect(folded).not.toBe(repo.dir);
    const run = await runCli(
      [
        "export",
        repo.spec,
        "--format",
        "ow",
        "--repo",
        folded,
        "--default-ref",
        REMOTE_MAIN,
      ],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(dropRef(run.stdout)).toBe(dropRef(GOLDEN));
  });

  it("still refuses a spec directory that lies outside the repository, folded or not", async (ctx) => {
    const repo = await mergedRepo();
    if (!foldsCase(repo.dir)) ctx.skip();
    const outside = fs.mkdtempSync(
      path.join(path.dirname(repo.dir), "spec-gate-outside-"),
    );
    roots.push(outside);
    const foldedOutside = outside.replace(
      "spec-gate-outside",
      "SPEC-GATE-OUTSIDE",
    );
    expect(foldedOutside).not.toBe(outside);
    for (const spec of [outside, foldedOutside]) {
      const run = await runCli(
        [
          "export",
          spec,
          "--format",
          "ow",
          "--repo",
          repo.dir,
          "--default-ref",
          REMOTE_MAIN,
        ],
        EXPORT_TIMEOUT_MS,
      );
      expect(run.code, spec).toBe(2);
      expect(run.stderr).toContain(
        "spec-gate: export: spec-dir-invalid: the spec directory is not inside the repository",
      );
      expect(run.stdout).toBe("");
    }
  });
});
