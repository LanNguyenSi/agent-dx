import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { parseDocument } from "yaml";

import { readAsset } from "./assets.js";
import { extractYamlSource } from "./review-report.js";
import type { Diagnostic } from "./review-report.js";

/**
 * Structural check for a subagent briefing: the YAML of the Subagent input
 * contract in `assets/skill/references/contracts.md`, plus the line forms of
 * a narrow round's `constraints` (the Narrow rounds section of
 * `assets/skill/references/review-and-recovery.md`) and the org-local rules
 * of an optional rules file. This module is the single hand-maintained copy
 * of those shapes in code; `test/docs-consistency.test.ts` parses the
 * contract block and the Narrow rounds section and asserts they match the
 * constants below, so an edit to either without the other fails the suite
 * instead of drifting silently.
 *
 * The check is structural. It never reads the files, docs or runbooks a
 * briefing names, never judges whether the briefing is adequate for its
 * task, and passing it does not authorize a spawn.
 */

/** The roles a briefing can address, in the contract's own spelling. */
export const BRIEFING_ROLES = [
  "advisor",
  "explorer",
  "implementer",
  "reviewer",
  "task_slicer",
] as const;

export type BriefingRole = (typeof BRIEFING_ROLES)[number];

/** Top-level field names of the Subagent input contract, in its own order. */
export const INPUT_CONTRACT_FIELDS = [
  "role",
  "task_id",
  "goal",
  "acceptance_criteria",
  "context",
  "runbooks",
  "constraints",
  "allowed_changes",
  "forbidden_changes",
  "expected_output",
] as const;

/** Field names of the `context` mapping, in the contract's own order. */
export const CONTEXT_FIELDS = ["relevant_files", "relevant_docs"] as const;

/**
 * The `verification_set` field the contract no longer has. A briefing written
 * for an earlier release may still carry it: an empty one draws a warning, one
 * with content a finding, and it is never read as an unknown field.
 */
export const REMOVED_FIELD = "verification_set";

/** Field names of the `expected_output` mapping. */
export const EXPECTED_OUTPUT_FIELDS = ["format"] as const;

/** The only `expected_output.format` value the contract names. */
export const EXPECTED_OUTPUT_FORMAT = "structured";

/** Fields only an implementer or reviewer briefing carries: `runbooks`. */
export const ROLE_RESTRICTED_FIELDS = ["runbooks"] as const;
export const ROLES_WITH_RESTRICTED_FIELDS: readonly BriefingRole[] = [
  "implementer",
  "reviewer",
];

/** Roles whose briefing must list at least one acceptance criterion. */
const ROLES_NEEDING_ACCEPTANCE_CRITERIA: readonly BriefingRole[] = [
  "implementer",
  "reviewer",
];

/**
 * One line form of a narrow round's `constraints`: a line that starts with
 * the label, an ASCII colon and, for the round line, the fixed value.
 * `prefix` is the literal text the Narrow rounds section shows at the start
 * of the matching list item. How a line is read is defined in one place,
 * {@link normaliseConstraints}.
 */
export interface NarrowLineForm {
  id:
    | "round"
    | "time-budget"
    | "mandatory-probes"
    | "replay-scope"
    | "leave-out"
    | "shape-change"
    | "still-run";
  label: string;
  /** Fixed value that follows the colon, when the form has one. */
  value?: string;
  prefix: string;
  /** True when a narrow briefing may leave the line out. */
  optional?: boolean;
}

export const NARROW_LINE_FORMS: readonly NarrowLineForm[] = [
  { id: "round", label: "round", value: "narrow", prefix: "round: narrow" },
  { id: "time-budget", label: "time budget", prefix: "time budget:" },
  {
    id: "mandatory-probes",
    label: "mandatory probes",
    prefix: "mandatory probes:",
  },
  { id: "replay-scope", label: "replay scope", prefix: "replay scope:" },
  { id: "leave-out", label: "may leave out", prefix: "may leave out:" },
  {
    id: "shape-change",
    label: "shape change",
    prefix: "shape change:",
    optional: true,
  },
  { id: "still-run", label: "still run", prefix: "still run:", optional: true },
];

/**
 * A leave-out line that names the full test suite: `suite`, or a full, whole,
 * entire or complete test run, or the bare `npm test` or `npm run test`. Runs
 * on folded content, like the duty patterns, after
 * {@link maskScriptNames}. The rule: a script name that continues with a
 * separator and then a letter or digit (`test-unit`, `test_unit`,
 * `test:unit`, also with a unicode dash) is another script, not the suite.
 * Only an npm script name gets this exception: it is masked on the text as
 * written, because folding would turn the separator into a space, while prose
 * such as `full test-run` stays the suite. A name that only continues after a space
 * (`npm run test unit`, `npm test -- --runInBand`) is the suite, because that
 * is how it was written. Every other spelling is read as folded text.
 */
export const FULL_SUITE_LEAVE_OUT =
  /\bsuites?\b|\bnpm (?:run )?test(?![\w:-])|\b(?:full|whole|entire|complete) tests?\b/;

/** An npm script name whose `test` a separator and a letter or digit continue. */
const NPM_SCRIPT_WITH_SUFFIX =
  /(?<![\p{L}\p{N}])npm(?:[\s_:\u2212\p{Pd}]+run)?[\s_:\u2212\p{Pd}]+test(?=[_:\u2212\p{Pd}][\p{L}\p{N}])/gu;

/**
 * The text of a leave-out line with the `test` of every npm script name that
 * a separator and a letter or digit continues turned into another word, so
 * folding leaves no bare `test` there. A script name is `npm`, optionally
 * followed by `run`, joined by whitespace or a separator, where `npm` does
 * not end a longer word (`pnpm`). Works on the text as written (lower case,
 * wrapper characters dropped, separators kept). Prose such as `full
 * test-run` and a bare `npm test` elsewhere in the line stay as they are.
 */
function maskScriptNames(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(FOLD_DROPPED, "")
    .replace(NPM_SCRIPT_WITH_SUFFIX, (name) => `${name.slice(0, -4)}tezt`);
}

/**
 * The duties the Narrow rounds section names as never droppable under a time
 * budget. `duty` is the phrase as that section words it; `pattern` finds a
 * mention of the duty in a leave-out line. A mention is reported even when
 * the line says the duty is kept: the line lists what may be left out, so
 * it should not name these at all.
 */
export interface NeverDroppableDuty {
  duty: string;
  pattern: RegExp;
}

/**
 * The patterns are a denylist of names. They run on the folded content of a
 * leave-out line ({@link foldText}: lower case, one space for any run of
 * whitespace, `_` or `-`, no wrapper characters), so each is written with
 * single spaces, and every gap in a pattern is bounded. A line they do not
 * flag is not thereby known to leave out nothing that is never droppable.
 */
export const NEVER_DROPPABLE_DUTIES: readonly NeverDroppableDuty[] = [
  {
    duty: "the mutation probe per fixed finding",
    pattern:
      /mutation probe|mandatory probe|per finding probe|probes? (?:per|for each|for every) (?:fixed )?finding/,
  },
  { duty: "`class_closure`", pattern: /class[ .]?closure/ },
  {
    duty: "the tests the round touched",
    pattern:
      /\b(?:touched|changed) tests?|\btests?(?: files?)? (?:(?:that|which) )?(?:(?:the|this) round |it |they |we )?(?:touched|changed)/,
  },
  {
    duty: "the bundle check",
    pattern: /bundle (?:check|validation|validator)|okf/,
  },
  {
    duty: "the hygiene checks this kit requires before a commit and before handback",
    pattern: /hygiene|pre ?commit check/,
  },
  {
    duty: "the reviewer's `review_method` duties",
    pattern: /\breview ?method/,
  },
  {
    duty: "the reviewer's probe replay in run mode `single`",
    pattern: /probe replay|replay[^.;]{0,200}\brun mode/,
  },
];

/**
 * Blanket wording in a leave-out line: it leaves out checks without naming
 * them, so it can leave out a never-droppable duty. Runs on folded content,
 * like the duty patterns.
 */
export const BLANKET_LEAVE_OUT =
  /\b(?:all|every|any) (?:of )?(?:the )?(?:(?:other|remaining|slow|long|full|heavy|expensive) )?(?:checks?|tests?)\b|\bthe (?:other|remaining) (?:checks?|tests?)\b|(?<![\/\w])etc\b(?!\/)|everything|anything else|the rest\b/;

/**
 * Structural-only note, printed with every verdict.
 */
export const STRUCTURAL_ONLY_NOTE =
  "Structural check only: this does not read the files, docs or runbooks the briefing names, does not judge whether the briefing is adequate for its task, and does not authorize a spawn.";

/** The default rules file, resolved against the working directory. */
export const DEFAULT_RULES_PATH = ".ai/workflow/briefing-rules.json";

export interface BriefingResult {
  valid: boolean;
  diagnostics: Diagnostic[];
  /** Non-fatal observations (prose around the fence, a missing replay scope). */
  warnings: string[];
  /** The briefing's role when it names a known one. */
  role: BriefingRole | undefined;
  /** Whether `constraints` declare a narrow round. */
  narrow: boolean;
  /**
   * True when the input yielded no mapping to check (empty, unparsable YAML,
   * or not a mapping): the caller maps this to a usage-class exit.
   */
  unreadable: boolean;
}

/** One org-local rule of a rules file. */
export interface BriefingRule {
  roles: BriefingRole[];
  /** Round kind the rule applies to; absent means both. */
  round?: "narrow" | "not-narrow";
  require: { field: string } | { pattern: string };
  message?: string;
}

/** A rules file that is missing, unreadable, or malformed. */
export class BriefingRulesError extends Error {}

/** `\uXXXX` per UTF-16 code unit: a surrogate pair outside the BMP. */
function unicodeEscape(char: string): string {
  return Array.from(
    { length: char.length },
    (_unused, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`,
  ).join("");
}

/**
 * Makes text safe to print on one line: C0 and C1 controls, DEL, the line
 * and paragraph separators, and every format character (Unicode category
 * Cf: the soft hyphen, zero-width characters, the bidirectional marks,
 * embeddings, overrides and isolates, interlinear annotation marks, tag
 * characters) become visible escapes. A briefing key or a rule message can
 * then neither start a line of its own, nor send a terminal escape, nor
 * show a line in another order than it is stored.
 */
export function escapeControlChars(text: string): string {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u2065\p{Cf}]/gu,
    (char) => {
      if (char === "\n") return "\\n";
      if (char === "\r") return "\\r";
      if (char === "\t") return "\\t";
      return unicodeEscape(char);
    },
  );
}

/**
 * The same escape for serialised JSON: `JSON.stringify` already escapes the
 * C0 controls, and this turns the rest of the set into `\uXXXX`. Those
 * characters occur only inside JSON strings, so the result parses to the
 * same value.
 */
export function escapeJsonOutput(json: string): string {
  return json.replace(
    /[\u007f-\u009f\u2028\u2029\u2065\p{Cf}]/gu,
    unicodeEscape,
  );
}

function describeValue(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(length=${value.length})`;
  if (typeof value === "object") return "mapping";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBriefingRole(value: unknown): value is BriefingRole {
  return (
    typeof value === "string" &&
    (BRIEFING_ROLES as readonly string[]).includes(value)
  );
}

function checkNonBlankString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: Diagnostic[],
): void {
  const value = record[key];
  if (value === undefined) {
    diagnostics.push({ path, expected: "non-empty string", got: "missing" });
    return;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    diagnostics.push({
      path,
      expected: "non-empty string",
      got: describeValue(value),
    });
  }
}

/**
 * A list of non-blank strings. A blank string is the unfilled `- ""` of the
 * contract's template, so it is reported like any other wrong element.
 */
function checkStringList(
  record: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: Diagnostic[],
  options: { nonEmpty?: boolean; lineForms?: boolean } = {},
): void {
  const value = record[key];
  const expected = options.nonEmpty
    ? "array of non-empty strings (at least one)"
    : "array of non-empty strings (may be empty)";
  if (value === undefined) {
    diagnostics.push({ path, expected, got: "missing" });
    return;
  }
  if (!Array.isArray(value)) {
    diagnostics.push({ path, expected, got: describeValue(value) });
    return;
  }
  if (options.nonEmpty && value.length === 0) {
    diagnostics.push({ path, expected, got: "array(length=0)" });
  }
  value.forEach((element, index) => {
    if (typeof element !== "string" || element.trim().length === 0) {
      diagnostics.push({
        path: `${path}[${index}]`,
        expected: options.lineForms
          ? isLineFormMapping(element)
            ? 'non-empty string (quote the whole line: an unquoted `label: text` is read as a mapping, so write "label: text")'
            : "non-empty string"
          : "non-empty string",
        got: describeValue(element),
      });
    }
  });
}

/**
 * A one-key mapping whose key reads as the label of a narrow line form: what
 * an unquoted `label: text` list item parses to.
 */
function isLineFormMapping(element: unknown): boolean {
  if (!isPlainRecord(element)) return false;
  const keys = Object.keys(element);
  if (keys.length !== 1) return false;
  return classifyLine(`${keys[0]}:`, 0).kind !== "plain";
}

function checkMapping(
  doc: Record<string, unknown>,
  key: string,
  diagnostics: Diagnostic[],
): Record<string, unknown> | undefined {
  const value = doc[key];
  if (value === undefined) {
    diagnostics.push({ path: key, expected: "mapping", got: "missing" });
    return undefined;
  }
  if (!isPlainRecord(value)) {
    diagnostics.push({
      path: key,
      expected: "mapping",
      got: describeValue(value),
    });
    return undefined;
  }
  return value;
}

function checkContext(
  doc: Record<string, unknown>,
  diagnostics: Diagnostic[],
): void {
  const context = checkMapping(doc, "context", diagnostics);
  if (context === undefined) return;
  for (const field of CONTEXT_FIELDS) {
    checkStringList(context, field, `context.${field}`, diagnostics);
  }
}

function checkExpectedOutput(
  doc: Record<string, unknown>,
  diagnostics: Diagnostic[],
): void {
  const output = checkMapping(doc, "expected_output", diagnostics);
  if (output === undefined) return;
  const format = output.format;
  if (format !== EXPECTED_OUTPUT_FORMAT) {
    diagnostics.push({
      path: "expected_output.format",
      expected: EXPECTED_OUTPUT_FORMAT,
      got: describeValue(format),
    });
  }
}

/** True for no value, null or a blank string. */
function isBlankMember(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return typeof value === "string" && value.trim().length === 0;
}

/**
 * True for a `verification_set` value that carries nothing: no value, a blank
 * string, or a mapping whose every member, known or unknown, is absent, null
 * or a blank string. This is the shape of the empty skeleton earlier releases
 * wrote. Any other member, a blank `reference` beside a filled one included,
 * is content.
 */
function isEmptyRemovedField(value: unknown): boolean {
  if (isBlankMember(value)) return true;
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every(isBlankMember);
}

/**
 * `verification_set` was removed from the contract. An empty one is a
 * warning, so a briefing written for the last release still passes; any
 * other value is a finding.
 */
function checkRemovedField(
  doc: Record<string, unknown>,
  diagnostics: Diagnostic[],
  warnings: string[],
): void {
  if (!(REMOVED_FIELD in doc)) return;
  const value = doc[REMOVED_FIELD];
  if (isEmptyRemovedField(value)) {
    warnings.push(
      `${REMOVED_FIELD} was removed from the Subagent input contract; this empty one is ignored, delete it`,
    );
    return;
  }
  diagnostics.push({
    path: REMOVED_FIELD,
    expected:
      "absent: the field was removed from the Subagent input contract; name the checks in the briefing instead (acceptance_criteria for what must pass, constraints for the exact command)",
    got: describeValue(value),
  });
}

/**
 * Stands for one non-ASCII letter in folded text. Folding deletes every
 * control character first, so this one cannot come from the input.
 */
const WILDCARD = "\u0001";

/**
 * Letters of other scripts that read as an ASCII letter. A label written
 * with them is still recognised as a look-alike; any other non-ASCII letter
 * folds to {@link WILDCARD}.
 */
const HOMOGLYPHS: ReadonlyMap<string, string> = new Map([
  // Cyrillic
  ["\u0430", "a"],
  ["\u0432", "b"],
  ["\u0441", "c"],
  ["\u0501", "d"],
  ["\u0435", "e"],
  ["\u04bb", "h"],
  ["\u0456", "i"],
  ["\u0458", "j"],
  ["\u043a", "k"],
  ["\u04cf", "l"],
  ["\u043c", "m"],
  ["\u043f", "n"],
  ["\u043e", "o"],
  ["\u0440", "p"],
  ["\u051b", "q"],
  ["\u0433", "r"],
  ["\u0455", "s"],
  ["\u0442", "t"],
  ["\u0438", "u"],
  ["\u0475", "v"],
  ["\u051d", "w"],
  ["\u0445", "x"],
  ["\u0443", "y"],
  // Greek
  ["\u03b1", "a"],
  ["\u03b2", "b"],
  ["\u03b5", "e"],
  ["\u03b9", "i"],
  ["\u03ba", "k"],
  ["\u03b7", "n"],
  ["\u03bf", "o"],
  ["\u03c1", "p"],
  ["\u03c4", "t"],
  ["\u03c5", "u"],
  ["\u03bd", "v"],
  ["\u03c9", "w"],
  ["\u03c7", "x"],
  // Armenian
  ["\u0581", "g"],
  ["\u0570", "h"],
  ["\u0578", "n"],
  ["\u0585", "o"],
  ["\u0566", "q"],
  ["\u057d", "u"],
  // Latin letters that no decomposition maps to ASCII
  ["\u0251", "a"],
  ["\u0111", "d"],
  ["\u0261", "g"],
  ["\u0131", "i"],
  ["\u0142", "l"],
  ["\u00f8", "o"],
  // Colons that no decomposition maps to the ASCII colon
  ["\u02d0", ":"],
  ["\u0589", ":"],
  ["\u05c3", ":"],
  ["\u2236", ":"],
  ["\ua789", ":"],
]);

/**
 * What folding drops: accents, format characters (zero-width characters,
 * bidirectional controls, the soft hyphen, the byte order mark), control
 * characters other than whitespace, and the wrapper characters.
 */
const FOLD_DROPPED =
  /[\p{M}\p{Cf}\u0000-\u0008\u000e-\u001f\u007f-\u009f`"'*]/gu;

/** What folding turns into one space: whitespace, `_` and dashes. */
const FOLD_SEPARATORS = /[\s_\p{Pd}]+/gu;

/**
 * A line break or a tab written out as text (`\n`, `\r`, `\t`, `%0A`,
 * `%0D`), with the space around it.
 */
const WRITTEN_BREAKS = / ?(?:(?:\\[nrt]|%0[ad]) ?)+/g;

/**
 * A written-out escape in detection order: `\u{...}`, `\uNNNN`, `\xNN`, a
 * backslash and the letter it escapes, and a percent-encoded control.
 * {@link WRITTEN_BREAKS} names only the spellings whose documented fold is a
 * space; this is the wider set the label scans treat as a separator, so no
 * spelling of one of them (`\x0a`, `\f`, `%0B`, ...) glues a label onto what
 * goes before it. `\\` (a written-out backslash) is not one of them.
 */
const WRITTEN_ESCAPES =
  /(?:\\u\{[0-9a-f]{1,6}\}|\\u[0-9a-f]{1,4}|\\x[0-9a-f]{1,2}|\\[a-z]|%[01][0-9a-f])/gi;

/**
 * Folds text for detection, never for output: compatibility forms (fullwidth
 * and styled letters, the fullwidth colon) become their plain form, the text
 * is lower-cased, accents, invisible and control characters and the wrapper
 * characters are dropped, every run of whitespace, `_` and dashes becomes
 * one space, and a non-ASCII letter becomes the ASCII letter it reads as or
 * {@link WILDCARD}. A written-out line break or tab becomes one space as
 * well, so the word after it starts a word. The look-alike detection, the
 * `narrow` mention and the leave-out scan read folded text, so none of them
 * depends on how a line is decorated.
 */
export function foldText(text: string): string {
  return foldAsWritten(text).replace(WRITTEN_BREAKS, " ");
}

/** {@link foldText} that keeps a written-out line break as its characters. */
function foldAsWritten(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(FOLD_DROPPED, "")
    .replace(FOLD_SEPARATORS, " ")
    .replace(
      /[^\u0000-\u007f]/gu,
      (char) => HOMOGLYPHS.get(char) ?? (/\p{L}/u.test(char) ? WILDCARD : char),
    );
}

/**
 * {@link foldText} where every written-out escape of {@link WRITTEN_ESCAPES}
 * is one space as well, so a label behind one starts a word.
 */
function foldEscapes(text: string): string {
  return foldAsWritten(text.replace(WRITTEN_ESCAPES, " "));
}

/**
 * The readings one line is scanned with: the documented fold, the characters
 * as written (so a written-out escape cannot eat the first letter of the
 * label that follows it), and every written-out escape as a space (so no
 * spelling of one glues a label onto what goes before it).
 */
function labelReadings(text: string): readonly string[] {
  return [foldText(text), foldAsWritten(text), foldEscapes(text)];
}

/** A word that also matches with {@link WILDCARD} in place of a letter. */
function lenientWord(word: string): string {
  return [...word].map((letter) => `[${letter}${WILDCARD}]`).join("");
}

/**
 * A lenient match stands only when at most half of it is wildcards: a word
 * written wholly in another script is that script's word, not a look-alike
 * of a label.
 */
function withinWildcardBudget(matched: string): boolean {
  const wildcards = matched.split(WILDCARD).length - 1;
  return wildcards * 2 <= matched.length;
}

/**
 * Where a word starts and ends in folded text: no ASCII letter goes before
 * or after it. A digit or a letter of another script glued to a label does
 * not make it another word, so such a label still reads as a look-alike.
 */
const WORD_START = "(?<![a-z])";
const WORD_END = "(?![a-z])";

const NARROW_MENTION = new RegExp(
  `${WORD_START}${lenientWord("narrow")}${WORD_END}`,
  "g",
);

/** True when folded text carries the word `narrow` or a look-alike of it. */
function mentionsNarrow(folded: string): boolean {
  for (const match of folded.matchAll(NARROW_MENTION)) {
    if (withinWildcardBudget(match[0])) return true;
  }
  return false;
}

/** What may wrap or emphasise a label, a colon or a value: `` ` " ' * _ ``. */
const WRAPPERS = "[\\s`\"'*_]*";

/**
 * The exact start of a line form, read on the normalised line: the label
 * (any case, its words joined by whitespace, `_` or `-`), optional wrapper
 * characters, an ASCII colon. The round label may carry `kind`, joined or
 * not. No `u` flag: with it, `/i` would let non-ASCII letters match.
 */
function strictLabel(form: NarrowLineForm): RegExp {
  const words = form.label.split(" ");
  const label =
    form.id === "round"
      ? `${words[0]}(?:[\\s_-]*kind)?`
      : words.join("[\\s_-]+");
  return new RegExp(`^${label}${WRAPPERS}:`, "i");
}

const STRICT_LABELS: readonly { form: NarrowLineForm; pattern: RegExp }[] =
  NARROW_LINE_FORMS.map((form) => ({ form, pattern: strictLabel(form) }));

/** The round line's value: the word `narrow`, wrapped or not. */
const ROUND_VALUE = new RegExp(`^${WRAPPERS}narrow(?![a-z0-9])`, "i");

/**
 * How a label looks in folded text when a line form was meant: the label's
 * words with or without a space between them, each letter also as a
 * wildcard, singular or plural. `start` finds it at the start of a line,
 * `later` anywhere in a line when a colon or an equals sign follows it.
 * `may skip` is a look-alike of the leave-out label.
 */
interface LabelShape {
  form: NarrowLineForm;
  start: RegExp;
  later: RegExp;
}

/**
 * One word between a label's first word and the rest: `may also skip`. A
 * negation is no such word: `may not skip` says the opposite of the label.
 */
const NEGATION = `(?:not|never|no)(?![a-z${WILDCARD}])`;
const INSERTED_WORD = `(?: (?!${NEGATION})[a-z${WILDCARD}]{1,40})?`;

function labelShape(
  id: NarrowLineForm["id"],
  words: readonly string[],
  { tail = "", insertedWord = false, needsSeparator = false } = {},
): LabelShape {
  const [first, ...others] = words.map(lenientWord);
  const head = `${first}${insertedWord ? INSERTED_WORD : ""}`;
  const label = `${[head, ...others].join(" ?")}s?${tail}`;
  return {
    form: formById(id),
    // A label that is also a plain phrase ("Still run the linter") reads as
    // a look-alike only with a colon or an equals sign after it.
    start: needsSeparator
      ? new RegExp(`^${label}(?= ?[:=])`)
      : new RegExp(`^${label}${WORD_END}`),
    later: new RegExp(`${WORD_START}(${label}) ?[:=]`, "g"),
  };
}

/**
 * What may precede a label at the start of a folded line: anything that is
 * not a letter (digits, punctuation, markers) and a short enumerator such
 * as `a)` or `ii.`.
 */
const LEADING_NOISE = /^(?:[^a-z\u0001]+|[a-z]{1,3}[.)])+/;

const LABEL_SHAPES: readonly LabelShape[] = [
  labelShape("round", ["round"], { tail: `(?: ?${lenientWord("kind")})?` }),
  labelShape("time-budget", ["time", "budget"]),
  labelShape("mandatory-probes", ["mandatory", "probe"]),
  labelShape("replay-scope", ["replay", "scope"]),
  labelShape("leave-out", ["may", "leave", "out"], { insertedWord: true }),
  labelShape("leave-out", ["may", "skip"], { insertedWord: true }),
  labelShape("leave-out", ["may", "omit"], { insertedWord: true }),
  labelShape("leave-out", ["may", "drop"], { insertedWord: true }),
  labelShape("leave-out", ["may", "be", "left", "out"], { insertedWord: true }),
  labelShape("leave-out", ["can", "leave", "out"], { insertedWord: true }),
  labelShape("shape-change", ["shape", "change"], { needsSeparator: true }),
  labelShape("still-run", ["still", "run"], { needsSeparator: true }),
];

/**
 * True when folded text carries the shape's label with a colon or an equals
 * sign after it. `round` is also an ordinary word: it reads as a label here
 * only when the line says narrow somewhere.
 */
function carriesLabel(
  shape: LabelShape,
  folded: string,
  narrowMention: boolean,
): boolean {
  if (shape.form.id === "round" && !narrowMention) return false;
  for (const later of folded.matchAll(shape.later)) {
    if (withinWildcardBudget(later[1])) return true;
  }
  return false;
}

/**
 * One line of a `constraints` entry after normalisation. Every check on
 * constraint lines reads these and nothing else.
 */
export interface ConstraintLine {
  /** Index of the `constraints` entry the line comes from. */
  index: number;
  /** The line without list markers and without wrappers at either end. */
  text: string;
  /**
   * `form`: the line is in a line form. `lookalike`: it starts like a line
   * form but is not in it, which is a finding. `other-round`: it carries the
   * round label with a kind other than `narrow`. `plain`: anything else.
   */
  kind: "form" | "lookalike" | "other-round" | "plain";
  /** The line form the line is in, or reads like. */
  form?: NarrowLineForm;
  /**
   * Set on a look-alike that starts in a line form and carries the label of
   * `form` later on: the form the line starts in. One line holds one form.
   */
  first?: NarrowLineForm;
  /**
   * The text after the form's prefix (empty unless the line is in a form),
   * followed by the plain lines of the same entry that continue the line.
   * Only a `form` line's content is read.
   */
  content: string;
  /** Whether the line carries the word `narrow` or a look-alike of it. */
  mentionsNarrow: boolean;
}

const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;

/**
 * What precedes a line without belonging to it: whitespace, wrapper
 * characters, and list markers (`-`, `+`, `1.`, `1)` followed by whitespace;
 * `*` is a wrapper character already).
 */
const LEADING_DECORATION = /^(?:[\s`"'*_]|[-+]\s|\d{1,9}[.)]\s)+/;

const TRAILING_DECORATION = /[\s`"'*_]/;

/**
 * Normalises one physical line: drops list markers and wrapper characters
 * at the start and wrapper characters at the end, so a wrapper pair around
 * the whole line and an unmatched wrapper are read the same way.
 */
export function normaliseLine(line: string): string {
  const text = line.replace(LEADING_DECORATION, "");
  let end = text.length;
  while (end > 0 && TRAILING_DECORATION.test(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

function classifyLine(text: string, index: number): ConstraintLine {
  const readings = labelReadings(text);
  const folded = readings[0];
  const narrowMention = mentionsNarrow(folded);
  const base = { index, text, content: "", mentionsNarrow: narrowMention };
  for (const { form, pattern } of STRICT_LABELS) {
    const label = pattern.exec(text);
    if (label === null) continue;
    const after = text.slice(label[0].length);
    // A round line may name a round again ("of review round: 3"): only
    // another label makes it a second form.
    const rest = labelReadings(after);
    const second = LABEL_SHAPES.find(
      (shape) =>
        !(form.id === "round" && shape.form.id === "round") &&
        rest.some((reading) => carriesLabel(shape, reading, narrowMention)),
    );
    if (second !== undefined) {
      return { ...base, kind: "lookalike", form: second.form, first: form };
    }
    if (form.value === undefined) {
      return { ...base, kind: "form", form, content: after };
    }
    const value = ROUND_VALUE.exec(after);
    if (value !== null) {
      const content = after.slice(value[0].length);
      return { ...base, kind: "form", form, content };
    }
    // The round label with another value: a look-alike when the line still
    // says narrow somewhere, else a round kind this check does not know.
    return { ...base, kind: narrowMention ? "lookalike" : "other-round", form };
  }
  const heads = readings.map((reading) => reading.replace(LEADING_NOISE, ""));
  for (const shape of LABEL_SHAPES) {
    const lookalike = { ...base, kind: "lookalike" as const, form: shape.form };
    // `round` is also an ordinary word: without the word narrow in the
    // line, it reads as the label only at the start and only when no word
    // or number goes on after it ("round trips stay green" is prose).
    const isRound = shape.form.id === "round";
    for (const head of heads) {
      const start = shape.start.exec(head);
      if (start !== null && withinWildcardBudget(start[0])) {
        const prose = /^ ?[a-z0-9\u0001]/.test(head.slice(start[0].length));
        if (!isRound || narrowMention || !prose) return lookalike;
      }
    }
    if (
      readings.some((reading) => carriesLabel(shape, reading, narrowMention))
    ) {
      return lookalike;
    }
  }
  return { ...base, kind: "plain" };
}

/**
 * The one normaliser for `constraints`: every string entry is split into
 * its physical lines, each line is normalised ({@link normaliseLine}) and
 * classified once, and a plain line that follows a line form in the same
 * entry continues that form's content. Entries that are not strings are
 * skipped (they are reported as wrong elements); `index` is the entry's
 * position in the list as written.
 */
export function normaliseConstraints(
  constraints: readonly unknown[],
): ConstraintLine[] {
  const lines: ConstraintLine[] = [];
  constraints.forEach((entry, index) => {
    if (typeof entry !== "string") return;
    let open: ConstraintLine | undefined;
    for (const raw of entry.split(LINE_BREAK)) {
      const text = normaliseLine(raw);
      if (text.length === 0) continue;
      const line = classifyLine(text, index);
      if (line.kind !== "plain") {
        open = line;
      } else if (open !== undefined) {
        open.content += `\n${line.text}`;
      }
      lines.push(line);
    }
  });
  return lines;
}

function formById(id: NarrowLineForm["id"]): NarrowLineForm {
  const form = NARROW_LINE_FORMS.find((entry) => entry.id === id);
  if (form === undefined) throw new Error(`unknown narrow line form: ${id}`);
  return form;
}

function constraintList(doc: Record<string, unknown>): unknown[] {
  return Array.isArray(doc.constraints) ? doc.constraints : [];
}

function constraintStrings(doc: Record<string, unknown>): string[] {
  return constraintList(doc).filter(
    (entry): entry is string => typeof entry === "string",
  );
}

function linesInForm(
  lines: readonly ConstraintLine[],
  id: NarrowLineForm["id"],
): ConstraintLine[] {
  return lines.filter((line) => line.kind === "form" && line.form?.id === id);
}

/** Letters that show nothing: the Hangul fillers and the tatweel. */
const INVISIBLE_LETTERS = /[\u0640\u115f\u1160\u3164\uffa0]/g;

/**
 * A line states content when what follows its prefix has a letter or a
 * digit: wrapper characters, punctuation, whitespace and letters that show
 * nothing are not content.
 */
function statesContent(line: ConstraintLine): boolean {
  return /[\p{L}\p{N}]/u.test(line.content.replace(INVISIBLE_LETTERS, ""));
}

/**
 * The line that counts for a form: the first with content, else the first.
 * A second line of the same form therefore never hides a filled-in one.
 */
function statedLine(
  lines: readonly ConstraintLine[],
  id: NarrowLineForm["id"],
): ConstraintLine | undefined {
  const found = linesInForm(lines, id);
  return found.find(statesContent) ?? found[0];
}

/** True when a constraint line declares the round kind `narrow`. */
export function declaresNarrowRound(constraints: readonly unknown[]): boolean {
  return linesInForm(normaliseConstraints(constraints), "round").length > 0;
}

/** The start of a line, quoted for a finding. */
function excerpt(text: string): string {
  const shown = text.slice(0, 60);
  return JSON.stringify(shown.length < text.length ? `${shown}...` : shown);
}

/**
 * A line that starts like a line form but is not in it (a fullwidth colon,
 * `=` for the colon, a word between label and colon, a letter of another
 * script or an invisible character in the label, `may skip`). It is a
 * finding in every briefing: the author meant the line form, and read as a
 * plain constraint the line would switch a check off without a trace.
 */
function checkLookalikeLines(
  lines: readonly ConstraintLine[],
  diagnostics: Diagnostic[],
): void {
  for (const line of lines) {
    if (line.kind !== "lookalike" || line.form === undefined) continue;
    const form = line.form;
    if (line.first !== undefined) {
      diagnostics.push({
        path: `constraints[${line.index}]`,
        expected: `one line form per line: the "${form.label}" label starts a line of its own`,
        got: `${excerpt(line.text)} starts with the "${line.first.label}" label and carries the "${form.label}" label later on`,
      });
      continue;
    }
    const shape =
      form.value === undefined
        ? "the label, then an ASCII colon"
        : `the label, an ASCII colon, then the word ${form.value}`;
    diagnostics.push({
      path: `constraints[${line.index}]`,
      expected: `a line starting with "${form.prefix}" (${shape}), or wording that does not start like that label`,
      got: `${excerpt(line.text)} reads like a "${form.prefix}" line but is not in that form`,
    });
  }
}

function checkLeaveOutLines(
  lines: readonly ConstraintLine[],
  narrow: boolean,
  diagnostics: Diagnostic[],
): void {
  const form = formById("leave-out");
  for (const line of linesInForm(lines, "leave-out")) {
    const path = `constraints[${line.index}]`;
    if (!narrow && statesContent(line)) {
      diagnostics.push({
        path,
        expected: `no "${form.prefix}" line unless a "${formById("round").prefix}" line is present`,
        got: "present on a briefing that is not a narrow round",
      });
    }
    // Two readings: a written-out line break as a space, and the characters
    // as written, so neither `class\nclosure` nor `\touched tests` hides a duty.
    const readings = [foldText(line.content), foldAsWritten(line.content)];
    for (const entry of NEVER_DROPPABLE_DUTIES) {
      if (readings.some((content) => entry.pattern.test(content))) {
        diagnostics.push({
          path,
          expected: `a leave-out list that does not name ${entry.duty}, which is never droppable`,
          got: "names it",
        });
      }
    }
    if (readings.some((content) => BLANKET_LEAVE_OUT.test(content))) {
      diagnostics.push({
        path,
        expected:
          "a leave-out list that names each check it leaves out, not a blanket",
        got: "blanket wording",
      });
    }
  }
}

/**
 * The shape-change rule: a narrow briefing that announces a shape change and
 * leaves the full suite out must name the callers' tests in `still run:`.
 * Returns the finding, or undefined when the rule does not apply or holds.
 */
function shapeChangeFinding(
  lines: readonly ConstraintLine[],
): Diagnostic | undefined {
  const shape = statedLine(lines, "shape-change");
  if (shape === undefined || !statesContent(shape)) return undefined;
  const leavesSuiteOut = linesInForm(lines, "leave-out").some((line) =>
    [foldText, foldAsWritten].some((fold) =>
      FULL_SUITE_LEAVE_OUT.test(fold(maskScriptNames(line.content))),
    ),
  );
  if (!leavesSuiteOut) return undefined;
  const still = statedLine(lines, "still-run");
  if (still !== undefined && statesContent(still)) return undefined;
  const prefix = formById("still-run").prefix;
  return {
    path: still === undefined ? "constraints" : `constraints[${still.index}]`,
    expected: `a line starting with "${prefix}" that names the test files of every caller of the changed shape, or the full suite, because "${formById("shape-change").prefix}" is present and "${formById("leave-out").prefix}" names the full suite`,
    got: still === undefined ? "missing" : "empty",
  };
}

function checkNarrowLines(
  lines: readonly ConstraintLine[],
  diagnostics: Diagnostic[],
  warnings: string[],
): void {
  const round = statedLine(lines, "round");
  if (round !== undefined && !statesContent(round)) {
    diagnostics.push({
      path: `constraints[${round.index}]`,
      expected: `a line starting with "${formById("round").prefix}" that names the findings the round is limited to`,
      got: "no findings named",
    });
  }
  const shapeFinding = shapeChangeFinding(lines);
  if (shapeFinding !== undefined) diagnostics.push(shapeFinding);
  for (const form of NARROW_LINE_FORMS) {
    if (form.id === "round") continue;
    const line = statedLine(lines, form.id);
    if (line !== undefined && statesContent(line)) continue;
    if (form.optional && line === undefined) continue;
    // An empty `still run:` is already the shape-change finding.
    if (form.id === "still-run" && shapeFinding !== undefined) continue;
    if (form.id === "replay-scope" && line === undefined) {
      warnings.push(
        `narrow briefing has no "${form.prefix}" line: the implementer replays every earlier probe`,
      );
      continue;
    }
    diagnostics.push({
      path: line === undefined ? "constraints" : `constraints[${line.index}]`,
      expected: `a line starting with "${form.prefix}" that states its content`,
      got: line === undefined ? "missing" : "empty",
    });
  }
}

/**
 * A briefing that is not a narrow round says so when a line suggests one was
 * meant, so the skipped line checks are never silent.
 */
function warnUncheckedNarrow(
  lines: readonly ConstraintLine[],
  warnings: string[],
): void {
  const prefix = formById("round").prefix;
  for (const line of lines) {
    if (line.kind !== "other-round") continue;
    warnings.push(
      `constraints[${line.index}] carries the round label with a kind other than "narrow": the narrow-round lines were not checked`,
    );
  }
  if (lines.some((line) => line.kind !== "lookalike" && line.mentionsNarrow)) {
    warnings.push(
      `a constraint mentions "narrow" but none starts with "${prefix}": the narrow-round lines were not checked`,
    );
  }
}

function resolveField(
  doc: Record<string, unknown>,
  path: string,
): { found: boolean; value: unknown } {
  let current: unknown = doc;
  for (const segment of path.split(".")) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function isNonEmptyValue(value: unknown): boolean {
  if (value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function applyRules(
  doc: Record<string, unknown>,
  role: BriefingRole,
  narrow: boolean,
  rules: readonly BriefingRule[],
  diagnostics: Diagnostic[],
): void {
  const constraints = constraintStrings(doc);
  rules.forEach((rule, index) => {
    if (!rule.roles.includes(role)) return;
    if (rule.round === "narrow" && !narrow) return;
    if (rule.round === "not-narrow" && narrow) return;
    const suffix = rule.message === undefined ? "" : `: ${rule.message}`;
    if ("field" in rule.require) {
      const resolved = resolveField(doc, rule.require.field);
      if (resolved.found && isNonEmptyValue(resolved.value)) return;
      diagnostics.push({
        path: rule.require.field,
        expected: `present and non-empty (rule ${index + 1}${suffix})`,
        got: resolved.found ? describeValue(resolved.value) : "missing",
      });
      return;
    }
    const pattern = new RegExp(rule.require.pattern);
    if (constraints.some((entry) => pattern.test(entry))) return;
    diagnostics.push({
      path: "constraints",
      expected: `an entry matching /${rule.require.pattern}/ (rule ${index + 1}${suffix})`,
      got: "no match",
    });
  });
}

/** Shipped references the kit appends after a briefing's YAML block. */
const TRAILING_REFERENCES = [
  "skill/references/test-rules.md",
  "skill/references/github-actions-replay.md",
] as const;

/** First non-empty line of each shipped reference, read at runtime. */
function trailingReferenceHeadings(): string[] {
  return TRAILING_REFERENCES.map(
    (path) =>
      readAsset(path)
        .split(/\r?\n/)
        .find((line) => line.trim().length > 0)
        ?.trimEnd() ?? "",
  ).filter((heading) => heading.length > 0);
}

/**
 * Validates a briefing against the Subagent input contract's structure, the
 * narrow-round line forms when `constraints` declare a narrow round, and the
 * org-local `rules`. Structural only: see {@link STRUCTURAL_ONLY_NOTE}.
 */
export function validateBriefing(
  raw: string,
  rules: readonly BriefingRule[] = [],
): BriefingResult {
  const diagnostics: Diagnostic[] = [];
  const { yamlText, warnings } = extractYamlSource(
    raw,
    trailingReferenceHeadings(),
  );
  const unreadable = (diagnostic: Diagnostic): BriefingResult => ({
    valid: false,
    diagnostics: [diagnostic],
    warnings,
    role: undefined,
    narrow: false,
    unreadable: true,
  });

  let parsed: unknown;
  try {
    // The library must not print: its warnings quote the source line, and
    // briefing text reaches the terminal through the renderers only.
    const doc = parseDocument(yamlText, { logLevel: "error" });
    for (const warning of doc.warnings) {
      warnings.push(`YAML: ${warning.message}`);
    }
    if (doc.errors.length > 0) throw doc.errors[0];
    parsed = doc.toJS();
  } catch (error) {
    return unreadable({
      path: "<root>",
      expected: "valid YAML",
      got: error instanceof Error ? error.message : String(error),
    });
  }
  if (!isPlainRecord(parsed)) {
    return unreadable({
      path: "<root>",
      expected: "a YAML mapping (object)",
      got: describeValue(parsed),
    });
  }

  const roleValue = parsed.role;
  const role = isBriefingRole(roleValue) ? roleValue : undefined;
  if (role === undefined) {
    diagnostics.push({
      path: "role",
      expected: BRIEFING_ROLES.join(" | "),
      got: describeValue(roleValue),
    });
  }
  checkNonBlankString(parsed, "task_id", "task_id", diagnostics);
  checkNonBlankString(parsed, "goal", "goal", diagnostics);
  checkStringList(
    parsed,
    "acceptance_criteria",
    "acceptance_criteria",
    diagnostics,
    {
      nonEmpty:
        role !== undefined && ROLES_NEEDING_ACCEPTANCE_CRITERIA.includes(role),
    },
  );
  checkContext(parsed, diagnostics);
  checkStringList(parsed, "constraints", "constraints", diagnostics, {
    lineForms: true,
  });
  checkStringList(parsed, "allowed_changes", "allowed_changes", diagnostics);
  checkStringList(
    parsed,
    "forbidden_changes",
    "forbidden_changes",
    diagnostics,
  );
  checkExpectedOutput(parsed, diagnostics);
  checkRemovedField(parsed, diagnostics, warnings);

  const knownFields: readonly string[] = INPUT_CONTRACT_FIELDS;
  for (const key of Object.keys(parsed)) {
    if (key !== REMOVED_FIELD && !knownFields.includes(key)) {
      diagnostics.push({
        path: key,
        expected: "a field of the Subagent input contract",
        got: "unknown top-level field",
      });
    }
  }

  if (role !== undefined && ROLES_WITH_RESTRICTED_FIELDS.includes(role)) {
    checkStringList(parsed, "runbooks", "runbooks", diagnostics);
  } else if (role !== undefined) {
    for (const field of ROLE_RESTRICTED_FIELDS) {
      if (parsed[field] !== undefined) {
        diagnostics.push({
          path: field,
          expected: `absent on a ${role} briefing (only implementer and reviewer briefings carry it)`,
          got: describeValue(parsed[field]),
        });
      }
    }
  }

  // Normalised once; every check on constraint lines reads `lines` only.
  const lines = normaliseConstraints(constraintList(parsed));
  const narrow = linesInForm(lines, "round").length > 0;
  checkLookalikeLines(lines, diagnostics);
  if (narrow) {
    checkNarrowLines(lines, diagnostics, warnings);
  } else {
    warnUncheckedNarrow(lines, warnings);
  }
  checkLeaveOutLines(lines, narrow, diagnostics);

  if (role !== undefined) {
    applyRules(parsed, role, narrow, rules, diagnostics);
  }

  return {
    valid: diagnostics.length === 0,
    diagnostics,
    warnings,
    role,
    narrow,
    unreadable: false,
  };
}

const RULE_KEYS = ["roles", "round", "require", "message"];

function parseRule(
  entry: unknown,
  index: number,
  source: string,
): BriefingRule {
  const where = `${source}: rules[${index}]`;
  if (!isPlainRecord(entry)) {
    throw new BriefingRulesError(`${where} must be a mapping`);
  }
  for (const key of Object.keys(entry)) {
    if (!RULE_KEYS.includes(key)) {
      throw new BriefingRulesError(
        `${where} has unknown key "${key}" (allowed: ${RULE_KEYS.join(", ")})`,
      );
    }
  }
  const roles = entry.roles;
  if (
    !Array.isArray(roles) ||
    roles.length === 0 ||
    !roles.every(isBriefingRole)
  ) {
    throw new BriefingRulesError(
      `${where}.roles must be a non-empty array of ${BRIEFING_ROLES.join(" | ")}`,
    );
  }
  const round = entry.round;
  if (round !== undefined && round !== "narrow" && round !== "not-narrow") {
    throw new BriefingRulesError(
      `${where}.round must be "narrow" or "not-narrow" when present`,
    );
  }
  const message = entry.message;
  if (message !== undefined && typeof message !== "string") {
    throw new BriefingRulesError(
      `${where}.message must be a string when present`,
    );
  }
  const require = entry.require;
  if (!isPlainRecord(require)) {
    throw new BriefingRulesError(`${where}.require must be a mapping`);
  }
  const requireKeys = Object.keys(require);
  const field = require.field;
  const pattern = require.pattern;
  if (
    requireKeys.length !== 1 ||
    (requireKeys[0] !== "field" && requireKeys[0] !== "pattern")
  ) {
    throw new BriefingRulesError(
      `${where}.require must have exactly one key, "field" or "pattern"`,
    );
  }
  let required: BriefingRule["require"];
  if (requireKeys[0] === "field") {
    if (typeof field !== "string" || field.trim().length === 0) {
      throw new BriefingRulesError(
        `${where}.require.field must be a non-empty string`,
      );
    }
    required = { field };
  } else {
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new BriefingRulesError(
        `${where}.require.pattern must be a non-empty string`,
      );
    }
    try {
      new RegExp(pattern);
    } catch (error) {
      throw new BriefingRulesError(
        `${where}.require.pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    required = { pattern };
  }
  return {
    roles: roles as BriefingRole[],
    ...(round === undefined ? {} : { round }),
    require: required,
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * Parses the text of a rules file: a JSON object `{ "rules": [ ... ] }`
 * whose entries are `{ roles, round?, require: { field | pattern },
 * message? }`. Throws {@link BriefingRulesError} on invalid JSON or an
 * entry outside that shape; a typo in a key is an error, not a silent no-op.
 */
export function parseBriefingRules(
  text: string,
  source: string,
): BriefingRule[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BriefingRulesError(
      `${source}: not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.rules)) {
    throw new BriefingRulesError(
      `${source}: must be a JSON object with a "rules" array`,
    );
  }
  const extra = Object.keys(parsed).filter((key) => key !== "rules");
  if (extra.length > 0) {
    throw new BriefingRulesError(
      `${source}: unknown top-level key "${extra[0]}" (allowed: rules)`,
    );
  }
  return parsed.rules.map((entry, index) => parseRule(entry, index, source));
}

/**
 * Loads the rules for one run. With `explicitPath` the file must exist and
 * parse; without it, {@link DEFAULT_RULES_PATH} under `cwd` is read when it
 * exists and no rules apply when it does not. A default file that exists
 * but is unreadable or malformed is an error: a rules file that is there
 * is never silently skipped.
 */
export function loadBriefingRules(
  explicitPath: string | undefined,
  cwd: string,
): BriefingRule[] {
  const path = resolvePath(cwd, explicitPath ?? DEFAULT_RULES_PATH);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (explicitPath === undefined && code === "ENOENT") return [];
    const message = error instanceof Error ? error.message : String(error);
    throw new BriefingRulesError(
      `could not read rules file ${path}: ${message}`,
    );
  }
  return parseBriefingRules(text, path);
}

/** The lines a caller prints for one run, per stream. */
export interface BriefingOutput {
  stdout: string[];
  stderr: string[];
}

export type BriefingOutputFormat = "text" | "json";

function jsonLine(value: unknown): string {
  return escapeJsonOutput(JSON.stringify(value));
}

/**
 * Renders a verdict. Text output escapes every string that comes from the
 * briefing or the rules file (`path`, `expected`, `got`, warnings) with
 * {@link escapeControlChars}; JSON output is one line that passes through
 * {@link escapeJsonOutput}.
 */
export function renderBriefingResult(
  result: BriefingResult,
  format: BriefingOutputFormat,
): BriefingOutput {
  if (format === "json") {
    return {
      stdout: [
        jsonLine({
          valid: result.valid,
          // JSON.stringify leaves the key out when the role is unknown.
          role: result.role,
          narrow: result.narrow,
          diagnostics: result.diagnostics,
          warnings: result.warnings,
          note: STRUCTURAL_ONLY_NOTE,
        }),
      ],
      stderr: [],
    };
  }
  const stderr = result.warnings.map(
    (warning) => `warning: ${escapeControlChars(warning)}`,
  );
  const stdout: string[] = [];
  if (result.valid) {
    stdout.push("Structurally valid briefing.");
  } else {
    const count = result.diagnostics.length;
    stdout.push(
      `Structurally invalid briefing (${count} issue${count === 1 ? "" : "s"}):`,
    );
    for (const diagnostic of result.diagnostics) {
      const path = escapeControlChars(diagnostic.path);
      const expected = escapeControlChars(diagnostic.expected);
      const got = escapeControlChars(diagnostic.got);
      stdout.push(`  ${path}: expected ${expected}, got ${got}`);
    }
  }
  stdout.push(STRUCTURAL_ONLY_NOTE);
  return { stdout, stderr };
}

/**
 * Renders an input problem (an unreadable briefing or rules file): the JSON
 * envelope on stdout under `json`, else the plain message on stderr, both
 * escaped like a verdict.
 */
export function renderInputProblem(
  problem: { path: string; expected: string; got: string; plain: string },
  format: BriefingOutputFormat,
): BriefingOutput {
  if (format === "json") {
    const { path, expected, got } = problem;
    return {
      stdout: [
        jsonLine({
          valid: false,
          diagnostics: [{ path, expected, got }],
          warnings: [],
          note: STRUCTURAL_ONLY_NOTE,
        }),
      ],
      stderr: [],
    };
  }
  return {
    stdout: [],
    stderr: [escapeControlChars(problem.plain), STRUCTURAL_ONLY_NOTE],
  };
}
