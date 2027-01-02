import * as fs from "node:fs";
import { escapeJson } from "./terminal-text.js";

/**
 * The version of this gate, read once from the `package.json` next to `dist`.
 * Every JSON report line carries it as `gate_version`, so a report says which
 * gate wrote it.
 */
let cached: string | undefined;

export function readGateVersion(): string {
  if (cached !== undefined) return cached;
  const url = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(url, "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version === "") {
    throw new Error(`spec-gate: no version in ${url.pathname}`);
  }
  cached = pkg.version;
  return cached;
}

/**
 * The JSON text of a report, with the gate version as the last field. No
 * control, format or separator character of a string stands in it as itself.
 * `replacer` is the one of `JSON.stringify`: it sees each field before it is
 * serialised.
 */
export function reportJson(
  report: object,
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  replacer?: (key: string, value: unknown) => unknown,
): string {
  return escapeJson(
    JSON.stringify({ ...report, gate_version: readGateVersion() }, replacer),
  );
}

/** One JSON report line: `reportJson`, newline included. */
export function reportLine(
  report: object,
  // eslint-disable-next-line no-unused-vars
  replacer?: (key: string, value: unknown) => unknown,
): string {
  return `${reportJson(report, replacer)}\n`;
}
