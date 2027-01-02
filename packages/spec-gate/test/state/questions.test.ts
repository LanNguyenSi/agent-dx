import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  commentDraft,
  questionsSpecDir,
  writeCommentDraft,
} from "../../src/state/index.js";
import { answerObj, draftSpecDir, question, questionsFile } from "./helpers.js";

describe("questions verb", () => {
  it("lists unanswered questions in numeric ID order with their counts", () => {
    const dir = draftSpecDir({
      "questions.json": questionsFile(
        [
          question("QN-2", { blocking: true }),
          question("QN-1"),
          question("QN-10"),
          question("QN-3"),
        ],
        [
          {
            question: "QN-3",
            answer: "x",
            channel: "chat",
            author: "a",
            time: "2000-01-31T12:00:00Z",
          },
        ],
      ),
    });
    const result = questionsSpecDir(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.format).toBe("spec-gate-questions/1");
    expect(result.report.spec).toBe("tiny-valid");
    expect(result.report.questions.map((q) => q.id)).toEqual([
      "QN-1",
      "QN-2",
      "QN-10",
    ]);
    expect(result.report.questions[1]).toEqual(
      question("QN-2", { blocking: true }),
    );
    expect(result.report.counts).toEqual({
      total: 4,
      answered: 1,
      unanswered: 3,
      blocking_unanswered: 1,
      provisional: 0,
    });
  });

  it("counts a provisional answer as answered and as provisional, not as unanswered", () => {
    const dir = draftSpecDir({
      "questions.json": questionsFile(
        [question("QN-1"), question("QN-2"), question("QN-3")],
        [
          answerObj("QN-1", { provisional: true, until: "legal confirms" }),
          answerObj("QN-2"),
        ],
      ),
    });
    const result = questionsSpecDir(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.questions.map((q) => q.id)).toEqual(["QN-3"]);
    expect(result.report.counts).toEqual({
      total: 3,
      answered: 2,
      unanswered: 1,
      blocking_unanswered: 0,
      provisional: 1,
    });
  });

  it("counts a confirmed answer whose history holds a provisional entry as final, provisional 0", () => {
    const dir = draftSpecDir({
      "questions.json": questionsFile(
        [question("QN-1")],
        [
          answerObj("QN-1", {
            history: [answerObj("QN-1", { provisional: true, until: "x" })],
          }),
        ],
      ),
    });
    const result = questionsSpecDir(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.counts).toEqual({
      total: 1,
      answered: 1,
      unanswered: 0,
      blocking_unanswered: 0,
      provisional: 0,
    });
  });

  it("reports no questions and no unanswered when the file holds none", () => {
    const result = questionsSpecDir(draftSpecDir());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.questions).toEqual([]);
    expect(result.report.counts).toEqual({
      total: 0,
      answered: 0,
      unanswered: 0,
      blocking_unanswered: 0,
      provisional: 0,
    });
  });

  it("treats an absent questions.json as no questions", () => {
    const result = questionsSpecDir(draftSpecDir({ "questions.json": null }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.counts.unanswered).toBe(0);
  });

  it("refuses a questions.json that is a link with a named error", () => {
    const dir = draftSpecDir({
      "questions.json": questionsFile([question("QN-1")], []),
    });
    const file = path.join(dir, "questions.json");
    fs.rmSync(file);
    fs.writeFileSync(path.join(dir, "real.json"), "{}");
    fs.symlinkSync("real.json", file);
    const result = questionsSpecDir(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("input-not-regular");
  });

  it("refuses an invalid questions.json and a missing spec.md", () => {
    const bad = questionsSpecDir(draftSpecDir({ "questions.json": "{ nope" }));
    expect(bad.ok).toBe(false);

    const noSpec = questionsSpecDir(draftSpecDir({ "spec.md": null }));
    expect(noSpec.ok).toBe(false);
    if (!noSpec.ok) expect(noSpec.code).toBe("input-missing");
  });

  it("refuses a directory that is not one", () => {
    const result = questionsSpecDir(path.join(draftSpecDir(), "missing"));
    expect(result.ok).toBe(false);
  });
});

describe("questions comment draft", () => {
  /** The parsed unanswered questions of a draft spec that holds `questions`. */
  const open = (questions: unknown[], answers: unknown[] = []) => {
    const dir = draftSpecDir({
      "questions.json": questionsFile(questions, answers),
    });
    const result = questionsSpecDir(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("the spec does not load");
    return result;
  };

  it("renders the open questions in ID order with their options and recommendation", () => {
    const report = open([
      question("QN-10"),
      question("QN-2", {
        blocking: true,
        class: "divergence",
        options: [
          { label: "revoke", consequence: "logs the user out everywhere" },
          { label: "keep", consequence: "the session stays" },
        ],
        recommended: "revoke",
        recommended_reason: "the request says to log out everywhere",
      }),
      question("QN-3"),
    ]);
    const text = commentDraft(report.report.spec, report.report.questions);
    expect(text).toBe(
      [
        "# Open questions for tiny-valid",
        "",
        "Each question below is still open. Answer one question per comment and",
        "name its ID in the answer (for example `QN-2`), so that it can be",
        "recorded with `spec-gate answer <spec-dir> <question-id> --answer <text>",
        "--channel comment --author <login>`.",
        "",
        "## QN-2",
        "",
        "Target: `AC-1`. Class: `divergence`. Blocking: yes.",
        "",
        "Open point QN-2 about the token store?",
        "",
        "- `revoke`: logs the user out everywhere",
        "- `keep`: the session stays",
        "",
        "Recommended: `revoke` (the request says to log out everywhere)",
        "",
        "## QN-3",
        "",
        "Target: `AC-1`. Class: `blind-spot`. Blocking: no.",
        "",
        "Open point QN-3 about the token store?",
        "",
        "## QN-10",
        "",
        "Target: `AC-1`. Class: `blind-spot`. Blocking: no.",
        "",
        "Open point QN-10 about the token store?",
      ].join("\n"),
    );
  });

  it("leaves out the option list and the recommendation a question does not carry", () => {
    const report = open([
      question("QN-1", {
        options: [{ label: "keep", consequence: "the session stays" }],
        recommended: "keep",
      }),
      question("QN-2", {
        options: [{ label: "keep", consequence: "the session stays" }],
      }),
      question("QN-3"),
    ]);
    const text = commentDraft(report.report.spec, report.report.questions);
    // A recommendation with no reason is named with no reason and no brackets.
    expect(text).toContain("Recommended: `keep`\n\n## QN-2");
    expect(text).not.toContain("()");
    // A question with no options carries no list.
    expect(text.split("## QN-3")[1]).not.toContain("- `");
    const bare = commentDraft("s", open([question("QN-1")]).report.questions);
    expect(bare).not.toContain("Recommended:");
    expect(bare).not.toContain("- `");
    // The answered question is not in the draft at all.
    const answered = open(
      [question("QN-1"), question("QN-2")],
      [answerObj("QN-1")],
    );
    const draft = commentDraft(answered.report.spec, answered.report.questions);
    expect(draft).toContain("## QN-2");
    expect(draft).not.toContain("## QN-1\n");
  });

  it("wraps an option label in a backtick run longer than any run inside it", () => {
    const report = open([
      question("QN-1", {
        options: [
          { label: "plain", consequence: "holds no backtick" },
          { label: "use `--strict`", consequence: "warnings fail" },
          { label: "keep `` as a pair", consequence: "the run stands" },
        ],
      }),
    ]);
    const text = commentDraft(report.report.spec, report.report.questions);
    // One backtick delimits a label without any; a label holding a single
    // backtick needs a run of two; a label holding a run of two needs three.
    expect(text).toContain("- `plain`: holds no backtick");
    expect(text).toContain("- `` use `--strict` ``: warnings fail");
    expect(text).toContain("- ```keep `` as a pair```: the run stands");
  });

  it("pads a label that starts with a backtick or is wrapped in spaces", () => {
    const report = open([
      question("QN-1", {
        options: [
          { label: "`x", consequence: "starts with a backtick" },
          { label: "x`", consequence: "ends with a backtick" },
          { label: " a ", consequence: "wrapped in spaces" },
        ],
      }),
      question("QN-2", {
        options: [
          { label: " a", consequence: "starts with a space" },
          { label: "a ", consequence: "ends with a space" },
        ],
      }),
    ]);
    const text = commentDraft(report.report.spec, report.report.questions);
    // A run that touches a delimiter would merge with it, and CommonMark
    // strips one space on each side of a span that is wrapped in spaces: one
    // padding space keeps both from changing the label.
    expect(text).toContain("- `` `x ``: starts with a backtick");
    expect(text).toContain("- `` x` ``: ends with a backtick");
    expect(text).toContain("- `  a  `: wrapped in spaces");
    // A space on one side only is kept by CommonMark, so no padding.
    expect(text).toContain("- ` a`: starts with a space");
    expect(text).toContain("- `a `: ends with a space");
  });

  it("writes the draft into a new file and into no other", () => {
    const dir = draftSpecDir();
    const target = path.join(dir, "draft.md");
    expect(writeCommentDraft(target, "text")).toEqual({ ok: true });
    expect(fs.readFileSync(target, "utf8")).toBe("text\n");

    expect(writeCommentDraft(target, "other").ok).toBe(false);
    expect(writeCommentDraft(target, "other")).toMatchObject({
      code: "draft-exists",
    });
    expect(fs.readFileSync(target, "utf8")).toBe("text\n");
  });

  it("never replaces a file that appears between the check and the write", () => {
    const dir = draftSpecDir();
    const target = path.join(dir, "draft.md");
    fs.writeFileSync(target, "mine\n");
    // The check of its own says the path is free, so only the open itself can
    // keep the file that is there: the write must not replace it.
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation(() => {
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    });
    let result;
    try {
      result = writeCommentDraft(target, "text");
    } finally {
      spy.mockRestore();
    }
    expect(result).toMatchObject({ code: "draft-write-failed" });
    expect(fs.readFileSync(target, "utf8")).toBe("mine\n");
  });

  it("refuses a link and a path whose directory is missing", () => {
    const dir = draftSpecDir();
    const link = path.join(dir, "link.md");
    fs.writeFileSync(path.join(dir, "real.md"), "real\n");
    fs.symlinkSync("real.md", link);
    expect(writeCommentDraft(link, "text")).toMatchObject({
      code: "draft-exists",
    });
    expect(fs.readFileSync(path.join(dir, "real.md"), "utf8")).toBe("real\n");

    const dangling = path.join(dir, "dangling.md");
    fs.symlinkSync("nowhere.md", dangling);
    expect(writeCommentDraft(dangling, "text")).toMatchObject({
      code: "draft-exists",
    });
    expect(fs.existsSync(path.join(dir, "nowhere.md"))).toBe(false);

    expect(
      writeCommentDraft(path.join(dir, "nope", "draft.md"), "text"),
    ).toMatchObject({ code: "draft-write-failed" });
    expect(fs.existsSync(path.join(dir, "nope"))).toBe(false);
  });
});
