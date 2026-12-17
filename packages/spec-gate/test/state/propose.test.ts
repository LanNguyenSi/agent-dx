import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeSpecDigest } from "../../src/canonical/index.js";
import { parseBindingsLog, sha256Tag } from "../../src/formats/index.js";
import { MAX_FILE_BYTES } from "../../src/lint/files.js";
import { RULES, type RuleDef } from "../../src/lint/index.js";
import { proposeSpecDir, withStatusProposed } from "../../src/state/index.js";
import {
  COLDREAD_REL,
  REMOTE_MAIN,
  coldreadText,
  refreshColdread,
} from "../lint/git-helpers.js";
import { GATE_VERSION } from "../gate-version.js";
import { runCli } from "../lint/helpers.js";
import {
  BIND_BINDINGS,
  baselineEnvelope,
  commitSpec,
  draftRepo,
  gitOf,
  lintGit,
  readSpec,
  specExists,
  writeSpec,
} from "./helpers.js";

/** Puts a probe artefact of one kind at the path it is given. */
// The base no-unused-vars rule reads the names in a signature as variables.
// eslint-disable-next-line no-unused-vars
type MakeProbe = (file: string) => void;

/** Every file of the spec directory, to prove that a refusal wrote nothing. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (sub: string) => {
    for (const entry of fs.readdirSync(path.join(dir, sub), {
      withFileTypes: true,
    })) {
      const rel = sub === "" ? entry.name : `${sub}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else out[rel] = fs.readFileSync(path.join(dir, rel), "utf8");
    }
  };
  walk("");
  return out;
}

describe("withStatusProposed", () => {
  it("changes the status line only and keeps its line ending", () => {
    const text = "---\nid: x\nstatus: draft\n---\n\nstatus: draft\n";
    expect(withStatusProposed(text)).toBe(
      "---\nid: x\nstatus: proposed\n---\n\nstatus: draft\n",
    );
    expect(withStatusProposed("---\r\nstatus: draft\r\n---\r\n")).toBe(
      "---\r\nstatus: proposed\r\n---\r\n",
    );
    expect(withStatusProposed("\uFEFF---\nstatus: draft\n---\n")).toBe(
      "\uFEFF---\nstatus: proposed\n---\n",
    );
  });

  it("gives up on a frontmatter without exactly one status line at column 0", () => {
    expect(withStatusProposed("---\nid: x\n---\n")).toBeNull();
    expect(withStatusProposed("---\n status: draft\n---\n")).toBeNull();
    expect(withStatusProposed("no frontmatter\n")).toBeNull();
    expect(withStatusProposed("---\nstatus: draft\n")).toBeNull();
  });
});

describe("spec-gate propose", { timeout: 60_000 }, () => {
  it("a clean final lint: sets status proposed alone, digest unchanged, and writes the propose entry for HEAD", async () => {
    const { repo, draft } = await draftRepo();
    const before = readSpec(repo, "spec.md");
    const digest = computeSpecDigest(repo.spec, { repo: repo.dir });
    const result = proposeSpecDir(repo.spec, gitOf(repo));
    expect(result).toEqual({
      kind: "written",
      spec: "tiny-valid",
      commit: draft,
    });
    const after = readSpec(repo, "spec.md");
    expect(after).toBe(before.replace(/^status: draft$/m, "status: proposed"));
    expect(computeSpecDigest(repo.spec, { repo: repo.dir })).toBe(digest);
    const log = readSpec(repo, "bindings.log");
    expect(log).toBe(
      `${JSON.stringify({ seq: 1, kind: "propose", commit: draft, bindings: sha256Tag(BIND_BINDINGS) })}\n`,
    );
    expect(parseBindingsLog(log).ok).toBe(true);
    // bindings.yaml itself is not touched
    expect(readSpec(repo, "bindings.yaml")).toBe(BIND_BINDINGS);
  });

  it("refuses without git inputs, and with --repo alone", async () => {
    const { repo } = await draftRepo();
    const before = snapshot(repo.spec);
    for (const request of [undefined, { repo: repo.dir }]) {
      const result = proposeSpecDir(repo.spec, request);
      expect(result.kind).toBe("refused");
      if (result.kind === "refused")
        expect(result.message).toMatch(/needs git inputs/);
    }
    expect(snapshot(repo.spec)).toEqual(before);
  });

  it("refuses a spec whose status is not draft", async () => {
    const { repo } = await draftRepo({
      "spec.md": readSpecTemplate().replace(
        "status: draft",
        "status: proposed",
      ),
    });
    const before = snapshot(repo.spec);
    const result = proposeSpecDir(repo.spec, gitOf(repo));
    expect(result).toMatchObject({ kind: "refused" });
    if (result.kind === "refused")
      expect(result.message).toMatch(/the status is proposed/);
    expect(snapshot(repo.spec)).toEqual(before);
  });

  it("refuses when bindings.log exists, committed or not", async () => {
    const { repo } = await draftRepo();
    writeSpec(repo, "bindings.log", "anything\n");
    const before = snapshot(repo.spec);
    const result = proposeSpecDir(repo.spec, gitOf(repo));
    expect(result).toMatchObject({ kind: "refused" });
    if (result.kind === "refused")
      expect(result.message).toMatch(/bindings\.log already exists/);
    expect(snapshot(repo.spec)).toEqual(before);
  });

  it("refuses when spec.md or bindings.yaml in the work tree differ from HEAD, or bindings.yaml is not committed", async () => {
    for (const [name, change] of [
      ["spec.md", (t: string) => `${t}\n`],
      ["bindings.yaml", (t: string) => t.replace("rejects", "refuses")],
    ] as const) {
      const { repo } = await draftRepo();
      writeSpec(repo, name, change(readSpec(repo, name)));
      const before = snapshot(repo.spec);
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result, name).toMatchObject({ kind: "refused" });
      if (result.kind === "refused")
        expect(result.message).toContain(
          `${name} in the work tree differs from HEAD`,
        );
      expect(snapshot(repo.spec)).toEqual(before);
    }
    const { repo } = await draftRepo();
    await repo.sh("rm", "-q", "--cached", "specs/s1/bindings.yaml");
    await repo.sh("commit", "-q", "-m", "untrack bindings");
    const result = proposeSpecDir(repo.spec, gitOf(repo));
    expect(result).toMatchObject({ kind: "refused" });
    if (result.kind === "refused")
      expect(result.message).toMatch(/bindings\.yaml is not committed at HEAD/);
  });

  it("a final lint with an error finding is the result and nothing is written", async () => {
    // A binding that the kind refuses at proposed: stays-green needs existing.
    const { repo } = await draftRepo({
      "bindings.yaml": BIND_BINDINGS.replace(
        "TP-2:\n  status: existing",
        "TP-2:\n  status: new",
      ),
    });
    const before = snapshot(repo.spec);
    const result = proposeSpecDir(repo.spec, gitOf(repo));
    expect(result.kind).toBe("findings");
    if (result.kind === "findings") {
      expect(result.report.mode).toBe("final");
      expect(result.report.errors.map((f) => f.rule)).toContain(
        "binding-status",
      );
    }
    expect(snapshot(repo.spec)).toEqual(before);
    expect(specExists(repo, "bindings.log")).toBe(false);
  });

  // A stale passing line must not hide behind a clean failing line: the gate
  // reads one line that is clean and proves the row green.
  for (const order of ["pass first", "fail first"] as const) {
    it(`a stale-digest passing baseline next to a clean failing one (${order}) is refused and nothing is written`, async () => {
      const { repo } = await draftRepo();
      const base = /^base_commit: (.*)$/m.exec(readSpec(repo, "spec.md"))![1]!;
      const stale = baselineEnvelope(base, "login works").replace(
        /"commands_digest":"[0-9a-f]{64}"/,
        `"commands_digest":"${"a".repeat(64)}"`,
      );
      const failing = baselineEnvelope(base, "login works")
        .replace('"result":"pass"', '"result":"fail"')
        .replace('"exit":0', '"exit":1');
      await repo.commit(
        {
          "specs/s1/evidence/TP-2.jsonl":
            order === "pass first" ? stale + failing : failing + stale,
        },
        "evidence",
      );
      const before = snapshot(repo.spec);
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("findings");
      if (result.kind === "findings") {
        expect(
          result.report.errors.map((f) => [f.rule, f.code]),
        ).toContainEqual(["stale-evidence", "digest-mismatch"]);
      }
      expect(snapshot(repo.spec)).toEqual(before);
      expect(specExists(repo, "bindings.log")).toBe(false);
    });
  }

  describe("the cold read", () => {
    const ZEROS = `sha256:${"0".repeat(64)}`;

    it("none: the final lint reports coldread-missing and nothing is written", async () => {
      const { repo } = await draftRepo();
      await repo.commit({ [COLDREAD_REL]: null }, "drop the cold read");
      const before = snapshot(repo.spec);
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("findings");
      if (result.kind === "findings") {
        expect(result.report.errors.map((f) => [f.rule, f.code])).toEqual([
          ["coldread", "coldread-missing"],
        ]);
      }
      expect(snapshot(repo.spec)).toEqual(before);
      expect(specExists(repo, "bindings.log")).toBe(false);
    });

    it("another digest than the normative layer has: coldread-stale, nothing is written", async () => {
      const { repo } = await draftRepo({
        "review/coldread.md": coldreadText(ZEROS),
      });
      const before = snapshot(repo.spec);
      const result = proposeSpecDir(repo.spec, gitOf(repo));
      expect(result.kind).toBe("findings");
      if (result.kind === "findings") {
        expect(result.report.errors.map((f) => [f.rule, f.code])).toEqual([
          ["coldread", "coldread-stale"],
        ]);
      }
      expect(snapshot(repo.spec)).toEqual(before);
    });

    it("a spec edited after its cold read: coldread-stale; the cold read of the edited layer is written", async () => {
      const { repo } = await draftRepo();
      writeSpec(
        repo,
        "spec.md",
        readSpec(repo, "spec.md").replace("HTTP 401", "HTTP 403"),
      );
      await commitSpec(repo, "edit the spec");
      const stale = proposeSpecDir(repo.spec, gitOf(repo));
      expect(stale.kind).toBe("findings");
      refreshColdread(repo);
      await commitSpec(repo, "cold read again");
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
    });

    it("independent: false does not stop propose: it is a warning of the lint", async () => {
      const { repo } = await draftRepo();
      refreshColdread(repo, false);
      await commitSpec(repo, "a cold read that was not independent");
      expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
      const lint = lintGit(repo, { final: true });
      expect(lint.errors).toEqual([]);
      expect(lint.warnings.map((f) => f.rule)).toContain(
        "coldread-not-independent",
      );
    });
  });

  it("the CLI: exit 0 written, 1 with the final lint report on stdout, 2 on a refusal", async () => {
    const { repo, draft } = await draftRepo();
    const args = ["--repo", repo.dir, "--default-ref", REMOTE_MAIN];
    const none = await runCli(["propose", repo.spec]);
    expect(none.code).toBe(2);
    expect(none.stdout).toBe("");
    expect(none.stderr).toMatch(/^spec-gate: propose: needs git inputs/);

    const ok = await runCli(["propose", repo.spec, ...args]);
    expect(ok).toEqual({
      code: 0,
      stdout: `proposed tiny-valid at ${draft}\n`,
      stderr: "",
    });
    const again = await runCli(["propose", repo.spec, ...args]);
    expect(again.code).toBe(2);
    expect(again.stdout).toBe("");

    const bad = await draftRepo({
      "bindings.yaml": BIND_BINDINGS.replace(
        "TP-2:\n  status: existing",
        "TP-2:\n  status: new",
      ),
    });
    const findings = await runCli([
      "propose",
      bad.repo.spec,
      "--repo",
      bad.repo.dir,
      "--default-ref",
      REMOTE_MAIN,
      "--base",
      await bad.repo.sh("rev-parse", REMOTE_MAIN),
    ]);
    expect(findings.code).toBe(1);
    expect(findings.stderr).toBe("");
    const report = JSON.parse(findings.stdout) as {
      format: string;
      ok: boolean;
    };
    expect(report).toMatchObject({
      format: "spec-gate-lint/1",
      ok: false,
      gate_version: GATE_VERSION,
    });

    const usage = await runCli(["propose"]);
    expect(usage.code).toBe(2);
  });

  it.each<[string, MakeProbe]>([
    ["a regular file", (file) => fs.writeFileSync(file, "a probe cold read\n")],
    ["a dangling symlink", (file) => fs.symlinkSync("no-such-target", file)],
    ["a directory", (file) => fs.mkdirSync(file)],
  ])(
    "the CLI refuses a review/coldread.probe.md in the work tree, %s: exit 2, probe-artefact-present, nothing written",
    async (_what, make) => {
      const { repo } = await draftRepo();
      make(path.join(repo.spec, "review", "coldread.probe.md"));
      const spec = readSpec(repo, "spec.md");
      const run = await runCli([
        "propose",
        repo.spec,
        "--repo",
        repo.dir,
        "--default-ref",
        REMOTE_MAIN,
      ]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toMatch(
        /^spec-gate: propose: probe-artefact-present: review\/coldread\.probe\.md is present or cannot be checked: [^\n]+\n$/,
      );
      expect(specExists(repo, "bindings.log")).toBe(false);
      expect(readSpec(repo, "spec.md")).toBe(spec);
    },
  );

  it("refuses a spec directory that is a symlink, and a spec.md or bindings.yaml that is not a regular file", async () => {
    const { repo } = await draftRepo();
    const link = path.join(repo.dir, "specs", "link");
    fs.symlinkSync("s1", link);
    const viaLink = proposeSpecDir(link, gitOf(repo));
    expect(viaLink).toMatchObject({ kind: "refused" });
    if (viaLink.kind === "refused")
      expect(viaLink.message).toMatch(/is a symlink/);
    fs.rmSync(link);
    for (const name of ["spec.md", "bindings.yaml"]) {
      const fresh = await draftRepo();
      const file = path.join(fresh.repo.spec, name);
      const text = fs.readFileSync(file, "utf8");
      fs.writeFileSync(path.join(fresh.repo.dir, "real"), text);
      fs.rmSync(file);
      fs.symlinkSync(path.join(fresh.repo.dir, "real"), file);
      const result = proposeSpecDir(fresh.repo.spec, gitOf(fresh.repo));
      expect(result, name).toMatchObject({ kind: "refused" });
      if (result.kind === "refused")
        expect(result.message).toContain(`${name} must be a regular file`);
      expect(specExists(fresh.repo, "bindings.log")).toBe(false);
    }
  });

  it("refuses a spec directory that is not specs/<name>, and writes nothing", async () => {
    for (const where of ["other/s1", "specs/group/s1", "s1top"]) {
      const { repo } = await draftRepo();
      const dir = path.join(repo.dir, where);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await repo.sh("mv", "specs/s1", where);
      await commitSpec(repo, "the draft elsewhere");
      const before = snapshot(dir);
      const result = proposeSpecDir(dir, gitOf(repo));
      expect(result, where).toMatchObject({ kind: "refused" });
      if (result.kind === "refused")
        expect(result.message, where).toContain("must be specs/<name>");
      expect(snapshot(dir), where).toEqual(before);

      const cli = await runCli([
        "propose",
        dir,
        "--repo",
        repo.dir,
        "--default-ref",
        REMOTE_MAIN,
      ]);
      expect(cli.code, where).toBe(2);
      expect(cli.stdout, where).toBe("");
      expect(cli.stderr, where).toMatch(
        /^spec-gate: propose: the spec directory must be specs\/<name>/,
      );
      expect(snapshot(dir), where).toEqual(before);
    }
  });

  it("refuses when HEAD moves while the final lint runs, and writes nothing", async () => {
    const { repo } = await draftRepo();
    const before = snapshot(repo.spec);
    const mover: RuleDef = {
      id: "head-mover",
      level: "warning",
      profiles: ["light", "full"],
      gated: false,
      ackable: true,
      summary: "moves HEAD",
      needs: [],
      check: () => {
        execFileSync(
          "git",
          [
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "moved",
          ],
          {
            cwd: repo.dir,
            env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
          },
        );
        return [];
      },
    };
    const result = proposeSpecDir(repo.spec, gitOf(repo), [...RULES, mover]);
    expect(result).toMatchObject({ kind: "refused" });
    if (result.kind === "refused")
      expect(result.message).toMatch(/HEAD moved while the lint ran/);
    expect(snapshot(repo.spec)).toEqual(before);
  });

  // A link at HEAD is no log that git reads can return, and is no reason to
  // write a new one either.
  it.each([
    [
      "a file",
      (file: string) => fs.writeFileSync(file, "not an entry\n"),
      "propose: bindings.log is committed at HEAD but not in the work tree",
    ],
    [
      "a link",
      (file: string) => fs.symlinkSync("spec.md", file),
      "propose: bindings.log at HEAD could not be read",
    ],
  ])(
    "refuses when HEAD holds bindings.log as %s and the work tree deleted it",
    async (_what, make, says) => {
      const { repo } = await draftRepo();
      const log = path.join(repo.spec, "bindings.log");
      make(log);
      await repo.commit({}, "the log");
      fs.rmSync(log);
      const before = snapshot(repo.spec);
      const run = await runCli([
        "propose",
        repo.spec,
        "--repo",
        repo.dir,
        "--default-ref",
        REMOTE_MAIN,
      ]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(says);
      expect(snapshot(repo.spec)).toEqual(before);
    },
  );

  it("refuses a work tree file over the size limit, naming the file and the limit", async () => {
    const { repo } = await draftRepo();
    fs.appendFileSync(
      path.join(repo.spec, "testplan.yaml"),
      `${"#".repeat(MAX_FILE_BYTES)}\n`,
    );
    const before = snapshot(repo.spec);
    const run = await runCli([
      "propose",
      repo.spec,
      "--repo",
      repo.dir,
      "--default-ref",
      REMOTE_MAIN,
    ]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(
      /propose: testplan\.yaml is \d+ bytes, the limit is 4194304/,
    );
    expect(snapshot(repo.spec)).toEqual(before);
    expect(specExists(repo, "bindings.log")).toBe(false);
    expect(readSpec(repo, "spec.md")).toContain("status: draft");
  });

  it("after propose and a commit, the lint with git inputs passes", async () => {
    const { repo } = await draftRepo();
    expect(proposeSpecDir(repo.spec, gitOf(repo)).kind).toBe("written");
    await commitSpec(repo, "propose");
    const run = await runCli([
      "lint",
      repo.spec,
      "--repo",
      repo.dir,
      "--default-ref",
      REMOTE_MAIN,
    ]);
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toMatchObject({
      status: "proposed",
      ok: true,
      errors: [],
    });
    expect(run.code).toBe(0);
  });
});

function readSpecTemplate(): string {
  return fs.readFileSync(
    new URL("../fixtures/lint-valid/pos/spec/spec.md", import.meta.url),
    "utf8",
  );
}
