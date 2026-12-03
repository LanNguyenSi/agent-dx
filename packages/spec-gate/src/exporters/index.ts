/**
 * `spec-gate export`: a deterministic slicer briefing (`--format ow`) from
 * a merged proposed spec, and the check that a slicer return names every
 * qualified id of a spec (`--check`). Neither reads the network, writes
 * anything, or runs a command: export reads the spec files, the bindings
 * and the reference commit, computes the canonical digest, and prints or
 * compares.
 *
 * The export is not gated on an approval. It reads the `approval` level of
 * `.spec-gate/config.yaml` at the `--default-ref` commit and, when that
 * level is `none`, starts the briefing with a comment line that says so.
 */
import { computeSpecDigest, DigestError } from "../canonical/index.js";
import { approvalSettingAt } from "../lint/git/config.js";
import { ExportError } from "./errors.js";
import type { ExportErrorCode } from "./errors.js";
import { loadMergedSpecDir } from "./merged.js";
import { OW_FORMAT, buildOwExport } from "./ow.js";

export { ExportError } from "./errors.js";
export type { ExportErrorCode } from "./errors.js";
export { checkSlicerReturn, containsQualifiedId } from "./check.js";
export type { CheckOutcome } from "./check.js";
export { OW_FORMAT, QUALIFIED_ID_CONSTRAINT } from "./ow.js";

export interface ExportRequest {
  /** `--format`: the briefing format; `ow` is the only one. */
  format?: string;
  /** `--repo`: the trusted checkout root. */
  repo?: string;
  /** `--default-ref`: full ref name of the branch the spec must be merged on. */
  defaultRef?: string;
}

/**
 * The first line of a briefing whose repository says `approval: none` at the
 * default ref: a YAML comment, so the document below it is the briefing it
 * always was.
 */
export const EXPORT_NOT_APPROVED_LINE =
  "# not approved (approval: none): .spec-gate/config.yaml at the default ref switches the approval off, so no approval stands behind this spec";

/** The first line of a briefing whose settings at the default ref cannot be read or do not parse. */
export const EXPORT_APPROVAL_UNREADABLE_LINE =
  "# approval level not readable (.spec-gate/config.yaml at the default ref cannot be read or does not parse)";

/** The line the approval level of the default ref puts before the briefing, with its line feed; empty for `required`. */
function approvalLine(repo: string, commit: string): string {
  const level = approvalSettingAt(repo, commit);
  if (level === "none") return `${EXPORT_NOT_APPROVED_LINE}\n`;
  if (level === "unreadable") return `${EXPORT_APPROVAL_UNREADABLE_LINE}\n`;
  return "";
}

export type ExportOutcome =
  | { ok: true; text: string }
  | { ok: false; code: ExportErrorCode; message: string };

/** Build the `ow` briefing of a merged proposed spec. */
export function exportSpecDir(
  specDir: string,
  request: ExportRequest,
): ExportOutcome {
  try {
    if (request.format === undefined) {
      throw new ExportError(
        "usage",
        "export needs --format ow or --check <slicer-return.yaml>",
      );
    }
    if (request.format !== OW_FORMAT) {
      throw new ExportError(
        "usage",
        `--format ${JSON.stringify(request.format)} is not a format of spec-gate export; the only format is ${OW_FORMAT}`,
      );
    }
    const inputs = loadMergedSpecDir(specDir, request);
    let digest: string;
    try {
      digest = computeSpecDigest(specDir, { repo: request.repo });
    } catch (err) {
      if (!(err instanceof DigestError)) throw err;
      throw new ExportError(
        "digest-failed",
        `the digest of the spec could not be computed: ${err.message}`,
      );
    }
    const briefing = buildOwExport(inputs, digest);
    return {
      ok: true,
      text: approvalLine(inputs.toplevel, inputs.commit) + briefing,
    };
  } catch (err) {
    if (!(err instanceof ExportError)) throw err;
    return { ok: false, code: err.code, message: err.message };
  }
}
