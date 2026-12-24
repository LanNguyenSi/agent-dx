/** Shared plain-http refusal for sinks that send a credential and the
 * friction text to a configured URL (linear, agent-tasks). A URL is allowed
 * when it is https, when it is http to a loopback host, or when the sink's
 * `allowHttp` option is `true`. Anything else is refused before any request,
 * and no error message echoes the URL, so user info in it never leaks.
 * `sink` names the sink in the error, so each sink's message keeps naming
 * its own sink. */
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
}

function parseAllowHttp(sink: string, value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "boolean") return value;
  throw new Error(`friction-log: ${sink} "allowHttp" must be a boolean`);
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : -1));
  return (
    octets[0] === 127 && octets.every((octet) => octet >= 0 && octet <= 255)
  );
}
