/**
 * `spec-gate init`: installs the skill and the three role files the package
 * ships into the directories a coding agent reads, for Claude Code, Codex
 * and opencode. The write rules are in `install.ts`, the file plan in
 * `plan.ts`; the paths and the update path are described in `docs/init.md`.
 * The command around it, with the optional read of the host that proposes a
 * level for `review_enforcement`, is `verb.ts`.
 */
import { loadAssets } from "./assets.js";
import { InitError, type InitCode } from "./errors.js";
import {
  installFiles,
  resolveRoot,
  type InstallHooks,
  type TargetResult,
  type TargetStatus,
} from "./install.js";
import { loadLedger } from "./ledger.js";
import {
  ALL_HARNESSES,
  planAgentsMd,
  planFiles,
  type Harness,
} from "./plan.js";
import type { InitProposal } from "./proposal.js";

export { InitError, type InitCode } from "./errors.js";
export {
  ALL_HARNESSES,
  composeRole,
  planAgentsMd,
  planFiles,
  ROLE_ACCESS,
  ROLE_PREFIX,
} from "./plan.js";
export { loadAssets, packagedAssetsDir } from "./assets.js";
export {
  compareVersions,
  entryHoldsOutput,
  ledgerFilesOf,
  ledgerInvariantProblems,
  ledgerSectionsOf,
  LEDGER_SCHEMA,
  loadLedger,
  packagedLedgerFile,
  parseLedger,
  recordOutput,
  releaseOfDigest,
  releaseOfSectionDigest,
  releaseProblems,
  sha256Hex,
  type Ledger,
  type LedgerEntry,
  type LedgerFiles,
  type LedgerSections,
} from "./ledger.js";
export { planSection, SECTION_BEGIN, SECTION_END } from "./section.js";
export { tomlString } from "./toml.js";
export { proposalFor, type InitProposal } from "./proposal.js";
export type { Harness, PlannedFile, PlannedSection } from "./plan.js";
export type { TargetResult, TargetStatus } from "./install.js";

export const INIT_SCHEMA = "spec-gate-init/1";

export interface InitOptions {
  /** `all` or a comma list of `claude`, `codex` and `opencode`; default `claude`. */
  harness?: string;
  /** The directory the paths are resolved under; default the working directory. */
  targetDir?: string;
  /** Replace a file whose bytes differ. */
  force?: boolean;
  /**
   * Also install the fenced entry rule into `AGENTS.md` of the target
   * directory. Without it that file is neither read nor written.
   */
  agentsMd?: boolean;
  /** Test seam: an `assets/` directory in place of the packaged one. */
  assetsDir?: string;
  /** Test seam: a ledger file in place of the packaged `assets/init-ledger.json`. */
  ledgerFile?: string;
  /** Test seam: callbacks in the gaps between the inspection of a file and its write. */
  hooks?: InstallHooks;
}

export interface InitReport {
  schema: typeof INIT_SCHEMA;
  /** False exactly when the status is `conflicted` or `outdated`. */
  ok: boolean;
  /**
   * The worst of the targets: `conflicted`, else `outdated`, else `written`,
   * else `unchanged`.
   */
  status: TargetStatus;
  targets: TargetResult[];
  /** Present only when the ledger could not be used and a file differed. */
  warnings?: string[];
  /**
   * Present only when the command was given `--github-repo` and `--branch`:
   * the level proposed for `review_enforcement`, from what the host says
   * about that branch. `runInit` itself never sets it; the verb adds it.
   */
  proposal?: InitProposal;
}

export type InitOutcome =
  | { ok: true; report: InitReport }
  | { ok: false; code: InitCode; message: string };

/** The harnesses a `--harness` value names, in the plan's order; refuses anything else. */
export function parseHarnesses(value: string): Harness[] {
  if (value === "all") return [...ALL_HARNESSES];
  const wanted = new Set<Harness>();
  for (const token of value.split(",")) {
    const harness = ALL_HARNESSES.find((h) => h === token);
    if (harness === undefined) {
      throw new InitError(
        "unknown_harness",
        "--harness takes all, or a comma separated list of claude, codex and opencode",
      );
    }
    wanted.add(harness);
  }
  return ALL_HARNESSES.filter((h) => wanted.has(h));
}

function worst(targets: readonly TargetResult[]): TargetStatus {
  if (targets.some((t) => t.status === "conflicted")) return "conflicted";
  if (targets.some((t) => t.status === "outdated")) return "outdated";
  if (targets.some((t) => t.status === "written")) return "written";
  return "unchanged";
}

/** The working directory, or a refusal when it no longer exists. */
function workingDirectory(): string {
  try {
    return process.cwd();
  } catch {
    throw new InitError(
      "target_not_found",
      "the working directory does not exist",
    );
  }
}

/**
 * What `runInit` refuses about the harness list and the target directory,
 * found without reading an asset or writing a file: for a caller that must
 * not act (ask a host, say) before these two hold.
 */
export function checkInitInputs(
  options: Pick<InitOptions, "harness" | "targetDir"> = {},
): { ok: true } | { ok: false; code: InitCode; message: string } {
  try {
    parseHarnesses(options.harness ?? "claude");
    if (options.targetDir === "") {
      throw new InitError(
        "empty_target_dir",
        "--target-dir needs a directory name",
      );
    }
    resolveRoot(options.targetDir ?? workingDirectory());
    return { ok: true };
  } catch (err) {
    if (err instanceof InitError) {
      return { ok: false, code: err.code, message: err.message };
    }
    throw err;
  }
}

export function runInit(options: InitOptions = {}): InitOutcome {
  try {
    const harnesses = parseHarnesses(options.harness ?? "claude");
    if (options.targetDir === "") {
      throw new InitError(
        "empty_target_dir",
        "--target-dir needs a directory name",
      );
    }
    const assets =
      options.assetsDir === undefined
        ? loadAssets()
        : loadAssets(options.assetsDir);
    const files = planFiles(assets, harnesses);
    const { ledger, warning } =
      options.ledgerFile === undefined
        ? loadLedger()
        : loadLedger(options.ledgerFile);
    const section =
      options.agentsMd === true ? planAgentsMd(assets) : undefined;
    const targets = installFiles(
      options.targetDir ?? workingDirectory(),
      files,
      options.force === true,
      options.hooks,
      ledger,
      section,
    );
    const status = worst(targets);
    // The ledger only matters for a file that differs and is left alone; a
    // run that found none has nothing to warn about.
    const degraded =
      warning !== undefined && targets.some((t) => t.status === "conflicted");
    return {
      ok: true,
      report: {
        schema: INIT_SCHEMA,
        ok: status !== "conflicted" && status !== "outdated",
        status,
        targets,
        ...(degraded ? { warnings: [warning] } : {}),
      },
    };
  } catch (err) {
    if (err instanceof InitError) {
      return { ok: false, code: err.code, message: err.message };
    }
    throw err;
  }
}
