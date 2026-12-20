/**
 * The ledger of what `spec-gate init` rendered in earlier releases, so that an
 * installed file nobody edited can be told from one somebody did.
 *
 * `assets/init-ledger.json` holds one entry per release in which the rendered
 * output of at least one file changed: the version that introduced it, and for
 * every harness and every target path the SHA-256 of the rendered bytes. An
 * entry whose release shipped the `AGENTS.md` section also holds the SHA-256 of
 * its text under `sections`, keyed by the path; the entries of earlier
 * releases have none. A release that changes neither a rendered file nor the
 * section adds no entry. The last entry is the output of the assets in the
 * tree; a test fails when it is not, and
 * `scripts/init-ledger.mjs` rewrites it. `docs/init.md` describes how the
 * install reads the ledger and `CONTRIBUTING.md` the release step.
 *
 * Reading the ledger never fails a run: a file that is missing, too large, not
 * a regular file or not valid is reported as one warning and every file that
 * differs from the planned text is then `conflicted`, as it was before the
 * ledger existed.
 */
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { readHardenedFile } from "../hardened-file.js";
import {
  ALL_HARNESSES,
  type Harness,
  type PlannedFile,
  type PlannedSection,
} from "./plan.js";

export const LEDGER_SCHEMA = "spec-gate-init-ledger/1";

/** The ledger is a few kilobytes; anything larger is not this file. */
export const MAX_LEDGER_BYTES = 1024 * 1024;

/** Harness, then target path (as `init` reports it), then the digest. */
export type LedgerFiles = Partial<Record<Harness, Record<string, string>>>;

/** Path, then the digest of the text between the markers of that section. */
export type LedgerSections = Record<string, string>;

export interface LedgerEntry {
  /** The release that introduced this output; it stays in force until the next entry. */
  version: string;
  files: LedgerFiles;
  /** Absent in the entries of releases that shipped no section. */
  sections?: LedgerSections;
}

export interface Ledger {
  schema: typeof LEDGER_SCHEMA;
  entries: LedgerEntry[];
}

export interface LedgerLoad {
  /** Absent exactly when `warning` is set. */
  ledger?: Ledger;
  warning?: string;
}

const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const DIGEST = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** `assets/init-ledger.json` of the package, from `src/init/` and `dist/init/` alike. */
export function packagedLedgerFile(): string {
  return fileURLToPath(
    new URL("../../assets/init-ledger.json", import.meta.url),
  );
}

/** Negative, zero or positive as `a` is before, equal to or after `b`; both are `x.y.z`. */
export function compareVersions(a: string, b: string): number {
  const pa = VERSION.exec(a);
  const pb = VERSION.exec(b);
  if (pa === null || pb === null) {
    throw new Error("a version is x.y.z with numbers only");
  }
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(pa[i]) - Number(pb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The digests of the planned files of every harness the plan holds. */
export function ledgerFilesOf(files: readonly PlannedFile[]): LedgerFiles {
  const out: LedgerFiles = {};
  for (const harness of ALL_HARNESSES) {
    const mine = files.filter((f) => f.harness === harness);
    if (mine.length === 0) continue;
    const paths: Record<string, string> = {};
    for (const file of mine) {
      paths[file.segments.join("/")] = sha256Hex(file.content);
    }
    out[harness] = paths;
  }
  return out;
}

/** The digest of the section text, or undefined when the assets carry none. */
export function ledgerSectionsOf(
  section: PlannedSection | undefined,
): LedgerSections | undefined {
  if (section === undefined) return undefined;
  return { [section.segments.join("/")]: sha256Hex(section.content) };
}

/** What an entry renders: the files and the sections, in one comparable text. */
function outputKey(
  files: LedgerFiles,
  sections: LedgerSections | undefined,
): string {
  return JSON.stringify({ files, sections: sections ?? null });
}

/** Whether the output `files` and `sections` is what `entry` holds. */
export function entryHoldsOutput(
  entry: LedgerEntry | undefined,
  files: LedgerFiles,
  sections: LedgerSections | undefined,
): boolean {
  return (
    entry !== undefined &&
    outputKey(entry.files, entry.sections) === outputKey(files, sections)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What is wrong with the shape of `value`, or undefined when it is a ledger. */
function shapeProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return "not an object";
  if (value["schema"] !== LEDGER_SCHEMA) return "unknown schema";
  const entries = value["entries"];
  if (!Array.isArray(entries) || entries.length === 0) {
    return "no entries";
  }
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry)) return "an entry is not an object";
    const version = entry["version"];
    if (typeof version !== "string" || !VERSION.test(version)) {
      return "an entry has no x.y.z version";
    }
    const sections = entry["sections"];
    if (sections !== undefined) {
      if (!isRecord(sections) || Object.keys(sections).length === 0) {
        return `entry ${version} has no paths for its sections`;
      }
      for (const digest of Object.values(sections)) {
        if (typeof digest !== "string" || !DIGEST.test(digest)) {
          return `entry ${version} has a section digest that is not 64 lowercase hex digits`;
        }
      }
    }
    const files = entry["files"];
    if (!isRecord(files)) return `entry ${version} has no files`;
    for (const [harness, paths] of Object.entries(files)) {
      if (!ALL_HARNESSES.some((h) => h === harness)) {
        return `entry ${version} names an unknown harness`;
      }
      if (!isRecord(paths) || Object.keys(paths).length === 0) {
        return `entry ${version} has no paths for a harness`;
      }
      for (const digest of Object.values(paths)) {
        if (typeof digest !== "string" || !DIGEST.test(digest)) {
          return `entry ${version} has a digest that is not 64 lowercase hex digits`;
        }
      }
    }
  }
  return undefined;
}

/** Throws an `Error` naming the first shape problem; the entries are used as they stand. */
export function parseLedger(text: string): Ledger {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  const problem = shapeProblem(value);
  if (problem !== undefined) throw new Error(problem);
  return value as Ledger;
}

/**
 * The rules that keep the ledger meaningful, checked by the test and by the
 * generator, not at run time: versions strictly ascending, and two neighbours
 * never render the same, since the second would add nothing.
 */
export function ledgerInvariantProblems(ledger: Ledger): string[] {
  const problems: string[] = [];
  for (let i = 1; i < ledger.entries.length; i += 1) {
    const before = ledger.entries[i - 1]!;
    const entry = ledger.entries[i]!;
    if (compareVersions(before.version, entry.version) >= 0) {
      problems.push(`${entry.version} does not come after ${before.version}`);
    }
    if (entryHoldsOutput(before, entry.files, entry.sections)) {
      problems.push(
        `${entry.version} renders the same as ${before.version}, so it adds nothing`,
      );
    }
  }
  return problems;
}

/** Reads the ledger without ever throwing; see the header for what a warning means. */
export function loadLedger(file: string = packagedLedgerFile()): LedgerLoad {
  const cannot = (why: string): LedgerLoad => ({
    warning:
      `the init ledger (assets/init-ledger.json) ${why}; ` +
      "a file that differs from the installed text is reported as conflicted, " +
      "not as outdated",
  });
  // The shared hardened reader: a link at the name is refused at the open
  // and the size bound is checked on the descriptor before any byte is
  // read. The warning wording is the one this file has always used.
  const read = readHardenedFile(file, MAX_LEDGER_BYTES);
  if (!read.ok) {
    if (read.reason === "not-regular") return cannot("is not a regular file");
    if (read.reason === "too-large") return cannot("is too large");
    return cannot("could not be read");
  }
  const text = read.bytes.toString("utf8");
  try {
    return { ledger: parseLedger(text) };
  } catch (err) {
    return cannot(`is not usable (${(err as Error).message})`);
  }
}

/**
 * The first release in the ledger whose rendered file at `harness` and `path`
 * has the digest `sha256`, or undefined when no entry does. Later entries may
 * hold the same bytes for that path when only other files changed.
 */
export function releaseOfDigest(
  ledger: Ledger,
  harness: Harness,
  path: string,
  sha256: string,
): string | undefined {
  let found: string | undefined;
  for (const entry of ledger.entries) {
    if (entry.files[harness]?.[path] !== sha256) continue;
    if (found === undefined || compareVersions(entry.version, found) < 0) {
      found = entry.version;
    }
  }
  return found;
}

/**
 * The first release in the ledger whose section at `path` has the digest
 * `sha256`, or undefined when no entry does.
 */
export function releaseOfSectionDigest(
  ledger: Ledger,
  path: string,
  sha256: string,
): string | undefined {
  let found: string | undefined;
  for (const entry of ledger.entries) {
    if (entry.sections?.[path] !== sha256) continue;
    if (found === undefined || compareVersions(entry.version, found) < 0) {
      found = entry.version;
    }
  }
  return found;
}

/**
 * What keeps a ledger from being released with `packageVersion`: its last
 * entry names a release above the one being cut, a label no release carries.
 * Between releases such an entry is the pending one and fine, so this is only
 * asked at release time (`init-ledger.mjs --check --release`).
 */
export function releaseProblems(
  ledger: Ledger,
  packageVersion: string,
): string[] {
  const last = ledger.entries[ledger.entries.length - 1];
  if (
    last === undefined ||
    compareVersions(last.version, packageVersion) <= 0
  ) {
    return [];
  }
  return [
    `the last entry is ${last.version}, above the package version ${packageVersion}; give it the release's version (edit the label by hand, or run \`npm run init-ledger -- --version <release>\` before the version bump)`,
  ];
}

/**
 * The ledger with the output `files` recorded for `version`. `released` is the
 * version in `package.json`: an entry at or below it has shipped and is never
 * rewritten, an entry above it is the pending one.
 *
 * - the last entry holds that output and is released, or is pending under
 *   that very version: nothing changes;
 * - the last entry is pending: it is replaced, whether or not the output
 *   changed, and `version` may name another release than it did, as long as it
 *   is above `released` and above the entry before; when the output then
 *   equals that entry's, the pending one is dropped;
 * - the last entry has shipped: an entry is appended, `version` above it;
 * - anything else is refused. Throws an `Error` for a refusal.
 */
export function recordOutput(
  ledger: Ledger,
  version: string,
  files: LedgerFiles,
  released: string,
  sections?: LedgerSections,
): Ledger {
  if (!VERSION.test(version)) throw new Error("the version is x.y.z");
  const entries = [...ledger.entries];
  const last = entries[entries.length - 1];
  const pending =
    last !== undefined && compareVersions(last.version, released) > 0;
  if (
    last !== undefined &&
    entryHoldsOutput(last, files, sections) &&
    (!pending || last.version === version)
  ) {
    return ledger;
  }
  if (pending) {
    entries.pop();
    if (compareVersions(version, released) <= 0) {
      throw new Error(
        `${version} has shipped (package version ${released}); name the version of the next release`,
      );
    }
  }
  const before = entries[entries.length - 1];
  if (before !== undefined && compareVersions(version, before.version) <= 0) {
    throw new Error(
      `${version} does not come after ${before.version}, a release that has shipped`,
    );
  }
  if (entryHoldsOutput(before, files, sections)) {
    return { schema: LEDGER_SCHEMA, entries };
  }
  entries.push({
    version,
    files,
    ...(sections !== undefined ? { sections } : {}),
  });
  return { schema: LEDGER_SCHEMA, entries };
}
