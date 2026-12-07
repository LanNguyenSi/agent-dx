/**
 * `.spec-gate/config.yaml`: repo-wide settings, changed only by a person
 * in a pull request of its own.
 *
 * ```yaml
 * questions:
 *   warn_above: 7        # default 7
 * approvers: [alice, bob]
 * agent_identities: [spec-bot]
 * signing_keys: []          # reserved: parsed, validated, never read
 * review_enforcement: require   # or report; default require
 * approval: required            # or none; default required
 * specs_root: specs             # a repository path; default specs
 * ```
 *
 * Every key is optional. An absent key takes its default: `warn_above`
 * 7, the three lists empty, `review_enforcement` `require`, `approval`
 * `required`, `specs_root` `specs`. An empty file is an error; write `{}` to accept every default. An approver that is
 * also an agent identity is not a parse error; the approval check reports
 * it. A level key with a value outside its list is an error and never a
 * default: a file with such a key does not parse.
 */
import type { ParseResult } from "./errors.js";
import { ErrorSink, failResult } from "./errors.js";
import { parseYamlText } from "./input.js";
import { DEFAULT_SPECS_ROOT, specsRootProblem } from "./specs-root.js";
import type { Rec } from "./validate.js";
import {
  describeType,
  enumValue,
  hasOwn,
  intValue,
  isRecord,
  rejectUnknownKeys,
  stringList,
} from "./validate.js";

export const DEFAULT_QUESTIONS_WARN_ABOVE = 7;

/**
 * What condition 6 of the approval check does when the host cannot say
 * whether a review is enforced: `require` fails it, `report` lets it hold
 * and names the gap. An answer the host could read is judged the same
 * under both.
 */
export const REVIEW_ENFORCEMENT_LEVELS = ["require", "report"] as const;
export type ReviewEnforcementLevel = (typeof REVIEW_ENFORCEMENT_LEVELS)[number];
export const DEFAULT_REVIEW_ENFORCEMENT: ReviewEnforcementLevel = "require";

/**
 * Whether the approval check can report an approval at all: `required` is
 * the check as it is, `none` switches the approval off for the repository.
 * The check then still evaluates its conditions and never says `approved`.
 */
export const APPROVAL_LEVELS = ["required", "none"] as const;
export type ApprovalLevel = (typeof APPROVAL_LEVELS)[number];
export const DEFAULT_APPROVAL: ApprovalLevel = "required";

export interface SpecGateConfig {
  questions: { warn_above: number };
  /** People whose approval counts. */
  approvers: string[];
  /** Accounts an agent works under; never valid approvers. */
  agent_identities: string[];
  /**
   * Reserved and not evaluated: the parser accepts a list of distinct
   * non-empty strings here and no check reads it, so writing keys into it
   * enables no signature check.
   */
  signing_keys: string[];
  /** Whether an enforcement the host cannot read fails the approval check or is reported. */
  review_enforcement: ReviewEnforcementLevel;
  /** Whether a spec of this repository needs an approval; `none` means the approval check never reports one. */
  approval: ApprovalLevel;
  /**
   * The one directory of the repository that holds its spec directories,
   * `<specs_root>/<name>/`; a valid repository path (see `specs-root.ts`).
   */
  specs_root: string;
}

const TOP_KEYS = [
  "questions",
  "approvers",
  "agent_identities",
  "signing_keys",
  "review_enforcement",
  "approval",
  "specs_root",
] as const;

function identityList(
  sink: ErrorSink,
  value: unknown,
  path: string,
): string[] | undefined {
  const list = stringList(sink, value, path, path);
  if (!list) return undefined;
  let good = true;
  list.forEach((entry, i) => {
    if (/\s/.test(entry)) {
      sink.add(
        "invalid-value",
        `${path}[${i}]`,
        `${path} entries must not contain whitespace or control characters`,
      );
      good = false;
    }
  });
  return good ? list : undefined;
}

/** Validates an already decoded `config.yaml` document. */
export function validateConfig(doc: unknown): ParseResult<SpecGateConfig> {
  const sink = new ErrorSink();
  if (!isRecord(doc)) {
    sink.add(
      "wrong-type",
      "$",
      `config must be a mapping, got ${describeType(doc)}`,
    );
    return failResult(sink.errors);
  }
  const rec: Rec = doc;
  rejectUnknownKeys(sink, rec, TOP_KEYS, "", "config");
  let warnAbove = DEFAULT_QUESTIONS_WARN_ABOVE;
  if (hasOwn(rec, "questions")) {
    const q = rec["questions"];
    if (!isRecord(q)) {
      sink.add(
        "wrong-type",
        "questions",
        `questions must be a mapping, got ${describeType(q)}`,
      );
    } else {
      rejectUnknownKeys(sink, q, ["warn_above"], "questions", "questions");
      if (hasOwn(q, "warn_above")) {
        const v = intValue(
          sink,
          q["warn_above"],
          "questions.warn_above",
          "questions.warn_above",
          1,
        );
        if (v !== undefined) warnAbove = v;
      }
    }
  }
  const lists: Record<string, string[]> = {
    approvers: [],
    agent_identities: [],
    signing_keys: [],
  };
  for (const key of ["approvers", "agent_identities", "signing_keys"]) {
    if (!hasOwn(rec, key)) continue;
    const v =
      key === "signing_keys"
        ? stringList(sink, rec[key], key, key)
        : identityList(sink, rec[key], key);
    if (v) lists[key] = v;
  }
  let reviewEnforcement = DEFAULT_REVIEW_ENFORCEMENT;
  if (hasOwn(rec, "review_enforcement")) {
    const v = enumValue(
      sink,
      rec["review_enforcement"],
      REVIEW_ENFORCEMENT_LEVELS,
      "review_enforcement",
      "review_enforcement",
    );
    if (v !== undefined) reviewEnforcement = v;
  }
  let approval = DEFAULT_APPROVAL;
  if (hasOwn(rec, "approval")) {
    const v = enumValue(
      sink,
      rec["approval"],
      APPROVAL_LEVELS,
      "approval",
      "approval",
    );
    if (v !== undefined) approval = v;
  }
  let specsRoot = DEFAULT_SPECS_ROOT;
  if (hasOwn(rec, "specs_root")) {
    const v = rec["specs_root"];
    if (typeof v !== "string") {
      sink.add(
        "wrong-type",
        "specs_root",
        `specs_root must be a string, got ${describeType(v)}`,
      );
    } else {
      const problem = specsRootProblem(v);
      if (problem === null) specsRoot = v;
      else sink.add("invalid-value", "specs_root", problem);
    }
  }
  return sink.finish({
    questions: { warn_above: warnAbove },
    approvers: lists["approvers"]!,
    agent_identities: lists["agent_identities"]!,
    signing_keys: lists["signing_keys"]!,
    review_enforcement: reviewEnforcement,
    approval,
    specs_root: specsRoot,
  });
}

/** Parses the text of a `.spec-gate/config.yaml`. */
export function parseConfig(text: string): ParseResult<SpecGateConfig> {
  const decoded = parseYamlText(text);
  if (!decoded.ok) return decoded;
  return validateConfig(decoded.value);
}
