import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** The most bytes any read of the kit takes from one file or from stdin. */
export const MAX_READ_BYTES = 8 * 1024 * 1024;

/**
 * The most bytes `validate-briefing` and `validate-review-report` take from
 * their input. Parsing is the expensive part of those two commands, and their
 * inputs are a briefing and a reviewer return, which are short: the bound is
 * put on the read, before any parsing, so an oversized input is refused
 * quickly instead of parsed.
 */
export const VALIDATOR_INPUT_LIMIT_BYTES = 256 * 1024;

/** How a message says that an input is larger than `limitBytes`. */
function overReadLimit(limitBytes: number): string {
  const kib = limitBytes / 1024;
  const unit = kib % 1024 === 0 ? `${kib / 1024} MiB` : `${kib} KiB`;
  return `over the read limit of ${limitBytes} bytes (${unit})`;
}

/** How a message says that an input is too large. */
export const OVER_READ_LIMIT = overReadLimit(MAX_READ_BYTES);

/** Raised instead of reading on when an input holds more than its limit. */
export class FileTooLargeError extends Error {
  /** The file as the caller named it, or `stdin`. */
  readonly path: string;
  readonly limitBytes: number;

  constructor(path: string, limitBytes: number = MAX_READ_BYTES) {
    super(`${path} is ${overReadLimit(limitBytes)}`);
    this.name = "FileTooLargeError";
    this.path = path;
    this.limitBytes = limitBytes;
  }
}

/** Raised when a path that must be a regular file is something else. */
export class NotRegularFileError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path} is not a regular file`);
    this.name = "NotRegularFileError";
    this.path = path;
  }
}

export interface BoundedReadOptions {
  /**
   * Refuse a symbolic link at `path` itself (`ELOOP`). Links above it are the
   * caller's to check; `TargetFs` does.
   */
  noFollow?: boolean;
  /**
   * Accept a pipe or a device, for an input the operator names on the command
   * line (`<(command)`, `/dev/stdin`). Like any command that is given a pipe,
   * the read then waits for its writer.
   */
  allowStream?: boolean;
  /**
   * Read at most this many bytes instead of {@link MAX_READ_BYTES}, for a
   * command that bounds its own input. A refusal names it.
   */
  maxBytes?: number;
}

// Both flags are absent on Windows.
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

const FIRST_BUFFER_BYTES = 64 * 1024;

/** Blocks for a moment; a non-blocking pipe or stdin has no data yet. */
function pause(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}

/**
 * Reads `fd` to its end. The bytes read decide, never the size `stat` gives:
 * a pipe reports 0, and a file can grow while it is read.
 */
function readToEnd(fd: number, name: string, limitBytes: number): Buffer {
  let buffer = Buffer.allocUnsafe(FIRST_BUFFER_BYTES);
  let length = 0;
  for (;;) {
    if (length > limitBytes) throw new FileTooLargeError(name, limitBytes);
    if (length === buffer.length) {
      const grown = Buffer.allocUnsafe(
        Math.min(buffer.length * 2, limitBytes + 1),
      );
      buffer.copy(grown);
      buffer = grown;
    }
    let count: number;
    try {
      count = readSync(fd, buffer, length, buffer.length - length, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      pause();
      continue;
    }
    if (count === 0) return buffer.subarray(0, length);
    length += count;
  }
}

/**
 * Reads a file the kit does not own: opened without blocking, so a named pipe
 * cannot hang the command, checked to be a regular file on the open
 * descriptor, and read up to `maxBytes` ({@link MAX_READ_BYTES} when the
 * caller sets no lower bound). With `allowStream` the open waits for the
 * writer of a pipe and any kind of file is read. `source` is a path, or `0`
 * for stdin.
 */
export function readBytesBounded(
  source: string | 0,
  options: BoundedReadOptions = {},
): Buffer {
  const limitBytes = options.maxBytes ?? MAX_READ_BYTES;
  if (source === 0) return readToEnd(0, "stdin", limitBytes);
  // Exactly one open: it lets a waiting writer of a pipe go on, and that writer
  // may be done and gone before a second open. Not without blocking for a pipe
  // the operator named: with no writer yet, its first read looks like the end.
  const fd = openSync(
    source,
    constants.O_RDONLY |
      (options.allowStream ? 0 : NONBLOCK) |
      (options.noFollow ? NOFOLLOW : 0),
  );
  try {
    if (!options.allowStream && !fstatSync(fd).isFile()) {
      throw new NotRegularFileError(source);
    }
    return readToEnd(fd, source, limitBytes);
  } finally {
    closeSync(fd);
  }
}

/** {@link readBytesBounded}, decoded as UTF-8. */
export function readTextBounded(
  source: string | 0,
  options: BoundedReadOptions = {},
): string {
  return readBytesBounded(source, options).toString("utf8");
}

/**
 * Reads the input of `validate-briefing` or `validate-review-report`: a file
 * the operator names or stdin, up to {@link VALIDATOR_INPUT_LIMIT_BYTES}.
 */
export function readValidatorInputText(source: string | 0): string {
  return readTextBounded(source, {
    allowStream: true,
    maxBytes: VALIDATOR_INPUT_LIMIT_BYTES,
  });
}
