/**
 * `spec-gate questions`: a read-only view of the questions still open in a
 * spec directory. With `--comment-draft <file>` it also writes that one new
 * file, the Markdown a person can post as a comment; the spec directory and
 * every file in it stay untouched, and nothing is ever posted.
 *
 * The files are read through the lint's hardened reader and parsers, so a
 * link, a non-regular file, a file over the size cap or non-UTF-8 text is
 * refused as a named error, and `questions.json` is optional: with none the
 * report holds no questions and no unanswered ones. `spec.md` is required,
 * because the report names the spec it is about.
 *
 * The frontier of a spec is every unanswered question: the format has no
 * field by which one question depends on another, so an unanswered question
 * is open whatever else is open. `unanswered` lists them in numeric ID
 * order, each with the fields exactly as the file holds them.
 */
import fs from "node:fs";
import path from "node:path";
import {
  parseQuestions,
  parseSpec,
  type Question,
  type Questions,
} from "../formats/index.js";
import { readSpecFile } from "../lint/files.js";
import { QUESTIONS_FILE, SPEC_FILE } from "../lint/load.js";

export const QUESTIONS_REPORT_FORMAT = "spec-gate-questions/1";

export interface QuestionCounts {
  total: number;
  answered: number;
  unanswered: number;
  blocking_unanswered: number;
  /** Answered questions whose current answer is still provisional. */
  provisional: number;
}

export interface QuestionsReport {
  format: typeof QUESTIONS_REPORT_FORMAT;
  spec: string;
  questions: Question[];
  counts: QuestionCounts;
}

export type QuestionsResult =
  | { ok: true; report: QuestionsReport }
  | { ok: false; code: string; message: string };

/** The numeric tail of a `QN-<n>` ID; used to order unanswered questions. */
function qnNumber(id: string): number {
  return Number(id.slice(3));
}

/**
 * The unanswered questions of a parsed document, in numeric ID order, and
 * the counts. Shared by `questions` and `status`.
 */
export function unansweredQuestions(doc: Questions): {
  unanswered: Question[];
  counts: QuestionCounts;
} {
  const answered = new Set(doc.answers.map((a) => a.question));
  const unanswered = doc.questions
    .filter((q) => !answered.has(q.id))
    .sort((a, b) => qnNumber(a.id) - qnNumber(b.id));
  const answeredCount = doc.questions.filter((q) => answered.has(q.id)).length;
  return {
    unanswered,
    counts: {
      total: doc.questions.length,
      answered: answeredCount,
      unanswered: unanswered.length,
      blocking_unanswered: unanswered.filter((q) => q.blocking).length,
      provisional: doc.answers.filter((a) => a.provisional === true).length,
    },
  };
}

function isDirectory(specDir: string): boolean {
  try {
    const stat = fs.lstatSync(path.resolve(specDir));
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Reads `<specDir>` and reports its questions. A directory that is not one,
 * a `spec.md` that cannot be read or parsed, or a `questions.json` that is
 * present but cannot be read or parsed is a named refusal; an absent
 * `questions.json` is no questions.
 */
export function questionsSpecDir(specDir: string): QuestionsResult {
  if (!isDirectory(specDir)) {
    return {
      ok: false,
      code: "input-missing",
      message: `questions: ${specDir} is not a directory`,
    };
  }
  const dir = path.resolve(specDir);

  const specRead = readSpecFile(dir, SPEC_FILE);
  if (!specRead.ok) {
    return {
      ok: false,
      code: specRead.code,
      message: `questions: ${specRead.message}`,
    };
  }
  const spec = parseSpec(specRead.text);
  if (!spec.ok) {
    const first = spec.errors[0]!;
    return {
      ok: false,
      code: first.code,
      message: `questions: ${SPEC_FILE} does not parse (${first.code} at ${first.path})`,
    };
  }

  const questionsRead = readSpecFile(dir, QUESTIONS_FILE);
  let doc: Questions = { questions: [], answers: [] };
  if (questionsRead.ok) {
    const parsed = parseQuestions(questionsRead.text);
    if (!parsed.ok) {
      const first = parsed.errors[0]!;
      return {
        ok: false,
        code: first.code,
        message: `questions: ${QUESTIONS_FILE} does not parse (${first.code} at ${first.path})`,
      };
    }
    doc = parsed.value;
  } else if (questionsRead.code !== "input-missing") {
    return {
      ok: false,
      code: questionsRead.code,
      message: `questions: ${questionsRead.message}`,
    };
  }

  const { unanswered, counts } = unansweredQuestions(doc);
  return {
    ok: true,
    report: {
      format: QUESTIONS_REPORT_FORMAT,
      spec: spec.value.frontmatter.id,
      questions: unanswered,
      counts,
    },
  };
}

/** The option of `questions` that also writes a comment draft. */
export const COMMENT_DRAFT_OPTION = "--comment-draft";

/**
 * `text` as a Markdown code span: the opening and closing backtick run is
 * one longer than the longest run inside `text` (the CommonMark rule), so
 * backticks in a label cannot end the span. One padding space stands inside
 * the delimiters when `text` begins or ends with a backtick (an un-padded
 * run would merge with a delimiter and leave no closer) or both begins and
 * ends with a space (CommonMark would else strip both).
 */
function codeSpan(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  const fence = "`".repeat(longest + 1);
  const pad =
    text === "" ||
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.startsWith(" ") && text.endsWith(" ") && /\S/.test(text))
      ? " "
      : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * The Markdown a comment draft carries: every open question in numeric ID
 * order, with its options and its recommendation as `questions.json` holds
 * them. The verb never posts it: a person reads the file and posts it (or
 * not), and `answer` records what comes back. Because an option label goes
 * into a code span of its own backtick run, a label with backticks stands
 * as it is.
 *
 * The text of a question, an option label or a consequence holds no control
 * or format character (the format refuses them), so it is written as it is;
 * the heading lines, the labels of the fields and the note are the only
 * lines the code writes.
 */
export function commentDraft(
  spec: string,
  unanswered: readonly Question[],
): string {
  const head = [
    `# Open questions for ${spec}`,
    "",
    "Each question below is still open. Answer one question per comment and",
    "name its ID in the answer (for example `QN-2`), so that it can be",
    "recorded with `spec-gate answer <spec-dir> <question-id> --answer <text>",
    "--channel comment --author <login>`.",
    "",
  ];
  const blocks = unanswered.map((q) => {
    const lines = [
      `## ${q.id}`,
      "",
      `Target: \`${q.target}\`. Class: \`${q.class}\`. Blocking: ${q.blocking ? "yes" : "no"}.`,
      "",
      q.question,
      "",
    ];
    if (q.options.length > 0) {
      for (const option of q.options) {
        lines.push(`- ${codeSpan(option.label)}: ${option.consequence}`);
      }
      lines.push("");
    }
    if (q.recommended !== undefined) {
      const reason =
        q.recommended_reason === undefined ? "" : ` (${q.recommended_reason})`;
      lines.push(`Recommended: \`${q.recommended}\`${reason}`, "");
    }
    return lines.join("\n");
  });
  return [...head, ...blocks].join("\n").replace(/\n+$/, "");
}

/** The writing of a comment draft: written, or refused with a code. */
export type DraftResult =
  { ok: true } | { ok: false; code: string; message: string };

/**
 * Writes `text` into `target`, which must not exist yet (also not as a
 * link, and not dangling): the file is created through `wx`, so an existing
 * file is never replaced, not even one that appeared between the check and
 * the write. A refusal writes nothing.
 */
export function writeCommentDraft(target: string, text: string): DraftResult {
  const refused = (code: string, message: string): DraftResult => ({
    ok: false,
    code,
    message: `questions: ${message}`,
  });
  try {
    fs.lstatSync(target);
    return refused(
      "draft-exists",
      `${target} already exists; a comment draft is only ever written to a new file`,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return refused(
        "draft-unusable",
        `${target} cannot be checked (${(err as NodeJS.ErrnoException).code ?? "unknown error"})`,
      );
    }
  }
  try {
    fs.writeFileSync(target, `${text}\n`, { flag: "wx" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return refused(
      "draft-write-failed",
      `cannot write ${target} (${code ?? "unknown error"})`,
    );
  }
  return { ok: true };
}
