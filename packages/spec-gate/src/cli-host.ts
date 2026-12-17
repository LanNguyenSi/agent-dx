/**
 * The host construction shared by the two verbs that ask the code host
 * something: `approve-check` and `closure`. Both read the token from the
 * environment variable `GITHUB_TOKEN` and from nowhere else, both build the
 * adapter the same way, and both run their outputs past the same guard, so
 * the rules of one verb cannot drift out of the rules of the other.
 *
 * The time one GitHub request may take is read here too, from
 * `SPEC_GATE_GITHUB_TIMEOUT`, by the one rule of `SPEC_GATE_GIT_TIMEOUT`.
 *
 * Nothing here holds or returns the token except `readToken`, which hands
 * it to the adapter: a refusal names the input that is wrong and never its
 * value, and the guard withholds an output that would hold the token as a
 * whole.
 */
import { TOKEN_VARIABLE } from "./token-variable.js";
import { GitTimeoutSettingError, parseTimeoutSeconds } from "./git/timeout.js";
import {
  GITHUB_TIMEOUT_ENV,
  GITHUB_TIMEOUT_MS,
  NO_PULL_REQUEST,
  type GitHubHostOptions,
  type HostAdapter,
} from "./host/index.js";

export { TOKEN_VARIABLE };

/**
 * The pull request number given to an adapter that is only ever asked about
 * CI runs (closure): `ciRunStatus` never uses it and the verb never calls
 * `pullRequest()`. It is the largest pull request number that stays exact,
 * so a wrong call reads a pull request that does not exist instead of a
 * real one.
 */
export { NO_PULL_REQUEST };

/**
 * The token of the environment, and from nowhere else: there is no option
 * for it. Whitespace and line breaks around it are dropped (a token pasted
 * with its newline works), so an unset variable, an empty one and one that
 * holds only whitespace all read as no token (`""`). The trimmed text is
 * what is sent and what `holdsToken` looks for. Text that is still not a
 * header value (a space, a control or a non-ASCII character inside it) is
 * refused by the adapter, which names the variable and not the value.
 */
export function readToken(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (env[TOKEN_VARIABLE] ?? "").trim();
}

/** The time limit of one GitHub request, or the one line that says why it is refused. */
export type HostTimeout =
  { ok: true; timeoutMs: number } | { ok: false; message: string };

/**
 * The time limit of one GitHub request from `SPEC_GATE_GITHUB_TIMEOUT`, in
 * milliseconds: unset reads as the default (10 seconds), a value that is set
 * but empty or out of range is refused by the rule of `SPEC_GATE_GIT_TIMEOUT`
 * (whole seconds from 1 to 3600, plain decimal digits). The message names the
 * variable and never its value.
 */
export function readHostTimeout(
  env: Readonly<Record<string, string | undefined>>,
): HostTimeout {
  const raw = env[GITHUB_TIMEOUT_ENV];
  if (raw === undefined) return { ok: true, timeoutMs: GITHUB_TIMEOUT_MS };
  try {
    return {
      ok: true,
      timeoutMs: parseTimeoutSeconds(raw, GITHUB_TIMEOUT_ENV) * 1000,
    };
  } catch (err) {
    if (!(err instanceof GitTimeoutSettingError)) throw err;
    return { ok: false, message: err.message };
  }
}

/** The host flags of a command line, as the verbs hold them. */
export interface HostFlags {
  /** `--github-repo`: `<owner>/<name>`. */
  githubRepo: string;
  /** `--api-url`, absent for the adapter's default root. */
  apiUrl?: string;
  /** `--pr` as a number; absent for a verb that has no pull request. */
  pullRequest?: number;
  /** The spec root the adapter may be asked about; absent for the default root. */
  specsRoot?: string;
  /** The time limit of one request in milliseconds; absent for the adapter's default. */
  timeoutMs?: number;
}

/** The adapter, or the one line that says why it could not be made. */
export type BuiltHost =
  { ok: true; host: HostAdapter } | { ok: false; message: string };

/**
 * Makes the adapter from the flags and the token through `createHost` (the
 * real `createGitHubHost` in production, a fake in tests), and turns a
 * refusal into a message instead of a throw. The adapter names the option
 * that does not fit and never its value.
 */
export function buildHost(
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  createHost: (options: GitHubHostOptions) => HostAdapter,
  flags: HostFlags,
  token: string,
): BuiltHost {
  try {
    return {
      ok: true,
      host: createHost({
        repository: flags.githubRepo,
        pullRequest: flags.pullRequest ?? NO_PULL_REQUEST,
        token,
        ...(flags.apiUrl !== undefined ? { apiUrl: flags.apiUrl } : {}),
        ...(flags.specsRoot !== undefined
          ? { specsRoot: flags.specsRoot }
          : {}),
        ...(flags.timeoutMs !== undefined
          ? { timeoutMs: flags.timeoutMs }
          : {}),
      }),
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Whether `text` holds `token`, as it is or as a JSON text holds it. The
 * last check before anything is written or returned: an output that holds
 * the token is withheld as a whole.
 */
export function holdsToken(text: string, token: string): boolean {
  if (token === "") return false;
  const forms = [token, JSON.stringify(token).slice(1, -1)];
  return forms.some((form) => text.includes(form));
}
