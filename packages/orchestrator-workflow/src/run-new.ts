/**
 * `run new`, `run bind` and `run close`: the writing commands of the `run`
 * group. They create a run directory from the installed templates, record the
 * run-base, mode and outward markers in its `00-goal.md` in the grammar of
 * `run-state.ts`, and write or remove the `.ai/run` pointers that bind
 * worktrees to it (`run-pointer.ts`). `run new --no-repo` binds none: the run
 * records `run-base = none` until `run bind` names a repository.
 */
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { FileTooLargeError, readTextBounded } from "./read-bounded.js";
import { checkRun } from "./run-check.js";
import {
  POINTER_REL,
  RunCommandError,
  planPointer,
  readPointerLine,
  readRunPointer,
  removePointerIfMatches,
  restorePointer,
  runGit,
  writePointer,
  type PointerPlan,
} from "./run-pointer.js";
import {
  GRANTABLE_OUTWARD_CLASSES,
  NO_REPO_BASE,
  RUN_FILES,
  RUN_MODES,
  markerLines,
  parseGoalMarkers,
  type RunMode,
} from "./run-state.js";
import { TargetFs } from "./target-fs.js";

const GOAL_FILE = "00-goal.md";
const TEMPLATES_REL = join(".ai", "workflow", "templates");
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const unkeyedLine = (sha: string) =>
  `<!-- solution-acceptance: run-base = ${sha} -->`;
const keyedLine = (key: string, sha: string) =>
  `<!-- solution-acceptance: run-base[${key}] = ${sha} -->`;
const modeLine = (mode: RunMode) =>
  `<!-- solution-acceptance: mode = ${mode} -->`;
const outwardLine = (classes: readonly string[]) =>
  `<!-- outward: classes = ${classes.length === 0 ? "none" : classes.join(", ")} -->`;

// The template's lines the writer replaces, matched as whole marker lines.
const TEMPLATE_UNKEYED = /^<!-- solution-acceptance: run-base = TODO -->$/;
const TEMPLATE_KEYED_PLACEHOLDER =
  /^<!-- solution-acceptance: run-base\[<[^<>]*>\] = \S+ -->$/;
const TEMPLATE_MODE = /^<!-- solution-acceptance: mode = \S+ -->$/;
const TEMPLATE_OUTWARD = /^<!-- outward: classes = .* -->$/;
const ANY_RUN_BASE = /^<!--\s*solution-acceptance:\s*run-base(?![\w-])/;

/** A repository or worktree a run binds: its root, the key of its marker, its HEAD. */
export interface BoundRepo {
  root: string;
  key: string;
  head: string;
}

/**
 * The work-tree root (real path) of `path`, its key (the root's basename) and
 * its HEAD commit. Exit 1 when `path` is not a directory, not inside a git
 * work tree, or the HEAD is unborn. `outsideHint` ends the message of the
 * work-tree refusal.
 */
export function resolveRepo(path: string, outsideHint = ""): BoundRepo {
  let isDir = false;
  try {
    isDir = statSync(path).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new RunCommandError(`${path} is not a directory`);
  const top = runGit(path, ["rev-parse", "--show-toplevel"]);
  const topText = top.stdout.trim();
  if (top.error !== undefined || top.status !== 0 || topText === "") {
    throw new RunCommandError(
      `${path} is not inside a git work tree${top.error !== undefined ? ` (${top.error})` : ""}${outsideHint}`,
    );
  }
  const root = realpathSync(topText);
  const head = runGit(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  const sha = head.stdout.trim();
  if (
    head.error !== undefined ||
    head.status !== 0 ||
    !/^[0-9a-f]{40}$/.test(sha)
  ) {
    throw new RunCommandError(
      `${root} has no commit at HEAD (an unborn branch); commit first, the run-base must be a real commit`,
    );
  }
  return { root, key: basename(root), head: sha };
}

/** The `--outward` value as the classes to grant; exit 2 for an unknown class. */
export function parseOutwardOption(value: string | undefined): string[] {
  if (value === undefined) return [];
  const tokens = value.split(",").map((token) => token.trim());
  if (tokens.length === 1 && tokens[0] === "none") return [];
  const granted = new Set<string>();
  for (const token of tokens) {
    if (!(GRANTABLE_OUTWARD_CLASSES as readonly string[]).includes(token)) {
      throw new RunCommandError(
        `unknown outward class ${JSON.stringify(token)} in --outward; use none or a comma-separated subset of ${GRANTABLE_OUTWARD_CLASSES.join(", ")}`,
        2,
      );
    }
    granted.add(token);
  }
  return GRANTABLE_OUTWARD_CLASSES.filter((name) => granted.has(name));
}

function parseMode(value: string | undefined): RunMode {
  const mode = value ?? "delegated";
  if (!(RUN_MODES as readonly string[]).includes(mode)) {
    throw new RunCommandError(
      `unknown --mode ${JSON.stringify(mode)}; use one of ${RUN_MODES.join(", ")}`,
      2,
    );
  }
  return mode as RunMode;
}

function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Index of the single marker line of `text` matching `pattern`; exit 1 otherwise. */
function singleMarkerIndex(
  lines: readonly string[],
  candidates: ReadonlySet<number>,
  pattern: RegExp,
  what: string,
): number {
  const found = lines
    .map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line, index }) => candidates.has(index) && pattern.test(line));
  if (found.length !== 1) {
    throw new RunCommandError(
      `the installed ${GOAL_FILE} template has ${found.length} ${what} lines, not one; restore it with orchestrator-workflow apply or init`,
    );
  }
  return found[0].index;
}

/** Replaces line `index`, keeping a trailing carriage return. */
function setLine(lines: string[], index: number, text: string): void {
  lines[index] = lines[index].endsWith("\r") ? `${text}\r` : text;
}

/** The template's `00-goal.md` with the markers set for a new run. */
export function fillGoalTemplate(
  template: string,
  repos: readonly BoundRepo[],
  mode: RunMode,
  outward: readonly string[],
): string {
  const lines = template.split("\n");
  const candidates = new Set(markerLines(template).map((l) => l.number - 1));
  const unkeyed = singleMarkerIndex(
    lines,
    candidates,
    TEMPLATE_UNKEYED,
    "`run-base = TODO`",
  );
  setLine(
    lines,
    singleMarkerIndex(lines, candidates, TEMPLATE_MODE, "mode"),
    modeLine(mode),
  );
  setLine(
    lines,
    singleMarkerIndex(lines, candidates, TEMPLATE_OUTWARD, "outward"),
    outwardLine(outward),
  );
  setLine(lines, unkeyed, unkeyedLine(repos[0]?.head ?? NO_REPO_BASE));
  const keyed = repos.map((repo) => keyedLine(repo.key, repo.head));
  const placeholder = lines.findIndex(
    (line, index) =>
      candidates.has(index) && TEMPLATE_KEYED_PLACEHOLDER.test(line.trim()),
  );
  if (placeholder >= 0) lines.splice(placeholder, 1, ...keyed);
  else lines.splice(unkeyed + 1, 0, ...keyed);
  return lines.join("\n");
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Exit 1 unless `text` reads back as exactly the markers that were meant. */
function verifyGoal(
  text: string,
  expect: {
    unkeyed: string;
    keyed: Record<string, string>;
    mode: RunMode;
    outward: readonly string[];
  },
): void {
  const markers = parseGoalMarkers(text);
  const findings = markers.issues.filter((i) => i.severity === "finding");
  const keys = Object.keys(expect.keyed).sort();
  const ok =
    findings.length === 0 &&
    markers.runBase.value === expect.unkeyed &&
    sameStrings(Object.keys(markers.runBase.keyed).sort(), keys) &&
    keys.every((key) => markers.runBase.keyed[key] === expect.keyed[key]) &&
    markers.mode === expect.mode &&
    markers.outward !== null &&
    sameStrings(markers.outward, expect.outward);
  if (!ok) {
    throw new RunCommandError(
      `the written ${GOAL_FILE} does not read back as the intended markers${findings.length > 0 ? `: ${findings.map((f) => f.message).join("; ")}` : ""}`,
    );
  }
}

export interface RunNewOptions {
  slug: string;
  mode?: string;
  outward?: string;
  repos: readonly string[];
  /** Create a run that binds no repository. */
  noRepo: boolean;
  runsDir?: string;
  force: boolean;
  cwd: string;
  now: Date;
}

export interface PointerOutcome {
  file: string;
  action: PointerPlan["action"];
  previous?: string;
}

export interface RunNewResult {
  runDir: string;
  repos: BoundRepo[];
  mode: RunMode;
  outward: string[];
  pointers: PointerOutcome[];
}

function planAll(
  repos: readonly BoundRepo[],
  runDir: string,
  force: boolean,
): PointerPlan[] {
  return repos.map((repo) => planPointer(repo.root, runDir, force));
}

/**
 * Writes every planned pointer; on a failure, puts back the pointers this
 * call replaced, removes the ones it wrote, and rethrows.
 */
function writeAll(plans: readonly PointerPlan[], runDir: string): void {
  const written: PointerPlan[] = [];
  try {
    for (const plan of plans) {
      writePointer(plan, runDir);
      written.push(plan);
    }
  } catch (error) {
    for (const plan of written) restorePointer(plan);
    throw error;
  }
}

/** The directories `mkdir -p path` creates, outermost first. */
function missingDirs(path: string): string[] {
  const out: string[] = [];
  let current = path;
  while (lstatOrUndefined(current) === undefined) {
    out.unshift(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return out;
}

function outcomes(plans: readonly PointerPlan[]): PointerOutcome[] {
  return plans.map((plan) => ({
    file: plan.file,
    action: plan.action,
    ...(plan.previous !== undefined && plan.action === "replace"
      ? { previous: plan.previous }
      : {}),
  }));
}

/**
 * Creates `<runs-dir>/<YYYY-MM-DD>-<slug>/` from the installed templates,
 * sets its markers, and writes the pointer in every repository. Everything
 * that can refuse is checked before the directory is created; a failure after
 * that removes the directory and the pointers written by this call.
 */
export function runNew(options: RunNewOptions): RunNewResult {
  if (!SLUG.test(options.slug)) {
    throw new RunCommandError(
      `invalid run slug ${JSON.stringify(options.slug)}: use 1 to 100 letters, digits, '.', '_' or '-', starting with a letter or digit`,
      2,
    );
  }
  const mode = parseMode(options.mode);
  const outward = parseOutwardOption(options.outward);
  if (options.noRepo && options.repos.length > 0) {
    throw new RunCommandError(
      "--no-repo creates a run that binds no repository; it cannot be combined with --repo",
      2,
    );
  }
  if (options.noRepo && outward.length > 0) {
    throw new RunCommandError(
      "--no-repo cannot be combined with an --outward class: a run that binds no repository has no task branch to push or to open a pull request from",
      2,
    );
  }
  if (options.noRepo && mode === "batch") {
    throw new RunCommandError(
      "--no-repo cannot be combined with --mode batch: batch implementers work in worktrees of a repository",
      2,
    );
  }

  const templates = join(options.cwd, TEMPLATES_REL);
  // Before the listing: every regular file found there is copied into the run,
  // so a link at or above the directory would copy files from outside.
  const targetFs = new TargetFs(options.cwd);
  targetFs.assertSafe(templates);
  let templateNames: string[];
  try {
    templateNames = readdirSync(templates).filter((name) =>
      lstatSync(join(templates, name)).isFile(),
    );
  } catch {
    templateNames = [];
  }
  const missing = RUN_FILES.filter((name) => !templateNames.includes(name));
  if (missing.length > 0) {
    throw new RunCommandError(
      `no installed run templates in ${templates} (missing ${missing.join(", ")}); install the kit in this directory with orchestrator-workflow init, or restore the templates with orchestrator-workflow apply`,
    );
  }

  const fromCwd = options.noRepo ? [] : [options.cwd];
  const repoArgs = options.repos.length > 0 ? options.repos : fromCwd;
  const outsideHint =
    options.repos.length > 0
      ? ""
      : "; name the repository the run changes with --repo <path>, or pass --no-repo for a run that changes none";
  const repos: BoundRepo[] = [];
  for (const arg of repoArgs) {
    const repo = resolveRepo(resolve(options.cwd, arg), outsideHint);
    const same = repos.find((r) => r.root === repo.root);
    if (same !== undefined) continue;
    const clash = repos.find((r) => r.key === repo.key);
    if (clash !== undefined) {
      throw new RunCommandError(
        `${clash.root} and ${repo.root} share the marker key ${repo.key}; bind one of them to a separate run`,
      );
    }
    repos.push(repo);
  }

  const runsDirArg = resolve(
    options.cwd,
    options.runsDir ?? join(".ai", "runs"),
  );
  const runsDirStat = lstatOrUndefined(runsDirArg);
  if (runsDirStat !== undefined && !runsDirStat.isDirectory()) {
    throw new RunCommandError(`${runsDirArg} is not a directory`);
  }
  // The real path the pointers will name. For a runs directory that does not
  // exist yet, the real path of its nearest existing ancestor plus the rest.
  const runDir = join(
    realOrPlanned(runsDirArg),
    `${localDate(options.now)}-${options.slug}`,
  );
  if (lstatOrUndefined(runDir) !== undefined) {
    throw new RunCommandError(
      `${runDir} already exists; choose another slug, or bind a repository to that run with orchestrator-workflow run bind`,
    );
  }

  const goal = fillGoalTemplate(
    targetFs.readText(join(templates, GOAL_FILE)),
    repos,
    mode,
    outward,
  );
  const keyed = Object.fromEntries(repos.map((r) => [r.key, r.head]));
  const base = repos[0]?.head ?? NO_REPO_BASE;
  verifyGoal(goal, { unkeyed: base, keyed, mode, outward });

  const plans = planAll(repos, runDir, options.force);

  const createdDirs = missingDirs(runsDirArg);
  mkdirSync(runsDirArg, { recursive: true });
  try {
    mkdirSync(runDir);
  } catch (error) {
    removeEmptyDirs(createdDirs);
    throw new RunCommandError(`cannot create ${runDir}: ${message(error)}`);
  }
  try {
    if (realpathSync(runDir) !== runDir) {
      throw new RunCommandError(
        `${runDir} does not resolve to itself after it was created; removed it`,
      );
    }
    for (const name of templateNames) {
      copyFileSync(join(templates, name), join(runDir, name));
    }
    writeFileSync(join(runDir, GOAL_FILE), goal);
    const check = checkRun(runDir);
    if (check.findings.length > 0 || check.warnings.length > 0) {
      throw new RunCommandError(
        `the new run does not pass run check: ${[...check.findings, ...check.warnings].map((i) => `${i.file}: ${i.message}`).join("; ")}`,
      );
    }
    writeAll(plans, runDir);
  } catch (error) {
    rmSync(runDir, { recursive: true, force: true });
    removeEmptyDirs(createdDirs);
    throw error;
  }
  return { runDir, repos, mode, outward, pointers: outcomes(plans) };
}

/** Removes the directories this call created, innermost first, while they are empty. */
function removeEmptyDirs(created: readonly string[]): void {
  for (const dir of [...created].reverse()) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function realOrPlanned(path: string): string {
  const rest: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync(current), ...rest);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

/** The run a `bind` or `close` without an explicit directory works on: the cwd pointer's. */
function runFromPointer(cwd: string): string {
  const read = readRunPointer(cwd);
  if (read.status === "missing") {
    throw new RunCommandError(
      `no run directory given and no ${POINTER_REL} pointer in ${cwd}`,
      2,
    );
  }
  if (read.status === "invalid") {
    throw new RunCommandError(`the pointer ${read.file} ${read.reason}`, 2);
  }
  return read.runDir;
}

// The rule of grounding-mcp's completeness reader
// (packages/grounding-mcp/src/ow-run-completeness.ts, `selectRunBase`) for a
// run without a repository. It reads every line of 00-goal.md, those in fences
// and comments included. A value is `none` when its first word is, in any case,
// with whatever is neither letter nor digit skipped before the word and ending
// it. A keyed marker counts only as a whole line; a line that starts with the
// unkeyed marker comment counts with every `run-base = <value>` on it.
const READER_NONE = /^[^\p{L}\p{N}]*none(?![\p{L}\p{N}])/iu;
const READER_UNKEYED_LINE =
  /^\s*<!--\s*solution-acceptance:\s*run-base\s*=\s*(\S+)/;
const READER_KEYED_LINE =
  /^\s*<!--\s*solution-acceptance:\s*run-base\[[^\]\n]+\]\s*=\s*(?!-->)(\S+)\s*-->\s*$/;
const READER_UNKEYED_VALUES = /run-base\s*=\s*(?=(\S+))/g;
/** A line that is one HTML comment, opened and closed on it. */
const ONE_COMMENT = /^<!--(?:(?!-->).)*-->$/;

/**
 * The 1-based numbers of the lines of `text` by which that reader takes the
 * run as one without a repository. A keyed `none` counts whatever its key.
 */
function noRepositoryLines(text: string): number[] {
  return text.split(/\r?\n/).flatMap((line, index) => {
    const keyed = READER_KEYED_LINE.exec(line);
    let values: string[] = [];
    if (keyed !== null) values = [keyed[1]];
    else if (READER_UNKEYED_LINE.test(line)) {
      values = Array.from(line.matchAll(READER_UNKEYED_VALUES), (m) => m[1]);
    }
    return values.some((v) => READER_NONE.test(v)) ? [index + 1] : [];
  });
}

export interface RunBindOptions {
  repo: string;
  run?: string;
  force: boolean;
  cwd: string;
}

export interface RunBindResult {
  runDir: string;
  repo: BoundRepo;
  pointer: PointerOutcome;
  /** The unkeyed run-base said `none` and is now the repository's HEAD. */
  replacedNone: boolean;
}

/**
 * Adds `run-base[<key>]` for one repository to an existing run (after the
 * run-base lines) and writes that repository's pointer. When the only unkeyed
 * run-base marker says `none`, plain or in another form grounding-mcp's
 * completeness reader takes as `none`, and its line is one HTML comment that
 * names `run-base` once, the repository's HEAD replaces that line. Exit 1 when
 * the run has a marker for the key, is a `none` run with other run-base text
 * beside `none`, or would keep a line by which that reader takes it as `none`.
 */
export function runBind(options: RunBindOptions): RunBindResult {
  let runDir: string;
  if (options.run !== undefined) {
    const given = resolve(options.cwd, options.run);
    try {
      runDir = realpathSync(given);
    } catch {
      throw new RunCommandError(`${given} does not exist`);
    }
    if (!statSync(runDir).isDirectory()) {
      throw new RunCommandError(`${runDir} is not a directory`);
    }
  } else {
    runDir = runFromPointer(options.cwd);
  }
  const goalPath = join(runDir, GOAL_FILE);
  const goalStat = lstatOrUndefined(goalPath);
  if (goalStat === undefined || !goalStat.isFile()) {
    throw new RunCommandError(`${goalPath} is missing or not a regular file`);
  }
  const repo = resolveRepo(resolve(options.cwd, options.repo));
  const text = readTextBounded(goalPath, { noFollow: true });
  const before = parseGoalMarkers(text);
  const lines = text.split("\n");
  const candidates = markerLines(text);
  const own = candidates.filter((line) => READER_UNKEYED_LINE.test(line.text));
  // The whole line is rewritten: with anything else on it, or its comment
  // closed further down, that would drop text or turn hidden markers into live
  // ones. Such a line stays and the read-back check refuses it.
  const none =
    own.length === 1 &&
    READER_NONE.test(READER_UNKEYED_LINE.exec(own[0].text)![1]) &&
    ONE_COMMENT.test(own[0].text) &&
    own[0].text.split("run-base").length === 2
      ? own[0]
      : undefined;
  // Written plain first, so every form of `none` meets the refusal below.
  if (none !== undefined) {
    setLine(lines, none.number - 1, unkeyedLine(NO_REPO_BASE));
  }
  // Replacing `none` would end the finding and keep what it reported.
  const beside = parseGoalMarkers(lines.join("\n")).issues.find(
    (i) => i.code === "run-base-none-value",
  );
  if (beside !== undefined) {
    throw new RunCommandError(`${goalPath}: ${beside.message}`);
  }
  const prefix = `<!-- solution-acceptance: run-base[${repo.key}]`;
  if (candidates.some((line) => line.text.startsWith(prefix))) {
    throw new RunCommandError(
      `${goalPath} already has a run-base[${repo.key}] marker; a repository is bound once per run`,
    );
  }
  const runBaseLines = candidates.filter((line) =>
    ANY_RUN_BASE.test(line.text),
  );
  const unkeyed = runBaseLines.find(
    (line) => !line.text.startsWith("<!-- solution-acceptance: run-base["),
  );
  if (unkeyed === undefined) {
    throw new RunCommandError(
      `${goalPath} has no unkeyed run-base marker to bind after`,
    );
  }
  // After the unkeyed line and the run-base lines that directly follow it.
  let insertAt = unkeyed.number;
  const numbers = new Set(runBaseLines.map((line) => line.number));
  while (numbers.has(insertAt + 1)) insertAt += 1;
  // Left in place, `none` would stand beside a keyed value that binds.
  if (none !== undefined) {
    setLine(lines, none.number - 1, unkeyedLine(repo.head));
  }
  lines.splice(insertAt, 0, keyedLine(repo.key, repo.head));
  const updated = lines.join("\n");
  const after = parseGoalMarkers(updated);
  const findingCount = (m: typeof before) =>
    m.issues.filter((i) => i.severity === "finding").length;
  // No bind may leave such a line. The numbers are those of the file as it
  // is, without the line added at `insertAt`.
  const stillNone = noRepositoryLines(updated).map((n) =>
    n > insertAt ? n - 1 : n,
  );
  if (stillNone.length > 0) {
    throw new RunCommandError(
      `${goalPath}: cannot bind, grounding-mcp's completeness reader would still take the run as one without a repository (run-base none) by these lines: ${stillNone.join(", ")}. Remove or reword them, those in a code fence or comment too, then bind again`,
    );
  }
  if (
    after.runBase.keyed[repo.key] !== repo.head ||
    findingCount(after) > findingCount(before)
  ) {
    throw new RunCommandError(
      `adding run-base[${repo.key}] to ${goalPath} would not read back as a valid marker`,
    );
  }
  const plan = planPointer(repo.root, runDir, options.force);
  writeFileSync(goalPath, updated);
  try {
    writePointer(plan, runDir);
  } catch (error) {
    writeFileSync(goalPath, text);
    throw error;
  }
  const replacedNone = none !== undefined;
  return { runDir, repo, pointer: outcomes([plan])[0], replacedNone };
}

export interface RunCloseOptions {
  run?: string;
  repos: readonly string[];
  cwd: string;
}

export interface RunCloseResult {
  runDir: string;
  removed: string[];
  /** The directories whose `.ai/run` pointer `close` looked at, each once. */
  checked: string[];
  kept: Array<{ file: string; reason: string }>;
}

/**
 * The directories whose pointers `close` looks at for keyed markers: the
 * directory named by the key under the workspace that holds the run
 * (`<root>/.ai/runs/<run>` gives `<root>/<key>` and `<root>/<dir>/<key>`)
 * and beside the current directory.
 */
function keyedCandidates(runDir: string, cwd: string): string[] {
  let text: string;
  try {
    text = readTextBounded(join(runDir, GOAL_FILE));
  } catch (error) {
    // Its keyed markers may name pointers that would stay behind unmentioned.
    if (error instanceof FileTooLargeError) {
      throw new RunCommandError(`${error.message}; no pointer was removed`);
    }
    return [];
  }
  const keys = Object.keys(parseGoalMarkers(text).runBase.keyed);
  if (keys.length === 0) return [];
  // Beside the current directory: `<parent>/<key>` only.
  const out = keys.map((key) => join(dirname(cwd), key));
  // In the workspace that holds `.ai/runs/<run>`: `<root>/<key>` and one
  // level down, `<root>/<dir>/<key>` (a worktree folder).
  const parts = runDir.split(sep);
  if (parts.length >= 4 && parts.at(-3) === ".ai" && parts.at(-2) === "runs") {
    const root = parts.slice(0, -3).join(sep) || sep;
    let children: string[] = [];
    try {
      children = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      children = [];
    }
    for (const key of keys) {
      out.push(join(root, key));
      for (const child of children) out.push(join(root, child, key));
    }
  }
  return out;
}

/**
 * Removes every `.ai/run` pointer whose first non-empty line names the run, in
 * the `--repo` directories, the current directory and the repositories its
 * keyed run-base markers name (when `00-goal.md` can still be read). Matching
 * compares the pointer text only, so it works after the run directory is gone.
 */
export function runClose(options: RunCloseOptions): RunCloseResult {
  let runDir: string;
  if (options.run !== undefined) {
    runDir = resolve(options.cwd, options.run);
  } else {
    const read = readRunPointer(options.cwd);
    if (read.status === "missing") {
      throw new RunCommandError(
        `no run directory given and no ${POINTER_REL} pointer in ${options.cwd}`,
        2,
      );
    }
    if (read.status === "ok") runDir = read.runDir;
    else {
      // A pointer to a deleted run is invalid for the strict reader; close
      // still takes its first line when that is an absolute path.
      const line = readPointerLine(options.cwd);
      if (line?.target === undefined || !isAbsolute(line.target)) {
        throw new RunCommandError(`the pointer ${read.file} ${read.reason}`, 2);
      }
      runDir = line.target;
    }
  }
  const targets = new Set<string>([runDir, realOrPlanned(runDir)]);
  const dirs = [
    ...options.repos.map((repo) => resolve(options.cwd, repo)),
    options.cwd,
    ...keyedCandidates(runDir, options.cwd),
  ];
  const seen = new Set<string>();
  const removed: string[] = [];
  const checked: string[] = [];
  const kept: Array<{ file: string; reason: string }> = [];
  for (const dir of dirs) {
    let key: string;
    try {
      key = realpathSync(dir);
    } catch {
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    checked.push(dir);
    const outcome = removePointerIfMatches(dir, targets);
    if (outcome === null) continue;
    if ("removed" in outcome) removed.push(outcome.removed);
    else kept.push({ file: outcome.kept, reason: outcome.reason });
  }
  return { runDir, removed, checked, kept };
}
