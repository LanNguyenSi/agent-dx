/**
 * `spec-gate doctor`: the repository prerequisites for an approved spec, read
 * before the first intake. Every reader is read-only and reuses what the other
 * verbs already have: the review enforcement is the branch-level read
 * `init --github-repo` uses (its answer is handed in, the host read lives in
 * `verb.ts`), the settings are read at the default ref with the same loader
 * `approve-check` reads condition 5 from, the command set is read at the
 * default ref the way the digest reads it, the approver comparison is the wide
 * one of `approve/logins.ts`, and the ignore question is the same
 * `git check-ignore` `propose` and the `bindings-log` rule ask.
 *
 * The one invariant this file enforces: an entry is `met` only when its source
 * was read and proved the prerequisite. Every missing answer, error or unread
 * source is `unknown`, and the one place a reader's result becomes a state is
 * `stateOf`; its default branch returns `unknown`, so a reader that returns
 * anything other than a proven `true` or `false` can never show up as `met`.
 */
import { sameAccount } from "../approve/logins.js";
import {
  DEFAULT_SPECS_ROOT,
  parseCommandSet,
  parseConfig,
  type SpecGateConfig,
} from "../formats/index.js";
import type { Enforcement } from "../host/index.js";
import { CONFIG_PATH } from "../lint/git/config.js";
import {
  checkIgnore,
  describeIgnore,
  type IgnoreVerdict,
} from "../lint/git/exec.js";
import { LintGitError, readBlobAtCommit } from "../lint/git/index.js";
import {
  DOCTOR_ENTRY_IDS,
  DOCTOR_FORMAT,
  type DoctorEntry,
  type DoctorEntryId,
  type DoctorReport,
  type DoctorState,
} from "./types.js";

export { CONFIG_PATH };

/** `.spec-gate/commands.yaml`: the command set, read at the default ref. */
export const COMMANDS_PATH = ".spec-gate/commands.yaml";

/** The log name whose ignoring is asked about. */
const BINDINGS_LOG = "bindings.log";

/**
 * A spec-directory name that does not exist in any real repository, used to
 * ask git whether a new `<root>/<name>/bindings.log` below the spec root would
 * be ignored. A name shaped like a real spec id, so an ignore rule that
 * matches it is one that would match a real spec's log too; a name that is not
 * tracked, because a tracked log is never reported as ignored.
 */
const PROBE_SPEC = "spec-gate-doctor";

/** A reader's answer: read with a verdict, or not read. */
type Read =
  | { readonly read: true; readonly met: boolean; readonly reason: string }
  | { readonly read: false; readonly reason: string };

/**
 * The one place a reader's result becomes a state. Only a source that was read
 * yields `met` or `not-met`; everything else, including a source that could not
 * be read or did not answer, is `unknown`. The default branch is the safety
 * net: an answer that is neither a proven `true` nor a proven `false` is never
 * `met`.
 */
function stateOf(result: Read): DoctorState {
  if (result.read === true) return result.met ? "met" : "not-met";
  return "unknown";
}

function entryOf(id: DoctorEntryId, result: Read): DoctorEntry {
  return { id, state: stateOf(result), reason: result.reason };
}

/** What the settings at the default ref did. */
type ConfigState =
  | { kind: "ok"; value: SpecGateConfig }
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "unreadable" };

/** What the host said about review enforcement, as `verb.ts` reports it. */
export type HostAnswer =
  | { kind: "no-flags" }
  | { kind: "failed"; detail: string }
  | { kind: "answer"; enforcement: Enforcement };

/** The readers `checkDoctor` calls, so a test can show it an unreadable source. */
export interface DoctorReaders {
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  readBlob: (repo: string, commit: string, repoPath: string) => string;
  // eslint-disable-next-line no-unused-vars
  ignoreVerdict: (repo: string, repoPath: string) => IgnoreVerdict;
}

/** The default readers: the real git reads the other verbs use. */
export const DEFAULT_READERS: DoctorReaders = {
  readBlob: readBlobAtCommit,
  ignoreVerdict: checkIgnore,
};

function loadConfig(
  repo: string,
  commit: string,
  readers: DoctorReaders,
): ConfigState {
  let text: string;
  try {
    text = readers.readBlob(repo, commit, CONFIG_PATH);
  } catch (err) {
    if (err instanceof LintGitError && err.code === "path-missing") {
      return { kind: "absent" };
    }
    return { kind: "unreadable" };
  }
  const parsed = parseConfig(text);
  return parsed.ok ? { kind: "ok", value: parsed.value } : { kind: "invalid" };
}

/** The review enforcement host answer, mapped to a state. */
function reviewEnforcement(
  branch: string | undefined,
  answer: HostAnswer,
): Read {
  if (answer.kind === "no-flags") {
    return {
      read: false,
      reason:
        "--github-repo and --branch were not given, so the host was not asked whether a review is enforced; run the verb with them and a token in GITHUB_TOKEN to check this prerequisite",
    };
  }
  if (answer.kind === "failed") {
    return {
      read: false,
      reason: `the host could not be asked about the review enforcement of branch ${JSON.stringify(branch ?? "")} (the request failed: ${answer.detail}); the state is unknown, because the host was not reached: this prerequisite is neither confirmed nor denied`,
    };
  }
  const where = `on branch ${JSON.stringify(branch ?? "")}`;
  if (answer.enforcement === "enforced") {
    return {
      read: true,
      met: true,
      reason: `the host enforces a review ${where}: a ruleset or the branch protection requires an approving review`,
    };
  }
  if (answer.enforcement === "not-enforced") {
    return {
      read: true,
      met: false,
      reason: `the host read the rules ${where} and none requires an approving review: a review rule is needed, a ruleset or a branch protection that requires one`,
    };
  }
  return {
    read: false,
    reason: `the host could not read whether a review is enforced ${where}: the token may not read the rulesets and the branch protection, or the branch has no ruleset and no classic protection at all, which reads the same way`,
  };
}

/** The approver prerequisite, compared as condition 5 of `approve-check` does. */
function approver(config: ConfigState): Read {
  const caveat =
    "the verb reads .spec-gate/config.yaml at the default ref and cannot know which account an agent actually uses";
  if (config.kind === "unreadable") {
    return {
      read: false,
      reason: `${CONFIG_PATH} at the default ref could not be read, so the approvers and agent identities could not be compared`,
    };
  }
  if (config.kind === "invalid") {
    return {
      read: false,
      reason: `${CONFIG_PATH} at the default ref does not parse, so the approvers and agent identities could not be compared`,
    };
  }
  const approvers = config.kind === "ok" ? config.value.approvers : [];
  const agents = config.kind === "ok" ? config.value.agent_identities : [];
  const disabled =
    config.kind === "ok" && config.value.approval === "none"
      ? " The settings say approval: none; the entries are reported as they read and that setting is named here."
      : "";
  if (agents.length === 0) {
    return {
      read: true,
      met: false,
      reason: `agent_identities is empty at the default ref: nothing tells an agent's approve from a person's; ${caveat}${disabled}`,
    };
  }
  if (approvers.length === 0) {
    return {
      read: true,
      met: false,
      reason: `approvers is empty at the default ref: no person's approval would count; ${caveat}${disabled}`,
    };
  }
  const both = agents
    .filter((agent) => approvers.some((acc) => sameAccount(agent, acc)))
    .sort();
  if (both.length > 0) {
    return {
      read: true,
      met: false,
      reason: `an agent identity is also an approver at the default ref: ${both.join(", ")}; ${caveat}${disabled}`,
    };
  }
  return {
    read: true,
    met: true,
    reason: `approvers and agent_identities are both non-empty and share no account at the default ref; ${caveat}${disabled}`,
  };
}

/** Whether git would ignore a new log below the configured spec root. */
function bindingsLog(
  repo: string,
  config: ConfigState,
  readers: DoctorReaders,
): Read {
  if (config.kind === "unreadable") {
    return {
      read: false,
      reason: `${CONFIG_PATH} at the default ref could not be read, so the spec root the log lies under is not known`,
    };
  }
  if (config.kind === "invalid") {
    return {
      read: false,
      reason: `${CONFIG_PATH} at the default ref does not parse, so the spec root the log lies under is not known`,
    };
  }
  const root =
    config.kind === "ok" ? config.value.specs_root : DEFAULT_SPECS_ROOT;
  const probe = `${root}/${PROBE_SPEC}/${BINDINGS_LOG}`;
  const from =
    "(the ignore rules are read from the working tree and the user's git configuration, while the settings are read at the default ref)";
  try {
    const verdict = readers.ignoreVerdict(repo, probe);
    if (verdict.ignored) {
      return {
        read: true,
        met: false,
        reason: `a new <spec root>/*/${BINDINGS_LOG} would be ignored by git (${describeIgnore(verdict)}); the log must be committed with the spec, so add an exception such as !${root}/*/${BINDINGS_LOG} ${from}`,
      };
    }
    return {
      read: true,
      met: true,
      reason: `git would not ignore a new ${BINDINGS_LOG} below the spec root ${root}/ ${from}`,
    };
  } catch {
    return {
      read: false,
      reason: `whether a new ${BINDINGS_LOG} below the spec root ${root}/ is ignored could not be read from git`,
    };
  }
}

/** The command set at the default ref. */
function commandSet(
  repo: string,
  commit: string,
  readers: DoctorReaders,
): Read {
  let text: string;
  try {
    text = readers.readBlob(repo, commit, COMMANDS_PATH);
  } catch (err) {
    if (err instanceof LintGitError && err.code === "path-missing") {
      return {
        read: true,
        met: false,
        reason: `${COMMANDS_PATH} is absent at the default ref: there is no command a runner can run`,
      };
    }
    return {
      read: false,
      reason: `${COMMANDS_PATH} at the default ref could not be read`,
    };
  }
  const parsed = parseCommandSet(text);
  if (!parsed.ok) {
    return {
      read: true,
      met: false,
      reason: `${COMMANDS_PATH} at the default ref does not parse`,
    };
  }
  return {
    read: true,
    met: true,
    reason: `${COMMANDS_PATH} at the default ref is present and valid`,
  };
}

/** The settings file at the default ref. */
function settings(config: ConfigState): Read {
  const disabled =
    config.kind === "ok" && config.value.approval === "none"
      ? " The settings say approval: none; the other entries are reported as they read and that setting is named in their reasons."
      : "";
  switch (config.kind) {
    case "ok":
      return {
        read: true,
        met: true,
        reason: `${CONFIG_PATH} at the default ref is present and valid${disabled}`,
      };
    case "absent":
      return {
        read: true,
        met: false,
        reason: `${CONFIG_PATH} is absent at the default ref: the repository has set no approvers, agent identities or spec root`,
      };
    case "invalid":
      return {
        read: true,
        met: false,
        reason: `${CONFIG_PATH} at the default ref does not parse`,
      };
    default:
      return {
        read: false,
        reason: `${CONFIG_PATH} at the default ref could not be read`,
      };
  }
}

/** The report for one repository at one default commit. */
export function checkDoctor(
  repo: string,
  commit: string,
  branch: string | undefined,
  host: HostAnswer,
  readers: DoctorReaders = DEFAULT_READERS,
): DoctorReport {
  const config = loadConfig(repo, commit, readers);
  const entries: DoctorEntry[] = [
    entryOf("review_enforcement", reviewEnforcement(branch, host)),
    entryOf("approver", approver(config)),
    entryOf("bindings_log", bindingsLog(repo, config, readers)),
    entryOf("command_set", commandSet(repo, commit, readers)),
    entryOf("settings", settings(config)),
  ];
  // `entries` is built in the order of DOCTOR_ENTRY_IDS; assert it so a future
  // edit cannot reorder the report against the contract.
  if (
    entries.length !== DOCTOR_ENTRY_IDS.length ||
    entries.some((e, i) => e.id !== DOCTOR_ENTRY_IDS[i])
  ) {
    throw new Error("doctor: the entries do not match the fixed order");
  }
  return {
    format: DOCTOR_FORMAT,
    ok: entries.every((entry) => entry.state === "met"),
    entries,
  };
}
