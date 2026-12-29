import type {
  FileOptions,
  FileResult,
  Friction,
  RenderedTemplate,
  Sink,
} from "../types.js";
import { parseTimeout } from "./timeout.js";
import { assertSinkUrl } from "./url-policy.js";
import { assertHeaderValue, noRedirect } from "./http.js";
import { blankAsUnset } from "../paths.js";

export interface LinearOpts {
  teamId: string;
  state?: string;
  assignee?: string;
  /** LINEAR_API_KEY env var by default. A blank value of either counts as
   * unset, so a blank config value falls back to the env var. */
  apiKey?: string;
  /** Default https://api.linear.app/graphql. */
  endpoint?: string;
  /** Allow http to a non-loopback host. Parsed when the URL is checked. */
  allowHttp?: unknown;
  /** Per-request timeout in milliseconds, positive integer. */
  timeoutMs: number;
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const ISSUE_CREATE_MUTATION = `
mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { id identifier url }
  }
}`.trim();

/**
 * Create a Linear issue via GraphQL. LINEAR_API_KEY env var supplies the
 * personal access token by default; teamId is required.
 *
 * The `state` option is matched case-insensitively against the team's
 * workflow-state names so callers can write "Backlog" instead of a UUID.
 * Looking up the workflow state requires one extra query, kept minimal.
 */
export class LinearSink implements Sink {
  readonly name = "linear";

  constructor(
    private readonly fetchImpl: Fetcher = (url, init) => fetch(url, init),
  ) {}

  async file(
    friction: Friction,
    rendered: RenderedTemplate,
    opts: FileOptions,
  ): Promise<FileResult> {
    const parsed = parseOpts(opts);
    // A blank value on either side counts as unset (an accidental
    // `apiKey: ""` in the config, or `LINEAR_API_KEY=` from a sourced
    // `.env`), so a blank config value falls back to the environment and a
    // blank environment falls back to nothing: the sink refuses with its
    // "requires" error before any request. A value that is not blank is sent
    // unchanged, spaces included.
    const apiKey =
      blankAsUnset(parsed.apiKey) ?? blankAsUnset(process.env.LINEAR_API_KEY);
    if (!apiKey) {
      throw new Error(
        `friction-log: linear sink requires an API key. Set LINEAR_API_KEY env var or sinks.linear.apiKey.`,
      );
    }
    const endpoint = parsed.endpoint ?? "https://api.linear.app/graphql";
    assertSinkUrl("linear", "endpoint", endpoint, parsed.allowHttp);
    assertHeaderValue("linear", "apiKey", apiKey);

    const stateId = parsed.state
      ? isUuid(parsed.state)
        ? parsed.state
        : await resolveStateId(
            this.fetchImpl,
            endpoint,
            apiKey,
            parsed.teamId,
            parsed.state,
            parsed.timeoutMs,
          )
      : undefined;

    const input: Record<string, unknown> = {
      teamId: parsed.teamId,
      title: rendered.title,
      description: renderDescription(friction, rendered),
      labelIds: undefined,
    };
    if (stateId) input.stateId = stateId;
    if (parsed.assignee) input.assigneeId = parsed.assignee;

    const variables = { input };
    const timeoutMs = parsed.timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    let json: {
      data?: {
        issueCreate?: {
          success?: boolean;
          issue?: { id?: string; identifier?: string; url?: string };
        };
      };
      errors?: Array<{ message?: string }>;
    };
    try {
      const send = noRedirect(
        this.fetchImpl,
        "linear",
        "endpoint",
        "issue create",
        "issue",
      );
      const response = await send(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: apiKey,
        },
        body: JSON.stringify({ query: ISSUE_CREATE_MUTATION, variables }),
        signal,
      });
      if (!response.ok) {
        const body = await safeText(response);
        throw new Error(
          `friction-log: linear API returned ${response.status}: ${body.slice(0, 400)}`,
        );
      }
      json = (await response.json()) as typeof json;
    } catch (err) {
      // Only a real timeout gets the "may have been created" warning. A
      // request whose signal aborted for any other reason (a 4xx whose body
      // read was still open at the deadline, a body that failed to parse
      // afterwards) is reported as itself, because `signal.aborted` alone
      // cannot tell the two apart; `AbortSignal.timeout` rejects with a
      // TimeoutError, and that is what this checks.
      if (isTimeoutError(err)) {
        throw new Error(
          `friction-log: linear request timed out after ${timeoutMs} ms; the issue may have been created: check linear before filing again`,
        );
      }
      throw err;
    }
    if (json.errors?.length) {
      throw new Error(
        `friction-log: linear API errors: ${json.errors.map((e) => e.message ?? "(no message)").join("; ")}`,
      );
    }
    const issue = json.data?.issueCreate?.issue;
    if (
      !json.data?.issueCreate?.success ||
      !issue?.id ||
      !issue.identifier ||
      !issue.url
    ) {
      throw new Error(
        `friction-log: linear issueCreate did not return a complete issue: ${JSON.stringify(json).slice(0, 400)}`,
      );
    }
    return {
      ok: true,
      sinkTarget: `linear:${parsed.teamId}`,
      externalRef: issue.url,
      message: `created ${issue.identifier} (${issue.url})`,
    };
  }
}

const WORKFLOW_STATES_QUERY = `
query WorkflowStates($teamId: String!) {
  team(id: $teamId) {
    states { nodes { id name } }
  }
}`.trim();

async function resolveStateId(
  fetchImpl: Fetcher,
  endpoint: string,
  apiKey: string,
  teamId: string,
  stateName: string,
  timeoutMs: number,
): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  let json: {
    data?: {
      team?: { states?: { nodes?: Array<{ id?: string; name?: string }> } };
    };
    errors?: Array<{ message?: string }>;
  };
  try {
    const send = noRedirect(
      fetchImpl,
      "linear",
      "endpoint",
      "state lookup",
      undefined,
    );
    const response = await send(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: apiKey,
      },
      body: JSON.stringify({
        query: WORKFLOW_STATES_QUERY,
        variables: { teamId },
      }),
      signal,
    });
    if (!response.ok) {
      const body = await safeText(response);
      throw new Error(
        `friction-log: linear state lookup ${response.status}: ${body.slice(0, 400)}`,
      );
    }
    json = (await response.json()) as typeof json;
  } catch (err) {
    // Same rule as the create request: only the signal's own TimeoutError is
    // a timeout, so a 4xx that was still reading its body at the deadline is
    // reported as the 4xx it is.
    if (isTimeoutError(err)) {
      throw new Error(
        `friction-log: linear state lookup timed out after ${timeoutMs} ms`,
      );
    }
    throw err;
  }
  if (json.errors?.length) {
    throw new Error(
      `friction-log: linear state lookup errors: ${json.errors.map((e) => e.message ?? "(no message)").join("; ")}`,
    );
  }
  const nodes = json.data?.team?.states?.nodes ?? [];
  const wanted = stateName.toLowerCase();
  const match = nodes.find((n) => n.name?.toLowerCase() === wanted);
  if (!match?.id) {
    const known = nodes
      .map((n) => n.name)
      .filter(Boolean)
      .join(", ");
    throw new Error(
      `friction-log: linear "state" matches no state of the team in "teamId". Known: ${known || "(none)"}`,
    );
  }
  return match.id;
}

function parseOpts(opts: FileOptions): LinearOpts {
  const raw = opts.sinkOpts ?? {};
  const teamId = raw.teamId;
  if (typeof teamId !== "string" || !teamId) {
    throw new Error(
      `friction-log: linear sink requires "teamId". Set sinks.linear.teamId in config.yml or pass --sink-opt teamId=...`,
    );
  }
  const state = optionalString(raw.state, "state");
  const assignee = optionalString(raw.assignee, "assignee");
  const apiKey = optionalString(raw.apiKey, "apiKey");
  const endpoint = optionalString(raw.endpoint, "endpoint");
  const timeoutMs = parseTimeout("linear", raw.timeoutMs);
  return {
    teamId,
    state,
    assignee,
    apiKey,
    endpoint,
    allowHttp: raw.allowHttp,
    timeoutMs,
  };
}

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    s,
  );
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  throw new Error(`friction-log: linear "${name}" must be a string`);
}

function renderDescription(
  friction: Friction,
  rendered: RenderedTemplate,
): string {
  const meta: string[] = [];
  meta.push(`friction-log id ${friction.id} captured ${friction.capturedAt}`);
  if (friction.toolSurface) meta.push(`tool: \`${friction.toolSurface}\``);
  if (friction.category) meta.push(`category: ${friction.category}`);
  if (friction.severity) meta.push(`severity: ${friction.severity}`);
  if (friction.recurrenceOfId != null)
    meta.push(`recurrence of friction #${friction.recurrenceOfId}`);
  return `${rendered.body}\n\n---\n${meta.join("  \n")}\n`;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "(no body)";
  }
}

/** True only for the per-request `AbortSignal.timeout` deadline: that signal
 * rejects with a TimeoutError. Every other failure (a 4xx read after the
 * deadline, a body that did not parse) keeps its own error. */
function isTimeoutError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "TimeoutError"
  );
}
