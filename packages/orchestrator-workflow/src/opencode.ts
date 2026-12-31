import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";

import type { ModelAlias, ModelClass, Role } from "./models.js";
import {
  CLASS_MODELS,
  MODEL_ID_FORBIDDEN_CHARS,
  isModelAlias,
  lowerModelClass,
} from "./models.js";
import { isRegularFile, resolveExecutable } from "./resolve-executable.js";

// ---------------------------------------------------------------------------
// Pure catalog helpers (unit-testable without shell access)
// ---------------------------------------------------------------------------

/**
 * Splits raw `opencode models` stdout into a list of trimmed non-empty lines,
 * each of the form `provider/model-id`.
 */
export function parseOpencodeCatalog(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Returns the provider id: the substring before the first `/`.
 * e.g. `github-copilot/claude-sonnet-4.6` → `github-copilot`
 *      `openrouter/anthropic/claude-sonnet-4.6` → `openrouter`
 */
export function providerOf(modelLine: string): string {
  return modelLine.slice(0, modelLine.indexOf("/"));
}

/**
 * Infers which provider to use for alias resolution.
 *
 * - If `explicit` is given, it is returned as-is (no catalog check).
 * - Otherwise the catalog is scanned for providers that offer at least one
 *   model whose id segment (the part after `provider/`) starts with `claude-`.
 *   Exactly one such provider → use it.
 *   More than one → `{ provider: undefined, ambiguous: true }`.
 *   None → `{ provider: undefined, ambiguous: false }`.
 */
export function detectProvider(opts: {
  catalog: string[];
  explicit?: string;
}): { provider?: string; ambiguous: boolean } {
  if (opts.explicit !== undefined) {
    return { provider: opts.explicit, ambiguous: false };
  }

  const providers = new Set<string>();
  for (const line of opts.catalog) {
    if (line.indexOf("/") <= 0) continue;
    const provider = providerOf(line);
    const remainder = line.slice(provider.length + 1);
    if (remainder.startsWith("claude-")) {
      providers.add(provider);
    }
  }

  if (providers.size === 1) {
    return { provider: [...providers][0], ambiguous: false };
  }
  if (providers.size > 1) {
    return { provider: undefined, ambiguous: true };
  }
  return { provider: undefined, ambiguous: false };
}

// Tags that mark non-canonical variants to skip when better options exist.
const NON_CANONICAL_MARKERS = ["-fast", "-thinking", "-mini", "-latest"];

function isNonCanonical(idSegment: string): boolean {
  return NON_CANONICAL_MARKERS.some(
    (marker) => idSegment.endsWith(marker) || idSegment.includes(marker + "-"),
  );
}

/** Parses the numeric version from a model id after removing the family token prefix. */
function parseVersion(idSegment: string, familyToken: string): number[] {
  const suffix = idSegment.slice(familyToken.length);
  // Split on `.` and `-`, keep only numeric parts.
  return suffix
    .split(/[.\-]/)
    .filter((p) => /^\d+$/.test(p))
    .map(Number);
}

function compareVersions(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

const FAMILY_TOKENS: Record<ModelAlias, string> = {
  sonnet: "claude-sonnet",
  opus: "claude-opus",
  haiku: "claude-haiku",
  fable: "claude-fable",
};

/**
 * Finds the best fully-qualified `provider/model-id` line for a given alias
 * from the live catalog.
 *
 * Selection rules:
 * 1. Only lines starting with `${provider}/` whose remainder starts with the
 *    family token are candidates.
 * 2. Non-canonical variants (`-fast`, `-thinking`, `-mini`, `-latest`) are
 *    excluded unless no canonical candidates remain.
 * 3. Among remaining candidates, the one with the highest parsed version wins.
 *
 * Returns `undefined` when no matching line exists.
 */
export function resolveAlias(
  provider: string,
  alias: ModelAlias,
  catalog: string[],
): string | undefined {
  const familyToken = FAMILY_TOKENS[alias];
  const prefix = `${provider}/`;

  const allCandidates = catalog.filter((line) => {
    if (!line.startsWith(prefix)) return false;
    const remainder = line.slice(prefix.length);
    return remainder.startsWith(familyToken);
  });

  if (allCandidates.length === 0) return undefined;

  const canonical = allCandidates.filter(
    (line) => !isNonCanonical(line.slice(prefix.length)),
  );
  const candidates = canonical.length > 0 ? canonical : allCandidates;

  let best: string | undefined;
  let bestVersion: number[] = [];

  for (const line of candidates) {
    const remainder = line.slice(prefix.length);
    const version = parseVersion(remainder, familyToken);
    if (best === undefined || compareVersions(version, bestVersion) > 0) {
      best = line;
      bestVersion = version;
    }
  }

  return best;
}

/**
 * Resolves a model class to a fully-qualified id. When the class's own alias
 * has no model in the catalog, the next lower class that has one is used and
 * `usedClass` names it; `undefined` means no class at or below resolved.
 */
export function resolveClassWithFallback(
  provider: string,
  modelClass: ModelClass,
  catalog: string[],
): { model: string; usedClass: ModelClass } | undefined {
  for (
    let current: ModelClass | undefined = modelClass;
    current !== undefined;
    current = lowerModelClass(current)
  ) {
    const model = resolveAlias(provider, CLASS_MODELS[current], catalog);
    if (model !== undefined) return { model, usedClass: current };
  }
  return undefined;
}

/**
 * Resolves each role's model string to a fully-qualified opencode id or
 * `undefined` (meaning: omit `model:` and inherit the session model).
 *
 * - Already fully-qualified values (contain `/`) pass through unchanged.
 * - Known aliases are resolved via the live catalog + provider detection. An
 *   alias with no model in the catalog is never replaced by another model:
 *   `model:` is omitted, with a warning.
 * - Unknown bare strings (not an alias, no `/`) → `undefined` + warning.
 * - When provider detection is ambiguous or yields nothing → `undefined` +
 *   one combined warning asking the user to pass `--opencode-provider <id>`
 *   or fully-qualified `--models`.
 *
 * `reportRoles` limits the warnings to the roles whose resolved value the
 * caller actually uses; every role is still resolved. It defaults to all
 * roles.
 */
export function resolveOpencodeModels(
  roleModels: Record<Role, string>,
  opts: {
    catalog: string[];
    explicitProvider?: string;
    reportRoles?: Role[];
  },
): { resolved: Record<Role, string | undefined>; warnings: string[] } {
  const { catalog, explicitProvider, reportRoles } = opts;
  const resolved = {} as Record<Role, string | undefined>;
  const warnings: string[] = [];
  const reported = (role: Role) =>
    reportRoles === undefined || reportRoles.includes(role);

  // Lazily detect provider once, shared across all roles.
  let providerResult: { provider?: string; ambiguous: boolean } | undefined;
  let providerWarningNeeded = false;

  for (const [role, model] of Object.entries(roleModels) as [Role, string][]) {
    if (model.includes("/")) {
      // Already fully qualified — pass through.
      resolved[role] = model;
      continue;
    }

    if (!isModelAlias(model)) {
      resolved[role] = undefined;
      if (reported(role))
        warnings.push(
          `Role "${role}": "${model}" is not a known alias and has no provider prefix; model: will be omitted (inherits session model).`,
        );
      continue;
    }

    // Known alias — need provider.
    if (providerResult === undefined) {
      providerResult = detectProvider({
        catalog,
        explicit: explicitProvider,
      });
    }

    if (providerResult.provider === undefined) {
      // Warning will be added once after the loop.
      resolved[role] = undefined;
      if (reported(role)) providerWarningNeeded = true;
      continue;
    }

    const fq = resolveAlias(providerResult.provider, model, catalog);
    if (fq === undefined) {
      resolved[role] = undefined;
      if (reported(role))
        warnings.push(
          `Role "${role}": provider "${providerResult.provider}" has no "${model}" model in the catalog; model: will be omitted.`,
        );
    } else {
      resolved[role] = fq;
    }
  }

  // Emit one combined warning for ambiguous / no-provider cases.
  if (providerResult !== undefined && providerWarningNeeded) {
    const msg = providerResult.ambiguous
      ? `Multiple providers offer Claude models in the live catalog; cannot auto-detect. Pass --opencode-provider <id> or use fully-qualified --models (e.g. provider/model-id) per role to resolve aliases.`
      : `No provider offering Claude models found in the live catalog. Pass --opencode-provider <id> or use fully-qualified --models (e.g. provider/model-id) per role to resolve aliases.`;
    warnings.push(msg);
  }

  return { resolved, warnings };
}

// ---------------------------------------------------------------------------
// Impure shell-out (kept tiny and free of logic so tests avoid it)
// ---------------------------------------------------------------------------

/** Injection points of {@link loadOpencodeCatalog}; defaults use the real process. */
export interface OpencodeCatalogDeps {
  platform?: string;
  pathEnv?: string | undefined;
  pathExt?: string | undefined;
  isFile?: (path: string) => boolean;
  /** Environment the time limit variable is read from. */
  env?: Record<string, string | undefined>;
  /** Directory the child runs in; a neutral one, never the target repository. */
  cwd?: () => string;
  execFile?: typeof execFileSync;
}

/** What one catalog lookup gave. */
export interface OpencodeCatalogResult {
  /** The lines `opencode models` printed; empty when the lookup failed. */
  models: string[];
  /** Why the lookup gave no catalog; absent when it succeeded. */
  failure?: string;
  /** A problem with the lookup's own settings; the lookup ran all the same. */
  warning?: string;
}

const TIMEOUT_ENV = "OW_OPENCODE_TIMEOUT_MS";
const DEFAULT_TIMEOUT_MS = 10_000;
/** Bound on standard output and error output of the child together. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Longest part of the child's first error line that a warning quotes. */
const MAX_ERROR_LINE = 200;

/** The time limit of the lookup: a positive whole number, else the default. */
function lookupTimeout(value: string | undefined): {
  timeoutMs: number;
  warning?: string;
} {
  if (value === undefined) return { timeoutMs: DEFAULT_TIMEOUT_MS };
  if (/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) {
    return { timeoutMs: Number(value) };
  }
  return {
    timeoutMs: DEFAULT_TIMEOUT_MS,
    warning: `${TIMEOUT_ENV} is not a positive whole number of milliseconds; ignored, the default limit of ${DEFAULT_TIMEOUT_MS} ms applies`,
  };
}

function firstErrorLine(stderr: unknown): string | undefined {
  const line = stripVTControlCharacters(String(stderr ?? ""))
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (line === undefined || line.length <= MAX_ERROR_LINE) return line;
  return `${line.slice(0, MAX_ERROR_LINE)}...`;
}

/** Names the cause of a failed spawn; `cwd` is unset when none was chosen. */
function describeSpawnError(
  error: unknown,
  timeoutMs: number,
  cwd: string | undefined,
): string {
  const { code, status, signal, stderr, message } = error as {
    code?: string;
    status?: number | null;
    signal?: string | null;
    stderr?: unknown;
    message?: string;
  };
  // The code comes first: a child stopped for time or output size can still
  // report an exit status or a signal of its own.
  if (code === "ETIMEDOUT") {
    return `no answer within the time limit of ${timeoutMs} ms (${TIMEOUT_ENV} changes it)`;
  }
  if (code === "ENOBUFS") {
    return `too much output (more than ${MAX_OUTPUT_BYTES / (1024 * 1024)} MiB)`;
  }
  if (code === "ENOENT") {
    // A missing working directory is reported with the same code.
    return cwd !== undefined && !existsSync(cwd)
      ? `it could not be started: its working directory ${cwd} does not exist`
      : "program not found: no opencode on PATH";
  }
  const line = firstErrorLine(stderr);
  const detail = line === undefined ? "no error output" : `error: ${line}`;
  if (typeof status === "number") return `exit code ${status}, ${detail}`;
  if (signal) return `ended by signal ${signal}, ${detail}`;
  return `it could not be started: ${message}`;
}

/** The lines of `opencode models` output, if one of them is a
 * `provider/model-id`. */
function usableCatalog(output: string): string[] | undefined {
  const models = parseOpencodeCatalog(output);
  const usable = models.some(
    (line) => line.indexOf("/") > 0 && !MODEL_ID_FORBIDDEN_CHARS.test(line),
  );
  return usable ? models : undefined;
}

/**
 * Runs `opencode models` and returns the catalog, or the cause when there is
 * none (binary absent, non-zero exit, time limit, too much output, no
 * `provider/model-id` line). It does not throw.
 *
 * The child never runs inside the target repository: it starts in the home
 * directory. On Windows the executable is looked up on `PATH` only (never the
 * current directory or a relative `PATH` entry, `.exe` and `.com` only) and
 * the absolute path is spawned; elsewhere the bare name goes to the operating
 * system's lookup.
 */
export function loadOpencodeCatalog(
  deps: OpencodeCatalogDeps = {},
): OpencodeCatalogResult {
  const { timeoutMs, warning } = lookupTimeout(
    (deps.env ?? process.env)[TIMEOUT_ENV],
  );
  const note = warning === undefined ? {} : { warning };
  const failed = (failure: string) => ({ models: [], failure, ...note });
  let cwd: string | undefined;
  try {
    const platform = deps.platform ?? process.platform;
    const command = resolveExecutable("opencode", {
      platform,
      pathEnv: "pathEnv" in deps ? deps.pathEnv : process.env.PATH,
      pathExt: "pathExt" in deps ? deps.pathExt : process.env.PATHEXT,
      isFile: deps.isFile ?? isRegularFile,
    });
    if (command === undefined) {
      return failed(
        "program not found: no opencode.exe or opencode.com on PATH",
      );
    }
    const run = deps.execFile ?? execFileSync;
    cwd = (deps.cwd ?? homedir)();
    const stdout = run(command, ["models"], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
      cwd,
    });
    const models = usableCatalog(stdout);
    if (models === undefined) {
      return failed("no usable line in its output (no provider/model-id)");
    }
    return { models, ...note };
  } catch (error) {
    // The program can exit 0 and leave a process behind that keeps one of its
    // pipes open until the limit; what it printed is complete then.
    const { code, status, stdout } = error as {
      code?: unknown;
      status?: unknown;
      stdout?: unknown;
    };
    if (code === "ETIMEDOUT" && status === 0) {
      const models = usableCatalog(String(stdout));
      if (models !== undefined) return { models, ...note };
    }
    return failed(describeSpawnError(error, timeoutMs, cwd));
  }
}
