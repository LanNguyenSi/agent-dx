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
  return envPath("FRICTION_LOG_SYNC_EXPORT_PATH");
}

export function syncExportOriginOverride(): string | undefined {
  return envPath("FRICTION_LOG_SYNC_EXPORT_ORIGIN");
}

/**
 * Refuse an explicit blank config path before any change is made. The
 * write-through export loads the config only after the change, inside a
 * warning-only handler, so a blank `--config` checked there would store
 * first and warn instead of refusing. Callers that take an explicit
 * `configPath` call this first; `undefined` (no flag) is not blank and
 * resolves through `defaultConfigPath()`.
 */
export function refuseBlankConfigPath(configPath: string | undefined): void {
  if (configPath !== undefined && configPath.trim() === "") {
    throw new Error(
      "friction-log: config path is empty (an explicit --config must name a path; an empty FRICTION_LOG_CONFIG counts as unset)",
    );
  }
}
