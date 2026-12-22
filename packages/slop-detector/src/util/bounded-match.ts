// Time-bounded matching for the regular expressions and globs a config hands
// to the packs.
//
// The engine and every rule are synchronous, so a pattern that backtracks
// without bound would stall the whole scan (CLI, MCP server and action alike),
// and a config can be loaded from a file inside the scanned tree. The
// structural check in `regex-safety.ts` refuses the common shapes at load
// time; this module is the runtime bound behind it. Every run of a config
// pattern against text goes through one of the functions below, which run the
// match inside a reused `vm` context under `runParseBounded` (a
// `runInContext({ timeout })` whose bound is read as processor time):
//
//   - one `vm.Script` per call shape (`TEST_EACH`, `EXEC_ALL`), compiled once;
//     the patterns and the inputs reach it as context values, never
//     concatenated into script source,
//   - the engine stays synchronous: the timeout interrupts a running regular
//     expression on the same thread, no worker,
//   - one call covers a batch (several patterns, several inputs up to
//     `CHUNK_CHARS` characters), because every call with a timeout starts a
//     watchdog thread and costs about 150 microseconds. When a batch runs out
//     of time, each pattern in it is run alone to find the over-bound one.
//
// A pattern that does not finish within its bound (`MATCH_TIMEOUT_MS` plus one
// millisecond per `CHARS_PER_EXTRA_MS` characters of work) is over-bound. The
// timeout counts wall time, so a call that ran out of it while waiting for a
// processor is started again, by the rule and within the limits of the parse
// bound (`bounded-parse.ts`, `runParseBounded`). An over-bound pattern is
// reported once per (field, pattern) and treated as not matching from then
// on. The state lives per config object (`stateOf`), so a CLI run that checks
// several paths with one loaded config reports a pattern, and waits for it,
// once. The reports reach the caller through `runWithBoundReports`, which the
// engine's entry points wrap around a run.
//
// The glob shortcut in `util/file-kind.ts` (`isCheapGlob`) is the one place
// that runs a config pattern without the bound, for globs whose cost it can
// cap.

import vm from "node:vm";
import { runParseBounded } from "./bounded-parse.js";

/** Time one bounded call may take before a pattern in it counts as over-bound. */
export const MATCH_TIMEOUT_MS = 250;

/**
 * Every this many characters of work (inputs times patterns in one call)
 * extend the bound by one millisecond, so a legitimately large input is not
 * mistaken for a runaway pattern.
 */
const CHARS_PER_EXTRA_MS = 50_000;

/** Most input characters one bounded call receives. */
const CHUNK_CHARS = 262_144;

/** Cached compiled patterns; the cache is cleared when it grows past this. */
const PATTERN_CACHE_LIMIT = 512;

/** Longest pattern text quoted in a report. */
const REPORT_PATTERN_LIMIT = 80;

export interface BoundedPattern {
  /** Config field the pattern came from, named in the report. */
  field: string;
  /** The pattern text as configured (a regex source or a glob). */
  source: string;
  re: RegExp;
}

export interface BoundedMatch {
  /** Index into the `inputs` array the match was found in. */
  input: number;
  /** Offset of the match inside that input. */
  index: number;
  match: string;
}

interface BoundState {
  /** `field` and `source` of every pattern known to be over-bound. */
  disabled: Set<string>;
  reported: Set<string>;
  pending: string[];
  /** The entries of `pending` that name a file a parser refused. */
  pendingUnparsed: string[];
  depth: number;
}

const states = new WeakMap<object, BoundState>();

function newState(): BoundState {
  return {
    disabled: new Set(),
    reported: new Set(),
    pending: [],
    pendingUnparsed: [],
    depth: 0,
  };
}

function stateOf(config: object | undefined): BoundState {
  if (!config) return newState();
  let state = states.get(config);
  if (!state) {
    state = newState();
    states.set(config, state);
  }
  return state;
}

function keyOf(p: BoundedPattern): string {
  return `${p.field}\u0000${p.source}`;
}

const patternCache = new Map<string, BoundedPattern>();

/**
 * The pattern for a config regex: compiled once and shared, with `flags`
 * `"g"` for a scan of every match and `""` for a plain test. A source that
 * does not compile throws the `SyntaxError` of `new RegExp`, as before.
 */
export function regexPattern(
  field: string,
  source: string,
  flags: "" | "g",
): BoundedPattern {
  const key = `${flags}\u0000${field}\u0000${source}`;
  let p = patternCache.get(key);
  if (!p) {
    if (patternCache.size >= PATTERN_CACHE_LIMIT) patternCache.clear();
    p = { field, source, re: new RegExp(source, flags) };
    patternCache.set(key, p);
  }
  return p;
}

/** A pattern whose `re` the caller already compiled (a glob). */
export function compiledPattern(
  field: string,
  source: string,
  re: RegExp,
): BoundedPattern {
  return { field, source, re };
}

// ─────────────────────────── vm plumbing ───────────────────────────

// One context for every call. The scripts below are constants; the only
// inputs they read are the context values set by `runScript`.
const context = vm.createContext(Object.create(null) as object);

// For each pattern, whether it matches at least one input.
const TEST_EACH = new vm.Script(
  `(function () {
  const out = [];
  for (let p = 0; p < __res.length; p++) {
    const re = __res[p];
    let hit = false;
    for (let i = 0; i < __inputs.length && !hit; i++) {
      re.lastIndex = 0;
      hit = re.test(__inputs[i]);
    }
    out.push(hit);
  }
  return out;
})()`,
  { filename: "slop-detector-bounded-test.js" },
);

// Every match of every pattern in every input, as flat quadruples
// (pattern, input, index, text), a zero-width match stepped over the way
// `findAllRegex` steps over it.
//
// At most `__max` matches are collected per pattern, so what a caller keeps
// does not grow with the number of matches in the input.
const EXEC_ALL = new vm.Script(
  `(function () {
  const out = [];
  for (let p = 0; p < __res.length; p++) {
    const re = __res[p];
    let n = 0;
    for (let i = 0; i < __inputs.length && n < __max; i++) {
      const s = __inputs[i];
      re.lastIndex = 0;
      let m;
      while (n < __max && (m = re.exec(s)) !== null) {
        out.push(p, i, m.index, m[0]);
        n++;
        if (m.index === re.lastIndex) re.lastIndex++;
      }
    }
  }
  return out;
})()`,
  { filename: "slop-detector-bounded-exec.js" },
);

/** Thrown by `runScript` for a call that did not finish within its bound. */
class OverBoundError extends Error {}

/**
 * The processor time one call may take: the base bound plus one millisecond per
 * `CHARS_PER_EXTRA_MS` characters of work (inputs times patterns).
 */
export function boundMs(chars: number, patternCount: number): number {
  return (
    MATCH_TIMEOUT_MS + Math.ceil((chars * patternCount) / CHARS_PER_EXTRA_MS)
  );
}

function runScript(
  script: vm.Script,
  patterns: BoundedPattern[],
  inputs: readonly string[],
  max: number = Infinity,
): unknown {
  let chars = 0;
  for (const input of inputs) chars += input.length;
  const ctx = context as Record<string, unknown>;
  ctx.__res = patterns.map((p) => p.re);
  ctx.__inputs = inputs;
  ctx.__max = max;
  try {
    // An interrupted script leaves nothing behind (its results are local to
    // the call, and each input gets its `lastIndex` reset), so a new attempt
    // answers as an undisturbed first one would.
    const outcome = runParseBounded<unknown>(
      boundMs(chars, patterns.length),
      () => () => script.runInContext(context),
    );
    if (!outcome.finished) throw new OverBoundError();
    return outcome.value;
  } finally {
    ctx.__res = undefined;
    ctx.__inputs = undefined;
    ctx.__max = undefined;
  }
}

/** Splits `inputs` into runs of up to `CHUNK_CHARS` characters (an oversized input stands alone). */
function chunkInputs(inputs: readonly string[]): Array<[number, number]> {
  const chunks: Array<[number, number]> = [];
  let start = 0;
  let chars = 0;
  for (let i = 0; i < inputs.length; i++) {
    if (i > start && chars + inputs[i].length > CHUNK_CHARS) {
      chunks.push([start, i]);
      start = i;
      chars = 0;
    }
    chars += inputs[i].length;
  }
  if (start < inputs.length) chunks.push([start, inputs.length]);
  return chunks;
}

// ─────────────────────────── over-bound handling ───────────────────────────

/** A pattern quoted for a report: control characters escaped, long text cut. */
export function describePattern(source: string): string {
  const cut =
    source.length > REPORT_PATTERN_LIMIT
      ? `${source.slice(0, REPORT_PATTERN_LIMIT)}...`
      : source;
  return cut.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function overBoundMessage(p: BoundedPattern): string {
  return `${p.field} pattern "${describePattern(p.source)}" did not finish within the ${MATCH_TIMEOUT_MS} ms match bound: it is treated as not matching for the rest of this run (rewrite it without overlapping repeats or alternations, see docs/configuration.md, "Regex and glob bounds")`;
}

function markOverBound(state: BoundState, p: BoundedPattern): void {
  const key = keyOf(p);
  state.disabled.add(key);
  if (!state.reported.has(key)) {
    state.reported.add(key);
    state.pending.push(overBoundMessage(p));
  }
}

/**
 * Runs `call` over the patterns at `idx`; when the batch runs out of time,
 * runs each pattern alone to find the over-bound one(s). `call` returns one
 * result per index it was given. An over-bound pattern gets `empty`.
 */
function guarded<R>(
  state: BoundState,
  patterns: BoundedPattern[],
  idx: number[],
  call: (idx: number[]) => R[],
  empty: R,
): R[] {
  try {
    return call(idx);
  } catch (err) {
    if (!(err instanceof OverBoundError)) throw err;
    if (idx.length === 1) {
      markOverBound(state, patterns[idx[0]]);
      return [empty];
    }
    return idx.map((i) => {
      try {
        return call([i])[0];
      } catch (single) {
        if (!(single instanceof OverBoundError)) throw single;
        markOverBound(state, patterns[i]);
        return empty;
      }
    });
  }
}

function liveIndexes(state: BoundState, patterns: BoundedPattern[]): number[] {
  const idx: number[] = [];
  for (let i = 0; i < patterns.length; i++) {
    if (!state.disabled.has(keyOf(patterns[i]))) idx.push(i);
  }
  return idx;
}

// ─────────────────────────── public matching ───────────────────────────

/**
 * For each pattern, whether it matches at least one of `inputs` (the patterns
 * must not carry the `g` flag semantics: `lastIndex` is reset before every
 * test). A pattern over the bound, or already known to be, is `false`.
 */
export function testEachBounded(
  config: object | undefined,
  patterns: BoundedPattern[],
  inputs: readonly string[],
): boolean[] {
  const state = stateOf(config);
  const result = new Array<boolean>(patterns.length).fill(false);
  if (inputs.length === 0) return result;
  for (const [from, to] of chunkInputs(inputs)) {
    const slice = inputs.slice(from, to);
    const idx = liveIndexes(state, patterns).filter((i) => !result[i]);
    if (idx.length === 0) break;
    const hits = guarded<boolean>(
      state,
      patterns,
      idx,
      (ix) =>
        Array.from(
          runScript(
            TEST_EACH,
            ix.map((i) => patterns[i]),
            slice,
          ) as boolean[],
        ),
      false,
    );
    idx.forEach((patternIndex, k) => {
      if (hits[k]) result[patternIndex] = true;
    });
  }
  return result;
}

/**
 * Every match of each pattern (compiled with the `g` flag) in each of
 * `inputs`, per pattern in input order and, inside one input, in match order.
 * A pattern over the bound, or already known to be, has no matches. With
 * `maxPerPattern`, a pattern keeps its first that many matches only (the
 * rest are not collected, so memory does not grow with the match count).
 */
export function execAllBounded(
  config: object | undefined,
  patterns: BoundedPattern[],
  inputs: readonly string[],
  maxPerPattern: number = Infinity,
): BoundedMatch[][] {
  const state = stateOf(config);
  const result: BoundedMatch[][] = patterns.map(() => []);
  for (const [from, to] of chunkInputs(inputs)) {
    const slice = inputs.slice(from, to);
    const idx = liveIndexes(state, patterns).filter(
      (i) => result[i].length < maxPerPattern,
    );
    if (idx.length === 0) break;
    const found = guarded<BoundedMatch[]>(
      state,
      patterns,
      idx,
      (ix) => {
        const flat = runScript(
          EXEC_ALL,
          ix.map((i) => patterns[i]),
          slice,
          maxPerPattern,
        ) as unknown[];
        const perPattern: BoundedMatch[][] = ix.map(() => []);
        for (let k = 0; k < flat.length; k += 4) {
          perPattern[flat[k] as number].push({
            input: from + (flat[k + 1] as number),
            index: flat[k + 2] as number,
            match: flat[k + 3] as string,
          });
        }
        return perPattern;
      },
      [],
    );
    idx.forEach((patternIndex, k) => {
      for (const m of found[k]) {
        if (result[patternIndex].length >= maxPerPattern) break;
        result[patternIndex].push(m);
      }
    });
  }
  return result;
}

/**
 * One test of `re` against `input` under the bound, outside any run (config
 * validation): `"timeout"` when it did not finish in time.
 */
export function testStandalone(re: RegExp, input: string): boolean | "timeout" {
  try {
    const out = runScript(
      TEST_EACH,
      [{ field: "", source: "", re }],
      [input],
    ) as boolean[];
    return Boolean(out[0]);
  } catch (err) {
    if (err instanceof OverBoundError) return "timeout";
    throw err;
  }
}

// ─────────────────────────── run reports ───────────────────────────

/**
 * Adds the report for a file a parser refused (`util/bounded-parse.ts`) to
 * the reports of the run on `config`. Unlike a pattern, a file is reported in
 * every run that meets it, and once per run however many rules or passes
 * asked for its parse.
 */
export function reportUnparsed(config: object, message: string): void {
  const state = stateOf(config);
  if (state.pendingUnparsed.includes(message)) return;
  state.pending.push(message);
  state.pendingUnparsed.push(message);
}

/**
 * Runs `run` and returns, with its value, the reports for every pattern that
 * went over the bound while it ran on `config`, and for every file a parser
 * refused (`unparsed` lists those among `reports`). Entry points nest
 * (`checkPath` calls `checkFiles`): only the outermost call returns the
 * reports, the inner ones return none, so each reaches the caller once. A
 * pattern reported by an earlier run on the same config object is already
 * disabled and is not reported again.
 */
export function runWithBoundReports<T>(
  config: object,
  run: () => T,
): { value: T; reports: string[]; unparsed: string[] } {
  const state = stateOf(config);
  state.depth++;
  try {
    const value = run();
    state.depth--;
    if (state.depth > 0) return { value, reports: [], unparsed: [] };
    const reports = state.pending;
    const unparsed = state.pendingUnparsed;
    state.pending = [];
    state.pendingUnparsed = [];
    return { value, reports, unparsed };
  } catch (err) {
    state.depth--;
    if (state.depth === 0) {
      state.pending = [];
      state.pendingUnparsed = [];
    }
    throw err;
  }
}
