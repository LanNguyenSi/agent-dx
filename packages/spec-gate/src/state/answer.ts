/**
 * `spec-gate answer`: the one verb that writes an answer into
 * `questions.json`. Nothing else records an answer: the format has no
 * writer, and a hand-edited answer carries no provenance the tools can
 * trust.
 *
 * Every refusal is a returned message, never a partial write. The file is
 * read through the lint's hardened reader (a link, a non-regular file, a
 * file over the cap or non-UTF-8 text is refused as a named error) and
 * replaced through `replaceFile`, so a reader sees the old or the new file
 * whole and an existing file keeps its permission bits. The run holds the
 * spec directory's lock (`../spec-dir-guard.ts`) from before the first read
 * until after the write, and a file changed by hand in between is refused.
 *
 * The answer's `time` comes from a clock the caller supplies (a library
 * seam for tests), never from an argument: there is no flag and no
 * environment override for it. The clock is read once and rendered as a
 * UTC second with a trailing `Z`, which is the only spelling the format's
 * time field accepts.
 *
 * `--accept-recommended` is how a `yes` to a recommendation is recorded:
 * the answer and its `option` both take the question's `recommended`
 * label, never the first option. Any question class may carry a
 * recommendation, so `--accept-recommended` answers a question of any class
 * that has one. `--option` says which label a free
 * `--answer` chose and must be one of the question's options.
 *
 * A provisional answer (`--provisional`, with an optional `--until` saying
 * what it waits for) is a working answer. It can be replaced by another
 * `answer` call, which moves the old answer into the new one's `history`,
 * and it can be made final with `--confirm`, which keeps the text, records
 * the confirming channel, author and time, and moves the provisional answer
 * into `history`. A final answer is never replaced. None of this reaches
 * `spec.md`, so the digest does not change.
 */
import fs from "node:fs";
import path from "node:path";
import {
  parseQuestions,
  parseSpec,
  type Answer,
  type AnswerRecord,
  type Question,
  type Questions,
} from "../formats/index.js";
import { findForbiddenCharacter } from "../formats/chars.js";
import { ANSWER_CHANNELS } from "../formats/vocab.js";
import { readSpecFileBytes } from "../lint/files.js";
import { QUESTIONS_FILE, SPEC_FILE } from "../lint/load.js";
import { isSpecLayout, specsRootInWorkTree } from "../lint/work-tree-root.js";
import { withSpecDirLock } from "../spec-dir-guard.js";
import { replaceFile } from "./write.js";

/** A clock: returns the instant an answer was given. Reads no argument. */
export type Clock = () => Date;

/** The real clock, the default every verb uses. */
export const systemClock: Clock = () => new Date();

const QN_RE = /^QN-[1-9][0-9]{0,8}$/;

export interface AnswerRequest {
  /** The question ID being answered (`QN-<n>`). */
  question: string;
  /** `--answer`: the free answer text. */
  answer?: string;
  /** `--option`: the label of the chosen option; only with `--answer`. */
  option?: string;
  /** `--accept-recommended`: take the question's recommended option. */
  acceptRecommended?: boolean;
  /** `--channel`: file, chat or comment. */
  channel: string;
  /** `--author`: the login of the person who answered. */
  author: string;
  /** `--comment-url`: an https URL, only with `--channel comment`. */
  commentUrl?: string;
  /** `--provisional`: record a working answer that a person will confirm. */
  provisional?: boolean;
  /** `--until`: what a provisional answer waits for; only with `--provisional`. */
  until?: string;
  /**
   * `--confirm`: make the question's provisional answer final. Takes no
   * answer text, option, `--provisional` or `--until`.
   */
  confirm?: boolean;
}

/** The named reason an answer was refused; every one maps to exit 2. */
export type AnswerRefusalCode =
  | "spec-dir-not-a-directory"
  | "spec-dir-not-spec-layout"
  | "specs-root-unusable"
  | "channel-invalid"
  | "answer-choice"
  | "empty-answer"
  | "empty-author"
  | "comment-url-channel"
  | "comment-url-https"
  | "empty-until"
  | "until-invalid"
  | "until-without-provisional"
  | "confirm-conflict"
  | "not-provisional"
  | "questions-missing"
  | "questions-unreadable"
  | "questions-invalid"
  | "spec-unreadable"
  | "spec-not-draft"
  | "unknown-question"
  | "already-answered"
  | "option-not-label"
  | "recommended-not-allowed"
  | "spec-dir-locked"
  | "write-failed";

export type AnswerResult =
  | { ok: true; question: string; answers: number }
  | { ok: false; code: AnswerRefusalCode; message: string };

function refuse(code: AnswerRefusalCode, message: string): AnswerResult {
  return { ok: false, code, message: `answer: ${message}` };
}

/** The clock's instant as the format's UTC second: `...T..:..:..Z`. */
export function answerTime(now: Clock): string {
  return now()
    .toISOString()
    .replace(/\.[0-9]{3}Z$/, "Z");
}

/** A question as the file holds it: fixed key order, absent fields left out. */
function serializeQuestion(q: Question): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: q.id,
    target: q.target,
    class: q.class,
    blocking: q.blocking,
    question: q.question,
    options: q.options.map((o) => ({
      label: o.label,
      consequence: o.consequence,
    })),
  };
  if (q.recommended !== undefined) out["recommended"] = q.recommended;
  if (q.recommended_reason !== undefined)
    out["recommended_reason"] = q.recommended_reason;
  if (q.evidence !== undefined) out["evidence"] = q.evidence;
  return out;
}

/** An answer as the file holds it: fixed key order, absent fields left out. */
function serializeAnswer(a: Answer | AnswerRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {
    question: a.question,
    answer: a.answer,
  };
  if (a.option !== undefined) out["option"] = a.option;
  out["channel"] = a.channel;
  out["author"] = a.author;
  out["time"] = a.time;
  if (a.comment_url !== undefined) out["comment_url"] = a.comment_url;
  if (a.provisional !== undefined) out["provisional"] = a.provisional;
  if (a.until !== undefined) out["until"] = a.until;
  if ("history" in a && a.history !== undefined) {
    out["history"] = a.history.map(serializeAnswer);
  }
  return out;
}

/**
 * The deterministic text of a whole `questions.json`: fixed key order,
 * two-space JSON and a trailing newline. `parseQuestions` of this text
 * deep-equals the document it came from.
 */
export function serializeQuestions(doc: Questions): string {
  const out = {
    questions: doc.questions.map(serializeQuestion),
    answers: doc.answers.map(serializeAnswer),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

function readText(
  dir: string,
  name: string,
):
  | { ok: true; text: string; bytes: Buffer }
  | { ok: false; code: AnswerRefusalCode } {
  const read = readSpecFileBytes(dir, name);
  if (read.ok) return { ok: true, text: read.text, bytes: read.bytes };
  if (read.code === "input-missing") {
    return { ok: false, code: "questions-missing" };
  }
  return { ok: false, code: "questions-unreadable" };
}

/**
 * Appends one answer to `<specDir>/questions.json`. `now` is the clock seam
 * (tests pass a fixed clock); the real verb leaves it out and reads the
 * system clock. Any refusal writes nothing.
 */
export function answerSpecDir(
  specDir: string,
  request: AnswerRequest,
  now: Clock = systemClock,
): AnswerResult {
  const dir = path.resolve(specDir);

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return refuse("spec-dir-not-a-directory", `${specDir} is not a directory`);
  }
  if (dirStat.isSymbolicLink()) {
    return refuse(
      "spec-dir-not-a-directory",
      `${specDir} is a symlink, refusing to write into it`,
    );
  }
  if (!dirStat.isDirectory()) {
    return refuse("spec-dir-not-a-directory", `${specDir} is not a directory`);
  }
  const rooted = specsRootInWorkTree(dir);
  if (!rooted.ok) {
    return refuse("specs-root-unusable", rooted.message);
  }
  if (!isSpecLayout(dir, rooted.root, rooted.top)) {
    return refuse(
      "spec-dir-not-spec-layout",
      `${specDir} must be a spec directory ${rooted.root}/<name>`,
    );
  }

  if (
    !ANSWER_CHANNELS.includes(
      request.channel as (typeof ANSWER_CHANNELS)[number],
    )
  ) {
    return refuse(
      "channel-invalid",
      `--channel must be one of ${ANSWER_CHANNELS.join(", ")}, got ${JSON.stringify(request.channel)}`,
    );
  }
  if (request.author.trim() === "") {
    return refuse("empty-author", "--author must not be empty");
  }

  const confirm = request.confirm === true;
  const hasAnswer = request.answer !== undefined;
  const hasAccept = request.acceptRecommended === true;
  if (request.until !== undefined) {
    if (request.provisional !== true) {
      return refuse("until-without-provisional", "--until needs --provisional");
    }
    if (request.until.trim() === "") {
      return refuse("empty-until", "--until must not be empty");
    }
    if (findForbiddenCharacter(request.until, { allowTab: false }) !== null) {
      return refuse(
        "until-invalid",
        "--until must be one line without control or invisible characters",
      );
    }
  }
  if (confirm) {
    if (
      hasAnswer ||
      hasAccept ||
      request.option !== undefined ||
      request.provisional === true
    ) {
      return refuse(
        "confirm-conflict",
        "--confirm keeps the provisional answer as it is; it takes no --answer, --accept-recommended, --option, --provisional or --until",
      );
    }
  } else if (hasAnswer === hasAccept) {
    return refuse(
      "answer-choice",
      "give exactly one of --answer <text> or --accept-recommended",
    );
  }
  if (hasAnswer && request.answer!.trim() === "") {
    return refuse("empty-answer", "--answer must not be empty");
  }
  if (hasAccept && request.option !== undefined) {
    return refuse(
      "answer-choice",
      "--option is given with --answer only; --accept-recommended takes the recommended option",
    );
  }
  if (request.commentUrl !== undefined) {
    if (request.channel !== "comment") {
      return refuse(
        "comment-url-channel",
        "--comment-url needs --channel comment",
      );
    }
    if (!isHttps(request.commentUrl)) {
      return refuse(
        "comment-url-https",
        `--comment-url must be an https URL, got ${JSON.stringify(request.commentUrl)}`,
      );
    }
  }

  return withSpecDirLock(
    dir,
    QUESTIONS_FILE,
    (held, message) =>
      refuse(held ? "spec-dir-locked" : "write-failed", message),
    () => writeAnswer(dir, request, now),
  );
}

/** The read-change-write of `answer`, run while the lock is held. */
function writeAnswer(
  dir: string,
  request: AnswerRequest,
  now: Clock,
): AnswerResult {
  const confirm = request.confirm === true;
  const hasAccept = request.acceptRecommended === true;

  const questionsRead = readText(dir, QUESTIONS_FILE);
  if (!questionsRead.ok) {
    if (questionsRead.code === "questions-missing") {
      return refuse("questions-missing", `${QUESTIONS_FILE} does not exist`);
    }
    return refuse(
      "questions-unreadable",
      `${QUESTIONS_FILE} cannot be read (it must be a regular UTF-8 file)`,
    );
  }
  const parsed = parseQuestions(questionsRead.text);
  if (!parsed.ok) {
    const first = parsed.errors[0]!;
    return refuse(
      "questions-invalid",
      `${QUESTIONS_FILE} is not valid (${first.code} at ${first.path}); fix it first`,
    );
  }

  const specRead = readText(dir, SPEC_FILE);
  if (!specRead.ok) {
    return refuse("spec-unreadable", `${SPEC_FILE} cannot be read`);
  }
  const spec = parseSpec(specRead.text);
  if (!spec.ok) {
    return refuse("spec-unreadable", `${SPEC_FILE} does not parse`);
  }
  if (spec.value.frontmatter.status !== "draft") {
    return refuse(
      "spec-not-draft",
      `the status is ${spec.value.frontmatter.status}; answer writes answers of a draft spec only`,
    );
  }

  const doc = parsed.value;
  const question = doc.questions.find((q) => q.id === request.question);
  if (question === undefined || !QN_RE.test(request.question)) {
    return refuse(
      "unknown-question",
      `${JSON.stringify(request.question)} is not a question in ${QUESTIONS_FILE}`,
    );
  }
  const current = doc.answers.find((a) => a.question === question.id);
  if (confirm) {
    if (current === undefined) {
      return refuse(
        "not-provisional",
        `question ${question.id} has no answer to confirm`,
      );
    }
    if (current.provisional !== true) {
      return refuse(
        "not-provisional",
        `the answer to ${question.id} is already final; --confirm makes a provisional answer final`,
      );
    }
  } else if (current !== undefined && current.provisional !== true) {
    return refuse(
      "already-answered",
      `question ${question.id} is already answered; a question has at most one answer`,
    );
  }

  let answerText: string;
  let option: string | undefined;
  if (confirm) {
    answerText = current!.answer;
    option = current!.option;
  } else if (hasAccept) {
    const recommended = question.recommended;
    if (recommended === undefined) {
      return refuse(
        "recommended-not-allowed",
        `question ${question.id} has no recommended option to accept`,
      );
    }
    answerText = recommended;
    option = recommended;
  } else {
    answerText = request.answer!;
    if (request.option !== undefined) {
      if (!question.options.some((o) => o.label === request.option)) {
        return refuse(
          "option-not-label",
          `${JSON.stringify(request.option)} is not the label of an option of ${question.id}`,
        );
      }
      option = request.option;
    }
  }

  const answer: Answer = {
    question: question.id,
    answer: answerText,
    ...(option !== undefined ? { option } : {}),
    channel: request.channel as Answer["channel"],
    author: request.author,
    time: answerTime(now),
    ...(request.commentUrl !== undefined
      ? { comment_url: request.commentUrl }
      : {}),
    ...(request.provisional === true ? { provisional: true as const } : {}),
    ...(request.provisional === true && request.until !== undefined
      ? { until: request.until }
      : {}),
  };
  if (current !== undefined) {
    // The replaced provisional answer moves into the history, oldest first,
    // without a history of its own.
    const { history: older = [], ...replaced } = current;
    answer.history = [...older, replaced];
  }

  const next: Questions = {
    questions: doc.questions,
    answers:
      current === undefined
        ? [...doc.answers, answer]
        : doc.answers.map((a) => (a === current ? answer : a)),
  };
  const serialized = serializeQuestions(next);
  const reparsed = parseQuestions(serialized);
  if (!reparsed.ok) {
    return refuse(
      "write-failed",
      `could not produce a valid ${QUESTIONS_FILE}; nothing was written`,
    );
  }
  const wrote = replaceFile(
    dir,
    QUESTIONS_FILE,
    serialized,
    questionsRead.bytes,
  );
  if (!wrote.ok) {
    return refuse("write-failed", wrote.message);
  }
  return { ok: true, question: question.id, answers: next.answers.length };
}

/** Whether `url` parses as an absolute `https:` URL. */
function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}
