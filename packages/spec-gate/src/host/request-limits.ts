/**
 * What the two GitHub clients (`github.ts` and `adapters/github-read.ts`)
 * share about a request that cannot be sent as asked: the setting that
 * limits its time, the refusal of a token that is no header value, and the
 * phrase of a request that ran out of time. Kept out of `github.ts`, whose
 * decisions are pinned one by one; nothing here sends or reads anything.
 */

/**
 * The environment variable that sets the time one request may take, in
 * seconds; the verbs read it and hand the result to the adapter as
 * `timeoutMs`. The adapters read no environment.
 */
export const GITHUB_TIMEOUT_ENV = "SPEC_GATE_GITHUB_TIMEOUT";
/** The longest time limit of one request an adapter accepts: one hour. */
export const GITHUB_MAX_TIMEOUT_MS = 3_600_000;
/** The refusal of a token that cannot be a header value; it never holds the value. */
export const GITHUB_TOKEN_REFUSAL =
  "github: GITHUB_TOKEN must be printable ASCII without a space, 1 to 4096 characters";
/** The refusal of a time limit that is not a whole number of milliseconds in range. */
export const GITHUB_TIMEOUT_REFUSAL =
  "github: timeoutMs must be a whole number of milliseconds from 1 to 3600000";
/** The reason of a request that ran out of time, as an error carries it. */
export const GITHUB_TIMED_OUT = "timed out";

/**
 * The phrase a failure message carries for `reason`: a request that ran out
 * of time says where its limit is set, any other reason is its own phrase.
 */
export function reasonPhrase(reason: string): string {
  return reason === GITHUB_TIMED_OUT
    ? `${GITHUB_TIMED_OUT}; the limit is set with ${GITHUB_TIMEOUT_ENV}`
    : reason;
}

/**
 * The time limit of one request in milliseconds: `given` when it is a whole
 * number from 1 to `GITHUB_MAX_TIMEOUT_MS`, `fallback` when the option was
 * left out (`undefined` only: `null` and any other value is a configuration
 * that went wrong, as for the API root), a refusal otherwise.
 */
export function requestTimeoutMs(given: unknown, fallback: number): number {
  if (given === undefined) return fallback;
  if (
    typeof given !== "number" ||
    !Number.isSafeInteger(given) ||
    given < 1 ||
    given > GITHUB_MAX_TIMEOUT_MS
  ) {
    throw new Error(GITHUB_TIMEOUT_REFUSAL);
  }
  return given;
}
