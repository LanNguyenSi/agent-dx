/**
 * `spec-gate doctor` as a command: read-only, it reports the repository
 * prerequisites for an approved spec and writes nothing, locally or on the
 * host.
 *
 * The git flags `--repo` and `--default-ref` are required: every entry is read
 * at the commit the default ref names, never from the work tree (only the
 * ignore question, like `propose` and the `bindings-log` rule, is asked of the
 * working tree and the user's git configuration). The host flags `--github-repo`
 * and `--branch` (and `--api-url` only with them) are optional: given, the verb
 * asks the same branch-level read `init --github-repo` asks; absent, the review
 * enforcement entry is `unknown`. As in `init`, incomplete host flags and a
 * missing token are refused before any request is sent, the token comes from
 * the environment variable `GITHUB_TOKEN` and from nowhere else, and an output
 * that would hold it is withheld as a whole. Unlike `init`, a host that cannot
 * be asked does not end the run: that one entry reads `unknown` and the others
 * are still reported.
 *
 * Exit codes: 0 only when every entry is `met`, 1 when one is `not-met` or
 * `unknown`, 2 on a usage error or a refusal, with nothing on stdout.
 */
import {
  holdsToken,
  readHostTimeout,
  readToken,
  TOKEN_VARIABLE,
} from "../cli-host.js";
import { reportLine } from "../gate-version.js";
import {
  readBranchReviewEnforcement,
  type Enforcement,
  type GitHubBranchOptions,
} from "../host/index.js";
import { LintGitError, resolveRef } from "../lint/git/index.js";
import {
  checkDoctor,
  DEFAULT_READERS,
  type DoctorReaders,
  type HostAnswer,
} from "./check.js";
import type { DoctorReport } from "./types.js";

/** The values of the command line, as texts. */
export interface DoctorArgs {
  /** `--repo`. */
  repo: string;
  /** `--default-ref`. */
  defaultRef: string;
  /** `--github-repo`: `<owner>/<name>`. */
  githubRepo?: string;
  /** `--branch`: the branch whose review enforcement is asked for. */
  branch?: string;
  /** `--api-url`. */
  apiUrl?: string;
}

/** What the command writes and how it ends. */
export interface DoctorRun {
  exitCode: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

/** What the verb calls. Replaced in tests only. */
export interface DoctorSeams {
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  resolveRef: (repo: string, ref: string) => string;
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  readEnforcement: (options: GitHubBranchOptions) => Promise<Enforcement>;
  readers: DoctorReaders;
}

function refusal(message: string): DoctorRun {
  return {
    exitCode: 2,
    stdout: "",
    stderr: `spec-gate: doctor: ${message}\n`,
  };
}

async function attempt(
  args: DoctorArgs,
  token: string,
  env: Readonly<Record<string, string | undefined>>,
  seams: DoctorSeams,
): Promise<DoctorRun> {
  if (args.repo === undefined || args.repo.trim() === "") {
    return refusal("--repo <dir> is required: the trusted checkout root");
  }
  if (args.defaultRef === undefined || args.defaultRef.trim() === "") {
    return refusal(
      "--default-ref <ref> is required: the full ref name of the default branch",
    );
  }
  let commit: string;
  try {
    commit = seams.resolveRef(args.repo, args.defaultRef);
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return refusal(
      "the repository or the default ref could not be read: --repo must be a git checkout and --default-ref a full ref name under refs/ that resolves to a commit",
    );
  }

  const asksHost =
    args.githubRepo !== undefined ||
    args.branch !== undefined ||
    args.apiUrl !== undefined;
  let host: HostAnswer;
  if (!asksHost) {
    host = { kind: "no-flags" };
  } else {
    if (args.githubRepo === undefined || args.branch === undefined) {
      return refusal(
        "--github-repo and --branch are given together, and --api-url only with them; the host was not asked",
      );
    }
    if (token === "") {
      return refusal(
        `--github-repo needs a token in the environment variable ${TOKEN_VARIABLE}; it is read from there only, never from an option`,
      );
    }
    const timeout = readHostTimeout(env);
    if (!timeout.ok) return refusal(timeout.message);
    try {
      const enforcement = await seams.readEnforcement({
        repository: args.githubRepo,
        branch: args.branch,
        token,
        timeoutMs: timeout.timeoutMs,
        ...(args.apiUrl !== undefined ? { apiUrl: args.apiUrl } : {}),
      });
      host = { kind: "answer", enforcement };
    } catch (err) {
      // The adapter names the option that does not fit or the request that
      // failed; neither holds the token.
      const text = err instanceof Error ? err.message : String(err);
      host = { kind: "failed", detail: text };
    }
  }

  const report: DoctorReport = checkDoctor(
    args.repo,
    commit,
    args.branch,
    host,
    seams.readers,
  );
  return {
    exitCode: report.ok ? 0 : 1,
    stdout: reportLine(report),
    stderr: "",
  };
}

/**
 * `run`, unless one of its outputs holds the token (see `holdsToken` in
 * `src/cli-host.ts`): then nothing of the run is passed on and the exit code
 * is 2.
 */
function withoutToken(run: DoctorRun, token: string): DoctorRun {
  if (!holdsToken(run.stdout, token) && !holdsToken(run.stderr, token)) {
    return run;
  }
  return refusal(
    "an output held the token and was withheld; nothing is reported",
  );
}

/**
 * Runs the verb. It never throws: an exception of the reads ends as exit 2
 * with its text on stderr.
 */
export async function runDoctor(
  args: DoctorArgs,
  env: Readonly<Record<string, string | undefined>>,
  seams: DoctorSeams = {
    resolveRef,
    readEnforcement: readBranchReviewEnforcement,
    readers: DEFAULT_READERS,
  },
): Promise<DoctorRun> {
  const token = readToken(env);
  let run: DoctorRun;
  try {
    run = await attempt(args, token, env, seams);
  } catch (err) {
    const text =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
    run = refusal(`unexpected error: ${text}`);
  }
  return withoutToken(run, token);
}
