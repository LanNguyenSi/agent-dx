/**
 * Finds the `git` program the package starts: an absolute path, found by
 * walking `PATH` here and not by the operating system's own lookup. That
 * lookup reads an empty or relative `PATH` entry (and, on Windows, the
 * current directory first) as a directory of the process that starts the
 * program, so a repository that ships a file named `git` could have it run.
 * Here an entry counts only when it is absolute, so nothing depends on the
 * directory the call is made from.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

/** Inputs of {@link resolveGitExecutable}; every field can be injected in a test. */
export interface ResolveGitOptions {
  /** A `process.platform` value; only `"win32"` changes the lookup. */
  platform?: string;
  /** The raw `PATH` value (entries separated by `;` on win32, `:` elsewhere). */
  pathEnv?: string | undefined;
  /** The raw `PATHEXT` value; only its `.exe` and `.com` entries are used. */
  pathExt?: string | undefined;
  /** True when the absolute path names a file the program can be started from. */
  // eslint-disable-next-line no-unused-vars
  isUsableFile?: (file: string) => boolean;
}

/** Extensions that can be started without a shell. */
const SPAWNABLE_EXTENSIONS = [".exe", ".com"];

/**
 * A win32 path that does not depend on the current directory or the current
 * drive: `X:\...` (either separator) or `\\server\share\...`. `\foo` (the
 * current drive) and `C:foo` (the current directory of drive C) are not.
 */
export function isFullyQualifiedWin32(entry: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(entry) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(entry)
  );
}

/**
 * The spawnable extensions in `PATHEXT` order. Anything else in it (`.cmd`,
 * `.bat`, ...) needs a shell and is ignored; an unset `PATHEXT`, or one
 * without `.exe` and `.com`, falls back to `.exe` then `.com`.
 */
function spawnableExtensions(pathExt: string | undefined): string[] {
  const picked: string[] = [];
  for (const raw of (pathExt ?? "").split(";")) {
    const ext = raw.trim().toLowerCase();
    if (SPAWNABLE_EXTENSIONS.includes(ext) && !picked.includes(ext)) {
      picked.push(ext);
    }
  }
  return picked.length > 0 ? picked : SPAWNABLE_EXTENSIONS;
}

/**
 * A regular file; on POSIX one the process may execute as well. A directory
 * named `git`, a file without the execute bit and a path that cannot be read
 * are not usable.
 */
export function isUsableFile(file: string, platform: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The character that separates the entries of a `PATH` value here. */
export function pathListSeparator(platform: string): string {
  return platform === "win32" ? ";" : ":";
}

/**
 * The entries of a raw `PATH` value that a program lookup may use, in order
 * and without the separator; the one rule behind both {@link
 * resolveGitExecutable} and the `PATH` a git child is given (`gitEnv`). A
 * lookup that reads such a `PATH` for a helper git starts (such as `ssh`)
 * therefore never reaches a directory through an entry that depends on the
 * current directory.
 *
 * - POSIX: an entry counts only when it is non-empty and absolute.
 * - win32: each entry is trimmed, surrounding double quotes are stripped, and
 *   only a fully qualified entry counts.
 */
export function usablePathEntries(
  pathEnv: string | undefined,
  platform: string = process.platform,
): string[] {
  const kept: string[] = [];
  if (platform === "win32") {
    for (const rawEntry of (pathEnv ?? "").split(";")) {
      let entry = rawEntry.trim();
      if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
        entry = entry.slice(1, -1);
      }
      if (entry.length === 0 || !isFullyQualifiedWin32(entry)) continue;
      kept.push(entry);
    }
    return kept;
  }
  for (const entry of (pathEnv ?? "").split(":")) {
    if (entry === "" || !path.posix.isAbsolute(entry)) continue;
    kept.push(entry);
  }
  return kept;
}

/**
 * The absolute path of the first `git` on `PATH`, or `null` when there is
 * none.
 *
 * - POSIX: the entries are split at `:`; empty and relative entries are
 *   skipped (the operating system reads them as the current directory); the
 *   first entry whose `git` is an executable regular file wins.
 * - win32: the entries are split at `;`, surrounding double quotes are
 *   stripped, only fully qualified entries are kept, `git.exe` and `git.com`
 *   are tried in `PATHEXT` order, `.cmd` and `.bat` are ignored (they need a
 *   shell), and the first regular file wins. The rule is the one the other
 *   packages of this repository use for the programs they start.
 */
export function resolveGitExecutable(
  options: ResolveGitOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const pathEnv =
    "pathEnv" in options ? options.pathEnv : (process.env["PATH"] ?? undefined);
  const usable =
    options.isUsableFile ?? ((file: string) => isUsableFile(file, platform));

  if (platform === "win32") {
    const pathExt =
      "pathExt" in options ? options.pathExt : process.env["PATHEXT"];
    const extensions = spawnableExtensions(pathExt);
    for (const entry of usablePathEntries(pathEnv, platform)) {
      const dir = entry.replace(/[\\/]+$/, "");
      for (const ext of extensions) {
        const candidate = `${dir}\\git${ext}`;
        if (usable(candidate)) return candidate;
      }
    }
    return null;
  }

  for (const entry of usablePathEntries(pathEnv, platform)) {
    const candidate = `${entry.replace(/\/+$/, "")}/git`;
    if (usable(candidate)) return candidate;
  }
  return null;
}
