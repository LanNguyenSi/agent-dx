#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describeNotScanned } from "../cli-render.js";
import { defaultConfig, loadConfig } from "../config.js";
import { isScannedFile } from "../engine.js";
import type { CheckSummary, Severity, Violation } from "../types.js";
import { isInside, leadsOutside, realPath } from "../util/path-containment.js";
import { resolvePatternAnchor } from "../util/pattern-anchor.js";
import { sanitizeForLine } from "../util/terminal.js";

export type Threshold = Severity;

const RANK: Record<Severity, number> = { info: 0, warn: 1, block: 2 };

const COMMAND: Record<Severity, string> = {
  block: "error",
  warn: "warning",
  info: "notice",
};

// C0 controls except tab (0x09), LF (0x0a) and CR (0x0d), DEL, every C1
// control (0x80-0x9f) and the Unicode line and paragraph separators. LF and
// CR keep their own encoding below (a CR that read `\x0d` here would never
// reach it as `%0D`); a tab cannot open a workflow command. Built from a
// string so the separators stay escaped in the source.
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/g;

/** A control character as a visible escape: `\xNN`, or `\uNNNN` above 0x7f. */
function visibleEscape(ch: string): string {
  const code = ch.charCodeAt(0);
  return code < 0x80
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * Escape the message part of a workflow command (`::cmd ...::<data>`).
 * Repository-controlled text (a file name, a match message, a warning, a
 * notice, an error text) reaches the job log only through here, so a control
 * character first becomes a visible escape and cannot put a control character
 * into the log; only then do `%`, CR and LF get GitHub's own encoding
 * (`%25`, `%0D`, `%0A`). The escapes add no `%`, `:` or `,`, so the order of
 * the passes cannot corrupt them.
 */
export function escapeData(value: string): string {
  return value
    .replace(CONTROL_CHARS, visibleEscape)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/**
 * Escape a workflow command property value: `escapeData` first (visible
 * escapes, then `%`, CR, LF), then `:` and `,`. A name with accented letters,
 * CJK characters or emoji is returned unchanged: only the characters listed
 * by the two passes are touched.
 */
export function escapeProperty(value: string): string {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/**
 * Turn a path reported by the CLI into a path relative to `root` (the
 * repository checkout), with forward slashes, as annotations expect.
 */
export function toRepoRelative(file: string, root: string): string {
  const abs = path.isAbsolute(file) ? file : path.resolve(root, file);
  const rel = path.relative(root, abs);
  const chosen = rel.startsWith("..") || path.isAbsolute(rel) ? file : rel;
  return chosen.split(path.sep).join("/");
}

/** Built-in rule ids already carry their pack prefix; do not double it. */
function annotationTitle(v: Violation): string {
  return v.ruleId.startsWith(`${v.pack}/`) ? v.ruleId : `${v.pack}/${v.ruleId}`;
}

export function formatAnnotation(v: Violation, root?: string): string {
  const file = root === undefined ? v.path : toRepoRelative(v.path, root);
  const props = [
    `file=${escapeProperty(file)}`,
    `line=${v.line}`,
    `col=${v.column}`,
  ];
  if (v.endLine !== undefined) props.push(`endLine=${v.endLine}`);
  if (v.endColumn !== undefined) props.push(`endColumn=${v.endColumn}`);
  props.push(`title=${escapeProperty(annotationTitle(v))}`);
  return `::${COMMAND[v.severity]} ${props.join(",")}::${escapeData(v.message)}`;
}

export function parseThreshold(value: string): Threshold {
  if (value === "block" || value === "warn" || value === "info") return value;
  throw new Error(
    `invalid severity-threshold "${value}": expected one of block, warn, info`,
  );
}

/** Exactly `true` or `false`; an empty value means `false`. */
function parseChangedFilesOnly(value: string): boolean {
  if (value === "true") return true;
  if (value === "false" || value === "") return false;
  throw new Error(
    `invalid changed-files-only "${value}": expected one of true, false`,
  );
}

export function exceedsThreshold(
  summary: Pick<CheckSummary, "violations">,
  threshold: string,
): boolean {
  const min = RANK[parseThreshold(threshold)];
  return summary.violations.some((v) => RANK[v.severity] >= min);
}

/**
 * What a changed path is on disk, decided without following a symbolic
 * link at the path itself: `file` (a regular file whose real path lies
 * inside the workspace), `missing` (deleted in the pull request),
 * `symlink`, `not-regular` (a directory such as a submodule gitlink, a
 * FIFO, ...), or `outside` (a regular file reached through a symlinked
 * parent directory, or a name with `..`, whose real path leaves the
 * workspace).
 */
export type FileClass =
  "file" | "missing" | "symlink" | "not-regular" | "outside";

/** Classify `file` (relative to `root`, the workspace) for scanning. */
export function classifyPath(root: string, file: string): FileClass {
  const abs = path.resolve(root, file);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return "missing";
  }
  if (st.isSymbolicLink()) return "symlink";
  if (!st.isFile()) return "not-regular";
  const realRoot = realPath(root);
  const realFile = realPath(abs);
  if (realRoot === undefined || realFile === undefined) return "outside";
  return isInside(realRoot, realFile) ? "file" : "outside";
}

/** A changed path that was not scanned, and the annotation that names it. */
export function skipAnnotation(file: string, kind: FileClass): string | null {
  const prop = `file=${escapeProperty(file)},title=slop-detector`;
  switch (kind) {
    case "symlink":
      return `::warning ${prop}::${escapeData(`${file}: symbolic link, not followed`)}`;
    case "outside":
      return `::warning ${prop}::${escapeData(`${file}: resolves outside the workspace, not read`)}`;
    case "not-regular":
      return `::notice ${prop}::${escapeData(`${file}: not a regular file (a submodule or other special entry), skipped`)}`;
    default:
      return null;
  }
}

/**
 * Keep the changed files that are regular files inside the workspace and
 * lie inside `scanPath` (a deleted file shows up in `git diff --name-only`
 * but cannot be scanned). Every other kind of entry is reported through
 * `onSkip` and left out: a symbolic link is never followed.
 *
 * An entry `scanPath` excludes is reported through `onOutsidePath` only when
 * it is a regular file inside the workspace: a deleted file, a symbolic link
 * and a non-regular entry are not scanned inside `scanPath` either. Whether
 * the scanner would read such a file is the caller's to decide.
 */
export function selectChangedFiles(
  changed: string[],
  classify: (file: string) => FileClass,
  scanPath = ".",
  onSkip: (file: string, kind: FileClass) => void = () => {},
  onOutsidePath: (file: string) => void = () => {},
): string[] {
  const root = path.posix.normalize(scanPath.split(path.sep).join("/"));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of changed) {
    const file = path.posix.normalize(raw);
    if (file === "" || file === "." || seen.has(file)) continue;
    seen.add(file);
    const inside =
      root === "." ||
      root === "" ||
      file === root ||
      file.startsWith(root.endsWith("/") ? root : `${root}/`);
    if (!inside) {
      if (classify(file) === "file") onOutsidePath(file);
      continue;
    }
    const kind = classify(file);
    if (kind !== "file") {
      onSkip(file, kind);
      continue;
    }
    out.push(file);
  }
  return out;
}

/**
 * Whether the run would have scanned a changed file that `path` leaves out:
 * the scanner's own decision, on the built-in ignore list plus the `config`
 * input, spelled and anchored as the CLI would get it. A config the CLI
 * refuses is not reported here: the CLI run does that, and the count falls
 * back to the defaults.
 */
function scanDecision(config: string, root: string): (file: string) => boolean {
  let loaded = defaultConfig();
  let configAbs: string | undefined;
  if (config !== "") {
    configAbs = path.resolve(root, workspaceRelative(config, root));
    if (!leadsOutside(root, configAbs)) {
      try {
        loaded = loadConfig(configAbs);
      } catch {
        // The CLI run over the scanned files ends in this refusal.
      }
    }
  }
  return (file) => {
    const abs = path.resolve(root, file);
    const anchor = resolvePatternAnchor(configAbs, abs);
    return isScannedFile(anchor ? abs : file, loaded, anchor);
  };
}

/** How many outside-`path` names one notice spells before counting the rest. */
const MAX_OUTSIDE_PATH_NAMES = 5;

/**
 * The one notice for the changed files a `path` input keeps out of a
 * `changed-files-only` run: their number, the first few of their names, and
 * the `path` that excluded them. It says nothing about the verdict, and the
 * run's exit code is unchanged by it: `path` is the operator's own choice,
 * this only refuses to let that choice be invisible.
 */
function outsidePathNotice(files: string[], scanPath: string): string {
  const shown = files.slice(0, MAX_OUTSIDE_PATH_NAMES);
  const rest = files.length - shown.length;
  const named = shown.join(", ") + (rest > 0 ? ` (+${rest} more)` : "");
  return `::notice title=slop-detector::${escapeData(
    `changed-files-only: ${files.length} changed file(s) outside path "${scanPath}" and not scanned: ${named}`,
  )}`;
}

export function parseSummary(stdout: string): CheckSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("slop-detector output is not valid JSON");
  }
  const s = parsed as Partial<CheckSummary> | null;
  if (s === null || typeof s !== "object" || !Array.isArray(s.violations)) {
    throw new Error("slop-detector output has no violations array");
  }
  s.violations.forEach((v: unknown, i) => {
    if (!isViolationShape(v)) {
      throw new Error(
        `slop-detector output has a malformed violation at index ${i}`,
      );
    }
  });
  if (
    s.warnings !== undefined &&
    (!Array.isArray(s.warnings) ||
      !s.warnings.every((w: unknown) => typeof w === "string"))
  ) {
    throw new Error("slop-detector output has a malformed warnings list");
  }
  // Accepted but not required: a summary without `notScanned` is valid. When
  // present it must be a list of `{ path, reason }` entries so the tally line
  // the action prints below cannot throw on a malformed producer.
  if (s.notScanned !== undefined) {
    if (
      !Array.isArray(s.notScanned) ||
      !s.notScanned.every((e: unknown) => {
        if (e === null || typeof e !== "object") return false;
        const o = e as Record<string, unknown>;
        return typeof o.path === "string" && typeof o.reason === "string";
      })
    ) {
      throw new Error("slop-detector output has a malformed notScanned list");
    }
  }
  return s as CheckSummary;
}

function isViolationShape(v: unknown): boolean {
  if (v === null || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.severity === "string" &&
    Object.prototype.hasOwnProperty.call(RANK, o.severity) &&
    typeof o.path === "string" &&
    typeof o.line === "number" &&
    Number.isFinite(o.line) &&
    typeof o.message === "string"
  );
}

class ActionFailure extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

function fail(message: string, code: number): never {
  throw new ActionFailure(message, code);
}

const SHA_RE = /^[0-9a-f]{40,64}$/;

/** Split `git diff --name-only -z` output; only the empty trailing element is dropped. */
export function parseNulList(stdout: string): string[] {
  const parts = stdout.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/**
 * The spelling of an input path (`path`, `config`) handed to the CLI, which
 * runs with the workspace as its working directory. A path that lies inside
 * the workspace is passed relative to it, so the CLI's inside-the-working-
 * directory rules see it as spelled inside and never follow a symbolic link
 * out of the checkout. Three spellings count as inside:
 *
 *  - as `root` was given (lexical, the first check), and
 *  - through `root`'s real path (a symlinked GITHUB_WORKSPACE, `/tmp`
 *    against `/private/tmp`, the second check), and
 *  - through any other name (a third alias) of the workspace or of one of
 *    its subdirectories: the path's own components are walked from the
 *    shortest prefix, and the first prefix whose real path lies inside the
 *    workspace's real path is the alias. The path is then mapped to that
 *    prefix's location inside the workspace joined with the components
 *    written after it. Only the prefix is resolved: nothing is resolved once
 *    the path has entered the workspace, so a symbolic link inside the
 *    checkout stays the CLI's to judge (a link that leads out is named and
 *    skipped, not followed). A prefix walk that never lands inside passes
 *    the path as given.
 *
 * Resolving the whole path instead of the prefix would defeat that last
 * point, so a path under an in-workspace symlink would be judged by where
 * the link leads rather than by how it was spelled.
 *
 * The spelling is settled lexically, not against the tree: `path.resolve`
 * and the first containment check fold `.` and `..` segments away before
 * anything is examined, so a dot-dot written into the input (for example the
 * back-out in `<alias>/dirlink/../a.md`, where `dirlink` is an in-tree
 * symlink to a directory outside the workspace) collapses against the path as
 * spelled and the symlink it names is never opened to look for the `..`'s
 * target: the dot-dot is settled against the spelling, never against where
 * the link leads. That is what keeps the earlier promise intact: only whole
 * prefixes are ever resolved, never a `..` left inside the spelling.
 */
export function workspaceRelative(p: string, root: string): string {
  const abs = path.resolve(root, p);
  const realRoot = realPath(root);
  for (const base of [root, realRoot]) {
    if (base === undefined || !isInside(base, abs)) continue;
    const rel = path.relative(path.resolve(base), abs);
    return rel === "" ? "." : rel;
  }
  if (realRoot === undefined) return p;
  const segments = abs.split(path.sep);
  for (let i = 1; i <= segments.length; i++) {
    const prefix = segments.slice(0, i).join(path.sep) || path.sep;
    const realPrefix = realPath(prefix);
    if (realPrefix === undefined || !isInside(realRoot, realPrefix)) continue;
    const prefixRel = path.relative(realRoot, realPrefix);
    const rest = segments.slice(i).join(path.sep);
    const rel = path.join(prefixRel, rest);
    return rel === "" ? "." : rel;
  }
  return p;
}

/** Make the `path` input repo-relative (posix) against the repo root. */
export function repoRelativeScanPath(scanPath: string, root: string): string {
  const abs = path.isAbsolute(scanPath)
    ? scanPath
    : path.resolve(root, scanPath);
  const rel = path.relative(root, path.resolve(abs));
  return rel === "" ? "." : rel.split(path.sep).join("/");
}

export interface SpawnResult {
  status: number | null;
  stdout: string | null;
  stderr: string | null;
  error?: Error;
}

export interface ActionDeps {
  spawn: (cmd: string, args: string[], opts: { cwd: string }) => SpawnResult;
  readFile: (file: string) => string;
  /** `classifyPath` by default; `file` is relative to `root`. */
  classify: (root: string, file: string) => FileClass;
  write: (text: string) => void;
  cliPath: string;
}

export function defaultDeps(): ActionDeps {
  return {
    spawn: (cmd, args, opts) =>
      spawnSync(cmd, args, {
        cwd: opts.cwd,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      }),
    readFile: (f) => fs.readFileSync(f, "utf8"),
    classify: classifyPath,
    write: (t) => {
      process.stdout.write(t);
    },
    cliPath: path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "cli.js",
    ),
  };
}

/**
 * What a `changed-files-only` run is pointed at: the paths to scan, and the
 * changed files it would have scanned had they not lain outside `path`.
 */
interface Selection {
  files: string[];
  outsidePath: string[];
}

function changedFilesFromEvent(
  env: NodeJS.ProcessEnv,
  root: string,
  scanPath: string,
  config: string,
  deps: ActionDeps,
): Selection {
  const eventName = env.GITHUB_EVENT_NAME;
  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventName !== "pull_request" && eventName !== "pull_request_target") {
    deps.write(
      "::notice title=slop-detector::changed-files-only ignored: not a pull_request event\n",
    );
    return { files: [workspaceRelative(scanPath, root)], outsidePath: [] };
  }
  if (!eventPath) fail("GITHUB_EVENT_PATH is not set", 2);
  let event: {
    pull_request?: { base?: { sha?: string }; head?: { sha?: string } };
  };
  try {
    event = JSON.parse(deps.readFile(eventPath));
  } catch (err) {
    return fail(
      `cannot read event file ${eventPath}: ${(err as Error).message}`,
      2,
    );
  }
  const base = event?.pull_request?.base?.sha;
  const head = event?.pull_request?.head?.sha;
  if (!base || !head) fail("pull_request event has no base/head sha", 2);
  if (
    typeof base !== "string" ||
    typeof head !== "string" ||
    !SHA_RE.test(base) ||
    !SHA_RE.test(head)
  ) {
    fail("pull_request event base/head sha is not a full commit sha", 2);
  }
  const diff = deps.spawn(
    "git",
    [
      "-C",
      root,
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-only",
      "-z",
      "--end-of-options",
      `${base}...${head}`,
    ],
    // The checkout is the repository to read, not the place git starts in.
    { cwd: path.dirname(process.execPath) },
  );
  if (diff.status !== 0 || diff.stdout === null) {
    fail(
      `git diff failed (is the checkout deep enough, fetch-depth: 0?): ${(diff.stderr ?? "").trim()}`,
      2,
    );
  }
  const relScanPath = repoRelativeScanPath(scanPath, root);
  const excluded: string[] = [];
  const files = selectChangedFiles(
    parseNulList(diff.stdout),
    (f) => deps.classify(root, f),
    relScanPath,
    (f, kind) => {
      const line = skipAnnotation(f, kind);
      if (line !== null) deps.write(line + "\n");
    },
    (f) => excluded.push(f),
  );
  // The config is read only when there is something to decide.
  const outsidePath =
    excluded.length > 0
      ? excluded.filter(scanDecision(config, root))
      : excluded;
  if (outsidePath.length > 0) {
    deps.write(outsidePathNotice(outsidePath, relScanPath) + "\n");
  }
  return { files, outsidePath };
}

/** Run the action; returns the process exit code (0 clean, 1 findings, 2 failure). */
export function runAction(
  env: NodeJS.ProcessEnv,
  deps: ActionDeps = defaultDeps(),
): number {
  try {
    return runActionInner(env, deps);
  } catch (err) {
    if (err instanceof ActionFailure) {
      deps.write(`::error title=slop-detector::${escapeData(err.message)}\n`);
      return err.code;
    }
    const message = err instanceof Error ? err.message : String(err);
    deps.write(
      `::error title=slop-detector::${escapeData(`unexpected error: ${message}`)}\n`,
    );
    return 2;
  }
}

function runActionInner(env: NodeJS.ProcessEnv, deps: ActionDeps): number {
  const root = path.resolve(env.GITHUB_WORKSPACE || process.cwd());
  const scanPath = env.INPUT_PATH || ".";
  const packs = (env.INPUT_PACK || "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const config = env.INPUT_CONFIG || "";
  let threshold: Threshold;
  let changedOnly: boolean;
  try {
    threshold = parseThreshold(env.INPUT_SEVERITY_THRESHOLD || "block");
    changedOnly = parseChangedFilesOnly(env.INPUT_CHANGED_FILES_ONLY ?? "");
  } catch (err) {
    return fail((err as Error).message, 2);
  }

  const selection: Selection = changedOnly
    ? changedFilesFromEvent(env, root, scanPath, config, deps)
    : { files: [workspaceRelative(scanPath, root)], outsidePath: [] };
  const targets = selection.files;
  if (targets.length === 0) {
    // Say why when the reason is the `path` input rather than an empty pull
    // request: the run still exits 0, so this line is all a reader gets.
    const why =
      selection.outsidePath.length > 0
        ? `: ${selection.outsidePath.length} changed file(s) would be scanned but lie outside path "${repoRelativeScanPath(scanPath, root)}"`
        : "";
    // Not annotation data: `%0D` and `%0A` would read as text here, so this
    // plain line gets the report's own one-line sanitizer instead, which also
    // breaks up `##[` and a line-opening `::` the `path` input carries.
    deps.write(
      `slop-detector: no changed files to scan${sanitizeForLine(why)}\n`,
    );
    return 0;
  }

  const args = [deps.cliPath, "check", "--format", "json"];
  for (const p of packs) args.push("--pack", p);
  if (config !== "") args.push("--config", workspaceRelative(config, root));
  args.push("--", ...targets);

  const res = deps.spawn(process.execPath, args, { cwd: root });
  // Exit 2 with a well-formed summary that names patterns over the match
  // bound or files a parser refused is a scan that ran to the end: it is
  // reported like any other run, then fails. Every other cause of exit 2
  // has no usable summary.
  const overBoundSummary =
    !res.error && res.status === 2 ? parseOverBoundSummary(res.stdout) : null;
  if (
    overBoundSummary === null &&
    (res.error || res.status === null || res.status === 2 || res.status > 2)
  ) {
    const why = res.error ? res.error.message : (res.stderr || "").trim();
    return fail(`slop-detector CLI failed (exit ${res.status}): ${why}`, 2);
  }

  let summary: CheckSummary;
  if (overBoundSummary !== null) {
    summary = overBoundSummary;
  } else {
    try {
      summary = parseSummary(res.stdout ?? "");
    } catch (err) {
      return fail((err as Error).message, 2);
    }
  }

  for (const w of new Set(summary.warnings ?? [])) {
    deps.write(`::warning title=slop-detector::${escapeData(w)}\n`);
  }
  for (const v of summary.violations) {
    deps.write(formatAnnotation(v, root) + "\n");
  }
  deps.write(
    `slop-detector: ${summary.filesScanned} file(s) scanned, ${summary.blockCount} block, ${summary.warnCount} warn, ${summary.infoCount} info (threshold: ${threshold})\n`,
  );
  // The same tally the CLI text and the `slop_check` tool print, as one plain
  // log line (not one annotation per path); it never changes the exit code.
  // Sanitized like the line above: the reason of an entry is the producer's
  // text, and a plain line carries no `%` encoding to hide it in.
  const notScannedLine = describeNotScanned(summary);
  if (notScannedLine !== undefined)
    deps.write(sanitizeForLine(notScannedLine) + "\n");
  if (overBoundSummary !== null) {
    return fail(
      `slop-detector run failed: ${(overBoundSummary.overBound ?? []).join("; ")}`,
      2,
    );
  }
  return exceedsThreshold(summary, threshold) ? 1 : 0;
}

/**
 * The summary on the stdout of a CLI run that exited 2, when it is well
 * formed and names at least one pattern that went over the match bound or
 * one file a parser refused (`overBound` lists both); otherwise null.
 */
function parseOverBoundSummary(
  stdout: string | null | undefined,
): CheckSummary | null {
  let summary: CheckSummary;
  try {
    summary = parseSummary(stdout ?? "");
  } catch {
    return null;
  }
  const over: unknown = summary.overBound;
  if (
    !Array.isArray(over) ||
    over.length === 0 ||
    !over.every((o: unknown) => typeof o === "string")
  ) {
    return null;
  }
  return summary;
}

const entry = process.argv[1];
if (
  entry &&
  fs.existsSync(entry) &&
  fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = runAction(process.env);
}
