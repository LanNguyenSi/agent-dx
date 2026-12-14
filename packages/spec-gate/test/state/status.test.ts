import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { statusSpecDir } from "../../src/state/index.js";
import {
  bindOk,
  draftSpecDir,
  proposedRepo,
  answerObj,
  question,
  questionsFile,
} from "./helpers.js";

const read = (dir: string) => {
  const result = statusSpecDir(dir);
  if (!result.ok) throw new Error(result.message);
  return result.report;
};

describe("status verb", () => {
  it("reports the draft snapshot of the valid fixture", () => {
    const report = read(draftSpecDir());
    expect(report.format).toBe("spec-gate-status/1");
    expect(report.spec).toBe("tiny-valid");
    expect(report.status).toBe("draft");
    expect(report.triage).toEqual({
      stored: "actionable",
      derived: "actionable",
      profile: "full",
    });
    expect(report.questions).toEqual({
      total: 0,
      answered: 0,
      unanswered: 0,
      blocking_unanswered: 0,
      provisional: 0,
    });
    expect(report.residuals).toEqual({ total: 0, open: 0, open_ids: [] });
    expect(report.bindings).toEqual({ by_status: { new: 1, existing: 0 } });
    expect(report.rows_without_binding).toEqual([]);
    expect(report.bindings_log).toEqual({
      entries: 0,
      propose_commit: null,
    });
    expect(report.acks).toBe(0);
    expect(report.coldread).toBeUndefined();
    expect(report.errors).toEqual([]);
    expect(report.error_details).toEqual([]);
  });

  it("keeps errors as today and names each file in error_details on a fresh spec dir", () => {
    const dir = draftSpecDir({ "spec.md": null, "testplan.yaml": null });
    const report = read(dir);
    expect(report.errors).toEqual(["input-missing", "input-missing"]);
    expect(report.error_details).toEqual([
      { code: "input-missing", file: "spec.md" },
      { code: "input-missing", file: "testplan.yaml" },
    ]);
    expect(JSON.stringify(report)).toMatch(
      /^\{"format":"spec-gate-status\/1",.*,"errors":\["input-missing","input-missing"\],"error_details":\[\{"code":"input-missing","file":"spec.md"\},\{"code":"input-missing","file":"testplan.yaml"\}\]\}$/,
    );
  });

  it.each([
    {
      name: "a required file missing beside an unusable one",
      overrides: { "spec.md": null } as Record<string, string | null>,
      links: ["testplan.yaml"],
      expected: [
        { code: "input-missing", file: "spec.md" },
        { code: "input-not-regular", file: "testplan.yaml" },
      ],
    },
    {
      name: "two unusable triage and bindings files",
      overrides: {} as Record<string, string | null>,
      links: ["triage.json", "bindings.yaml"],
      expected: [
        { code: "input-not-regular", file: "triage.json" },
        { code: "input-not-regular", file: "bindings.yaml" },
      ],
    },
    {
      name: "an unusable log beside an unusable acks file",
      overrides: {} as Record<string, string | null>,
      links: ["bindings.log", "acks.yaml"],
      expected: [
        { code: "input-not-regular", file: "bindings.log" },
        { code: "input-not-regular", file: "acks.yaml" },
      ],
    },
  ])(
    "keeps errors and error_details equal in length and order: $name",
    ({ overrides, links, expected }) => {
      const dir = draftSpecDir(overrides);
      for (const link of links) {
        const file = path.join(dir, link);
        fs.rmSync(file, { force: true });
        fs.writeFileSync(path.join(dir, "other.json"), "{}");
        fs.symlinkSync("other.json", file);
      }
      const report = read(dir);
      expect(report.error_details).toEqual(expected);
      expect(report.error_details.map((detail) => detail.code)).toEqual(
        report.errors,
      );
    },
  );

  it("counts open residuals and questions", () => {
    const residuals =
      "## Residuals\n\n- RS-1: A blind spot.\n  - class: blind-spot\n  - status: open\n\n- RS-2: A resolved one.\n  - class: untestable\n  - status: resolved\n\n";
    const specMd = fs
      .readFileSync(path.join(draftSpecDir(), "spec.md"), "utf8")
      .replace("\n## Source ledger", `\n${residuals}## Source ledger`);
    const dir = draftSpecDir({
      "spec.md": specMd,
      "questions.json": questionsFile(
        [question("QN-1", { blocking: true })],
        [],
      ),
    });
    const report = read(dir);
    expect(report.residuals).toEqual({ total: 2, open: 1, open_ids: ["RS-1"] });
    expect(report.questions).toMatchObject({
      total: 1,
      blocking_unanswered: 1,
    });
  });

  it.each([
    {
      name: "both keys",
      front: "round: 2\nopen:\n  high: 1\n  medium: 0\n",
      expected: { round: 2, open: { high: 1, medium: 0 } },
    },
    {
      name: "round only",
      front: "round: 3\n",
      expected: { round: 3, open: null },
    },
    {
      name: "open only",
      front: "open:\n  high: 0\n  medium: 2\n",
      expected: { round: null, open: { high: 0, medium: 2 } },
    },
    {
      name: "neither key",
      front: "",
      expected: { round: null, open: null },
    },
  ])(
    "reads the cold-read outcome from the work tree: $name",
    ({ front, expected }) => {
      const coldread =
        `---\ndigest: sha256:${"0".repeat(64)}\nindependent: true\n` +
        `${front}---\n\nNo findings.\n`;
      const report = read(draftSpecDir({ "review/coldread.md": coldread }));
      expect(report.coldread).toEqual(expected);
      expect(report.errors).toEqual([]);
      expect(JSON.parse(JSON.stringify(report)).coldread).toEqual(expected);
    },
  );

  it("no cold read: no coldread field in the JSON line", () => {
    const report = read(draftSpecDir());
    expect(report.coldread).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("coldread");
  });

  it("a cold read that does not load is null with its code and file listed", () => {
    const dir = draftSpecDir();
    fs.mkdirSync(path.join(dir, "review"), { recursive: true });
    fs.writeFileSync(path.join(dir, "real.json"), "{}");
    fs.symlinkSync("../real.json", path.join(dir, "review", "coldread.md"));
    const report = read(dir);
    expect(report.coldread).toBeNull();
    expect(report.errors).toContain("input-not-regular");
    expect(report.error_details).toContainEqual({
      code: "input-not-regular",
      file: "review/coldread.md",
    });
  });

  it("counts the provisional answers in the question counts", () => {
    const dir = draftSpecDir({
      "questions.json": questionsFile(
        [question("QN-1"), question("QN-2")],
        [answerObj("QN-1", { provisional: true }), answerObj("QN-2")],
      ),
    });
    expect(read(dir).questions).toEqual({
      total: 2,
      answered: 2,
      unanswered: 0,
      blocking_unanswered: 0,
      provisional: 1,
    });
  });

  it("shows the bindings.log entry count and propose commit after propose and bind", async () => {
    const base = await proposedRepo();
    bindOk(base.repo, "TP-1", {
      status: "existing",
      selector: "rejects old token",
    });
    const report = read(base.repo.spec);
    expect(report.status).toBe("proposed");
    expect(report.bindings_log?.entries).toBe(2);
    expect(report.bindings_log?.propose_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(report.rows_without_binding).toEqual(["TP-3"]);
    expect(report.acks).toBe(0);
    expect(report.errors).toEqual([]);
  });

  it("reports a file that does not load as null and names its code", () => {
    const dir = draftSpecDir({
      "questions.json": questionsFile([question("QN-1")], []),
    });
    const file = path.join(dir, "questions.json");
    fs.rmSync(file);
    fs.writeFileSync(path.join(dir, "real.json"), "{}");
    fs.symlinkSync("real.json", file);
    const report = read(dir);
    expect(report.questions).toBeNull();
    expect(report.errors).toContain("input-not-regular");
    expect(report.error_details).toEqual([
      { code: "input-not-regular", file: "questions.json" },
    ]);
    expect(report.error_details.map((detail) => detail.code)).toEqual(
      report.errors,
    );
  });

  it("refuses a directory that is not one", () => {
    const result = statusSpecDir(path.join(draftSpecDir(), "missing"));
    expect(result.ok).toBe(false);
  });

  it("reports stored, derived and profile separately when the stored class is stale", () => {
    const triage = {
      single_goal: { value: "yes", evidence: "one goal in the ticket" },
      code_related: {
        value: "yes",
        evidence: "the ticket names the auth module",
      },
      core_is_decision: {
        value: "no",
        evidence: "the ticket states the behaviour",
      },
      scope_within_request: {
        value: "yes",
        evidence: "the ticket asks for it",
      },
      multiple_repos: { value: "no", evidence: "one repository" },
      trivial: { value: "no", evidence: "touches the auth flow" },
      blocking_unknowns: [],
      class: "split",
      rule_version: 1,
    };
    const report = read(
      draftSpecDir({ "triage.json": JSON.stringify(triage) }),
    );
    expect(report.errors).toEqual([]);
    expect(report.triage?.stored).toBe("split");
    expect(report.triage?.derived).toBe("actionable");
    expect(report.triage?.profile).toBe("full");
  });
});
