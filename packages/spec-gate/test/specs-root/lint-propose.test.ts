/**
 * `lint` and `propose` under `specs_root`: the spec directory must be
 * `<root>/<name>` for the root of the settings at the reference commit
 * (`--default-ref`), the diff base is searched under that root, and a head
 * that names another root changes nothing.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { lintSpecDir, type LintReport } from "../../src/lint/index.js";
import { proposeSpecDir } from "../../src/state/index.js";
import { land } from "../approve/helpers.js";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import { ID, configWith, rooted, type Rooted } from "./helpers.js";

/** The final lint of the spec of `s` with the git inputs of a job. */
function lintFinal(
  s: { dir: string; spec: string },
  dir: string = s.spec,
): LintReport {
  const result = lintSpecDir(dir, {
    final: true,
    git: { repo: s.dir, defaultRef: REMOTE_MAIN },
  });
  if (!result.ok) throw new Error(`usage error: ${result.message}`);
  return result.report;
}

const logCodes = (report: LintReport): string[] =>
  report.errors
    .filter((f) => f.rule === "bindings-log")
    .map((f) => f.code as string);

describe("lint under the spec root", { timeout: 120_000 }, () => {
  it("root docs/specs: a proposed spec at docs/specs/<name> has no error", async () => {
    const s = await rooted("docs/specs");
    expect(lintFinal(s).errors).toEqual([]);
  });

  it("root absent: a proposed spec at specs/<name> has no error", async () => {
    const s = await rooted(null);
    expect(lintFinal(s).errors).toEqual([]);
  });

  it("root specs written out: the same as absent", async () => {
    const s = await rooted("specs");
    expect(lintFinal(s).errors).toEqual([]);
  });

  it("root docs/specs: a spec directory under the old specs/ is spec-off-layout", async () => {
    const s = await rooted("docs/specs", { at: `specs/${ID}`, propose: false });
    const report = lintFinal(s);
    expect(logCodes(report)).toEqual(["spec-off-layout"]);
    const message = report.errors.find(
      (f) => f.code === "spec-off-layout",
    )!.message;
    expect(message).toContain("docs/specs/<name>");
  });

  it.each([
    ["spec-off-layout", { at: `specs/${ID}`, propose: false }],
    ["log-ignored", { propose: false }],
  ])(
    "a spec root that holds the token is withheld in %s",
    async (code, options) => {
      const s = await rooted("madeUpToken0123", options);
      if (code === "log-ignored") {
        fs.writeFileSync(path.join(s.dir, ".gitignore"), "*.log\n");
        fs.writeFileSync(path.join(s.spec, "bindings.log"), "a log line\n");
      }
      vi.stubEnv("GITHUB_TOKEN", "madeUpToken0123");
      try {
        const message = lintFinal(s).errors.find(
          (f) => f.code === code,
        )?.message;
        expect(message).toContain("(withheld: it holds GITHUB_TOKEN)/");
        expect(message).not.toContain("madeUpToken");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("root absent: a spec directory under docs/specs is spec-off-layout", async () => {
    const s = await rooted(null, { at: `docs/specs/${ID}`, propose: false });
    expect(logCodes(lintFinal(s))).toEqual(["spec-off-layout"]);
  });

  it("root docs/specs: one level too deep below the root is spec-off-layout", async () => {
    const s = await rooted("docs/specs", {
      at: `docs/specs/team/${ID}`,
      propose: false,
    });
    expect(logCodes(lintFinal(s))).toEqual(["spec-off-layout"]);
  });

  it("the head changing the root does not change where the spec is judged", async () => {
    const s = await rooted(null);
    await s.repo.commit(
      { ".spec-gate/config.yaml": configWith("docs/specs") },
      "the pull request names another root",
    );
    // The spec stays at specs/s1, the reference names no root: no layout finding.
    expect(logCodes(lintFinal(s))).not.toContain("spec-off-layout");
  });

  it("the head removing the root does not move the spec to specs/", async () => {
    const s = await rooted("docs/specs");
    await s.repo.commit(
      { ".spec-gate/config.yaml": configWith(null) },
      "the pull request drops the root",
    );
    expect(logCodes(lintFinal(s))).not.toContain("spec-off-layout");
  });

  it.each([
    ["docs/specs", null],
    ["docs/specs", "other/specs"],
    [null, "docs/specs"],
  ])(
    "an ignored, untracked log is found under the root %s of the reference even when the head names %s",
    async (root, headRoot) => {
      const s = await rooted(root, { propose: false });
      if (headRoot !== undefined) {
        await s.repo.commit(
          { ".spec-gate/config.yaml": configWith(headRoot) },
          "the pull request changes the root",
        );
      }
      fs.writeFileSync(path.join(s.dir, ".gitignore"), "*.log\n");
      fs.writeFileSync(path.join(s.spec, "bindings.log"), "a log line\n");
      const report = lintFinal(s);
      expect(
        report.errors.filter((f) => f.code === "log-ignored"),
      ).toHaveLength(1);
      expect(
        report.errors.find((f) => f.code === "log-ignored")!.message,
      ).toContain(`!${root ?? "specs"}/*/bindings.log`);
    },
  );

  it("a log merged under docs/specs that the head rewrites is log-rewritten", async () => {
    const landed = await land(await rooted("docs/specs"), "merge-commit");
    await landed.repo.checkout("again", landed.landed);
    const logFile = path.join(landed.spec, "bindings.log");
    const log = fs.readFileSync(logFile, "utf8");
    fs.writeFileSync(logFile, log.replace(/^/, "# rewritten\n"));
    await landed.repo.sh("add", "-A");
    await landed.repo.commit({}, "rewrite the log");
    expect(logCodes(lintFinal(landed))).toContain("log-rewritten");
  });

  it("a log merged under docs/specs that the head removes is log-removed", async () => {
    const landed = await land(await rooted("docs/specs"), "merge-commit");
    await landed.repo.checkout("again", landed.landed);
    await landed.repo.commit(
      { [`docs/specs/${ID}/bindings.log`]: null },
      "remove the log",
    );
    expect(logCodes(lintFinal(landed))).toContain("log-removed");
  });

  it("a spec moved out of docs/specs after its log was merged is spec-moved", async () => {
    const landed = await land(await rooted("docs/specs"), "merge-commit");
    await landed.repo.checkout("again", landed.landed);
    await landed.repo.sh("mv", `docs/specs/${ID}`, "docs/specs/renamed");
    await landed.repo.commit({}, "rename the spec directory");
    const dir = path.join(landed.dir, "docs", "specs", "renamed");
    expect(logCodes(lintFinal(landed, dir))).toContain("spec-moved");
  });
});

describe("propose under the spec root", { timeout: 120_000 }, () => {
  const git = (s: Rooted) => ({ repo: s.dir, defaultRef: REMOTE_MAIN });

  it("root docs/specs: proposes docs/specs/<name> and writes its log", async () => {
    const s = await rooted("docs/specs", { propose: false });
    const result = proposeSpecDir(s.spec, git(s));
    expect(result.kind).toBe("written");
    expect(fs.existsSync(path.join(s.spec, "bindings.log"))).toBe(true);
    expect(fs.readFileSync(path.join(s.spec, "spec.md"), "utf8")).toMatch(
      /^status: proposed$/m,
    );
  });

  it("root absent: proposes specs/<name>", async () => {
    const s = await rooted(null, { propose: false });
    expect(proposeSpecDir(s.spec, git(s)).kind).toBe("written");
  });

  it("root docs/specs: refuses a spec directory under specs/ and writes nothing", async () => {
    const s = await rooted("docs/specs", { at: `specs/${ID}`, propose: false });
    const before = fs.readFileSync(path.join(s.spec, "spec.md"), "utf8");
    const result = proposeSpecDir(s.spec, git(s));
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.message).toContain(
      "docs/specs/<name>",
    );
    expect(fs.readFileSync(path.join(s.spec, "spec.md"), "utf8")).toBe(before);
    expect(fs.existsSync(path.join(s.spec, "bindings.log"))).toBe(false);
  });

  it("root absent: refuses a spec directory under docs/specs", async () => {
    const s = await rooted(null, { at: `docs/specs/${ID}`, propose: false });
    const result = proposeSpecDir(s.spec, git(s));
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.message).toContain(
      "specs/<name>",
    );
  });

  it("root docs/specs: refuses the root itself and one level too deep", async () => {
    for (const at of ["docs/specs", `docs/specs/team/${ID}`]) {
      const s = await rooted("docs/specs", { at, propose: false });
      expect(proposeSpecDir(s.spec, git(s)).kind).toBe("refused");
    }
  });

  it("the head naming another root does not change where propose accepts a spec", async () => {
    const s = await rooted(null, { propose: false });
    await s.repo.commit(
      { ".spec-gate/config.yaml": configWith("docs/specs") },
      "the pull request names another root",
    );
    const result = proposeSpecDir(s.spec, git(s));
    // Not the layout refusal: specs/<name> is the root of the reference.
    expect(
      result.kind === "refused" ? result.message : "not refused",
    ).not.toContain("the spec directory must be");
  });

  it("an ignore rule that matches the log names the exception for the configured root", async () => {
    const s = await rooted("docs/specs", { propose: false });
    fs.writeFileSync(path.join(s.dir, ".gitignore"), "*.log\n");
    const result = proposeSpecDir(s.spec, git(s));
    expect(result.kind).toBe("refused");
    expect(result.kind === "refused" && result.message).toContain(
      "!docs/specs/*/bindings.log",
    );
  });
});
