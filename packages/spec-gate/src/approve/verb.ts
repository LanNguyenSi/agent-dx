/**
 * `spec-gate approve-check`: the approval check for one pull request on
 * GitHub, as a command a CI job runs.
 *
 * It builds the GitHub host adapter and calls `checkApproval`, for an open
 * pull request or, with `--merged`, for a merged one. The verb is
 * the only caller in `src/approve/` that makes an adapter: `checkApproval`
 * itself stays a function of the facts it is handed and opens nothing.
 *
 * The token comes from the environment variable `GITHUB_TOKEN` and from
 * nowhere else. There is no option for it, and nothing this module returns
 * holds it: a refusal names the input that is wrong and never its value,
 * and an output that would hold the token is withheld as a whole. The
 * reading of the variable, the building of the adapter and the last check
 * are shared with the closing check in `src/cli-host.ts`.
 *
 * Exit codes: 0 for a report that says approved, 1 for a report that does
 * not, 2 for everything else (a usage error, a refusal, an exception).
 * Only exit 0 means approved.
 */
import {
  buildHost,
  readHostTimeout,
  readToken,
  TOKEN_VARIABLE,
} from "../cli-host.js";
import {
  createGitHubHost,
  type GitHubHostOptions,
  type HostAdapter,
} from "../host/index.js";
import { DEFAULT_SPECS_ROOT } from "../formats/index.js";
import { reportLine } from "../gate-version.js";
import { runHoldsToken } from "../terminal-text.js";
import { specsRootAt } from "../lint/git/config.js";
import { resolveRef } from "../lint/git/index.js";
import { checkApproval } from "./check.js";
import type { ApproveRequest, ApproveResult } from "./types.js";

/** The environment variable the token is read from. */
export { TOKEN_VARIABLE };

/** The values of the command line, as texts. */
export interface ApproveCheckArgs {
  /** `<spec-dir>`. */
  specDir: string;
  /** `--repo`. */
  repo: string;
  /** `--default-ref`. */
  defaultRef: string;
  /** `--base`. */
  base?: string;
  /** `--github-repo`: `<owner>/<name>`. */
  githubRepo: string;
  /** `--pr`, as it was typed. */
  pr: string;
  /** `--api-url`. */
  apiUrl?: string;
  /** `--merged`: the check after the merge. */
  merged?: boolean;
  /** How many arguments and options the command line held that the verb does not know. */
  unknownArguments?: number;
}

/** What the command writes and how it ends. */
export interface ApproveCheckRun {
  exitCode: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

/** What the verb calls. Replaced in tests only. */
export interface ApproveCheckSeams {
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  createHost: (options: GitHubHostOptions) => HostAdapter;
  // eslint-disable-next-line no-unused-vars
  check: (request: ApproveRequest) => Promise<ApproveResult>;
}

/** The number of a pull request: digits without a sign, 1 or more, in the safe range. */
const PULL_NUMBER_RE = /^[1-9][0-9]{0,14}$/;

/** A run, and the report behind its stdout, for the token check. */
type Reported = ApproveCheckRun & { report?: object };

function refusal(message: string): ApproveCheckRun {
  return {
    exitCode: 2,
    stdout: "",
    stderr: `spec-gate: approve-check: ${message}\n`,
  };
}

/**
 * The commit `--default-ref` names, read once for the whole command: the
 * spec root of the adapter comes from it and the check is handed the same
 * commit. A repository or a ref that cannot be read gives `undefined`: the
 * check is handed no commit and resolves the ref itself, refusing an input
 * it cannot read with its own message before it asks the host anything. A
 * ref that has become readable by then is judged against its own settings
 * while the adapter was made for the default spec root.
 */
function defaultCommitOf(repo: string, defaultRef: string): string | undefined {
  try {
    return resolveRef(repo, defaultRef);
  } catch {
    return undefined;
  }
}

/**
 * The spec root the adapter is told to ask about: `specs_root` of the
 * settings at `defaultCommit`, as the check reads it. Without a commit, or
 * with settings that cannot be read, the default root.
 */
function specsRootOfRequest(
  repo: string,
  defaultCommit: string | undefined,
): string {
  if (defaultCommit === undefined) return DEFAULT_SPECS_ROOT;
  try {
    return specsRootAt(repo, defaultCommit);
  } catch {
    return DEFAULT_SPECS_ROOT;
  }
}

async function attempt(
  args: ApproveCheckArgs,
  token: string,
  seams: ApproveCheckSeams,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Reported> {
  if ((args.unknownArguments ?? 0) > 0) {
    // What was not understood is not repeated: an argument given by mistake
    // may be a secret.
    return refusal(
      `takes one <spec-dir> and the options --repo, --default-ref, --base, --github-repo, --pr, --api-url and --merged; an argument or option it does not know was given (it is not repeated here). The token is read from ${TOKEN_VARIABLE} only`,
    );
  }
  if (!PULL_NUMBER_RE.test(args.pr)) {
    return refusal(
      "--pr must be the number of the pull request: digits only, 1 or more",
    );
  }
  if (token === "") {
    return refusal(
      `needs a token in the environment variable ${TOKEN_VARIABLE}; it is read from there only, never from an option`,
    );
  }
  const timeout = readHostTimeout(env);
  if (!timeout.ok) return refusal(timeout.message);
  const defaultCommit = defaultCommitOf(args.repo, args.defaultRef);
  const specsRoot = specsRootOfRequest(args.repo, defaultCommit);
  const built = buildHost(
    seams.createHost,
    {
      githubRepo: args.githubRepo,
      pullRequest: Number(args.pr),
      ...(args.apiUrl !== undefined ? { apiUrl: args.apiUrl } : {}),
      ...(specsRoot !== DEFAULT_SPECS_ROOT ? { specsRoot } : {}),
      timeoutMs: timeout.timeoutMs,
    },
    token,
  );
  if (!built.ok) {
    // The adapter names the option that does not fit, never its value:
    // `repository` is --github-repo, `apiUrl` is --api-url.
    return refusal(built.message);
  }
  const host = built.host;
  const result = await seams.check({
    repo: args.repo,
    specDir: args.specDir,
    defaultRef: args.defaultRef,
    // The commit the adapter's spec root was read at: one invocation works
    // from one default commit. The check still compares the ref with it
    // after the final lint.
    ...(defaultCommit !== undefined ? { defaultCommit } : {}),
    ...(args.base !== undefined ? { base: args.base } : {}),
    // Only the flag itself asks for the check after the merge.
    ...(args.merged === true ? { merged: true } : {}),
    host,
  });
  if (result.kind === "refused") {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `spec-gate: ${result.message}\n`,
    };
  }
  return {
    exitCode: result.report.approved === true ? 0 : 1,
    stdout: reportLine(result.report),
    stderr: "",
    report: result.report,
  };
}

/**
 * `run`, unless one of its outputs or its report holds the token (see
 * `runHoldsToken` in `src/terminal-text.ts`): then nothing of the run is
 * passed on and the exit code is 2. No path of the verb is known to put the token into an output;
 * this is the last check before anything is written.
 */
function withoutToken(
  { report, ...run }: Reported,
  token: string,
): ApproveCheckRun {
  if (!runHoldsToken(run, report, token)) return run;
  return refusal(
    "an output held the token and was withheld; nothing is reported",
  );
}

/**
 * Runs the verb. It never throws: an exception of the check or of the
 * adapter ends as exit 2 with its text on stderr.
 */
export async function runApproveCheck(
  args: ApproveCheckArgs,
  env: Readonly<Record<string, string | undefined>>,
  seams: ApproveCheckSeams = {
    createHost: createGitHubHost,
    check: checkApproval,
  },
): Promise<ApproveCheckRun> {
  const token = readToken(env);
  let run: Reported;
  try {
    run = await attempt(args, token, seams, env);
  } catch (err) {
    const text =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
    run = refusal(`unexpected error: ${text}`);
  }
  return withoutToken(run, token);
}
