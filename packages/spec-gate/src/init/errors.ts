/**
 * The refusals of `spec-gate init`. Every one maps to exit 2 and names a
 * relative path or an asset, never a value the person typed. The one
 * exception is `host_failed`: it carries the message of the host adapter,
 * which may name the repository and the branch that were asked about (both
 * checked against the adapter's patterns first), and never the token.
 */
export type InitCode =
  | "unknown_harness"
  | "empty_target_dir"
  | "target_not_found"
  | "target_not_a_directory"
  | "path_is_a_symlink"
  | "path_escapes_target"
  | "path_not_a_directory"
  | "path_not_a_regular_file"
  | "path_not_readable"
  | "path_not_writable"
  | "file_too_large"
  | "file_not_utf8"
  | "write_failed"
  | "platform_unsupported"
  | "asset_invalid"
  | "host_flags_incomplete"
  | "token_missing"
  | "host_failed"
  | "output_withheld";

export class InitError extends Error {
  readonly code: InitCode;

  constructor(code: InitCode, message: string) {
    super(message);
    this.name = "InitError";
    this.code = code;
  }
}
