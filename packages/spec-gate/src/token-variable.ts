/**
 * The environment variable the host token is read from, and the one no git
 * child process is given (`gitEnv` in `src/git/runner.ts`). Kept apart from
 * the host construction so the git runner can name it without importing the
 * host adapters.
 */
export const TOKEN_VARIABLE = "GITHUB_TOKEN";
