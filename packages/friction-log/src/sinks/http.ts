/** Shared send helper for the sinks that post to a configured URL (linear,
 * agent-tasks). It wraps the sink's fetcher so every request carries
 * `redirect: "manual"` in its own options (an injected fetcher gets it too,
 * not only the default one) and refuses a redirect answer (status 300 to
 * 399) before the response is looked at any further. A redirect is never
 * followed, so the credential and the friction text go to the server the
 * operator configured and to no other; the error names the sink, the URL
 * option, and the status, never the `Location`, and says to set the option
 * to the final URL. `mayCreate` marks the requests that may have created
 * something, whose error also warns to check the server before filing
 * again. */
export function noRedirect(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  sink: string,
  option: string,
  request: string,
  mayCreate?: "issue" | "task",
): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const response = await fetchImpl(url, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      // The body is never read; cancelling it releases the connection.
      await response.body?.cancel().catch(() => {});
      const created = mayCreate
        ? `. The ${mayCreate} may have been created: check ${sink} before filing again`
        : "";
      throw new Error(
        `friction-log: ${sink} ${request} got a ${response.status} redirect, which was not followed: set "${option}" to the final URL${created}`,
      );
    }
    return response;
  };
}

/** Refuses a credential that an HTTP header cannot carry, before any request:
 * `fetch` quotes such a value in its own error. `header` is the header value
 * as it will be sent; blanks and line breaks at its ends are dropped by
 * `fetch` and so are accepted. */
export function assertHeaderValue(
  sink: string,
  option: string,
  header: string,
): void {
  const sent = header.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
  if (/[^\t\x20-\x7e\x80-\xff]/.test(sent)) {
    throw new Error(
      `friction-log: ${sink} "${option}" holds a line break or another character an HTTP header cannot carry`,
    );
  }
}
