/**
 * The report of `spec-gate plan-evidence` (`spec-gate-evidence-plan/1`): for
 * one phase, the command a runner outside spec-gate runs for each test-plan
 * row, with the digest, selector and evidence file an envelope of that run
 * must carry. The verb runs nothing and writes nothing.
 *
 * The field order of every object below is the order of the JSON line; the
 * derivation of each field is documented in `docs/commands.md`.
 */
import type { EvidencePhase, TestPlanKind } from "../formats/index.js";

export const PLAN_EVIDENCE_FORMAT = "spec-gate-evidence-plan/1";

/**
 * Why a row that should be planned has no plan, one code per row:
 * - `command-unknown`: a `static` row whose `check_command_ref` names no
 *   command of the set;
 * - `selector-missing`: a row that is not `static` and whose binding has no
 *   selector (or that has no binding);
 * - `selector-command-missing`: a selector-bound row while no command of the
 *   set carries the `{selector}` placeholder.
 */
export const BLOCKED_REASONS = [
  "command-unknown",
  "selector-missing",
  "selector-command-missing",
] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

export interface PlannedRow {
  /** The test-plan row ID. */
  id: string;
  kind: TestPlanKind;
  /** The name of the command in `.spec-gate/commands.yaml` at `commands_ref`. */
  command: string;
  /** The argv template of the command, `{selector}` still in it where the set has it. */
  argv: string[];
  /** The binding selector to substitute, `null` for a `static` row. */
  selector: string | null;
  /** The `commands_digest` an envelope of this row must carry. */
  commands_digest: string;
  /** The evidence file of the row, relative to the spec directory. */
  evidence_file: string;
}

export interface BlockedRow {
  id: string;
  reason: BlockedReason;
}

export interface EvidencePlan {
  format: typeof PLAN_EVIDENCE_FORMAT;
  /** The spec id. */
  spec: string;
  phase: EvidencePhase;
  /** The spec's `base_commit`: the commit a `baseline` run is made at. */
  base_commit: string;
  /** The spec's `commands_ref`, the commit the command set was read at. */
  commands_ref: string;
  /** The `discovery` argv of the command set, `null` when it has none. */
  discovery_argv: string[] | null;
  rows: PlannedRow[];
  blocked: BlockedRow[];
}

export interface PlanEvidenceRequest {
  /** `--phase`: `baseline` or `closure`. */
  phase: string;
  /** `--repo`: the trusted checkout root. */
  repo: string;
  /** `--default-ref`: a full ref name of the fetched default branch. */
  defaultRef: string;
  /** How many arguments and options the command line held that the verb does not know. */
  unknownArguments?: number;
}

export type PlanEvidenceResult =
  | { ok: true; plan: EvidencePlan }
  | { ok: false; code: string; message: string };
