/**
 * The report of `spec-gate drift` (`spec-gate-drift/1`): for a merged
 * proposed spec, every path that changed between the spec's `base_commit`
 * and the `--to` commit and that a binding path or a Non-goal `paths` entry
 * covers. The verb never reports "no drift" for a path set it could not
 * read: a range it cannot measure, an input it cannot resolve and a path
 * entry it cannot judge are refusals (exit 2), not an empty `hits`.
 *
 * The field order of every object below is the order of the JSON line, and
 * every list is sorted; the derivation of each field is documented in
 * `docs/drift.md`.
 */
export const DRIFT_FORMAT = "spec-gate-drift/1";

/**
 * The gap every report carries: `discovery.md` is free text with no path
 * grammar, so a change it describes is never matched against a path and is
 * never reported as drift.
 */
export const DRIFT_GAPS = ["discovery-not-read"] as const;

export interface DriftHit {
  /** The changed path, relative to the repository root. */
  path: string;
  /** The Non-goal IDs whose `paths` entries cover the path. */
  nongoals: string[];
  /** The TP IDs whose binding `file` equals the path or `fixtures` cover it. */
  bindings: string[];
}

export interface DriftReport {
  format: typeof DRIFT_FORMAT;
  /** The spec id. */
  spec: string;
  /** The merged spec's `base_commit`. */
  base_commit: string;
  /** The `--to` commit the changes are measured to. */
  to: string;
  /**
   * Present, and `true`, only when the run was given `--allow-unmerged`:
   * `to` need not be on the default branch, so the report is no check of
   * merged work. A report without the flag does not carry the field.
   */
  allow_unmerged?: true;
  /** The covered changed paths, sorted by path. */
  hits: DriftHit[];
  /** The Non-goal IDs that cover at least one hit. */
  interrupt_candidates: string[];
  /** The Non-goal IDs that name no `paths` entry: review only, never a hit. */
  review_only: string[];
  /** The gaps of the check; always `["discovery-not-read"]`. */
  gaps: string[];
}

export interface DriftRequest {
  /** `--repo`: the trusted checkout root. */
  repo: string;
  /** `--default-ref`: a full ref name of the fetched default branch. */
  defaultRef: string;
  /** `--to`: the full id of the commit changes are measured to. */
  to: string;
  /**
   * `--allow-unmerged`: accept a `--to` that is not on `--default-ref`. The
   * spec, test plan and bindings are then read from the `--default-ref`
   * commit alone and the work tree copies are not compared; every other
   * refusal stays.
   */
  allowUnmerged?: boolean;
  /** How many arguments and options the command line held that the verb does not know. */
  unknownArguments?: number;
}

export type DriftResult =
  | { ok: true; report: DriftReport }
  | { ok: false; code: string; message: string };
