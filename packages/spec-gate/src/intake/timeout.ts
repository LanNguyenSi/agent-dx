import {
  GIT_INTAKE_DEFAULT_TIMEOUT_SECONDS,
  GIT_TIMEOUT_ENV,
  GitTimeoutSettingError,
  MAX_GIT_TIMEOUT_SECONDS,
  MIN_GIT_TIMEOUT_SECONDS,
  resolveGitTimeoutMs as resolveSharedGitTimeoutMs,
} from "../git/timeout.js";
import { IntakeError } from "./errors.js";

export { GIT_TIMEOUT_ENV, MAX_GIT_TIMEOUT_SECONDS, MIN_GIT_TIMEOUT_SECONDS };

/** The timeout of every git call of intake when neither flag nor environment sets one. */
export const DEFAULT_GIT_TIMEOUT_SECONDS = GIT_INTAKE_DEFAULT_TIMEOUT_SECONDS;

/**
 * The timeout of every git call of one intake run, in milliseconds. The flag
 * wins over the environment variable, which wins over the default; a source
 * that is set but empty or out of range is refused (the value is not
 * echoed), and the environment is not read at all when the flag is given.
 * The rule is the one every verb follows (`../git/timeout.ts`); only the
 * default differs.
 */
export function resolveGitTimeoutMs(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
): number {
  try {
    return resolveSharedGitTimeoutMs(flag, env, DEFAULT_GIT_TIMEOUT_SECONDS);
  } catch (err) {
    if (err instanceof GitTimeoutSettingError) {
      throw new IntakeError("bad-git-timeout", err.message);
    }
    throw err;
  }
}
