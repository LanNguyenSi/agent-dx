/**
 * The assets of ten earlier releases of the package, kept under
 * `test/init/history/<version>/` as they were released, so the ledger can be
 * checked against files an older `init` really wrote. 0.1.1 rendered what
 * 0.1.0 did, 0.7.0 what 0.6.0 did and 0.12.0 what 0.11.0 did; none of the three
 * has a copy.
 */
import path from "node:path";
import { expect } from "vitest";
import { runInit, type Harness } from "../../src/init/index.js";
import { PKG_DIR } from "./helpers.js";

export const HISTORY_DIR = path.join(PKG_DIR, "test", "init", "history");

/** The earlier releases with a copy, oldest first. */
export const OLD_VERSIONS = [
  "0.1.0",
  "0.1.2",
  "0.2.0",
  "0.3.0",
  "0.6.0",
  "0.8.0",
  "0.10.0",
  "0.11.0",
  "0.13.0",
  "0.13.1",
] as const;
export type OldVersion = (typeof OLD_VERSIONS)[number];

export function oldAssetsDir(version: OldVersion): string {
  return path.join(HISTORY_DIR, version);
}

/** What `init` of release `version` wrote for `harnesses` below `dir`. */
export function installOld(
  dir: string,
  version: OldVersion,
  harnesses: string,
): void {
  const result = runInit({
    harness: harnesses,
    targetDir: dir,
    assetsDir: oldAssetsDir(version),
  });
  expect(result.ok).toBe(true);
}

export type { Harness };
