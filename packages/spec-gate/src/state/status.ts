/**
 * `spec-gate status`: a read-only snapshot of where a spec directory stands.
 * It reads only, never writes, and reads no git: every value comes from the
 * files themselves.
 *
 * Each file is read through the lint's hardened reader and its parser. A
 * file that does not load is reported as `null` and names its problem in an
 * `errors` list of codes, repeated position by position in `error_details`
 * with the file it came from; an optional file that is simply absent (a
 * draft with no `triage.json`, a spec not yet proposed with no
 * `bindings.log`) is not an error and reads as empty.
 *
 * The triage class is reported both as the file stored it and as
 * `src/triage/` derives it from the fields, so a stale stored class shows
 * without running the lint. The cold-read outcome (`coldread`) echoes what
 * `review/coldread.md` records for the loop's round and open counts; the
 * field is absent when there is no cold read.
 */
import fs from "node:fs";
import path from "node:path";
import {
  COLDREAD_FILE,
  parseBindings,
  parseBindingsLog,
  parseColdRead,
  parseQuestions,
  parseSpec,
  parseTestPlan,
  parseTriage,
  type Binding,
  type BindingStatus,
  type BindingsLog,
  type ColdRead,
  type ParseResult,
  type Questions,
  type Spec,
  type SpecStatus,
  type TestPlan,
  type Triage,
  type TriageClass,
} from "../formats/index.js";
import { readSpecFile, type FileErrorCode } from "../lint/files.js";
import { parseAcks, type Ack } from "../lint/acks.js";
import { deriveTriageClass, profileForClass } from "../triage/index.js";
import { unansweredQuestions, type QuestionCounts } from "./questions.js";

export const STATUS_REPORT_FORMAT = "spec-gate-status/1";

export interface TriageState {
  stored: TriageClass | null;
  derived: TriageClass | null;
  profile: "light" | "full" | null;
}

export interface ResidualState {
  total: number;
  open: number;
  open_ids: string[];
}

/** One `errors` entry with the spec-dir-relative file it came from. */
export interface StatusErrorDetail {
  code: string;
  file: string;
}

/** Where the cold-read loop ended, as `review/coldread.md` records it. */
export interface ColdReadState {
  round: number | null;
  open: { high: number; medium: number } | null;
}

export interface StatusReport {
  format: typeof STATUS_REPORT_FORMAT;
  spec: string | null;
  status: SpecStatus | null;
  path: string;
  triage: TriageState | null;
  questions: QuestionCounts | null;
  residuals: ResidualState | null;
  bindings: { by_status: Record<BindingStatus, number> } | null;
  rows_without_binding: string[] | null;
  bindings_log: { entries: number; propose_commit: string | null } | null;
  acks: number | null;
  /**
   * The cold-read outcome as the work tree's `review/coldread.md` records
   * it, with null for the keys the file leaves out; `undefined` when there
   * is no cold read (which leaves the key out of the JSON line) and null
   * when the file does not load.
   */
  coldread: ColdReadState | null | undefined;
  errors: string[];
  error_details: StatusErrorDetail[];
}

export type StatusResult =
  { ok: true; report: StatusReport } | { ok: false; message: string };

/** A file read as text: parsed, absent, or present and unusable. */
type FileState<T> =
  | { state: "ok"; value: T }
  | { state: "absent" }
  | { state: "error"; code: string };

/** Reads one file with its parser; `required` turns an absent file into an error. */
function load1<T>(
  dir: string,
  name: string,
  parse: (
    // eslint-disable-next-line no-unused-vars
    text: string,
  ) => ParseResult<T>,
  required: boolean,
): FileState<T> {
  const read = readSpecFile(dir, name);
  if (!read.ok) {
    if (read.code === "input-missing" && !required) return { state: "absent" };
    return { state: "error", code: read.code as FileErrorCode };
  }
  const parsed = parse(read.text);
  if (!parsed.ok) return { state: "error", code: parsed.errors[0]!.code };
  return { state: "ok", value: parsed.value };
}

/** Reads and parses `bindings.log`, whose parser reports a single problem. */
function loadBindingsLog(dir: string, name: string): FileState<BindingsLog> {
  const read = readSpecFile(dir, name);
  if (!read.ok) {
    if (read.code === "input-missing") return { state: "absent" };
    return { state: "error", code: read.code as FileErrorCode };
  }
  const parsed = parseBindingsLog(read.text);
  if (!parsed.ok) return { state: "error", code: parsed.problem.code };
  return { state: "ok", value: parsed.value };
}

function isDirectory(specDir: string): boolean {
  try {
    const stat = fs.lstatSync(path.resolve(specDir));
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function residualState(spec: Spec): ResidualState {
  const open = spec.residuals.filter((r) => r.status === "open");
  return {
    total: spec.residuals.length,
    open: open.length,
    open_ids: open.map((r) => r.id),
  };
}

function byStatus(
  bindings: Record<string, Binding>,
): Record<BindingStatus, number> {
  const counts: Record<BindingStatus, number> = { new: 0, existing: 0 };
  for (const binding of Object.values(bindings)) counts[binding.status] += 1;
  return counts;
}

/** The snapshot of one spec directory. `specDir` is echoed in `path` as given. */
export function statusSpecDir(specDir: string): StatusResult {
  if (!isDirectory(specDir)) {
    return { ok: false, message: `status: ${specDir} is not a directory` };
  }
  const dir = path.resolve(specDir);
  const errors: string[] = [];
  const errorDetails: StatusErrorDetail[] = [];
  const pushError = (code: string, file: string): void => {
    errors.push(code);
    errorDetails.push({ code, file });
  };

  const spec = load1(dir, "spec.md", parseSpec, true);
  if (spec.state === "error") pushError(spec.code, "spec.md");
  const specValue: Spec | null = spec.state === "ok" ? spec.value : null;

  const plan = load1<TestPlan>(dir, "testplan.yaml", parseTestPlan, true);
  if (plan.state === "error") pushError(plan.code, "testplan.yaml");

  const questions = load1<Questions>(
    dir,
    "questions.json",
    parseQuestions,
    false,
  );
  if (questions.state === "error") pushError(questions.code, "questions.json");

  const triage = load1<Triage>(dir, "triage.json", parseTriage, false);
  if (triage.state === "error") pushError(triage.code, "triage.json");

  const bindings = load1(dir, "bindings.yaml", parseBindings, false);
  if (bindings.state === "error") pushError(bindings.code, "bindings.yaml");

  const log = loadBindingsLog(dir, "bindings.log");
  if (log.state === "error") pushError(log.code, "bindings.log");

  const acks = load1<Ack[]>(dir, "acks.yaml", parseAcks, false);
  if (acks.state === "error") pushError(acks.code, "acks.yaml");

  const coldread = load1<ColdRead>(dir, COLDREAD_FILE, parseColdRead, false);
  if (coldread.state === "error") pushError(coldread.code, COLDREAD_FILE);

  const questionsValue: Questions | null =
    questions.state === "ok"
      ? questions.value
      : questions.state === "absent"
        ? { questions: [], answers: [] }
        : null;
  const questionCounts: QuestionCounts | null =
    questionsValue === null ? null : unansweredQuestions(questionsValue).counts;

  let triageState: TriageState | null;
  if (triage.state === "error") {
    triageState = null;
  } else if (triage.state === "ok") {
    const derived = deriveTriageClass(triage.value);
    triageState = {
      stored: triage.value.class ?? null,
      derived: derived.class,
      profile: profileForClass(derived.class),
    };
  } else {
    triageState = { stored: null, derived: null, profile: null };
  }

  let bindingsState: { by_status: Record<BindingStatus, number> } | null;
  let rowsWithoutBinding: string[] | null = null;
  if (bindings.state === "error") {
    bindingsState = null;
  } else {
    const map = bindings.state === "ok" ? bindings.value : {};
    bindingsState = { by_status: byStatus(map) };
    if (plan.state === "ok") {
      rowsWithoutBinding = plan.value
        .filter((row) => map[row.id] === undefined)
        .map((row) => row.id);
    }
  }

  let bindingsLog: { entries: number; propose_commit: string | null } | null;
  if (log.state === "error") {
    bindingsLog = null;
  } else if (log.state === "ok") {
    bindingsLog = {
      entries: log.value.lines.length,
      propose_commit: log.value.propose.commit,
    };
  } else {
    bindingsLog = { entries: 0, propose_commit: null };
  }

  return {
    ok: true,
    report: {
      format: STATUS_REPORT_FORMAT,
      spec: specValue?.frontmatter.id ?? null,
      status: specValue?.frontmatter.status ?? null,
      path: specDir,
      triage: triageState,
      questions: questionCounts,
      residuals: specValue === null ? null : residualState(specValue),
      bindings: bindingsState,
      rows_without_binding: rowsWithoutBinding,
      bindings_log: bindingsLog,
      acks:
        acks.state === "error"
          ? null
          : acks.state === "ok"
            ? acks.value.length
            : 0,
      coldread:
        coldread.state === "ok"
          ? {
              round: coldread.value.round ?? null,
              open: coldread.value.open ?? null,
            }
          : coldread.state === "error"
            ? null
            : undefined,
      errors,
      error_details: errorDetails,
    },
  };
}
