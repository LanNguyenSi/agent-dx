#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { Command, Option } from "commander";
import inquirer from "inquirer";

import { PACKAGE_VERSION } from "./assets.js";
import { escapeControlChars, escapeJsonOutput } from "./briefing.js";
import { buildApplyInitInputs } from "./cli-apply.js";
import { buildInitInitInputs } from "./cli-init.js";
import {
  CODEX_FALLBACK_MODES,
  CodexFallbackError,
  parseCodexFallbackMode,
} from "./codex-fallback.js";
import type { CodexFallbackMode } from "./codex-fallback.js";
import { resolveInitInputs } from "./cli-inputs.js";
import { HARNESSES, detectHarnesses } from "./detect.js";
import type { Harness } from "./detect.js";
import { DEFAULT_MODELS, PROFILES } from "./models.js";
import { MANIFEST_PATH, readInstalledManifest, runInit } from "./init.js";
import type { Manifest } from "./init.js";
import {
  CodexCatalogError,
  codexModelsRoutingPatch,
  mergeRouting,
  parseCodexModelCandidates,
  parseRoutingOption,
} from "./routing.js";
import {
  codexCatalogWarnings,
  legacyOpencodeFallbacks,
  parseOpencodeModelMaps,
  mergeRoutingStateLayers,
} from "./routing-state.js";
import type { HarnessRouting } from "./routing.js";
import {
  OPERATOR_MANIFEST_FILENAME,
  OperatorManifestBackupError,
  OperatorManifestLockTimeoutError,
  applyRegistrationFailureMessage,
  createOperatorManifest,
  operatorManifestState,
  readOperatorManifest,
  resolveOperatorHome,
  safeRealpath,
  updateManifestWithBackup,
  upsertOperatorTarget,
} from "./operator-manifest.js";
import type {
  OperatorManifest,
  OperatorManifestDefaults,
} from "./operator-manifest.js";
import type { UninstallReport } from "./uninstall.js";
import { runUninstall } from "./uninstall.js";
import { SymlinkRefusedError } from "./target-fs.js";
import {
  DOCTOR_TEST_LOCK_TIMEOUT_ENV,
  adoptExitCodeForStatus,
  adoptJsonExtras,
  inspectTarget,
  resolveDoctorLockOptions,
  runDoctor,
  statOrClassify,
  suppressSuccessLine,
  targetReportToJson,
} from "./doctor.js";
import type { DoctorReport, TargetReport } from "./doctor.js";

/**
 * Text that comes from a target repository, the operator registry or an
 * option file reaches the terminal only through this escape, so none of it
 * can start a line of its own or send a terminal escape sequence.
 */
const esc = escapeControlChars;

/** The escaped message of a caught value, for a line printed on a terminal. */
function errorText(error: unknown): string {
  // The substitution table keeps its own line breaks; every line is escaped
  // alone, so a line feed that came from a model name stays escaped.
  if (error instanceof CodexFallbackError) {
    return error.lines.map(esc).join("\n");
  }
  return esc(error instanceof Error ? error.message : String(error));
}

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function showPaths(label: string, paths: string[]): void {
  if (paths.length === 0) return;
  console.log(`${label}:`);
  for (const path of paths) console.log(`  ${esc(path)}`);
}

/**
 * Formats the "installed for: ..." clause of `init`/`apply`'s final summary
 * line. An empty `harnesses` list is templates-only mode (`--harness none`):
 * "installed for: " with nothing after the colon reads as broken output, so
 * that case prints "templates only" instead.
 */
function installedForClause(harnesses: Harness[]): string {
  return harnesses.length > 0
    ? `installed for: ${harnesses.join(", ")}`
    : "templates only";
}

function requireDirectory(dir: string): string | undefined {
  const targetDir = resolve(dir);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    console.error(`Target is not a directory: ${esc(targetDir)}`);
    process.exitCode = 1;
    return undefined;
  }
  return targetDir;
}

function readJsonOption(path: string, option: string): unknown {
  try {
    return JSON.parse(readFileSync(resolve(path), "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read ${option} JSON file ${path}: ${reason}`);
  }
}

/**
 * The `--routing` file, refused when a Codex leaf names an internal alias
 * class instead of a model id; see `parseRoutingOption`.
 */
function routingOption(path: string | undefined): HarnessRouting | undefined {
  return path === undefined
    ? undefined
    : parseRoutingOption(readJsonOption(path, "--routing"));
}

/**
 * `resolveInitInputs` was extracted from `init` and typed against `init`'s
 * per-repo `Manifest` (kit/version/files/installedAt included), since that
 * is the only "previous install" shape it existed to read before this
 * command. `setup` has no repository and no such record; it only has the
 * operator manifest's `defaults` (harnesses/profile/models/tiers). The
 * function only ever reads those four fields off `previous`, so this maps
 * `defaults` into a `Manifest`-shaped value with harmless placeholders for
 * the unused fields, rather than changing `resolveInitInputs`'s signature
 * or semantics.
 */
function defaultsAsManifest(
  defaults: OperatorManifestDefaults | undefined,
): Manifest | undefined {
  if (!defaults) return undefined;
  return {
    kit: "orchestrator-workflow",
    version: PACKAGE_VERSION,
    harnesses: defaults.harnesses,
    models: { ...DEFAULT_MODELS, ...defaults.models },
    profile: defaults.profile,
    tiers: defaults.tiers,
    routing: defaults.routing,
    ...parseOpencodeModelMaps(defaults),
    files: {},
    installedAt: "",
  };
}

/**
 * Order- and completeness-insensitive comparison of two operator defaults
 * sets, used to decide whether `setup` needs to rewrite the manifest at
 * all (a plain re-run that resolves to the same values must not touch
 * `updatedAt` or the file).
 */
function defaultsEqual(
  a: OperatorManifestDefaults,
  b: OperatorManifestDefaults,
): boolean {
  const normalize = (d: OperatorManifestDefaults) =>
    JSON.stringify({
      harnesses: [...d.harnesses].sort(),
      profile: d.profile,
      tiers: d.tiers,
      models: Object.fromEntries(
        Object.entries(d.models).sort(([x], [y]) => x.localeCompare(y)),
      ),
      routing: d.routing ?? {},
      ...parseOpencodeModelMaps(d),
    });
  return normalize(a) === normalize(b);
}

const CODEX_FALLBACK_OPTION = "--codex-fallback <mode>";
const CODEX_FALLBACK_DESCRIPTION = `with --codex-catalog, what happens when the catalog lacks a selected Codex model (${CODEX_FALLBACK_MODES.join(", ")}): stop (default) ends before anything is written and prints the substitution table, degrade applies that table and records each substitute next to the intended routing; no effect without a catalog`;

const program = new Command();

program
  .name("orchestrator-workflow")
  .description(
    "Install an orchestrator-led agent workflow into a repository: .ai/ run state, an AGENTS.md policy section, and per-harness subagent definitions",
  )
  .version(PACKAGE_VERSION);

program
  .command("init")
  .description("Install or refresh the workflow kit in a target repository")
  .argument("[dir]", "target repository directory", ".")
  .option("-y, --yes", "accept all defaults and skip prompts")
  .option("-f, --force", "overwrite kit-owned files that have local edits")
  .option(
    "--harness <list>",
    `comma-separated harnesses (${HARNESSES.join(", ")}), or "none" alone for templates-only mode (.ai/workflow/** and .ai/runs/.gitkeep only, no AGENTS.md/CLAUDE.md/harness files); default: detected plus previously installed, else claude`,
  )
  .option(
    "--models <spec>",
    'per-role model overrides, e.g. "implementer=sonnet,reviewer=opus"',
  )
  .option("--routing <json-file>", "harness/role/tier routing patch JSON")
  .option("--codex-models <json-file>", "sparse Codex model alias map JSON")
  .option(
    "--codex-catalog <json-file>",
    "optional offline Codex capability catalog JSON to validate before writing",
  )
  .option(CODEX_FALLBACK_OPTION, CODEX_FALLBACK_DESCRIPTION)
  .option(
    "--profile <profile>",
    `subagent role profile (${PROFILES.join(", ")}); default: full, or the previously installed profile on a re-run`,
  )
  .option(
    "--opencode-provider <id>",
    "opencode provider id for alias resolution (e.g. github-copilot); auto-detected when omitted",
  )
  .option(
    "--tiers",
    "also render per-role effort-tier subagent variants (<role>-<tier>.md); default: off, or the previously installed value on a re-run",
  )
  .option(
    "--no-tiers",
    "explicitly turn effort-tier subagent variants off, overriding a previously installed --tiers value",
  )
  .action(
    async (
      dir: string,
      opts: {
        yes?: boolean;
        force?: boolean;
        harness?: string;
        models?: string;
        routing?: string;
        codexModels?: string;
        codexCatalog?: string;
        codexFallback?: string;
        profile?: string;
        opencodeProvider?: string;
        tiers?: boolean;
      },
    ) => {
      const targetDir = requireDirectory(dir);
      if (!targetDir) return;
      const interactive = !opts.yes && isInteractive();
      let routing: HarnessRouting | undefined;
      let codexCatalog: unknown;
      let codexFallback: CodexFallbackInputs;
      try {
        routing = mergeRouting(
          codexModelsOption(opts.codexModels),
          routingOption(opts.routing),
        );
        codexCatalog = opts.codexCatalog
          ? readJsonOption(opts.codexCatalog, "--codex-catalog")
          : undefined;
        codexFallback = codexFallbackInputs(opts);
      } catch (error) {
        console.error(errorText(error));
        process.exitCode = 2;
        return;
      }

      // Say where files will land BEFORE anything is written; an accidental
      // cwd (e.g. $HOME) is the most likely operator mistake.
      console.log(`Installing into ${esc(targetDir)}`);
      if (!existsSync(join(targetDir, ".git"))) {
        console.log(
          "Note: the target is not a git repository root. Pass a directory argument (init <dir>) if this is not the repo you meant.",
        );
      }

      const detected = detectHarnesses(targetDir);
      console.log(
        detected.length > 0
          ? `Detected harness configs: ${esc(detected.join(", "))}`
          : "No existing harness configs detected",
      );
      // A previous install is the baseline; re-runs refresh it instead of
      // resetting harnesses and models to the shipped defaults.
      const previous = readInstalledManifest(targetDir);
      if (previous) {
        const version = previous.version || "unknown version";
        const installedFor =
          previous.harnesses.length > 0
            ? previous.harnesses.join(", ")
            : "none recorded";
        console.log(
          esc(
            `Found existing install (${version.startsWith("unknown") ? version : `v${version}`}, harnesses: ${installedFor}, profile: ${previous.profile}, tiers: ${previous.tiers})`,
          ),
        );
      }

      const {
        harnesses,
        profile,
        models,
        tiers,
        opencodeModels,
        opencodeClassModels,
        routing: resolvedRouting,
        warnings,
      } = await resolveInitInputs(
        // The sticky-branch wiring itself (neither `stickyPreChecked` nor
        // `stickyAnnotateDetected` overridden, so `resolveInitInputs`'s own
        // `?? []` / `?? detected` defaults apply) is pinned inside
        // `buildInitInitInputs` and covered by a dedicated test
        // (`test/cli-init.test.ts`), not by this call site.
        buildInitInitInputs(detected, previous, interactive, {
          ...opts,
          routing,
        }),
      );
      for (const w of warnings) {
        process.stderr.write(`${esc(w)}\n`);
      }

      const report = runInitExitOnCatalogFailure({
        targetDir,
        harnesses,
        models,
        profile,
        force: opts.force,
        opencodeModels,
        tiers,
        opencodeClassModels,
        routing: resolvedRouting,
        routingMode: "replace",
        codexCatalog,
        codexFallback: codexFallback.fallback,
        codexModelCandidates: codexFallback.candidates,
      });
      if (!report) return;

      showPaths("Created", report.written);
      showPaths("Updated", report.updated);
      showPaths("Unchanged", report.skipped);
      showPaths(
        "Conflicts (local edits kept, re-run with --force to overwrite)",
        report.conflicted,
      );
      for (const note of report.notes) console.log(esc(note));
      console.log(
        `\norchestrator-workflow v${PACKAGE_VERSION} ${installedForClause(harnesses)} (profile: ${profile}, tiers: ${tiers})`,
      );
    },
  );

program
  .command("setup")
  .description(
    "Write or update this operator's default install options (harnesses, profile, models, tiers, routing), used as the baseline for future installs; touches no repository. When rewriting an existing operator manifest drops values (an unknown key, an invalid entry, an unreadable target entry), each is named in a warning line on stderr and the previous file is kept as manifest.json.bak in the operator home (one generation, replaced by the next such rewrite).",
  )
  .option("-y, --yes", "accept all defaults and skip prompts")
  .option(
    "--harness <list>",
    `comma-separated harnesses (${HARNESSES.join(", ")}); default: previously stored, or claude`,
  )
  .option(
    "--models <spec>",
    'per-role model overrides, e.g. "implementer=sonnet,reviewer=opus"',
  )
  .option("--routing <json-file>", "harness/role/tier routing patch JSON")
  .option("--codex-models <json-file>", "sparse Codex model alias map JSON")
  .option(
    "--codex-catalog <json-file>",
    "optional offline Codex capability catalog JSON to validate before saving",
  )
  .option(
    CODEX_FALLBACK_OPTION,
    `${CODEX_FALLBACK_DESCRIPTION}; the stored defaults always keep the intended routing, degrade only lets them be saved and prints the substitutes an install given the same --codex-models file would use`,
  )
  .option(
    "--profile <profile>",
    `subagent role profile (${PROFILES.join(", ")}); default: full, or the previously stored profile on a re-run`,
  )
  .option(
    "--opencode-provider <id>",
    "opencode provider id for alias resolution (e.g. github-copilot); auto-detected when omitted",
  )
  .option(
    "--tiers",
    "select per-role effort-tier subagent variants by default; default: off, or the previously stored value on a re-run",
  )
  .option(
    "--no-tiers",
    "explicitly turn effort-tier subagent variants off, overriding a previously stored --tiers value",
  )
  .action(
    async (opts: {
      yes?: boolean;
      harness?: string;
      models?: string;
      routing?: string;
      codexModels?: string;
      codexCatalog?: string;
      codexFallback?: string;
      profile?: string;
      opencodeProvider?: string;
      tiers?: boolean;
    }) => {
      const interactive = !opts.yes && isInteractive();
      const home = resolveOperatorHome();
      let routingPatch: HarnessRouting | undefined;
      let codexCatalog: unknown;
      let codexFallback: CodexFallbackInputs;
      try {
        routingPatch = mergeRouting(
          codexModelsOption(opts.codexModels),
          routingOption(opts.routing),
        );
        codexCatalog = opts.codexCatalog
          ? readJsonOption(opts.codexCatalog, "--codex-catalog")
          : undefined;
        codexFallback = codexFallbackInputs(opts);
      } catch (error) {
        console.error(errorText(error));
        process.exitCode = 2;
        return;
      }
      console.log(`Operator home: ${esc(home)}`);

      const existing = readOperatorManifest(home);
      if (existing) {
        const installedFor =
          existing.defaults.harnesses.length > 0
            ? existing.defaults.harnesses.join(", ")
            : "none recorded";
        console.log(
          esc(
            `Found existing operator defaults (harnesses: ${installedFor}, profile: ${existing.defaults.profile}, tiers: ${existing.defaults.tiers})`,
          ),
        );
      }

      // No target repository exists to detect harnesses against; "claude"
      // is the same shipped fallback `init` uses for a fresh install with
      // nothing detected and nothing previously recorded.
      const {
        harnesses,
        profile,
        models,
        tiers,
        routing,
        warnings,
        opencodeModels,
        opencodeClassModels,
      } = await resolveInitInputs({
        // No target directory exists to detect against: the stored
        // harnesses are the baseline, and only a first-ever setup falls
        // back to claude, so a codex-only default is not widened silently.
        detected: existing?.defaults.harnesses.length
          ? existing.defaults.harnesses
          : ["claude"],
        interactive,
        previous: defaultsAsManifest(existing?.defaults),
        opts: { ...opts, routing: routingPatch },
      });
      for (const w of warnings) {
        process.stderr.write(`${esc(w)}\n`);
      }

      {
        try {
          for (const warning of codexCatalogWarnings(
            routing,
            { harnesses, profile, tiers },
            codexCatalog,
            codexFallback,
          )) {
            process.stderr.write(`Warning: ${esc(warning)}\n`);
          }
        } catch (error) {
          console.error(errorText(error));
          process.exitCode = 2;
          return;
        }
      }

      const newDefaults: OperatorManifestDefaults = {
        harnesses,
        profile,
        tiers,
        models,
        routing,
        ...legacyOpencodeFallbacks({ opencodeModels, opencodeClassModels }),
      };

      // The prompts and resolution above ran against `existing`, an
      // unlocked read taken before this point; another process (an
      // `apply` registering a target, most plausibly) may have already
      // written a newer manifest by the time this reaches the lock. The
      // mutate callback below re-reads inside the lock (`current`) and
      // merges only the newly computed defaults onto that fresh copy, so
      // `current.targets`/`current.createdAt` are what survive into the
      // write, never `existing`'s (`updateOperatorManifest` is this
      // module's sole write path; nothing here calls the raw writer
      // directly). The unchanged/created/updated decision is likewise
      // made against `current.defaults`, not `existing.defaults`. A
      // manifest that re-reads as `unreadable` inside the lock (damaged or
      // hand-edited since the unlocked `existing` read above) must not be
      // silently replaced with a fresh one: that would discard whatever
      // targets survive in the damaged file. `mutate` returns `undefined`
      // in that case (no write), and the caller below reports it and exits
      // non-zero instead of ever printing a created/updated status.
      let result: ReturnType<typeof updateManifestWithBackup>;
      try {
        result = updateManifestWithBackup(home, (current, state) => {
          if (state.kind === "unreadable") {
            return undefined;
          }
          if (!current) {
            return createOperatorManifest(newDefaults);
          }
          if (defaultsEqual(current.defaults, newDefaults)) {
            return undefined;
          }
          // `updatedAt` is no longer set here: `updateOperatorManifest`
          // stamps it centrally on any write that refreshes an existing
          // manifest (`current` is truthy in this branch), the same way it
          // now does for `apply`'s and `adopt`'s own refreshes (fix-round,
          // review finding L10).
          const manifest: OperatorManifest = {
            ...current,
            defaults: newDefaults,
          };
          return manifest;
        });
      } catch (error) {
        if (!(error instanceof OperatorManifestBackupError)) throw error;
        process.stderr.write(
          `Could not update the operator manifest at ${esc(join(home, OPERATOR_MANIFEST_FILENAME))}: ${esc(error.message)}; nothing was changed.\n`,
        );
        process.exitCode = 1;
        return;
      }
      reportOperatorManifestRewrite(home, result.rewrite);

      if (result.state.kind === "unreadable") {
        process.stderr.write(
          `Operator manifest at ${esc(join(home, "manifest.json"))} is unreadable; back it up and repair it (any recorded targets would be lost by overwriting it), or remove it and run setup again.\n`,
        );
        process.exitCode = 1;
        return;
      }

      const status: "created" | "updated" | "unchanged" = !result.written
        ? "unchanged"
        : result.state.kind === "ok"
          ? "updated"
          : "created";

      console.log(`Harnesses: ${esc(harnesses.join(", "))}`);
      console.log(`Profile: ${esc(profile)}`);
      console.log(
        `Models: ${esc(
          Object.entries(models)
            .map(([role, model]) => `${role}=${model}`)
            .join(", "),
        )}`,
      );
      console.log(`Tiers: ${esc(String(tiers))}`);
      console.log(
        status === "created"
          ? "Created operator defaults."
          : status === "updated"
            ? "Updated operator defaults."
            : "Unchanged.",
      );
      console.log("Next: orchestrator-workflow apply --target <repo>");
    },
  );

program
  .command("uninstall")
  .description(
    "Remove everything init installed from a target repository; run history under .ai/runs/ is kept",
  )
  .argument("[dir]", "target repository directory", ".")
  .option("-y, --yes", "do not ask for confirmation")
  .option("-f, --force", "also remove kit files that have local edits")
  .action(async (dir: string, opts: { yes?: boolean; force?: boolean }) => {
    const targetDir = requireDirectory(dir);
    if (!targetDir) return;
    console.log(`Uninstalling from ${esc(targetDir)}`);

    if (!opts.yes) {
      if (!isInteractive()) {
        console.error(
          "Refusing to uninstall without confirmation in a non-interactive session; pass --yes.",
        );
        process.exitCode = 1;
        return;
      }
      const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
        {
          type: "confirm",
          name: "confirmed",
          message: `Remove the orchestrator-workflow kit from ${esc(targetDir)}?`,
          default: false,
        },
      ]);
      if (!confirmed) {
        console.log("Aborted.");
        return;
      }
    }

    let report: UninstallReport;
    try {
      report = runUninstall({ targetDir, force: opts.force });
    } catch (error) {
      console.error(errorText(error));
      process.exitCode = 1;
      return;
    }
    showPaths("Removed", report.removed);
    showPaths("Kept (local edits or damaged fence)", report.kept);
    showPaths("Already absent", report.missing);
    for (const note of report.notes) console.log(esc(note));
    console.log(`\norchestrator-workflow uninstalled from ${esc(targetDir)}`);
  });

/**
 * Detects a repo manifest whose raw JSON carries a `pin` key that
 * `readInstalledManifest` (init.ts) silently dropped rather than surfacing:
 * a non-string value, or a string that is empty or whitespace-only after
 * trimming. `readInstalledManifest` already re-parses the file itself and
 * applies this exact degradation rule for `pin` specifically; this helper
 * duplicates just that one check against a second, independent parse of
 * the same file, rather than changing `readInstalledManifest`'s return
 * shape to also report which fields it dropped. Read failures (missing
 * file, invalid JSON, non-object) are not this helper's concern: they are
 * already `readInstalledManifest`'s "no record" case, with no pin to warn
 * about either way.
 */
function repoManifestHasMalformedPin(targetDir: string): boolean {
  const path = join(targetDir, ".ai", "workflow", "manifest.json");
  if (!existsSync(path)) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  if (typeof raw !== "object" || raw === null) return false;
  const candidate = raw as Record<string, unknown>;
  if (!("pin" in candidate)) return false;
  return !(typeof candidate.pin === "string" && candidate.pin.trim() !== "");
}

/**
 * Resolves `apply`'s harnesses ahead of `resolveInitInputs`, per the
 * fallback chain an explicit `--harness` does not need: the target's own
 * recorded harnesses, else the operator manifest's default harnesses, else
 * (only when both are empty) `detectHarnesses(targetDir)` or `["claude"]`,
 * the same shipped fallback `init` uses. The result is handed to
 * `resolveInitInputs` as `detected`, and mirrored into the synthetic
 * `previous.harnesses` field built by `buildApplyPrevious` below, so
 * `resolveInitInputs`'s own union-of-detected-and-installed fallback
 * resolves to exactly this value rather than widening it further.
 *
 * This chain is not the last word for a target whose own manifest recorded
 * a real `harnesses: []` (a deliberate `--harness none` install):
 * `resolveInitInputs`'s harnesses-stickiness gate (fed by
 * `previousIsRecordedManifest` and `previous.harnessesRecordedEmpty`, both
 * set by the caller below from `repoManifest`) overrides whatever this
 * function returns and keeps a non-interactive re-run templates-only. This
 * function's own fallback chain still runs first and its result is still
 * used as `detected` for any target whose manifest is missing or malformed
 * rather than deliberately empty, and for the normal (non-sticky) branch's
 * interactive prompt pre-check on a target with real recorded harnesses.
 * It is deliberately NOT reused as the sticky branch's own interactive
 * pre-check: that branch reads `resolveInitInputs`'s separate
 * `stickyPreChecked` field instead, which the caller below fills with `[]`,
 * because this function's result is never empty (it falls through the
 * operator default and `["claude"]` fallbacks) and would otherwise
 * pre-check that fallback on a deliberately templates-only target, letting
 * a bare Enter re-widen the install. A harness config left on disk (e.g. a
 * stray `.claude/` directory) is not used as the pre-check either: it is a
 * weak signal next to the target's own recorded `harnesses: []`, so the
 * prompt starts with nothing pre-checked at all on this path
 * (agent-tasks fe834823).
 */
function resolveApplyHarnesses(
  targetDir: string,
  repoManifest: Manifest | undefined,
  operatorDefaults: OperatorManifestDefaults,
): Harness[] {
  if (repoManifest && repoManifest.harnesses.length > 0) {
    return repoManifest.harnesses;
  }
  if (operatorDefaults.harnesses.length > 0) {
    return operatorDefaults.harnesses;
  }
  const detected = detectHarnesses(targetDir);
  return detected.length > 0 ? detected : ["claude"];
}

/**
 * Builds the synthetic `previous` manifest handed to `resolveInitInputs`,
 * implementing `apply`'s profile/tiers/models/routing precedence: operator defaults
 * are the floor; when the target has its own recorded manifest, that
 * recording overrides the operator default for profile/tiers/models/routing UNLESS
 * `--sync` is passed, in which case the operator default overrides the
 * recording instead (an explicit CLI flag still wins over either, handled
 * inside `resolveInitInputs` itself). `harnesses` on the returned value is
 * always the target's own recorded harnesses (never the operator default),
 * since `--sync` only affects profile/tiers/models/routing per the rule above; the
 * full harnesses fallback chain is `resolveApplyHarnesses`'s job, not this
 * function's. `harnessesRecordedEmpty` is carried straight from
 * `repoManifest` too (`undefined` when there is no repo manifest), so the
 * harnesses-stickiness gate in `resolveInitInputs` can see whether an empty
 * `harnesses` here was really a recorded `--harness none` or just the
 * "no repo manifest at all" case.
 */
function buildApplyPrevious(
  repoManifest: Manifest | undefined,
  operatorDefaults: OperatorManifestDefaults,
  sync: boolean,
): Manifest {
  const harnesses = repoManifest?.harnesses ?? [];
  const models = sync
    ? { ...DEFAULT_MODELS, ...operatorDefaults.models }
    : {
        ...DEFAULT_MODELS,
        ...operatorDefaults.models,
        ...repoManifest?.models,
      };
  const profile = sync
    ? operatorDefaults.profile
    : (repoManifest?.profile ?? operatorDefaults.profile);
  const tiers = sync
    ? operatorDefaults.tiers
    : (repoManifest?.tiers ?? operatorDefaults.tiers);
  const { routing, ...compatibility } = mergeRoutingStateLayers(
    operatorDefaults,
    ...(!sync && repoManifest ? [repoManifest] : []),
  );
  return {
    kit: "orchestrator-workflow",
    version: PACKAGE_VERSION,
    harnesses,
    // Carried straight from the target's own recorded manifest (when it
    // has one) so `resolveInitInputs`'s harnesses-stickiness gate can tell
    // a deliberate recorded `--harness none` install apart from a
    // missing/malformed `harnesses` field, exactly as it already does for
    // `init`'s own re-run. Left `undefined` when there is no repo manifest
    // at all, which the gate treats the same as "not recorded".
    harnessesRecordedEmpty: repoManifest?.harnessesRecordedEmpty,
    models,
    profile,
    tiers,
    ...(routing !== undefined ? { routing } : {}),
    ...compatibility,
    files: {},
    installedAt: "",
  };
}

program
  .command("apply")
  .description(
    "Project this operator's install onto a target repository, sourced from the operator manifest's defaults and the target's previously recorded settings; registers the target in the operator manifest. When rewriting an existing operator manifest drops values (an unknown key, an invalid entry, an unreadable target entry), each is named in a warning line on stderr and the previous file is kept as manifest.json.bak in the operator home (one generation, replaced by the next such rewrite).",
  )
  .requiredOption(
    "--target <repo>",
    "target repository directory to apply the kit to",
  )
  .option("-y, --yes", "accept all defaults and skip prompts")
  .option("-f, --force", "overwrite kit-owned files that have local edits")
  .option(
    "--harness <list>",
    `comma-separated harnesses (${HARNESSES.join(", ")}); default: the target's recorded harnesses, else the operator defaults, else detected, else claude`,
  )
  .option(
    "--models <spec>",
    'per-role model overrides, e.g. "implementer=sonnet,reviewer=opus"',
  )
  .option("--routing <json-file>", "harness/role/tier routing patch JSON")
  .option("--codex-models <json-file>", "sparse Codex model alias map JSON")
  .option(
    "--codex-catalog <json-file>",
    "optional offline Codex capability catalog JSON to validate before writing",
  )
  .option(CODEX_FALLBACK_OPTION, CODEX_FALLBACK_DESCRIPTION)
  .option(
    "--profile <profile>",
    `subagent role profile (${PROFILES.join(", ")}); default: the target's recorded profile, else the operator default`,
  )
  .option(
    "--opencode-provider <id>",
    "opencode provider id for alias resolution (e.g. github-copilot); auto-detected when omitted",
  )
  .option(
    "--tiers",
    "also render per-role effort-tier subagent variants (<role>-<tier>.md); default: the target's recorded value, else the operator default",
  )
  .option(
    "--no-tiers",
    "explicitly turn effort-tier subagent variants off, overriding a recorded or operator-default --tiers value",
  )
  .option(
    "--sync",
    "let the operator defaults for profile/tiers/models/routing override the target's own recorded values, instead of the other way around",
  )
  .option(
    "--force-pin",
    "proceed past an existing pin that differs from this operator install's version, advancing it to this version; has no effect on a target with no pin recorded (it stays unpinned)",
  )
  .option(
    "--pin <version>",
    "set or replace the target's recorded kit-version pin and apply this operator install regardless of any existing pin",
  )
  .option(
    "--unpin",
    "clear the target's recorded kit-version pin and apply this operator install",
  )
  .action(
    async (opts: {
      target: string;
      yes?: boolean;
      force?: boolean;
      harness?: string;
      models?: string;
      routing?: string;
      codexModels?: string;
      codexCatalog?: string;
      codexFallback?: string;
      profile?: string;
      opencodeProvider?: string;
      tiers?: boolean;
      sync?: boolean;
      forcePin?: boolean;
      pin?: string;
      unpin?: boolean;
    }) => {
      let routingPatch: HarnessRouting | undefined;
      let codexCatalog: unknown;
      let codexFallback: CodexFallbackInputs;
      try {
        routingPatch = mergeRouting(
          codexModelsOption(opts.codexModels),
          routingOption(opts.routing),
        );
        codexCatalog = opts.codexCatalog
          ? readJsonOption(opts.codexCatalog, "--codex-catalog")
          : undefined;
        codexFallback = codexFallbackInputs(opts);
      } catch (error) {
        console.error(errorText(error));
        process.exitCode = 2;
        return;
      }
      // --pin and --unpin express opposite intents (set a pin vs clear it);
      // accepting both silently would make the effective pin depend on
      // internal option-resolution order, so this is a usage error rather
      // than an implicit precedence rule.
      if (opts.pin !== undefined && opts.unpin) {
        console.error("--pin and --unpin cannot be used together");
        process.exitCode = 2;
        return;
      }
      let pinArg: string | undefined;
      if (opts.pin !== undefined) {
        const trimmed = opts.pin.trim();
        if (trimmed === "" || /\s/.test(trimmed)) {
          console.error(
            `Invalid --pin value: ${esc(JSON.stringify(opts.pin))}; must be non-empty with no internal whitespace`,
          );
          process.exitCode = 2;
          return;
        }
        pinArg = trimmed;
      }

      const home = resolveOperatorHome();
      // `state.manifest` (the "early copy") is used only for the pin-gate
      // guard just below and for `chosenHarnesses`/`previous`'s defaults;
      // the upsert at the end re-reads the manifest again immediately
      // before writing, rather than reusing this copy, so a target another
      // concurrent `apply` registered in between is not lost. See that
      // re-read's own comment for why the window is narrowed, not closed.
      const state = operatorManifestState(home);
      if (state.kind === "unreadable") {
        console.error(
          `Operator manifest at ${esc(join(home, "manifest.json"))} is unreadable; back it up and repair it, or remove it and run \`orchestrator-workflow setup\` again.`,
        );
        process.exitCode = 1;
        return;
      }
      if (state.kind === "absent") {
        console.error(
          "No operator setup found; run `orchestrator-workflow setup` first.",
        );
        process.exitCode = 1;
        return;
      }
      const operatorManifest = state.manifest;

      const targetDir = requireDirectory(opts.target);
      if (!targetDir) return;
      const interactive = !opts.yes && isInteractive();

      const repoManifest = readInstalledManifest(targetDir);
      if (repoManifest) {
        const version = repoManifest.version || "unknown version";
        // Distinguish a real recorded `harnesses: []` (a deliberate
        // `--harness none` install, sticky on a flagless apply below) from
        // a missing/malformed/all-unknown `harnesses` field, which also
        // filters down to an empty array but is NOT sticky -- see
        // `Manifest.harnessesRecordedEmpty`'s doc comment in init.ts. The
        // printed phrase must not conflate the two cases.
        const installedFor =
          repoManifest.harnesses.length > 0
            ? repoManifest.harnesses.join(", ")
            : repoManifest.harnessesRecordedEmpty
              ? "none (recorded templates-only)"
              : "none recorded";
        console.log(
          esc(
            `Found existing install (${version.startsWith("unknown") ? version : `v${version}`}, harnesses: ${installedFor}, profile: ${repoManifest.profile}, tiers: ${repoManifest.tiers})`,
          ),
        );
      }

      // A hand-written or damaged repo manifest may carry a `pin` key that
      // `readInstalledManifest` silently dropped (non-string, or
      // empty/whitespace after trimming) rather than throwing, the same
      // per-field-degradation style it uses for every other field; that
      // also means the pin gate just below never sees it. Warn once so the
      // operator knows the gate did not run rather than concluding the
      // target is simply unpinned.
      if (repoManifestHasMalformedPin(targetDir)) {
        process.stderr.write(
          `Ignoring a malformed pin in ${esc(join(targetDir, ".ai", "workflow", "manifest.json"))}; the pin gate did not run\n`,
        );
      }

      // Pin gate: a recorded pin that differs from this operator install's
      // kit version blocks a plain apply (the repo asked to stay put)
      // unless the operator explicitly overrides it, either by advancing to
      // the current kit version (--force-pin) or by setting an explicit pin
      // decision of its own (--pin/--unpin); either override is itself an
      // explicit instruction to proceed, so it takes priority over the gate.
      const repoPin = repoManifest?.pin;
      const pinOverridden = Boolean(
        opts.forcePin || pinArg !== undefined || opts.unpin,
      );
      if (repoPin && repoPin !== PACKAGE_VERSION && !pinOverridden) {
        console.log(
          `Repository is pinned at ${esc(repoPin)}; this operator install is v${PACKAGE_VERSION}. Skipping.`,
        );
        return;
      }

      // Say where files will land only once it is certain the apply is
      // actually going to run (the pin gate above may have already
      // returned): an accidental cwd read as `--target` is the most likely
      // operator mistake, and a skipped run must not claim an install is
      // starting. Mirrors `init`'s own "Installing into"/git-root note.
      console.log(`Installing into ${esc(targetDir)}`);
      if (!existsSync(join(targetDir, ".git"))) {
        console.log(
          "Note: the target is not a git repository root. Pass a different --target if this is not the repo you meant.",
        );
      }

      const chosenHarnesses = resolveApplyHarnesses(
        targetDir,
        repoManifest,
        operatorManifest.defaults,
      );
      const previous = buildApplyPrevious(
        repoManifest,
        operatorManifest.defaults,
        Boolean(opts.sync),
      );

      const {
        harnesses,
        profile,
        models,
        tiers,
        opencodeModels,
        opencodeClassModels,
        routing: resolvedRouting,
        warnings,
      } = await resolveInitInputs(
        // `previous` is always defined here (`buildApplyPrevious` returns a
        // synthetic object even for a target with no manifest of its own),
        // so `previousIsRecordedManifest` cannot be `Boolean(previous)`; it
        // has to track whether the target itself actually has a recorded
        // manifest, since only that manifest's own `harnessesRecordedEmpty`
        // (carried into `previous` by `buildApplyPrevious`) can mean a
        // deliberate `--harness none` install. A target with no manifest at
        // all never sets this, and the stickiness gate in
        // `resolveInitInputs` requires both flags together, so this alone
        // does not by itself make anything sticky. This does overlap with
        // `harnessesRecordedEmpty` today (both ultimately trace back to the
        // same repo manifest being present), but the two are kept as
        // separate flags on purpose, as defence in depth:
        // `previousIsRecordedManifest` guards against a future caller of
        // `resolveInitInputs` synthesizing a `previous` with
        // `harnessesRecordedEmpty` set but no real repo manifest behind it.
        // The sticky-branch wiring itself (`stickyPreChecked: []`,
        // `stickyAnnotateDetected`) is pinned inside `buildApplyInitInputs`
        // rather than inlined here (agent-tasks fe834823, fix round 3,
        // review finding 1).
        buildApplyInitInputs(
          targetDir,
          chosenHarnesses,
          previous,
          interactive,
          // Explicit routing is parsed before the first target write and is
          // the final merge layer after repo/operator sticky resolution.
          { ...opts, routing: routingPatch },
          Boolean(repoManifest),
        ),
      );
      for (const w of warnings) {
        process.stderr.write(`${esc(w)}\n`);
      }

      // `--unpin` clears; an explicit `--pin <version>` sets or replaces
      // (even when it equals the target's existing pin but differs from
      // PACKAGE_VERSION, since the operator asked for this kit version
      // explicitly, the pin gate above already let this call through);
      // `--force-pin` advances the pin to this operator install's version,
      // but only when `repoPin` already held one: it is a "proceed past the
      // gate and catch this target up" instruction, not a "pin this target
      // for the first time" one, so on an unpinned target it must leave the
      // target unpinned rather than pinning it to PACKAGE_VERSION as a side
      // effect; otherwise the pin carries forward unchanged (runInit's own
      // `undefined` semantics).
      const pin: string | null | undefined = opts.unpin
        ? null
        : pinArg !== undefined
          ? pinArg
          : opts.forcePin && repoPin
            ? PACKAGE_VERSION
            : undefined;

      const report = runInitExitOnCatalogFailure({
        targetDir,
        harnesses,
        models,
        profile,
        force: opts.force,
        opencodeModels,
        tiers,
        opencodeClassModels,
        routing: resolvedRouting,
        routingMode: "replace",
        codexCatalog,
        codexFallback: codexFallback.fallback,
        codexModelCandidates: codexFallback.candidates,
        pin,
      });
      if (!report) return;

      showPaths("Created", report.written);
      showPaths("Updated", report.updated);
      showPaths("Unchanged", report.skipped);
      showPaths(
        "Conflicts (local edits kept, re-run with --force to overwrite)",
        report.conflicted,
      );
      for (const note of report.notes) console.log(esc(note));
      console.log(
        `\norchestrator-workflow v${PACKAGE_VERSION} ${installedForClause(harnesses)} (profile: ${profile}, tiers: ${tiers})`,
      );

      // The re-read, upsert, and write below all run inside
      // `updateOperatorManifest`'s single locked critical section, so no
      // other locked writer against this same `home` can interleave its
      // own read-modify-write in between: that closes the operator-
      // manifest lost-update window. The re-read itself is still
      // necessary even under the lock: `operatorManifest` (the copy read
      // at the top, before `runInit` did its file writes, and before this
      // lock was even acquired) may already be stale by the time the lock
      // is granted, since a previous holder's own locked write could have
      // landed in between. `resolvedTargetPath` and `alreadyRegistered`
      // are captured from inside the `mutate` callback (it only returns
      // an `OperatorManifest | undefined`) since both are needed for the
      // messages printed after the lock is released.
      let resolvedTargetPath = "";
      let alreadyRegistered = false;
      let result: ReturnType<typeof updateManifestWithBackup>;
      try {
        result = updateManifestWithBackup(home, (current, state) => {
          if (state.kind !== "ok" || !current) {
            return undefined;
          }

          // A run with local edits that conflicted still registers the
          // target and records PACKAGE_VERSION here: the apply itself ran
          // (the conflicting files were left as the operator's local
          // edits, not skipped or aborted), so the registry should
          // reflect that a vPACKAGE_VERSION apply was attempted against
          // this target, the same as any other non-force-pin-gated run.
          // Only the pin gate above returns before reaching this point
          // without registering.
          const upserted = upsertOperatorTarget(
            current,
            targetDir,
            PACKAGE_VERSION,
            new Date().toISOString(),
          );
          resolvedTargetPath = safeRealpath(targetDir);
          alreadyRegistered = upserted.alreadyRegistered;
          return upserted.manifest;
        });
      } catch (error) {
        if (error instanceof OperatorManifestBackupError) {
          console.error(
            `Could not update the operator manifest at ${esc(join(home, "manifest.json"))}: ${esc(error.message)}; the kit was installed into ${esc(targetDir)} but the target was not registered. Fix the backup path and re-run \`apply\` to register it.`,
          );
          process.exitCode = 1;
          return;
        }
        if (error instanceof OperatorManifestLockTimeoutError) {
          const manifestPath = esc(join(home, "manifest.json"));
          console.error(
            `Could not lock the operator manifest at ${manifestPath} (another orchestrator-workflow command holds it); the kit was installed but the target was not registered. Re-run \`apply\` to register it.`,
          );
          process.exitCode = 1;
          return;
        }
        throw error;
      }

      reportOperatorManifestRewrite(home, result.rewrite);

      if (result.state.kind !== "ok") {
        const manifestPath = join(home, "manifest.json");
        console.error(
          esc(
            applyRegistrationFailureMessage(
              result.state.kind,
              manifestPath,
              targetDir,
            ),
          ),
        );
        process.exitCode = 1;
        return;
      }

      console.log(
        alreadyRegistered
          ? `Refreshed the registry entry for ${esc(resolvedTargetPath)}`
          : `Registered ${esc(resolvedTargetPath)} in the operator manifest`,
      );
    },
  );
program
  .command("doctor")
  .description(
    "Report each operator-registered target's status: clean, divergent from the operator defaults, version-lagging, hash-drifted, missing, without a repo manifest, or unverifiable (could not be checked at all)",
  )
  .option(
    "--json",
    "print a single JSON report to stdout and suppress human output",
  )
  .option(
    "--prune",
    "remove missing and no-manifest targets from the operator registry before reporting (this includes targets on a removable or network mount that is not mounted right now; restore one with `adopt <dir>`); rewrites the whole manifest file in its normalized form (a hand-edited or legacy entry that readOperatorManifest could not parse is dropped from the file, not just left alone); before a rewrite the previous file is copied to manifest.json.bak in the operator home (one generation, replaced by the next prune) and every dropped or reset defaults value and unknown key is named in a warning line on stderr (a dropped target entry is only counted in the note)",
  )
  .action(async (opts: { json?: boolean; prune?: boolean }) => {
    const home = resolveOperatorHome();

    // Test-only escape hatch: shrinks `--prune`'s lock-acquire timeout so a
    // test can force `OperatorManifestLockTimeoutError` (a foreign holder
    // sitting on the lock) without waiting out the production
    // `DEFAULT_LOCK_TIMEOUT_MS`. Unset in every real invocation, and
    // effective only when `--prune` is also passed (only `--prune` ever
    // takes the operator-manifest lock).
    // A value that is not a positive whole number is ignored with a warning
    // on stderr and the production default applies.
    const { lockOptions, warning: lockTimeoutWarning } =
      resolveDoctorLockOptions(
        process.env[DOCTOR_TEST_LOCK_TIMEOUT_ENV],
        opts.prune,
      );
    if (lockTimeoutWarning)
      console.error(`warning: ${esc(lockTimeoutWarning)}`);

    let report: DoctorReport;
    try {
      report = runDoctor(home, { prune: opts.prune, lockOptions });
    } catch (error) {
      // `runDoctor`'s `--prune` path runs its read-modify-write through
      // `updateOperatorManifest`, which can throw instead of returning:
      // `OperatorManifestLockTimeoutError` when another
      // orchestrator-workflow command already holds the operator-manifest
      // lock past the timeout, or any other error raised while acquiring
      // it (most commonly `EACCES` creating the lock directory itself,
      // e.g. a read-only operator home). Either way the manifest was left
      // untouched; report the failure directly instead of letting an
      // uncaught exception crash the CLI with a raw stack trace.
      const isLockTimeout = error instanceof OperatorManifestLockTimeoutError;
      const doctorError:
        "operator-manifest-locked" | "operator-manifest-write-failed" =
        isLockTimeout
          ? "operator-manifest-locked"
          : "operator-manifest-write-failed";
      const message = error instanceof Error ? error.message : String(error);

      if (opts.json) {
        console.log(
          jsonOut({
            operatorHome: home,
            operatorVersion: PACKAGE_VERSION,
            targets: [],
            pruned: [],
            exitCode: 2,
            error: doctorError,
            message,
          }),
        );
      } else {
        console.error(
          isLockTimeout
            ? `Could not acquire the operator manifest lock at ${esc(home)} (another orchestrator-workflow command holds it): ${esc(message)}`
            : `Could not update the operator manifest at ${esc(home)}: ${esc(message)}`,
        );
      }
      process.exitCode = 2;
      return;
    }

    // Prune side effects go to stderr in both output modes, so `--json`
    // stdout stays one object.
    for (const line of report.pruneWarnings ?? []) {
      console.error(`warning: ${esc(line)}`);
    }
    if (report.backupPath !== undefined) {
      console.error(
        `backup: the previous operator manifest was saved to ${esc(report.backupPath)}; copy it over ${esc(join(report.operatorHome, OPERATOR_MANIFEST_FILENAME))} to undo the prune`,
      );
    }

    if (opts.json) {
      console.log(
        jsonOut({
          operatorHome: report.operatorHome,
          operatorVersion: report.operatorVersion,
          targets: report.targets.map(targetReportToJson),
          pruned: report.pruned,
          exitCode: report.exitCode,
          unvalidatedDropped: report.unvalidatedDropped,
          ...(report.error ? { error: report.error } : {}),
        }),
      );
      process.exitCode = report.exitCode;
      return;
    }

    if (report.error === "no-operator-manifest") {
      console.error(
        "No operator setup found; run `orchestrator-workflow setup` first.",
      );
      process.exitCode = report.exitCode;
      return;
    }

    if (report.error === "operator-manifest-unreadable") {
      const manifestPath = esc(
        join(report.operatorHome, OPERATOR_MANIFEST_FILENAME),
      );
      console.error(
        `Operator manifest at ${manifestPath} is unreadable; back it up and repair it, or remove it and run \`orchestrator-workflow setup\` again.`,
      );
      process.exitCode = report.exitCode;
      return;
    }

    console.log(
      `Operator home: ${esc(report.operatorHome)} (kit v${report.operatorVersion})`,
    );

    const counts = new Map<string, number>();
    for (const target of report.targets) {
      printTargetDetail(target, report.operatorVersion);
      counts.set(target.status, (counts.get(target.status) ?? 0) + 1);
    }

    const summary = [...counts.entries()]
      .map(([status, count]) => `${count} ${status}`)
      .join(", ");
    const targetCount = report.targets.length;
    console.log(
      `${targetCount} target${targetCount === 1 ? "" : "s"}: ${summary === "" ? "none" : summary}`,
    );
    if (opts.prune) {
      console.log(
        `pruned: ${report.pruned.length > 0 ? `${esc(report.pruned.join(", "))}\nhint: restore a pruned target with \`orchestrator-workflow adopt <dir>\`.` : "(none)"}`,
      );
      // Printed only when the file actually held a raw target entry the
      // parser could not validate (fix-round-2, review finding M3): the
      // note used to print unconditionally whenever anything at all was
      // pruned, even when every dropped entry was a validly-shaped
      // missing/no-manifest target and the file held no unvalidatable
      // entry to report.
      if (report.unvalidatedDropped > 0) {
        console.log(
          `note: the operator manifest was rewritten in normalized form; ${report.unvalidatedDropped} raw target ${report.unvalidatedDropped === 1 ? "entry" : "entries"} the parser could not validate ${report.unvalidatedDropped === 1 ? "was" : "were"} dropped from the file along with the pruned targets above.`,
        );
      }
    }
    process.exitCode = report.exitCode;
  });

/**
 * Prints one target's doctor-style status line and detail lines. Factored
 * out of `doctor`'s own per-target loop above so `adopt` below can print
 * the exact same format for the single target it just registered, rather
 * than hand-duplicating it; `doctor`'s own output is unchanged (same
 * lines, same order, same content), only the printing code moved into
 * this function. (A function declaration, not a `const`, so it is hoisted
 * above its one call site inside `doctor`'s action, further up this file.)
 */
function printTargetDetail(
  target: TargetReport,
  operatorVersion: string,
): void {
  console.log(`${target.status}  ${esc(target.path)}`);
  if (target.status === "unverifiable" && target.reason) {
    console.log(`  ${esc(target.reason)}`);
  }
  // Divergence and version-lag detail lines print for both `divergent`
  // and `drift` status lines (fix-round-2, review finding L6): a drift
  // target can also be divergent and/or version-lagging (see
  // doctor.ts's status-precedence doc comment), and before this fix
  // its `divergent`/`version-lag` facts were silently dropped from the
  // human output whenever `drift` won the status field.
  if (
    (target.status === "divergent" || target.status === "drift") &&
    target.divergence
  ) {
    if (target.divergence.profile) {
      console.log(
        esc(
          `  profile: repo=${target.repoProfile}, operator=${target.operatorProfile}`,
        ),
      );
    }
    if (target.divergence.tiers) {
      console.log(
        esc(
          `  tiers: repo=${target.repoTiers}, operator=${target.operatorTiers}`,
        ),
      );
    }
    if (target.divergence.models) {
      console.log(`  models: ${esc(target.divergentModelRoles.join(", "))}`);
    }
    if (target.divergence.routing) {
      console.log("  routing: repo and operator selections differ");
    }
  }
  for (const gap of target.routingComparisonGaps ?? []) {
    console.log(`  Routing comparison incomplete: ${esc(gap)}`);
  }
  // Knowledge-bundle warnings print for every status: they never change
  // the status line, so without this line a plain `doctor` run would show
  // `clean` and hide them (they are otherwise only in `--json`).
  for (const warning of target.knowledgeWarnings ?? []) {
    console.log(`  knowledge: ${esc(warning)}`);
  }
  // Codex instruction-budget warnings likewise print for every status,
  // for the same reason.
  for (const warning of target.codexWarnings ?? []) {
    console.log(`  codex: ${esc(warning)}`);
  }
  // Run-pointer warnings print for every status, for the same reason.
  for (const warning of target.pointerWarnings ?? []) {
    console.log(`  pointer: ${esc(warning)}`);
  }
  const showsVersionLagDetail =
    (target.status === "version-lag" ||
      ((target.status === "divergent" || target.status === "drift") &&
        target.versionLag)) &&
    target.installedVersion !== null;
  if (showsVersionLagDetail) {
    // A pinned target that is still version-lag (the pin no longer
    // matches the installed version, see doctor.ts's `versionLag`)
    // shows what it is pinned at instead of the operator's running
    // version, which is not the relevant comparison for a pinned
    // target.
    console.log(
      target.pin
        ? esc(`  installed ${target.installedVersion}, pinned at ${target.pin}`)
        : esc(
            `  installed ${target.installedVersion}, operator ${operatorVersion}`,
          ),
    );
  }
  if (target.status === "drift" && target.driftFiles) {
    for (const file of target.driftFiles) {
      console.log(`  ${esc(file)}`);
    }
  }
  if (target.pin && !showsVersionLagDetail) {
    console.log(`  pinned at ${esc(target.pin)}`);
  }
}

/**
 * Builds this operator's bootstrap defaults from a target's own recorded
 * manifest, used only when `adopt` finds no operator manifest at all: the
 * freshly created operator manifest's `defaults` become exactly what this
 * repository was already installed with (harnesses/profile/tiers/models),
 * rather than the shipped defaults `setup` would otherwise fall back to.
 */
function operatorDefaultsFromRepoManifest(
  repoManifest: Manifest,
): OperatorManifestDefaults {
  return {
    harnesses: repoManifest.harnesses,
    profile: repoManifest.profile,
    tiers: repoManifest.tiers,
    models: { ...repoManifest.models },
    ...parseOpencodeModelMaps(repoManifest),
    ...(repoManifest.routing !== undefined
      ? { routing: repoManifest.routing }
      : {}),
  };
}

/**
 * True when the already-parsed repo manifest `raw` is a JSON object whose
 * `kit` field is a string that is not `"orchestrator-workflow"`: a manifest
 * written by some other tool at this well-known path, not a damaged or
 * hand-edited orchestrator-workflow one. Takes the already-parsed value
 * (rather than re-reading the file itself) so its caller controls exactly
 * how a read failure on that file is classified (fix-round-2: reading the
 * file here too, and swallowing any error into "not foreign", previously
 * folded an `EACCES` on the manifest file into the reinstall-advising
 * `unreadable-repo-manifest` branch instead of `unverifiable-repo-manifest`).
 * `readInstalledManifest` (init.ts) already treats any `kit` mismatch,
 * missing or otherwise, as "no record" (`undefined`); this needs its own
 * independent check to tell a genuinely foreign manifest apart from
 * `adopt`'s other `!repoManifest` causes (missing file, invalid JSON, a
 * manifest with `kit` absent or some other invalid field), the same way
 * `repoManifestHasMalformedPin` above re-parses independently for its own,
 * different question (fix-round, review finding L8).
 */
function repoManifestIsForeign(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.kit === "string" &&
    candidate.kit !== "orchestrator-workflow"
  );
}

program
  .command("adopt")
  .description(
    "Register an already-installed repository into the operator manifest verbatim, touching nothing in the repository; bootstraps the operator manifest from the repository's own recorded settings when none exists yet, then prints this one target's doctor report. When rewriting an existing operator manifest drops values (an unknown key, an invalid entry, an unreadable target entry), each is named in a warning line on stderr and the previous file is kept as manifest.json.bak in the operator home (one generation, replaced by the next such rewrite).",
  )
  .argument("[dir]", "target repository directory", ".")
  .option(
    "--json",
    "print a single JSON report to stdout and suppress human output",
  )
  .action(async (dir: string, opts: { json?: boolean }) => {
    // `targetDir` is only `resolve(dir)` here, not yet verified: unlike
    // every other command, `adopt` cannot reuse `requireDirectory` for this
    // precondition, since that helper is `--json`-unaware (`console.error`
    // and a bare `process.exitCode = 1`) and every other failure this
    // command reports goes through `reportUsageError` at exit code 2, not
    // 1 (fix-round, review finding M1). `init`/`uninstall`/`apply` keep
    // using `requireDirectory` unchanged.
    const targetDir = resolve(dir);
    const home = resolveOperatorHome();

    // Every failure this command can report before it has anything to put
    // in a `TargetReportJson` is a usage/precondition error, and the
    // decisions this task is scoped to fix that at exit code 2 (contrast
    // `apply`, which uses 1 for its own precondition failures); this
    // helper centralizes that one shape for both `--json` and human mode
    // rather than repeating it at each of this action's several failure
    // points.
    function reportUsageError(error: string, message: string): void {
      if (opts.json) {
        console.log(
          jsonOut({
            operatorHome: home,
            operatorVersion: PACKAGE_VERSION,
            targetDir,
            target: null,
            registered: null,
            bootstrapped: null,
            error,
            message,
            exitCode: 2,
          }),
        );
      } else {
        console.error(esc(message));
      }
      process.exitCode = 2;
    }

    const targetStat = statOrClassify(targetDir);
    if (targetStat.kind !== "ok" || !targetStat.stat.isDirectory()) {
      reportUsageError(
        "target-not-a-directory",
        `Target is not a directory: ${targetDir}`,
      );
      return;
    }

    let repoManifest: ReturnType<typeof readInstalledManifest>;
    try {
      repoManifest = readInstalledManifest(targetDir);
    } catch (error) {
      if (!(error instanceof SymlinkRefusedError)) throw error;
      reportUsageError("symlinked-repo-manifest", error.message);
      return;
    }
    if (!repoManifest) {
      const repoManifestPath = join(targetDir, MANIFEST_PATH);
      // `statOrClassify` distinguishes "no such file" from every other
      // stat failure (most commonly `EACCES` on `.ai/workflow` itself), the
      // same distinction `doctor.ts`'s own `inspectTarget` relies on:
      // plain `existsSync` swallows both alike and reports `false` either
      // way, which previously misreported an inaccessible-but-installed
      // repo as `no-repo-manifest` and advised `init`/`apply`, which would
      // have overwritten it (fix-round, review finding M2).
      const manifestStat = statOrClassify(repoManifestPath);
      if (manifestStat.kind === "enoent") {
        reportUsageError(
          "no-repo-manifest",
          `No orchestrator-workflow install found in ${targetDir}; run 'orchestrator-workflow init' or 'orchestrator-workflow apply --target ${targetDir}' first.`,
        );
      } else if (manifestStat.kind === "error") {
        reportUsageError(
          "unverifiable-repo-manifest",
          `Could not verify the repository manifest at ${repoManifestPath} (its directory is not accessible); check its permissions and try again.`,
        );
      } else {
        // `manifestStat.kind === "ok"`: the manifest file itself stats
        // fine (stat only needs search access on its ancestor directories,
        // not read access on the file), so a mode-000 manifest file lands
        // here too. Read its bytes once, ourselves, so an `EACCES`/`EPERM`
        // (or any other non-`ENOENT` read failure) is told apart from a
        // parse failure: `readInstalledManifest` and the old
        // `repoManifestIsForeign` each re-read this same file and swallow
        // that distinction, which previously folded an unreadable file into
        // the reinstall-advising `unreadable-repo-manifest` branch instead
        // of `unverifiable-repo-manifest` (fix-round-2).
        let bytes: string | undefined;
        try {
          bytes = readFileSync(repoManifestPath, "utf8");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT") {
            reportUsageError(
              "unverifiable-repo-manifest",
              `Could not verify the repository manifest at ${repoManifestPath} (its directory is not accessible); check its permissions and try again.`,
            );
            return;
          }
        }
        let raw: unknown;
        let parseError = bytes === undefined;
        if (bytes !== undefined) {
          try {
            raw = JSON.parse(bytes);
          } catch {
            parseError = true;
          }
        }
        if (!parseError && repoManifestIsForeign(raw)) {
          // Distinct from the generic "unreadable" case below (fix-round,
          // review finding L8): this is not a damaged or hand-edited
          // orchestrator-workflow manifest to repair, it is a different
          // tool's manifest that happens to live at the same well-known
          // path, and "repair it, or reinstall" is the wrong advice either
          // way.
          reportUsageError(
            "foreign-manifest",
            `${repoManifestPath} is not an orchestrator-workflow manifest; nothing was registered.`,
          );
        } else {
          reportUsageError(
            "unreadable-repo-manifest",
            `Unreadable repository manifest at ${repoManifestPath}; repair it, or run \`orchestrator-workflow apply --target ${targetDir}\` to reinstall.`,
          );
        }
      }
      return;
    }

    // `resolvedTargetPath`, `alreadyRegistered`, and `bootstrapped` are
    // captured from inside the `mutate` callback (mirroring `apply`'s own
    // capture of `resolvedTargetPath`/`alreadyRegistered`) since `mutate`
    // can only return an `OperatorManifest | undefined`. `mutate` re-reads
    // `current`/`state` fresh inside the lock rather than relying on any
    // earlier unlocked read (there is none here: unlike `apply`, `adopt`
    // never reads the operator manifest before this call), so a concurrent
    // writer's own read-modify-write cannot be lost. The manifest object
    // itself is read back from `result.manifest` below rather than a
    // `mutate`-captured local (fix-round-2): `updateOperatorManifest` may
    // re-stamp `updatedAt` on the value `mutate` returned before writing it
    // (its "refreshing write" case), so `mutate`'s own return value can be
    // stale by the time the lock releases; `result.manifest` is always the
    // bytes actually written.
    let resolvedTargetPath = "";
    let alreadyRegistered = false;
    let bootstrapped = false;
    let result: ReturnType<typeof updateManifestWithBackup>;
    try {
      result = updateManifestWithBackup(home, (current, state) => {
        if (state.kind === "unreadable") {
          return undefined;
        }
        const appliedAt = new Date().toISOString();
        const base =
          current ??
          createOperatorManifest(
            operatorDefaultsFromRepoManifest(repoManifest),
            appliedAt,
          );
        bootstrapped = !current;
        const upserted = upsertOperatorTarget(
          base,
          targetDir,
          repoManifest.version,
          appliedAt,
        );
        resolvedTargetPath = safeRealpath(targetDir);
        alreadyRegistered = upserted.alreadyRegistered;
        return upserted.manifest;
      });
    } catch (error) {
      const manifestPath = join(home, OPERATOR_MANIFEST_FILENAME);
      const isLockTimeout = error instanceof OperatorManifestLockTimeoutError;
      const message = isLockTimeout
        ? `Could not lock the operator manifest at ${manifestPath} (another orchestrator-workflow command holds it); nothing was changed. Re-run \`orchestrator-workflow adopt\` to register ${targetDir}.`
        : `Could not update the operator manifest at ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`;
      reportUsageError(
        isLockTimeout
          ? "operator-manifest-locked"
          : "operator-manifest-write-failed",
        message,
      );
      return;
    }

    reportOperatorManifestRewrite(home, result.rewrite);

    const writtenManifest = result.manifest;
    if (result.state.kind === "unreadable" || !writtenManifest) {
      const manifestPath = join(home, OPERATOR_MANIFEST_FILENAME);
      reportUsageError(
        "operator-manifest-unreadable",
        `Operator manifest at ${manifestPath} is unreadable; back it up and repair it, or remove it and run \`orchestrator-workflow setup\` again.`,
      );
      return;
    }

    const registeredTarget = writtenManifest.targets.find(
      (candidate) => candidate.path === resolvedTargetPath,
    );
    if (!registeredTarget) {
      // Unreachable in practice: `upsertOperatorTarget` always writes an
      // entry at `safeRealpath(targetDir)`, which is exactly
      // `resolvedTargetPath`. Reported rather than assumed away, matching
      // the "never guess" posture the rest of this command takes with
      // every other unreachable-in-practice branch.
      reportUsageError(
        "target-not-registered",
        `Internal error: ${resolvedTargetPath} was not found in the operator manifest immediately after registering it.`,
      );
      return;
    }

    const targetReport = inspectTarget(
      registeredTarget,
      writtenManifest,
      PACKAGE_VERSION,
    );

    const registered: "new" | "refreshed" = alreadyRegistered
      ? "refreshed"
      : "new";

    // The target directory and its manifest were just read successfully
    // above, so `missing`/`no-manifest`/`unverifiable` should not recur a
    // moment later; if one nonetheless does (a race with something else
    // removing or damaging the target in between), that is reported as an
    // error rather than folded into the normal 0/1 exit-code contract. The
    // mapping itself is `doctor.ts`'s exported `adoptExitCodeForStatus`
    // (fix-round, review findings M3/L5), not an inline ternary chain here,
    // so all seven statuses are pinned by a direct unit test rather than
    // only the subset a live `adopt` run can actually reach.
    const exitCode = adoptExitCodeForStatus(targetReport.status);
    const unexpectedStatus = suppressSuccessLine(targetReport.status);

    if (opts.json) {
      console.log(
        jsonOut({
          operatorHome: home,
          operatorVersion: PACKAGE_VERSION,
          target: targetReportToJson(targetReport),
          registered,
          bootstrapped,
          exitCode,
          // Only this genuinely-unreachable-in-practice case gets an
          // `error` key (`doctor.ts`'s exported, unit-tested
          // `adoptJsonExtras`); a `--json` consumer previously had no way
          // to tell this apart from a normal (if unlucky) result at the
          // same exit code (fix-round, review finding M3).
          ...adoptJsonExtras(targetReport.status),
        }),
      );
      process.exitCode = exitCode;
      return;
    }

    if (unexpectedStatus) {
      // The success line ("Adopted ...") must not print here: the target
      // was not cleanly adopted, only registered before an unexplained
      // status turned up immediately after (fix-round, review finding M3;
      // before this fix the success line printed unconditionally, ahead of
      // the detail lines and the stderr note below).
      printTargetDetail(targetReport, PACKAGE_VERSION);
      console.error(
        `Unexpected status ${esc(targetReport.status)} for a target whose directory and manifest were just verified; treat this as a bug.`,
      );
      process.exitCode = exitCode;
      return;
    }

    console.log(
      `Adopted ${esc(resolvedTargetPath)} (registered: ${registered}; operator defaults ${
        bootstrapped ? "bootstrapped from this repository" : "kept"
      })`,
    );
    printTargetDetail(targetReport, PACKAGE_VERSION);
    process.exitCode = exitCode;
  });

const validateReviewReportCommand = program
  .command("validate-review-report")
  .description(
    "Check a reviewer return's YAML against the reviewer output contract's required fields and enums; reports structural validity ONLY, never semantic adequacy, and never waives a finding or constitutes orchestrator acceptance",
  )
  .argument(
    "<file>",
    "path to a file holding the reviewer return's YAML, or - to read stdin",
  )
  .option("--format <format>", "output format: text (default) or json", "text")
  // commander 12's default for a subcommand is `allowExcessArguments:
  // true`, so `validate-review-report a.yaml extra.yaml` silently
  // validated only `a.yaml` and exited 0 (fix-round, review finding M1).
  // Disabling it turns a trailing extra argument into commander's own
  // "too many arguments" parsing error, which the scoped `exitOverride`
  // below then maps to exit 2 like every other usage error.
  .allowExcessArguments(false)
  .action(async (file: string, opts: { format?: string }) => {
    // Imported dynamically, here rather than as a top-level static import,
    // so this command's addition cannot shift the line numbers of any
    // statement above it in this file: several docs/okf/ citations anchor
    // to exact lines in src/cli.ts, and a top-level import would have
    // re-pointed all of them for a reason unrelated to their own content.
    const {
      renderInputProblem,
      renderReviewReportResult,
      renderUnknownFormat,
      validateReviewReport,
    } = await import("./review-report.js");
    const format = opts.format ?? "text";
    // Every line this command prints about its input comes out of the
    // renderers in `review-report.ts`, which escape what the reviewer
    // return, the file name or the argument list supplied.
    const print = (output: { stdout: string[]; stderr: string[] }): void => {
      for (const line of output.stderr) console.error(line);
      for (const line of output.stdout) console.log(line);
    };
    if (format !== "text" && format !== "json") {
      print(renderUnknownFormat(format));
      process.exitCode = 2;
      return;
    }

    let raw: string;
    try {
      raw = readFileSync(file === "-" ? 0 : file, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const label = file === "-" ? "stdin" : file;
      print(
        renderInputProblem(
          {
            path: "<file>",
            expected: "a readable file",
            got: message,
            plain: `Could not read ${label}: ${message}`,
          },
          format,
        ),
      );
      process.exitCode = 2;
      return;
    }

    const result = validateReviewReport(raw);
    // Both the exit-0 (valid) and exit-1 (invalid) cases are "verdict
    // paths": a validation verdict was actually computed, so its message
    // and the structural-only note that qualifies it belong on the same
    // stream. Previously the note printed on stderr unconditionally while
    // the valid-case verdict printed on stdout, splitting one reading
    // across two streams (fix-round, review finding L5); the two exit-2
    // "usage error" branches above keep stderr for both, since no verdict
    // was computed there.
    print(renderReviewReportResult(result, format));
    process.exitCode = result.valid ? 0 : 1;
  });

// Commander echoes the offending argument in its usage error. Mask control
// characters in it so an argument cannot send a terminal escape or start a
// line of its own; the trailing newline commander adds is kept. The
// suggestion line commander appends is "(Did you mean NAME?)" or "(Did you
// mean one of NAME, NAME?)" with known command or option names, so it is
// written as it is, on its own line, only when the whole final line has that
// shape. Any other tail, such as one an argument forged, is masked with the
// rest of the message.
const SUGGESTION_LINE = /^\(Did you mean [A-Za-z0-9 ,._-]+\?\)$/;
function writeMaskedUsageError(
  message: string,
  write: (text: string) => void,
): void {
  const body = message.endsWith("\n") ? message.slice(0, -1) : message;
  const cut = body.lastIndexOf("\n(Did you mean ");
  const masked =
    cut >= 0 && SUGGESTION_LINE.test(body.slice(cut + 1))
      ? `${escapeControlChars(body.slice(0, cut))}${body.slice(cut)}`
      : escapeControlChars(body);
  write(`${masked}${body === message ? "" : "\n"}`);
}

// Commander's default for a parsing failure (a missing `<file>` argument,
// an unknown option, excess arguments) is exit code 1, the same code this
// command otherwise reserves for "structurally invalid" -- collapsing
// "you didn't invoke this right" into "the return you gave me is invalid"
// (fix-round, review finding L1). Scoped to this one subcommand so every
// other command's existing commander-parsing exit behavior is untouched:
// commander already prints the error message itself before calling this
// callback, so remapping the exit code is all that is needed here.
// Commander hands every subcommand the output configuration object of its
// parent, so this one call masks the usage errors of every command, the two
// validate commands included.
program.configureOutput({
  outputError: writeMaskedUsageError,
});
validateReviewReportCommand.exitOverride((err) => {
  process.exit(err.exitCode === 0 ? 0 : 2);
});

const validateBriefingCommand = program
  .command("validate-briefing")
  .description(
    "Check a subagent briefing's YAML against the Subagent input contract, the optional `narrow_round`, `diagnosis_request` and `falsifiable_assumptions` fields, and the org-local rules file; reports structural validity ONLY, never whether the briefing is adequate for its task, and never authorizes a spawn",
  )
  .argument(
    "<file>",
    "path to a file holding the briefing's YAML, or - to read stdin",
  )
  .option("--format <format>", "output format: text (default) or json", "text")
  .option(
    "--rules <file>",
    "JSON file of org-local briefing rules (default: .ai/workflow/briefing-rules.json when it exists)",
  )
  // Same reason as `validate-review-report`: commander's subcommand default
  // lets a trailing extra argument through.
  .allowExcessArguments(false)
  .action(async (file: string, opts: { format?: string; rules?: string }) => {
    // Imported dynamically for the same reason as `validate-review-report`.
    const {
      BriefingRulesError,
      STRUCTURAL_ONLY_NOTE,
      escapeControlChars,
      loadBriefingRules,
      renderBriefingResult,
      renderInputProblem,
      validateBriefing,
    } = await import("./briefing.js");
    const format = opts.format ?? "text";
    if (format !== "text" && format !== "json") {
      console.error(
        `Unknown --format value: ${escapeControlChars(format)} (expected "text" or "json")`,
      );
      console.error(STRUCTURAL_ONLY_NOTE);
      process.exitCode = 2;
      return;
    }
    // Every line this command prints about its input comes out of the
    // renderers in `briefing.ts`, which escape what the input supplied.
    const print = (output: { stdout: string[]; stderr: string[] }): void => {
      for (const line of output.stderr) console.error(line);
      for (const line of output.stdout) console.log(line);
    };
    // An input problem (unreadable briefing or rules file): exit 2, with
    // the JSON envelope on stdout under `--format json`.
    const inputProblem = (
      path: string,
      expected: string,
      got: string,
      plain: string,
    ): void => {
      print(renderInputProblem({ path, expected, got, plain }, format));
      process.exitCode = 2;
    };

    let rules: ReturnType<typeof loadBriefingRules>;
    try {
      rules = loadBriefingRules(opts.rules, process.cwd());
    } catch (error) {
      if (!(error instanceof BriefingRulesError)) throw error;
      inputProblem(
        "<rules>",
        "a readable rules file in the documented shape",
        error.message,
        error.message,
      );
      return;
    }

    let raw: string;
    try {
      raw = readFileSync(file === "-" ? 0 : file, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const label = file === "-" ? "stdin" : file;
      inputProblem(
        "<file>",
        "a readable file",
        message,
        `Could not read ${label}: ${message}`,
      );
      return;
    }

    const result = validateBriefing(raw, rules);
    print(renderBriefingResult(result, format));
    // A briefing with no mapping to check is an input problem, not a
    // finding about a briefing: exit 2 like the other unreadable inputs.
    process.exitCode = result.unreadable ? 2 : result.valid ? 0 : 1;
  });

// A commander parsing failure (a missing `<file>`, an unknown option, excess
// arguments) is a usage error, exit 2, not a finding about a briefing.
validateBriefingCommand.exitOverride((err) => {
  process.exit(err.exitCode === 0 ? 0 : 2);
});

const runCommand = program
  .command("run")
  .description(
    "Create, bind, close and check a run directory under .ai/runs/ and the .ai/run pointers that bind worktrees to it",
  );

const runCheckCommand = runCommand
  .command("check")
  .description(
    "Check a run directory: the run files its mode requires and the grammar of the run-base, mode, outward and spec markers in 00-goal.md; reads only, never writes, and never authorizes an outward action",
  )
  .argument(
    "[run-dir]",
    "the run directory (default: the target of the .ai/run pointer in the current directory)",
  )
  .option("--format <format>", "output format: text (default) or json", "text")
  .option(
    "--spec-repo <dir>",
    "a directory inside the git work tree that holds the advisory spec directory; with it, an advisory spec marker is checked against git",
  )
  .option(
    "--close",
    "also read 05-review-findings.md and 06-handoff.md and report what keeps the run from being closed completely: a final-status or acceptance-recommendation marker that is missing, TODO, malformed or not accepting, an unresolved high or critical finding, a findings section without a table, the untouched placeholder row",
  )
  .allowExcessArguments(false)
  .action(
    async (
      runDirArg: string | undefined,
      opts: { format?: string; specRepo?: string; close?: boolean },
    ) => {
      // Imported dynamically, like the validate commands above, so adding this
      // command does not shift the line numbers docs/okf/ citations anchor to.
      const {
        RunCheckInputError,
        checkRun,
        renderRunCheck,
        renderRunCheckInputProblem,
        resolveRunDir,
      } = await import("./run-check.js");
      const { escapeControlChars } = await import("./briefing.js");
      const format = opts.format ?? "text";
      if (format !== "text" && format !== "json") {
        console.error(
          `Unknown --format value: ${escapeControlChars(format)} (expected "text" or "json")`,
        );
        process.exitCode = 2;
        return;
      }
      const print = (output: { stdout: string[]; stderr: string[] }): void => {
        for (const line of output.stderr) console.error(line);
        for (const line of output.stdout) console.log(line);
      };
      try {
        const result = checkRun(resolveRunDir(runDirArg, process.cwd()), {
          specRepo: opts.specRepo,
          close: opts.close === true,
        });
        print(renderRunCheck(result, format));
        process.exitCode = result.findings.length === 0 ? 0 : 1;
      } catch (error) {
        if (!(error instanceof RunCheckInputError)) throw error;
        print(renderRunCheckInputProblem(error.message, format));
        process.exitCode = 2;
      }
    },
  );

const collectRepo = (value: string, previous: string[]): string[] => [
  ...previous,
  value,
];

/**
 * Runs one writing `run` subcommand: its `RunCommandError` is printed on
 * stderr and becomes its exit code (1 refusal, 2 usage); stdout gets `lines`.
 */
async function runWritingCommand(body: () => Promise<string[]>): Promise<void> {
  const { RunCommandError } = await import("./run-pointer.js");
  const { escapeControlChars } = await import("./briefing.js");
  try {
    for (const line of await body()) console.log(escapeControlChars(line));
  } catch (error) {
    if (!(error instanceof RunCommandError)) throw error;
    console.error(`run: ${escapeControlChars(error.message)}`);
    process.exitCode = error.exitCode;
  }
}

function pointerLine(pointer: {
  file: string;
  action: "write" | "replace" | "unchanged";
  previous?: string;
}): string {
  if (pointer.action === "unchanged") {
    return `pointer: ${pointer.file} (already names this run)`;
  }
  return pointer.action === "write"
    ? `pointer: ${pointer.file} (written)`
    : `pointer: ${pointer.file} (replaced; it named ${pointer.previous ?? "nothing"})`;
}

const noRepoOption = new Option(
  "--no-repo",
  "create a run that changes no repository: run-base = none, no keyed marker and no .ai/run pointer; not with --repo, an --outward class or --mode batch",
);
// Commander stores a `--no-x` flag as the negation of `x`, under the same
// name, so one of `--repo` and `--no-repo` would be lost. Stored as its own
// boolean, both reach runNew, which refuses the pair.
noRepoOption.negate = false;
noRepoOption.attributeName = () => "noRepo";

const runNewCommand = runCommand
  .command("new <slug>")
  .description(
    "Create .ai/runs/<YYYY-MM-DD>-<slug>/ from the installed templates, record the run-base, mode and outward markers in its 00-goal.md, and write the .ai/run pointer in each repository (none with --no-repo); writes no outward-grant record. <slug> is the run name after the date",
  )
  .option(
    "--mode <mode>",
    "run mode marker: single, delegated (default) or batch",
  )
  .option(
    "--outward <classes>",
    "outward marker: none (default) or a comma-separated subset of push-branch, open-pr; a class counts as granted only with the operator-instruction record in 03-decisions.md",
  )
  .option(
    "--repo <path>",
    "a repository or worktree the run binds (repeatable; the first gives the unkeyed run-base; default: the repository of the current directory)",
    collectRepo,
    [] as string[],
  )
  .addOption(noRepoOption)
  .option(
    "--runs-dir <dir>",
    "where the run directory is created (default: .ai/runs in the current directory)",
  )
  .option("--force", "replace a pointer that names another live run", false)
  .allowExcessArguments(false)
  .action(
    async (
      slug: string,
      opts: {
        mode?: string;
        outward?: string;
        repo: string[];
        noRepo?: boolean;
        runsDir?: string;
        force: boolean;
      },
    ) => {
      const { runNew } = await import("./run-new.js");
      await runWritingCommand(async () => {
        const result = runNew({
          slug,
          mode: opts.mode,
          outward: opts.outward,
          repos: opts.repo,
          noRepo: opts.noRepo === true,
          runsDir: opts.runsDir,
          force: opts.force,
          cwd: process.cwd(),
          now: new Date(),
        });
        const lines = [
          `created: ${result.runDir}`,
          `mode: ${result.mode}`,
          `outward: ${result.outward.length === 0 ? "none" : result.outward.join(", ")}`,
          ...(result.repos.length === 0
            ? ["run-base: none (the run binds no repository)"]
            : []),
          ...result.repos.map(
            (repo, index) =>
              `run-base${index === 0 ? " and " : " "}run-base[${repo.key}]: ${repo.head} (${repo.root})`,
          ),
          ...result.pointers.map(pointerLine),
        ];
        if (result.outward.length > 0) {
          lines.push(
            `ACTION REQUIRED: 00-goal.md now carries outward classes ${result.outward.join(", ")}. They count as granted only when 03-decisions.md records the operator's instruction that grants them; add that entry now, or set the marker back to none.`,
          );
        }
        return lines;
      });
    },
  );

const runBindCommand = runCommand
  .command("bind <repo>")
  .description(
    "Bind a repository or worktree <repo> to a run: add its run-base[<basename>] marker to 00-goal.md and write its .ai/run pointer; on a run with run-base = none its HEAD replaces none",
  )
  .option(
    "--run <dir>",
    "the run directory (default: the run the .ai/run pointer in the current directory names)",
  )
  .option("--force", "replace a pointer that names another live run", false)
  .allowExcessArguments(false)
  .action(async (repo: string, opts: { run?: string; force: boolean }) => {
    const { runBind } = await import("./run-new.js");
    await runWritingCommand(async () => {
      const result = runBind({
        repo,
        run: opts.run,
        force: opts.force,
        cwd: process.cwd(),
      });
      return [
        `run: ${result.runDir}`,
        `${result.replacedNone ? "run-base and " : ""}run-base[${result.repo.key}]: ${result.repo.head} (${result.repo.root})`,
        pointerLine(result.pointer),
      ];
    });
  });

const runCloseCommand = runCommand
  .command("close [run-dir]")
  .description(
    "Remove the .ai/run pointers that name a run, matched by their text, in the --repo directories, the current directory and the repositories its keyed run-base markers name; works after the run directory is deleted. [run-dir] defaults to the run the .ai/run pointer in the current directory names",
  )
  .option(
    "--repo <path>",
    "a directory whose .ai/run pointer is checked too (repeatable)",
    collectRepo,
    [] as string[],
  )
  .allowExcessArguments(false)
  .action(async (runDir: string | undefined, opts: { repo: string[] }) => {
    const { runClose } = await import("./run-new.js");
    await runWritingCommand(async () => {
      const result = runClose({
        run: runDir,
        repos: opts.repo,
        cwd: process.cwd(),
      });
      return [
        `run: ${result.runDir}`,
        ...result.removed.map((file) => `removed: ${file}`),
        ...result.kept.map((k) => `kept: ${k.file} (${k.reason})`),
        ...(result.removed.length === 0
          ? [
              `no pointer naming this run was found: compared with ${result.runDir}, checked ${result.checked.join(", ")}`,
            ]
          : []),
      ];
    });
  });

// A commander parsing failure (an unknown option, excess arguments, a missing
// subcommand) is a usage error, exit 2, not a finding about a run.
runCommand.exitOverride((err) => {
  process.exit(err.exitCode === 0 ? 0 : 2);
});
runCheckCommand.exitOverride((err) => {
  process.exit(err.exitCode === 0 ? 0 : 2);
});
runNewCommand.exitOverride((err) => {
  process.exit(err.exitCode === 0 ? 0 : 2);
});
runBindCommand.exitOverride((err) => {
  process.exit(err.exitCode === 0 ? 0 : 2);
});
runCloseCommand.exitOverride((err) => {
  process.exit(err.exitCode === 0 ? 0 : 2);
});

program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(errorText(error));
  process.exitCode = 1;
});

/**
 * `runInit` for `init` and `apply`. A catalog that cannot serve the selected
 * Codex leaves (an invalid shape, a model it lacks, an effort a model does not
 * list) throws a {@link CodexCatalogError} out of it, before its first write:
 * that failure ends the command with exit code `2`, like every catalog failure
 * the option reading at the top of each command already reports, with the same
 * message and nothing written. The class tells it apart from every other
 * failure of the install (a missing target directory, a symbolic link below
 * the target, a damaged manifest), which all keep exiting
 * `1`; `setup` needs no wrapper, it runs its own catalog check and already
 * exits `2` on it.
 */
function runInitExitOnCatalogFailure(
  options: Parameters<typeof runInit>[0],
): ReturnType<typeof runInit> | undefined {
  try {
    return runInit(options);
  } catch (error) {
    if (!(error instanceof CodexCatalogError)) throw error;
    console.error(errorText(error));
    process.exitCode = 2;
    return undefined;
  }
}

function codexModelsOption(
  path: string | undefined,
): HarnessRouting | undefined {
  return path === undefined
    ? undefined
    : codexModelsRoutingPatch(readJsonOption(path, "--codex-models"));
}

interface CodexFallbackInputs {
  fallback?: CodexFallbackMode;
  candidates?: ReturnType<typeof parseCodexModelCandidates>;
}

/**
 * The `--codex-fallback` mode and the candidate lists of `--codex-models`,
 * which choose a substitute when a supplied catalog lacks a selected model.
 */
function codexFallbackInputs(opts: {
  codexFallback?: string;
  codexModels?: string;
}): CodexFallbackInputs {
  return {
    ...(opts.codexFallback !== undefined
      ? { fallback: parseCodexFallbackMode(opts.codexFallback) }
      : {}),
    ...(opts.codexModels !== undefined
      ? {
          candidates: parseCodexModelCandidates(
            readJsonOption(opts.codexModels, "--codex-models"),
          ),
        }
      : {}),
  };
}

/**
 * Prints what a rewrite of the operator manifest dropped, and where the
 * previous file was kept, on stderr in every output mode (so `--json` stdout
 * stays one object). Prints nothing when the rewrite dropped nothing.
 */
function reportOperatorManifestRewrite(
  home: string,
  rewrite: ReturnType<typeof updateManifestWithBackup>["rewrite"],
): void {
  if (rewrite === undefined) return;
  for (const line of rewrite.warnings) {
    console.error(`warning: ${esc(line)}`);
  }
  console.error(
    `backup: the previous operator manifest was saved to ${esc(rewrite.backupPath)}; copy it over ${esc(join(home, OPERATOR_MANIFEST_FILENAME))} to undo the rewrite`,
  );
}

/** One-line JSON for `--json` output: a value that comes from a target
 * repository or the operator manifest (DEL, C1, bidirectional and other
 * format characters) leaves the terminal as a `\uXXXX` escape. */
function jsonOut(value: unknown): string {
  return escapeJsonOutput(JSON.stringify(value));
}
