/** Default request timeout in milliseconds for every sink that sets a
 * deadline, overridable via the `timeoutMs` sink option. */
export const DEFAULT_TIMEOUT_MS = 30000;

/** Parses the `timeoutMs` sink option, shared by every sink that sets a
 * deadline (agent-tasks, github-issues, linear). `sink` names the sink in the
 * error, so each sink's message keeps naming its own sink. Absent or null
 * gives the default; anything that is not a positive integer of at most
 * 2^31-1 throws. */
export function parseTimeout(sink: string, value: unknown): number {
  if (value == null) return DEFAULT_TIMEOUT_MS;
  // Node timers hold at most 2^31-1 ms; a larger value fires after 1 ms.
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
  ) {
    return value;
  }
  throw new Error(
    `friction-log: ${sink} "timeoutMs" must be a positive integer of at most 2147483647`,
  );
}
