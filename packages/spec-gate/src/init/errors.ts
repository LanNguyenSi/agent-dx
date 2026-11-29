/**
 * The refusals of `spec-gate init`. Every one maps to exit 2 and names a
 * relative path or an asset, never a value the person typed.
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
  | "write_failed"
  | "platform_unsupported"
  | "asset_invalid";

export class InitError extends Error {
  readonly code: InitCode;

  constructor(code: InitCode, message: string) {
    super(message);
    this.name = "InitError";
    this.code = code;
  }
}
