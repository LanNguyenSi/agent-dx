import { isIPv4 } from "node:net";

/** Shared URL rules for sinks that send a credential and the friction text
 * to a configured URL (linear, agent-tasks). A URL is allowed when it carries
 * no user name and no password, and is https, http to a loopback host, or
 * http with the sink's `allowHttp` option set to `true`. Anything else is
 * refused before any request. The http rule comes first; `allowHttp` lifts
 * only that one. No error message prints any part of the URL. `sink` names
 * the sink in the error, so each sink's message keeps naming its own sink. */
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
