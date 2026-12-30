import fs from "node:fs";
import { sha256File } from "../hash.js";
import { removeMarkerFor, writeMarker } from "../lock.js";
import {
  combinedOutput,
  reportedNoVerdict,
  signalNumberFromExitCode,
  wasSignalKilled,
  type ExecResult,
} from "../exec.js";
import { truncationNote } from "../pass-regex.js";
import {
  applyPatchForReal,
  computeMutant,
  DELETED_FILE_HASH,
  formatMutantSummary,
  formatVerifiedAppliedVia,
  type MutantComputed,
  type MutantForm,
  type MutantSpec,
} from "./mutant.js";
import {
  deferToHandlerIfActive,
  logLimitPhrase,
  noteIncompleteOutput,
  redactEnvOverrides,
  restoreAndVerify,
  backupLocationClause,
  restoreFailedRebuildClause,
  runPreThenTest,
  startRunArgvTracked,
  type BaselineOutput,
  type ExpectVerdict,
  type MutantField,
  type MutantRuntime,
  type MutationProbeField,
  type TargetSession,
  type TestPhaseField,
} from "./session.js";
import {
  detectKnownZeroTestsEvidence,
  hasKnownTestSummary,
} from "./zero-tests.js";
import {
  readBuildFailure,
  skipCauseLabel,
  skipWarning,
} from "./build-failure.js";

/**
 * The per-mutant step of the probe pipeline: `prepareMutant` (compute a
 * mutant without touching the real target) and `runMutantAttempt` (apply
 * it, run `--pre`/`-t`, restore, verify, classify). Both build on
 * `session.ts`'s run-controller layer (`MutantRuntime`, `TargetSession`,
 * `restoreAndVerify`, the tracked-run helpers); neither imports
 * `setup.ts` or `index.ts` (see `index.ts`'s own docblock for the
 * module's import direction).
 */

/** Above this many bytes, the mutant run's full on-disk log (`test.logPath`)
 * is skipped rather than read into memory for the truncated-tail
 * `--pass-regex` correction below. The captured tail is short, so that
 * read runs on most truncated misses of a real suite, and a plan can run
 * thousands of mutants: the bound caps the per-mutant memory and regex
 * cost. Skipping keeps the existing caveat (the miss stays unresolved,
 * never silently read as an unambiguous kill) exactly as if the log
 * could not be read at all; the bound is not a verdict of its own. */
const FULL_LOG_READ_BOUND_BYTES = 2 * 1024 * 1024;

/** One mutant of a run: exactly one form plus the verdict it is expected
 * to produce. `expect` is per mutant, so a plan can mix a mutant that
 * must break the test with one that must not. */
export interface MutantStepSpec {
  form: MutantForm;
  line?: number;
  replaceText?: string;
  matchText?: string;
  withText?: string;
  patchPath?: string;
  expect: ExpectVerdict;
  /** Whether a failing mutant run is checked for a build failure
   * (`build-failure.ts`). `false` is the opt-out for a test command that
   * IS a compiler or type check, whose diagnostics are the kill; absent
   * means on. */
  buildDetect?: boolean;
}

export type PreparedMutant =
  | {
      ok: true;
      computed: MutantComputed;
      mutant: MutantField;
      mutantSummary: string;
      verifiedAppliedVia: string;
      logPaths: string[];
    }
  | {
      ok: false;
      reason: "mutant_not_applicable" | "git_apply_timeout" | "aborted";
      /** See `MutantNotApplicable.lineContent`. */
      lineContent?: string;
      /** The refusal's own message (`MutantNotApplicable.reason`), the
       * one this branch already pushed into `warnings`: carried so the
       * dry-run refusal of `index.ts`'s single probe can set
       * `ProbeResult.refusal` to it without appending it a second
       * time. Absent exactly when nothing was pushed. */
      message?: string;
      logPaths: string[];
    };

/**
 * The mutant-side `--pre` warning for a command that reported its own
 * non-zero exit code. Only reached after the SAME `--pre` passed against
 * the unmutated baseline, so a failure here means the mutant itself does
 * not build: the warning says so, quotes a few lines of the captured
 * `--pre` output: its first lines, or its last lines when the output was
 * longer than the captured tail (the compiler error the caller has to
 * rewrite against), and points at the log.
 */
function mutantBuildFailedMessage(
  pre: Pick<
    ExecResult,
    | "exitCode"
    | "stdoutTail"
    | "stderrTail"
    | "stdoutTruncated"
    | "stderrTruncated"
    | "logPath"
  >,
): string {
  const truncated = pre.stdoutTruncated || pre.stderrTruncated;
  const lines = combinedOutput(pre.stdoutTail, pre.stderrTail)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  // A truncated tail starts mid-output; compilers print the error and their
  // summary last, so the end of the captured tail is the useful part.
  const picked = (truncated ? lines.slice(-5) : lines.slice(0, 5)).map(
    (line) => (line.length > 200 ? `${line.slice(0, 200)}...` : line),
  );
  const label = truncated
    ? "last lines of the captured --pre output (the output was longer than the captured tail)"
    : "first lines of the --pre output";
  const base = `--pre exited ${pre.exitCode} during the mutant run after passing on the baseline: the mutant does not build. Rewrite it as a change that still compiles (see "Mutants that do not compile" in docs/probe.md); see ${pre.logPath}`;
  return picked.length > 0 ? `${base}; ${label}: ${picked.join(" | ")}` : base;
}

/**
 * Step 1 of a mutant: compute what it would do WITHOUT touching the real
 * target (pure string work for `replace`/`match`, a `git apply` dry run
 * against a scratch copy for `patch`), and derive the evidence strings
 * from what that comparison actually found.
 *
 * `computed.line` -- never the caller's `-n` -- is what every piece of
 * reported evidence uses, so the line number and the `before` content
 * quoted beside it always come from the same comparison and can never
 * name different lines.
 */
export async function prepareMutant(
  rt: MutantRuntime,
  target: TargetSession,
  spec: MutantStepSpec,
  warnings: string[],
): Promise<PreparedMutant> {
  const mutantSpec: MutantSpec = {
    form: spec.form,
    file: target.displayFile,
    // `undefined` only ever reaches here for the `patch` form, which
    // ignores it; every other form was refused by the caller without one.
    line: spec.line,
    replaceText: spec.replaceText,
    matchText: spec.matchText,
    withText: spec.withText,
    patchPath: spec.patchPath,
  };
  // The dry run's own `git apply` calls get the same controller the
  // `--pre`/`-t` commands do, and are tracked the same way: a signal
  // landing while one of them is running kills it and the handler waits
  // for it to settle, rather than letting an interrupted apply finish
  // writing after this process has moved on.
  const started = startRunArgvTracked(
    computeMutant(mutantSpec, {
      root: rt.root,
      logDir: rt.logDir,
      originalContent: target.originalContent,
      signal: rt.signal,
      timeoutMs: rt.gitApplyTimeoutMs,
    }),
  );
  const computed = await rt.track(started.result, started.closed);
  if (!computed.applicable) {
    if (computed.reasonCode === "aborted") {
      // Ordering only: nothing has mutated the target yet at this phase,
      // so there is nothing for a deferred restore's outcome to change
      // here; this just keeps the caller from returning (or, in CLI
      // mode, ever returning) while the handler is still doing its own
      // (harmless, no-op) restore and lock release.
      await deferToHandlerIfActive(rt.crashHandlers, rt.exitOnSignal);
    }
    if (computed.reason) warnings.push(computed.reason);
    return {
      ok: false,
      reason: computed.reasonCode ?? "mutant_not_applicable",
      ...(computed.lineContent !== undefined
        ? { lineContent: computed.lineContent }
        : {}),
      ...(computed.reason ? { message: computed.reason } : {}),
      logPaths: computed.logPaths,
    };
  }
  // An `-n` passed with `-p` anyway is neither used nor silently
  // swallowed: when it names a different line, both numbers go into a
  // warning, so a caller who expected the probe to target their line
  // finds out rather than reading their own number back from the result.
  if (
    spec.form === "patch" &&
    spec.line !== undefined &&
    spec.line !== computed.line
  ) {
    warnings.push(
      `-n ${String(spec.line)} differs from the patch's first changed line ` +
        `${String(computed.line)}; mutant.line reports ${String(computed.line)}`,
    );
  }
  // A multi-line patch whose applied-diff excerpt could not be computed
  // (or had to be refused) surfaces here rather than leaving `diff`
  // silently missing with no trace of why.
  if (computed.diffWarning !== undefined) {
    warnings.push(computed.diffWarning);
  }
  return {
    ok: true,
    computed,
    mutant: {
      file: target.displayFile,
      line: computed.line,
      before: computed.before,
      after: computed.after,
      form: spec.form,
      ...(computed.diff !== undefined ? { diff: computed.diff } : {}),
      ...(computed.deleted ? { deleted: true } : {}),
    },
    mutantSummary: formatMutantSummary(
      target.displayFile,
      computed.line,
      computed.before,
      computed.after,
      computed.diff,
      false,
      computed.deleted,
    ),
    verifiedAppliedVia: formatVerifiedAppliedVia(
      target.displayFile,
      computed.line,
      computed.before,
      computed.after,
      computed.diff,
      false,
      computed.deleted,
    ),
    logPaths: computed.logPaths,
  };
}

/** What one mutant attempt produced, without the fields that belong to
 * the run rather than to the mutant (`baseline`, `isolation`): the
 * caller folds those in. `restoreFailed` and `aborted` are what a plan
 * reads to decide that nothing further may be applied. */
export interface MutantAttemptOutcome {
  status: "killed" | "survived" | "inconclusive";
  reason?: string;
  mutant?: MutantField;
  mutation_probe?: MutationProbeField;
  test?: TestPhaseField;
  logPaths: string[];
  restoreFailed: boolean;
  aborted: boolean;
  /** Whether the mutant's own `--pre`/test phase ever ran against a
   * genuinely mutated tree, i.e. whether a rebuild after this outcome
   * has anything to fix. `false` only for the one early exit where the
   * real (non-dry-run) apply itself never went through (`mutant_not_applicable`,
   * `git_apply_timeout`, or an `aborted` real `git apply` -- `step.ts`'s
   * own real-apply branch above the hash check): the mutant's `--pre`
   * never ran in that branch, so the working tree's build output cannot
   * have gone stale. `true` (the default, omitted everywhere else) once
   * the real apply's hash is verified: from there on the mutant's own
   * `--pre`/test did run against mutated content, including every later
   * abort (`runFinalRebuild`'s whole point is to still rebuild after
   * those). */
  applied?: boolean;
}

/**
 * Steps 3 to 7 of one mutant, on a target whose backup is already taken
 * and verified and whose baseline has already passed: write the in-flight
 * marker, apply, verify the applied hash, run `--pre`/`-t`, restore,
 * verify the restore by hash, classify.
 *
 * Every exit from this function has already restored the target (or
 * reports `restore_failed` saying it could not): a caller may apply a
 * further mutant only after an outcome whose `restoreFailed` is false.
 */
export async function runMutantAttempt(
  rt: MutantRuntime,
  target: TargetSession,
  spec: MutantStepSpec,
  prepared: {
    computed: MutantComputed;
    mutant: MutantField;
    mutantSummary: string;
    verifiedAppliedVia: string;
    logPaths: string[];
  },
  warnings: string[],
  /** The same baseline run `setup.ts` already checked for zero-tests
   * evidence, carried through so the classify step below can compare a
   * "survived"-shaped mutant run against it: the generic byte-identical
   * fallback (`zero-tests.ts`'s `hasKnownTestSummary`) a suite neither
   * built-in detector recognizes needs both sides to decide anything. */
  baselineOutput: BaselineOutput,
): Promise<MutantAttemptOutcome> {
  const { computed, mutant, mutantSummary, verifiedAppliedVia } = prepared;
  const logPaths = prepared.logPaths;
  const inconclusiveProbe = (
    restoredVerified: boolean,
  ): MutationProbeField => ({
    mutant: mutantSummary,
    verified_applied_via: verifiedAppliedVia,
    result: "inconclusive",
    restored_verified: restoredVerified,
  });
  const restoreFailedOutcome = (
    extraLogPaths: string[] = [],
    test?: TestPhaseField,
  ): MutantAttemptOutcome => {
    warnings.push(
      `restore failed; ${backupLocationClause(target.session.backupPath)}` +
        restoreFailedRebuildClause(rt),
    );
    return {
      status: "inconclusive",
      reason: "restore_failed",
      mutant,
      mutation_probe: inconclusiveProbe(false),
      ...(test ? { test } : {}),
      logPaths: [...logPaths, ...extraLogPaths],
      restoreFailed: true,
      aborted: false,
    };
  };
  /**
   * `target.restoreOnce`, plus the drain of whatever modes that restore
   * could not put back (`InplaceSession.takeRestoreWarnings`). Those are
   * observations about the target's -- or a recreated parent
   * directory's -- permission bits, never restore failures: the content
   * is already back and is what `restored_verified` attests by hash, so
   * they belong in this mutant's own `warnings` beside every other
   * observation about the run, and never in its verdict. Every restore
   * this function performs goes through here (or, for the one direct
   * `restoreAndVerify` below, drains the same way), so no path can
   * quietly swallow one.
   */
  const restoreOnceReportingModes = async (
    aborted: boolean,
  ): Promise<{ ok: boolean; verified: boolean }> => {
    const outcome = await target.restoreOnce(aborted);
    warnings.push(...target.session.takeRestoreWarnings());
    return outcome;
  };

  // The signal handler must own THIS mutant's restore state from the
  // moment the file is about to change until the restore is verified;
  // for the single probe this re-arms the same state `openTarget`
  // already set, for a plan it hands the handler mutant N's state in
  // place of mutant N-1's.
  rt.setRestoreState({
    restore: target.session.restore,
    targetPath: target.session.targetPath,
    markerKey: target.absFile,
    backupPath: target.session.backupPath,
    preHash: target.preHash,
  });

  // (3) marker, apply, verify the hash changed. The in-flight marker is
  // `inplace`-only: it exists to let the next invocation recover the
  // ORIGINAL tree from a SIGKILL/crash mid-mutation, and a `worktree`
  // probe never mutates the original tree at all (the repository-keyed
  // worktree marker covers the worktree's own leftover-on-crash case
  // instead).
  if (rt.effectiveIsolation === "inplace") {
    writeMarker(target.absFile, {
      targetPath: target.displayFile,
      backupPath: target.session.backupPath,
      targetMode: target.session.targetMode,
      preHash: target.preHash,
      mutatedHash: computed.mutatedHash,
      pid: process.pid,
      timestamp: new Date().toISOString(),
    });
  }

  if (spec.form === "patch") {
    // The one `git apply` that writes to the real target, and the only
    // command that runs while the in-flight marker is up: it gets the
    // signal controller too, so a SIGINT/SIGTERM kills it and the
    // handler waits for it to settle before restoring. Without that, an
    // interrupted apply outlives this process and lands on the target
    // after the restore, with the marker already gone.
    const applyStarted = startRunArgvTracked(
      applyPatchForReal(spec.patchPath ?? "", rt.applyRoot, rt.logDir, {
        signal: rt.signal,
        timeoutMs: rt.gitApplyTimeoutMs,
      }),
    );
    const applyResult = await rt.track(
      applyStarted.result,
      applyStarted.closed,
    );
    if (applyResult.exitCode !== 0) {
      const { ok, verified } = await restoreOnceReportingModes(
        applyResult.aborted,
      );
      if (!ok || !verified) {
        return restoreFailedOutcome([applyResult.logPath]);
      }
      // A `git apply` killed by its own bound, or by this probe's signal
      // handler, never said anything about the patch: it is reported
      // under its own reason rather than as a patch that does not apply,
      // so a probe that was stopped is not read as a verdict about the
      // mutant.
      warnings.push(
        applyResult.timedOut
          ? `git apply against the real target hit its ${rt.gitApplyTimeoutMs}ms timeout and was killed; see ${applyResult.logPath}`
          : applyResult.aborted
            ? `git apply against the real target was aborted and killed; see ${applyResult.logPath}`
            : `git apply failed against the real target after the dry run succeeded; see ${applyResult.logPath}`,
      );
      return {
        status: "inconclusive",
        reason: applyResult.timedOut
          ? "git_apply_timeout"
          : applyResult.aborted
            ? "aborted"
            : "mutant_not_applicable",
        logPaths: [...logPaths, applyResult.logPath],
        restoreFailed: false,
        aborted: applyResult.aborted,
        applied: false,
      };
    }
  } else {
    fs.writeFileSync(target.mutationFilePath, computed.newContent);
  }

  // A deletion patch's real `git apply` above (the `spec.form ===
  // "patch"` branch) removes `target.mutationFilePath` outright, so
  // there is no file left to hash the normal way: `computed.deleted`
  // says the dry run predicted exactly that, and the real target's
  // current absence is compared against it via the same
  // `DELETED_FILE_HASH` sentinel `computePatch` put in
  // `computed.mutatedHash`, rather than calling `sha256File` on a path
  // that is not there. A target that is, unexpectedly, still present
  // after a deletion patch hashes to its real (non-sentinel) content
  // instead, which the mismatch check below already treats as
  // `apply_hash_mismatch` -- no separate handling needed for that case.
  const afterApplyHash = computed.deleted
    ? fs.existsSync(target.mutationFilePath)
      ? await sha256File(target.mutationFilePath)
      : DELETED_FILE_HASH
    : await sha256File(target.mutationFilePath);
  if (
    afterApplyHash === target.preHash ||
    afterApplyHash !== computed.mutatedHash
  ) {
    const { ok, verified } = await restoreAndVerify(
      target.session,
      target.preHash,
    );
    // The same drain `restoreOnceReportingModes` does for every other
    // restore in this function; this one path arms and clears the
    // restore state by hand rather than going through `restoreOnce`.
    warnings.push(...target.session.takeRestoreWarnings());
    rt.setRestoreState(null);
    if (verified) removeMarkerFor(target.absFile);
    if (!ok || !verified) return restoreFailedOutcome();
    // The restore above succeeded and verified, so this is a structured
    // "cannot conclude" for the caller, not an exception: throwing here
    // would surface through the CLI as `status: "error"` under an
    // unknown command, losing both the reason and the `mutation_probe`
    // evidence that the target really is back at its pre-mutation
    // content.
    warnings.push(
      `the applied mutant's hash does not match what the dry run predicted for ${target.displayFile} (expected ${computed.mutatedHash}, got ${afterApplyHash}); the target was restored and the restore verified`,
    );
    return {
      status: "inconclusive",
      reason: "apply_hash_mismatch",
      mutant,
      mutation_probe: inconclusiveProbe(verified),
      logPaths,
      restoreFailed: false,
      aborted: false,
    };
  }

  // (4) --pre then -t, mutated.
  const mutantRun = await runPreThenTest(
    { preCommand: rt.preCommand, testCommand: rt.testCommand },
    rt.execEnv,
    rt.track,
    rt.pyCacheIsolation,
  );
  if (!mutantRun.ok && "isolationError" in mutantRun) {
    // The mutant is already on disk at this point (the hash checks
    // above passed): restored the same way every other mutant-phase
    // no-verdict outcome is, before reporting anything. The restore
    // reads the run's own abort state rather than a hardcoded `false`,
    // for the same reason the three sibling restore sites pass their
    // phase's `aborted` flag (the real apply's above, the mutant
    // `--pre`'s and the mutant test's below): all four read the SAME
    // `AbortSignal` (`rt.signal` is `rt.execEnv.signal`, which is what
    // `run.ts`/`exec.ts` set their own `aborted` from), and a restore
    // that runs while the signal handler is handling must defer to the
    // handler instead of racing it with a second write
    // (`restoreOnce`/`deferToHandlerIfActive`). Nothing here has an
    // `aborted` field of its own to read: this branch is reached
    // because the isolation SETUP failed, before the invocation's own
    // child was spawned, so there is no child result and no in-flight
    // child a signal could have interrupted -- only the signal's own
    // state, which is what this passes. The OUTCOME's own `aborted`
    // field below stays `false` regardless: this reason is about the
    // isolation setup, not about a signal, and a plan that must stop
    // because one arrived stops either way (its terminal check reads
    // `crashHandlers.isHandling()` alongside `outcome.aborted`).
    const { ok, verified } = await restoreOnceReportingModes(rt.signal.aborted);
    if (!ok || !verified) return restoreFailedOutcome();
    warnings.push(
      `${mutantRun.isolationError}; the mutant was restored and the restore verified`,
    );
    return {
      status: "inconclusive",
      reason: "pycache_isolation_failed",
      mutant,
      mutation_probe: inconclusiveProbe(verified),
      logPaths,
      restoreFailed: false,
      aborted: false,
    };
  }
  if (!mutantRun.ok) {
    noteIncompleteOutput(warnings, "mutant --pre", mutantRun.pre);
    const { ok, verified } = await restoreOnceReportingModes(
      mutantRun.pre.aborted,
    );
    // The `--pre` log path is deliberately not folded in here (unlike the
    // `pre_failed` return below it): a restore that failed is reported
    // with the mutant's own dry-run logs, the same set every other
    // `restore_failed` carries.
    if (!ok || !verified) return restoreFailedOutcome();
    const preAborted = mutantRun.pre.aborted;
    const preCapped = mutantRun.pre.logCapped;
    // A `--pre` that never reported an exit code of its own is named as
    // such, rather than through the plain form's `--pre exited null`,
    // which reads as if `null` were a status the command itself chose;
    // the two no-verdict shapes (this package's `--timeout`, and a kill
    // from outside it) are named apart, since `--pre` has no `timedOut`
    // field of its own in the envelope. Mirrors `setup.ts`'s own
    // baseline-side `--pre` prose.
    warnings.push(
      preAborted
        ? `--pre was aborted during the mutant run; see ${mutantRun.pre.logPath}`
        : preCapped
          ? `--pre passed ${logLimitPhrase(rt.execEnv.maxLogMiB)} during the mutant run and was cut; see ${mutantRun.pre.logPath}`
          : mutantRun.pre.exitCode === null
            ? mutantRun.pre.timedOut
              ? `--pre timed out during the mutant run, no exit code was reported; see ${mutantRun.pre.logPath}`
              : `--pre was terminated by a signal during the mutant run, no exit code was reported; see ${mutantRun.pre.logPath}`
            : mutantBuildFailedMessage(mutantRun.pre),
    );
    return {
      status: "inconclusive",
      reason: preAborted ? "aborted" : preCapped ? "log_cap" : "pre_failed",
      mutant,
      mutation_probe: inconclusiveProbe(verified),
      logPaths: [...logPaths, mutantRun.pre.logPath],
      restoreFailed: false,
      aborted: preAborted,
    };
  }
  const testResult = mutantRun.test;
  noteIncompleteOutput(warnings, "mutant", testResult);

  // (5) restore, (6) verify restore by hash.
  const { ok: restoreOk, verified: restoredVerified } =
    await restoreOnceReportingModes(testResult.aborted);

  const testField: TestPhaseField = {
    command: rt.testCommand,
    exitCode: testResult.exitCode,
    durationMs: testResult.durationMs,
    timedOut: testResult.timedOut,
    stdoutTail: testResult.stdoutTail,
    stderrTail: testResult.stderrTail,
    logPath: testResult.logPath,
    ...(rt.envOverrides ? { env: redactEnvOverrides(rt.envOverrides) } : {}),
  };

  if (!restoreOk || !restoredVerified) {
    return restoreFailedOutcome([], testField);
  }

  // (7) classify. The marker was already removed above by `restoreOnce`
  // (or deliberately kept, when a signal handler's own restore could not
  // confirm true stdio closure within its bound). Lock release happens in
  // the caller's `finally`.

  // Defense in depth for `worktree`: nothing above should ever have
  // written to `displayFile` (every mutate/backup/restore step used
  // `mutationFilePath`, inside the worktree, instead). Re-hashing it
  // against `preHash` here catches a wiring bug directly instead of
  // silently shipping a verdict computed while the claim "the original
  // tree is untouched" no longer holds.
  if (rt.effectiveIsolation === "worktree") {
    const originalTreeHashAfter = await sha256File(target.displayFile).catch(
      () => undefined,
    );
    if (originalTreeHashAfter !== target.preHash) {
      warnings.push(
        `BUG: ${target.displayFile} in the original tree changed during a ` +
          `worktree-mode probe; this should be impossible and is a ` +
          `defect in isolation, not a normal probe outcome`,
      );
      return {
        status: "inconclusive",
        reason: "worktree_original_tree_modified",
        mutant,
        mutation_probe: inconclusiveProbe(restoredVerified),
        test: testField,
        logPaths,
        restoreFailed: false,
        aborted: false,
      };
    }
  }

  let status: "killed" | "survived" | "inconclusive";
  let reason: string | undefined;
  // The mutation-probe verdict `mutation_probe.result` reports: equal to
  // `status` except for the zero-tests override just below, where it is
  // forced to `"not_run"` regardless of `status` -- the commands did
  // run, but nothing they measured backs a real verdict, so this reports
  // the same as a baseline-stage zero-tests refusal would have (see
  // `REFUSAL_RESULT_SHAPE.no_tests_executed` in `session.ts`).
  let mutationProbeResult: string;
  // A killed reading build-failure detection could not settle: the row is
  // marked and the warning names it, so the reading is never silent.
  let buildDetection:
    | { state: "ambiguous" | "skipped"; detail: string; warning: string }
    | undefined;
  if (testResult.aborted) {
    // The run was stopped (a SIGINT/SIGTERM this probe handled, or a
    // caller's abort) before the test could say anything about the
    // mutant. Never `killed`: an aborted test child exits non-zero, which
    // under `--expect fail` is indistinguishable from a mutant the suite
    // really caught, and reporting that would be a verdict nothing
    // measured.
    status = "inconclusive";
    reason = "aborted";
    mutationProbeResult = status;
    warnings.push(`the mutant run was aborted; see ${testResult.logPath}`);
  } else if (reportedNoVerdict(testResult)) {
    // The mutant run never reported an exit code of its own: this
    // package's own `--timeout` killed it (`timedOut: true`), or a
    // kill from outside this probe reached the run's own process-group
    // leader, which `exec.ts` reports as `exitCode: null` with
    // `timedOut: false` (the same `reportedNoVerdict` shapes
    // `setup.ts` refuses a baseline for). Neither `killed` nor
    // `survived` may be read out of such a run: under `--pass-regex` a
    // partial output printed before the kill can match the pattern and
    // read as a PASS the run never earned, and under the exit-code
    // default a `null` exit code is not `0`, which reads as "the test
    // failed" and, under `--expect fail`, certifies a KILL the suite
    // never actually made. Same handling for both shapes -- one run
    // without a verdict, one `inconclusive`/`timeout` outcome, so the
    // reported reason contract is unchanged -- with the signal shape
    // named in `warnings`, since `reason: "timeout"` beside
    // `test.timedOut: false` would otherwise read as this package's
    // own bound having fired.
    //
    // A run cut at the log limit lands here too, whatever exit code it
    // reported and whatever a `--pass-regex` would find in what it
    // printed: it is reported as `log_cap`, ahead of `timeout`.
    status = "inconclusive";
    reason = testResult.logCapped ? "log_cap" : "timeout";
    mutationProbeResult = status;
    // A timeout and the log limit are excluded (`wasSignalKilled`, not
    // the branch condition itself): this package's own `--timeout` already
    // reports itself through `test.timedOut`, so only the
    // kill-from-outside shape needs a warning to say the run was
    // terminated.
    if (wasSignalKilled(testResult)) {
      warnings.push(
        `the mutant run was terminated by a signal, no exit code was reported; nothing about this mutant was measured; see ${testResult.logPath}`,
      );
    } else if (testResult.logCapped) {
      warnings.push(
        `the mutant run passed ${logLimitPhrase(rt.execEnv.maxLogMiB)} and was cut; nothing about this mutant was measured; see ${testResult.logPath}`,
      );
    }
  } else {
    // `rt.passRegex` (`--pass-regex`/`passWhen.regex`): once given, it
    // is THIS mutant run's verdict in place of its exit code too, the
    // same predicate `setup.ts` already applied to the baseline --
    // "passed" is the regex matching the run's own combined
    // stdout+stderr, "failed" is the regex absent, whatever the exit
    // code says.
    const testCombinedOutput = combinedOutput(
      testResult.stdoutTail,
      testResult.stderrTail,
    );
    const testPassed =
      rt.passRegex !== undefined
        ? rt.passRegex.test(testCombinedOutput)
        : testResult.exitCode === 0;
    // The actual, observed outcome, independent of `--expect`: the test
    // command failed with the mutant applied (`killed`) or it did not
    // (`survived`). `expectation`, computed once this and every override
    // below have had their say, is the only place `spec.expect` enters
    // the verdict -- so a reader who does not know what `--expect` was
    // given still reads `killed`/`survived` correctly.
    status = testPassed ? "survived" : "killed";
    mutationProbeResult = status;

    // The 128 + N band (see `exec.ts`'s `signalNumberFromExitCode`):
    // computed once here, ahead of the `--pass-regex`-only block below,
    // because the FAIL direction below needs it whether or not
    // `--pass-regex` is even given -- the plain exit-code default reads
    // a band code as an ordinary non-zero failure exactly the same way
    // a real one would.
    const mutantSignalCode = signalNumberFromExitCode(testResult.exitCode);
    // A kill that lands on the test process while its `sh -c` wrapper
    // SURVIVES arrives as an ordinary non-zero exit code, never as the
    // `null` the no-verdict branch above catches. On the FAIL direction
    // (`!testPassed`: the plain exit-code default reading a band code
    // as a failure, or `--pass-regex` failing to match a run the kill
    // cut off before it printed) that ordinary-looking exit code is
    // read as a genuine failure -- which under `--expect fail` is
    // exactly the KILLED verdict this whole mechanism exists to
    // certify -- with nothing said about it unless this fires. The
    // verdict is not second-guessed (nothing here can tell that code
    // apart from a runner exiting `137` on its own); the reader is
    // told. The PASS direction gets its own wording below, scoped to
    // `--pass-regex` (the plain default can never read a non-zero exit
    // code as a pass), so the two never both fire for the same run.
    // Unlike the miss warning below, this one is not gated on
    // ambiguity: a band code is rare enough per plan that one entry per
    // affected mutant stays readable, and each names the code and the
    // signal the reader has to check. The push itself is deferred past
    // the `--pass-regex` block below AND the zero-tests override after
    // it: the truncated-tail check can still correct `status` from
    // `killed` to `survived`, and the zero-tests override can still turn
    // it into `inconclusive`, so the warning interpolates `verdictName`
    // (the final `status`, or the final `reason` when inconclusive) --
    // a killed-verdict warning attached to a run this same function goes
    // on to report otherwise would read as contradicting itself.
    const bandCodeMutantWarning = !testPassed && mutantSignalCode !== undefined;

    if (rt.passRegex !== undefined) {
      if (testPassed && testResult.exitCode !== 0) {
        // Same deprecation-notice shape `setup.ts` warns about for the
        // baseline: named here too, so a caller reading `warnings` sees
        // why a red exit code was still read as a pass on the mutant
        // side as well. `testResult.exitCode` is a real number in this
        // whole block: a run that reported none returned above as
        // `inconclusive`/`timeout`, so no warning here can frame a
        // `null` as an exit code.
        //
        // And the same 128 + N band gets the same separate wording it
        // gets on the baseline side: a kill that lands on the test
        // process while its `sh -c` wrapper survives arrives as an
        // ordinary non-zero exit code, never as the `null` the
        // no-verdict branch above catches, so a mutant run cut short
        // that way would otherwise be reported `survived` with nothing
        // said about it. The verdict stands (nothing here can tell that
        // code apart from a runner exiting `137` on its own, and
        // `--pass-regex` means "ignore the exit code" by construction);
        // the reader is told.
        warnings.push(
          mutantSignalCode !== undefined
            ? `--pass-regex (${rt.passRegex.source}) matched the mutant run's output but the mutant run exited with ${String(testResult.exitCode)}, the code a shell reports for a process killed by signal ${String(mutantSignalCode)}; the suite may have been cut short; see ${testResult.logPath}`
            : `--pass-regex (${rt.passRegex.source}) matched the mutant run's output despite a non-zero exit code (${String(testResult.exitCode)}); treated as a pass (e.g. deprecation-notice noise), not a failure; see ${testResult.logPath}`,
        );
      } else if (
        !testPassed &&
        testResult.stdoutTail.length === 0 &&
        testResult.stderrTail.length === 0
      ) {
        // No output at all: a regex can never match empty output, so
        // this reads as "failed" the same as a real test failure would
        // -- but a process that crashed before printing anything (a
        // segfault, an uncaught exception before the runner's own
        // reporter ever ran) is not the same finding as a suite that
        // ran and reported failures. Distinguishable in the envelope
        // via `test.exitCode` (kept as data regardless of `passRegex`)
        // together with the empty `test.stdoutTail`/`test.stderrTail`
        // this warning already names; a caller that cares tells the two
        // apart by checking for exactly this shape.
        warnings.push(
          `the mutant run produced no output at all (exit code ${String(testResult.exitCode)}); --pass-regex (${rt.passRegex.source}) cannot match empty output, so this reads as a crash, not a genuine test failure -- see test.exitCode and the empty test.stdoutTail/test.stderrTail; see ${testResult.logPath}`,
        );
      } else if (!testPassed) {
        // A genuine miss with real (non-empty) output. Under the
        // ordinary `--expect fail` shape this is the ROUTINE, expected
        // outcome -- the predicate agrees the mutant broke the suite,
        // exactly like every other killed mutant in an N-mutant plan --
        // so warning on every one of them would fill `warnings` with N
        // near-duplicate entries that read as noise, not as N distinct
        // findings (a healthy plan run would otherwise never have an
        // empty `warnings` array at all). Warned only when the miss is
        // actually ambiguous: (1) either side of this run's own captured
        // tail was truncated AND checking the full log (below) could not
        // rule out a match outside the captured tail; (2) the exit code
        // itself reads `0` despite the predicate reading "failed" -- the
        // process and the predicate disagree, worth a second look
        // regardless of `--expect`; or (3) `--expect pass`, where a miss
        // still means the mutant was KILLED (the predicate reads FAILING,
        // the same as under `--expect fail`) but that killed verdict
        // VIOLATES the expectation -- not the routine "predicate agrees,
        // the expectation is met" shape at all.
        //
        // A truncated tail alone is no longer speculation: `exec.ts`
        // keeps the FULL, untruncated run output on disk at
        // `testResult.logPath` (stdout and stderr interleaved in the
        // order the child actually wrote them, the same source
        // `stdoutTail`/`stderrTail` are themselves drawn from), so
        // whether the pattern matched outside the captured tail is
        // checked directly against that file rather than guessed at. A
        // match there means the full run's own output does satisfy
        // `--pass-regex`, so the verdict this run actually earned is
        // SURVIVED, not KILLED -- the full log is authoritative, so the
        // verdict is corrected instead of merely flagged as uncertain,
        // and `reportedNoVerdict`'s own timeout/no-verdict handling above
        // is untouched (this branch only ever runs once a real,
        // non-null exit code was already read). When the file cannot be
        // read back (deleted, a disk error mid-flush --
        // `testResult.logWriteFailed`), the ambiguity is genuinely
        // unresolved, so the caveat is kept exactly as before.
        const wasTailTruncated =
          testResult.stdoutTruncated || testResult.stderrTruncated;
        let fullLogMatchedOutsideTail = false;
        let fullLogCheckable = false;
        // The full log is only ever trusted to rule out a match when it
        // is known to hold the run's true, complete output. A mid-run
        // write failure (`testResult.logWriteFailed`) or a stdio race
        // this package's own flush grace gave up waiting on
        // (`testResult.outputMayBeIncomplete`, which already gets its
        // own separate warning via `noteIncompleteOutput` above) both
        // mean the on-disk file may be missing trailing output the
        // captured tail never saw either -- reading a merely PARTIAL
        // file and finding no match there would prove nothing about the
        // run's real output, so the read is skipped in both cases and
        // the caveat below is kept exactly as if the file could not be
        // read at all. A file above `FULL_LOG_READ_BOUND_BYTES` is
        // skipped the same way, for a different reason: not because it
        // cannot be trusted, but because reading it is not worth doing
        // by default (see that constant's own docblock).
        if (
          wasTailTruncated &&
          !testResult.logWriteFailed &&
          !testResult.outputMayBeIncomplete
        ) {
          try {
            const logStat = fs.statSync(testResult.logPath);
            if (logStat.size <= FULL_LOG_READ_BOUND_BYTES) {
              const fullLog = fs.readFileSync(testResult.logPath, "utf8");
              fullLogCheckable = true;
              fullLogMatchedOutsideTail = rt.passRegex.test(fullLog);
            }
          } catch {
            fullLogCheckable = false;
          }
        }
        if (fullLogMatchedOutsideTail) {
          status = "survived";
          mutationProbeResult = status;
          warnings.push(
            `--pass-regex (${rt.passRegex.source}) did not match the mutant run's captured output tail, but the full log at ${testResult.logPath} does match it outside the captured tail; the verdict is corrected from killed to survived`,
          );
        } else {
          const truncationUnresolved = wasTailTruncated && !fullLogCheckable;
          const ambiguousMiss =
            truncationUnresolved ||
            testResult.exitCode === 0 ||
            spec.expect === "pass";
          if (ambiguousMiss) {
            warnings.push(
              `--pass-regex (${rt.passRegex.source}) did not match the mutant run's output${truncationUnresolved ? truncationNote("mutant run", testResult.stdoutTruncated, testResult.stderrTruncated) : ""}; see ${testResult.logPath}`,
            );
          }
        }
      }
    }

    // Zero-tests-executed detection, mutant side: the mutant run's OWN
    // output shows a known test runner executed nothing (the same
    // detector `setup.ts` already ran against the baseline). Applies
    // regardless of `status`: a known runner reporting zero tests
    // executed is real evidence on its own, whatever the exit code said.
    const mutantZeroTests = detectKnownZeroTestsEvidence(
      testResult.stdoutTail,
      testResult.stderrTail,
      // The mutant run's own truncation flags (`exec.ts`): the go
      // reading is the one reading that rests on a line being ABSENT
      // (any package line without go's marker vetoes it), so a
      // truncated tail -- whose missing lines may include exactly the
      // package line that ran -- must never fire it and override this
      // run's real verdict (see the `tailsTruncated` gate in
      // zero-tests.ts). The other detectors read a PRESENT summary
      // line and are unaffected by the flag.
      testResult.stdoutTruncated || testResult.stderrTruncated,
    );
    // The generic byte-identical fallback: scoped to a verdict whose own
    // predicate on THIS mutant's run reads as PASSING -- exit code `0`
    // by default, or `testPassed` itself (`--pass-regex`'s own match)
    // when that flag is given -- the exact silent-pass evidence this
    // whole mechanism distrusts. That predicate direction is
    // `--expect`-independent (see `status`'s own classify step: passing
    // -> `survived`, failing -> `killed`), so this fallback is entered
    // only when this run's own predicate reads PASSING, i.e. a
    // `survived` verdict, whichever `--expect` was given. A mutant run
    // whose predicate reads FAILING (`killed`, always, however
    // `--expect` points) already carries a real signal -- the run
    // itself disagreed with the baseline -- that this output-only
    // heuristic has no business second-guessing.
    const restsOnPassingVerdict = testPassed;
    // Silence on both sides is common and legitimate (many hand-rolled
    // test scripts print nothing on a pass, relying on the exit code
    // alone -- this package's own fixtures included), so it is excluded
    // outright rather than misread as "nothing ran": two EMPTY tails are
    // trivially "identical" whether or not real tests executed, so empty
    // output carries no discriminating signal either way and must never
    // flip a real survivor to inconclusive.
    const hasComparableOutput =
      testResult.stdoutTail.length > 0 ||
      testResult.stderrTail.length > 0 ||
      baselineOutput.stdoutTail.length > 0 ||
      baselineOutput.stderrTail.length > 0;
    // Both this comparison and the two `hasKnownTestSummary` checks only
    // ever see each side's CAPTURED tail (`exec.ts`'s
    // `TAIL_LINES`/`TAIL_CHARS` bound), never the command's full output:
    // a truncated tail that happens to compare byte-identical to the
    // other side proves nothing about the untruncated output, so the
    // fallback stays out of the way entirely once either side was cut.
    const eitherTailTruncated =
      testResult.stdoutTruncated ||
      testResult.stderrTruncated ||
      baselineOutput.stdoutTruncated ||
      baselineOutput.stderrTruncated;
    const genericFallback =
      restsOnPassingVerdict &&
      hasComparableOutput &&
      !eitherTailTruncated &&
      !mutantZeroTests.detected &&
      // The caller's own opt-in evidence (`--require-baseline-evidence`,
      // matched against the baseline) is exactly the evidence this
      // fallback stands in for absent that opt-in: once the caller has
      // supplied and confirmed it, a genuine survivor of a quiet,
      // deterministic runner (e.g. `node --test --test-reporter=dot`'s
      // bare `..`) is reported `survived`, not second-guessed here.
      !baselineOutput.requireBaselineEvidenceMatched &&
      !hasKnownTestSummary(testResult.stdoutTail, testResult.stderrTail) &&
      !hasKnownTestSummary(
        baselineOutput.stdoutTail,
        baselineOutput.stderrTail,
      ) &&
      testResult.stdoutTail === baselineOutput.stdoutTail &&
      testResult.stderrTail === baselineOutput.stderrTail;
    // Build-failure detection, mutant side: a run that failed (`killed`)
    // because the build broke measured nothing about the suite. Decided
    // before the zero-tests reading below, so output that also shows a
    // zero-tests shape (an all-skipped vitest summary beside a go build
    // failure, say) is reported as the build failure, the more precise
    // cause. `status` is read, not
    // `testPassed`: the truncated-tail `--pass-regex` correction above
    // can already have turned a `killed` reading into `survived`.
    // A truncated tail is not read: the marker or the failing test may
    // have scrolled out of it, so the full log is (as the `--pass-regex`
    // correction above does), and an unreadable log leaves the verdict
    // alone with a warning.
    const buildFailure =
      status === "killed" && spec.buildDetect !== false
        ? readBuildFailure(testResult, FULL_LOG_READ_BOUND_BYTES)
        : { detected: false as const };
    if ("skipped" in buildFailure && buildFailure.skipped) {
      buildDetection = {
        state: "skipped",
        detail: skipCauseLabel(buildFailure.skipped),
        warning: skipWarning(
          buildFailure.skipped,
          FULL_LOG_READ_BOUND_BYTES,
          testResult.logPath,
        ),
      };
    } else if ("ambiguous" in buildFailure && buildFailure.ambiguous) {
      buildDetection = {
        state: "ambiguous",
        detail: buildFailure.ambiguous.evidence,
        warning: `build-failure detection is ambiguous for the mutant ${mutantSummary}: the output has a tsc diagnostic and a line that may or may not come from a test (${buildFailure.ambiguous.evidence}); the verdict stays killed, check ${testResult.logPath} or use --no-build-detect`,
      };
    }
    if (buildFailure.detected) {
      status = "inconclusive";
      reason = "build_failed";
      mutationProbeResult = "build_failed";
      warnings.push(
        `the mutant run's own output shows the build failed (${buildFailure.via}), so no test measured this mutant; rewrite it as a change that still compiles (see "Mutants that do not compile" in docs/probe.md); see ${testResult.logPath}`,
      );
    } else if (mutantZeroTests.detected || genericFallback) {
      status = "inconclusive";
      // `mutantZeroTests.ambiguous` is set only on the phpunit branch of
      // `detectKnownZeroTestsEvidence`, and only `true` for
      // `phpunitZeroTestsVerdict`'s own `"ambiguous"` reading (a missing
      // result report, or a missing version banner deciding a
      // version-dependent tally category) -- never for its `"zero"`
      // reading, and never set at all for `genericFallback` or the
      // vitest/node_test branches, so this mirrors the baseline-phase
      // split `setup.ts` already makes on the very same field (see
      // `RefusalReason`'s own docblock in `session.ts`): a mutant run
      // whose phpunit output cannot be read either way is reported as
      // unreadable, not overstated as a stated zero.
      reason = mutantZeroTests.ambiguous
        ? "zero_tests_ambiguous"
        : "no_tests_executed";
      mutationProbeResult = "not_run";
      warnings.push(
        mutantZeroTests.detected
          ? `the mutant run's own output shows no test was actually executed (${mutantZeroTests.via}); see ${testResult.logPath}`
          : `the baseline and mutant runs produced byte-identical output with no test-summary line either built-in detector recognizes; see ${testResult.logPath}`,
      );
    }

    // Pushed here, after `status` (and, when it was overridden, `reason`)
    // have had their last chance to change above -- the truncated-tail
    // `--pass-regex` correction, then the zero-tests/generic-fallback
    // override that can still turn a `killed`/`survived` reading into
    // `inconclusive`. Naming the verdict this late means the warning
    // always names what the envelope actually reports, never a reading
    // a later branch in this same function goes on to overrule; see
    // `setup.ts`'s own `pushBaselineFailBandWarning`, which follows the
    // same rule for the baseline side by taking the final reason as a
    // parameter at each of its return sites.
    if (bandCodeMutantWarning && mutantSignalCode !== undefined) {
      const verdictName = status === "inconclusive" ? reason : status;
      warnings.push(
        `the mutant run exited with ${String(testResult.exitCode)}, the code a shell reports for a process killed by signal ${String(mutantSignalCode)}; the ${verdictName} verdict may rest on a run that was cut short; see ${testResult.logPath}`,
      );
    }
  }

  // Whether the actual outcome (`status`, above -- computed independent
  // of `--expect`, and possibly overridden to `inconclusive` by one of
  // the branches above) matched what `spec.expect` called for. Only
  // meaningful once a real verdict was reached: `aborted`, `log_cap`,
  // `timeout`, `no_tests_executed`, `zero_tests_ambiguous` and `build_failed` all
  // leave `status` at `inconclusive`, which measured nothing to compare
  // against an expectation: a `build_failed` mutant is neither met nor
  // violated under `--expect fail` and, under `--expect pass`, is not
  // met either (a mutant that never ran did not survive).
  const expectation: "met" | "violated" | undefined =
    status === "killed" || status === "survived"
      ? (spec.expect === "fail") === (status === "killed")
        ? "met"
        : "violated"
      : undefined;

  // Only a verdict that is still `killed` carries the marker.
  const marker = status === "killed" ? buildDetection : undefined;
  if (marker !== undefined) warnings.push(marker.warning);

  return {
    status,
    reason,
    mutant,
    mutation_probe: {
      mutant: mutantSummary,
      verified_applied_via: verifiedAppliedVia,
      result: mutationProbeResult,
      restored_verified: restoredVerified,
      ...(marker !== undefined
        ? {
            build_detection: marker.state,
            build_detection_detail: marker.detail,
          }
        : {}),
      ...(reason === "no_tests_executed" ||
      reason === "zero_tests_ambiguous" ||
      reason === "build_failed"
        ? { reason }
        : {}),
      ...(expectation !== undefined ? { expectation } : {}),
    },
    test: testField,
    logPaths,
    restoreFailed: false,
    aborted: testResult.aborted,
  };
}
