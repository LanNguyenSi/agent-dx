import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { DEFAULT_SPECS_ROOT } from "../formats/specs-root.js";
import { errnoCode, IntakeError } from "./errors.js";

export interface SourceFiles {
  /** `ticket.md` content, or null when it is not written (`--no-raw`). */
  ticket: Buffer | null;
  /** The serialised `meta.json`. */
  meta: string;
  /**
   * Files written into `<root>/<id>/` beside `source/` (a carry-over); none
   * may exist yet.
   */
  carried?: readonly { name: string; data: Buffer }[];
}

/** A test seam: called before each file is written, by its relative path. */
export interface WriteHooks {
  // eslint-disable-next-line no-unused-vars
  beforeWrite?: (file: string) => void;
}

/** What `writeSource` takes beside the files: the test seam and the spec root. */
export interface WriteOptions extends WriteHooks {
  /** The valid spec root the spec directory is created under. Default `specs`. */
  root?: string;
}

function writeFailed(what: string, err: unknown): IntakeError {
  return new IntakeError(
    "write-failed",
    `cannot write ${what} (${errnoCode(err)}); nothing was left behind`,
  );
}

/** Writes `data` under a temporary name, then renames it into place. */
function writeAtomic(dir: string, name: string, data: Buffer | string): void {
  const tmp = path.join(dir, `.${name}.tmp-${process.pid}`);
  try {
    fs.writeFileSync(tmp, data, { flag: "wx" });
    fs.renameSync(tmp, path.join(dir, name));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Writes `data` under a temporary name, then links it into place: unlike a
 * rename, the link fails when the name exists, so nothing is overwritten.
 * The temporary file is removed on every way out once this call created it
 * (also when the write itself fails); one that existed before is left alone.
 */
function writeExclusive(dir: string, name: string, data: Buffer): void {
  const tmp = path.join(dir, `.${name}.tmp-${process.pid}`);
  let created = false;
  try {
    const fd = fs.openSync(tmp, "wx");
    created = true;
    try {
      let offset = 0;
      while (offset < data.length) {
        offset += fs.writeSync(fd, data, offset, data.length - offset);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(tmp, path.join(dir, name));
  } finally {
    if (created) fs.rmSync(tmp, { force: true });
  }
}

/** True when `dir` exists and is a symlink; a missing directory is not one. */
function isSymlink(dir: string): boolean {
  try {
    return fs.lstatSync(dir).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Creates `<repoDir>/<root>/<id>/source/` and writes its files. `root` is a
 * valid spec root (`specs`, or a path of several segments such as
 * `docs/specs`). A directory of the root or `<root>/<id>` that already
 * exists as a symlink (to anywhere) is refused as `source-not-in-repo`
 * before anything is created, so nothing can be written outside the
 * repository through it. The parent directories are created first; `source/`
 * itself is created without `recursive`, so an existing one (also one that
 * appeared since an earlier check, or a dangling symlink) is `source-exists`
 * and never touched. `ticket.md` is written first and `meta.json` last, each
 * through a temporary name and a rename. Carried files go into
 * `<root>/<id>/` after `source/` is created and before `ticket.md`, each
 * through a temporary name and a link, so an existing file is never
 * replaced. If anything fails, everything this call created is removed
 * again.
 */
export function writeSource(
  repoDir: string,
  id: string,
  shown: string,
  files: SourceFiles,
  options: WriteOptions = {},
): void {
  const root = options.root ?? DEFAULT_SPECS_ROOT;
  const hooks: WriteHooks = options;
  // Every directory of the root, from the top: `docs`, `docs/specs`.
  const rootParts = root.split("/");
  const rootDirs = rootParts.map((_, i) => rootParts.slice(0, i + 1).join("/"));
  const specsDir = path.join(repoDir, root);
  const idDir = path.join(specsDir, id);
  const sourceDir = path.join(idDir, "source");
  const linked = rootDirs.find((dir) => isSymlink(path.join(repoDir, dir)));
  const symlinked =
    linked !== undefined
      ? linked
      : isSymlink(idDir)
        ? path.posix.join(root, id)
        : null;
  if (symlinked !== null) {
    throw new IntakeError(
      "source-not-in-repo",
      `${symlinked} is a symlink; refusing to write through it; nothing was written`,
    );
  }
  const createdParents: string[] = [];
  const makeParent = (dir: string): void => {
    if (fs.existsSync(dir)) return;
    fs.mkdirSync(dir);
    createdParents.push(dir);
  };
  const cleanup = (): void => {
    for (const dir of createdParents.reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // not empty or already gone: leave it
      }
    }
  };
  try {
    for (const dir of rootDirs) makeParent(path.join(repoDir, dir));
    makeParent(idDir);
  } catch (err) {
    cleanup();
    throw writeFailed(path.posix.join(root, id), err);
  }
  try {
    fs.mkdirSync(sourceDir);
  } catch (err) {
    cleanup();
    if (errnoCode(err) === "EEXIST") {
      throw new IntakeError(
        "source-exists",
        `${shown} already exists; nothing was overwritten`,
      );
    }
    throw writeFailed(shown, err);
  }
  const carriedWritten: string[] = [];
  const before = (file: string): void => hooks.beforeWrite?.(file);
  try {
    for (const file of files.carried ?? []) {
      before(path.posix.join(root, id, file.name));
      writeExclusive(idDir, file.name, file.data);
      carriedWritten.push(path.join(idDir, file.name));
    }
    if (files.ticket !== null) {
      before(`${shown}/ticket.md`);
      writeAtomic(sourceDir, "ticket.md", files.ticket);
    }
    before(`${shown}/meta.json`);
    writeAtomic(sourceDir, "meta.json", files.meta);
  } catch (err) {
    for (const file of carriedWritten) fs.rmSync(file, { force: true });
    fs.rmSync(sourceDir, { recursive: true, force: true });
    cleanup();
    throw writeFailed(
      files.carried === undefined ? shown : path.posix.join(root, id),
      err,
    );
  }
}
