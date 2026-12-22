// Time and size bounds for the two third-party parsers the packs call on
// repository-controlled text: `yaml` (`parseDocument` for `workflow-slop`,
// `parse` for the config file and for `pnpm-workspace.yaml`; see
// `bounded-yaml.ts`) and `@typescript-eslint/parser` (for the packs that read
// a syntax tree).
//
// Both need more than linear time on crafted input (a long run of `export `
// for the TypeScript parser, of `* ` or of double quotes for `yaml`), and
// the engine and every rule are synchronous, so one such file would hold up
// the whole scan. The bound is the one `bounded-match.ts` uses for config
// patterns: the parser call runs inside `vm`'s `runInContext({ timeout })`,
// which interrupts running JavaScript on the same thread, so the public
// entries stay synchronous and need no worker.
//
// That timeout counts wall time, and on a busy machine a parse of an ordinary
// file can spend most of it waiting for a processor. So the bound is read as
// processor time: a parse that ran out of wall time without having used its
// bound in processor time is started again with more wall time, and only a
// parse that had the processor time is refused (see `runParseBounded`).
//
// A parse that does not finish in time, a parse that fails with anything but
// a syntax error, or a file over a parser's size limit, is refused with a
// `ParseRefusedError` naming the file and the reason. The
// engine turns it into an entry of `CheckSummary.overBound` (the run fails:
// CLI exit 2, an error from the `slop_check` tool, a thrown error from
// `checkText`), never into a finding: a finding could be switched off by the
// config or a disable comment of the scanned repository, and the file would
// then read as clean although no rule looked at it.
//
// An interrupted call stops wherever it was, without running the parser's own
// clean-up. What that means for the parser's module state is the caller's
// business: see `ts-ast.ts`, which discards the interrupted parser instance.

import vm from "node:vm";

/** Time every bounded parse may take, whatever the size of its input. */
export const PARSE_TIMEOUT_MS = 2000;

/**
 * Every this many characters of input extend the bound by one millisecond, so
 * a legitimately large file is not mistaken for a runaway parse. Both parsers
 * read ordinary text some ten times faster than this even before they are
 * warmed up.
 */
const CHARS_PER_EXTRA_MS = 250;

/** The time a parse of `chars` characters may take. */
export function parseBoundMs(chars: number): number {
  return PARSE_TIMEOUT_MS + Math.ceil(chars / CHARS_PER_EXTRA_MS);
}

/**
 * A file a parser was not allowed to read to the end (see the module comment).
 * The message names the file and the reason and is what the run reports.
 */
export class ParseRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseRefusedError";
  }
}

const ADVICE =
  'no rule that needs it parsed looked at it, so this run is not clean (see docs/configuration.md, "Parse bounds")';

/**
 * The refusal for a parse of `filePath` (`chars` characters, by the parser
 * named `parser`) that did not finish within its bound. `advice` replaces
 * the closing sentence for a file that is not scanned (the config file).
 */
export function parseTimeoutRefusal(
  filePath: string,
  parser: string,
  chars: number,
  advice: string = ADVICE,
): ParseRefusedError {
  return new ParseRefusedError(
    `not parsed: ${filePath}: the ${parser} parser did not finish within the ${parseBoundMs(chars)} ms parse bound for its ${chars} characters: ${advice}`,
  );
}

/**
 * The refusal for a parse of `filePath` that ended in a throw (`err`) which
 * is not the parser's verdict on the text, such as a stack overflow.
 * `advice` is as for `parseTimeoutRefusal`.
 */
export function parseFailureRefusal(
  filePath: string,
  parser: string,
  err: unknown,
  advice: string = ADVICE,
): ParseRefusedError {
  const thrown =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const why = thrown.replace(/\s+/g, " ").slice(0, 120);
  return new ParseRefusedError(
    `not parsed: ${filePath}: the ${parser} parser failed (${why}): ${advice}`,
  );
}

/**
 * The refusal for a file whose parse finished, but whose walk of the parsed
 * `parser` result (`err` is what the walk threw, such as a stack overflow in
 * a deeply nested document) did not. The message does not blame the parser
 * for it. `advice` is as for `parseTimeoutRefusal`.
 */
export function walkFailureRefusal(
  filePath: string,
  parser: string,
  err: unknown,
  advice: string = ADVICE,
): ParseRefusedError {
  const thrown =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const why = thrown.replace(/\s+/g, " ").slice(0, 120);
  return new ParseRefusedError(
    `not parsed: ${filePath}: reading the ${parser} document failed after it was parsed (${why}): ${advice}`,
  );
}

/**
 * The refusal for a file of `bytes` bytes that is over the parse size limit
 * for its kind (`kind` as in "a workflow file").
 */
export function parseSizeRefusal(
  filePath: string,
  kind: string,
  bytes: number,
  limit: number,
  limitLabel: string,
): ParseRefusedError {
  return new ParseRefusedError(
    `not parsed: ${filePath}: ${bytes} bytes is over the ${limit}-byte (${limitLabel}) parse limit for ${kind}: ${ADVICE}`,
  );
}

// One context and one constant script for every call; the function to run
// reaches the script as a context value, never as script source.
const context = vm.createContext(Object.create(null) as object);
const CALL = new vm.Script("__parse()", {
  filename: "slop-detector-bounded-parse.js",
});

function isTimeout(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
  );
}

export type BoundedParse<T> =
  { finished: true; value: T } | { finished: false };

/** One call of `parse` with a wall-time limit. */
function runOnce<T>(wallMs: number, parse: () => T): BoundedParse<T> {
  const ctx = context as Record<string, unknown>;
  ctx.__parse = parse;
  try {
    const value = CALL.runInContext(context, { timeout: wallMs }) as T;
    return { finished: true, value };
  } catch (err) {
    if (isTimeout(err)) return { finished: false };
    throw err;
  } finally {
    ctx.__parse = undefined;
  }
}

/**
 * Processor time this thread has used, in milliseconds; of the whole process
 * where Node cannot say it per thread (before 23.9), which only makes a parse
 * look busier than it was.
 */
function threadCpuMs(): number {
  const perThread = (process as { threadCpuUsage?: () => NodeJS.CpuUsage })
    .threadCpuUsage;
  const usage =
    typeof perThread === "function"
      ? perThread.call(process)
      : process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}

/** Attempts one parse gets: the first, and two with more wall time. */
const MAX_ATTEMPTS = 3;

/** Share of its bound a parse must have used in processor time to be refused. */
const USED_SHARE = 0.8;

/** Most a new attempt's wall time grows over the one before it. */
const MAX_STRETCH = 4;

export interface BoundedParseHooks {
  /**
   * Called after every attempt that was interrupted, before the next one
   * begins or the refusal is returned.
   */
  interrupted?: () => void;
  /** The processor-time clock, in milliseconds. Defaults to this thread's. */
  cpuMs?: () => number;
}

/**
 * Runs a parse within `boundMs` of processor time and returns its value, or
 * `{ finished: false }` when it did not finish. The match bound
 * (`bounded-match.ts`) runs its calls through it too.
 *
 * `begin` is called before every attempt, outside the bound, and returns the
 * call to bound, which should be the bare parser call: nothing in it runs
 * after an interruption, not even a `finally` block. An error it throws is
 * rethrown unchanged.
 *
 * The first attempt gets `boundMs` of wall time. An attempt that runs out of
 * wall time having used at least `USED_SHARE` of `boundMs` in processor time
 * is the input's doing and ends the run. One that used less was waiting for
 * a processor: the next attempt gets the wall time in which, at the same
 * share of a processor, it would get the bound and a quarter more, at most
 * `MAX_STRETCH` times the last. After `MAX_ATTEMPTS` the parse is refused
 * whatever it used, so one file costs at most 21 times its bound.
 */
export function runParseBounded<T>(
  boundMs: number,
  begin: () => () => T,
  hooks: BoundedParseHooks = {},
): BoundedParse<T> {
  const cpuMs = hooks.cpuMs ?? threadCpuMs;
  let wallMs = boundMs;
  for (let attempt = 1; ; attempt++) {
    const parse = begin();
    const before = cpuMs();
    const outcome = runOnce(wallMs, parse);
    if (outcome.finished) return outcome;
    const used = cpuMs() - before;
    hooks.interrupted?.();
    if (used >= boundMs * USED_SHARE || attempt >= MAX_ATTEMPTS) {
      return { finished: false };
    }
    const stretch = (boundMs * 1.25) / Math.max(used, 1);
    wallMs = Math.ceil(wallMs * Math.min(MAX_STRETCH, stretch));
  }
}
