/**
 * Runs before every test file: points `HOME` and `XDG_CONFIG_HOME` at an
 * empty scratch directory, so no global git configuration or ignore file of
 * the machine that runs the suite (`~/.config/git/ignore`, `~/.gitconfig`
 * with a `core.excludesFile`) decides a verdict. The lint's git runner strips
 * `GIT_*` but keeps these two, and `propose` and the bindings-log rule ask
 * git whether `bindings.log` is ignored.
 *
 * The suite spawns only `node` and `git`, which need no home directory.
 * Remaining gap: a system gitconfig (`/etc/gitconfig`) with a
 * `core.excludesFile` still reaches the lint's git runner, which cannot set
 * `GIT_CONFIG_NOSYSTEM`. On such a machine `propose` can refuse, as
 * `git add` would leave the log out there too.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-suite-home-"));
process.env["HOME"] = home;
process.env["XDG_CONFIG_HOME"] = path.join(home, "config");

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
