// Reading stdin has to both terminate and produce something. `check` with
// no path (or a bare "-") scans content piped in on stdin, and
// `--stdin-path` only names that piped content, so a caller who meant to
// scan a file but piped nothing in has two ways to go wrong, and both used
// to pass silently:
//
//   - stdin ends with no content at all (an interactive TTY, `< /dev/null`,
//     `printf "" |`, a whitespace-only body). That produced a clean,
//     green report over an empty document -- exit 0, "0 violations" --
//     which reads as "checked, nothing found" rather than "nothing was
//     checked". Emptiness, not TTY-ness, is the predicate for this (checked
//     by the caller in cli.ts, not here).
//   - stdin never writes anything at all: an inherited, non-TTY stream with
//     no writer, which is what a CI step or an agent harness spawning the
//     CLI with stdio inherited hands it. That hung forever with no output.
//
// The second is bounded by a FIRST-BYTE timeout that is armed once, before
// the first byte, and cleared for good the moment any data arrives -- it is
// never re-armed. The guard exists only for a stdin with no writer at all;
// once a producer has proven it is alive by writing something, this reader
// trusts it to keep going and waits for `end` without a bound. The
// trade-off: a producer that writes some data and then stalls forever
// mid-stream (rather than never starting) is an ordinary pipe hang again,
// not a bounded usage error -- unlike the never-written case, that shape is
// indistinguishable from a producer that is just slow: once data is known
// to be arriving, any fixed mid-stream bound is either too short (a false
// timeout on somebody's slow write) or too long to protect anything. 10s is
// far above any of the documented producers (a `git log`, a file redirect,
// a heredoc), and SLOP_DETECTOR_STDIN_TIMEOUT_MS overrides it (it exists so
// the bounded stdin shapes are cheap to pin in `test/cli.test.ts`; the
// default must stand on its own without a caller setting anything).
//
// Piped content is also capped in SIZE, like every file a scan reads: once
// the bytes seen exceed MAX_FILE_BYTES the reader stops (pause, reject) and
// the run ends through the same usage-error path and exit code as the
// "no content" stdin errors above, naming the limit. Bytes, not characters:
// the limit guards memory and work, so it counts the RAW BYTES delivered on
// the wire (each Buffer chunk's `.length`), exactly what an oversized file's
// `stat`/read size costs a file scan. Decoding happens separately, through
// a `StringDecoder` (what `setEncoding("utf8")` would use), so a character
// split across chunk boundaries is still decoded whole across the chunks
// that carry it, invalid bytes still decode to U+FFFD as they did with
// `setEncoding`, and a leading BOM decodes to its leading U+FEFF as it
// did -- yet invalid bytes never inflate the counted size the way
// re-encoding U+FFFD would: the same 0xFF bytes are measured the same
// whether they arrive on stdin or on disk. The limit is not configurable,
// same as the file limit, and input of exactly the limit is scanned.

import { StringDecoder } from "node:string_decoder";
import { MAX_FILE_BYTES } from "./util/bounded-read.js";

export const DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS = 10_000;

/**
 * Resolves the first-byte bound from `SLOP_DETECTOR_STDIN_TIMEOUT_MS`,
 * falling back to `DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS` when the variable
 * is unset, not a finite number, or not strictly positive. Takes `env` as a
 * parameter (defaulting to `process.env`) so the branches are
 * unit-testable without spawning a subprocess.
 */
export function stdinFirstByteTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.SLOP_DETECTOR_STDIN_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS;
}

export function noStdinContentError(reason: string): Error {
  return new Error(
    `${reason}, so nothing was scanned. \`check\` with no path (or a bare "-") scans content piped in on stdin, and \`--stdin-path <name>\` only names that piped content -- it never opens a file. Pipe content in, e.g. \`git log -1 --format=%B | slop-detector check --stdin-path COMMIT_MSG --pack review-slop\`, or pass one or more paths to scan files instead.`,
  );
}

/**
 * The over-limit counterpart of {@link noStdinContentError}: thrown (not
 * returned) through the same usage-error path and exit code, but with its
 * own advice. The "pipe it in or pass a path" advice would be wrong here:
 * the same limit makes a scan skip an oversized FILE too, so neither
 * delivery form lifts it.
 */
function stdinOverLimitError(): Error {
  return new Error(
    `stdin was over the ${MAX_FILE_BYTES}-byte (5 MiB) read limit, so nothing was scanned. Piped content is capped by the same limit that makes a scan skip an oversized file, so writing this content to a file and passing its path does not lift it: split the input, or scan a smaller set of files.`,
  );
}

/**
 * The slice of `NodeJS.ReadStream` `readStdin` actually needs, so a unit
 * test can pass a plain `EventEmitter`-backed fake instead of a real
 * stream. No `setEncoding`: `readStdin` decodes itself (see the module
 * comment), so it consumes exactly what an un-encoded stdin delivers --
 * `Buffer` chunks -- and the fake must deliver the same.
 */
export interface StdinLike {
  // `any[]`, matching Node's own `EventEmitter#on` signature, not
  // `unknown[]`: a narrower listener type (e.g. `(chunk: Buffer) => void`)
  // must still be assignable here under `strictFunctionTypes`, which
  // `any` (but not `unknown`) permits.
  on(event: string, listener: (...args: any[]) => void): unknown;
  pause(): void;
}

export function readStdin(
  firstByteTimeoutMs: number,
  stdin: StdinLike = process.stdin,
): Promise<string> {
  return new Promise((resolve, reject) => {
    // Decodes the raw chunks with the very decoder `setEncoding("utf8")`
    // would install, so a character split across chunk boundaries is
    // reassembled and the decoded text matches today's exactly.
    const decoder = new StringDecoder("utf8");
    let data = "";
    // RAW bytes seen so far -- `chunk.length`, never a re-encoding of the
    // decoded text, which would over-count invalid bytes (each decodes to
    // a 3-byte U+FFFD) and refuse input a file of the same size would get
    // scanned. A character split across chunks is counted once per chunk,
    // by the raw bytes each chunk really carries.
    let bytes = 0;
    let overLimit = false;
    let firstByte: NodeJS.Timeout | undefined = setTimeout(() => {
      stdin.pause();
      reject(
        noStdinContentError(
          `stdin produced no data for ${firstByteTimeoutMs}ms and never ended`,
        ),
      );
    }, firstByteTimeoutMs);
    // Cleared once, on the first chunk, and never re-armed after that --
    // see the module comment above for why.
    const disarm = () => {
      if (firstByte === undefined) return;
      clearTimeout(firstByte);
      firstByte = undefined;
    };
    const settle = (fn: () => void) => {
      disarm();
      fn();
    };
    stdin.on("data", (chunk: Buffer) => {
      if (overLimit) return; // the outcome is settled; stop accumulating
      disarm();
      bytes += chunk.length;
      if (bytes > MAX_FILE_BYTES) {
        overLimit = true;
        stdin.pause();
        settle(() => reject(stdinOverLimitError()));
        return;
      }
      data += decoder.write(chunk);
    });
    // `decoder.end()` flushes a character the input cut short, as a U+FFFD.
    stdin.on("end", () => settle(() => resolve(data + decoder.end())));
    stdin.on("error", (err: Error) => settle(() => reject(err)));
  });
}
