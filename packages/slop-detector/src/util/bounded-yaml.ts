// The one place the `yaml` parser runs on repository-controlled text under
// the parse time bound (`bounded-parse.ts`): the workflow files of
// `workflow-slop`, the config file, and the `pnpm-workspace.yaml` that
// `code-slop/phantom-import` reads. Each caller decides what a refusal and a
// syntax error mean for its file; this module only runs the call and says
// which throws are the parser's verdict on the text, and which are not.

import YAML from "yaml";
import {
  parseBoundMs,
  parseTimeoutRefusal,
  runParseBounded,
} from "./bounded-parse.js";

/**
 * Runs `parse` (a call of the `yaml` package on `text`, the contents of
 * `filePath`) within the parse time bound and returns its value. Throws
 * the refusal (a `ParseRefusedError`) when it did not finish in time, and
 * whatever `parse` throws otherwise. `advice` is as for
 * `parseTimeoutRefusal`.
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
  const bounded = runParseBounded(parseBoundMs(text.length), () => parse);
  if (bounded.finished) return bounded.value;
  throw parseTimeoutRefusal(filePath, "YAML", text.length, advice);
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
