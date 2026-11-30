import { combinedOutput } from "../exec.js";
import { detectKnownZeroTestsEvidence } from "../probe/zero-tests.js";
import type { ZeroTestsEvidence } from "../probe/zero-tests.js";
import { stripAnsiSgr } from "./detectors/phpunit.js";

/**
 * `verify`'s own reading of "did this check run any test", built on
 * `probe`'s zero-tests reader (`detectKnownZeroTestsEvidence`, whose
 * verdicts `probe` keeps unchanged) with three adjustments that only
 * `verify` needs, because it judges a whole check's output rather than a
 * probe's baseline:
 *
 * - SGR escapes are stripped from both tails first. The node:test and
 *   pytest summary patterns are anchored at the start of a line, so a run
 *   under `FORCE_COLOR=1` or `--color=yes` would otherwise read as
 *   "unknown output" and keep a `pass`.
 * - A check that prints several vitest `Tests` summaries (a script
 *   running two vitest invocations, or a console line shaped like a
 *   summary) is judged on all of them: when any one shows a passed or
 *   failed test, an executed test exists and the check is not a no-test
 *   run, whichever summary comes first.
 * - vitest's "No test files found" phrase counts only as vitest's own
 *   statement: its real line (`No test files found, exiting with code`)
 *   or any line while a vitest banner (` RUN  v<version>`) is present. A
 *   lint or build output that merely mentions the phrase is not one.
 */

/** One vitest `Tests` summary line, segment text captured (the same
 * shape `detectors/vitest.ts` reads, as a global pattern so every line is
 * seen, not only the first). */
const VITEST_TESTS_LINES = /^\s*Tests\s+(.+?)\s*\(\d+\)\s*$/gm;
/** The segments of a `Tests` line that mean a test executed. */
const EXECUTED_SEGMENT = /(\d+)\s+(failed|passed|expected fail)\b/g;
const NO_TEST_FILES_PHRASE = /No test files found/g;
const NO_TEST_FILES_REAL_LINE = /No test files found, exiting with code/;
const VITEST_BANNER = /^\s*RUN\s+v\d/m;

/** True when any vitest `Tests` line in `text` carries a positive failed,
 * passed or expected-fail count. */
function vitestSummaryShowsExecutedTest(text: string): boolean {
  for (const line of text.matchAll(VITEST_TESTS_LINES)) {
    for (const segment of line[1].matchAll(EXECUTED_SEGMENT)) {
      if (Number(segment[1]) > 0) return true;
    }
  }
  return false;
}

export function verifyZeroTestsReading(
  stdoutTail: string,
  stderrTail: string,
  tailsTruncated: boolean,
): ZeroTestsEvidence {
  let stdout = stripAnsiSgr(stdoutTail);
  let stderr = stripAnsiSgr(stderrTail);
  const combined = combinedOutput(stdout, stderr);
  if (vitestSummaryShowsExecutedTest(combined)) return { detected: false };
  if (
    !NO_TEST_FILES_REAL_LINE.test(combined) &&
    !VITEST_BANNER.test(combined)
  ) {
    // Not vitest's statement: defuse the phrase so the reader's vitest
    // branch does not select on it.
    const defused = (text: string) =>
      text.replace(NO_TEST_FILES_PHRASE, "no-test-files phrase");
    stdout = defused(stdout);
    stderr = defused(stderr);
  }
  return detectKnownZeroTestsEvidence(stdout, stderr, tailsTruncated);
}
