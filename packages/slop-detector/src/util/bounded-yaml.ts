// The one place the `yaml` parser runs on repository-controlled text under
// the parse time bound (`bounded-parse.ts`): the workflow files of
// `workflow-slop`, the config file, and the `pnpm-workspace.yaml` that
// `code-slop/phantom-import` reads. Each caller decides what a refusal and a
// syntax error mean for its file; this module only runs the call, says which
// throws are the parser's verdict on the text and which are not, and keeps
// the parser's own warnings off stderr until they can be written sanitized.

import YAML from "yaml";
import {
  parseBoundMs,
  parseTimeoutRefusal,
  runParseBounded,
} from "./bounded-parse.js";
import { sanitizeForLine } from "./terminal.js";

// The parser's warnings are written with `process.emitWarning`, which prints
// them to stderr with the offending line of the file quoted under them, raw:
// a scanned or configured file whose first column is `::error::hi` therefore
// put a line a GitHub runner reads as a workflow command into the job log,
// and ESC bytes and `##[` passed through the same way. The two warnings both
// come from inside the parse: the recorded warnings of the document
// (`Unresolved tag`, `Missing ..., using null`) and the one for a key whose
// value is a collection, written while the document is converted to a value.
// `logLevel: "silent"` would keep them off stderr too, but it keeps the
// errors with them, so the parse is run with `process.emitWarning` replaced
// for its duration and each warning is then written as one sanitized line.

/** How many parser warnings are named per file before the rest are counted. */
const MAX_WARNING_LINES = 5;

/**
 * Whether a `process.emitWarning` argument is one of the parser's own
 * warnings: its errors (a `YAMLError`, which a `YAMLWarning` extends) and the
 * collection-key warning, which the package passes as a plain string.
 * Anything else is a warning of some other code and is emitted as usual.
 */
function isParserWarning(warning: unknown): boolean {
  return typeof warning === "string" || warning instanceof YAML.YAMLError;
}

/**
 * One stderr line for one parser warning: the file it is about, and the first
 * line of the warning, sanitized and on its own line. The lines after the
 * first are the parser's excerpt of the file, with the offending text and a
 * caret under it; they name nothing the reader needs and are what carries the
 * scanned text raw, so they are left out.
 */
function warningLine(filePath: string, warning: unknown): string {
  const text =
    warning instanceof Error
      ? `${warning.name}: ${warning.message}`
      : String(warning);
  // The colon that led into the excerpt goes with it.
  const firstLine = (text.split("\n", 1)[0] ?? "").trim().replace(/:$/, "");
  const shown = sanitizeForLine(firstLine) || "warning";
  return `slop-detector: warning: ${sanitizeForLine(filePath)}: the YAML parser: ${shown}\n`;
}

/**
 * Runs `parse` (a call of the `yaml` package on `text`, the contents of
 * `filePath`) within the parse time bound and returns its value. Throws
 * the refusal (a `ParseRefusedError`) when it did not finish in time, and
 * whatever `parse` throws otherwise. `advice` is as for
 * `parseTimeoutRefusal`.
 *
 * A warning the parser emits for the text reaches stderr as one sanitized
 * line naming the file, without the excerpt the default warning printer adds
 * below it (see the note above); a parse error is still thrown and reaches
 * stderr through the caller's error line.
 *
 * `yaml` keeps no state between calls (every call builds its own lexer,
 * parser and composer), so an interrupted parse leaves nothing behind.
 */
export function parseYamlBounded<T>(
  filePath: string,
  text: string,
  parse: () => T,
  advice?: string,
): T {
  const captured: unknown[] = [];
  let dropped = 0;
  const emit = process.emitWarning;
  const emitOther = emit as (
    warning: string | Error,
    ...rest: unknown[]
  ) => void;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!isParserWarning(warning)) {
      emitOther.call(process, warning, ...rest);
    } else if (captured.length < MAX_WARNING_LINES) {
      captured.push(warning);
    } else {
      dropped += 1;
    }
  }) as typeof process.emitWarning;
  try {
    // `begin` runs before every attempt, so the warnings of an attempt the
    // bound interrupted are not counted a second time when it is run again.
    const bounded = runParseBounded(parseBoundMs(text.length), () => {
      captured.length = 0;
      dropped = 0;
      return parse;
    });
    if (bounded.finished) return bounded.value;
    throw parseTimeoutRefusal(filePath, "YAML", text.length, advice);
  } finally {
    // Restored here, outside the bounded call: a parse the bound interrupted
    // is abandoned where it stands, without unwinding anything of it, so
    // nothing inside the parse could put `process.emitWarning` back.
    process.emitWarning = emit;
    for (const warning of captured) {
      process.stderr.write(warningLine(filePath, warning));
    }
    if (dropped > 0) {
      process.stderr.write(
        `slop-detector: warning: ${sanitizeForLine(filePath)}: the YAML parser: ${dropped} further warning(s) not shown\n`,
      );
    }
  }
}

/**
 * Whether a throw of `YAML.parse` is the parser's verdict on the text: a
 * syntax error (`YAMLParseError`), or an alias it cannot resolve or an
 * alias count it refuses (a `ReferenceError` from the conversion to a
 * value). Anything else left the parse unfinished and says nothing about
 * the text, so the caller refuses the file:
 *
 * - A stack overflow that `yaml` itself catches is recorded as a
 *   `YAMLParseError` with the code `RESOURCE_EXHAUSTION`. It is excluded
 *   here: text too deep to read is not text that declares nothing.
 * - A merge source that is not a mapping (`<<: 3`, or an undefined alias
 *   there under YAML 1.1) is a plain `Error` of the package, not a
 *   `YAMLParseError`. It is not a verdict either: it is refused, so such a
 *   file fails the run instead of reading as empty.
 */
export function isYamlVerdict(err: unknown): boolean {
  if (err instanceof YAML.YAMLParseError) {
    return err.code !== "RESOURCE_EXHAUSTION";
  }
  return err instanceof ReferenceError;
}
