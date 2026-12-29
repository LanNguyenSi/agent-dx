import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runInit } from "../src/commands/init.js";

// One file of its own: the node:child_process mock of gh-spawn-cwd.test.ts is
// file-wide and replaces the real spawn, so it cannot host a `which` that
// actually hangs.

/** The stub `which` sleeps far past the bound and ignores SIGTERM (an ignored
 * signal stays ignored across exec), so a run that waits for it is caught by
 * the upper assertion below. */
const STUB_SLEEP_S = 30;
/** The bound under test (the lookup's own 5 s) plus room for a loaded runner. */
const BOUND_MAX_MS = 15_000;
const TEST_TIMEOUT_MS = 60_000;

let dir: string;
let savedPath: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "friction-log-gh-timeout-"));
  writeFileSync(
    join(dir, "which"),
    `#!/bin/sh\ntrap "" TERM\nexec sleep ${STUB_SLEEP_S}\n`,
    {
      mode: 0o755,
    },
  );
  chmodSync(join(dir, "which"), 0o755);
  savedPath = process.env.PATH;
  // Absolute, because a relative PATH entry is resolved against the child's
  // working directory, which `init` deliberately sets elsewhere.
  process.env.PATH = `${dir}:${savedPath ?? ""}`;
  // A credential of the machine would pick its sink instead of the default.
  vi.stubEnv("AGENT_TASKS_TOKEN", undefined);
  vi.stubEnv("LINEAR_API_KEY", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

describe("the gh lookup of init is bounded", () => {
  it(
    "a which that never answers is ended and gh counts as not available",
    async () => {
      const started = Date.now();
      const out = await runInit({
        yes: true,
        installStopHook: false,
        configPath: join(dir, "config.yml"),
      });
      const elapsed = Date.now() - started;
      expect(out.detected.ghAvailable).toBe(false);
      expect(out.defaultSink).toBe("markdown-file");
      // The bound fired rather than the lookup missing at once...
      expect(elapsed).toBeGreaterThanOrEqual(4_500);
      // ...and it ended the lookup: waiting for the stub would take much longer.
      expect(elapsed).toBeLessThan(BOUND_MAX_MS);
    },
    TEST_TIMEOUT_MS,
  );
});
