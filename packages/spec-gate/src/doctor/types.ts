/**
 * The report of `spec-gate doctor` (`spec-gate-doctor/1`): the repository
 * prerequisites for an approved spec, read before the first intake, one entry
 * per prerequisite in a fixed order with a stable id, a state and a reason, an
 * overall `ok` and the gate version last.
 *
 * A state is one of three: `met` when a source was read and proved the
 * prerequisite, `not-met` when a source was read and showed the prerequisite
 * is not met, and `unknown` when the source could not be read or did not
 * answer. An entry is never `met` for a source that was not read: the one
 * place a reader's result becomes a state is `stateOf` in `check.ts`, and its
 * default is `unknown`.
 */
export const DOCTOR_FORMAT = "spec-gate-doctor/1";

/** The state of one prerequisite. */
export const DOCTOR_STATES = ["met", "not-met", "unknown"] as const;
export type DoctorState = (typeof DOCTOR_STATES)[number];

/**
 * The prerequisites, in the fixed order the report lists them: the review the
 * host enforces on the default branch, an approver that is not an agent
 * identity, a `bindings.log` that git does not ignore, and a command set and
 * a settings file that are present and valid at the default ref.
 */
export const DOCTOR_ENTRY_IDS = [
  "review_enforcement",
  "approver",
  "bindings_log",
  "command_set",
  "settings",
] as const;
export type DoctorEntryId = (typeof DOCTOR_ENTRY_IDS)[number];

export interface DoctorEntry {
  id: DoctorEntryId;
  state: DoctorState;
  /** Why this state, in one text; a stable phrase per case. */
  reason: string;
}

export interface DoctorReport {
  format: typeof DOCTOR_FORMAT;
  /** True only when every entry is `met`. */
  ok: boolean;
  /** One entry per prerequisite, in the order of `DOCTOR_ENTRY_IDS`. */
  entries: DoctorEntry[];
}
