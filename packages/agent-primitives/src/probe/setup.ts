import fs from "node:fs";
import path from "node:path";
import { sha256File } from "../hash.js";
import {
  combinedOutput,
  reportedNoVerdict,
  signalNumberFromExitCode,
  wasSignalKilled,
} from "../exec.js";
import { callerCommandEnv } from "../git-env.js";
import { truncationNote, nonZeroPassWarning } from "../pass-regex.js";
import {
  acquireLock,
  markerFilePathFor,
  readMarkerFor,
  removeMarkerFor,
} from "../lock.js";
import {
  escapingRootMentions,
  isPathContained,
  ISOLATION_ESCAPE_CHANNEL_LABEL,
  ISOLATION_ESCAPE_ENV_FIX_HINT,
  ISOLATION_ESCAPE_FIX_HINT,
  resolveDeepestExisting,
  TEST_CWD_FIX_HINT,
  testCommandCwdEscape,
  type TestCwdEscape,
} from "./containment.js";
import type { WorktreeSyncSuccess } from "./isolation.js";
import { linkRelPath, type LinkCandidate } from "./link-policy.js";
import { DELETED_FILE_HASH } from "./mutant.js";
import { hasPythonTarget } from "./pycache.js";
import { detectKnownZeroTestsEvidence } from "./zero-tests.js";
import {
  createRunController,
  deferToHandlerIfActive,
  logLimitPhrase,
  noteIncompleteOutput,
  openTarget,
  prepareWorktreeSession,
  REFUSAL_RESULT_SHAPE,
  runPreThenTest,
  type BaselineOutput,
  type ExecPhaseField,
  type IsolationField,
  type IsolationMode,
  type MutantRuntime,
  type PreAndTestCommand,
  type ProbeStatus,
  type RefusalReason,
  type RunController,
  type TargetSession,
} from "./session.js";

/**
 * The shared run setup: isolation fallback, the `--allow-outside`
 * refusal, containment, the lock, stale in-flight marker recovery, the
 * `-i worktree` sync (via `session.ts`'s `prepareWorktreeSession`),
 * every target's backup (via `session.ts`'s `openTarget`), and the one
 * baseline. `openRunSetup` is what `index.ts`'s `probe()` and
 * `probePlan()` both call before their first mutant; this module builds
 * on `session.ts` and never imports `step.ts` or `index.ts` (see
 * `index.ts`'s own docblock for the module's import direction --
 * nothing here actually calls `step.ts`'s `prepareMutant`/
 * `runMutantAttempt`: the single probe's one mutant is computed through
 * the `beforeBaseline` hook `index.ts` supplies, and a plan's mutants
 * are applied by `index.ts`'s own loop after this setup returns).
 */

function currentFileMode(file: string): number | undefined {
  try {
    return fs.statSync(file).mode & 0o7777;
  } catch {
    return undefined;
  }
}

/** The mode a new file gets under this process's umask. */
function defaultNewFileMode(): number {
  let umask = 0o022;
  try {
    umask = process.umask();
  } catch {
    // process.umask() cannot be read in a worker thread; keep the usual one.
  }
  return 0o666 & ~umask;
}

/**
 * Puts the target's permission bits back after a recovery copied the
 * (private, 0600) backup over it: the mode the marker recorded, else the
 * mode the target had before the copy, else the default for a new file.
 * Never fails the recovery: the content is already back, so a chmod that
 * cannot be done is reported as a warning.
 */
function restoreRecoveredMode(
  file: string,
  recorded: number | undefined,
  prior: number | undefined,
  warnings: string[],
): void {
  const wanted =
    typeof recorded === "number" && Number.isInteger(recorded)
      ? recorded & 0o7777
      : (prior ?? defaultNewFileMode());
  try {
    fs.chmodSync(file, wanted);
  } catch (err) {
    warnings.push(
      `could not restore mode ${wanted.toString(8)} on ${file} after recovering a stale probe marker (${(err as Error).message}); the content is restored`,
    );
  }
}

/**
 * Recovers (or refuses) an in-flight marker left for `displayFile` by a
 * previous invocation, under the lock: any marker found here is an
 * unfinished probe, since the lock already excludes a second live probe
 * and pids recycle, so the marker's own `pid` field is not consulted (it
 * is written for a human reading the marker file, nothing more).
 * Hash-based recovery is unconditional.
 *
 * Returns `undefined` when there is nothing left to act on (no marker,
 * or one this call recovered), and the reason plus its warning when the
 * caller must stop. Warnings for a recovery that succeeded are pushed
 * onto `warnings` directly, in the order the single-probe pipeline has
 * always pushed them.
 */
export async function recoverTargetMarker(
  displayFile: string,
  absFile: string,
  warnings: string[],
): Promise<{ reason: "stale_probe_marker"; warning: string } | undefined> {
  const marker = readMarkerFor(absFile);
  if (!marker) return undefined;
  const currentHash = fs.existsSync(displayFile)
    ? await sha256File(displayFile).catch(() => undefined)
    : undefined;
  // The one thing every recovery path below except "already back at
  // preHash" needs is the backup itself; when it is gone (its per-run
  // log dir can easily not have survived, e.g. cleaned up or never
  // created on this machine at all), automatic recovery is not possible
  // and must say so by name, not surface as a generic restore failure.
  if (!fs.existsSync(marker.backupPath) && currentHash !== marker.preHash) {
    return {
      reason: "stale_probe_marker",
      warning: `stale probe marker found for ${displayFile}, but its backup is missing (${marker.backupPath}); automatic recovery is not possible; delete the marker file to clear it: ${markerFilePathFor(absFile)}`,
    };
  }
  // A deletion mutant's real apply (`DELETED_FILE_HASH`'s own docblock)
  // leaves the target genuinely absent as its post-mutation state, not
  // some content to hash -- a run killed (e.g. SIGKILL) between that
  // apply and the marker's own removal leaves exactly this shape behind:
  // no target, a marker whose `mutatedHash` is the sentinel. The two
  // hash-based branches below can never match it (`currentHash` is
  // `undefined` here, and neither branch's `===` can hold against
  // `undefined`), so without this branch such a marker falls through to
  // the generic refusal at the bottom and is never auto-recovered. The
  // backup is still hashed against `marker.preHash` before it is copied
  // anywhere, for the same reason the branch below checks it: a corrupt
  // or mismatched backup must never silently become the recovered file.
  //
  // This recovery restores the target's content and its own permission
  // bits, never the modes of a directory recreated here: the marker
  // records the target's mode (`targetMode`), but not those of its
  // ancestors. `isolation.ts`'s in-process `restore()` puts those back
  // too, because it captured them itself at `beginInplace` time.
  if (currentHash === undefined && marker.mutatedHash === DELETED_FILE_HASH) {
    const backupHash = await sha256File(marker.backupPath).catch(
      () => undefined,
    );
    if (backupHash !== marker.preHash) {
      return {
        reason: "stale_probe_marker",
        warning: `stale probe marker found for ${displayFile}, but its backup does not match the pre-mutation hash the marker records (${marker.backupPath}); the target was left deleted; inspect the backup, then delete the marker file to clear it: ${markerFilePathFor(absFile)}`,
      };
    }
    let restored = false;
    try {
      fs.mkdirSync(path.dirname(displayFile), { recursive: true });
      fs.copyFileSync(marker.backupPath, displayFile);
      restored = true;
      restoreRecoveredMode(displayFile, marker.targetMode, undefined, warnings);
    } catch {
      restored = false;
    }
    const restoredHash = restored
      ? await sha256File(displayFile).catch(() => undefined)
      : undefined;
    if (!restored || restoredHash !== marker.preHash) {
      return {
        reason: "stale_probe_marker",
        warning: `automatic recovery of a stale probe marker failed; the target was left deleted; backup at ${marker.backupPath}`,
      };
    }
    removeMarkerFor(absFile);
    warnings.push("recovered_stale_probe");
    return undefined;
  }
  if (currentHash !== undefined && currentHash === marker.mutatedHash) {
    // The backup is hashed and required to match the marker's own
    // recorded pre-mutation hash BEFORE it is copied anywhere. The copy
    // is destructive and irreversible: a backup that is corrupt,
    // truncated, or simply not this target's content would otherwise be
    // written over the target, destroying the only remaining copy of the
    // mutated file and reporting `stale_probe_marker` as if the target
    // had been left alone.
    const backupHash = await sha256File(marker.backupPath).catch(
      () => undefined,
    );
    if (backupHash !== marker.preHash) {
      return {
        reason: "stale_probe_marker",
        warning: `stale probe marker found for ${displayFile}, but its backup does not match the pre-mutation hash the marker records (${marker.backupPath}); the target was left untouched; inspect the backup, then delete the marker file to clear it: ${markerFilePathFor(absFile)}`,
      };
    }
    let restored = false;
    // Read before the copy: for a marker without a recorded mode, the
    // mode the mutated target has now is the best record of the original.
    const priorMode = currentFileMode(displayFile);
    try {
      fs.copyFileSync(marker.backupPath, displayFile);
      restored = true;
      restoreRecoveredMode(displayFile, marker.targetMode, priorMode, warnings);
    } catch {
      restored = false;
    }
    const restoredHash = restored
      ? await sha256File(displayFile).catch(() => undefined)
      : undefined;
    if (!restored || restoredHash !== marker.preHash) {
      return {
        reason: "stale_probe_marker",
        warning: `automatic recovery of a stale probe marker failed; backup at ${marker.backupPath}`,
      };
    }
    removeMarkerFor(absFile);
    warnings.push("recovered_stale_probe");
    return undefined;
  }
  if (currentHash !== undefined && currentHash === marker.preHash) {
    // Already back at the pre-mutation content (e.g. a previous
    // invocation restored but crashed before removing the marker):
    // nothing to recover, just clear the stale marker and continue.
    removeMarkerFor(absFile);
    warnings.push(
      `removed a stale probe marker whose target already matched its recorded pre-mutation hash; backup at ${marker.backupPath}`,
    );
    return undefined;
  }
  return {
    reason: "stale_probe_marker",
    warning: `stale in-flight probe marker found for ${displayFile}; backup at ${marker.backupPath}`,
  };
}

/** One file a run will mutate, named the way the entry point that
 * produced it names things: a refusal about this target has to read like
 * the command the caller actually ran. */
export interface RunTargetInput {
  displayFile: string;
  absFile: string;
  /** Where a refusal points back at the caller's own input: `--file` for
   * the single probe, `plan.mutants[2].file` for a plan. */
  label: string;
  /** How a prose warning names this target: "the target" for the single
   * probe, which has exactly one, the path itself for a plan, which may
   * carry several. */
  subject: string;
}

/** The lock set and the run controller, handed to the caller the moment
 * they exist: from then on the caller's own `finally` owns the teardown,
 * whether the setup goes on to refuse, to succeed, or to throw. */
export interface RunSetupContext {
  controller: RunController;
  /** Releases every lock this run took, in the order they were taken. */
  releaseLocks: () => void;
}

/** A refusal from the shared setup, in the neutral shape both entry
 * points map onto their own envelope: the single probe's `ProbeResult`,
 * a plan's `ProbePlanResult` with the mutants it never reached. */
export interface RunSetupRefusal {
  status: ProbeStatus;
  reason: RefusalReason;
  /** The warnings to report, this refusal's own message already
   * appended. */
  warnings: string[];
  /** The refusal's own message, set wherever one was appended to
   * `warnings` (so it equals `warnings`' last entry there): the callers
   * in `index.ts` copy it into `ProbeResult.refusal` /
   * `ProbePlanResult.refusal` so a warning pushed before this refusal
   * (a manifest-link warning, an isolation-fallback notice) cannot
   * become the `--summary` note of the refused run. Absent where the
   * refusing path has no message of its own to append (`aborted`,
   * a gate refusal that only pushed a verdict-explaining warning,
   * unless the site gives it a `note`). A `note` is carried here
   * WITHOUT being appended to `warnings`, so the envelope's warnings
   * keep their count and form while the summary still names the
   * refusal rather than whichever warning came first. */
  message?: string;
  /** Absent where the refusing path reports no exec logs at all, which
   * is the caller's cue to omit the field entirely rather than report an
   * empty one. */
  logPaths?: string[];
  /** Present once the baseline itself has a verdict to report. */
  baseline?: ExecPhaseField;
  /** Whether the single probe reports its own `mutant` field beside
   * this refusal: `REFUSAL_RESULT_SHAPE[reason].mutant` (`session.ts`),
   * read mechanically inside `refuse()` below rather than passed as a
   * per-call flag, so a refusal can never drift from what the contract
   * says its own `reason` carries. `index.ts` reads the same contract's
   * `.mutationProbe` a second time, keyed on this same `reason`, to
   * decide `mutation_probe`; both keep the single-mutant envelope's two
   * fields tied to the one table rather than to two independent gates.
   * A plan carries its own mutant fields per result and ignores this
   * field entirely. */
  reportsMutant: boolean;
  /** Set when this refusal is the baseline gate's (`runBaselineGate`):
   * the baseline's `--pre` or test command ran, unless
   * `baselineNotStarted` below says neither could be started. Absent on
   * every refusal made before the gate. The single probe ignores both; a
   * plan reads them to tell a first baseline that failed from one never
   * run. */
  fromBaselineGate?: true;
  /** Set beside `fromBaselineGate` when the gate refused before starting
   * either command (`pycache_isolation_failed`). */
  baselineNotStarted?: true;
}

/** Everything a run needs before its first mutant may be applied: the
 * runtime the mutant step takes, every target opened and backed up, and
 * the one baseline they were all measured against. */
export interface OpenedRun {
  rt: MutantRuntime;
  /** One session per DISTINCT target, in first-named order; a plan
   * reuses one for every mutant that names the same file. */
  targets: TargetSession[];
  baseline: ExecPhaseField;
  /** The baseline's own raw stdout/stderr tail, kept alongside (not
   * inside) `baseline` above -- `ExecPhaseField` deliberately drops
   * them, since they are not part of the public envelope's `baseline`
   * field -- so `step.ts`'s classify step can compare a mutant's own
   * output against the SAME baseline run this setup already checked for
   * zero-tests evidence, for the generic byte-identical fallback
   * (`zero-tests.ts`'s `hasKnownTestSummary`) a suite neither built-in
   * detector recognizes needs. */
  baselineOutput: BaselineOutput;
  /** The caller's own prior logs, the worktree sync's, and whatever
   * `beforeBaseline` produced: what a caller folds into the log paths of
   * everything it reports from here on. */
  logPaths: string[];
}

export interface RunSetupInput {
  /** Already resolved by the caller, which needs them before this point
   * (the `-p` derivation resolves `--file` against `root`). */
  cwd: string;
  root: string;
  gitRoot: string | undefined;
  realRoot: string;
  logDir: string;
  wtScratchRoot: string;
  isolation: IsolationMode;
  allowOutside: boolean;
  /** Every `link` value this run carries, in precedence order and
   * already merged: the display path the operator (or the file) named,
   * the realpath'd form containment is judged on, and, for a value
   * repository content named, the phrase naming that file and entry
   * (see `LinkCandidate.namedBy`). */
  links: {
    display: string;
    abs: string;
    namedBy?: string;
  }[];
  timeoutMs?: number;
  /** The limit on each `--pre`/`-t` log, the default already applied. */
  maxLogMiB: number;
  gitApplyTimeoutMs: number;
  testCommand: string;
  /** How the `-i worktree` escape refusal names `testCommand`: a plan
   * whose first command came from a mutant's own `test` passes that plan
   * path (`plan.mutants[0].test`). Omitted, it is "the test command (-t)",
   * the single probe's and a plan-level `test`'s label. */
  testCommandLabel?: string;
  /** A plan's further test commands (one per baseline group after the
   * first), each with the plan path that names it: scanned by the
   * `-i worktree` escape check beside `testCommand`, before anything
   * runs. Their baselines are the caller's, run after this setup
   * returns. Omitted or empty for the single probe and for a plan naming
   * one command. */
  extraTestCommands?: { command: string; label: string }[];
  preCommand?: string;
  /** `--env NAME=VALUE` overrides (unmerged), applied to the baseline
   * and every mutant's `--pre`/`-t` alike via the one `rt.execEnv` they
   * both run through, on top of `callerCommandEnv()`. */
  env?: Record<string, string>;
  /** Opt-in `--require-baseline-evidence <regex>`: when given, must match
   * the baseline's own stdout+stderr before this setup returns `ok` --
   * the caller's own safety net for a test runner neither built-in
   * zero-tests detector (`zero-tests.ts`) recognizes. Checked once the
   * baseline has otherwise passed every other check (exit 0, a known
   * test runner's own zero-tests evidence absent, no target rewritten
   * mid-baseline); a miss refuses `baseline_evidence_not_matched`. */
  requireBaselineEvidence?: RegExp;
  /** Opt-in `--pass-regex <regex>` (or a plan's own `passWhen.regex`):
   * when given, decides the BASELINE's own verdict in place of its exit
   * code -- "passed" is the regex matching the baseline's combined
   * stdout+stderr, "failed" is the regex absent, whatever the exit code
   * says (so a non-zero exit alongside a match is reported as a pass,
   * with a warning naming the exit code, and a zero exit without a
   * match is still `baseline_failed`). Independent of
   * `requireBaselineEvidence` above: that stays a gate on the baseline
   * (must match, or this refuses `baseline_evidence_not_matched`,
   * whatever this option says), never the verdict itself; both may be
   * given together, one given without the other, or neither. Threaded
   * onto `rt.passRegex` so `step.ts`'s classify step reads the SAME
   * regex for every mutant run. */
  passRegex?: RegExp;
  exitOnSignal: boolean;
  /** The run's warnings: every warning this setup produces is pushed
   * here, and a refusal carries the array as it stood when it happened. */
  warnings: string[];
  /** Filled in as the setup learns the effective mode, the worktree path
   * and what it synced; the caller reports this same object. */
  isolationField: IsolationField;
  /** In the caller's own order. A file named twice (a plan with two
   * mutants in one file) is opened once and shares one session. */
  targets: RunTargetInput[];
  /** Exec logs the caller produced before this setup ran (`-p`'s own
   * `git apply --numstat`), carried by every refusal that reports log
   * paths. */
  priorLogPaths: string[];
  /** The status a containment refusal reports: `inconclusive` for the
   * single probe, whose contract has classified it that way since before
   * `--plan` existed, `usage_error` for a plan, where every refusal made
   * before anything runs is a usage error. */
  outsideRootStatus: ProbeStatus;
  /** Called with the run context the moment the locks and the controller
   * exist. */
  onContext: (context: RunSetupContext) => void;
  /** Runs on the opened targets AFTER they are backed up and BEFORE the
   * baseline: the single probe computes its one mutant there, so a
   * mutant that cannot be applied is reported without a baseline ever
   * running. A plan computes each mutant inside its own loop and passes
   * nothing. A failure discards every backup and refuses the run. */
  beforeBaseline?: (input: {
    targets: TargetSession[];
    rt: MutantRuntime;
  }) => Promise<
    | { ok: true; logPaths: string[] }
    | {
        ok: false;
        reason: RefusalReason;
        /** The refusal's own message, already pushed into the shared
         * `warnings` by the hook; carried so the refusal can name it
         * without appending it again. */
        message?: string;
        logPaths: string[];
      }
  >;
  /** Whether the signal handler's one restore slot stays armed (to
   * whichever target `openTarget` opened last) while the baseline runs.
   * Defaults to `true`, the single probe's released contract: it only
   * ever has one target, so an armed slot restores that same target on
   * a signal, a no-op copy unless the baseline itself rewrote it. A
   * plan passes `false`: with more than one target, an armed slot only
   * ever covers the LAST one opened, so a signal mid-baseline would
   * restore that one target and leave every other target as the
   * baseline wrote it -- an asymmetry across targets that contradicts
   * the plan's own non-signal rule ("left as the baseline wrote it, not
   * restored"). With the slot cleared, a signal during a plan's baseline
   * restores nothing, leaving every target as the baseline wrote it,
   * same as the non-signal path; the per-mutant step re-arms the slot
   * for its own target regardless of this flag, right before it applies
   * that mutant. */
  armRestoreDuringBaseline?: boolean;
}

export type RunSetupOutcome =
  { ok: true; run: OpenedRun } | { ok: false; refusal: RunSetupRefusal };

/**
 * The setup both entry points run before their first mutant: isolation
 * fallback, the `--allow-outside` refusal, containment, the lock, stale
 * in-flight marker recovery, the worktree sync, every target's backup,
 * and the one baseline (I1). One implementation, so the single probe and
 * a plan cannot drift apart on any of it -- which they had: a target the
 * baseline rewrote left its backup behind in a plan and not in a single
 * probe, and the content the mutant was computed against was read from a
 * different file in each.
 *
 * Returns the opened targets and the baseline, or the refusal the caller
 * maps onto its own envelope. Nothing here applies a mutant: past a
 * successful return the caller owns the mutant step, and from the
 * `onContext` call onwards it owns the teardown (worktree cleanup,
 * handler removal, lock release) on every path, this function throwing
 * included.
 */
export async function openRunSetup(
  input: RunSetupInput,
): Promise<RunSetupOutcome> {
  const {
    cwd,
    root,
    gitRoot,
    realRoot,
    logDir,
    wtScratchRoot,
    allowOutside,
    links,
    warnings,
    isolationField,
    priorLogPaths,
  } = input;
  const exitOnSignal = input.exitOnSignal;
  const refuse = (
    status: ProbeStatus,
    reason: RefusalReason,
    message?: string,
    extra: {
      logPaths?: string[];
      baseline?: ExecPhaseField;
      fromBaselineGate?: boolean;
      baselineNotStarted?: boolean;
      /** The refusal's own message where the site producing this refusal
       * already pushed it into the shared `warnings` itself (the
       * `beforeBaseline` hook's dry-run refusal): it lands in
       * `refusal.message` without being appended a second time. */
      messageAlreadyInWarnings?: string;
      /** The refusal's own text for a site that has no message to append
       * to `warnings`: carried as `refusal.message` only, never pushed
       * into `warnings`. An explicit `message` outranks it. */
      note?: string;
    } = {},
  ): RunSetupOutcome => ({
    ok: false,
    refusal: {
      status,
      reason,
      ...(message !== undefined
        ? { message }
        : extra.messageAlreadyInWarnings !== undefined
          ? { message: extra.messageAlreadyInWarnings }
          : extra.note !== undefined
            ? { message: extra.note }
            : {}),
      warnings: message === undefined ? [...warnings] : [...warnings, message],
      ...(extra.logPaths !== undefined ? { logPaths: extra.logPaths } : {}),
      ...(extra.baseline !== undefined ? { baseline: extra.baseline } : {}),
      ...(extra.fromBaselineGate === true
        ? { fromBaselineGate: true as const }
        : {}),
      ...(extra.baselineNotStarted === true
        ? { baselineNotStarted: true as const }
        : {}),
      // Mechanical, not a per-call flag: every refusal's `reportsMutant`
      // comes from the one shared contract (`REFUSAL_RESULT_SHAPE`,
      // `session.ts`), keyed on `reason` alone, so a new refusal reason
      // with no contract entry fails to compile here rather than
      // silently defaulting to `false`.
      reportsMutant: REFUSAL_RESULT_SHAPE[reason].mutant,
    },
  });

  // `worktree` needs a real git work tree to branch a worktree off of;
  // outside one there is nothing to isolate into, so the mode falls back
  // to `inplace` (named in a warning) instead of failing outright.
  let effectiveIsolation = input.isolation;
  if (effectiveIsolation === "worktree" && gitRoot === undefined) {
    effectiveIsolation = "inplace";
    warnings.push(
      "not inside a git work tree; falling back to --isolation inplace",
    );
  }
  isolationField.mode = effectiveIsolation;

  // `--allow-outside` computes the scratch/worktree-relative placement
  // of a path outside the containment root by relativizing it against
  // that root; for `worktree` that placement is then re-based onto the
  // worktree copy, and a path outside the root has no well-defined
  // worktree copy to re-base onto at all. Rejected outright, mirroring
  // `patch_allow_outside_unsupported`, rather than surfacing as a raw
  // ENOENT or `backup_verification_failed` once the pipeline reaches a
  // target it never actually synced.
  if (effectiveIsolation === "worktree" && allowOutside) {
    return refuse(
      "usage_error",
      "worktree_allow_outside_unsupported",
      "--isolation worktree cannot be combined with --allow-outside",
    );
  }

  // `-i worktree` mutates a throwaway copy, but the test command, any
  // `--pre`, and any `--env` value the caller supplied run wherever
  // their OWN cwd/args/environment point them: an absolute path in any
  // of the three naming the real repository root (a `cd <abs>` back
  // into the checkout, an absolute file/dir argument under it, or an
  // `--env NAME=/abs/...` override) never touches the isolated copy at
  // all, so the run exercises the unmutated real tree while the mutant
  // sits in a copy nobody ran anything against -- reported `survived`
  // no matter what the mutant actually does, the wrong verdict this
  // refusal exists to prevent. Detected by scanning all three channels
  // for a LITERAL spelling of the root (`containment.ts`'s
  // `escapingRootMentions`) rather than by tokenising or parsing a
  // shell command; what that scope does and does not cover, and the
  // residuals it leaves, are stated on that function and in
  // docs/probe.md. A `-i worktree` isolation copy lives outside `root` by
  // construction UNLESS `--log-dir` itself was pointed inside the
  // repository, so `escapingRootMentions` is given this run's own
  // scratch root (`wtScratchRoot`, resolved the same way
  // `cleanupWorktree` checks removals against) to exempt -- the copy
  // itself does not need to exist yet for this check to hold, and the
  // exemption only applies when that scratch root is a PROPER
  // descendant of the root, so a `--log-dir` AT or ABOVE the root
  // cannot exempt the root itself and pass an escape. `-i inplace` is
  // exempt: the real tree IS the intended target there, so an absolute
  // path back into it is not an escape.
  if (effectiveIsolation === "worktree") {
    // Each channel carries its own remedy: an `--env` VALUE is not a
    // command, so the command hint's "run the command as a relative
    // command"/`--link` advice names nothing its caller can act on.
    const escapes: { channel: string; hint: string; regions: string[] }[] = [];
    const testRegions = escapingRootMentions(
      input.testCommand,
      root,
      wtScratchRoot,
    );
    if (testRegions.length > 0) {
      escapes.push({
        channel:
          input.testCommandLabel ?? ISOLATION_ESCAPE_CHANNEL_LABEL.testCommand,
        hint: ISOLATION_ESCAPE_FIX_HINT,
        regions: testRegions,
      });
    }
    for (const extra of input.extraTestCommands ?? []) {
      const extraRegions = escapingRootMentions(
        extra.command,
        root,
        wtScratchRoot,
      );
      if (extraRegions.length > 0) {
        escapes.push({
          channel: extra.label,
          hint: ISOLATION_ESCAPE_FIX_HINT,
          regions: extraRegions,
        });
      }
    }
    if (input.preCommand !== undefined) {
      const preRegions = escapingRootMentions(
        input.preCommand,
        root,
        wtScratchRoot,
      );
      if (preRegions.length > 0) {
        escapes.push({
          channel: ISOLATION_ESCAPE_CHANNEL_LABEL.pre,
          hint: ISOLATION_ESCAPE_FIX_HINT,
          regions: preRegions,
        });
      }
    }
    if (input.env !== undefined) {
      for (const [name, value] of Object.entries(input.env)) {
        const envRegions = escapingRootMentions(value, root, wtScratchRoot);
        if (envRegions.length > 0) {
          escapes.push({
            channel: ISOLATION_ESCAPE_CHANNEL_LABEL.env(name),
            hint: ISOLATION_ESCAPE_ENV_FIX_HINT,
            regions: envRegions,
          });
        }
      }
    }
    if (escapes.length > 0) {
      const channels = escapes.map((e) => e.channel);
      const named = [...new Set(escapes.flatMap((e) => e.regions))];
      const hints = [...new Set(escapes.map((e) => e.hint))];
      return refuse(
        "usage_error",
        "test_command_escapes_isolation",
        `${channels.join(" and ")} name${channels.length === 1 ? "s" : ""} ` +
          `an absolute path under the real repository root (${root}), ` +
          `which "-i worktree" never mutates, so the run would exercise ` +
          `the real tree instead of the isolated copy, matched as: ` +
          `${named.join(", ")}. ${hints.join(" ")}`,
      );
    }
  }

  // A test command that BEGINS by `cd`-ing out of the tree this run
  // mutates, refused beside the escape scan above rather than in place
  // of it. Each `-t` invocation starts from this run's own cwd, but a
  // leading `cd <dir>` moves it somewhere else for the rest of that
  // invocation, and if that somewhere is another copy of the project the
  // suite runs against an unmutated tree while the mutant sits untouched
  // in the one this run opened -- every mutant then reads as `survived`,
  // whatever it does. Same wrong verdict as the escape scan, and the
  // same shape of answer (refuse, do not warn, so no verdict is ever
  // issued without this message), but the scan cannot see it: that rule
  // refuses a command spelling the ROOT out under `-i worktree`, while
  // this one refuses a command leaving the tree, under either mode
  // (`-i inplace` has no copy to escape back into, but it has plenty of
  // copies to escape INTO, which is the scenario here). The invocation
  // `cwd` is what a relative `cd` is resolved against, and an explicit
  // cwd field (`--cwd`) moves the run and the tree it mutates together
  // -- the containment root is found by walking up from it, so the cwd
  // itself cannot name an unmutated tree. What leaves the tree is a
  // `cd` inside the command, and that is what this refuses.
  //
  // The test command only, not `--pre`, and only its leading `cd`:
  // `--pre` runs in an invocation of its own, so its own `cd` cannot
  // move the test command's cwd (what the escape scan above refuses a
  // `--pre` for is that command exercising the real tree, not a cwd it
  // hands on), and nothing here parses a shell command
  // (`containment.ts`'s `leadingCdTarget` reads the one word, and
  // `testCommandCwdEscape` states what it leaves as a residual). Skipped
  // under `--allow-outside`, where the target -- and with it the tree
  // the tests are meant to run in -- was allowed outside this root by
  // the caller's own choice.
  if (!allowOutside) {
    const cwdEscapes: {
      channel: string;
      escape: TestCwdEscape;
    }[] = [];
    const commands: { command: string; label: string }[] = [
      {
        command: input.testCommand,
        label:
          input.testCommandLabel ?? ISOLATION_ESCAPE_CHANNEL_LABEL.testCommand,
      },
      ...(input.extraTestCommands ?? []),
    ];
    for (const entry of commands) {
      const escape = testCommandCwdEscape(entry.command, cwd, realRoot);
      if (escape !== undefined) {
        cwdEscapes.push({ channel: entry.label, escape });
      }
    }
    if (cwdEscapes.length > 0) {
      const named = cwdEscapes.map(
        (e) =>
          `${e.channel} begins with \`cd ${e.escape.asSpelled}\` (which ` +
          `resolves to ${e.escape.target}, outside this run's containment ` +
          `root ${realRoot})`,
      );
      const what =
        effectiveIsolation === "worktree"
          ? "the isolated copy this run mutates"
          : "the working tree this run mutates";
      return refuse(
        "usage_error",
        "test_command_escapes_isolation",
        `${named.join(" and ")}, so the run would test a copy the mutant ` +
          `never reaches instead of ${what} and report every mutant as ` +
          `"survived". ${TEST_CWD_FIX_HINT}`,
      );
    }
  }

  // Containment for EVERY target of the run (and every `--link`) up
  // front: one file outside the root refuses the whole run rather than
  // being discovered halfway through, with earlier mutants already run.
  if (!allowOutside) {
    const outside = [
      ...input.targets
        .filter((target) => !isPathContained(realRoot, target.absFile))
        .map((target) => target.displayFile),
      ...links
        .filter((link) =>
          link.namedBy === undefined
            ? // --link controls a location in the copy. Its parent chain is
              // resolved by linkRelPath, but the final link entry is not.
              // Do not turn an outside result into a lexical path and run a
              // second containment check: undefined is the refusal itself.
              linkRelPath(link.display, realRoot) === undefined
            : // Repository-content sources retain their target semantics.
              !isPathContained(realRoot, link.abs),
        )
        .map((link) => link.display),
    ];
    if (outside.length > 0) {
      return refuse(
        input.outsideRootStatus,
        "file_outside_root",
        `outside the containment root (${root}): ${[...new Set(outside)].join(
          ", ",
        )}`,
        // Carries a `-p`-derived `--file`'s own numstat log path through,
        // same as every other early return the caller makes; empty for an
        // explicit `--file`, which never runs that listing.
        { logPaths: priorLogPaths },
      );
    }
  }

  // One entry per distinct target file: the marker recovery, the backup
  // and the restore between mutants are all per FILE, not per mutant.
  const distinct: RunTargetInput[] = [];
  const distinctPaths = new Set<string>();
  for (const target of input.targets) {
    if (distinctPaths.has(target.absFile)) continue;
    distinctPaths.add(target.absFile);
    distinct.push(target);
  }

  // The lock is keyed on the repository, not on the target file, for
  // BOTH modes, whenever one exists: an `inplace` run mutates the one
  // working tree that every probe in the same repository builds and
  // tests in, and a `worktree` run shares the same worktree machinery
  // (and, once linked, the same node_modules caches) with every other
  // probe on that repository, so two probes on the same repository are
  // never independent even when their target files differ. It is refused
  // rather than queued, the same contract a second probe on the same
  // file has always had. Outside a repository there is no shared tree
  // and each target file is its own identity, so a run takes one lock
  // per distinct target -- the same identities a single probe on each of
  // those files would take, so a plan and a single probe still exclude
  // each other there. Acquisition never queues (a held lock is refused
  // outright), so taking several cannot deadlock; a refusal releases
  // whatever this call already took. The `inplace` marker stays keyed on
  // the target file (it records that one file's backup and hashes); the
  // `worktree` leftover marker is keyed on the repository-root identity
  // (see the stale-worktree recovery in `prepareWorktreeSession`).
  const lockIdentities =
    gitRoot !== undefined ? [realRoot] : [...distinctPaths].sort();
  const acquired: (() => void)[] = [];
  const releaseLocks = (): void => {
    for (const release of acquired) release();
  };
  for (const identity of lockIdentities) {
    const lockResult = acquireLock(identity);
    if (!lockResult.ok) {
      releaseLocks();
      return refuse(
        "inconclusive",
        lockResult.reason,
        lockResult.reason === "lock_unavailable"
          ? lockResult.detail
          : undefined,
        lockResult.reason === "probe_in_progress"
          ? { note: "another probe is already running on this target" }
          : {},
      );
    }
    acquired.push(lockResult.release);
  }
  let controller: RunController;
  try {
    controller = createRunController({
      realRoot,
      wtScratchRoot,
      exitOnSignal,
      releaseLock: releaseLocks,
      warnings,
    });
  } catch (err) {
    // Nothing owns the locks yet (`onContext` below is what hands them
    // over), so they are released here rather than left held by a run
    // that never started.
    releaseLocks();
    throw err;
  }
  input.onContext({ controller, releaseLocks });
  const { crashHandlers, cleanupWtSession } = controller;

  // Stale in-flight markers, one per distinct target: any marker found
  // here is an unfinished run, since the lock above already excludes a
  // live one on this repository.
  for (const target of distinct) {
    const stale = await recoverTargetMarker(
      target.displayFile,
      target.absFile,
      warnings,
    );
    if (stale) {
      return refuse("inconclusive", stale.reason, stale.warning);
    }
    if (!fs.existsSync(target.displayFile)) {
      return refuse(
        "usage_error",
        "file_not_found",
        `${target.label} not found: ${target.displayFile}`,
      );
    }
  }

  let wtSession: WorktreeSyncSuccess | undefined;
  let setupLogPaths = [...priorLogPaths];
  if (effectiveIsolation === "worktree") {
    const preparedWt = await prepareWorktreeSession({
      root,
      cwd,
      realRoot,
      logDir,
      wtScratchRoot,
      linkCandidates: links.map((link): LinkCandidate => ({
        // Link policy derives the copy destination from this location and
        // resolves its target itself. Passing link.abs here made --link
        // target-based while auto-discovery was location-based.
        absDir:
          link.namedBy === undefined
            ? path.join(
                resolveDeepestExisting(path.dirname(link.display)),
                path.basename(link.display),
              )
            : link.abs,
        ...(link.namedBy !== undefined ? { namedBy: link.namedBy } : {}),
      })),
      // Every distinct target of this run, so the link policy can
      // refuse a link over any directory a mutant is written into.
      mutatedPaths: distinct.map((target) => target.absFile),
      controller,
      warnings,
    });
    if (!preparedWt.ok) {
      if (preparedWt.fromSync) {
        if (preparedWt.reason === "aborted") {
          // The signal handler owns the cleanup and the exit from here
          // (in CLI mode this call never returns); racing it with this
          // path's own cleanup-and-return would print an envelope for a
          // run the handler is about to end with no output at all.
          await deferToHandlerIfActive(crashHandlers, exitOnSignal);
        }
        await cleanupWtSession();
      }
      return {
        ok: false,
        refusal: {
          status: "inconclusive",
          reason: preparedWt.reason,
          warnings: [...warnings, ...preparedWt.warnings],
          message: `the isolated worktree could not be prepared (${preparedWt.reason})`,
          ...(preparedWt.logPaths !== undefined
            ? { logPaths: preparedWt.logPaths }
            : {}),
          // Hardcoded, not looked up in `REFUSAL_RESULT_SHAPE`: this
          // refusal fires before `beforeBaseline` ever runs, so no
          // mutant has been computed here regardless of what the
          // contract says for `preparedWt.reason` -- which, for
          // `"aborted"`, is `true`, because that same string also
          // covers the baseline phase's two abort paths, where a
          // mutant HAS already been computed. See `RefusalReason`'s own
          // docblock in `session.ts`.
          reportsMutant: false,
        },
      };
    }
    wtSession = preparedWt.session;
    isolationField.path = wtSession.worktreePath;
    isolationField.linked = wtSession.linked;
    isolationField.linkedNamedBy = wtSession.linkedNamedBy;
    // Only when there is something to say: an envelope that superseded
    // no refusal keeps the isolation field it had before this feature.
    if (wtSession.supersededRefusals.length > 0) {
      isolationField.supersededRefusals = wtSession.supersededRefusals;
    }
    isolationField.syncedTrackedFiles = wtSession.syncedTrackedFiles;
    isolationField.syncedUntrackedFiles = wtSession.syncedUntrackedFiles;
    setupLogPaths = [...priorLogPaths, ...wtSession.logPaths];
  }

  // `--pre`/`-t` run in the invocation cwd (where the operator ran the
  // probe from), not the containment root: a run started from a
  // subdirectory of a monorepo must see the same cwd its test command
  // would normally get. For `worktree`, that cwd is remapped onto the
  // worktree; the real apply uses `applyRoot`, since a patch's paths are
  // relative to the repository (or its worktree copy), not to wherever
  // the run was invoked from.
  const hasEnvOverrides =
    input.env !== undefined && Object.keys(input.env).length > 0;
  // Whether THIS run's own `.py` targets exist at all, per
  // `hasPythonTarget`'s own docblock, before deciding whether isolation
  // actually applies below.
  const hasPyTarget = hasPythonTarget(
    distinct.map((named) => named.displayFile),
  );
  // A caller-supplied `--env PYTHONPYCACHEPREFIX=...` names a specific,
  // shared cache location the caller controls; merging this package's
  // own per-invocation directory on top of it (as `runPreThenTest` would
  // otherwise do) would silently discard that value, contradicting
  // every other `--env` override's own "the operator's value wins"
  // contract, and would also misreport it: the envelope's `test.env`
  // echoes `--env` verbatim, so a discarded override would claim a
  // value that was never actually used. Skipping this run's own
  // isolation instead keeps both true, at the cost of reintroducing the
  // same `(mtime, size)` hazard unless the caller clears or manages
  // that shared directory themselves between runs.
  const callerPycachePrefix = input.env?.PYTHONPYCACHEPREFIX;
  // Computed once for the whole run (baseline and every mutant share
  // it, via `rt.pyCacheIsolation` below): isolation applies only when
  // there is a Python target AND the caller left `PYTHONPYCACHEPREFIX`
  // unset.
  const pyCacheIsolation = hasPyTarget && callerPycachePrefix === undefined;
  if (hasPyTarget && callerPycachePrefix !== undefined) {
    warnings.push(
      `--env PYTHONPYCACHEPREFIX=${callerPycachePrefix} was given, so this run's own per-invocation Python bytecode cache isolation is skipped for every --pre/test-command run; every invocation shares that one directory instead, which reintroduces the (mtime, size) shadowing hazard the isolation mechanism otherwise closes unless the caller manages that shared directory themselves (see the agent-primitives docs/non-js-test-runners.md "Python bytecode cache" section)`,
    );
  } else if (hasPyTarget) {
    warnings.push(
      `this run has a Python (.py) target: every --pre/test-command invocation gets its own fresh PYTHONPYCACHEPREFIX directory (see the agent-primitives docs/non-js-test-runners.md "Python bytecode cache" section); a test command that itself asserts on __pycache__ placement or sys.pycache_prefix runs differently under probe than it would standalone, which surfaces as a red baseline (reason: "baseline_failed"), never a wrong verdict`,
    );
  }
  const rt: MutantRuntime = {
    root,
    logDir,
    // The copy's physical root, never `--log-dir` as given: a symlinked
    // ancestor of the log dir re-pointed after the sync would send the
    // apply into whatever tree that spelling leads to by then.
    applyRoot: wtSession !== undefined ? wtSession.copyRoot : root,
    execEnv: {
      cwd: wtSession !== undefined ? wtSession.mappedCwd : cwd,
      logDir,
      timeoutMs: input.timeoutMs,
      maxLogMiB: input.maxLogMiB,
      signal: controller.execController.signal,
      // The one place that builds the environment of `--pre` and `-t`;
      // `--env` comes last, so it wins.
      env: { ...callerCommandEnv(), ...input.env },
    },
    ...(hasEnvOverrides ? { envOverrides: input.env } : {}),
    gitApplyTimeoutMs: input.gitApplyTimeoutMs,
    effectiveIsolation,
    testCommand: input.testCommand,
    preCommand: input.preCommand,
    pyCacheIsolation,
    ...(input.passRegex !== undefined ? { passRegex: input.passRegex } : {}),
    signal: controller.execController.signal,
    track: controller.track,
    crashHandlers,
    exitOnSignal,
    setRestoreState: controller.setRestoreState,
  };

  // Every target is backed up (and each backup verified by hash) BEFORE
  // the baseline runs: a baseline command that itself rewrites a target
  // (a formatter, a codegen step, ...) must never end up being what the
  // backup captured, and the re-hash after the baseline needs a backup
  // that already exists and is verified in order to have anything
  // trustworthy to restore from once a mutation is actually applied.
  // `restoreState` is armed right away too (inside `openTarget`), so a
  // signal landing anywhere from here on has a (possibly no-op) restore
  // to run instead of nothing.
  const opened: { named: RunTargetInput; target: TargetSession }[] = [];
  /** Every backup taken so far, dropped together: a refusal partway
   * through this loop must not leave the targets it already opened with
   * a backup file on disk and an armed restore slot behind it. */
  const discardOpened = (): void => {
    for (const entry of opened) entry.target.discardBackup();
  };
  for (const named of distinct) {
    // The path actually mutated: the worktree's own copy of the target
    // under `-i worktree` (never the original tree), the target itself
    // for `inplace`. The copy's path is the one the sync's postcondition
    // judged: the copy's physical root joined with the offset the
    // PHYSICAL target has from the physical repository root. It is not
    // rebuilt here from `--log-dir` as given or from the target's
    // spelling, either of which can run through a symlink that leads
    // back into the source tree.
    //
    // Two branches, one per isolation, each assigning both paths: under
    // `worktree` the mutated path IS the copy path (a `string` past the
    // refusal below, by the compiler's own narrowing), so there is no
    // fallback through which a worktree run could come to mutate the
    // target's own spelling in the source tree. The backup directory is
    // chosen in the same breath: the run's scratch directory as the
    // sync placed it physically, never `--log-dir` as given, which a
    // re-pointed symlinked ancestor would send elsewhere before the
    // restore reads the backup.
    let mutationFilePath: string;
    let backupDir: string;
    if (wtSession !== undefined) {
      const copyPath = wtSession.mutatedCopyPaths.get(named.absFile);
      // A gitignored target is neither tracked (so the tracked-diff sync
      // never carries it) nor an untracked-non-ignored file (so the
      // untracked sync explicitly excludes it): under `worktree`, that
      // combination means the copy's file was simply never created, and
      // nothing downstream (`beginInplace`'s own read of it, first) can
      // succeed against it. Named here, by a typed reason, instead of
      // surfacing several frames later as a raw ENOENT. (A target with no
      // copy path at all lies outside the root, which is refused before
      // the sync starts.)
      if (copyPath === undefined || !fs.existsSync(copyPath)) {
        discardOpened();
        return refuse(
          "inconclusive",
          "target_not_synced",
          `${named.label} (${named.displayFile}) was not synced into the ` +
            `worktree; it is neither a tracked file nor an untracked, ` +
            `non-ignored one, so a gitignored target cannot be probed under ` +
            `--isolation worktree`,
          { logPaths: wtSession.logPaths },
        );
      }
      mutationFilePath = copyPath;
      backupDir = wtSession.runDir;
    } else {
      mutationFilePath = named.displayFile;
      backupDir = logDir;
    }
    const preHash = await sha256File(named.displayFile);
    const result = await openTarget(rt, {
      displayFile: named.displayFile,
      absFile: named.absFile,
      mutationFilePath,
      backupDir,
      preHash,
      // Read from the file that is actually mutated, which is what the
      // mutant is computed against. Under `worktree` that is the synced
      // copy rather than the original tree's file; the two are provably
      // the same bytes past the backup verification just below, which
      // hashes a copy of THIS file against `preHash`, taken from the
      // original.
      originalContent: fs.readFileSync(mutationFilePath, "utf8"),
    });
    if (!result.ok) {
      discardOpened();
      return refuse(
        "inconclusive",
        "backup_verification_failed",
        result.warning,
      );
    }
    opened.push({ named, target: result.target });
  }
  const targets = opened.map((entry) => entry.target);

  const hook =
    input.beforeBaseline === undefined
      ? { ok: true as const, logPaths: [] as string[] }
      : await input.beforeBaseline({ targets, rt });
  const stepLogPaths = [...setupLogPaths, ...hook.logPaths];
  if (!hook.ok) {
    discardOpened();
    return refuse("inconclusive", hook.reason, undefined, {
      logPaths: stepLogPaths,
      ...(hook.message === undefined
        ? {}
        : { messageAlreadyInWarnings: hook.message }),
    });
  }

  // A plan (more than one target possible) clears the restore slot here,
  // before the baseline runs: `openTarget` armed it once per target
  // above, so it currently points at whichever target was opened last.
  // Left armed, a signal mid-baseline would restore only that one
  // target and leave every other target as the baseline wrote it -- see
  // `armRestoreDuringBaseline`'s docblock. The single probe (default
  // `true`) keeps its released one-target contract unchanged.
  if (input.armRestoreDuringBaseline === false) {
    controller.setRestoreState(null);
  }

  // A baseline that will not go on to apply a mutant (a failing one, or
  // one whose own output shows no test actually ran) may still have
  // rewritten a target (a formatter, a codegen step) before it got
  // there: see `settleTargetsAfterNonMutatingBaseline` below.
  const gateTargets = opened.map((entry): BaselineGateTarget => ({
    subject: entry.named.subject,
    target: entry.target,
  }));

  // (2) baseline: unmutated, must exit 0. Once per run (I1). The checks
  // that decide whether a mutant may be measured against it are
  // `runBaselineGate` below, the one function a plan's further test
  // commands run their own baselines through as well.
  const gate = await runBaselineGate({
    command: { testCommand: input.testCommand, preCommand: input.preCommand },
    rt,
    passRegex: input.passRegex,
    requireBaselineEvidence: input.requireBaselineEvidence,
    warnings,
    targets: gateTargets,
    settleNonMutating: (rewroteLabel) =>
      settleTargetsAfterNonMutatingBaseline(
        gateTargets,
        warnings,
        rt.setRestoreState,
        rewroteLabel,
      ),
    discardTargets: discardOpened,
  });
  if (!gate.ok) {
    return refuse("inconclusive", gate.reason, gate.message, {
      logPaths: [...stepLogPaths, ...gate.logPaths],
      ...(gate.baseline !== undefined ? { baseline: gate.baseline } : {}),
      fromBaselineGate: true,
      baselineNotStarted: !gate.started,
      ...(gate.note !== undefined ? { note: gate.note } : {}),
    });
  }

  return {
    ok: true,
    run: {
      rt,
      targets,
      baseline: gate.baseline,
      baselineOutput: gate.baselineOutput,
      logPaths: stepLogPaths,
    },
  };
}

/** One target a baseline could have rewritten, named the way a warning
 * about it names it (`RunTargetInput.subject`). */
export interface BaselineGateTarget {
  subject: string;
  target: TargetSession;
}

export interface BaselineGateInput {
  /** The commands this baseline runs: `--pre`, then the test command. */
  command: PreAndTestCommand;
  /** The run's runtime: where and how the commands execute. Only its
   * exec fields are read; `command` above decides what runs. */
  rt: MutantRuntime;
  passRegex?: RegExp;
  requireBaselineEvidence?: RegExp;
  /** Every warning the gate produces is pushed here as it happens. */
  warnings: string[];
  /** The opened targets, re-hashed once the baseline passed: one the
   * baseline rewrote refuses `target_changed_during_baseline`. */
  targets: readonly BaselineGateTarget[];
  /** Called on every path where the baseline ran but will not go on to
   * apply a mutant (it failed, it was aborted, or its output shows no
   * test ran), before the warnings that path pushes: the caller decides
   * what becomes of each backup. */
  settleNonMutating: (rewroteLabel: string) => Promise<void>;
  /** Called on the paths that refuse without that settling (the
   * isolation directory could not be created, `--pre` failed, a target
   * changed during a passing baseline, an evidence miss on a passing
   * baseline). */
  discardTargets: () => void;
}

/** What `runBaselineGate` decided: the baseline mutants may be measured
 * against, or the refusal its own checks reached. A refusal's `message`
 * is NOT yet in `warnings` (the caller appends it, the way `refuse()`
 * does), `logPaths` names only the exec logs this gate produced beyond
 * the baseline test's own (the failing `--pre`'s), and `started` is
 * false only when neither `--pre` nor the test command could be started
 * (`pycache_isolation_failed`). */
export type BaselineGateOutcome =
  | { ok: true; baseline: ExecPhaseField; baselineOutput: BaselineOutput }
  | {
      ok: false;
      reason: RefusalReason;
      message?: string;
      /** The gate's own description of the refusal where no `message`
       * exists: carried as the refusal's text, never appended to
       * `warnings`, so a baseline that pushed several warnings is named
       * as the gate that refused, not by whichever warning came first. */
      note?: string;
      baseline?: ExecPhaseField;
      logPaths: string[];
      started: boolean;
    };

/**
 * Runs one baseline (`--pre`, then the test command, unmutated) and
 * decides whether mutants may be measured against it: the zero-tests
 * gate, the `--pass-regex` predicate and its 128 + N band warnings, the
 * `--require-baseline-evidence` gate, and the re-hash of every target the
 * baseline could have rewritten. `openRunSetup` runs a run's first
 * baseline through it, and a `--plan` whose mutants name more than one
 * test command runs each further command's own baseline through the very
 * same function, so the two cannot drift apart on any of these checks.
 *
 * What becomes of the targets' backups on a refusal is the caller's
 * (`settleNonMutating`, `discardTargets`): `openRunSetup` drops them,
 * since nothing follows, while a plan with further test commands keeps
 * them armed for the commands whose baselines did pass.
 */
export async function runBaselineGate(
  input: BaselineGateInput,
): Promise<BaselineGateOutcome> {
  const { rt, warnings } = input;
  const baselineStart = Date.now();
  const baselineRun = await runPreThenTest(
    input.command,
    rt.execEnv,
    rt.track,
    rt.pyCacheIsolation,
  );
  if (!baselineRun.ok && "isolationError" in baselineRun) {
    // Neither `--pre` nor the test command ran: nothing has mutated any
    // target yet (this fires before any mutant is applied), so there is
    // nothing to restore, only the backups already taken to discard.
    input.discardTargets();
    return {
      ok: false,
      reason: "pycache_isolation_failed",
      message: baselineRun.isolationError,
      logPaths: [],
      started: false,
    };
  }
  if (!baselineRun.ok) {
    noteIncompleteOutput(warnings, "baseline --pre", baselineRun.pre);
    // An aborted `--pre` (this run was signalled, or its caller aborted
    // it) never ran to a conclusion, so it is not a `--pre` that failed:
    // it is a run that was stopped.
    const preAborted = baselineRun.pre.aborted;
    if (preAborted) {
      // Nothing has mutated any target yet: ordering only, same as the
      // dry-run site in `prepareMutant`.
      await deferToHandlerIfActive(rt.crashHandlers, rt.exitOnSignal);
    }
    input.discardTargets();
    // A `--pre` that never reported an exit code of its own is named as
    // such: the plain form would read `--pre exited null`, as if `null`
    // were a status the command itself chose. The same two shapes the
    // baseline's own no-verdict handling below separates reach here too
    // -- this package's `--timeout`, and a kill from outside it -- and
    // are named apart, since `--pre` has no `timedOut` field of its own
    // in the envelope for a reader to tell them apart by.
    const preCapped = baselineRun.pre.logCapped;
    const preMessage = preAborted
      ? `--pre was aborted during the baseline run; see ${baselineRun.pre.logPath}`
      : preCapped
        ? `--pre passed ${logLimitPhrase(rt.execEnv.maxLogMiB)} during the baseline run and was cut; see ${baselineRun.pre.logPath}`
        : baselineRun.pre.exitCode === null
          ? baselineRun.pre.timedOut
            ? `--pre timed out during the baseline run, no exit code was reported; see ${baselineRun.pre.logPath}`
            : `--pre was terminated by a signal during the baseline run, no exit code was reported; see ${baselineRun.pre.logPath}`
          : `--pre exited ${baselineRun.pre.exitCode} during the baseline run; see ${baselineRun.pre.logPath}`;
    return {
      ok: false,
      reason: preAborted ? "aborted" : preCapped ? "log_cap" : "pre_failed",
      message: preMessage,
      logPaths: [baselineRun.pre.logPath],
      started: true,
    };
  }
  const baselineTest = baselineRun.test;
  noteIncompleteOutput(warnings, "baseline", baselineTest);
  const baseline: ExecPhaseField = {
    exitCode: baselineTest.exitCode,
    durationMs: Date.now() - baselineStart,
    logPath: baselineTest.logPath,
    timedOut: baselineTest.timedOut,
  };
  const baselineOutput = {
    stdoutTail: baselineTest.stdoutTail,
    stderrTail: baselineTest.stderrTail,
  };

  // A baseline cut at the log limit, before anything reads a verdict out
  // of its exit code or its output: it did not run to its own end, so it
  // is neither a red baseline nor a green one.
  if (!baselineTest.aborted && baselineTest.logCapped) {
    await input.settleNonMutating("the baseline run cut at the log limit");
    warnings.push(
      `the baseline run passed ${logLimitPhrase(rt.execEnv.maxLogMiB)} and was cut; nothing about the suite was measured; see ${baselineTest.logPath}`,
    );
    return {
      ok: false,
      reason: "log_cap",
      note: "the baseline run was cut at the log limit",
      baseline,
      logPaths: [],
      started: true,
    };
  }

  // The 128 + N band, on the FAIL direction: a kill that lands on the
  // test process while its `sh -c` wrapper SURVIVES arrives as an
  // ordinary non-zero exit code, distinct from the no-verdict shape
  // `wasSignalKilled` further below catches. Scoped to a baseline that
  // reported a real exit code of its own (`reportedNoVerdict` excludes
  // it otherwise), computed once here -- ahead of EVERY baseline-side
  // early return below, the zero-tests gate included -- because a band
  // code says the same thing regardless of which reason ends up being
  // returned: nothing about that refusal disproves a run that was cut
  // short. `pushBaselineFailBandWarning` is called at each such return
  // site with the reason that site actually returns (interpolated the
  // way `step.ts` names its final verdict on the mutant side), so the
  // warning always names the truth about the result it precedes,
  // rather than a hard-coded `baseline_failed` that a different path
  // (the evidence gate, the zero-tests gate) would carry falsely. Never
  // fires on a baseline that goes on to pass: the PASS direction,
  // further down, has its own wording for a band code alongside a
  // regex match.
  const baselineFailSignalCode =
    !baselineTest.aborted && !reportedNoVerdict(baselineTest)
      ? signalNumberFromExitCode(baselineTest.exitCode)
      : undefined;
  const pushBaselineFailBandWarning = (reason: string): void => {
    if (baselineFailSignalCode !== undefined) {
      warnings.push(
        `the baseline run exited with ${String(baselineTest.exitCode)}, the code a shell reports for a process killed by signal ${String(baselineFailSignalCode)}; the ${reason} verdict may rest on a run that was cut short; see ${baselineTest.logPath}`,
      );
    }
  };

  // Zero-tests-executed detection: checked BEFORE the exit-code branch
  // below, on both an exit-0 and a non-zero baseline (vitest exits 1 on
  // "No test files found" but 0 on an all-skipped/`-t`-matched-nothing
  // run; a caller cannot tell the two apart from the exit code alone).
  // Skipped for an aborted baseline and for one that reported no
  // verdict of its own at all (`reportedNoVerdict`: this package's own
  // `--timeout`, or a kill from outside it): none of the three learned
  // anything real about the suite, so none may be reclassified by what
  // happens to sit in a truncated, cut-short tail -- a signal-killed
  // baseline whose cut tail happens to end on a zero-count summary line
  // is a baseline that never finished, reported as such, not one whose
  // suite "executed nothing". The same guard the evidence gate below
  // carries, for the same reason.
  if (!baselineTest.aborted && !reportedNoVerdict(baselineTest)) {
    const zeroTestsEvidence = detectKnownZeroTestsEvidence(
      baselineOutput.stdoutTail,
      baselineOutput.stderrTail,
      // The baseline's own truncation flags (`exec.ts`): the go
      // reading is the one reading that rests on a line being ABSENT
      // (any package line without go's marker vetoes it), so a
      // truncated tail -- whose missing lines may include exactly the
      // package line that ran -- must never fire it (see the
      // `tailsTruncated` gate in zero-tests.ts). The other detectors
      // read a PRESENT summary line and are unaffected by the flag.
      baselineTest.stdoutTruncated || baselineTest.stderrTruncated,
    );
    if (zeroTestsEvidence.detected) {
      await input.settleNonMutating("the baseline run");
      // `ambiguous` is only ever set on the phpunit branch
      // (`zero-tests.ts`): a phpunit output whose own zero-tests reading
      // is `"ambiguous"` (an unreadable result, or a tally that needs a
      // version banner the output does not carry) is refused with its
      // own dedicated reason instead of `"no_tests_executed"`, which
      // stays for what it always meant -- an explicit statement that
      // nothing ran -- so a reader of `reason` is never told an
      // unreadable run "executed nothing" when the output never said
      // that at all.
      const reason: RefusalReason = zeroTestsEvidence.ambiguous
        ? "zero_tests_ambiguous"
        : "no_tests_executed";
      pushBaselineFailBandWarning(reason);
      warnings.push(
        zeroTestsEvidence.ambiguous
          ? `the baseline run's own output cannot be read for whether any test executed at all (${zeroTestsEvidence.via}); see ${baselineTest.logPath}`
          : `the baseline run's own output shows no test was actually executed (${zeroTestsEvidence.via}); see ${baselineTest.logPath}`,
      );
      return { ok: false, reason, baseline, logPaths: [], started: true };
    }
  }

  // `--pass-regex`/`passWhen.regex`: once given, it is the baseline's
  // verdict in place of its exit code -- "passed" is the regex matching
  // the baseline's own combined stdout+stderr, "failed" is the regex
  // absent, whatever the exit code says. Checked only on a baseline that
  // was not aborted: an aborted run answered nothing about the test, so
  // its own (non-)output must never be read as a pass or a fail either.
  const baselineCombinedOutput = combinedOutput(
    baselineOutput.stdoutTail,
    baselineOutput.stderrTail,
  );
  const baselinePassRegexMatched =
    input.passRegex !== undefined &&
    input.passRegex.test(baselineCombinedOutput);
  // A baseline that never reported an exit code of its own is a failed
  // baseline regardless of what its (necessarily incomplete) output
  // looks like. Two shapes reach that state, both carried by
  // `reportedNoVerdict` (`exec.ts`): this package's own `--timeout`
  // killed the run (`timedOut: true`), or a kill from outside this
  // probe reached the run's own process-group leader, which `exec.ts`
  // reports as `exitCode: null` with `timedOut: false`. The old
  // `exitCode !== 0` form carried BOTH implicitly, since a killed
  // child's `exitCode` is `null`, itself `!== 0`. `--pass-regex`
  // replaces that whole right-hand side with a text match that has no
  // such fallback -- a runner that prints a matching line and is then
  // killed (or hangs before ever reaching its own teardown) matches the
  // pattern despite having produced no real verdict at all -- so the
  // no-verdict shapes must be their OWN disjunct here, rather than
  // folded into the pass-regex/exit-code branch that no longer carries
  // them. Their order against the predicate disjunct is not
  // load-bearing; that both are present is.
  const baselineFailed =
    !baselineTest.aborted &&
    (reportedNoVerdict(baselineTest) ||
      (input.passRegex !== undefined
        ? !baselinePassRegexMatched
        : baselineTest.exitCode !== 0));

  if (baselineFailed || baselineTest.aborted) {
    if (baselineTest.aborted) {
      // If the handler is active it may already have restored a target
      // (a no-op copy of still-original content, since nothing has
      // mutated one at this phase); wait for that before re-hashing
      // below, so the re-hash reads settled content.
      await deferToHandlerIfActive(rt.crashHandlers, rt.exitOnSignal);
    }

    // The evidence gate is checked ahead of the pass-regex verdict (see
    // docs/probe.md's `--pass-regex`/`--require-baseline-evidence`
    // interaction paragraph): when this baseline would otherwise refuse
    // `baseline_failed` because `--pass-regex` did not match, a
    // `--require-baseline-evidence` miss on the same (non-aborted)
    // baseline is the more informative reason -- nothing proves tests
    // ran at all -- so it wins over the pass-regex miss instead of
    // being masked by it. Scoped to a baseline that reported an exit
    // code of its own: a run that timed out or was killed by a signal
    // failed for a reason its own truncated, cut-short tail cannot
    // explain, so reclassifying it by what that tail happens to
    // contain would report `baseline_evidence_not_matched` for a
    // baseline whose real finding is that it never finished -- it
    // stays `baseline_failed`.
    if (
      !baselineTest.aborted &&
      !reportedNoVerdict(baselineTest) &&
      input.passRegex !== undefined &&
      input.requireBaselineEvidence !== undefined &&
      !input.requireBaselineEvidence.test(baselineCombinedOutput)
    ) {
      await input.settleNonMutating("the failing baseline run");
      pushBaselineFailBandWarning("baseline_evidence_not_matched");
      warnings.push(
        `--require-baseline-evidence (${input.requireBaselineEvidence.source}) did not match the baseline output${truncationNote("baseline", baselineTest.stdoutTruncated, baselineTest.stderrTruncated)}; see ${baselineTest.logPath}`,
      );
      return {
        ok: false,
        reason: "baseline_evidence_not_matched",
        note: "the baseline output did not match --require-baseline-evidence",
        baseline,
        logPaths: [],
        started: true,
      };
    }

    await input.settleNonMutating("the failing baseline run");
    pushBaselineFailBandWarning("baseline_failed");
    // A baseline killed by a signal without ever reporting an exit code
    // of its own (a `kill` reaching the run's process-group leader, an
    // OOM killer picking that leader, a CI cancel): named explicitly,
    // because `baseline_failed` alone reads as "the suite ran and was
    // red", and because `baseline.exitCode` is `null` there -- a value
    // no "exited non-zero" prose can honestly describe. A timeout is
    // excluded (`wasSignalKilled`, not `reportedNoVerdict`): this
    // package's own `--timeout` already reports itself through
    // `baseline.timedOut`.
    if (!baselineTest.aborted && wasSignalKilled(baselineTest)) {
      warnings.push(
        `the baseline run was terminated by a signal, no exit code was reported; nothing about the suite was measured; see ${baselineTest.logPath}`,
      );
    }
    // A `--pass-regex` miss (reached here means the baseline is not
    // aborted, so this fires only when `baselineFailed` is true BECAUSE
    // the pattern did not match, never merely because the baseline timed
    // out or was killed by a signal despite a match --
    // `!baselinePassRegexMatched` excludes those cases explicitly):
    // named explicitly, the same as a `--require-baseline-evidence`
    // miss is, so a caller reading `warnings` sees which pattern was
    // checked and against what, rather than only the bare
    // `baseline_failed` reason.
    if (
      !baselineTest.aborted &&
      input.passRegex !== undefined &&
      !baselinePassRegexMatched
    ) {
      warnings.push(
        `--pass-regex (${input.passRegex.source}) did not match the baseline output${truncationNote("baseline", baselineTest.stdoutTruncated, baselineTest.stderrTruncated)}; see ${baselineTest.logPath}`,
      );
    }
    // An aborted baseline is not a red baseline: nothing about the test
    // was learned, the run was stopped. Reported apart from a baseline
    // that genuinely failed, so a caller cannot read a cancelled run as
    // a broken test suite.
    if (baselineTest.aborted) {
      warnings.push(
        `the baseline run was aborted; see ${baselineTest.logPath}`,
      );
    }
    return {
      ok: false,
      reason: baselineTest.aborted ? "aborted" : "baseline_failed",
      note: baselineTest.aborted
        ? "the baseline run was aborted"
        : "the baseline run did not pass",
      baseline,
      logPaths: [],
      started: true,
    };
  }

  // A baseline the regex passed despite a non-zero exit code: named
  // explicitly (deprecation-notice noise -- phpunit 9.6 on a green suite,
  // the motivating case -- is the expected shape here), so a reader of
  // `warnings` sees why a red exit code was still treated as a pass.
  // `baselineTest.exitCode` is a real number by the time this line runs:
  // an aborted, a timed-out, and a signal-killed baseline all returned
  // above (the first two and the `reportedNoVerdict` disjunct of
  // `baselineFailed`), so this warning can never frame a `null` -- a
  // process that never reported an exit code at all, neither zero nor
  // non-zero -- as "a non-zero exit code (null)"; that case gets the
  // signal warning above and the `baseline_failed` refusal instead.
  //
  // One band of those real numbers gets its own wording: 128 + N, what a
  // shell reports for a child killed by signal N. A kill that lands on
  // the test process while the `sh -c` wrapper around it SURVIVES (the
  // OOM killer picking the memory hog rather than the group leader is
  // the everyday shape) never reaches the no-verdict handling above --
  // the wrapper exits normally, with a perfectly ordinary non-zero code
  // -- so a matching partial output printed before the kill still reads
  // as a pass here. The verdict is not second-guessed (nothing in this
  // package can tell that code apart from a runner exiting `137` of its
  // own accord, and `--pass-regex` means "ignore the exit code" by
  // construction), but a reader is told, since "the suite may have been
  // cut short" is a different thing to check than deprecation noise.
  // Shared with `verify`'s own per-check warning through
  // `nonZeroPassWarning` (`src/pass-regex.ts`) so the wording cannot
  // drift between the two; this call passes the exact
  // subject/exit-subject strings the pre-existing text above used, so
  // the text this produces is byte-identical to before the lift.
  if (input.passRegex !== undefined && baselineTest.exitCode !== 0) {
    warnings.push(
      nonZeroPassWarning({
        prefix: "",
        outputSubject: "the baseline output",
        exitSubject: "the baseline run",
        pattern: input.passRegex.source,
        exitCode: baselineTest.exitCode,
        logPath: baselineTest.logPath,
      }),
    );
  }

  // The baseline run (the `--pre`/`-t` commands themselves, not this
  // package) is the only thing that has touched the filesystem since the
  // backups were taken and verified above: re-hash each target and, if
  // one no longer matches its `preHash`, a formatter/codegen/build step
  // run as part of the baseline rewrote it. Stopping here (before any
  // mutation or marker exists) leaves that rewrite exactly as the
  // baseline left it -- restoring from the backup would instead throw
  // away a legitimate write this run never made, and the backup goes
  // with it, since no mutant will be applied against it at all.
  const changed = await firstTargetChangedSinceBackup(input.targets);
  if (changed !== undefined) {
    input.discardTargets();
    return {
      ok: false,
      reason: "target_changed_during_baseline",
      message: targetChangedDuringBaselineMessage(changed.subject),
      baseline,
      logPaths: [],
      started: true,
    };
  }

  // Opt-in safety net for a test runner neither built-in zero-tests
  // detector recognizes: when given, the baseline's own output must
  // match `--require-baseline-evidence` before this run may go on to
  // apply a mutant, whatever the exit code said.
  if (input.requireBaselineEvidence !== undefined) {
    if (!input.requireBaselineEvidence.test(baselineCombinedOutput)) {
      input.discardTargets();
      // Both this check and the zero-tests detectors above only ever see
      // the CAPTURED tail (`exec.ts`'s `TAIL_LINES`/`TAIL_CHARS` bound),
      // never the command's full output: a pattern that matched earlier
      // output now scrolled out of the tail reads as a plain miss unless
      // the warning says so, so a caller does not chase a pattern fix
      // for output truncation instead.
      warnings.push(
        `--require-baseline-evidence (${input.requireBaselineEvidence.source}) did not match the baseline output${truncationNote("baseline", baselineTest.stdoutTruncated, baselineTest.stderrTruncated)}; see ${baselineTest.logPath}`,
      );
      return {
        ok: false,
        reason: "baseline_evidence_not_matched",
        note: "the baseline output did not match --require-baseline-evidence",
        baseline,
        logPaths: [],
        started: true,
      };
    }
  }

  return {
    ok: true,
    baseline,
    baselineOutput: {
      stdoutTail: baselineOutput.stdoutTail,
      stderrTail: baselineOutput.stderrTail,
      stdoutTruncated: baselineTest.stdoutTruncated,
      stderrTruncated: baselineTest.stderrTruncated,
      requireBaselineEvidenceMatched:
        input.requireBaselineEvidence !== undefined,
    },
  };
}

/** The first target whose content no longer hashes to what its backup
 * holds, or `undefined` when every target is still at its pre-baseline
 * content: what the post-baseline re-hash reads. */
export async function firstTargetChangedSinceBackup(
  targets: readonly BaselineGateTarget[],
): Promise<BaselineGateTarget | undefined> {
  for (const entry of targets) {
    const postBaselineHash = await sha256File(
      entry.target.mutationFilePath,
    ).catch(() => undefined);
    if (postBaselineHash !== entry.target.preHash) return entry;
  }
  return undefined;
}

/** The warning a `target_changed_during_baseline` refusal carries. */
export function targetChangedDuringBaselineMessage(subject: string): string {
  return `${subject} changed during the baseline run (before any mutation was applied); the target is left as the baseline run wrote it, not restored`;
}

/**
 * Decides each backup's fate after a baseline that will not go on to
 * apply a mutant (a failing one, or one whose own output shows no test
 * actually ran): it may still have rewritten a target (a formatter, a
 * codegen step) before it got there, so each target is re-hashed before
 * deciding. Discarding one silently would throw away the only copy of
 * that target's pre-baseline content, so a backup whose target the
 * baseline itself rewrote is kept (and named in a warning), since there
 * is nothing to restore and that write is not this probe's own; every
 * other backup is dropped. Always clears the in-flight restore slot: no
 * mutation follows down either path.
 */
export async function settleTargetsAfterNonMutatingBaseline(
  targets: readonly BaselineGateTarget[],
  warnings: string[],
  setRestoreState: MutantRuntime["setRestoreState"],
  rewroteLabel: string,
): Promise<void> {
  for (const entry of targets) {
    const postHash = await sha256File(entry.target.mutationFilePath).catch(
      () => undefined,
    );
    if (postHash === entry.target.preHash) {
      entry.target.discardBackup();
    } else {
      warnings.push(
        `${rewroteLabel} also rewrote ${entry.subject}; the target is left as the baseline wrote it (not restored), and its pre-baseline content is kept at ${entry.target.session.backupPath}`,
      );
    }
  }
  setRestoreState(null);
}
