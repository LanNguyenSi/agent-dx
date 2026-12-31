import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { escapeControlChars, escapeJsonOutput } from "./briefing.js";
import {
  MAX_READ_BYTES,
  OVER_READ_LIMIT,
  readTextBounded,
} from "./read-bounded.js";
import {
  parseGoalMarkers,
  requiredRunFiles,
  type MarkerIssue,
  type RunMode,
} from "./run-state.js";
import { readRunPointer, runGit } from "./run-pointer.js";
import { CLOSE_NOTE, checkRunClosure } from "./run-close.js";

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
  /**
   * Remarks that are neither findings nor warnings (the advisory spec marker
   * was not checked, `--spec-repo` was unused). Empty when there are none;
   * the JSON report then omits the key.
   */
  notes: RunCheckNote[];
}

export interface RunCheckNote {
  code: string;
  message: string;
}

export interface RunCheckOptions {
  /** A directory inside the git work tree that holds the advisory spec directory. */
  specRepo?: string;
  /**
   * Also read `05-review-findings.md` and `06-handoff.md` and report what
   * keeps the run from being closed completely (see `run-close.ts`).
   */
  close?: boolean;
}

const GOAL_FILE = "00-goal.md";

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/**
 * The run directory to check: the argument when given, else the run the
 * `.ai/run` pointer in `cwd` names, read strictly (an absolute real path on its
 * first non-empty line, naming a directory with a regular `00-goal.md`).
 * Reads only.
 */
export function resolveRunDir(arg: string | undefined, cwd: string): string {
  if (arg !== undefined) return resolve(cwd, arg);
  const read = readRunPointer(cwd);
  if (read.status === "missing") {
    throw new RunCheckInputError(
      `no <run-dir> given and no .ai/run pointer in ${cwd}`,
    );
  }
  if (read.status === "invalid") {
    throw new RunCheckInputError(`the pointer ${read.file} ${read.reason}`);
  }
  return read.runDir;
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

/** The work-tree root (real path) of `path`; exit 2 when it is no directory inside a git work tree. */
function resolveSpecRepo(path: string): string {
  let isDir = false;
  try {
    isDir = statSync(path).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new RunCheckInputError(`--spec-repo ${path} is not a directory`);
  }
  const top = runGit(path, ["rev-parse", "--show-toplevel"]);
  const topText = top.stdout.trim();
  if (top.error !== undefined || top.status !== 0 || topText === "") {
    throw new RunCheckInputError(
      `--spec-repo ${path} is not inside a git work tree${top.error !== undefined ? ` (${top.error})` : ""}`,
    );
  }
  return realpathSync(topText);
}

/**
 * The warnings about an advisory spec directory that is missing at its pinned
 * commit or moved on after it. Git runs only through `runGit` with argv, the first argument
 * `--literal-pathspecs` and the spec directory after `--`.
 */
function checkAdvisorySpec(
  repo: string,
  advisory: { dir: string; commit: string },
): RunCheckIssue[] {
  const warn = (code: string, message: string): RunCheckIssue[] => [
    { file: GOAL_FILE, line: null, marker: "spec", code, message },
  ];
  const { dir, commit } = advisory;
  if (isAbsolute(dir) || dir.split(/[\\/]/).includes("..")) {
    return warn(
      "spec-advisory-dir-unsafe",
      `advisory spec dir ${dir} is absolute or contains a .. segment; not checked against git`,
    );
  }
  const verified = runGit(repo, [
    "--literal-pathspecs",
    "rev-parse",
    "--verify",
    "-q",
    `${commit}^{commit}`,
  ]);
  const sha = verified.stdout.trim();
  if (verified.error !== undefined || verified.status !== 0 || sha === "") {
    return warn(
      "spec-advisory-commit-unknown",
      `advisory spec commit ${commit} is unknown or ambiguous in the spec repository`,
    );
  }
  const ancestor = runGit(repo, [
    "--literal-pathspecs",
    "merge-base",
    "--is-ancestor",
    sha,
    "HEAD",
  ]);
  if (ancestor.error !== undefined || ancestor.status !== 0) {
    return warn(
      "spec-advisory-not-ancestor",
      `advisory spec commit ${commit} is not an ancestor of HEAD in the spec repository`,
    );
  }
  const listed = runGit(repo, [
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    sha,
    "--",
    dir.replace(/\/+$/, ""),
  ]);
  if (listed.error !== undefined || listed.status !== 0) {
    return warn(
      "spec-advisory-unchecked",
      `advisory spec dir ${dir} could not be checked: git ls-tree failed (${
        listed.error ?? `exit ${listed.status ?? "none"}`
      })`,
    );
  }
  if (!listed.stdout.split("\0").some((e) => e.startsWith("040000 tree "))) {
    return warn(
      "spec-advisory-dir-missing",
      `advisory spec dir ${dir} is not a directory at the pinned commit ${commit} in the work tree ${repo}; the directory is relative to that work tree's top level`,
    );
  }
  const newest = runGit(repo, [
    "--literal-pathspecs",
    "log",
    "-1",
    "--format=%h",
    `${sha}..HEAD`,
    "--",
    dir,
  ]);
  if (newest.error !== undefined || newest.status !== 0) {
    return warn(
      "spec-advisory-unchecked",
      `advisory spec dir ${dir} could not be checked: git log failed (${
        newest.error ?? `exit ${newest.status ?? "none"}`
      })`,
    );
  }
  const hash = newest.stdout.trim();
  if (hash !== "") {
    return warn(
      "spec-advisory-stale",
      `advisory spec dir ${dir} changed after the pinned commit ${commit}; newest change ${hash}`,
    );
  }
  return [];
}

/**
 * Checks one run directory: the run files its mode requires and the markers of
 * `00-goal.md`; with `specRepo` also the advisory spec marker against git;
 * with `close` also the closing state of the review and handoff files.
 * Reads only.
 */
export function checkRun(
  runDir: string,
  options: RunCheckOptions = {},
): RunCheckResult {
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

  const specRepo =
    options.specRepo === undefined
      ? undefined
      : resolveSpecRepo(resolve(options.specRepo));
  const notes: RunCheckNote[] = [];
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
      goalText = readTextBounded(goalPath);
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
    const advisory =
      markers.spec?.bound === false ? markers.spec.advisory : undefined;
    if (advisory !== undefined && specRepo === undefined) {
      notes.push({
        code: "spec-advisory-unchecked",
        message:
          "the advisory spec marker was not checked against git; pass --spec-repo <dir> to check it",
      });
    } else if (advisory !== undefined && specRepo !== undefined) {
      warnings.push(...checkAdvisorySpec(specRepo, advisory));
    } else if (specRepo !== undefined && markers.spec !== null) {
      notes.push({
        code: "spec-repo-unused",
        message:
          "--spec-repo was given but 00-goal.md has no advisory spec marker",
      });
    }
  }

  for (const name of requiredRunFiles(mode)) {
    if (name === GOAL_FILE && goalText !== null) continue;
    let state: "ok" | "missing" | "not-file" | "too-large" = "ok";
    try {
      const stat = statSync(join(runDir, name));
      if (!stat.isFile()) state = "not-file";
      else if (stat.size > MAX_READ_BYTES) state = "too-large";
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw new RunCheckInputError(
          `cannot read ${join(runDir, name)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      state = "missing";
    }
    if (state === "too-large") {
      fileFindings.push({
        file: name,
        line: null,
        marker: null,
        code: "file-too-large",
        message: `${name} is ${OVER_READ_LIMIT}`,
      });
    } else if (state !== "ok") {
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

  if (options.close === true) notes.push(CLOSE_NOTE);

  return {
    runDir,
    mode,
    findings: [
      ...fileFindings,
      ...markerFindings,
      ...(options.close === true ? checkRunClosure(runDir) : []),
    ],
    warnings,
    notes,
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
            ...(result.notes.length > 0 ? { notes: result.notes } : {}),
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
  for (const note of result.notes) {
    stdout.push(`note: ${escapeControlChars(note.message)}`);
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
