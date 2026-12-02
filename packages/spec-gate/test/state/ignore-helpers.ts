/**
 * Helpers for the tests of an ignored `bindings.log`: the lint's git runner
 * keeps `HOME` and `XDG_CONFIG_HOME` (it strips `GIT_*` only), so a global
 * ignore file of the machine that runs the tests would decide the verdict.
 * `isolateGitHome` points both at an empty scratch directory for each test.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, vi } from "vitest";

/**
 * Isolates every test of the enclosing suite; the returned function gives
 * the global ignore file a git with this `HOME` reads
 * (`$XDG_CONFIG_HOME/git/ignore`), which a test may write.
 */
export function isolateGitHome(): () => string {
  let home = "";
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-home-"));
    fs.mkdirSync(path.join(home, "config", "git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(home, "config"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (home !== "") fs.rmSync(home, { recursive: true, force: true });
  });
  return () => path.join(home, "config", "git", "ignore");
}
