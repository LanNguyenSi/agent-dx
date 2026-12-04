/**
 * `answer` under `specs_root`: the spec directory must sit at
 * `<root>/<name>`, the root being the one the working tree's settings name
 * (the default `specs` without them, and outside a git work tree).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseQuestions } from "../../src/formats/index.js";
import { answerSpecDir, type AnswerResult } from "../../src/state/index.js";
import { validFiles } from "../lint/helpers.js";
import { clockAt, question, questionsFile } from "../state/helpers.js";

const CLOCK = clockAt("2010-05-06T07:08:09Z");
const REQUEST = {
  question: "QN-1",
  answer: "yes",
  channel: "chat",
  author: "alice",
} as const;

const created: string[] = [];

afterAll(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Place {
  /** The scratch directory that holds everything. */
  top: string;
  /** The absolute spec directory. */
  spec: string;
}

/**
 * A scratch directory with the draft spec at `at` below it. `config` is the
 * text of the settings file (`undefined`: none); `git` makes the scratch
 * directory a git work tree.
 */
function place(
  at: string,
  options: { config?: string; git?: boolean } = {},
): Place {
  const top = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-answer-root-")),
  );
  created.push(top);
  if (options.git !== false) {
    execFileSync("git", ["init", "-q"], { cwd: top, timeout: 30_000 });
  }
  if (options.config !== undefined) {
    fs.mkdirSync(path.join(top, ".spec-gate"));
    fs.writeFileSync(
      path.join(top, ".spec-gate", "config.yaml"),
      options.config,
    );
  }
  const spec = path.join(top, ...at.split("/"));
  const files = {
    ...validFiles(),
    "questions.json": questionsFile([question("QN-1")], []),
  };
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(spec, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return { top, spec };
}

const rootIs = (root: string): string => `specs_root: ${root}\n`;

const answered = (spec: string): number => {
  const parsed = parseQuestions(
    fs.readFileSync(path.join(spec, "questions.json"), "utf8"),
  );
  if (!parsed.ok) throw new Error("questions.json did not parse");
  return parsed.value.answers.length;
};

function accepted(p: Place): void {
  const result = answerSpecDir(p.spec, REQUEST, CLOCK);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(answered(p.spec)).toBe(1);
}

function refused(p: Place, code: string): AnswerResult {
  const before = fs.readFileSync(path.join(p.spec, "questions.json"));
  const result = answerSpecDir(p.spec, REQUEST, CLOCK);
  expect(result.ok, JSON.stringify(result)).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
  expect(fs.readFileSync(path.join(p.spec, "questions.json"))).toEqual(before);
  return result;
}

describe("answer: the spec directory under the default root", () => {
  it("a git work tree without settings accepts specs/<name>", () => {
    accepted(place("specs/s1"));
  });

  it("specs_root absent from the settings accepts specs/<name>", () => {
    accepted(place("specs/s1", { config: "approval: none\n" }));
  });

  it("specs_root: specs accepts specs/<name>", () => {
    accepted(place("specs/s1", { config: rootIs("specs") }));
  });

  it("outside a git work tree accepts specs/<name>", () => {
    accepted(place("specs/s1", { git: false }));
  });

  it("outside a git work tree ignores a settings file and keeps the default root", () => {
    const p = place("a/b/c/s1", { git: false, config: rootIs("a/b/c") });
    refused(p, "spec-dir-not-spec-layout");
  });

  it("a directory that is not specs/<name> is refused", () => {
    refused(place("loose/s1"), "spec-dir-not-spec-layout");
  });
});

describe("answer: the spec directory under a configured root", () => {
  it("a root of one segment other than specs", () => {
    accepted(place("rfcs/s1", { config: rootIs("rfcs") }));
  });

  it("a nested root a/b/c accepts a/b/c/<name>", () => {
    accepted(place("a/b/c/s1", { config: rootIs("a/b/c") }));
  });

  it("a nested root refuses specs/<name>", () => {
    refused(
      place("specs/s1", { config: rootIs("a/b/c") }),
      "spec-dir-not-spec-layout",
    );
  });

  it("a nested root refuses a sibling directory named specs below the parent of the root", () => {
    refused(
      place("a/b/specs/s1", { config: rootIs("a/b/c") }),
      "spec-dir-not-spec-layout",
    );
  });

  it("a nested root refuses a directory one level deeper than <name>", () => {
    refused(
      place("a/b/c/s1/inner", { config: rootIs("a/b/c") }),
      "spec-dir-not-spec-layout",
    );
  });

  it("a nested root refuses the root itself", () => {
    refused(
      place("a/b/c", { config: rootIs("a/b/c") }),
      "spec-dir-not-spec-layout",
    );
  });

  it("a nested root refuses a directory that shares only the last segment", () => {
    refused(
      place("x/c/s1", { config: rootIs("a/b/c") }),
      "spec-dir-not-spec-layout",
    );
  });

  it("a nested root refuses a directory of the same depth that shares only the last segment of the root", () => {
    refused(
      place("x/y/c/s1", { config: rootIs("a/b/c") }),
      "spec-dir-not-spec-layout",
    );
  });

  it("a nested root refuses a directory with other segments in front of the root", () => {
    refused(
      place("x/a/b/c/s1", { config: rootIs("a/b/c") }),
      "spec-dir-not-spec-layout",
    );
  });

  it("the default root refuses a specs directory below another directory of the work tree", () => {
    refused(place("vendor/specs/s1"), "spec-dir-not-spec-layout");
  });

  it("a spec directory reached through a link to a directory above it is measured by its real place", () => {
    const p = place("a/b/c/s1", { config: rootIs("a/b/c") });
    const link = path.join(
      fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-answer-link-")),
      ),
      "alias",
    );
    created.push(path.dirname(link));
    fs.symlinkSync(p.top, link);
    accepted({ top: p.top, spec: path.join(link, "a", "b", "c", "s1") });
    expect(answered(p.spec)).toBe(1);
  });

  it("the settings of the toplevel decide when the spec directory lies below it", () => {
    accepted(place("docs/specs/s1", { config: rootIs("docs/specs") }));
  });
});

describe("answer: a settings file that cannot be used is refused", () => {
  it("an invalid specs_root", () => {
    const p = place("specs/s1", { config: rootIs("../elsewhere") });
    const result = refused(p, "specs-root-unusable");
    if (!result.ok) expect(result.message).toContain("specs_root");
  });

  it("a settings file that does not parse", () => {
    refused(
      place("specs/s1", { config: "approval: [\n" }),
      "specs-root-unusable",
    );
  });

  it("a settings path that is a directory", () => {
    const p = place("specs/s1");
    fs.mkdirSync(path.join(p.top, ".spec-gate", "config.yaml"), {
      recursive: true,
    });
    refused(p, "specs-root-unusable");
  });
});
