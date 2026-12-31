// Shared by every test file that runs a stand-in `opencode`.
import { afterEach, beforeEach } from "vitest";

/** Runs each test of the calling file without the shell's
 * `OW_OPENCODE_TIMEOUT_MS`, which the lookup in this process and every spawned
 * CLI would otherwise take over, and puts it back afterwards. */
export function withoutShellLookupLimit(): void {
  let inherited: string | undefined;
  beforeEach(() => {
    inherited = process.env.OW_OPENCODE_TIMEOUT_MS;
    delete process.env.OW_OPENCODE_TIMEOUT_MS;
  });
  afterEach(() => {
    if (inherited !== undefined) process.env.OW_OPENCODE_TIMEOUT_MS = inherited;
  });
}
