/**
 * `spec-gate init` as a command: the install of `runInit`, and, when
 * `--github-repo` and `--branch` are given, one read of the host before it
 * that adds a `proposal` for `review_enforcement` to the report.
 *
 * Without the two flags nothing here reads the environment or asks a host:
 * the run is the install alone. With them the token comes from the
 * environment variable `GITHUB_TOKEN` and from nowhere else, as for
 * `approve-check`, and an output that would hold it is withheld as a whole.
 * After incomplete host flags, what the install would refuse about the
 * harness and the target directory is refused before a missing token is
 * refused and before any request is sent; then the host is asked, before the
 * install: when it cannot be asked or does not answer, the run is refused
 * and nothing is written.
 *
 * No path writes `.spec-gate/config.yaml`: the proposal is a field of the
 * report, and the settings stay a person's change.
 */
import { readHostTimeout, readToken, TOKEN_VARIABLE } from "../cli-host.js";
import { reportLine } from "../gate-version.js";
import { runHoldsToken } from "../terminal-text.js";
import {
  ENFORCEMENT_STATES,
  readBranchReviewEnforcement,
  type Enforcement,
  type GitHubBranchOptions,
} from "../host/index.js";
import type { InitCode } from "./errors.js";
import {
  checkInitInputs,
  runInit,
  type InitOptions,
  type InitOutcome,
} from "./index.js";
import { proposalFor, type InitProposal } from "./proposal.js";

/** The values of the command line, as texts. */
export interface InitArgs {
  /** `--harness`. */
  harness: string;
  /** `--target-dir`. */
  targetDir?: string;
  /** `--force`. */
  force?: boolean;
  /** `--agents-md`. */
  agentsMd?: boolean;
  /** `--github-repo`: `<owner>/<name>`. */
  githubRepo?: string;
  /** `--branch`: the branch whose review enforcement is asked for. */
  branch?: string;
  /** `--api-url`. */
  apiUrl?: string;
}

/** What the command writes and how it ends. */
export interface InitRun {
  exitCode: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

/** What the verb calls. Replaced in tests only. */
export interface InitSeams {
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  install: (options: InitOptions) => InitOutcome;
  // eslint-disable-next-line no-unused-vars
  readEnforcement: (options: GitHubBranchOptions) => Promise<Enforcement>;
}

function refusal(code: InitCode, message: string): InitRun {
  return {
    exitCode: 2,
    stdout: "",
    stderr: `spec-gate: init: ${code}: ${message}\n`,
  };
}

/** The install, and its report with `proposal` when there is one. */
function install(
  args: InitArgs,
  seams: InitSeams,
  proposal?: InitProposal,
): Installed {
  const result = seams.install({
    harness: args.harness,
    ...(args.targetDir !== undefined ? { targetDir: args.targetDir } : {}),
    ...(args.force === true ? { force: true } : {}),
    ...(args.agentsMd === true ? { agentsMd: true } : {}),
  });
  if (!result.ok) return { run: refusal(result.code, result.message) };
  const report =
    proposal === undefined ? result.report : { ...result.report, proposal };
  return {
    run: {
      exitCode: result.report.ok ? 0 : 1,
      stdout: reportLine(report),
      stderr: "",
    },
    report,
  };
}

/** A run, and the report behind its stdout, for the token check. */
interface Installed {
  run: InitRun;
  report?: object;
}

/** A run, and whether it reached the install: before the install nothing is written. */
interface Attempt extends Installed {
  installed: boolean;
}

/** A run that ended before the install. */
const unwritten = (run: InitRun): Attempt => ({ run, installed: false });

/**
 * The run with the host flags: what the install would refuse about the
 * harness and the target directory first, so that a wrong call sends no
 * request; then the host; then the install.
 */
async function withProposal(
  args: InitArgs,
  token: string,
  env: Readonly<Record<string, string | undefined>>,
  seams: InitSeams,
): Promise<Attempt> {
  if (args.githubRepo === undefined || args.branch === undefined) {
    return unwritten(
      refusal(
        "host_flags_incomplete",
        "--github-repo and --branch are given together, and --api-url only with them; the host was not asked and nothing was written",
      ),
    );
  }
  const inputs = checkInitInputs({
    harness: args.harness,
    ...(args.targetDir !== undefined ? { targetDir: args.targetDir } : {}),
  });
  if (!inputs.ok) return unwritten(refusal(inputs.code, inputs.message));
  if (token === "") {
    return unwritten(
      refusal(
        "token_missing",
        `--github-repo needs a token in the environment variable ${TOKEN_VARIABLE}; it is read from there only, never from an option; nothing was written`,
      ),
    );
  }
  const timeout = readHostTimeout(env);
  if (!timeout.ok) {
    return unwritten(
      refusal("host_failed", `${timeout.message}; nothing was written`),
    );
  }
  let enforcement: unknown;
  try {
    enforcement = await seams.readEnforcement({
      repository: args.githubRepo,
      branch: args.branch,
      token,
      timeoutMs: timeout.timeoutMs,
      ...(args.apiUrl !== undefined ? { apiUrl: args.apiUrl } : {}),
    });
  } catch (err) {
    // The adapter names the option that does not fit, or the request that
    // failed; neither holds the token.
    const text = err instanceof Error ? err.message : String(err);
    return unwritten(refusal("host_failed", `${text}; nothing was written`));
  }
  const state = ENFORCEMENT_STATES.find((known) => known === enforcement);
  if (state === undefined) {
    return unwritten(
      refusal(
        "host_failed",
        "the host adapter returned no enforcement state; nothing was written",
      ),
    );
  }
  return {
    ...install(args, seams, proposalFor(args.branch, state)),
    installed: true,
  };
}

/**
 * The run of `attempt`, unless one of its outputs or its report holds the
 * token (see `runHoldsToken` in `src/terminal-text.ts`): then nothing of the
 * run is passed on and the exit code is 2. The line says whether the install was reached.
 */
function withoutToken(attempt: Attempt, token: string): InitRun {
  const { run, report } = attempt;
  if (!runHoldsToken(run, report, token)) return run;
  return refusal(
    "output_withheld",
    attempt.installed
      ? "an output held the token and was withheld; nothing is reported, and files may have been written"
      : "an output held the token and was withheld; nothing is reported, and nothing was written",
  );
}

/** Runs the verb. */
export async function runInitCommand(
  args: InitArgs,
  env: Readonly<Record<string, string | undefined>>,
  seams: InitSeams = {
    install: runInit,
    readEnforcement: readBranchReviewEnforcement,
  },
): Promise<InitRun> {
  const asksHost =
    args.githubRepo !== undefined ||
    args.branch !== undefined ||
    args.apiUrl !== undefined;
  // Without a host flag the run is the install alone: no token is read and
  // no host is asked.
  if (!asksHost) return install(args, seams).run;
  const token = readToken(env);
  return withoutToken(await withProposal(args, token, env, seams), token);
}
