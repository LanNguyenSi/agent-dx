import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { parse as parseYaml } from "yaml";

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
  "verification_set",
  "constraints",
  "allowed_changes",
  "forbidden_changes",
  "expected_output",
] as const;

/** Field names of the `context` mapping, in the contract's own order. */
export const CONTEXT_FIELDS = ["relevant_files", "relevant_docs"] as const;

/** Field names of the `verification_set` mapping, in the contract's own order. */
export const VERIFICATION_SET_FIELDS = [
  "reference",
  "digest",
  "repository_identity",
  "snapshot",
] as const;

/** Field names of the `expected_output` mapping. */
export const EXPECTED_OUTPUT_FIELDS = ["format"] as const;

/** The only `expected_output.format` value the contract names. */
export const EXPECTED_OUTPUT_FORMAT = "structured";

/**
 * Fields only an implementer or reviewer briefing carries: the contract
 * says `runbooks` appears only on those two, and `verification_set` is
 * named only in those two.
 */
export const ROLE_RESTRICTED_FIELDS = ["runbooks", "verification_set"] as const;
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
 * One line form of a narrow round's `constraints`: a constraint entry that
 * starts with the label (case-insensitive, any run of whitespace between the
 * label's words, optional leading `- `), a colon and, for the round line, the
 * fixed value. `prefix` is the literal text the Narrow rounds section shows
 * at the start of the matching list item.
 */
export interface NarrowLineForm {
  id:
    "round" | "time-budget" | "mandatory-probes" | "replay-scope" | "leave-out";
  label: string;
  /** Fixed value that follows the colon, when the form has one. */
  value?: string;
  prefix: string;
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
];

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

export const NEVER_DROPPABLE_DUTIES: readonly NeverDroppableDuty[] = [
  {
    duty: "the mutation probe per fixed finding",
    pattern: /mutation probe|probe per fixed finding/i,
  },
  { duty: "`class_closure`", pattern: /class[_ ]closure/i },
  {
    duty: "the tests the round touched",
    pattern: /tests? (?:the round|it|they|we) touched|touched tests?/i,
  },
  { duty: "the bundle check", pattern: /bundle check|okf/i },
  {
    duty: "the hygiene checks this kit requires before a commit and before handback",
    pattern: /hygiene/i,
  },
  {
    duty: "the reviewer's `review_method` duties",
    pattern: /review[_ ]method/i,
  },
  {
    duty: "the reviewer's probe replay in run mode `single`",
    pattern: /probe replay|replay in run mode/i,
  },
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
  options: { nonEmpty?: boolean } = {},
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
        expected: "non-empty string",
        got: describeValue(element),
      });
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

/**
 * `verification_set` is optional. When present it is a mapping of four
 * strings; a briefing that names a set (a non-empty `reference`) must also
 * carry the set's digest, repository identity and snapshot.
 */
function checkVerificationSet(
  doc: Record<string, unknown>,
  diagnostics: Diagnostic[],
): void {
  const value = doc.verification_set;
  if (value === undefined) return;
  if (!isPlainRecord(value)) {
    diagnostics.push({
      path: "verification_set",
      expected: "mapping",
      got: describeValue(value),
    });
    return;
  }
  for (const field of VERIFICATION_SET_FIELDS) {
    const entry = value[field];
    if (entry !== undefined && typeof entry !== "string") {
      diagnostics.push({
        path: `verification_set.${field}`,
        expected: "string",
        got: describeValue(entry),
      });
    }
  }
  const reference = value.reference;
  if (typeof reference === "string" && reference.trim().length > 0) {
    for (const field of VERIFICATION_SET_FIELDS) {
      if (field === "reference") continue;
      const entry = value[field];
      // A non-string member is already reported above.
      if (entry !== undefined && typeof entry !== "string") continue;
      if (typeof entry !== "string" || entry.trim().length === 0) {
        diagnostics.push({
          path: `verification_set.${field}`,
          expected:
            "non-empty string when verification_set.reference names a set",
          got: describeValue(entry),
        });
      }
    }
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The regex that recognises one line form at the start of a constraint entry. */
function lineFormPattern(form: NarrowLineForm): RegExp {
  const label = form.label.split(" ").map(escapeRegExp).join("\\s+");
  const value =
    form.value === undefined ? "" : `\\s*${escapeRegExp(form.value)}\\b`;
  return new RegExp(`^\\s*(?:-\\s+)?${label}\\s*:${value}`, "i");
}

interface FoundLine {
  index: number;
  /** The entry's text after the form's prefix. */
  rest: string;
}

function findLine(
  constraints: readonly string[],
  form: NarrowLineForm,
): FoundLine | undefined {
  const pattern = lineFormPattern(form);
  for (let index = 0; index < constraints.length; index += 1) {
    const match = pattern.exec(constraints[index]);
    if (match !== null) {
      return { index, rest: constraints[index].slice(match[0].length) };
    }
  }
  return undefined;
}

function formById(id: NarrowLineForm["id"]): NarrowLineForm {
  const form = NARROW_LINE_FORMS.find((entry) => entry.id === id);
  if (form === undefined) throw new Error(`unknown narrow line form: ${id}`);
  return form;
}

function constraintStrings(doc: Record<string, unknown>): string[] {
  const value = doc.constraints;
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** True when a constraint entry declares the round kind `narrow`. */
export function declaresNarrowRound(constraints: readonly string[]): boolean {
  return findLine(constraints, formById("round")) !== undefined;
}

function checkNarrowLines(
  constraints: readonly string[],
  diagnostics: Diagnostic[],
  warnings: string[],
): void {
  const round = findLine(constraints, formById("round"));
  if (round !== undefined && /^[\s,;:.\-]*$/.test(round.rest)) {
    diagnostics.push({
      path: `constraints[${round.index}]`,
      expected: `a line starting with "${formById("round").prefix}" that names the findings the round is limited to`,
      got: "no findings named",
    });
  }
  for (const form of NARROW_LINE_FORMS) {
    if (form.id === "round") continue;
    const line = findLine(constraints, form);
    const empty = line !== undefined && line.rest.trim().length === 0;
    if (line !== undefined && !empty) continue;
    if (form.id === "replay-scope") {
      warnings.push(
        `narrow briefing has ${empty ? "an empty" : "no"} "${form.prefix}" line: the implementer replays every earlier probe`,
      );
      continue;
    }
    diagnostics.push({
      path: line === undefined ? "constraints" : `constraints[${line.index}]`,
      expected: `a line starting with "${form.prefix}" that states its content`,
      got: line === undefined ? "missing" : "empty",
    });
  }
  const leaveOut = findLine(constraints, formById("leave-out"));
  if (leaveOut !== undefined) {
    for (const entry of NEVER_DROPPABLE_DUTIES) {
      if (entry.pattern.test(leaveOut.rest)) {
        diagnostics.push({
          path: `constraints[${leaveOut.index}]`,
          expected: `a leave-out list that does not name ${entry.duty}, which is never droppable`,
          got: "names it",
        });
      }
    }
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
  if (value === undefined || value === null) return false;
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
  const { yamlText, warnings } = extractYamlSource(raw);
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
    parsed = parseYaml(yamlText);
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
  checkStringList(parsed, "constraints", "constraints", diagnostics);
  checkStringList(parsed, "allowed_changes", "allowed_changes", diagnostics);
  checkStringList(
    parsed,
    "forbidden_changes",
    "forbidden_changes",
    diagnostics,
  );
  checkExpectedOutput(parsed, diagnostics);

  const knownFields: readonly string[] = INPUT_CONTRACT_FIELDS;
  for (const key of Object.keys(parsed)) {
    if (!knownFields.includes(key)) {
      diagnostics.push({
        path: key,
        expected: "a field of the Subagent input contract",
        got: "unknown top-level field",
      });
    }
  }

  if (role !== undefined && ROLES_WITH_RESTRICTED_FIELDS.includes(role)) {
    checkStringList(parsed, "runbooks", "runbooks", diagnostics);
    checkVerificationSet(parsed, diagnostics);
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

  const constraints = constraintStrings(parsed);
  const narrow = declaresNarrowRound(constraints);
  if (narrow) {
    checkNarrowLines(constraints, diagnostics, warnings);
  } else if (constraints.some((entry) => /\bnarrow\b/i.test(entry))) {
    warnings.push(
      `a constraint mentions "narrow" but none starts with "${formById("round").prefix}": the narrow-round lines were not checked`,
    );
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
