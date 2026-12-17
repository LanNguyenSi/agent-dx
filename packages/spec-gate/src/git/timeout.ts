import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";

/**
 * The time limit of a git call: one setting, `SPEC_GATE_GIT_TIMEOUT`, for
 * every verb, and the flag `--git-timeout` where a verb has one (the two
 * intake verbs). The flag wins over the environment variable, which wins
 * over the default of the verb.
 */

/** The environment variable that sets the git timeout, in seconds. */
export const GIT_TIMEOUT_ENV = "SPEC_GATE_GIT_TIMEOUT";
/** The limit of a git call of every verb but intake, when nothing sets one. */
export const GIT_DEFAULT_TIMEOUT_SECONDS = 30;
/** The limit of a git call of intake, when nothing sets one. */
export const GIT_INTAKE_DEFAULT_TIMEOUT_SECONDS = 15;
export const MIN_GIT_TIMEOUT_SECONDS = 1;
export const MAX_GIT_TIMEOUT_SECONDS = 3600;

/** The default limit in milliseconds for a call that is not part of intake. */
export const GIT_TIMEOUT_MS = GIT_DEFAULT_TIMEOUT_SECONDS * 1000;

/**
 * A timeout setting that is refused. The message names the setting and
 * never echoes its value.
 */
export class GitTimeoutSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitTimeoutSettingError";
  }
}

/**
 * One whole number of seconds, in plain decimal digits, from
 * `MIN_GIT_TIMEOUT_SECONDS` to `MAX_GIT_TIMEOUT_SECONDS`; `source` names the
 * setting in the refusal. The one grammar of every time limit of the package
 * (the git calls and the GitHub requests), so the settings cannot drift apart.
 */
export function parseTimeoutSeconds(raw: string, source: string): number {
  const seconds = /^(?:0|[1-9][0-9]{0,3})$/.test(raw)
    ? Number(raw)
    : Number.NaN;
  if (
    !Number.isInteger(seconds) ||
    seconds < MIN_GIT_TIMEOUT_SECONDS ||
    seconds > MAX_GIT_TIMEOUT_SECONDS
  ) {
    throw new GitTimeoutSettingError(
      `${source} must be a whole number of seconds from ${MIN_GIT_TIMEOUT_SECONDS} to ${MAX_GIT_TIMEOUT_SECONDS}, written in plain decimal digits`,
    );
  }
  return seconds;
}

/**
 * The time limit of every git call of one run, in milliseconds. The flag
 * wins over the environment variable, which wins over `defaultSeconds`; a
 * source that is set but empty or out of range is refused (the value is not
 * echoed), and the environment is not read at all when the flag is given.
 */
export function resolveGitTimeoutMs(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  defaultSeconds: number,
): number {
  if (flag !== undefined)
    return parseTimeoutSeconds(flag, "--git-timeout") * 1000;
  const fromEnv = env[GIT_TIMEOUT_ENV];
  if (fromEnv !== undefined) {
    return parseTimeoutSeconds(fromEnv, GIT_TIMEOUT_ENV) * 1000;
  }
  return defaultSeconds * 1000;
}

const scope = new AsyncLocalStorage<number>();

/**
 * Runs `fn` with `timeoutMs` as the limit of every git call that takes the
 * default of its verb (`defaultGitTimeoutMs`), the calls made after an
 * `await` in `fn` included. Intake uses it: it resolves its limit from the
 * flag, the environment and its own default once, and the lint's git reads
 * it makes along the way must not have another one.
 */
export function withGitTimeoutMs<T>(timeoutMs: number, fn: () => T): T {
  return scope.run(timeoutMs, fn);
}

/**
 * The limit of a git call that is given none by its caller: the one of the
 * enclosing `withGitTimeoutMs`, else `SPEC_GATE_GIT_TIMEOUT`, else 30
 * seconds (every verb but intake).
 */
export function defaultGitTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const scoped = scope.getStore();
  if (scoped !== undefined) return scoped;
  return resolveGitTimeoutMs(undefined, env, GIT_DEFAULT_TIMEOUT_SECONDS);
}
