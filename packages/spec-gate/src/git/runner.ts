/**
 * The one place the package starts a process: every `git` call of the lint,
 * the digest and intake goes through here, so what they have in common
 * cannot drift apart.
 *
 * - The program is an absolute `git` found by walking `PATH` here
 *   (`resolve-git.ts`), never the name `git` left to the operating system.
 * - The child starts in the directory of the running node binary, not in the
 *   scanned repository and not in the caller's directory. A repository is
 *   input from outside: on Windows the current directory is searched for the
 *   program before `PATH`, and a relative `PATH` entry resolves against it.
 *   Only someone who can replace node itself can write to its directory.
 *   `-C <absolute path>` points git at the repository; the path is resolved
 *   here, against this process's directory, because the child no longer
 *   shares it.
 * - The environment has no `GIT_*` variable of the caller (a leaked `GIT_DIR`
 *   would point the call at another repository), no `GITHUB_TOKEN`, and
 *   carries the switches of
 *   `git-hardening.ts`; the `-c` overrides of that file go before the
 *   subcommand.
 * - stdin is ignored, the output is capped, and a time limit ends the call.
 *   A signal is never an exit status: a killed `merge-base --is-ancestor`
 *   must not read as "not an ancestor".
 *
 * No message built here carries an argument, a path or a URL the package was
 * given. git's own stderr is a fourth kind of text, as untrusted as the
 * repository (git repeats a path, a ref name or a remote URL of that
 * repository in it), and it reaches a message in one shape only:
 * {@link gitStderrLine}, the first meaningful line, bounded while it is read,
 * with control characters escaped, its length capped, the credentials of a URL
 * removed and the host token withheld. A caller that reads stderr (the digest)
 * is given no other form of it. A caller that does not ask for it (every
 * synchronous read of the lint and of the approval checks) gets none of it:
 * `spawnSync` bounds stderr only by killing the child, so reading stderr there
 * would turn a call that succeeds today behind a git that writes a lot of it
 * into a failure. stderr is always drained to the end, so a child can never
 * block on it.
 */
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import {
  applyGitSwitches,
  gitConfigOverrides,
} from "../canonical/git-hardening.js";
import {
  pathListSeparator,
  resolveGitExecutable,
  usablePathEntries,
} from "./resolve-git.js";
import { holdsToken, readToken, TOKEN_VARIABLE } from "../token-variable.js";

export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** What a caller is told when no `git` is found on `PATH`. */
export const GIT_MISSING_MESSAGE = "git is not installed or not on PATH";

export type ProcessFailureKind = "spawn" | "timeout" | "output" | "signal";

/** A process that could not run to completion; `kind` says why. */
export class ProcessFailure extends Error {
  readonly kind: ProcessFailureKind;
  /**
   * The kept stderr the failure was made from, empty when none was read. The
   * message already carries {@link gitSaid} of it; a caller that words the
   * failure its own way reuses it through {@link gitSaid} rather than losing
   * what the child said.
   */
  readonly stderr: Buffer;
  constructor(kind: ProcessFailureKind, message: string, stderr?: Buffer) {
    super(message);
    this.kind = kind;
    this.stderr = stderr ?? Buffer.alloc(0);
    this.name = "ProcessFailure";
  }
}

/**
 * The environment of a git call: `base` (the caller's by default) without any
 * `GIT_*` variable and without `GITHUB_TOKEN` (the token is for the host
 * API only and is passed to git nowhere, so a credential helper, a hook or a
 * transport git starts cannot read it from the environment; the `ls-remote`
 * and `fetch` of intake, the calls that talk to a remote, go without it, and
 * what their stderr says about a URL that holds a password is stripped by
 * {@link gitStderrLine} before it reaches a message),
 * plus
 * the switches that keep the call non-interactive and
 * exact (no replace refs, no lazy fetch, no grafts). `fetching` leaves the
 * transports to the configuration; it is the intake step only.
 *
 * A `PATH` the child gets keeps only the entries {@link usablePathEntries}
 * accepts (absolute on POSIX, fully qualified on win32), the same rule that
 * finds the `git` program itself. git looks a helper it starts (such as `ssh`
 * during a fetch) up on `PATH`, and it runs inside the scanned repository
 * because of the runner's `-C`, so an empty, `.` or other relative `PATH`
 * entry would let a helper the repository ships run. An unset `PATH` stays
 * unset; one with no usable entry is removed, because git turns an empty
 * `PATH` into a list with an empty entry, which searches the current
 * directory (the scanned repository), while an absent one makes git use its
 * absolute default search path, which it also passes to the helpers and
 * shells it starts. On win32 every
 * spelling of the variable (`PATH`, `Path`, `path`) is filtered, on POSIX only
 * `PATH`. `platform` (default the running one) is a test seam.
 */
export function gitEnv(
  options: {
    fetching?: boolean;
    base?: NodeJS.ProcessEnv;
    platform?: string;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const separator = pathListSeparator(platform);
  const isPathKey = (key: string): boolean =>
    platform === "win32" ? key.toLowerCase() === "path" : key === "PATH";
  // Environment names are case-insensitive on win32 only.
  const isTokenKey = (key: string): boolean =>
    platform === "win32"
      ? key.toUpperCase() === TOKEN_VARIABLE
      : key === TOKEN_VARIABLE;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(options.base ?? process.env)) {
    if (key.startsWith("GIT_") || isTokenKey(key)) continue;
    if (isPathKey(key)) {
      if (value !== undefined) {
        const usable = usablePathEntries(value, platform);
        if (usable.length > 0) env[key] = usable.join(separator);
      }
      continue;
    }
    env[key] = value;
  }
  applyGitSwitches(env, options.fetching === true ? { fetching: true } : {});
  return env;
}

/** The directory a git child starts in: the one that holds the node binary. */
export function gitChildCwd(): string {
  return path.dirname(process.execPath);
}

/**
 * The most bytes of a child's stderr that a message is made from. On the
 * asynchronous path the rest is drained (so the child cannot block) and
 * dropped (so a child that writes a great deal of it cannot grow this process
 * by the same amount). {@link runGitSync} hands stderr to `spawnSync`, whose
 * one bound is the `maxBuffer` of the call, which applies to stderr as well as
 * to stdout and kills the child past it; {@link gitStderrLine} reads no more
 * than this much of what it returns.
 */
export const STDERR_CAPTURE_BYTES = 8 * 1024;

/** The most characters of that stderr one message shows. */
export const STDERR_LINE_MAX = 400;

/**
 * The prefixes git puts before its own diagnosis, in the order a message
 * prefers them: `fatal:` is the reason a call failed, `error:` the reason a
 * part of it failed, `warning:` a complaint the call went on to make. Progress
 * and the remote's messages carry none of them (`remote: Enumerating objects`,
 * a `Receiving objects:` percentage), so they never stand in for the reason.
 */
const DIAGNOSTICS = ["fatal:", "error:", "warning:"] as const;

/**
 * The first meaningful line of a stderr: by the order of {@link DIAGNOSTICS},
 * and failing all three the first line that is not blank.
 */
function firstMeaningfulLine(lines: readonly string[]): string {
  const kept = lines.map((line) => line.trim()).filter((line) => line !== "");
  for (const prefix of DIAGNOSTICS) {
    const found = kept.find((line) => line.toLowerCase().startsWith(prefix));
    if (found !== undefined) return found;
  }
  return kept[0] ?? "";
}

/**
 * The complete lines of the first {@link STDERR_CAPTURE_BYTES} bytes. A line
 * the bound cuts is left out: what is left of it can hold the first half of
 * the token or a URL without the `@` that ends its user information, and
 * neither would be recognised.
 */
function completeLines(stderr: Buffer): string[] {
  const lines = stderr
    .subarray(0, STDERR_CAPTURE_BYTES)
    .toString("utf8")
    .split(/[\r\n]+/);
  return stderr.length < STDERR_CAPTURE_BYTES ? lines : lines.slice(0, -1);
}

/**
 * Whether `ch` lets a quote that stands at it open a piece. A quote opens a
 * piece only at the very start of the line or behind white space, `(` or `=`;
 * an apostrophe inside a word (`Couldn't`) is just a character of that word,
 * so it opens nothing.
 */
function opensQuote(line: string, index: number): boolean {
  const ch = line[index]!;
  if (ch !== "'" && ch !== '"') return false;
  if (index === 0) return true;
  const before = line[index - 1]!;
  return /\s/.test(before) || before === "(" || before === "=";
}

/** Whether `text` is a URL, a double-slash path or a bare `user@host`. */
function isUrlish(text: string): boolean {
  return text.includes("://") || text.startsWith("//") || text.includes("@");
}

/**
 * One piece without its user information and its query; a piece is a quoted
 * text or a run of characters without white space. Everything up to and
 * including the LAST `@` goes (the password may itself hold an `@` or a `/`),
 * and the scheme and `://` stay in front when they were part of it; a path that
 * holds an `@` loses its part before that `@`. Of a piece that holds `://` or
 * starts with `//`, everything from the first `?` or `#` becomes `?...`. When
 * such a piece holds an `@` as well, the `?` can stand in the password or the
 * `@` in the query, so only the scheme is kept. A secret elsewhere in a path is
 * not recognised.
 */
function maskPiece(text: string): string {
  const slashes = text.indexOf("://");
  const scheme = slashes === -1 ? "" : text.slice(0, slashes + 3);
  const at = text.lastIndexOf("@");
  const query =
    slashes !== -1 || text.startsWith("//") ? text.search(/[?#]/) : -1;
  if (query !== -1) {
    return at === -1 ? `${text.slice(0, query)}?...` : `${scheme}...`;
  }
  if (at === -1) return text;
  return (slashes < at ? scheme : "") + text.slice(at + 1);
}

/**
 * The chosen line with the secrets of its URLs removed (see {@link maskPiece}),
 * read as pieces: a text in single or double quotes is one piece (git quotes a
 * remote URL with `'...'`), otherwise a run of characters without white space
 * is one piece. A quote that opens in front of a URL (a piece that holds
 * `://`, starts with `//` or holds `@`) but is never closed on the line means
 * the rest of the URL stood on another line: the line is cut in front of that
 * quote and `...` put there. A password can hold the quote character itself, so
 * a quote in front of the last `@` of the line closes nothing.
 */
function maskSecrets(line: string): string {
  let out = "";
  let i = 0;
  const n = line.length;
  const lastAt = line.lastIndexOf("@");
  while (i < n) {
    const ch = line[i]!;
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (opensQuote(line, i)) {
      const close = line.indexOf(ch, Math.max(i, lastAt) + 1);
      if (close === -1) {
        const rest = line.slice(i + 1);
        return isUrlish(rest) ? `${out}...` : `${out}${ch}${maskPiece(rest)}`;
      }
      out += `${ch}${maskPiece(line.slice(i + 1, close))}${ch}`;
      i = close + 1;
      continue;
    }
    let j = i + 1;
    while (j < n && !/\s/.test(line[j]!) && !opensQuote(line, j)) j += 1;
    out += maskPiece(line.slice(i, j));
    i = j;
  }
  return out;
}

// Characters that are never shown: the C0 and C1 controls (a terminal acts on
// both), the line and paragraph separators, and every format character of
// Unicode (`\p{Cf}`): the zero-width marks (U+200B, the word joiner, the BOM),
// the direction overrides and isolates (U+202A to U+202E, U+2066 to U+2069),
// the Arabic letter mark and its like. A message is one line, and what git chose
// to print must not format the caller's screen or hide what follows.
const CONTROL =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/gu;

/**
 * `shown` capped to {@link STDERR_LINE_MAX} characters, three of them the dots
 * that mark the cut, never leaving half of a surrogate pair: a cut in the middle
 * of an astral character would put a lone surrogate at the end, which is not a
 * character at all.
 */
function capLine(shown: string): string {
  if (shown.length <= STDERR_LINE_MAX) return shown;
  let cut = shown.slice(0, STDERR_LINE_MAX - 3);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}...`;
}

/**
 * The one line of a child's stderr a message may carry: {@link
 * firstMeaningfulLine} of it, cleaned. The user information and the query
 * string of a URL go (see {@link maskSecrets}); control characters become `?`;
 * and the result is at most {@link STDERR_LINE_MAX} characters (three of them
 * the dots that mark a cut). It is `""` when there is nothing to show or the
 * cleaned line holds the token of the environment: such a line is withheld
 * whole, and it is checked before the cut, so a token that straddles the cut
 * still withholds the line. Bytes that are not UTF-8 read as replacement
 * characters.
 */
export function gitStderrLine(stderr: Buffer): string {
  const shown = maskSecrets(firstMeaningfulLine(completeLines(stderr))).replace(
    CONTROL,
    "?",
  );
  if (holdsToken(shown, readToken(process.env))) return "";
  return capLine(shown);
}

/**
 * `; <who> said: <line>`, the one shape a failure message of the runner and of
 * intake uses for what a child wrote to stderr, and `""` when there is no line
 * to show. `stderr` is the raw stderr of the call, or the part that was kept.
 */
export function gitSaid(stderr: Buffer, who = "git"): string {
  const line = gitStderrLine(stderr);
  return line === "" ? "" : `; ${who} said: ${line}`;
}

/** `<seconds> seconds`, as the limit is written in a message. */
function describeLimit(timeoutMs: number): string {
  return `${timeoutMs / 1000} seconds`;
}

/** The sentence that tells where the limit is set, for `git` messages. */
export const TIMEOUT_HINT = "the limit is set with SPEC_GATE_GIT_TIMEOUT";
/** The same for intake, which has a flag as well. */
export const INTAKE_TIMEOUT_HINT =
  "the limit is set with --git-timeout or SPEC_GATE_GIT_TIMEOUT";

export interface GitSyncOptions {
  /** The limit of the call, in milliseconds. */
  timeoutMs: number;
  /**
   * Whether git's stderr is read (`pipe`) or dropped (`ignore`, the default).
   * Asking for it costs the call its stderr bound: `spawnSync` caps stderr at
   * the `maxBuffer` of the call and kills the child past it, so a git that
   * writes a great deal of stderr fails the call that reads it and not the one
   * that drops it.
   */
  stderr?: "pipe" | "ignore";
  /** The cap on stdout; the default is `MAX_OUTPUT_BYTES`. */
  maxOutputBytes?: number;
}

export interface GitSyncRun {
  status: number;
  stdout: Buffer;
  /** Empty unless `stderr: "pipe"` was asked for. */
  stderr: Buffer;
}

/**
 * Runs `git -C <repo> <overrides> <args>` and waits for it. A git that is not
 * on `PATH`, cannot be started, does not finish in time, is stopped by a
 * signal or writes more than the cap is a `ProcessFailure`; a non-zero exit
 * is not: the caller decides what an exit status means for its question.
 */
export function runGitSync(
  repo: string,
  args: readonly string[],
  options: GitSyncOptions,
): GitSyncRun {
  const program = resolveGitExecutable();
  if (program === null) throw new ProcessFailure("spawn", GIT_MISSING_MESSAGE);
  const maxBuffer = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const run = spawnSync(
    program,
    ["-C", path.resolve(repo), ...gitConfigOverrides(), ...args],
    {
      cwd: gitChildCwd(),
      env: gitEnv(),
      timeout: options.timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer,
      stdio: ["ignore", "pipe", options.stderr === "pipe" ? "pipe" : "ignore"],
    },
  );
  if (run.error) {
    const code = (run.error as NodeJS.ErrnoException).code;
    const stderr = run.stderr ?? Buffer.alloc(0);
    const said = gitSaid(stderr);
    if (code === "ENOBUFS") {
      throw new ProcessFailure(
        "output",
        `git wrote more than ${maxBuffer} bytes${said}`,
        stderr,
      );
    }
    if (code === "ETIMEDOUT") {
      throw new ProcessFailure(
        "timeout",
        `git did not finish within ${describeLimit(options.timeoutMs)}; ${TIMEOUT_HINT}${said}`,
        stderr,
      );
    }
    throw new ProcessFailure(
      "spawn",
      code === "ENOENT"
        ? GIT_MISSING_MESSAGE
        : `git could not be started (${code ?? "unknown error"})`,
      stderr,
    );
  }
  if (run.status === null) {
    // A signal is not an exit status: it must not read as a refusal.
    throw new ProcessFailure(
      "signal",
      `git was stopped before it finished${gitSaid(run.stderr ?? Buffer.alloc(0))}`,
      run.stderr ?? Buffer.alloc(0),
    );
  }
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr ?? Buffer.alloc(0),
  };
}

export interface ProcessRun {
  status: number;
  stdout: string;
  /**
   * The kept stderr of the call: at most {@link STDERR_CAPTURE_BYTES} bytes,
   * the rest drained and dropped. It is untrusted text, shown nowhere as it
   * is: a message built from it goes through {@link gitSaid}, and a caller
   * that uses a non-zero exit as an answer rather than a failure prints none
   * of it.
   */
  stderr: Buffer;
}

export interface ProcessOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes?: number;
  /** The directory the child starts in; the caller's directory by default. */
  cwd?: string;
  /** How a message names the program; the program itself by default. */
  name?: string;
  /** Appended to the message of a timeout, to say where the limit is set. */
  timeoutHint?: string;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

/**
 * Runs `program` with an argument list and no shell, stdin ignored, in a
 * process group of its own. On a timeout or an oversized output the whole
 * group gets SIGKILL, so a grandchild cannot outlive the call.
 *
 * stderr is drained to the end, so the child can never block on it, and the
 * first {@link STDERR_CAPTURE_BYTES} bytes of it are kept, so a child that
 * writes a great deal of it cannot grow this process by the same amount. On a
 * failure the message carries what {@link gitSaid} makes of those bytes; the
 * kept bytes go on the result as they are, for a caller that reports a failure
 * of a non-zero exit itself. A message built here names the program and no
 * path or argument.
 */
export function runProcess(
  program: string,
  args: readonly string[],
  options: ProcessOptions,
): Promise<ProcessRun> {
  const maxBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const name = options.name ?? program;
  const kept: Buffer[] = [];
  let keptSize = 0;
  const keep = (chunk: Buffer): void => {
    if (keptSize >= STDERR_CAPTURE_BYTES) return;
    const room = STDERR_CAPTURE_BYTES - keptSize;
    kept.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
    keptSize += chunk.length;
  };
  const keptStderr = (): Buffer => Buffer.concat(kept);
  const said = (): string => gitSaid(keptStderr(), name);
  return new Promise((resolve, reject) => {
    const child = spawn(program, [...args], {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      killGroup(child.pid);
      settle(() =>
        reject(
          new ProcessFailure(
            "timeout",
            `${name} did not finish within ${describeLimit(options.timeoutMs)}` +
              (options.timeoutHint === undefined
                ? ""
                : `; ${options.timeoutHint}`) +
              said(),
            keptStderr(),
          ),
        ),
      );
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        killGroup(child.pid);
        settle(() =>
          reject(
            new ProcessFailure(
              "output",
              `${name} printed too much output` + said(),
              keptStderr(),
            ),
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    // Every chunk is consumed, which is what drains the pipe; only the first
    // STDERR_CAPTURE_BYTES of them are kept.
    child.stderr.on("data", keep);
    child.on("error", (err: NodeJS.ErrnoException) => {
      settle(() =>
        reject(
          new ProcessFailure(
            "spawn",
            err.code === "ENOENT"
              ? `${name} is not installed or not on PATH`
              : `${name} could not be started (${err.code ?? "unknown error"})`,
          ),
        ),
      );
    });
    child.on("close", (code) => {
      settle(() => {
        if (code === null) {
          // A signal is not an exit status: it must not read as a refusal.
          reject(
            new ProcessFailure(
              "signal",
              `${name} was stopped before it finished` + said(),
              keptStderr(),
            ),
          );
          return;
        }
        resolve({
          status: code,
          stdout: Buffer.concat(chunks).toString("utf8"),
          stderr: keptStderr(),
        });
      });
    });
  });
}

export interface GitAsyncOptions {
  /** The limit of the call, in milliseconds. */
  timeoutMs: number;
  /** Leave the transports to the configuration: the intake step that fetches. */
  fetching?: boolean;
  /** Where a timeout message says the limit is set. */
  timeoutHint?: string;
}

/**
 * Runs `git -C <repo> <overrides> <args>` in a process group of its own (see
 * `runProcess`). Every failure to run is a `ProcessFailure`.
 */
export function runGitAsync(
  repo: string,
  args: readonly string[],
  options: GitAsyncOptions,
): Promise<ProcessRun> {
  const program = resolveGitExecutable();
  if (program === null) {
    return Promise.reject(new ProcessFailure("spawn", GIT_MISSING_MESSAGE));
  }
  const fetching = options.fetching === true;
  return runProcess(
    program,
    [
      "-C",
      path.resolve(repo),
      ...gitConfigOverrides(fetching ? { fetching: true } : {}),
      ...args,
    ],
    {
      cwd: gitChildCwd(),
      env: gitEnv(fetching ? { fetching: true } : {}),
      timeoutMs: options.timeoutMs,
      name: "git",
      timeoutHint: options.timeoutHint ?? TIMEOUT_HINT,
    },
  );
}
