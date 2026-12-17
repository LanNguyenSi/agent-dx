import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GATE_VERSION } from "../gate-version.js";
import { EVIDENCE_BINDINGS, EVIDENCE_PLAN } from "./git-helpers.js";
import { runCli, scratch, specDir, edited } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const NO_TRIAGE = { "triage.json": null };

function report(stdout: string): Record<string, unknown> {
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout.trimEnd().includes("\n")).toBe(false);
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  expect(parsed["gate_version"]).toBe(GATE_VERSION);
  return parsed;
}

describe("spec-gate lint", () => {
  it("lists lint and lint-ack in --help", async () => {
    const run = await runCli(["--help"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("lint [options] <spec-dir>");
    expect(run.stdout).toContain(
      "lint-ack [options] <spec-dir> <rule> <id...>",
    );
    const help = await runCli(["lint", "--help"]);
    expect(help.code).toBe(0);
    for (const flag of [
      "--strict",
      "--final",
      "--profile <profile>",
      "--config <path>",
      "--repo <dir>",
      "--default-ref <ref>",
      "--base <commit>",
    ]) {
      expect(help.stdout).toContain(flag);
    }
  });

  it("a clean spec: one JSON line on stdout, exit 0", async () => {
    const run = await runCli(["lint", specDir()]);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expect(report(run.stdout)).toEqual({
      format: "spec-gate-lint/1",
      spec: "tiny-valid",
      mode: "lint",
      profile: "full",
      profile_source: "triage",
      status: "draft",
      ok: true,
      errors: [],
      warnings: [],
      acked: [],
      skipped: [
        { rule: "base-commit-not-ancestor", reason: "no-git" },
        { rule: "binding-status", reason: "gate" },
        { rule: "bindings-log", reason: "gate" },
        { rule: "coldread", reason: "gate" },
        { rule: "coldread-not-independent", reason: "gate" },
        { rule: "coldread-outcome", reason: "gate" },
        { rule: "commands-ref-not-ancestor", reason: "no-git" },
        { rule: "dc-provisional", reason: "gate" },
        { rule: "residual-open", reason: "gate" },
        { rule: "selector-command-trap", reason: "no-git" },
        { rule: "spec-changes-config", reason: "no-git" },
        { rule: "stale-evidence", reason: "no-git" },
        { rule: "static-command-unknown", reason: "no-git" },
      ],
      counts: { errors: 0, warnings: 0, acked: 0 },
      gate_version: GATE_VERSION,
    });
  });

  it("an error finding: the report is still on stdout, exit 1", async () => {
    const dir = specDir({ "testplan.yaml": null });
    const run = await runCli(["lint", dir]);
    expect(run.code).toBe(1);
    const parsed = report(run.stdout) as {
      ok: boolean;
      counts: { errors: number };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.counts.errors).toBe(1);
  });

  it("a warning alone exits 0, and 1 with --strict", async () => {
    const dir = specDir(NO_TRIAGE);
    const plain = await runCli(["lint", dir]);
    expect(plain.code).toBe(0);
    expect(report(plain.stdout)).toMatchObject({
      ok: true,
      counts: { errors: 0, warnings: 1, acked: 0 },
    });
    const strict = await runCli(["lint", dir, "--strict"]);
    expect(strict.code).toBe(1);
    expect(report(strict.stdout)).toMatchObject({
      ok: false,
      counts: { errors: 0, warnings: 1 },
    });
  });

  it("--strict passes once the warning is acknowledged with lint-ack", async () => {
    const dir = specDir(NO_TRIAGE);
    expect((await runCli(["lint", dir, "--strict"])).code).toBe(1);
    expect(
      (
        await runCli([
          "lint-ack",
          dir,
          "profile-default",
          "triage",
          "--reason",
          "later",
        ])
      ).code,
    ).toBe(0);
    const run = await runCli(["lint", dir, "--strict"]);
    expect(run.code).toBe(0);
    expect(report(run.stdout)).toMatchObject({
      ok: true,
      counts: { errors: 0, warnings: 0, acked: 1 },
    });
  });

  it("--profile sets the profile when there is no triage.json and the report says so", async () => {
    const run = await runCli([
      "lint",
      specDir(NO_TRIAGE),
      "--profile",
      "light",
    ]);
    expect(run.code).toBe(0);
    expect(report(run.stdout)).toMatchObject({
      profile: "light",
      profile_source: "flag",
      counts: { warnings: 0 },
    });
  });

  it("--profile that disagrees with triage.json exits 1", async () => {
    const run = await runCli(["lint", specDir(), "--profile", "light"]);
    expect(run.code).toBe(1);
    const parsed = report(run.stdout) as {
      errors: { rule: string }[];
      profile: string;
    };
    expect(parsed.errors.map((f) => f.rule)).toEqual(["profile-mismatch"]);
    expect(parsed.profile).toBe("full");
  });

  it("--final sets the mode in the report; without git inputs the rules that need a repository fail it", async () => {
    const run = await runCli(["lint", specDir(), "--final"]);
    expect(run.code).toBe(1);
    const parsed = report(run.stdout) as {
      errors: { rule: string; id: string; code: string }[];
    };
    expect(parsed).toMatchObject({ mode: "final", status: "draft", ok: false });
    expect(parsed.errors.map((f) => [f.rule, f.id, f.code])).toEqual([
      ["rule-skipped", "base-commit-not-ancestor", "no-git"],
      ["rule-skipped", "bindings-log", "no-git"],
      ["rule-skipped", "coldread", "no-git"],
      ["rule-skipped", "commands-ref-not-ancestor", "no-git"],
      ["rule-skipped", "selector-command-trap", "no-git"],
      ["rule-skipped", "spec-changes-config", "no-git"],
      ["rule-skipped", "stale-evidence", "no-git"],
      ["rule-skipped", "static-command-unknown", "no-git"],
    ]);
  });

  it("usage errors exit 2 with a message on stderr and nothing on stdout", async () => {
    const dir = specDir();
    for (const args of [
      ["lint"],
      ["lint", dir, "--nope"],
      ["lint", dir, "--profile", "medium"],
      ["lint", dir, "--profile"],
      ["lint", dir, "extra-argument"],
    ]) {
      const run = await runCli(args);
      expect(run.code, args.join(" ")).toBe(2);
      expect(run.stdout, args.join(" ")).toBe("");
      expect(run.stderr, args.join(" ")).not.toBe("");
    }
  });

  it("a spec directory that is missing or not a directory exits 2", async () => {
    const holder = scratch();
    const missing = await runCli(["lint", path.join(holder, "nope")]);
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("is not a directory");
    fs.writeFileSync(path.join(holder, "file"), "x");
    expect((await runCli(["lint", path.join(holder, "file")])).code).toBe(2);
  });

  it("help exits 0", async () => {
    expect((await runCli(["lint", "-h"])).code).toBe(0);
  });

  it("the report has no absolute path, no timestamp and is the same on every run", async () => {
    const dir = specDir({
      "spec.md": edited("spec.md", "  - owner: alice\n", ""),
      "testplan.yaml": null,
      "triage.json": null,
    });
    const first = await runCli(["lint", dir]);
    const second = await runCli(["lint", dir]);
    expect(first.stdout).toBe(second.stdout);
    expect(first.stdout).not.toContain(dir);
    expect(first.stdout).not.toContain(path.dirname(dir));
    expect(first.stdout).not.toMatch(/\d{4}-\d\d-\d\dT/);
    expect(first.stdout).not.toContain("/Users/");
  });

  it("a symlinked spec directory is refused with exit 2", async () => {
    const real = specDir();
    const holder = scratch();
    const link = path.join(holder, "link");
    fs.symlinkSync(real, link);
    const run = await runCli(["lint", link]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("is a symlink, refusing to read it");
  });
});

describe("spec-gate lint with an empty acks.yaml", () => {
  it.each([
    ["empty", ""],
    ["comment-only", "# nothing acknowledged yet\n"],
  ])("lint: a %s acks.yaml means zero acks", async (_n, text) => {
    const run = await runCli([
      "lint",
      specDir({ ...NO_TRIAGE, "acks.yaml": text }),
    ]);
    expect(run.code).toBe(0);
    expect(report(run.stdout)).toMatchObject({
      errors: [],
      acked: [],
      warnings: [expect.objectContaining({ rule: "profile-default" })],
    });
  });

  it.each([
    ["empty", ""],
    ["comment-only", "# nothing acknowledged yet\n"],
  ])("lint-ack: appends to a %s acks.yaml", async (_n, text) => {
    const dir = specDir({ ...NO_TRIAGE, "acks.yaml": text });
    const run = await runCli([
      "lint-ack",
      dir,
      "profile-default",
      "triage",
      "--reason",
      "later",
    ]);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    const linted = await runCli(["lint", dir, "--strict"]);
    expect(linted.code).toBe(0);
    expect(report(linted.stdout)).toMatchObject({
      counts: { errors: 0, warnings: 0, acked: 1 },
    });
  });
});

describe("spec-gate lint-ack: several ids and the refused rules", () => {
  const localEnvelope = `${JSON.stringify({
    schema_version: 1,
    phase: "baseline",
    producer: "local",
    time: "2000-01-31T12:00:00Z",
    commit: "0123456789abcdef0123456789abcdef01234567",
    dirty: false,
    commands_digest: "a".repeat(64),
    selector: null,
    command: ["npm", "test"],
    exit: 0,
    result: "pass",
  })}\n`;
  const twoSelfReported = () =>
    specDir({
      ...NO_TRIAGE,
      "testplan.yaml": EVIDENCE_PLAN,
      "bindings.yaml": EVIDENCE_BINDINGS,
      "evidence/TP-1.jsonl": localEnvelope,
      "evidence/TP-3.jsonl": localEnvelope,
    });

  it("one call acknowledges every id, prints one line per id and the lint then reports those warnings as acknowledged", async () => {
    const dir = twoSelfReported();
    const before = report((await runCli(["lint", dir])).stdout);
    expect(
      (before["warnings"] as { rule: string; id: string }[])
        .filter((f) => f.rule === "self-reported")
        .map((f) => f.id),
    ).toEqual(["TP-1", "TP-3"]);
    const run = await runCli([
      "lint-ack",
      dir,
      "self-reported",
      "TP-1",
      "TP-3",
      "--reason",
      "local run, closure comes from CI",
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      "acknowledged self-reported TP-1\nacknowledged self-reported TP-3\n",
    );
    const after = report((await runCli(["lint", dir])).stdout);
    expect(
      (after["acked"] as { rule: string; id: string }[]).map((f) => [
        f.rule,
        f.id,
      ]),
    ).toEqual([
      ["self-reported", "TP-1"],
      ["self-reported", "TP-3"],
    ]);
  });

  it("a refused id refuses the call: exit 2, one stderr line, nothing written", async () => {
    const dir = twoSelfReported();
    const run = await runCli([
      "lint-ack",
      dir,
      "self-reported",
      "TP-1",
      "TP-1",
      "--reason",
      "twice",
    ]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(
      'spec-gate: lint-ack: self-reported for "TP-1" is given twice\n',
    );
    expect(fs.existsSync(path.join(dir, "acks.yaml"))).toBe(false);
  });

  it.each(["unproven", "stale-evidence"])(
    "%s cannot be acknowledged: exit 2 and nothing written",
    async (rule) => {
      const dir = twoSelfReported();
      const run = await runCli([
        "lint-ack",
        dir,
        rule,
        "TP-2",
        "--reason",
        "later",
      ]);
      expect(run.code).toBe(2);
      expect(run.stderr).toBe(
        `spec-gate: lint-ack: ${rule} cannot be acknowledged\n`,
      );
      expect(fs.existsSync(path.join(dir, "acks.yaml"))).toBe(false);
    },
  );
});

describe("spec-gate lint --config", () => {
  const questions = (n: number) =>
    JSON.stringify({
      questions: Array.from({ length: n }, (_, i) => ({
        id: `QN-${i + 1}`,
        target: "AC-1",
        class: "blind-spot",
        blocking: false,
        question: `Open point number ${i + 1} about the token store?`,
        options: [{ label: "revoke", consequence: "sessions end at once" }],
        recommended: "revoke",
        recommended_reason: "the safer default for the store",
      })),
      answers: [],
    });

  const write = (text: string): string => {
    const holder = scratch();
    const config = path.join(holder, "config.yaml");
    fs.writeFileSync(config, text);
    return config;
  };

  it("with no --config the default budget of 7 lets three pass", async () => {
    const run = await runCli([
      "lint",
      specDir({ "questions.json": questions(3) }),
    ]);
    expect(run.code).toBe(0);
    const parsed = report(run.stdout) as { warnings: { rule: string }[] };
    expect(parsed.warnings).toEqual([]);
  });

  it("a config budget below the unanswered questions warns", async () => {
    const config = write("questions:\n  warn_above: 2\n");
    const run = await runCli([
      "lint",
      specDir({ "questions.json": questions(3) }),
      "--config",
      config,
    ]);
    expect(run.code).toBe(0);
    expect(report(run.stdout)).toMatchObject({
      warnings: [
        expect.objectContaining({
          rule: "question-budget",
          file: "questions.json",
          id: "questions",
        }),
      ],
    });
  });

  it("a bad config file is a format finding naming config:<basename>, and the default budget applies", async () => {
    const config = write("questions:\n  warn_above: zero\n");
    const run = await runCli([
      "lint",
      specDir({ "questions.json": questions(3) }),
      "--config",
      config,
    ]);
    expect(run.code).toBe(1);
    const parsed = report(run.stdout) as {
      errors: { rule: string; file: string; code: string }[];
      warnings: unknown[];
    };
    expect(parsed.errors).toEqual([
      expect.objectContaining({
        rule: "format",
        file: "config:config.yaml",
        code: expect.any(String),
      }),
    ]);
    expect(parsed.warnings).toEqual([]);
  });

  it("an absolute --config path to a bad file never reaches the report", async () => {
    const config = write("questions:\n  warn_above: zero\n");
    expect(path.isAbsolute(config)).toBe(true);
    const run = await runCli([
      "lint",
      specDir({ "questions.json": questions(3) }),
      "--config",
      config,
    ]);
    expect(run.code).toBe(1);
    expect(run.stdout).toContain("config:config.yaml");
    expect(run.stdout).not.toContain(config);
    expect(run.stdout).not.toContain(path.dirname(config));
  });

  it("a config file that is not there is a file finding naming config:<basename>", async () => {
    const missing = path.join(scratch(), "gone.yaml");
    const run = await runCli([
      "lint",
      specDir({ "questions.json": questions(3) }),
      "--config",
      missing,
    ]);
    expect(run.code).toBe(1);
    const parsed = report(run.stdout) as {
      errors: { rule: string; file: string; code: string }[];
      warnings: unknown[];
    };
    expect(parsed.errors).toEqual([
      expect.objectContaining({
        rule: "file",
        file: "config:gone.yaml",
        code: "input-missing",
      }),
    ]);
    expect(run.stdout).not.toContain(missing);
    expect(run.stdout).not.toContain(path.dirname(missing));
    expect(parsed.warnings).toEqual([]);
  });

  it("--config with an empty path is a usage error: exit 2, no report", async () => {
    const run = await runCli(["lint", specDir(), "--config", ""]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).not.toBe("");
  });

  it.each(["/", " "])(
    "--config %j names no file: a usage error, exit 2, no report",
    async (value) => {
      const run = await runCli(["lint", specDir(), "--config", value]);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("--config needs a path");
    },
  );
});

describe("spec-gate lint-ack: comments dropped", () => {
  const args = (dir: string) => [
    "lint-ack",
    dir,
    "profile-default",
    "triage",
    "--reason",
    "later",
  ];

  it("says on stderr that the comments were dropped when it had to rewrite the file", async () => {
    const dir = specDir({
      ...NO_TRIAGE,
      "acks.yaml": "# why\n[]\n",
    });
    const run = await runCli(args(dir));
    expect(run.code).toBe(0);
    expect(run.stdout).toBe("acknowledged profile-default triage\n");
    expect(run.stderr).toBe(
      "spec-gate: lint-ack: acks.yaml was rewritten as a block list; its comments were dropped\n",
    );
    expect(fs.readFileSync(path.join(dir, "acks.yaml"), "utf8")).not.toContain(
      "# why",
    );
  });

  it("is silent when the entry was appended and the comments are kept", async () => {
    const dir = specDir({ ...NO_TRIAGE, "acks.yaml": "# why\n" });
    const run = await runCli(args(dir));
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expect(
      fs
        .readFileSync(path.join(dir, "acks.yaml"), "utf8")
        .startsWith("# why\n"),
    ).toBe(true);
  });
});
