/**
 * Reader for the run markers in a run's `00-goal.md`, with one documented
 * grammar. `orchestrator-workflow run check` is its caller.
 *
 * The grammar is strict (where it differs from the other readers, the
 * differences are listed below): every marker is one whole line
 * (surrounding whitespace and a trailing carriage return aside), written with
 * the exact spacing below, and a line that looks like a marker but deviates is
 * a finding, never silently read as a default.
 *
 * ```text
 * <!-- solution-acceptance: run-base = TODO | none | <40 lower-case hex> --> exactly one
 * <!-- solution-acceptance: run-base[<repo>] = <40 lower-case hex> -->      none or more, one per repo
 * <!-- solution-acceptance: mode = single | delegated | batch -->           exactly one
 * <!-- outward: classes = none | push-branch | open-pr | push-branch, open-pr -->   exactly one
 * <!-- spec: ref = none -->                                                 at most one
 * <!-- spec: ref = <spec-dir>@<7-40 hex>, digest = sha256:<64 hex> -->      at most one
 * ```
 *
 * A keyed marker whose key has the placeholder shape `<...>` (the example line
 * the template ships) is ignored. Lines inside fenced code blocks and lines
 * that start inside a multi-line HTML comment are not markers.
 *
 * `run-base = none` marks a run that binds no repository (`run new
 * --no-repo`). Beside it two things are findings, in a fence or a comment too,
 * because grounding-mcp's completeness reader reads the whole file and would
 * bind a repository by them: every line with the shape of a keyed marker, and
 * every other `solution-acceptance: run-base = <value>` text, also inside a
 * line, in inline code or across lines.
 *
 * Deviations from the other readers, on purpose. Stricter here: a missing or
 * unrecognised `mode`, a malformed or unknown `outward` value and a malformed
 * `spec` line are findings, where the kit text lets a consumer fall back to a
 * default; another reader may ignore unknown tokens, this one reports them (a
 * candidate is `outward` at a word boundary); grounding-mcp's
 * solution-verdict.ts accepts 7 to 40 hex of either case for the unkeyed
 * run-base, this one only 40 lower-case (beside `TODO` and `none`).
 * grounding-mcp's completeness reader takes a value whose first word is `none`
 * as a run without a repository and blocks it, so a `none` run without a
 * finding here never accepts a repository change; it takes other forms than
 * the plain one too (`NONE`, a remark behind the word), findings here.
 * Looser here:
 * a reader that scans the whole file counts run-base values inside fences and
 * HTML comments, this one skips them (except beside `none`); grounding-mcp's
 * completeness reader blocks a near-miss run-base line (a list bullet, another
 * letter case, extra dashes) as malformed, this one does not read such a line
 * as a marker at all.
 */

export const RUN_MODES = ["single", "delegated", "batch"] as const;
export type RunMode = (typeof RUN_MODES)[number];

/** The unkeyed run-base of a run that binds no repository. */
export const NO_REPO_BASE = "none";

/** The only outward classes a run marker may grant. */
export const GRANTABLE_OUTWARD_CLASSES = ["push-branch", "open-pr"] as const;

/** The seven run files of the templates, in order. */
export const RUN_FILES = [
  "00-goal.md",
  "01-plan.md",
  "02-tasks.md",
  "03-decisions.md",
  "04-implementation-summary.md",
  "05-review-findings.md",
  "06-handoff.md",
] as const;

const SINGLE_RUN_FILES: readonly string[] = [
  "00-goal.md",
  "03-decisions.md",
  "04-implementation-summary.md",
  "05-review-findings.md",
  "06-handoff.md",
];

/**
 * The run files a mode requires. `single` leaves the plan and the task list
 * optional; `delegated`, `batch` and a run whose mode marker is unusable need
 * all seven.
 */
export function requiredRunFiles(mode: RunMode | null): readonly string[] {
  return mode === "single" ? SINGLE_RUN_FILES : RUN_FILES;
}

export type IssueSeverity = "finding" | "warning";

export interface MarkerIssue {
  severity: IssueSeverity;
  /** Stable identifier of the problem, for JSON consumers. */
  code: string;
  /** `run-base`, `run-base[<repo>]`, `mode`, `outward` or `spec`. */
  marker: string;
  /** 1-based line in the file, or null when the problem is a missing line. */
  line: number | null;
  message: string;
}

export interface SourceLine {
  /** 1-based line number. */
  number: number;
  /** The line without surrounding whitespace and carriage return. */
  text: string;
}

interface Parsed<T> {
  value: T;
  issues: MarkerIssue[];
}

// A fence opens after at most three spaces and an optional list marker.
const FENCE_OPEN = /^ {0,3}(?:(?:[-*+]|[0-9]{1,9}[.)]) +)?(`{3,}|~{3,})/;

/**
 * The lines of `text` that can carry a marker: not inside a fenced code block
 * (closed only by a line of at most three spaces and the same character at
 * least as long as the opening fence; an unclosed fence runs to the end), and
 * not starting inside an HTML comment (an unclosed one runs to the end).
 * Lines are split on `\n` only.
 */
export function markerLines(text: string): SourceLine[] {
  const out: SourceLine[] = [];
  let fence: { char: string; length: number } | null = null;
  let inComment = false;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (fence !== null) {
      const close = new RegExp(
        `^ {0,3}${fence.char}{${fence.length},}[ \\t]*\\r?$`,
      );
      if (close.test(line)) fence = null;
      continue;
    }
    if (!inComment) {
      const opener = FENCE_OPEN.exec(line);
      if (opener !== null) {
        fence = { char: opener[1][0], length: opener[1].length };
        continue;
      }
    }
    const startedInComment = inComment;
    let rest = line;
    while (rest.length > 0) {
      if (inComment) {
        const end = rest.indexOf("-->");
        if (end < 0) rest = "";
        else {
          rest = rest.slice(end + 3);
          inComment = false;
        }
      } else {
        const start = rest.indexOf("<!--");
        if (start < 0) rest = "";
        else {
          rest = rest.slice(start + 4);
          inComment = true;
        }
      }
    }
    if (!startedInComment) {
      out.push({ number: index + 1, text: line.trim() });
    }
  }
  return out;
}

function issue(
  severity: IssueSeverity,
  code: string,
  marker: string,
  line: number | null,
  message: string,
): MarkerIssue {
  return { severity, code, marker, line, message };
}

const RUN_BASE_CANDIDATE = /^<!--\s*solution-acceptance:\s*run-base(?![\w-])/;
const KEYED_CANDIDATE = /^<!--\s*solution-acceptance:\s*run-base\[/;
const RUN_BASE_LINE =
  /^<!-- solution-acceptance: run-base = (TODO|none|[0-9a-f]{40}) -->$/;
const KEYED_LINE =
  /^<!-- solution-acceptance: run-base\[([^\s[\]]+)\] = (\S+) -->$/;
const SHA = /^[0-9a-f]{40}$/;
const PLACEHOLDER_KEY = /^<[^<>]*>$/;
// grounding-mcp's completeness reader takes the first match of this pattern
// anywhere in the file: inside a line, a fence, a comment, or across lines.
const UNKEYED_VALUE = /solution-acceptance:\s*run-base\s*=\s*\S+/g;

export interface RunBase {
  /** `TODO`, `none`, a 40-hex sha, or null when no valid single marker exists. */
  value: string | null;
  /** The valid keyed markers: repository key to sha. */
  keyed: Record<string, string>;
}

/** A keyed line whose key is the template's `<...>` placeholder. */
function isPlaceholderLine(text: string): boolean {
  const match = KEYED_LINE.exec(text);
  return match !== null && PLACEHOLDER_KEY.test(match[1]);
}

/** The lines on which an unkeyed run-base value starts, quoted ones included. */
function unkeyedValueLines(everyLine: readonly SourceLine[]): SourceLine[] {
  const text = everyLine.map((line) => line.text).join("\n");
  return Array.from(
    text.matchAll(UNKEYED_VALUE),
    (match) => everyLine[text.slice(0, match.index).split("\n").length - 1],
  );
}

/**
 * The unkeyed and the keyed run-base markers. `lines` are the marker lines,
 * `everyLine` all lines of the file, quoted ones included.
 */
export function parseRunBase(
  lines: readonly SourceLine[],
  everyLine: readonly SourceLine[],
): Parsed<RunBase> {
  const issues: MarkerIssue[] = [];
  const unkeyed = lines.filter(
    (line) =>
      RUN_BASE_CANDIDATE.test(line.text) && !KEYED_CANDIDATE.test(line.text),
  );
  const keyedLines = lines.filter((line) => KEYED_CANDIDATE.test(line.text));

  let value: string | null = null;
  if (unkeyed.length === 0) {
    issues.push(
      issue(
        "finding",
        "run-base-missing",
        "run-base",
        null,
        "no `<!-- solution-acceptance: run-base = <sha, TODO or none> -->` marker; exactly one is required",
      ),
    );
  } else if (unkeyed.length > 1) {
    issues.push(
      issue(
        "finding",
        "run-base-duplicate",
        "run-base",
        unkeyed[1].number,
        `${unkeyed.length} unkeyed run-base markers (lines ${unkeyed.map((l) => l.number).join(", ")}); exactly one is allowed`,
      ),
    );
  }
  for (const line of unkeyed) {
    const match = RUN_BASE_LINE.exec(line.text);
    if (match === null) {
      issues.push(
        issue(
          "finding",
          "run-base-malformed",
          "run-base",
          line.number,
          "run-base marker is not `<!-- solution-acceptance: run-base = TODO -->`, `... = none -->` or `... = <40 lower-case hex> -->`",
        ),
      );
    } else if (unkeyed.length === 1) {
      value = match[1];
      if (match[1] === "TODO") {
        issues.push(
          issue(
            "warning",
            "run-base-todo",
            "run-base",
            line.number,
            "run-base is still TODO; record the pre-change HEAD before the first implementation commit",
          ),
        );
      }
    }
  }

  const keyed: Record<string, string> = {};
  const seen = new Map<string, number>();
  for (const line of keyedLines) {
    const match = KEYED_LINE.exec(line.text);
    if (match === null) {
      issues.push(
        issue(
          "finding",
          "run-base-keyed-malformed",
          "run-base[<repo>]",
          line.number,
          "keyed run-base marker is not `<!-- solution-acceptance: run-base[<repo>] = <40 lower-case hex> -->`",
        ),
      );
      continue;
    }
    const [, key, sha] = match;
    if (PLACEHOLDER_KEY.test(key)) continue;
    const marker = `run-base[${key}]`;
    const first = seen.get(key);
    if (first !== undefined) {
      issues.push(
        issue(
          "finding",
          "run-base-keyed-duplicate",
          marker,
          line.number,
          `a second ${marker} marker (first on line ${first}); exactly one per repository is allowed`,
        ),
      );
      continue;
    }
    seen.set(key, line.number);
    if (!SHA.test(sha)) {
      issues.push(
        issue(
          "finding",
          "run-base-keyed-sha",
          marker,
          line.number,
          `${marker} is not 40 lower-case hex characters`,
        ),
      );
      continue;
    }
    keyed[key] = sha;
  }

  const noneMarkers = new Set(
    unkeyed
      .filter((line) => RUN_BASE_LINE.exec(line.text)?.[1] === NO_REPO_BASE)
      .map((line) => line.number),
  );
  const bindsNothing = unkeyed.some((line) => noneMarkers.has(line.number));
  const beside = bindsNothing
    ? [
        ...everyLine.filter(
          (line) =>
            KEYED_CANDIDATE.test(line.text) && !isPlaceholderLine(line.text),
        ),
        ...unkeyedValueLines(everyLine).filter(
          (line) => !noneMarkers.has(line.number),
        ),
      ]
    : [];
  if (beside.length > 0) {
    const numbers = [...new Set(beside.map((line) => line.number))].sort(
      (a, b) => a - b,
    );
    issues.push(
      issue(
        "finding",
        "run-base-none-value",
        "run-base",
        numbers[0],
        `run-base is none (the run binds no repository) but keyed run-base lines or further unkeyed run-base values stand beside it (lines ${numbers.join(", ")}); grounding-mcp's completeness reader can take one as a binding. Remove or reword them, those in a code fence, comment or inline code too`,
      ),
    );
  }
  return { value: { value, keyed }, issues };
}

const MODE_CANDIDATE = /^<!--\s*solution-acceptance:\s*mode(?![\w-])/;
const MODE_LINE = /^<!-- solution-acceptance: mode = (\S+) -->$/;

/** The run mode marker; null when it is missing, repeated or not a mode. */
export function parseMode(
  lines: readonly SourceLine[],
): Parsed<RunMode | null> {
  const issues: MarkerIssue[] = [];
  const found = lines.filter((line) => MODE_CANDIDATE.test(line.text));
  if (found.length === 0) {
    issues.push(
      issue(
        "finding",
        "mode-missing",
        "mode",
        null,
        "no `<!-- solution-acceptance: mode = <single|delegated|batch> -->` marker; exactly one is required",
      ),
    );
    return { value: null, issues };
  }
  if (found.length > 1) {
    issues.push(
      issue(
        "finding",
        "mode-duplicate",
        "mode",
        found[1].number,
        `${found.length} mode markers (lines ${found.map((l) => l.number).join(", ")}); exactly one is allowed`,
      ),
    );
    return { value: null, issues };
  }
  const match = MODE_LINE.exec(found[0].text);
  if (match === null) {
    issues.push(
      issue(
        "finding",
        "mode-malformed",
        "mode",
        found[0].number,
        "mode marker is not `<!-- solution-acceptance: mode = <single|delegated|batch> -->`",
      ),
    );
    return { value: null, issues };
  }
  if (!(RUN_MODES as readonly string[]).includes(match[1])) {
    issues.push(
      issue(
        "finding",
        "mode-unknown",
        "mode",
        found[0].number,
        `mode value is not one of ${RUN_MODES.join(", ")}`,
      ),
    );
    return { value: null, issues };
  }
  return { value: match[1] as RunMode, issues };
}

const OUTWARD_CANDIDATE = /^<!--\s*outward\b/;
const OUTWARD_LINE = /^<!-- outward: classes = (.*) -->$/;

/**
 * The outward marker: the granted classes (empty for `none`), or null when
 * the marker is missing, repeated or has a bad value.
 */
export function parseOutward(
  lines: readonly SourceLine[],
): Parsed<string[] | null> {
  const issues: MarkerIssue[] = [];
  const found = lines.filter((line) => OUTWARD_CANDIDATE.test(line.text));
  if (found.length !== 1) {
    issues.push(
      issue(
        "finding",
        found.length === 0 ? "outward-missing" : "outward-duplicate",
        "outward",
        found.length === 0 ? null : found[1].number,
        found.length === 0
          ? "no `<!-- outward: classes = <none or classes> -->` marker; exactly one is required"
          : `${found.length} outward markers (lines ${found.map((l) => l.number).join(", ")}); exactly one is allowed`,
      ),
    );
    return { value: null, issues };
  }
  const [line] = found;
  const match = OUTWARD_LINE.exec(line.text);
  if (match === null) {
    issues.push(
      issue(
        "finding",
        "outward-malformed",
        "outward",
        line.number,
        "outward marker is not `<!-- outward: classes = <none or classes> -->`",
      ),
    );
    return { value: null, issues };
  }
  const tokens = match[1].split(",").map((token) => token.trim());
  const before = issues.length;
  if (tokens.some((token) => token === "")) {
    issues.push(
      issue(
        "finding",
        "outward-empty-token",
        "outward",
        line.number,
        "outward value has an empty entry (empty value, leading, trailing or doubled comma)",
      ),
    );
  }
  const named = tokens.filter((token) => token !== "");
  if (named.includes("none") && tokens.length > 1) {
    issues.push(
      issue(
        "finding",
        "outward-none-mixed",
        "outward",
        line.number,
        "`none` must stand alone; it cannot be combined with other entries",
      ),
    );
  }
  for (const token of named) {
    if (
      token !== "none" &&
      !(GRANTABLE_OUTWARD_CLASSES as readonly string[]).includes(token)
    ) {
      issues.push(
        issue(
          "finding",
          "outward-unknown-token",
          "outward",
          line.number,
          `unknown outward class ${JSON.stringify(token)}; the grantable classes are ${GRANTABLE_OUTWARD_CLASSES.join(", ")}`,
        ),
      );
    }
  }
  if (issues.length > before) return { value: null, issues };
  return { value: named[0] === "none" ? [] : named, issues };
}

const SPEC_CANDIDATE = /^<!--\s*spec(?![\w-])/;
const SPEC_LINE = /^<!-- spec: ref = (.*) -->$/;
const SPEC_BOUND =
  /^([^\s,@]+)@([0-9a-f]{7,40}), digest = (sha256:[0-9a-f]{64})$/;

const SPEC_ADVISORY_LINE = /^<!-- spec: advisory = (.*) -->$/;
const SPEC_ADVISORY = /^([^\s,@]+)@([0-9a-f]{7,40})$/;

export type SpecBinding =
  | { bound: false; advisory?: { dir: string; commit: string } }
  | { bound: true; dir: string; commit: string; digest: string };

/** The spec marker; null when it is repeated or malformed. */
export function parseSpec(
  lines: readonly SourceLine[],
): Parsed<SpecBinding | null> {
  const issues: MarkerIssue[] = [];
  const found = lines.filter((line) => SPEC_CANDIDATE.test(line.text));
  if (found.length === 0) return { value: { bound: false }, issues };
  if (found.length > 1) {
    issues.push(
      issue(
        "finding",
        "spec-duplicate",
        "spec",
        found[1].number,
        `${found.length} spec markers (lines ${found.map((l) => l.number).join(", ")}); at most one is allowed`,
      ),
    );
    return { value: null, issues };
  }
  const [line] = found;
  const match = SPEC_LINE.exec(line.text);
  if (match !== null && match[1] === "none") {
    return { value: { bound: false }, issues };
  }
  const advisoryMatch = SPEC_ADVISORY_LINE.exec(line.text);
  const advisory =
    advisoryMatch === null ? null : SPEC_ADVISORY.exec(advisoryMatch[1]);
  if (advisory !== null) {
    return {
      value: {
        bound: false,
        advisory: { dir: advisory[1], commit: advisory[2] },
      },
      issues,
    };
  }
  const bound = match === null ? null : SPEC_BOUND.exec(match[1]);
  if (bound === null) {
    issues.push(
      issue(
        "finding",
        "spec-malformed",
        "spec",
        line.number,
        "spec marker is none of `<!-- spec: ref = none -->`, `<!-- spec: ref = <spec-dir>@<7-40 lower-case hex>, digest = sha256:<64 lower-case hex> -->` and `<!-- spec: advisory = <spec-dir>@<7-40 lower-case hex> -->`",
      ),
    );
    return { value: null, issues };
  }
  return {
    value: { bound: true, dir: bound[1], commit: bound[2], digest: bound[3] },
    issues,
  };
}

export interface GoalMarkers {
  runBase: RunBase;
  mode: RunMode | null;
  /** Granted outward classes; null when the marker is unusable. */
  outward: string[] | null;
  spec: SpecBinding | null;
  issues: MarkerIssue[];
}

/** Reads every run marker of a `00-goal.md` text. */
export function parseGoalMarkers(text: string): GoalMarkers {
  const lines = markerLines(text);
  const everyLine = text
    .split("\n")
    .map((line, index) => ({ number: index + 1, text: line.trim() }));
  const runBase = parseRunBase(lines, everyLine);
  const mode = parseMode(lines);
  const outward = parseOutward(lines);
  const spec = parseSpec(lines);
  return {
    runBase: runBase.value,
    mode: mode.value,
    outward: outward.value,
    spec: spec.value,
    issues: [
      ...runBase.issues,
      ...mode.issues,
      ...outward.issues,
      ...spec.issues,
    ],
  };
}
