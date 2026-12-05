import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Read a path-carrying env var. An empty or whitespace-only value counts as
 * unset (SQLite treats `""` as an anonymous temporary database, so a variable
 * that was set empty by accident, e.g. `export X="${UNSET}"` or `X=` in an
 * `.env` file, would silently redirect writes into the system temp directory).
 * A set value is returned unchanged, not trimmed.
 */
export function envPath(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") return undefined;
  return value;
}

function xdgDataHome(): string {
  return envPath("XDG_DATA_HOME") ?? join(homedir(), ".local", "share");
}

function xdgConfigHome(): string {
  return envPath("XDG_CONFIG_HOME") ?? join(homedir(), ".config");
}

export function defaultDbPath(): string {
  return (
    envPath("FRICTION_LOG_DB") ??
    join(xdgDataHome(), "friction-log", "db.sqlite")
  );
}

export function defaultConfigPath(): string {
  return (
    envPath("FRICTION_LOG_CONFIG") ??
    join(xdgConfigHome(), "friction-log", "config.yml")
  );
}

export function defaultMarkdownSinkDir(): string {
  return (
    envPath("FRICTION_LOG_MARKDOWN_DIR") ??
    join(xdgDataHome(), "friction-log", "frictions")
  );
}

/**
 * sync_export has no XDG-style fallback location (it is opt-in only), so
 * unlike the `default*Path` helpers above these return `undefined` when the
 * env var is unset rather than falling back to a computed default. Callers
 * (config.ts) treat `undefined` as "no override" and fall through to the
 * config-file value, if any.
 */
export function syncExportPathOverride(): string | undefined {
  return process.env.FRICTION_LOG_SYNC_EXPORT_PATH || undefined;
}

export function syncExportOriginOverride(): string | undefined {
  return process.env.FRICTION_LOG_SYNC_EXPORT_ORIGIN || undefined;
}
