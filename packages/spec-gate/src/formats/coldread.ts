/**
 * `review/coldread.md`: the record that a cold reader read one version of
 * the normative layer.
 *
 * Layout: YAML frontmatter with exactly two keys, then free text. The
 * frontmatter says which digest the cold reader read (`digest`, the output
 * of `spec-gate digest` for the spec the reader was given) and whether the
 * reader worked without the author's context (`independent`). The body holds
 * the findings in the reader's own words; no code reads it, and it is not
 * part of the digest.
 *
 * The file proves one thing: it was written for the normative layer as it is
 * now (the lint compares `digest` with the digest it computes). It does not
 * prove that a reading took place. Set by no code step: the cold reader's
 * text is written by the main agent or by a person.
 *
 * The parser is pure like every other format parser: text in, a result out,
 * nothing thrown. A byte order mark at the start of the text is removed, as
 * for every file of a spec directory.
 */
import type { ParseResult } from "./errors.js";
import { ErrorSink, failResult, okResult } from "./errors.js";
import { findForbiddenCharacter, FORBIDDEN_WHAT } from "./chars.js";
import { MAX_INPUT_LENGTH, parseYamlText, stripBom } from "./input.js";
import {
  boolValue,
  describeType,
  isRecord,
  rejectUnknownKeys,
} from "./validate.js";

/** Where the file lives, relative to the spec directory (`/` separated). */
export const COLDREAD_FILE = "review/coldread.md";

/** The only keys of the frontmatter. */
export const COLDREAD_KEYS = ["digest", "independent"] as const;

/** What `spec-gate digest` prints: `sha256:` and 64 lower-case hex digits. */
export const COLDREAD_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export interface ColdRead {
  /** The digest of the normative layer the cold reader read. */
  digest: string;
  /**
   * True when the reader worked from the spec directory alone, without the
   * context of the author. False is allowed and is reported as a warning
   * by the lint and as a gap by the approval check.
   */
  independent: boolean;
}

/** Parses the text of a `review/coldread.md`; the body is never read. */
export function parseColdRead(input: string): ParseResult<ColdRead> {
  if (input.length > MAX_INPUT_LENGTH) {
    return failResult([
      {
        code: "input-too-large",
        path: "$",
        message: `input is ${input.length} characters, the limit is ${MAX_INPUT_LENGTH}`,
      },
    ]);
  }
  const sink = new ErrorSink();
  const lines = stripBom(input).replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") {
    sink.add(
      "missing-frontmatter",
      "frontmatter",
      "a cold read starts with a '---' line that opens the frontmatter",
      1,
    );
    return failResult(sink.errors);
  }
  const close = lines.indexOf("---", 1);
  if (close < 0) {
    sink.add(
      "unterminated-frontmatter",
      "frontmatter",
      "the frontmatter is never closed by a '---' line",
      1,
    );
    return failResult(sink.errors);
  }
  for (let i = 1; i < close; i++) {
    const bad = findForbiddenCharacter(lines[i]!);
    if (bad) {
      sink.add(
        "forbidden-character",
        "frontmatter",
        `the line contains ${bad.label}, ${FORBIDDEN_WHAT}`,
        i + 1,
      );
    }
  }
  const yaml = parseYamlText(
    lines
      .slice(1, close)
      .map((line) => `${line}\n`)
      .join(""),
  );
  if (!yaml.ok) {
    for (const e of yaml.errors) {
      // The loop above has counted every frontmatter line itself.
      if (e.code === "too-many-errors") continue;
      sink.add(
        e.code,
        "frontmatter",
        e.message,
        e.line !== undefined ? e.line + 1 : 2,
      );
    }
    return failResult(sink.errors);
  }
  const rec = yaml.value;
  if (!isRecord(rec)) {
    sink.add(
      "wrong-type",
      "frontmatter",
      `frontmatter must be a mapping, got ${describeType(rec)}`,
      2,
    );
    return failResult(sink.errors);
  }
  rejectUnknownKeys(sink, rec, COLDREAD_KEYS, "frontmatter", "frontmatter");
  for (const key of COLDREAD_KEYS) {
    if (!Object.hasOwn(rec, key)) {
      sink.add(
        "missing-field",
        `frontmatter.${key}`,
        `frontmatter is missing required field ${key}`,
      );
    }
  }
  let digest: string | undefined;
  if (Object.hasOwn(rec, "digest")) {
    const value = rec["digest"];
    if (typeof value !== "string") {
      sink.add(
        "wrong-type",
        "frontmatter.digest",
        `digest must be a string, got ${describeType(value)}`,
      );
    } else if (!COLDREAD_DIGEST_RE.test(value)) {
      sink.add(
        "invalid-value",
        "frontmatter.digest",
        "digest must be sha256: followed by 64 lower-case hex digits, as spec-gate digest prints it",
      );
    } else {
      digest = value;
    }
  }
  const independent = Object.hasOwn(rec, "independent")
    ? boolValue(
        sink,
        rec["independent"],
        "frontmatter.independent",
        "independent",
      )
    : undefined;
  if (!sink.empty || digest === undefined || independent === undefined) {
    return failResult(sink.errors);
  }
  return okResult({ digest, independent });
}
