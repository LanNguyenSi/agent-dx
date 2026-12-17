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
 * No message built here carries an argument, a path, git's own stderr or a
 * URL: a configured remote URL can hold credentials.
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
import { TOKEN_VARIABLE } from "../token-variable.js";

export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** What a caller is told when no `git` is found on `PATH`. */
export const GIT_MISSING_MESSAGE = "git is not installed or not on PATH";

export type ProcessFailureKind = "spawn" | "timeout" | "output" | "signal";

/** A process that could not run to completion; `kind` says why. */
export class ProcessFailure extends Error {
  readonly kind: ProcessFailureKind;
  constructor(kind: ProcessFailureKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = "ProcessFailure";
  }
}

/**
 * The environment of a git call: `base` (the caller's by default) without any
 * `GIT_*` variable and without `GITHUB_TOKEN` (the token is for the host
 * API only and is passed to git nowhere, so a credential helper, a hook or a
 * transport git starts cannot read it from the environment; the `ls-remote`
 * and `fetch` of intake, the calls that talk to a remote, go without it),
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
  /** Whether git's stderr is read (`pipe`) or dropped (`ignore`, the default). */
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
    if (code === "ENOBUFS") {
      throw new ProcessFailure(
        "output",
        `git wrote more than ${maxBuffer} bytes`,
      );
    }
    if (code === "ETIMEDOUT") {
      throw new ProcessFailure(
        "timeout",
        `git did not finish within ${describeLimit(options.timeoutMs)}; ${TIMEOUT_HINT}`,
      );
    }
    throw new ProcessFailure(
      "spawn",
      code === "ENOENT"
        ? GIT_MISSING_MESSAGE
        : `git could not be started (${code ?? "unknown error"})`,
    );
  }
  if (run.status === null) {
    // A signal is not an exit status: it must not read as a refusal.
    throw new ProcessFailure("signal", "git was stopped before it finished");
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
 * group gets SIGKILL, so a grandchild cannot outlive the call. stderr is
 * drained and dropped.
 */
export function runProcess(
  program: string,
  args: readonly string[],
  options: ProcessOptions,
): Promise<ProcessRun> {
  const maxBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const name = options.name ?? program;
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
                : `; ${options.timeoutHint}`),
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
            new ProcessFailure("output", `${name} printed too much output`),
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", () => {});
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
              `${name} was stopped before it finished`,
            ),
          );
          return;
        }
        resolve({
          status: code,
          stdout: Buffer.concat(chunks).toString("utf8"),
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
