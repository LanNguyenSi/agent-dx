import { resolve as resolvePath } from "node:path";

import { parseDocument } from "yaml";

import { readAsset } from "./assets.js";
import { extractYamlSource } from "./review-report.js";
import type { Diagnostic } from "./review-report.js";
import { readTextBounded } from "./read-bounded.js";
import { TargetFs } from "./target-fs.js";

/**
 * Structural check for a subagent briefing: the YAML of the Subagent input
 * contract in `assets/skill/references/contracts.md`, including its optional
 * `narrow_round` field (what its keys mean is in the Narrow rounds section of
 * `assets/skill/references/review-and-recovery.md`), and the org-local rules
 * of an optional rules file. This module is the single hand-maintained copy
 * of those shapes in code; `test/docs-consistency.test.ts` parses the
 * contract blocks and the Narrow rounds section and asserts they match the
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

/**
 * The optional top-level field that declares a narrow round. A briefing
 * without it is not a narrow round.
 */
export const NARROW_ROUND_FIELD = "narrow_round";

/** Keys of the `narrow_round` mapping, in the contract's own order. */
export const NARROW_ROUND_KEYS = [
  "findings",
  "time_budget",
  "mandatory_probes",
  "replay_scope",
  "skip",
  "shape_change",
  "still_run",
] as const;

/**
 * The optional top-level field of an advisor briefing that asks for a
 * diagnosis. Absent and `false` mean the same.
 */
export const DIAGNOSIS_REQUEST_FIELD = "diagnosis_request";

/** The roles whose briefing may carry `diagnosis_request`. */
export const DIAGNOSIS_REQUEST_ROLES: readonly BriefingRole[] = ["advisor"];

/** The optional top-level field of an implementer briefing that lists assumptions. */
export const FALSIFIABLE_ASSUMPTIONS_FIELD = "falsifiable_assumptions";

/** Keys of one `falsifiable_assumptions` entry, in the contract's own order. */
export const FALSIFIABLE_ASSUMPTION_KEYS = [
  "id",
  "assumption",
  "cheap_probe",
] as const;

/** The roles whose briefing may carry `falsifiable_assumptions`. */
export const FALSIFIABLE_ASSUMPTIONS_ROLES: readonly BriefingRole[] = [
  "implementer",
];

/** Keys of one `skip` entry. */
export const SKIP_KEYS = ["check", "run_by"] as const;

/** The only checks a narrow round may leave out besides replays. */
export const SKIP_CHECKS: readonly string[] = [
  "full-suite",
  "real-environment",
];

/**
 * A text form an earlier release read from `constraints`. A line that starts
 * with `prefix` is now a finding that names the `narrow_round` key to use.
 * `withFieldOnly` marks the form that stays valid text in a briefing without
 * `narrow_round`: a round that is not narrow states its time budget there.
 */
interface OldLineForm {
  prefix: string;
  key: (typeof NARROW_ROUND_KEYS)[number];
  withFieldOnly?: true;
}

const OLD_LINE_FORMS: readonly OldLineForm[] = [
  { prefix: "round: narrow", key: "findings" },
  { prefix: "time budget:", key: "time_budget", withFieldOnly: true },
  { prefix: "mandatory probes:", key: "mandatory_probes" },
  { prefix: "replay scope:", key: "replay_scope" },
  { prefix: "may leave out:", key: "skip" },
  { prefix: "shape change:", key: "shape_change" },
  { prefix: "still run:", key: "still_run" },
];

/** A list marker at the start of a line: `-`, `*`, `+`, `1.`, `1)`. */
const LIST_MARKER = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;

/**
 * Fields only an implementer or reviewer briefing carries. `narrow_round` is
 * optional there; `runbooks` is required.
 */
export const ROLE_RESTRICTED_FIELDS = ["runbooks", NARROW_ROUND_FIELD] as const;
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
  /** Whether the briefing carries a `narrow_round` field. */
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

/** What a finding about one list element says; the caller adds the path. */
type ElementFinding = Pick<Diagnostic, "expected" | "got">;

/**
 * The finding for a list element that is not a non-blank string. A blank
 * string is the unfilled `- ""` of the contract's template, so it is reported
 * like any other wrong element.
 */
function wrongElement(element: unknown): ElementFinding | undefined {
  if (typeof element === "string" && element.trim().length > 0) {
    return undefined;
  }
  return { expected: "non-empty string", got: describeValue(element) };
}

/**
 * A list of non-blank strings. `checkElement` replaces the check of one
 * element, which yields at most one finding.
 */
function checkStringList(
  record: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: Diagnostic[],
  options: {
    nonEmpty?: boolean;
    checkElement?: (element: unknown) => ElementFinding | undefined;
  } = {},
): void {
  const value = record[key];
  const checkElement = options.checkElement ?? wrongElement;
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
    const finding = checkElement(element);
    if (finding !== undefined) {
      diagnostics.push({ path: `${path}[${index}]`, ...finding });
    }
  });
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

/** The start of a line, quoted for a finding. */
function excerpt(text: string): string {
  const shown = text.slice(0, 60);
  return JSON.stringify(shown.length < text.length ? `${shown}...` : shown);
}

/**
 * The form an old `constraints` line is written in, found by the line's
 * start. A line is read the way the old forms were written: after trimming
 * and an optional list marker, case-insensitively. Only the start of a line
 * is read: a label later in a line, a wrapped label (`` `time budget:` ``),
 * another spelling of it and a line in prose pass as ordinary constraints.
 * The briefing is written by the orchestrator itself; this check catches the
 * old habit, not a determined evasion.
 */
function oldLineForm(line: string): OldLineForm | undefined {
  const text = line.replace(LIST_MARKER, "").trim().toLowerCase();
  return OLD_LINE_FORMS.find(({ prefix }) => text.startsWith(prefix));
}

/**
 * The old lines a `constraints` element states, in their order: the lines of
 * a string, or the `label: text` line that YAML makes a one-key mapping of
 * an unquoted `- label: text` item.
 */
function oldLinesOf(element: unknown): { form: OldLineForm; line: string }[] {
  let lines: string[] = [];
  if (typeof element === "string") {
    lines = element.split(/[\r\n]+/);
  } else if (isPlainRecord(element)) {
    const keys = Object.keys(element);
    if (keys.length === 1) {
      const value = element[keys[0]];
      lines = [`${keys[0]}: ${typeof value === "string" ? value : ""}`];
    }
  }
  return lines.flatMap((line) => {
    const form = oldLineForm(line);
    return form === undefined ? [] : [{ form, line: line.trim() }];
  });
}

/**
 * The finding for one `constraints` element. A line in the text form of an
 * earlier release (`round: narrow`, `mandatory probes:`, ...) is a finding
 * whether or not the briefing has a `narrow_round`: the line would declare
 * nothing, so the round would run as a full one without a trace. The finding
 * names the key to use. The `time budget:` line is a finding only beside a
 * `narrow_round`, which holds the budget itself; a round that is not narrow
 * states its budget there. Any other mapping is a wrong element whose author
 * most likely left the quotes out, so its finding says so.
 */
function constraintFinding(
  element: unknown,
  narrow: boolean,
): ElementFinding | undefined {
  const old = oldLinesOf(element).find(
    ({ form }) => narrow || !form.withFieldOnly,
  );
  if (old !== undefined) {
    return {
      expected: `no line starting with "${old.form.prefix}": a narrow round is declared by the \`${NARROW_ROUND_FIELD}\` field, write this line as \`${NARROW_ROUND_FIELD}.${old.form.key}\``,
      got: excerpt(old.line),
    };
  }
  if (!isPlainRecord(element)) return wrongElement(element);
  return {
    expected:
      "non-empty string (quote the whole line: YAML reads an unquoted `label: text` item as a mapping)",
    got: describeValue(element),
  };
}

function hasEntries(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((entry) => typeof entry === "string" && entry.trim() !== "")
  );
}

function checkSkip(
  narrow: Record<string, unknown>,
  diagnostics: Diagnostic[],
): void {
  if (!Object.hasOwn(narrow, "skip")) return;
  const skip = narrow.skip;
  const path = `${NARROW_ROUND_FIELD}.skip`;
  if (!Array.isArray(skip)) {
    diagnostics.push({
      path,
      expected: `array of {${SKIP_KEYS.join(", ")}} mappings (may be empty)`,
      got: describeValue(skip),
    });
    return;
  }
  const named = new Set<string>();
  skip.forEach((entry, index) => {
    const at = `${path}[${index}]`;
    if (!isPlainRecord(entry)) {
      diagnostics.push({
        path: at,
        expected: `mapping with ${SKIP_KEYS.join(" and ")}`,
        got: describeValue(entry),
      });
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!(SKIP_KEYS as readonly string[]).includes(key)) {
        diagnostics.push({
          path: `${at}.${key}`,
          expected: `one of ${SKIP_KEYS.join(", ")}`,
          got: "unknown key",
        });
      }
    }
    const check = entry.check;
    if (typeof check !== "string" || !SKIP_CHECKS.includes(check)) {
      diagnostics.push({
        path: `${at}.check`,
        expected: `${SKIP_CHECKS.join(" | ")} (no other check may be left out)`,
        got: describeValue(check),
      });
    } else if (named.has(check)) {
      diagnostics.push({
        path: `${at}.check`,
        expected: "each check named once",
        got: JSON.stringify(check),
      });
    } else {
      named.add(check);
    }
    checkNonBlankString(entry, "run_by", `${at}.run_by`, diagnostics);
  });
}

/**
 * The `diagnosis_request` field of an advisor briefing: a boolean, where
 * `false` means the same as an absent field.
 */
function checkDiagnosisRequest(
  doc: Record<string, unknown>,
  diagnostics: Diagnostic[],
): void {
  const value = doc[DIAGNOSIS_REQUEST_FIELD];
  if (typeof value !== "boolean") {
    diagnostics.push({
      path: DIAGNOSIS_REQUEST_FIELD,
      expected: "boolean (false means the same as an absent field)",
      got: describeValue(value),
    });
  }
}

/**
 * The `falsifiable_assumptions` field of an implementer briefing: a non-empty
 * list of mappings with the keys id, assumption and cheap_probe, each a
 * non-blank string, ids unique after trimming.
 */
function checkFalsifiableAssumptions(
  doc: Record<string, unknown>,
  diagnostics: Diagnostic[],
): void {
  const list = doc[FALSIFIABLE_ASSUMPTIONS_FIELD];
  const path = FALSIFIABLE_ASSUMPTIONS_FIELD;
  if (!Array.isArray(list) || list.length === 0) {
    diagnostics.push({
      path,
      expected: `non-empty array of {${FALSIFIABLE_ASSUMPTION_KEYS.join(", ")}} mappings, or the field absent`,
      got: describeValue(list),
    });
    return;
  }
  const seen = new Set<string>();
  list.forEach((entry, index) => {
    const at = `${path}[${index}]`;
    if (!isPlainRecord(entry)) {
      diagnostics.push({
        path: at,
        expected: `mapping with ${FALSIFIABLE_ASSUMPTION_KEYS.join(", ")}`,
        got: describeValue(entry),
      });
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!(FALSIFIABLE_ASSUMPTION_KEYS as readonly string[]).includes(key)) {
        diagnostics.push({
          path: `${at}.${key}`,
          expected: `one of ${FALSIFIABLE_ASSUMPTION_KEYS.join(", ")}`,
          got: "unknown key",
        });
      }
    }
    for (const key of FALSIFIABLE_ASSUMPTION_KEYS) {
      checkNonBlankString(entry, key, `${at}.${key}`, diagnostics);
    }
    if (typeof entry.id === "string" && entry.id.trim().length > 0) {
      const id = entry.id.trim();
      if (seen.has(id)) {
        diagnostics.push({
          path: `${at}.id`,
          expected: "an id used once in the list (compared after trimming)",
          got: JSON.stringify(id),
        });
      }
      seen.add(id);
    }
  });
}

/**
 * The `narrow_round` field of an implementer or reviewer briefing, against
 * the shape the Subagent input contract states and the rules of the Narrow
 * rounds section: a missing `replay_scope` is a warning (the implementer
 * replays every earlier probe), a blank one a finding, and a non-empty
 * `shape_change` with `full-suite` in `skip` needs a non-empty `still_run`.
 */
function checkNarrowRound(
  doc: Record<string, unknown>,
  diagnostics: Diagnostic[],
  warnings: string[],
): void {
  const narrow = doc[NARROW_ROUND_FIELD];
  if (!isPlainRecord(narrow)) {
    diagnostics.push({
      path: NARROW_ROUND_FIELD,
      expected: `mapping with the keys ${NARROW_ROUND_KEYS.join(", ")}, or the field absent when the round is not narrow`,
      got: describeValue(narrow),
    });
    return;
  }
  for (const key of Object.keys(narrow)) {
    if (!(NARROW_ROUND_KEYS as readonly string[]).includes(key)) {
      diagnostics.push({
        path: `${NARROW_ROUND_FIELD}.${key}`,
        expected: `one of ${NARROW_ROUND_KEYS.join(", ")}`,
        got: "unknown key",
      });
    }
  }
  const at = (key: string) => `${NARROW_ROUND_FIELD}.${key}`;
  checkStringList(narrow, "findings", at("findings"), diagnostics, {
    nonEmpty: true,
  });
  checkNonBlankString(narrow, "time_budget", at("time_budget"), diagnostics);
  checkStringList(
    narrow,
    "mandatory_probes",
    at("mandatory_probes"),
    diagnostics,
    { nonEmpty: true },
  );
  if (Object.hasOwn(narrow, "replay_scope")) {
    checkNonBlankString(
      narrow,
      "replay_scope",
      at("replay_scope"),
      diagnostics,
    );
  } else {
    warnings.push(
      `${NARROW_ROUND_FIELD} has no replay_scope: the implementer replays every earlier probe`,
    );
  }
  checkSkip(narrow, diagnostics);
  for (const key of ["shape_change", "still_run"]) {
    if (Object.hasOwn(narrow, key)) {
      checkStringList(narrow, key, at(key), diagnostics);
    }
  }
  const leavesSuiteOut =
    Array.isArray(narrow.skip) &&
    narrow.skip.some(
      (entry) => isPlainRecord(entry) && entry.check === "full-suite",
    );
  if (
    leavesSuiteOut &&
    hasEntries(narrow.shape_change) &&
    !hasEntries(narrow.still_run)
  ) {
    diagnostics.push({
      path: at("still_run"),
      expected:
        "a non-empty list naming the test files of every caller of the changed shape, or the full suite, because shape_change is non-empty and skip names full-suite",
      got: describeValue(narrow.still_run),
    });
  }
}

function constraintStrings(doc: Record<string, unknown>): string[] {
  return Array.isArray(doc.constraints)
    ? doc.constraints.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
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
 * `narrow_round` field when the briefing carries it, and the org-local
 * `rules`. Structural only: see {@link STRUCTURAL_ONLY_NOTE}.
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
  // A round is narrow exactly when the field is present, even when it is
  // empty or null: that is a finding, not an absent field.
  const narrow = Object.hasOwn(parsed, NARROW_ROUND_FIELD);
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
    checkElement: (element) => constraintFinding(element, narrow),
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

  const knownFields: readonly string[] = [
    ...INPUT_CONTRACT_FIELDS,
    NARROW_ROUND_FIELD,
    DIAGNOSIS_REQUEST_FIELD,
    FALSIFIABLE_ASSUMPTIONS_FIELD,
  ];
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

  if (
    narrow &&
    role !== undefined &&
    ROLES_WITH_RESTRICTED_FIELDS.includes(role)
  ) {
    checkNarrowRound(parsed, diagnostics, warnings);
  }

  // A field present with any value, null included, is judged: it is never
  // read as an absent one.
  if (role !== undefined) {
    const carriers: [string, readonly BriefingRole[], () => void][] = [
      [
        DIAGNOSIS_REQUEST_FIELD,
        DIAGNOSIS_REQUEST_ROLES,
        () => checkDiagnosisRequest(parsed, diagnostics),
      ],
      [
        FALSIFIABLE_ASSUMPTIONS_FIELD,
        FALSIFIABLE_ASSUMPTIONS_ROLES,
        () => checkFalsifiableAssumptions(parsed, diagnostics),
      ],
    ];
    for (const [field, roles, check] of carriers) {
      if (!Object.hasOwn(parsed, field)) continue;
      if (roles.includes(role)) {
        check();
      } else {
        diagnostics.push({
          path: field,
          expected: `absent on a ${role} briefing (only ${roles.join(" and ")} briefings carry it)`,
          got: describeValue(parsed[field]),
        });
      }
    }
  }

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
 * is never silently skipped. The default file belongs to the repository, so a
 * symbolic link at or above it is an error too; a path the operator gives is
 * followed.
 */
export function loadBriefingRules(
  explicitPath: string | undefined,
  cwd: string,
): BriefingRule[] {
  const path = resolvePath(cwd, explicitPath ?? DEFAULT_RULES_PATH);
  let text: string;
  try {
    text =
      explicitPath === undefined
        ? new TargetFs(cwd).readText(path)
        : readTextBounded(path, { allowStream: true });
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
