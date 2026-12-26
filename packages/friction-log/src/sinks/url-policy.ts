import { isIPv4 } from "node:net";

/** Shared plain-http refusal for sinks that send a credential and the
 * friction text to a configured URL (linear, agent-tasks). A URL is allowed
 * when it is https, when it is http to a loopback host, or when the sink's
 * `allowHttp` option is `true`. Anything else is refused before any request,
 * and no error message echoes the URL, so user info in it never leaks.
 * `sink` names the sink in the error, so each sink's message keeps naming
 * its own sink. A URL whose authority holds a user name or a password is
 * refused after the http rule, and that refusal names neither either, so a
 * credential hidden in the URL never reaches the output. `allowHttp` lifts
 * only the http rule. */
export function assertSinkUrl(
  sink: string,
  option: string,
  value: string,
  allowHttpValue: unknown,
): void {
  const allowHttp = parseAllowHttp(sink, allowHttpValue);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(
      `friction-log: ${sink} "${option}" must be a valid http or https URL`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `friction-log: ${sink} "${option}" must be a valid http or https URL`,
    );
  }
  if (
    parsed.protocol === "http:" &&
    !allowHttp &&
    !isLoopbackHostname(parsed.hostname)
  ) {
    throw new Error(
      `friction-log: ${sink} "${option}" uses http to a non-loopback host; use https, or set allowHttp: true to allow http to this host`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      `friction-log: ${sink} "${option}" must not contain a user name or a password; keep the credential in the sink's own option`,
    );
  }
}

function parseAllowHttp(sink: string, value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "boolean") return value;
  throw new Error(`friction-log: ${sink} "allowHttp" must be a boolean`);
}

/** `hostname` comes from the URL parser, which writes every IPv4 spelling as
 * four plain numbers and puts an IPv6 address in brackets. */
function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  return isIPv4(hostname) && hostname.startsWith("127.");
}
