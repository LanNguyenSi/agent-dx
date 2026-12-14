/**
 * `computeSpecDigest`: reads one spec directory and the commands file at
 * `commands_ref`, and returns the digest. Any problem is a `DigestError`
 * and no digest exists for that input.
 */
import fs from "node:fs";
import path from "node:path";
import type { ParseResult, Spec, TestPlan } from "../formats/index.js";
import { parseSpec, parseTestPlan } from "../formats/index.js";
import type { DigestParts } from "./digest.js";
import { computeDigest, referencedCommandNames } from "./digest.js";
import { specDirState } from "../lint/files.js";
import { readProbeCommands } from "../lint/probe.js";
import {
  parseCommandSet,
  type CommandSet,
  type FormatError,
} from "../formats/index.js";
import { DigestError } from "./errors.js";
import type { DigestErrorCode } from "./errors.js";
import {
  assertCommit,
  assertRepo,
  readCommandSet,
  repoToplevel,
} from "./git.js";

export const SPEC_FILE = "spec.md";
export const TESTPLAN_FILE = "testplan.yaml";

/** More than the format layer accepts (1 MiB of characters, up to 3 bytes each). */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function readInput(dir: string, name: string): string {
  const file = path.join(dir, name);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DigestError(
        "input-missing",
        `${name} does not exist in ${dir}`,
        {
          file: name,
        },
      );
    }
    throw new DigestError(
      "input-unreadable",
      `${name} cannot be read: ${(err as Error).message}`,
      { file: name },
    );
  }
  if (!stat.isFile()) {
    throw new DigestError(
      "input-not-regular",
      `${name} must be a regular file, not a link or a directory`,
      { file: name },
    );
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new DigestError(
      "input-too-large",
      `${name} is ${stat.size} bytes, the limit is ${MAX_FILE_BYTES}`,
      { file: name },
    );
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    throw new DigestError(
      "input-unreadable",
      `${name} cannot be read: ${(err as Error).message}`,
      { file: name },
    );
  }
  try {
    // Fatal decoding: invalid bytes must not collapse to U+FFFD and so
    // give two different files the same digest.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DigestError("input-not-utf8", `${name} is not valid UTF-8`, {
      file: name,
    });
  }
}

function parsed<T>(
  result: ParseResult<T>,
  code: DigestErrorCode,
  name: string,
): T {
  if (result.ok) return result.value;
  throw new DigestError(
    code,
    `${name} is not valid (${result.errors.length} error(s))`,
    {
      file: name,
      formatErrors: result.errors,
    },
  );
}

export interface DigestOptions {
  /** The repository to read `commands_ref` from. Default: the git top level of the spec directory. */
  repo?: string;
  /**
   * Probe mode (`--probe-commands`): a file in the work tree of the
   * repository, read as the command set instead of
   * `.spec-gate/commands.yaml` at `commands_ref`. Use `computeProbeDigest`
   * to learn the file's digest for the stamp.
   */
  probeCommands?: string;
}

/** The probe file a probe digest read: relative to the work tree, and its `sha256:<hex>`. */
export interface ProbeStamp {
  file: string;
  sha256: string;
}

/** The command set of a probe digest; a read or parse problem is a `DigestError`. */
function probeCommandSet(
  file: string,
  repo: string,
): { set: CommandSet; stamp: ProbeStamp } {
  const read = readProbeCommands(file, repoToplevel(repo));
  if (!read.ok) {
    throw new DigestError(read.code, read.message, {
      file: "--probe-commands",
    });
  }
  const parsed = parseCommandSet(read.text);
  if (!parsed.ok) {
    throw new DigestError(
      "commands-file-invalid",
      `the --probe-commands file ${read.file} is not valid`,
      { file: read.file, formatErrors: parsed.errors as FormatError[] },
    );
  }
  return { set: parsed.value, stamp: { file: read.file, sha256: read.sha256 } };
}

/** Loads and parses the inputs and resolves the referenced commands. */
export function loadDigestParts(
  specDir: string,
  options: DigestOptions = {},
): DigestParts {
  return loadParts(specDir, options).parts;
}

function loadParts(
  specDir: string,
  options: DigestOptions,
): { parts: DigestParts; probe?: ProbeStamp } {
  const dir = path.resolve(specDir);
  if (specDirState(dir) === "symlink") {
    throw new DigestError(
      "spec-dir-invalid",
      `${specDir} is a symlink, refusing to read it`,
    );
  }
  let isDir = false;
  try {
    isDir = fs.statSync(dir).isDirectory();
  } catch {
    // reported below
  }
  if (!isDir) {
    throw new DigestError("spec-dir-invalid", `${specDir} is not a directory`);
  }
  const spec: Spec = parsed(
    parseSpec(readInput(dir, SPEC_FILE)),
    "spec-invalid",
    SPEC_FILE,
  );
  const testPlan: TestPlan = parsed(
    parseTestPlan(readInput(dir, TESTPLAN_FILE)),
    "testplan-invalid",
    TESTPLAN_FILE,
  );

  const repo =
    options.repo !== undefined ? path.resolve(options.repo) : repoToplevel(dir);
  assertRepo(repo);
  const ref = spec.frontmatter.commands_ref;
  assertCommit(repo, ref);

  const names = referencedCommandNames(testPlan);
  const commands: Record<string, readonly string[]> = {};
  // In probe mode the file is read whether or not a row names a command, so
  // the stamp always names the bytes that were read.
  const probe =
    options.probeCommands !== undefined
      ? probeCommandSet(options.probeCommands, repo)
      : undefined;
  if (names.length > 0) {
    const set = probe !== undefined ? probe.set : readCommandSet(repo, ref);
    for (const name of names) {
      // A name the file does not define is left out; `buildDigestInput`
      // refuses the missing argv, so there is one `command-ref-unknown` check.
      const entry = set.commands.find((c) => c.name === name);
      if (entry === undefined) continue;
      commands[name] = entry.argv;
    }
  }
  const parts = { spec, testPlan, commands };
  return probe !== undefined ? { parts, probe: probe.stamp } : { parts };
}

/** The digest of the spec directory, `sha256:<64 hex>`. */
export function computeSpecDigest(
  specDir: string,
  options: DigestOptions = {},
): string {
  return computeDigest(loadDigestParts(specDir, options));
}

/**
 * The digest of the spec directory in probe mode, and the probe file it
 * read. The digest is not one that `propose`, `approve-check`, `export` or
 * `closure` accept: none of them reads a probe file.
 */
export function computeProbeDigest(
  specDir: string,
  options: DigestOptions & { probeCommands: string },
): { digest: string; probe: ProbeStamp } {
  const loaded = loadParts(specDir, options);
  return { digest: computeDigest(loaded.parts), probe: loaded.probe! };
}
