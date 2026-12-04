/**
 * The spec root as the working tree of a checkout names it, for the verbs
 * that have no trusted reference commit: `answer` and `intake file --check`
 * read nothing from git objects, so there is no default branch or pull
 * request base to read `.spec-gate/config.yaml` at.
 *
 * The answer is for layout only: where a spec directory is expected to sit.
 * It is never a trust decision. Every verb that judges a spec (approval
 * check, repository check, propose, the lint's git rules, closure, export)
 * reads the root at its own reference commit and never calls this module, so
 * a pull request that edits `specs_root` in its working tree moves nothing
 * those verbs decide.
 *
 * The file is read from the git toplevel of the directory, through the same
 * hardened reader and the same parser as every other settings read. Outside
 * a git work tree, and in a work tree without the file, the root is the
 * default. A file that cannot be read or does not parse is refused, never
 * replaced by the default: a layout guessed from a broken file would put the
 * spec where no other verb looks.
 *
 * This module must not import `src/state`: the state verbs call it.
 */
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_SPECS_ROOT, parseConfig } from "../formats/index.js";
import { readSpecFile } from "./files.js";
import { CONFIG_PATH } from "./git/config.js";
import { LintGitError, runGit } from "./git/exec.js";

/** The named reason the root could not be determined. */
export type WorkTreeRootCode =
  "git-unavailable" | "config-unreadable" | "config-invalid";

export type WorkTreeRoot =
  | {
      ok: true;
      root: string;
      /** The git toplevel the root was read at; absent outside a work tree. */
      top?: string;
    }
  | { ok: false; code: WorkTreeRootCode; message: string };

/**
 * The spec root of the work tree `dir` lies in: `specs_root` of
 * `.spec-gate/config.yaml` at its git toplevel, the default `specs` when
 * `dir` is outside a git work tree or the file does not exist there. Inside
 * a work tree the result carries its toplevel, so a caller can compare the
 * place of a directory with the root. Never throws; the message holds no
 * absolute path.
 */
export function specsRootInWorkTree(dir: string): WorkTreeRoot {
  let top: string;
  try {
    const run = runGit(dir, ["rev-parse", "--show-toplevel"]);
    top = run.status === 0 ? run.stdout.toString("utf8").trim() : "";
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return {
      ok: false,
      code: "git-unavailable",
      message: "git could not be run to find the work tree of the directory",
    };
  }
  if (top === "") return { ok: true, root: DEFAULT_SPECS_ROOT };

  const read = readSpecFile(top, CONFIG_PATH);
  if (!read.ok) {
    if (read.code === "input-missing") {
      return { ok: true, root: DEFAULT_SPECS_ROOT, top };
    }
    return {
      ok: false,
      code: "config-unreadable",
      message: `the settings of the work tree cannot be used: ${read.message}`,
    };
  }
  const parsed = parseConfig(read.text);
  if (!parsed.ok) {
    const first = parsed.errors
      .slice(0, 3)
      .map((e) => `${e.path}: ${e.message}`)
      .join("; ");
    return {
      ok: false,
      code: "config-invalid",
      message: `${CONFIG_PATH} in the work tree is not valid (${first})`,
    };
  }
  return { ok: true, root: parsed.value.specs_root, top };
}

/**
 * Whether `dir` is laid out as `<root>/<name>`. Inside a work tree the path
 * of the directory from the git toplevel is exactly the segments of `root`
 * and one name, so a directory with anything in front of the root, or below
 * a spec, is not a spec. Outside a work tree there is no toplevel to measure
 * from and the last segments decide. The root is the one the work tree's
 * settings name; it decides where a spec is expected to sit and nothing
 * about whether the spec is trusted.
 */
export function isSpecLayout(
  dir: string,
  root: string,
  top: string | undefined,
) {
  const want = root.split("/");
  if (top === undefined) {
    const parts = dir.split(path.sep).filter((p) => p !== "");
    const tail = parts.slice(parts.length - want.length - 1);
    return (
      parts.length > want.length &&
      want.every((segment, i) => tail[i] === segment)
    );
  }
  let real = dir;
  try {
    real = fs.realpathSync.native(dir);
  } catch {
    // the directory was a directory a moment ago; compare the path as given
  }
  const parts = path
    .relative(top, real)
    .split(path.sep)
    .filter((p) => p !== "");
  return (
    parts.length === want.length + 1 &&
    want.every((segment, i) => parts[i] === segment)
  );
}
