import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { escapeControlChars, escapeJsonOutput } from "./briefing.js";
import {
  parseGoalMarkers,
  requiredRunFiles,
  type MarkerIssue,
  type RunMode,
} from "./run-state.js";

/** The input could not be read: no run directory, no pointer, unreadable file. Exit 2. */
export class RunCheckInputError extends Error {}

export interface RunCheckIssue {
  file: string;
  line: number | null;
  marker: string | null;
  code: string;
  message: string;
}

export interface RunCheckResult {
  runDir: string;
  /** The run mode the files were checked for; null when the marker is unusable. */
  mode: RunMode | null;
  findings: RunCheckIssue[];
  warnings: RunCheckIssue[];
}

const GOAL_FILE = "00-goal.md";

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/**
 * The run directory to check: the argument when given, else the target of the
 * `.ai/run` pointer in `cwd` (the absolute path on its first non-empty line).
 * Reads only.
 */
export function resolveRunDir(arg: string | undefined, cwd: string): string {
  if (arg !== undefined) return resolve(cwd, arg);
  const pointer = join(cwd, ".ai", "run");
  let content: string;
  try {
    content = readFileSync(pointer, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new RunCheckInputError(
        `no <run-dir> given and no .ai/run pointer in ${cwd}`,
      );
    }
    throw new RunCheckInputError(
      `cannot read the pointer ${pointer}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const first = content
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (first === undefined) {
    throw new RunCheckInputError(`the pointer ${pointer} is empty`);
  }
  if (!isAbsolute(first)) {
    throw new RunCheckInputError(
      `the pointer ${pointer} does not hold an absolute path`,
    );
  }
  return first;
}

function fromMarker(issue: MarkerIssue): RunCheckIssue {
  return {
    file: GOAL_FILE,
    line: issue.line,
    marker: issue.marker,
    code: issue.code,
    message: issue.message,
  };
}

/** Checks one run directory: the run files its mode requires and the markers of `00-goal.md`. Reads only. */
export function checkRun(runDir: string): RunCheckResult {
  try {
    if (!statSync(runDir).isDirectory()) {
      throw new RunCheckInputError(`${runDir} is not a directory`);
    }
  } catch (error) {
    if (error instanceof RunCheckInputError) throw error;
    throw new RunCheckInputError(
      `cannot read the run directory ${runDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const markerFindings: RunCheckIssue[] = [];
  const fileFindings: RunCheckIssue[] = [];
  const warnings: RunCheckIssue[] = [];
  let mode: RunMode | null = null;

  let goalText: string | null = null;
  const goalPath = join(runDir, GOAL_FILE);
  let goalIsFile = false;
  try {
    goalIsFile = statSync(goalPath).isFile();
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw new RunCheckInputError(
        `cannot read ${goalPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (goalIsFile) {
    try {
      goalText = readFileSync(goalPath, "utf8");
    } catch (error) {
      throw new RunCheckInputError(
        `cannot read ${goalPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const markers = parseGoalMarkers(goalText);
    mode = markers.mode;
    for (const issue of markers.issues) {
      (issue.severity === "finding" ? markerFindings : warnings).push(
        fromMarker(issue),
      );
    }
  }

  for (const name of requiredRunFiles(mode)) {
    if (name === GOAL_FILE && goalText !== null) continue;
    let state: "ok" | "missing" | "not-file" = "ok";
    try {
      state = statSync(join(runDir, name)).isFile() ? "ok" : "not-file";
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw new RunCheckInputError(
          `cannot read ${join(runDir, name)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      state = "missing";
    }
    if (state !== "ok") {
      fileFindings.push({
        file: name,
        line: null,
        marker: null,
        code: state === "missing" ? "file-missing" : "file-not-regular",
        message:
          state === "missing"
            ? `required run file ${name} is missing${mode === null ? "" : ` for mode ${mode}`}`
            : `${name} is not a regular file`,
      });
    }
  }

  return {
    runDir,
    mode,
    findings: [...fileFindings, ...markerFindings],
    warnings,
  };
}

/** Rendered output of a check: lines for stdout and for stderr. */
export interface RunCheckOutput {
  stdout: string[];
  stderr: string[];
}

function where(issue: RunCheckIssue): string {
  return issue.line === null ? issue.file : `${issue.file}:${issue.line}`;
}

export function renderRunCheck(
  result: RunCheckResult,
  format: "text" | "json",
): RunCheckOutput {
  if (format === "json") {
    return {
      stdout: [
        escapeJsonOutput(
          JSON.stringify({
            valid: result.findings.length === 0,
            runDir: result.runDir,
            mode: result.mode,
            findings: result.findings,
            warnings: result.warnings,
          }),
        ),
      ],
      stderr: [],
    };
  }
  const stdout = [
    `run: ${escapeControlChars(result.runDir)}`,
    `mode: ${result.mode ?? "unknown (checked as delegated)"}`,
  ];
  for (const issue of result.findings) {
    stdout.push(
      `finding: ${where(issue)}: ${escapeControlChars(issue.message)}`,
    );
  }
  for (const issue of result.warnings) {
    stdout.push(
      `warning: ${where(issue)}: ${escapeControlChars(issue.message)}`,
    );
  }
  stdout.push(
    result.findings.length === 0
      ? `ok (${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"})`
      : `${result.findings.length} finding${result.findings.length === 1 ? "" : "s"}, ${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}`,
  );
  return { stdout, stderr: [] };
}

export function renderRunCheckInputProblem(
  message: string,
  format: "text" | "json",
): RunCheckOutput {
  if (format === "json") {
    return {
      stdout: [
        escapeJsonOutput(JSON.stringify({ valid: false, error: message })),
      ],
      stderr: [],
    };
  }
  return { stdout: [], stderr: [`run check: ${escapeControlChars(message)}`] };
}
