/**
 * `spec-gate doctor` as a command: read-only, it reports the repository
 * prerequisites for an approved spec and writes nothing, locally or on the
 * host.
 *
 * The git flags `--repo` and `--default-ref` are required: every entry is read
 * at the commit the default ref names, never from the work tree (only the
 * ignore question, like `propose` and the `bindings-log` rule, is asked of the
 * working tree and the user's git configuration). `--repo` is resolved to the
 * checkout top level once, the way `repo-check` resolves it, so an entry read
 * from the work tree (the ignore question) is asked at the top level even when
 * `--repo` names a directory below it; only the resolved repository and commit
 * are used afterwards, and a resolution that refuses ends the run as a usage
 * error. The host flags `--github-repo` and `--branch` (and `--api-url` only
 * with them) are optional: given, the verb asks the same branch-level read
 * `init --github-repo` asks; absent, the review enforcement entry is `unknown`.
 * As in `init`, incomplete host flags and a missing token are refused before
 * any request is sent, the token comes from the environment variable
 * `GITHUB_TOKEN` and from nowhere else, and an output that would hold it is
 * withheld as a whole. A host option that does not fit is a usage error like a
 * malformed flag, refused before any request; only a request that was sent and
 * failed, or answered in a way the adapter could not use, leaves the entry
 * `unknown`. Unlike `init`, such a failed request does not end the run: that
 * one entry reads `unknown` and the others are still reported.
 *
 * Exit codes: 0 only when every entry is `met`, 1 when one is `not-met` or
 * `unknown`, 2 on a usage error or a refusal, with nothing on stdout.
 */
import { readHostTimeout, readToken, TOKEN_VARIABLE } from "../cli-host.js";
import { reportLine } from "../gate-version.js";
import { runHoldsToken } from "../terminal-text.js";
import {
  readBranchReviewEnforcement,
  type Enforcement,
  type GitHubBranchOptions,
} from "../host/index.js";
import { resolveGitInputs, type GitResolution } from "../lint/git/resolve.js";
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
  resolveGit: (repo: string, defaultRef: string) => GitResolution;
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  readEnforcement: (options: GitHubBranchOptions) => Promise<Enforcement>;
  readers: DoctorReaders;
}

/** A run, and the report behind its stdout, for the token check. */
type Reported = DoctorRun & { report?: object };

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
): Promise<Reported> {
  if (args.repo === undefined || args.repo.trim() === "") {
    return refusal("--repo <dir> is required: the trusted checkout root");
  }
  if (args.defaultRef === undefined || args.defaultRef.trim() === "") {
    return refusal(
      "--default-ref <ref> is required: the full ref name of the default branch",
    );
  }
  // `--repo` is resolved to the checkout top level once, as `repo-check` does
  // (`callerMeasures: true`: the verb measures no range, so a shallow clone or
  // several merge bases are not refused here). Every read afterwards, the
  // ignore question above all, uses the resolved repository and commit, never
  // the directory as given. A resolution that refuses is a usage error.
  const resolved = seams.resolveGit(args.repo, args.defaultRef);
  if (!resolved.ok) return refusal(resolved.message);
  if (resolved.git === undefined) {
    return refusal(
      "--repo and --default-ref must name a git checkout and a full ref name under refs/ that resolves to a commit",
    );
  }
  const repo = resolved.git.repo;
  const commit = resolved.git.reference;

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
    const options: GitHubBranchOptions = {
      repository: args.githubRepo,
      branch: args.branch,
      token,
      timeoutMs: timeout.timeoutMs,
      ...(args.apiUrl !== undefined ? { apiUrl: args.apiUrl } : {}),
    };
    // The adapter keeps the two failures apart by where it fails: an option
    // that does not fit (a repository that is not <owner>/<name>, a branch
    // that is not a branch name, an apiUrl that is not an https URL, a token
    // of a shape it refuses) throws synchronously, here, before it sends
    // anything, and is a usage error like a malformed flag; a request that was
    // sent and failed, or answered in a way the adapter could not use, rejects
    // the promise it returned, and only makes that one entry unknown. So the
    // synchronous throw is refused with exit 2 and no request, while a rejected
    // promise is a request that failed.
    let pending: Promise<Enforcement>;
    try {
      pending = seams.readEnforcement(options);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return refusal(
        `a host option is not valid, so no request was sent: ${text}`,
      );
    }
    try {
      const enforcement = await pending;
      host = { kind: "answer", enforcement };
    } catch (err) {
      // The request was sent and failed; the detail holds no token.
      const text = err instanceof Error ? err.message : String(err);
      host = { kind: "failed", detail: text };
    }
  }

  const report: DoctorReport = checkDoctor(
    repo,
    commit,
    args.branch,
    host,
    seams.readers,
  );
  return {
    exitCode: report.ok ? 0 : 1,
    stdout: reportLine(report),
    stderr: "",
    report,
  };
}

/**
 * `run`, unless one of its outputs or its report holds the token (see
 * `runHoldsToken` in `src/terminal-text.ts`): then nothing of the run is
 * passed on and the exit code is 2.
 */
function withoutToken({ report, ...run }: Reported, token: string): DoctorRun {
  if (!runHoldsToken(run, report, token)) return run;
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
    resolveGit: (repo, defaultRef) =>
      resolveGitInputs(repo, { repo, defaultRef }, { callerMeasures: true }),
    readEnforcement: readBranchReviewEnforcement,
    readers: DEFAULT_READERS,
  },
): Promise<DoctorRun> {
  const token = readToken(env);
  let run: Reported;
  try {
    run = await attempt(args, token, env, seams);
  } catch (err) {
    const text =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
    run = refusal(`unexpected error: ${text}`);
  }
  return withoutToken(run, token);
}
