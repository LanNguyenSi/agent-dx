import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Runs before any test module of a file is imported. It parks every path the
// package resolves (db, config, markdown sink, sync export, the Claude home)
// under one throwaway root so neither a test nor a CLI child it spawns can
// reach the real ~/.config/friction-log/config.yml or write the real sync
// export, data dir or ~/.claude.
//
// One root is created per test file: vitest runs this setup once per file in
// that file's worker, and the value is exported as FRICTION_LOG_TEST_ROOT so a
// test (the guard in hermetic-env.test.ts) can assert against the same root.
const root = mkdtempSync(join(tmpdir(), "friction-log-test-"));

process.env.FRICTION_LOG_TEST_ROOT = root;
process.env.HOME = root;
process.env.XDG_DATA_HOME = join(root, ".local", "share");
process.env.XDG_CONFIG_HOME = join(root, ".config");
process.env.CLAUDE_HOME = join(root, ".claude");

delete process.env.FRICTION_LOG_DB;
delete process.env.FRICTION_LOG_CONFIG;
delete process.env.FRICTION_LOG_MARKDOWN_DIR;
delete process.env.FRICTION_LOG_SYNC_EXPORT_PATH;
delete process.env.FRICTION_LOG_SYNC_EXPORT_ORIGIN;
delete process.env.LINEAR_API_KEY;
delete process.env.AGENT_TASKS_TOKEN;

mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
mkdirSync(process.env.CLAUDE_HOME, { recursive: true });

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
