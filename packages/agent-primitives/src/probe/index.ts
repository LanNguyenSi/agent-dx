import fs from "node:fs";
import path from "node:path";
import { UsageError } from "../envelope.js";
import { isLogLimitMiB } from "../exec.js";
import { DEFAULT_MAX_LOG_MIB } from "../guard/index.js";
import { sha256File } from "../hash.js";
import { removeMarkerFor } from "../lock.js";
import {
  findGitRoot,
  isPathContained,
  resolveDeepestExisting,
  resolveLinkSourceTarget,
  UnresolvablePathError,
} from "./containment.js";
import { readDefaultsFile } from "./defaults-file.js";
import {
  linkSourceMissingMessage,
  mergeLinkSources,
  type MergedLink,
} from "./link-list.js";
import { manifestLinkGroup, trustedManifestLinks } from "./link-manifest.js";
import { linkRelPath, linkSourceIsOperatorInput } from "./link-policy.js";
import {
  DEFAULT_GIT_APPLY_TIMEOUT_MS,
  listPatchTouchedPaths,
  derivedFileBaseHint,
  matchLineNumbers,
  PATCH_MAX_BYTES,
  type MutantForm,
} from "./mutant.js";
import type { PlanMutantSpec } from "./plan.js";
import {
  type BaselineOutput,
  type ExecPhaseField,
  type ExpectVerdict,
  type FinalRebuildRuntime,
  type IsolationField,
  type IsolationMode,
  redactEnvOverrides,
  REFUSAL_RESULT_SHAPE,
  backupLocationClause,
  finalRebuildOrWarn,
  restoreFailedRebuildClause,
  type MutantField,
  type MutantRuntime,
  type MutationProbeField,
  type ProbeStatus,
  type TargetSession,
  type TestPhaseField,
} from "./session.js";
import {
  prepareMutant,
  runMutantAttempt,
  type MutantStepSpec,
  type PreparedMutant,
} from "./step.js";
import {
  firstTargetChangedSinceBackup,
  openRunSetup,
  runBaselineGate,
  settleTargetsAfterNonMutatingBaseline,
  type BaselineGateTarget,
  type RunSetupContext,
} from "./setup.js";
import { MATCH_LINE_DERIVATION_NOTICE_PREFIX } from "./summary.js";

/**
 * The public surface of the probe pipeline: the CLI-facing option/result
 * types (`ProbeOptions`, `ProbeResult`, `ProbePlanOptions`,
 * `ProbePlanResult` and the plan-result types below), the shared
 * field-shape types re-exported from `session.ts` (see that module's
 * own docblock for why they live there instead of here), and the two
 * entry points, `probe()` and `probePlan()`.
 *
 * The pipeline itself is split into three modules this file sits above:
 *
 * - `session.ts`: the run-controller layer (signal/abort handling, the
 *   in-flight-run tracking the handler waits on, the `-i worktree`
 *   session, and `openTarget`'s per-file backup/restore), plus the
 *   field-shape types every layer needs to name.
 * - `step.ts`: the per-mutant step (`prepareMutant`, `runMutantAttempt`),
 *   built on `session.ts`.
 * - `setup.ts`: the shared run setup (`openRunSetup`: isolation
 *   fallback, refusals, containment, the lock, stale-marker recovery,
 *   the worktree sync, every target's backup, the one baseline), also
 *   built on `session.ts`.
 *
 * Import direction is one way, `session.ts <- step.ts <- setup.ts <-
 * index.ts`: this file imports all three; `setup.ts` may import
 * `step.ts` and `session.ts`; `step.ts` may import only `session.ts`;
 * `session.ts` imports none of the other three -- so the graph cannot
 * cycle. In this codebase `setup.ts` ends up needing only `session.ts`:
 * the mutant step `openRunSetup` runs before its own baseline is
 * supplied by its caller (this file's own `beforeBaseline` hook for the
 * single probe; a plan's mutants are applied by this file's own loop
 * after `openRunSetup` returns), so `setup.ts` never actually calls
 * `step.ts`'s `prepareMutant`/`runMutantAttempt` itself -- the smallest
 * cut that still keeps a DAG, per this split's own constraint.
 */

export type {
  ExecPhaseField,
  ExpectVerdict,
  IsolationField,
  IsolationMode,
  MutantField,
  MutationProbeField,
  ProbeStatus,
  TestPhaseField,
};

export interface ProbeOptions {
  /** As given on the CLI; resolved against `cwd`. Optional only for
   * `form: "patch"`: when omitted, derived from the single path the
   * patch touches (`git apply --numstat`), resolved against the
   * containment root. Every other form still requires it. */
  file?: string;
  /** 1-indexed line number of the line to mutate. Required for every
   * form except `patch` (whose line is decided by the patch itself: the
   * reported `mutant.line` is always the first line the applied diff
   * changes, and a `line` passed alongside `form: "patch"` is neither
   * used nor echoed -- when it names a different line, that disagreement
   * is reported as a warning) and `match`: a `match` run with no `line`
   * derives one when exactly one line of `file` contains the `matchText`
   * (a `warnings` entry says so, and the refusal is `match_not_found`
   * or `match_ambiguous` when the text occurs on no line or several). */
  line?: number;
  form: MutantForm;
  replaceText?: string;
  matchText?: string;
  withText?: string;
  patchPath?: string;
  testCommand: string;
  preCommand?: string;
  isolation: IsolationMode;
  expect: ExpectVerdict;
  /** `false` (`--no-build-detect`) turns build-failure detection off:
   * a failing mutant run keeps its plain `killed` reading. For a test
   * command that is itself a compiler or type check. Absent means on. */
  buildDetect?: boolean;
  /** Timeout in milliseconds, applied to every `--pre`/`-t` invocation
   * and to every `git apply` the `patch` form runs. Omitted, the
   * commands run unbounded and `git apply` keeps
   * `DEFAULT_GIT_APPLY_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** The limit on the log of each `--pre`/`-t` invocation, in MiB
   * (`--max-log-mib`), a positive number; 1024 when omitted. A run whose
   * output would pass it is cut there and the probe is
   * `inconclusive`/`log_cap`. */
  maxLogMiB?: number;
  links?: string[];
  allowOutside?: boolean;
  /** `--env NAME=VALUE` overrides (repeatable), applied to the baseline
   * and the mutant's `--pre`/`-t` alike; echoed under the mutant's
   * `test.env` in the result. They go on top of `callerCommandEnv()`
   * (`git-env.ts`), the environment the commands get without them. */
  env?: Record<string, string>;
  /** Opt-in safety net for a test runner neither built-in zero-tests
   * detector (`zero-tests.ts`) recognizes: when given, must match the
   * baseline's own stdout+stderr before this run may apply a mutant; a
   * miss refuses `inconclusive`/`baseline_evidence_not_matched`. `--
   * require-baseline-evidence <regex>` on the CLI, compiled and
   * validated there (an invalid pattern is a usage error before this
   * ever runs). */
  requireBaselineEvidence?: RegExp;
  /** Opt-in success predicate, `--pass-regex <regex>` on the CLI (or a
   * plan's own `passWhen.regex`, the equivalent field a plan file
   * carries): once given, replaces the exit code as the verdict for
   * BOTH the baseline and this mutant's own run -- "passed" is the
   * regex matching the run's combined stdout+stderr, "failed" is the
   * regex absent, whatever the exit code says. Independent of
   * `requireBaselineEvidence` above, which stays a gate on the baseline
   * only; the two may be given together, one without the other, or
   * neither. See docs/probe.md's `--pass-regex` section for the motivating
   * case (phpunit 9.6 exiting 1 on a green suite over deprecation
   * notices). */
  passRegex?: RegExp;
  cwd: string;
  logDir: string;
  /**
   * Whether the SIGINT/SIGTERM handler ends the host process once it has
   * killed the in-flight child, waited for that run to settle, restored
   * the target and released the lock. `true` is right for the
   * CLI, where this call owns the process and the signal means "stop
   * now"; the default `false` is right for a library caller, whose
   * process must not be terminated by a function it called. With `false`
   * the handler still does the emergency restore and lock release, and
   * the pipeline then unwinds normally through its own restore points
   * (restoring an already-restored target from the same backup is a
   * no-op that still verifies).
   */
  exitOnSignal?: boolean;
}

export interface ProbeResult {
  status: ProbeStatus;
  reason?: string;
  /** The refusal's own message, set alongside the refusal sites that
   * append a message to `warnings`, and for the refusals with no message
   * of their own (`probe_in_progress`, a failed worktree sync, the
   * baseline gate's refusals) as a short description that is not added
   * to `warnings`, so the caller can carry it to
   * `--summary` explicitly: a warning pushed before the refusal (the
   * manifest-link warnings, a defaults-file message, the `-n/--line`
   * derivation notice) must not become the note of a refused run.
   * Not part of the envelope (the CLI never folds it into one); it
   * exists for `cli.ts`'s `SummaryInput` assembly. */
  refusal?: string;
  warnings: string[];
  mutant?: MutantField;
  mutation_probe?: MutationProbeField;
  /** The line the `-M/--match` text was not found on, set only on the
   * `mutant_not_applicable` refusal for that cause (see
   * `MutantNotApplicable.lineContent`). */
  line_content?: string;
  /** The `--env NAME=VALUE` overrides this run was given (redacted by
   * `redactEnvOverrides`), present whenever at least one was given --
   * on every status, including one (`baseline_failed`,
   * `pre_failed`, ...) that never reaches a `test` phase to carry its
   * own `test.env` echo. Set once by `probe()` itself, from `opts.env`
   * directly, so a caller sees the overrides it asked for even on a run
   * whose baseline never got far enough to run the mutant at all. */
  env?: Record<string, string>;
  baseline?: ExecPhaseField;
  test?: TestPhaseField;
  isolation: IsolationField;
  /** Exec log paths produced while computing the mutant (the dry-run
   * `git apply` and `--numstat` check for `patch`; empty otherwise).
   * The caller (`cli.ts`) folds this together with `baseline`/`test`'s
   * own `logPath` into the envelope's `logs`. */
  dryRunLogPaths?: string[];
  /** Wall-clock time of the whole `probe()` call, every branch: set once
   * by the exported wrapper (`probeWithTotalDuration`) around the
   * pipeline itself, so a library caller sees the same number whether
   * the run returned normally, refused before a mutant ran, or unwound
   * through the emergency-restore path. Distinct from `baseline`/`test`'s
   * own `durationMs`, which cover only their own command. */
  totalDurationMs: number;
}

/** What `firstLinkSourceRefusal` found: either shape it may return is a
 * refusal, the difference is only which reason and message apply.
 * Exported, with the function itself below, so its own branch decisions
 * (the symlink case's `checkOutsideRootExistence`/`allowOutside` gating
 * in particular) can be pinned directly against unit-constructed
 * `MergedLink` values -- the same reason `linkSourceMissingMessage` in
 * `link-list.ts` is exported and unit-tested on its own -- rather than
 * relying only on `probe()`'s own end-to-end behaviour, which the
 * LATER, deferred containment check in `setup.ts` can independently
 * reproduce for several of this function's own branches once a value's
 * `abs` is resolved correctly, masking a defect in this function alone. */
export interface LinkSourceRefusal {
  reason: "file_outside_root" | "link_source_not_found";
  message: string;
}

/**
 * Refuses the first merged link whose source is not an existing
 * directory, or whose own resolved TARGET lies outside the containment
 * root, before the isolation copy is ever created (GitHub issue #242):
 * only the three explicit `link` sources reach this (an auto-discovered
 * candidate is never part of `mergedLinks`), so an auto-discovered
 * composer `vendor-dir` that does not exist yet (the common case before
 * `composer install`) is unaffected. `undefined` when every merged
 * link's source is fine.
 *
 * A link whose resolved value lies OUTSIDE `realRoot` is refused right
 * here, `file_outside_root`, when it got there through its OWN symlink
 * (however many hops the chain carries, `resolveLinkSourceTarget` walks
 * all of them): an in-repo path (`<root>/oracle`) that is itself a
 * symlink to somewhere outside the root must never reach the existence
 * check below, whether that far end exists or not -- `linkSourceMissingMessage`
 * stats `link.value` directly, which follows the WHOLE chain, so running
 * it here would answer "does not exist" for a dangling out-of-root
 * target and nothing at all for an existing one, disclosing which of the
 * two sits at a path this repository never named directly (GitHub issue
 * #242's containment finding, narrowed further). `resolveLinkSourceTarget`
 * is what makes this catch the dangling case too: plain
 * `resolveDeepestExisting` falls back to `link.value`'s own (in-root)
 * spelling when the symlink's target does not fully resolve, which is
 * exactly the blind spot this closes.
 *
 * `resolveLinkSourceTarget` returns `undefined` instead of a path when
 * the chain cannot be placed: it does not resolve within the walk's own
 * hop cap (a genuine cycle, or something functionally equivalent), or
 * some hop climbs with `..` from a component the filesystem could not
 * resolve (`oracle -> dang/../x` with `dang` a dangling or unreadable
 * link; `resolvePhysicalLocation`'s docblock in `containment.ts` has the
 * rule). That case is refused here as `file_outside_root` with the
 * containment refusal's own wording, which names only the in-root value,
 * without ever asking `isPathContained` anything and without consulting
 * `linkSourceMissingMessage` first: answering "contained" or "not" for a
 * target this process could not even follow is the same disclosure this
 * whole function exists to close, and so is the existence check's own
 * answer, since `fs.statSync(link.value)` there follows the identical
 * chain natively and reports "does not exist" for `dang/../x` while
 * `dang` dangles and nothing at all once the path `dang` names exists
 * (at which point the walk places the chain outside the root and this
 * same refusal fires from the containment branch below: the two
 * repositories get the identical envelope). It is never skipped: an
 * earlier version skipped it here, and the later, deferred containment
 * check then judged the link on `resolveDeepestExisting`'s fallback
 * spelling, which for a dangling chain is the link's own in-root path
 * and for an existing one its out-of-root target, reopening the
 * disclosure for a chain of exactly the walk's old cap length; a later
 * one consulted the existence check first, which reopened it for the
 * dangling-component shape.
 *
 * A link that resolves outside the root WITHOUT going through a symlink
 * of its own (an out-of-root value named directly, by any of the three
 * sources) is instead only skipped here, deferred to the later,
 * root-wide containment check (`file_outside_root`, `setup.ts`) that
 * already refuses every out-of-root target and link uniformly --
 * UNLESS `checkOutsideRootExistence` says that later check will never
 * run (`--allow-outside` with an effective isolation other than
 * `worktree`, which disables it): the existence check then runs here
 * instead, since nothing else will, and a missing out-of-root value
 * that `--allow-outside` would otherwise let through silently is
 * refused rather than treated as accepted (see docs/probe.md's `--link`
 * section). When `checkOutsideRootExistence` is `false`, deferring here
 * is what keeps this check from leaking filesystem information about
 * paths outside the repository to the untrusted, file-sourced lanes (a
 * defaults file or a plan's own `link`) and from giving an operator's
 * own `--link /outside/missing` a "does not exist" pointing them at
 * creating a path this run would refuse anyway.
 *
 * The symlink branch mirrors that same `checkOutsideRootExistence` gate
 * rather than refusing unconditionally: with `--allow-outside` in play
 * (`allowOutside`), a symlink SOURCE that resolves outside the root is
 * no longer disclosure-sensitive in the way the plain case above is --
 * the operator asked for out-of-root targets to be visible -- so it
 * takes the SAME two branches the non-symlink value already does. When
 * `checkOutsideRootExistence` is `false` because the effective isolation
 * is `worktree` (the one combination `--allow-outside` is refused
 * outright for, `worktree_allow_outside_unsupported` in `setup.ts`), the
 * symlink case defers exactly like the non-symlink one: that later,
 * unrelated refusal fires regardless of what the symlink's own target
 * is, so preempting it here with `file_outside_root` would report the
 * wrong reason for the same run. Only when `checkOutsideRootExistence`
 * is `false` AND `allowOutside` is itself `false` -- the plain default
 * case this docblock's earlier paragraphs describe -- does the symlink
 * branch refuse immediately, since that is the one shape neither later
 * check can catch on its own.
 */
export function firstLinkSourceRefusal(
  mergedLinks: readonly MergedLink[],
  root: string,
  realRoot: string,
  checkOutsideRootExistence: boolean,
  allowOutside: boolean,
): LinkSourceRefusal | undefined {
  for (const link of mergedLinks) {
    // --link controls a destination in the isolation copy. Like an
    // auto-discovered node_modules entry, containment is about where that
    // named location sits; planLinks() centrally judges the target under the
    // documented operator-latitude rule. Repository-content sources retain
    // their stricter resolved-target check below.
    if (link.namedBy === undefined) {
      if (linkRelPath(link.value, realRoot) !== undefined) {
        const message = linkSourceMissingMessage(link);
        if (message !== undefined) {
          return { reason: "link_source_not_found", message };
        }
      } else if (checkOutsideRootExistence) {
        const message = linkSourceMissingMessage(link);
        if (message !== undefined) {
          return { reason: "link_source_not_found", message };
        }
      }
      continue;
    }
    const target = resolveLinkSourceTarget(link.value);
    if (target === undefined) {
      // Fail closed, and without consulting the existence check first:
      // a chain this walk could not place is refused with the
      // containment refusal's own non-disclosing wording, never let
      // through to the later checks (which would judge it on a
      // fallback spelling) and never handed to `linkSourceMissingMessage`
      // (whose `fs.statSync` follows the whole chain natively and would
      // answer "does not exist" for a dangling far end and something
      // else for an existing one; see the docblock above).
      return {
        reason: "file_outside_root",
        message: repositoryLinkOutsideMessage(root, realRoot, link),
      };
    }
    if (!isPathContained(realRoot, target)) {
      if (!checkOutsideRootExistence) {
        if (isSymlinkSource(link.value) && !allowOutside) {
          return {
            reason: "file_outside_root",
            message: repositoryLinkOutsideMessage(root, realRoot, link),
          };
        }
        continue;
      }
    }
    const message = linkSourceMissingMessage(link);
    if (message !== undefined) {
      return { reason: "link_source_not_found", message };
    }
  }
  return undefined;
}

/**
 * The refusal for a repository-content link that does not resolve inside
 * the root, shared by both places `firstLinkSourceRefusal` produces it so
 * the envelope cannot differ between them. It names the link (with the
 * file that named it), where the symlink ITSELF says it points (its
 * `readlink` text, JSON-quoted), and the way out: the same directory passed
 * as `--link` is operator input and keeps the operator's latitude.
 *
 * It deliberately does NOT name the physically resolved far end. That
 * path is only known when the chain could be followed, so printing it
 * would answer, per link, whether an out-of-root path a symlinked
 * component names exists: the chain `dang/../x` places at `<elsewhere>/x`
 * when `dang` resolves and cannot be placed when it dangles. The
 * `readlink` text is a property of the repository's own content, the
 * same for every filesystem state outside it.
 */
function repositoryLinkOutsideMessage(
  root: string,
  realRoot: string,
  link: MergedLink,
): string {
  // Only a link that PHYSICALLY sits inside the root has a `readlink`
  // text that is repository content. The decision is taken by lstat-ing
  // each directory between the root and the link, so it depends on
  // nothing a resolver would settle by the state outside the root: an
  // ancestor that is itself a symlink (wherever it points, however its
  // far end resolves or fails to) keeps the original wording, which names
  // the in-root value alone.
  if (!sitsPhysicallyInside([root, realRoot], link.value)) {
    return `outside the containment root (${root}): ${link.value}`;
  }
  let pointsTo = "";
  try {
    pointsTo = ` is a symlink to ${JSON.stringify(
      fs.readlinkSync(link.value),
    )}, which`;
  } catch {
    // Not a symlink itself, or unreadable: say nothing about where it
    // points rather than guess.
  }
  return (
    `outside the containment root (${root}): link ${link.namedBy ?? link.given}` +
    `${pointsTo} does not resolve inside the root, and a link named by ` +
    "repository content must; pass it as --link to treat it as operator input"
  );
}

/**
 * Whether `value`, written as an absolute path under one of `bases`,
 * names an entry whose every parent directory below that base is a real
 * directory, not a symlink: each component from the base down to
 * `path.dirname(value)` is `lstat`-ed in turn. Any symlink, any `lstat`
 * failure, any `..` segment and any value that is not spelled under a
 * base answers `false`.
 *
 * `realpath`-style resolution is deliberately not used: it collapses
 * `..` lexically and falls back to a lexical spelling on ENOENT and
 * ELOOP, so for `a -> dang/../b` its answer follows what exists outside
 * the root, while the kernel (which `readlink` goes through) does not.
 * A walk that only ever asks "is this component a symlink" has one
 * answer per repository.
 */
function sitsPhysicallyInside(
  bases: readonly string[],
  value: string,
): boolean {
  const parent = path.dirname(value);
  for (const base of bases) {
    const rel = path.relative(base, parent);
    if (path.isAbsolute(rel)) continue;
    const segments = rel.split(path.sep).filter((s) => s.length > 0);
    if (segments.some((s) => s === "..")) continue;
    let current = base;
    let ok = true;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        if (!fs.lstatSync(current).isDirectory()) {
          ok = false;
          break;
        }
      } catch {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * The refusal text for a path `resolveDeepestExisting` could not place
 * (`UnresolvablePathError`): a symlink whose own mode is 000 is the case
 * that matters, since the kernel still follows it for `stat` and `open`
 * while this process cannot say where it points, so judging it inside
 * the containment root would let a link to an outside file be read and
 * mutated as if it were an in-repo one. The caller answers
 * `file_outside_root`: containment is not established, and
 * `--allow-outside` does not change that, since the same unplaced path
 * would key the run's lock, backup and marker.
 */
function unresolvablePathMessage(err: UnresolvablePathError): string {
  // `err.message` names the path and the errno. The symlink explanation
  // is only true for `EACCES` (a component that denies reading it, such
  // as a symlink with its own mode 000, can lead anywhere); any other
  // code gets the bare refusal.
  return (
    `${err.message}; refusing to treat it as inside the containment root` +
    (err.code === "EACCES"
      ? " (a path component whose permissions deny reading it, a symlink " +
        "with its own mode 000 for one, can lead anywhere)"
      : "")
  );
}

/** Whether `p` itself is a symlink (`lstatSync`, never following it):
 * `false` both for an ordinary file/directory and for a path that does
 * not exist at all under any spelling, which is exactly the fallback
 * `firstLinkSourceRefusal` needs -- a plain missing value has no target
 * of its own to disclose anything about. */
function isSymlinkSource(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function emptyIsolationField(mode: IsolationMode): IsolationField {
  return {
    mode,
    path: null,
    linked: [],
    linkedNamedBy: [],
    syncedTrackedFiles: 0,
    syncedUntrackedFiles: 0,
  };
}

/**
 * The metadata-only usability check every `-p/--patch` path shares,
 * returning the message for a patch that cannot be used at all and
 * `undefined` for one that can.
 *
 * Nothing here opens the file or reads its bytes (`git apply` streams it
 * in a child of its own). That is deliberate. `fs.statSync` cannot block
 * -- querying a FIFO's metadata does not open it -- while an unbounded
 * read of a writer-less FIFO blocks forever (measured: it outlives
 * `SIGTERM` and needs `SIGKILL`), so a FIFO or socket is refused by
 * `isFile()` before anything can wait on it, and an oversized file is
 * refused by its recorded size without being loaded. `statSync` and
 * `accessSync` both follow symlinks (unlike `lstatSync`), so a symlink
 * to a regular readable file is accepted and a symlink to a FIFO or a
 * directory is still rejected by what it resolves to.
 * `accessSync(R_OK)` is what catches a patch whose permissions deny
 * reading, which a `stat` alone cannot see.
 *
 * This checks by PATH (`statSync`/`accessSync`), never by an open
 * descriptor, unlike `parsePlanFile`'s own metadata check (an `fstatSync`
 * on the descriptor it then reads from): the two techniques differ
 * because what runs after them differs. `parsePlanFile` reads the plan
 * itself in this process, so its bound has to hold across the same
 * descriptor the read uses, closing the stat-then-read race a path-based
 * check would leave open. A patch's own bytes are never read here or
 * anywhere else in this process -- `git apply` (a child process) is what
 * streams the file from its path, both for the dry run and the real
 * apply -- so there is no read in this process for an open descriptor to
 * protect; git's own handling of the path it is given governs from
 * there.
 *
 * `label` names the option in the message: `-p/--patch` for the single
 * probe, the plan's own path (`plan.mutants[2].patch`) for a plan.
 */
export function patchUnusableReason(
  patchPath: string,
  label = "-p/--patch",
): string | undefined {
  const absPatchPath = path.resolve(patchPath);
  let patchStat: fs.Stats;
  try {
    patchStat = fs.statSync(absPatchPath);
  } catch {
    return `${label} could not be read: ${absPatchPath}`;
  }
  if (!patchStat.isFile()) {
    return `${label} is not a regular file: ${absPatchPath}`;
  }
  if (patchStat.size > PATCH_MAX_BYTES) {
    return (
      `${label} is ${String(patchStat.size)} bytes, over the ` +
      `${String(PATCH_MAX_BYTES)}-byte cap: ${absPatchPath}`
    );
  }
  try {
    fs.accessSync(absPatchPath, fs.constants.R_OK);
  } catch {
    return `${label} could not be read: ${absPatchPath}`;
  }
  return undefined;
}

/** How many line numbers the `match_ambiguous` refusal of the `-n`
 * derivation lists before closing with "and N more": the full count is
 * always in the message, only the list is capped, so the refusal stays
 * one readable line for a `-M` text that occurs on hundreds of lines.
 * The same 20 the plan-result truncation notice uses above. */
const MATCH_LINE_LIST_CAP = 20;

/** The size bound of the `-n` derivation's read of `--file` (see the
 * derivation in `runProbePipeline`): the same 8 MiB `-p/--patch`'s
 * `PATCH_MAX_BYTES` cap uses. The derivation exists to save the caller
 * a `-n` on an ordinary source file, not to slurp whatever `--file`
 * names, so a file over the bound is never read for it: the run refuses
 * as a usage error and says to pass `-n`, which reads the file anyway
 * (the mutation itself must). A writer-less FIFO, by contrast, is never
 * read at all -- the derivation checks metadata (`statSync`,
 * `isFile()`) before opening anything, exactly like `patchUnusableReason`
 * does for `-p`. */
const MATCH_DERIVATION_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Runs the full probe pipeline: containment -> lock -> stale-marker
 * recovery -> baseline -> mutate -> pre+test -> restore -> verify ->
 * classify. Setup through baseline is `setup.ts`'s `openRunSetup`, which
 * `probePlan` runs too; the mutate -> test -> restore -> classify step
 * is `step.ts`'s `prepareMutant`/`runMutantAttempt`, which `probePlan`
 * runs once per mutant. See `probePlan`'s docblock for the invariants
 * that split holds to.
 *
 * Exported as `probe` below wrapped in a `totalDurationMs` measurement;
 * this is the pipeline itself, kept as its own function so every one of
 * its many return points (including the `finally` block's
 * emergency-restore path) stays exactly as it was rather than each
 * having to compute and attach the duration itself.
 */
async function runProbePipeline(
  opts: ProbeOptions,
): Promise<Omit<ProbeResult, "totalDurationMs">> {
  const warnings: string[] = [];
  const isolationField = emptyIsolationField(opts.isolation);

  // `--allow-outside` places the scratch copy for a `-p` dry run at
  // `--file`'s path relative to the containment root; when `--file` is
  // allowed to resolve outside that root, that relative path can carry
  // `../` components that escape the scratch directory entirely (a real
  // path-traversal risk, not just a usability gap). Rejected outright
  // rather than reworked into a basename-only placement, which would
  // still have to reject any patch whose own diff headers name a
  // different relative path.
  if (opts.form === "patch" && opts.allowOutside) {
    const refusal = "-p/--patch cannot be combined with --allow-outside";
    return {
      status: "usage_error",
      reason: "patch_allow_outside_unsupported",
      refusal,
      warnings: [...warnings, refusal],
      isolation: isolationField,
    };
  }

  const cwd = path.resolve(opts.cwd);
  // `-p/--patch` resolves against `cwd` -- the same base as `--file`
  // (`path.resolve(cwd, opts.file)` below) and a plan entry's `patch`
  // (`runProbePlanPipeline`), so one path spells the same file whichever
  // form names it. Resolved once, here, and used everywhere (the
  // metadata check, the `--file` derivation's `git apply --numstat`, the
  // dry run and real apply through `spec`, and every message that names
  // the patch): a relative `-p` never resolves against the process cwd,
  // which is only the base when `-C` is not given.
  const patchPath =
    opts.patchPath === undefined
      ? undefined
      : path.resolve(cwd, opts.patchPath);
  // Resolve once at the entry boundary. Every downstream writer,
  // worktree cleanup and marker then uses the same absolute scratch root
  // even when the invocation cwd changes between setup phases.
  const logDir = path.resolve(cwd, opts.logDir);
  // The git work-tree root when there is one, else `cwd`: the same value
  // `containmentRoot` computes, kept in two variables because the lock
  // `setup.ts`'s `openRunSetup` takes has to tell "in a repository" from
  // "not in one".
  const gitRoot = findGitRoot(cwd);
  const root = gitRoot ?? path.resolve(cwd);
  // `--timeout` is the caller saying how long any step of this probe may
  // run, so every `git apply` gets that same bound; without one they
  // keep the fixed default, since an apply that hangs would otherwise
  // sit under an in-flight marker forever. Computed here, ahead of where
  // it used to sit (right before the containment/lock block `setup.ts`'s
  // `openRunSetup` runs), because the `-p` derivation immediately below
  // runs its own `git apply --numstat` and needs the same bound. That
  // derivation (both the `--file` numstat listing and the `-n`
  // hunk-header read) runs before `setup.ts`'s `openRunSetup` (via
  // `session.ts`'s `createRunController`) creates its `execController`,
  // so unlike every later `git apply`/test invocation in this function
  // it is not wired to the signal handler's abort; `--timeout`
  // (`gitApplyTimeoutMs`) is the only bound on how long it may run.
  const gitApplyTimeoutMs = opts.timeoutMs ?? DEFAULT_GIT_APPLY_TIMEOUT_MS;

  // `-p/--patch` derives `--file` from the single path `git apply
  // --numstat` reports the patch touches, resolved against the
  // containment root -- `root`, never `cwd`, since they differ when
  // `--cwd` is a subdirectory of the repository, and never the patch
  // file's own directory, since a patch is portable and carries no base
  // directory of its own. It has to run before the containment check
  // `setup.ts`'s `openRunSetup` makes, which needs `displayFile`. Two or
  // more touched paths without
  // an explicit `--file` is ambiguous and refused outright, rather than
  // guessed at: the caller has to say which one is the mutation target.
  //
  // `-n/--line` is NOT derived here (the `match` form's own derivation,
  // from a unique `-M/--match` occurrence, runs once `displayFile` is
  // known, below), and for the `patch` form it is not
  // required at all: the line a patch changes is whatever the applied
  // diff changed, which the dry run below reports back as
  // `computed.line`. Nothing between here and there needs it.
  let displayFile: string;
  let line = opts.line;
  let derivationLogPaths: string[] = [];
  // Check the `-p/--patch` path once here, before anything else looks
  // at it: an unusable `-p` (missing, a directory or another
  // non-regular file, unreadable permissions, or larger than this
  // package accepts) is a caller usage error, not something for `git
  // apply --numstat` to diagnose. Without this check, a bad `-p` given
  // without `--file` fell into the `--file` derivation's own `git apply
  // --numstat` failure below and came back as
  // `inconclusive`/`mutant_not_applicable` ("failed to parse the
  // patch") -- a diagnosis that points at the patch's *content*, not at
  // the path itself being wrong. Doing it once, ahead of the numstat
  // listing (and ahead of the lock, the in-flight marker and any
  // worktree, so a refusal here leaves nothing behind), means every
  // path that hands this patch to `git apply` -- `--file` derivation,
  // the dry run, the real apply -- shares the same `patch_not_readable`
  // diagnosis instead of several different ones.
  //
  // Every check there is metadata-only; see `patchUnusableReason` for
  // why nothing here opens the patch or reads its bytes.
  if (opts.form === "patch") {
    const unusable = patchUnusableReason(patchPath ?? "");
    if (unusable !== undefined) {
      return {
        status: "usage_error",
        reason: "patch_not_readable",
        refusal: unusable,
        warnings: [...warnings, unusable],
        isolation: isolationField,
      };
    }
  }
  if (opts.file !== undefined) {
    displayFile = path.resolve(cwd, opts.file);
  } else if (opts.form === "patch") {
    const listing = await listPatchTouchedPaths(patchPath ?? "", logDir, {
      timeoutMs: gitApplyTimeoutMs,
    });
    derivationLogPaths = [listing.logPath];
    if (!listing.ok) {
      return {
        status: "inconclusive",
        reason: listing.reasonCode ?? "mutant_not_applicable",
        refusal: listing.reason,
        warnings: [...warnings, listing.reason],
        isolation: isolationField,
        dryRunLogPaths: derivationLogPaths,
      };
    }
    if (listing.paths.length !== 1) {
      const refusal =
        `-p/--patch touches ${listing.paths.length} paths and no --file ` +
        `names which one to mutate: ${listing.paths.join(", ")}`;
      return {
        status: "usage_error",
        reason: "patch_file_ambiguous",
        refusal,
        warnings: [...warnings, refusal],
        isolation: isolationField,
        dryRunLogPaths: derivationLogPaths,
      };
    }
    displayFile = path.resolve(root, listing.paths[0]);
    const baseHint = derivedFileBaseHint(listing.paths[0], root, cwd);
    if (baseHint !== undefined) {
      const refusal = `--file (derived from the patch) not found: ${displayFile}; ${baseHint}`;
      return {
        status: "usage_error",
        reason: "file_not_found",
        refusal,
        warnings: [...warnings, refusal],
        isolation: isolationField,
        dryRunLogPaths: derivationLogPaths,
      };
    }
  } else {
    const refusal =
      "--file is required unless -p/--patch derives it from a single-path patch";
    return {
      status: "usage_error",
      reason: "file_required",
      refusal,
      warnings: [...warnings, refusal],
      isolation: isolationField,
    };
  }
  // A `match` run with no `-n/--line` gets one from its own `-M` text
  // before the requirement below is enforced: when exactly one line of
  // the file contains the text, that line is the only one the run could
  // honestly mean, so the probe continues as if `-n <that line>` had
  // been given (the derived number lands in `mutant.line` like an
  // explicit one, and a `warnings` entry says it was derived). No line
  // containing the text is `match_not_found`; several are
  // `match_ambiguous`, listing the numbers (capped at
  // `MATCH_LINE_LIST_CAP`) and asking for `-n`. The read is of
  // `displayFile` itself -- the same resolution the mutation and every
  // later check use, before any isolation copy exists -- and it counts
  // LINES (see `matchLineNumbers`). Both refusals fire before the
  // lock, the marker and any worktree exist, so neither leaves anything
  // behind.
  //
  // What the derivation reads is bounded the way `patchUnusableReason`
  // bounds `-p`: metadata checks first, bytes only for a file the run
  // could honestly mutate. `--file` is resolved exactly as the mutation
  // resolves it (`resolveDeepestExisting`, judged against
  // `resolveDeepestExisting(root)` by `isPathContained`, `--allow-outside`
  // skipping the containment rule exactly as `setup.ts`'s own check
  // does), then `statSync`ed, and the search runs only for a regular
  // file of at most `MATCH_DERIVATION_MAX_BYTES`. Anything the
  // derivation declines -- outside the containment root, not a regular
  // file (a FIFO, a directory), not stat-able -- is never read (an
  // unbounded read of a writer-less FIFO blocks forever, a `/dev/zero`
  // read never ends, and answering the refusal below for a file the
  // containment check would reject would disclose its line numbers
  // before the refusal that should name the file instead): the run is
  // deferred past `line_required` below so the existing checks answer
  // it with their existing reasons -- `file_outside_root`, the
  // not-a-regular-file refusal, `file_not_found` -- exactly as the same
  // run with an explicit `-n` answers. Over the size cap the file IS
  // stat-able and regular, so nothing downstream would refuse it for
  // its size: the derivation refuses instead, a usage error naming the
  // file and saying to pass `-n`. A file that passes every metadata
  // check but fails only the READ (a permissions failure on a regular
  // file) is deferred like the shapes above: nothing was read, so the
  // run goes on to the read the mutation itself makes, and that read's
  // own failure answers, exactly as with an explicit `-n` -- never a
  // request for a `-n` that would not help. An empty `-M` text is never
  // searched either: `String.includes("")` is true for every line, so
  // the search would answer `match_ambiguous` for any multi-line file;
  // instead `line` is set to 1 (every existing file has at least one
  // line, and no mutant is ever computed for an empty `-M`: every line
  // carries the same refusal). That is past `line_required` and into
  // `computeMatch`'s existing "-M/--match text must not be empty"
  // refusal -- the same one the same run with an explicit `-n` gets,
  // and it names no line number itself.
  let derivationDeferred = false;
  if (
    opts.form === "match" &&
    line === undefined &&
    opts.matchText !== undefined
  ) {
    let derivationContent: string | undefined;
    if (opts.matchText === "") {
      line = 1;
    } else {
      const derivationFile = resolveDeepestExisting(displayFile);
      let derivationStat: fs.Stats | undefined;
      // `--allow-outside` combined with an effective `worktree`
      // isolation is refused by `setup.ts`
      // (`worktree_allow_outside_unsupported`) before any containment
      // check, so the derivation must not read anything for that run:
      // it defers and that refusal answers, as with an explicit `-n`.
      const derivationWorktreeRefusal =
        opts.allowOutside === true &&
        opts.isolation === "worktree" &&
        gitRoot !== undefined;
      if (derivationWorktreeRefusal) {
        derivationStat = undefined;
      } else if (
        opts.allowOutside ||
        isPathContained(resolveDeepestExisting(root), derivationFile)
      ) {
        try {
          derivationStat = fs.statSync(displayFile);
        } catch {
          derivationStat = undefined;
        }
      }
      if (derivationStat === undefined) {
        derivationDeferred = true;
      } else if (!derivationStat.isFile()) {
        derivationDeferred = true;
      } else if (derivationStat.size > MATCH_DERIVATION_MAX_BYTES) {
        const refusal = `--file ${displayFile} is ${String(derivationStat.size)} bytes, over the ${String(MATCH_DERIVATION_MAX_BYTES)}-byte cap for the -n derivation: pass -n/--line to name the line to mutate`;
        return {
          status: "usage_error",
          reason: "line_required",
          refusal,
          warnings: [...warnings, refusal],
          isolation: isolationField,
          dryRunLogPaths: derivationLogPaths,
        };
      } else {
        try {
          derivationContent = fs.readFileSync(displayFile, "utf8");
        } catch {
          derivationDeferred = true;
        }
      }
    }
    if (derivationContent !== undefined) {
      const hits = matchLineNumbers(derivationContent, opts.matchText);
      if (hits.length === 1) {
        line = hits[0];
        warnings.push(
          `${MATCH_LINE_DERIVATION_NOTICE_PREFIX} line ${String(line)} of ${displayFile}`,
        );
      } else if (hits.length === 0) {
        const refusal = `-M/--match text ${JSON.stringify(opts.matchText)} occurs on no line of ${displayFile}`;
        return {
          status: "usage_error",
          reason: "match_not_found",
          refusal,
          warnings: [...warnings, refusal],
          isolation: isolationField,
          dryRunLogPaths: derivationLogPaths,
        };
      } else {
        const listed = hits.slice(0, MATCH_LINE_LIST_CAP);
        const more = hits.length - listed.length;
        const refusal = `-M/--match text ${JSON.stringify(opts.matchText)} occurs on ${String(hits.length)} lines of ${displayFile}: ${listed.join(", ")}${
          more > 0 ? `, and ${String(more)} more` : ""
        }; pass -n/--line to name the line to mutate`;
        return {
          status: "usage_error",
          reason: "match_ambiguous",
          refusal,
          warnings: [...warnings, refusal],
          isolation: isolationField,
          dryRunLogPaths: derivationLogPaths,
        };
      }
    }
  }
  // `patch` is exempt: its line comes from the applied diff, so there is
  // nothing for the caller to be required to supply; a `match` run
  // reached here without one only when it got no `-M` text to derive
  // from. A run the derivation DECLINED to read, or could not read
  // (`derivationDeferred`), is exempt too: it must reach the
  // containment, existence, regular-file and read checks that an
  // explicit `-n` run reaches, so that the file's own problem --
  // `file_outside_root`, the not-a-regular-file refusal,
  // `file_not_found`, the failed read -- is what answers, not a message
  // about the missing `-n`.
  if (line === undefined && opts.form !== "patch" && !derivationDeferred) {
    const refusal = "-n/--line is required";
    return {
      status: "usage_error",
      reason: "line_required",
      refusal,
      warnings: [...warnings, refusal],
      isolation: isolationField,
      dryRunLogPaths: derivationLogPaths,
    };
  }
  // The repo defaults file (stored inside the repository), read on every
  // invocation and merged ahead
  // of `opts.links` (`--link`): "defaults file, then plan, then CLI",
  // all three additive, never overriding one another (a single probe
  // has no plan of its own; see `probePlan` for the three-source form).
  const defaultsFile = readDefaultsFile(root);
  if (!defaultsFile.ok) {
    return {
      status: "usage_error",
      reason: defaultsFile.reason,
      refusal: defaultsFile.message,
      warnings: [...warnings, defaultsFile.message],
      isolation: isolationField,
      dryRunLogPaths: derivationLogPaths,
    };
  }
  const manifestLinks = trustedManifestLinks(root);
  warnings.push(...manifestLinks.warnings);
  const mergedLinks = mergeLinkSources([
    {
      base: root,
      basePhrase: "the repository root",
      values: defaultsFile.links,
      namedIn: `the "link" list of ${defaultsFile.path}`,
      remedy: `remove the entry from ${defaultsFile.path}`,
    },
    manifestLinkGroup(root, manifestLinks.values),
    {
      base: cwd,
      basePhrase: "the invocation cwd",
      values: opts.links ?? [],
      remedy: "drop --link",
    },
  ]);
  // Containment and the lock/marker key are resolved through realpath
  // (before either check), so an in-repo symlink pointing outside the
  // root cannot be used to mutate a file the containment check would
  // otherwise have refused. Everything else (the mutation itself,
  // hashing, `mutant.file`, warnings) keeps using the display paths:
  // writes through a symlink already reach the same physical file, and
  // showing the user's own path (rather than a resolved realpath, which
  // can differ even with no symlink involved, e.g. macOS's `/var` ->
  // `/private/var`) is what "display the user path" means here.
  const realRoot = resolveDeepestExisting(root);
  // The same `-i worktree` -> `-i inplace` fallback `setup.ts` applies
  // (no real git work tree to branch a worktree off of), computed here
  // too: `--allow-outside` disables the later, root-wide containment
  // check ONLY for the isolation mode that actually runs, so whether the
  // existence check below must run for an out-of-root value itself
  // depends on the EFFECTIVE mode, not the one the caller asked for.
  const effectiveIsolationForLinks =
    opts.isolation === "worktree" && gitRoot === undefined
      ? "inplace"
      : opts.isolation;
  // Fails closed before anything about isolation is set up (GitHub
  // issue #242): a `--link`/plan/defaults-file value whose source is
  // not an existing directory would otherwise reach the worktree sync
  // and either be linked as a dangling symlink or silently skipped,
  // depending on the sync's own ordering, neither of which is what an
  // explicitly named source failing to exist should do. `--allow-outside`
  // combined with `-i worktree` is refused outright below
  // (`worktree_allow_outside_unsupported`), so `checkOutsideRootExistence`
  // is false there and this existence check keeps deferring to that
  // later refusal instead of preempting it with a different reason (see
  // `firstLinkSourceRefusal`'s own docblock for what each branch
  // decides).
  const checkOutsideRootExistence =
    opts.allowOutside === true && effectiveIsolationForLinks !== "worktree";
  const linkSourceRefusal = firstLinkSourceRefusal(
    mergedLinks,
    root,
    realRoot,
    checkOutsideRootExistence,
    opts.allowOutside === true,
  );
  if (linkSourceRefusal !== undefined) {
    return {
      status:
        linkSourceRefusal.reason === "file_outside_root"
          ? "inconclusive"
          : "usage_error",
      reason: linkSourceRefusal.reason,
      refusal: linkSourceRefusal.message,
      warnings: [...warnings, linkSourceRefusal.message],
      isolation: isolationField,
      dryRunLogPaths: derivationLogPaths,
    };
  }

  const absFile = resolveDeepestExisting(displayFile);
  const links = mergedLinks.map((link) => ({
    display: link.value,
    // `firstLinkSourceRefusal` above already refused any repository-content
    // link whose chain cannot be placed, so `resolveLinkSourceTarget` is
    // never `undefined` for one of those here. An operator's own `--link`
    // is not walked there (it keeps its documented latitude), so the
    // fallback is reachable for it alone and is handed the operator's own
    // value, never a readlink-derived path.
    abs:
      resolveLinkSourceTarget(link.value) ?? resolveDeepestExisting(link.value),
    ...(link.namedBy !== undefined ? { namedBy: link.namedBy } : {}),
  }));
  // The `--log-dir` this run's worktree (if any) is created under,
  // recorded in the repository-keyed marker and handed to every
  // `cleanupWorktree` call for this session, the leftover recovery
  // included: a path that git does not (yet, or any more) report as a
  // registered worktree is only ever deleted when it sits under here.
  // Never the log dir a marker recorded: a marker that supplied both
  // the path and the root to check it against would certify itself.
  const wtScratchRoot = logDir;

  // Populated by the shared setup's `beforeBaseline` hook below as soon
  // as each becomes known, so the `finally` block's emergency-restore
  // path can build a full result even when it is reached via a thrown
  // error partway through.
  let mutantField: MutantField | undefined;
  let mutantSummary: string | undefined;
  let verifiedAppliedVia: string | undefined;
  let prepared: Extract<PreparedMutant, { ok: true }> | undefined;
  // Set by the dry run when the `-M` text is not on the named line.
  let refusedLineContent: string | undefined;
  let baseline: ExecPhaseField | undefined;
  // The locks and the run controller, handed over by `openRunSetup` the
  // moment they exist: from then on this function's own `finally` owns
  // the teardown, however the setup ends.
  let context: RunSetupContext | undefined;
  // Captured the moment `openRunSetup` returns successfully (the same
  // point the mutant is applied from), so `finally`'s final rebuild can
  // read `effectiveIsolation`/`preCommand`/`execEnv`/`track` even though
  // `rt` itself is a `const` scoped to the `try` block below. Stays
  // `undefined` on every path where the target was never mutated (a
  // refusal before or during setup), which is exactly when there is
  // nothing for the rebuild to do.
  let capturedRt: FinalRebuildRuntime | undefined;
  // Mirrors `runMutantAttempt`'s own `outcome.restoreFailed` for the one
  // mutant this pipeline applies: read by `finally` to seed
  // `restoreConfirmed`, since a restore that failed on the NORMAL path
  // (through `target.restoreOnce`, inside the `try`) always clears the
  // handler's restore-state slot regardless of whether the restore
  // itself verified -- `finally`'s own `getRestoreState()` check alone
  // cannot see this case, only the true-crash one where the slot was
  // never cleared at all.
  let mutantRestoreFailed = false;
  // Whether the one mutant this pipeline applies ever got as far as
  // running its own `--pre`/test against genuinely mutated content: see
  // `MutantAttemptOutcome.applied`'s own docblock. Stays `false` when the
  // mutant never ran (a refusal before `runMutantAttempt`, `setup.ok`
  // false, capturedRt never even set) or when `runMutantAttempt` itself
  // reports `applied: false` -- both mean the rebuild below has nothing
  // to fix.
  let mutantApplied = false;
  // The array reference the normal-path return hands out as
  // `dryRunLogPaths`, captured so `finally`'s rebuild can fold its own
  // log path into the delivered result instead of leaving it named only
  // in `warnings`. `undefined` on every path that never reached that
  // return statement (a refusal, a thrown error) -- exactly the paths
  // that build no envelope for a log path to join.
  let capturedLogPaths: string[] | undefined;
  // The normal path's result, kept so `finally` can replace it when the
  // final rebuild was cut at the log limit.
  let completed: Omit<ProbeResult, "totalDurationMs"> | undefined;
  // Set by the `catch` below and read by `finally`'s emergency-restore
  // path, so its warning can name what actually triggered the restore
  // instead of just "an unexpected error".
  let caughtError: unknown;
  const spec: MutantStepSpec = {
    form: opts.form,
    line,
    replaceText: opts.replaceText,
    matchText: opts.matchText,
    withText: opts.withText,
    patchPath,
    expect: opts.expect,
    buildDetect: opts.buildDetect,
  };

  try {
    const setup = await openRunSetup({
      cwd,
      root,
      gitRoot,
      realRoot,
      logDir,
      wtScratchRoot,
      isolation: opts.isolation,
      allowOutside: opts.allowOutside ?? false,
      links,
      timeoutMs: opts.timeoutMs,
      maxLogMiB: opts.maxLogMiB ?? DEFAULT_MAX_LOG_MIB,
      gitApplyTimeoutMs,
      testCommand: opts.testCommand,
      preCommand: opts.preCommand,
      env: opts.env,
      requireBaselineEvidence: opts.requireBaselineEvidence,
      passRegex: opts.passRegex,
      exitOnSignal: opts.exitOnSignal ?? false,
      warnings,
      isolationField,
      targets: [
        { displayFile, absFile, label: "--file", subject: "the target" },
      ],
      priorLogPaths: derivationLogPaths,
      // What a single probe has always reported for a target outside the
      // containment root; a plan calls the same finding a usage error.
      outsideRootStatus: "inconclusive",
      onContext: (runContext) => {
        context = runContext;
      },
      // The dry run, before the baseline: the single probe computes its
      // one mutant against the target's original content here, so a
      // mutant that cannot be applied is reported without a baseline
      // ever running, and a `--pre` failure or a target the baseline
      // rewrote still reports the mutant this probe would have applied.
      // A plan computes each of its mutants inside its own loop instead.
      beforeBaseline: async ({ targets, rt }) => {
        const computed = await prepareMutant(rt, targets[0], spec, warnings);
        if (!computed.ok) {
          refusedLineContent = computed.lineContent;
          return {
            ok: false,
            reason: computed.reason,
            ...(computed.message === undefined
              ? {}
              : { message: computed.message }),
            logPaths: computed.logPaths,
          };
        }
        prepared = computed;
        mutantField = computed.mutant;
        mutantSummary = computed.mutantSummary;
        verifiedAppliedVia = computed.verifiedAppliedVia;
        return { ok: true, logPaths: computed.logPaths };
      },
    });
    if (!setup.ok) {
      const { refusal } = setup;
      // `mutant` is gated on `refusal.reportsMutant` (`setup.ts`'s own
      // `REFUSAL_RESULT_SHAPE[refusal.reason].mutant`, read mechanically
      // inside `refuse()`); `mutation_probe` is gated on this same
      // table's `.mutationProbe`, read here a second time -- one
      // contract, keyed on `refusal.reason`, rather than two
      // independently-drifting rules. Both agree for every reason
      // today, but are read separately so a future reason that needs to
      // diverge (report one field but not the other) is one table edit
      // away, not a new per-site flag. Either still requires the mutant
      // to have actually been computed (`mutantField`/`mutantSummary`/
      // `verifiedAppliedVia` set): a refusal whose `reason` maps to
      // `true` here from a point BEFORE `beforeBaseline` ever ran (the
      // dry run's own `aborted`, or the worktree sync's, both of which
      // hardcode `reportsMutant: false` rather than trust this table)
      // still reports neither field, because those variables stay
      // `undefined` on those paths regardless of what the contract says
      // for `"aborted"` -- see `RefusalReason`'s own docblock.
      return {
        status: refusal.status,
        reason: refusal.reason,
        // The refusal's own text rides alongside the warning `refuse()`
        // appended (`setup.ts`), the same carriage every other refusal
        // site makes: `--summary`'s note stays the refusal even when the
        // shared `warnings` array already carried a manifest-link
        // warning, an isolation-fallback notice or the `-n/--line`
        // derivation notice pushed before this refusal.
        ...(refusal.message === undefined ? {} : { refusal: refusal.message }),
        warnings: refusal.warnings,
        ...(refusal.reportsMutant && mutantField !== undefined
          ? { mutant: mutantField }
          : {}),
        ...(REFUSAL_RESULT_SHAPE[refusal.reason].mutationProbe &&
        mutantSummary !== undefined &&
        verifiedAppliedVia !== undefined
          ? {
              mutation_probe: {
                mutant: mutantSummary,
                verified_applied_via: verifiedAppliedVia,
                result: "not_run",
                restored_verified: true,
                reason: refusal.reason,
              },
            }
          : {}),
        ...(refusal.baseline !== undefined
          ? { baseline: refusal.baseline }
          : {}),
        // Only the dry run sets it, and only for `mutant_not_applicable`.
        ...(refusedLineContent !== undefined
          ? { line_content: refusedLineContent }
          : {}),
        isolation: isolationField,
        ...(refusal.logPaths !== undefined
          ? { dryRunLogPaths: refusal.logPaths }
          : {}),
      };
    }
    const { rt, targets, logPaths: stepLogPaths } = setup.run;
    capturedRt = rt;
    baseline = setup.run.baseline;
    const baselineOutput = setup.run.baselineOutput;
    if (prepared === undefined) {
      // Unreachable: `openRunSetup` returns `ok` only past the
      // `beforeBaseline` hook above, which is where this is set. A
      // typed narrowing, and never a silent one.
      throw new Error(
        "internal error: the mutant was not prepared before the baseline",
      );
    }
    const preparedMutant = prepared;

    // (3) marker, (4) apply, pre+test, (5) restore, (6) verify the
    // restore by hash, (7) classify: one mutant, through the same step a
    // plan runs once per mutant.
    const outcome = await runMutantAttempt(
      rt,
      targets[0],
      spec,
      {
        computed: preparedMutant.computed,
        mutant: preparedMutant.mutant,
        mutantSummary: preparedMutant.mutantSummary,
        verifiedAppliedVia: preparedMutant.verifiedAppliedVia,
        logPaths: stepLogPaths,
      },
      warnings,
      baselineOutput,
    );
    mutantRestoreFailed = outcome.restoreFailed;
    mutantApplied = outcome.applied !== false;
    // The exact array reference the return statement below hands out as
    // `dryRunLogPaths`: `finally`'s own rebuild can push this run's log
    // path into it (after the object literal below is already built)
    // and have it show up in the delivered result, since both point at
    // the same array instance.
    capturedLogPaths = outcome.logPaths;
    completed = {
      status: outcome.status,
      reason: outcome.reason,
      warnings,
      ...(outcome.mutant !== undefined ? { mutant: outcome.mutant } : {}),
      ...(outcome.mutation_probe !== undefined
        ? { mutation_probe: outcome.mutation_probe }
        : {}),
      baseline,
      ...(outcome.test !== undefined ? { test: outcome.test } : {}),
      isolation: isolationField,
      dryRunLogPaths: outcome.logPaths,
    };
    return completed;
  } catch (err) {
    caughtError = err;
    throw err;
  } finally {
    let emergencyResult: Omit<ProbeResult, "totalDurationMs"> | undefined;
    // No context means the setup refused (or threw) before it took a
    // lock: nothing was opened, nothing is in flight, and there is
    // nothing to tear down.
    const inFlightRestore = context?.controller.getRestoreState();
    // Whether the target is actually confirmed back at its original
    // content by the time the rebuild below runs: false when the one
    // mutant's own restore (on the normal path, inside `try`) already
    // reported `restoreFailed`, and further overridden below when an
    // in-flight restore reached only through this `finally` block could
    // not be verified either (source state then unknown either way,
    // see `runFinalRebuild`'s own docblock for why both skip the
    // rebuild).
    let restoreConfirmed = !mutantRestoreFailed;
    if (context !== undefined && inFlightRestore) {
      // Reached only when something unwound the stack (a thrown error)
      // while a mutation was still in flight and never went through one
      // of the explicit restore points above. The rule this backstop
      // enforces: no path out of this function may leave the target
      // mutated, whether it returns or throws. A restore failure here
      // still has to surface as `inconclusive`/`restore_failed`, never
      // silently as whatever exception triggered this path.
      const state = inFlightRestore;
      context.controller.setRestoreState(null);
      let restored = false;
      try {
        restored = state.restore();
      } catch {
        restored = false;
      }
      let verified = false;
      if (restored) {
        const hash = await sha256File(state.targetPath).catch(() => undefined);
        verified = hash === state.preHash;
      }
      restoreConfirmed = verified;
      if (verified) {
        removeMarkerFor(state.markerKey);
        // Reached only when a mutation was genuinely in flight (the
        // handler's restore-state slot was armed): whatever interrupted
        // this run, the target really was mutated, so the same rebuild
        // gate that applies to a clean finish applies here too.
        mutantApplied = true;
      } else {
        const causeMessage =
          caughtError instanceof Error
            ? caughtError.message
            : caughtError !== undefined
              ? String(caughtError)
              : undefined;
        // `capturedRt` is set by this point whenever a mutation was
        // genuinely armed for restore (both require `rt` from
        // `openRunSetup`); the object literal fallback exists only
        // for the type checker, not a path this reaches in
        // practice, so every real caller reads the same runtime
        // object rather than a hand-built duplicate of its fields.
        const refusal =
          `restore failed after an unexpected error${
            causeMessage ? ` (${causeMessage})` : ""
          }; ${backupLocationClause(state.backupPath)}` +
          restoreFailedRebuildClause(
            capturedRt ?? {
              preCommand: opts.preCommand,
              effectiveIsolation: isolationField.mode,
            },
          );
        emergencyResult = {
          status: "inconclusive",
          reason: "restore_failed",
          refusal,
          warnings: [...warnings, refusal],
          ...(mutantField ? { mutant: mutantField } : {}),
          ...(mutantSummary && verifiedAppliedVia
            ? {
                mutation_probe: {
                  mutant: mutantSummary,
                  verified_applied_via: verifiedAppliedVia,
                  result: "inconclusive",
                  restored_verified: false,
                },
              }
            : {}),
          ...(baseline ? { baseline } : {}),
          isolation: isolationField,
        };
      }
    }
    // The final rebuild (inplace only, only when `--pre` was given):
    // runs once the target's restore is confirmed, before the worktree
    // cleanup and lock release below, so a concurrent probe on the same
    // repository never observes the lock as free while this run's
    // build output might still reflect the last mutant. `restoreConfirmed`
    // is false only through the `!verified` branch above, which already
    // set `emergencyResult` with its own snapshot of `warnings` -- the
    // two are mutually exclusive, so there is no snapshot to patch here.
    // `mutantApplied` gates out a run whose one mutant never got past a
    // never-applied reason (`mutant_not_applicable`, `git_apply_timeout`,
    // an aborted real `git apply`): there is no stale build output to
    // fix. `finalRebuildOrWarn` itself skips the rebuild attempt (it
    // would just be SIGKILLed against an already-aborted run) and pushes
    // the library-caller-only warning instead when the run's own signal
    // is already aborted -- the CLI's own signal handler (`exitOnSignal:
    // true`) calls `process.exit` before this `finally` block is ever
    // reached, so it never gets here to warn (see docs/probe.md/SKILL
    // note on the two distinct reasons a rebuild is skipped).
    {
      const { logPath: rebuildLogPath, logCapped: rebuildCapped } =
        await finalRebuildOrWarn(capturedRt, warnings, {
          restoreConfirmed,
          mutantApplied,
        });
      if (rebuildCapped && completed !== undefined) {
        emergencyResult = afterCappedRebuild(completed);
      }
      // Folds this run's own log into the already-built envelope's
      // `dryRunLogPaths`, via the shared array reference `capturedLogPaths`
      // captured above: the object literal that names this array as
      // `dryRunLogPaths` was already returned by this point on the
      // normal path, but pushing into the SAME array still reaches it.
      if (rebuildLogPath !== undefined && capturedLogPaths !== undefined) {
        capturedLogPaths.push(rebuildLogPath);
      }
    }
    // Runs on every exit path (a normal return, a thrown error, or the
    // emergency-restore path above) and is idempotent: a signal handler
    // that already ran it leaves this a no-op. Cleanup happens before
    // the lock is released, so a concurrent probe on the same repository
    // never observes the lock as free while this run's worktree removal
    // is still in flight.
    if (context !== undefined) {
      await context.controller.cleanupWtSession();
      context.controller.crashHandlers.remove();
      context.releaseLocks();
    }
    if (emergencyResult) return emergencyResult;
  }
}

/** Refuses a library caller's `maxLogMiB` the CLI's own parser would
 * refuse, before anything runs. */
function requireLogLimit(value: number | undefined): void {
  if (value !== undefined && !isLogLimitMiB(value)) {
    throw new UsageError(
      `probe: maxLogMiB must be a positive number of mebibytes (got ${String(value)})`,
    );
  }
}

/** The single probe's result when the final `--pre` rebuild was cut at
 * the log limit: the run did not conclude, so neither its status nor its
 * `mutation_probe` goes on reading `killed` or `survived`. */
function afterCappedRebuild(
  result: Omit<ProbeResult, "totalDurationMs">,
): Omit<ProbeResult, "totalDurationMs"> {
  const probe = result.mutation_probe;
  return {
    ...result,
    status: "inconclusive",
    reason: "log_cap",
    ...(probe !== undefined
      ? {
          mutation_probe: {
            mutant: probe.mutant,
            verified_applied_via: probe.verified_applied_via,
            result: "inconclusive",
            restored_verified: probe.restored_verified,
          },
        }
      : {}),
  };
}

/**
 * Runs one mutation probe: mutate a line (or apply a patch), confirm the
 * unmutated test passes first (the baseline), run the test against the
 * mutant, restore the file, and classify the result. See
 * `runProbePipeline` above for the pipeline itself; this wrapper only
 * adds `totalDurationMs`, measured across the whole call so every branch
 * (a normal return, a refusal before any mutant ran, or the `finally`
 * block's emergency-restore path) reports the same wall-clock total.
 */
export async function probe(opts: ProbeOptions): Promise<ProbeResult> {
  requireLogLimit(opts.maxLogMiB);
  const start = Date.now();
  let result: Omit<ProbeResult, "totalDurationMs">;
  try {
    result = await runProbePipeline(opts);
  } catch (err) {
    if (!(err instanceof UnresolvablePathError)) throw err;
    const refusal = unresolvablePathMessage(err);
    result = {
      status: "inconclusive",
      reason: "file_outside_root",
      refusal,
      warnings: [refusal],
      isolation: emptyIsolationField(opts.isolation),
    };
  }
  return {
    ...result,
    ...(opts.env !== undefined && Object.keys(opts.env).length > 0
      ? { env: redactEnvOverrides(opts.env) }
      : {}),
    totalDurationMs: Date.now() - start,
  };
}

/** Options for one `--plan` run: the mutants, their test commands,
 * and the run-shaping values already resolved (a plan file's own values
 * and any command-line override are reconciled by the caller, see
 * `cli.ts`). */
export interface ProbePlanOptions {
  /** At least one; applied in this order, never in parallel. */
  mutants: PlanMutantSpec[];
  /** The plan-level test command: what every mutant without its own
   * (`PlanMutantSpec.testCommand`) is measured with. Required unless
   * every mutant names its own; a mutant left with no command at all is
   * refused `plan_invalid` before anything runs. */
  testCommand?: string;
  preCommand?: string;
  isolation: IsolationMode;
  /** The plan-level default; a mutant's own `expect` wins over it. */
  expect: ExpectVerdict;
  /** The plan-level build-detection default (`false` turns it off);
   * a mutant's own `buildDetect` wins over it. The CLI resolves
   * `--no-build-detect` and the plan file's `build_detect` into this
   * value. Absent means on. */
  buildDetect?: boolean;
  timeoutMs?: number;
  /** Same meaning and default as `ProbeOptions.maxLogMiB`. */
  maxLogMiB?: number;
  /** `--link`, relative to `cwd`: an operator's own values. */
  links?: string[];
  /** The plan file's own `link` entries, relative to the repository
   * root, kept SEPARATE from `links` rather than pre-merged by the
   * caller: they are repository content unless the plan file lies
   * outside the containment root (`planRealPath`), and the link policy
   * holds repository-content links to a stricter rule than an
   * operator's own `--link` (see `link-policy.ts`). */
  planLinks?: string[];
  /** The plan file's path, named in a warning about one of its own
   * `link` entries. */
  planPath?: string;
  /** The plan file's realpath, as `parsePlanFile` verified it
   * (`PlanParseResult.realPath`). Together with `planPath` it decides
   * whether the plan's `link` is repository content or operator input
   * (`linkSourceIsOperatorInput`); left out, the plan is repository
   * content, which is also what every caller that did not read the plan
   * from a file gets. */
  planRealPath?: string;
  allowOutside?: boolean;
  cwd: string;
  logDir: string;
  /** `--env NAME=VALUE` overrides (unmerged), command-line only (a plan
   * file has no key for this): applied to the baseline and to every
   * mutant's own run, the same as `ProbeOptions.env` for the single
   * form, since `openRunSetup` and the exec calls it seeds are the
   * identical shared code either way (see `probePlan`'s own docblock,
   * invariant I6). They go on top of `callerCommandEnv()` (`git-env.ts`),
   * the environment the commands get without them. */
  env?: Record<string, string>;
  /** Opt-in `--require-baseline-evidence <regex>`, the same as
   * `ProbeOptions.requireBaselineEvidence`: this checks each of the
   * plan's baselines (one per distinct test command) before the first
   * mutant is applied -- a command-line value applied to every baseline
   * alike, so there is no second source for it to conflict with. A miss
   * on the first baseline reports the plan's own top-level `status:
   * "inconclusive"`, `reason: "baseline_evidence_not_matched"`, the same
   * unremapped pair `baseline_failed` reports for a plan; a miss on a
   * later one marks only that command's mutants `not_run` with that
   * reason (see docs/probe.md's `--plan` section). */
  requireBaselineEvidence?: RegExp;
  /** Opt-in success predicate, the same as `ProbeOptions.passRegex`:
   * unlike `requireBaselineEvidence` above, this one DOES have a plan-file
   * key (`passWhen.regex`) as well as a CLI flag, since it also decides
   * every mutant's own verdict, not only the plan's baselines --
   * `cli.ts` reconciles the two the same way it reconciles `isolation`/
   * `expect`/`timeout` (a command-line `--pass-regex` wins when given,
   * else the plan file's own `passWhen.regex`), and hands the single
   * resolved value here. */
  passRegex?: RegExp;
  /** See `ProbeOptions.exitOnSignal`: `true` for the CLI, whose process
   * exists to run exactly this plan. */
  exitOnSignal?: boolean;
}

/** A mutant's verdict inside a plan. `not_run` is the honest report for
 * a mutant a terminal failure stopped the plan before reaching: never
 * `inconclusive`, which would claim the mutant was attempted. */
export type PlanMutantStatus =
  "killed" | "survived" | "inconclusive" | "not_run";

export interface PlanMutantResult {
  /** Position in the plan's own `mutants` array, so a result is
   * traceable back to the entry that produced it even when several
   * mutants share a file. */
  index: number;
  file: string;
  expect: ExpectVerdict;
  /** The plan entry's own `reason` for its `expect`, when it gave one
   * (see `PlanMutantSpec.expectReason`); carried so the summary can show
   * why an `expect: "pass"` mutant is expected to survive. Absent when
   * the entry gave none. */
  expect_reason?: string;
  status: PlanMutantStatus;
  reason?: string;
  /** This mutant's own warnings; the plan's setup and teardown warnings
   * stay on the plan. */
  warnings: string[];
  /** The computed mutant, or -- for a `mutant_not_applicable` row of a
   * named-line form -- just the line the mutant named: the line was
   * known, only the mutation could not be computed on it, so nothing
   * else about the mutant is claimed. Every other field is optional
   * exactly for that line-only record. */
  mutant?: MutantField | (Partial<MutantField> & { line: number });
  mutation_probe?: MutationProbeField;
  test?: TestPhaseField;
  /** See `ProbeResult.line_content`. */
  line_content?: string;
  /** Exec log paths this mutant produced (its dry run, its real apply). */
  logs: string[];
  /** The test command this mutant is measured with: its own, else the
   * plan's, as its baseline group runs it (the group's first spelling,
   * see `PlanBaselineField`). A string, unlike `test`, which is the
   * mutant run's own phase object. */
  test_command: string;
  /** Position in `ProbePlanResult.baselines` of the baseline this mutant
   * is measured against. */
  baseline_index: number;
}

/** One baseline of a plan: one per distinct test command (compared once
 * trimmed, so `npm test` and `npm test ` are one), in the order the
 * commands first appear in the plan's own `mutants`. */
export interface PlanBaselineField {
  /** Its own position in `ProbePlanResult.baselines`. */
  index: number;
  /** The command this baseline and its mutants run, as first spelled. */
  command: string;
  /** `passed`: its mutants were measured against it. `failed`: it (or
   * the `--pre` ahead of it) ran, and its mutants are `not_run` with
   * `reason` as theirs. `not_run`: the plan ended before it (no
   * `reason`), or it could not be started at all (`reason:
   * "pycache_isolation_failed"`, carried by its mutants too). */
  status: "passed" | "failed" | "not_run";
  reason?: string;
  /** The baseline test phase's own fields, once that phase ran. */
  exitCode?: number | null;
  durationMs?: number;
  logPath?: string;
  timedOut?: boolean;
  /** The `index` of every plan mutant measured against it, in plan
   * order. */
  entries: number[];
}

export interface PlanSummaryField {
  total: number;
  killed: number;
  survived: number;
  /** Mutants that ran to an inconclusive end, EXCEPT the `build_failed`
   * ones below: those are counted on their own, so `total` is `killed +
   * survived + inconclusive + not_run + build_failed`. */
  inconclusive: number;
  not_run: number;
  /** How many of `results` carry `mutation_probe.result:
   * "build_failed"`: the mutant's test command failed because the build
   * broke (a compile error), so nothing measured the mutant. Never
   * folded into `killed` (the exit code alone would read it as a kill)
   * and, like every inconclusive result, it carries no `expectation`
   * and keeps a plan from concluding. Only the go, tsc and vitest
   * output shapes are recognized (see `build-failure.ts`). */
  build_failed: number;
  /** How many of `results` carry `mutation_probe.expectation: "met"` /
   * `"violated"` -- present alongside a real `killed`/`survived`
   * verdict only. Every attempted mutant runs under some expect (its
   * own, else the plan's, else the CLI default `fail`), so `met +
   * violated` always equals `killed + survived`; `inconclusive` and
   * `not_run` results carry neither and account for the whole
   * difference from `total`. A plan-level `status: "survived"` is
   * driven by `violated` being non-zero, not by raw `survived`, so
   * this pair is what actually explains that verdict when it disagrees
   * with the raw `killed`/`survived` counts above (an `expect: "pass"`
   * mutant that `survived`, i.e. `met`, contributes to `survived` here
   * but not to `violated`). */
  met: number;
  violated: number;
  /** How many of the `killed` results carry `mutation_probe.build_detection:
   * "ambiguous"` / `"skipped"`: kills build-failure detection could not
   * settle (see `MutationProbeField.build_detection`). They stay counted
   * in `killed` and in `met`/`violated`; these two say how many of those
   * are not plain kills. `summary` is held out of the envelope reduction,
   * so the counts survive when the marked rows themselves are cut. */
  build_detection_ambiguous: number;
  build_detection_skipped: number;
}

export interface ProbePlanResult {
  status: ProbeStatus;
  reason?: string;
  /** The refusal's own message, set at every `refuse()` refusal that
   * carries one (and the emergency-restore path), for the same reason as
   * `ProbeResult.refusal`: the `--summary` note of a refused plan must
   * be the refusal's text even when a warning pushed before it sits
   * earlier in `warnings`. Not part of the envelope. */
  refusal?: string;
  warnings: string[];
  /** The `--env NAME=VALUE` overrides this plan was given (redacted by
   * `redactEnvOverrides`), present whenever at least one was given --
   * the same as `ProbeResult.env` for the single form, set once by the
   * exported `probePlan` wrapper from `opts.env` directly, so a caller
   * sees the overrides it asked for even on a run whose baseline never
   * got far enough to apply a mutant at all. */
  env?: Record<string, string>;
  /** The plan's first baseline (`baselines[0]`'s test phase): the one
   * every mutant was measured against when the plan names one test
   * command; absent when the plan never reached it. */
  baseline?: ExecPhaseField;
  /** One per distinct test command, always present (one entry for a plan
   * naming a single command); see `PlanBaselineField`. */
  baselines: PlanBaselineField[];
  results: PlanMutantResult[];
  summary: PlanSummaryField;
  /** The plan's own verdict as an expectation aggregate, in the same
   * vocabulary `mutation_probe.expectation` uses for one mutant: `"met"`
   * once the plan concluded (`status` is `killed` or `survived`) and
   * every mutant's own expectation was met (`violated` count 0, the same
   * count `status` itself is derived from below), `"violated"` once the
   * plan concluded and at least one mutant's expectation was violated.
   * Absent when the plan did not conclude (`status: "inconclusive"`,
   * whatever the `reason`): nothing was aggregated. This is additive,
   * not a replacement for `status`: `status`'s own word already carries
   * the aggregate (see the invariant note on `violatedCount` below), but
   * spells it in the raw per-mutant vocabulary (`killed`/`survived`)
   * that a reader who has not yet read this module's own comments can
   * misread as the raw, unaggregated outcome -- the exact misreading a
   * dogfood run once reported. `expectation` names the same aggregate in
   * the unambiguous `met`/`violated` words instead, so a caller can read
   * the plan's own verdict without also carrying the `status` caveat. */
  expectation?: "met" | "violated";
  isolation: IsolationField;
  /** Exec log paths the plan's own setup produced (the worktree sync);
   * a mutant's own logs stay on its result. */
  dryRunLogPaths?: string[];
}

function summarize(results: PlanMutantResult[]): PlanSummaryField {
  const isBuildFailed = (r: PlanMutantResult): boolean =>
    r.mutation_probe?.result === "build_failed";
  const count = (status: PlanMutantStatus): number =>
    results.filter((r) => r.status === status && !isBuildFailed(r)).length;
  const countExpectation = (expectation: "met" | "violated"): number =>
    results.filter((r) => r.mutation_probe?.expectation === expectation).length;
  const countDetection = (state: "ambiguous" | "skipped"): number =>
    markedIndices(results, state).length;
  return {
    total: results.length,
    killed: count("killed"),
    survived: count("survived"),
    inconclusive: count("inconclusive"),
    not_run: count("not_run"),
    build_failed: results.filter(isBuildFailed).length,
    met: countExpectation("met"),
    violated: countExpectation("violated"),
    build_detection_ambiguous: countDetection("ambiguous"),
    build_detection_skipped: countDetection("skipped"),
  };
}

/** The plan indices of the results whose kill carries the given
 * `build_detection` marker, in plan order. */
function markedIndices(
  results: PlanMutantResult[],
  state: "ambiguous" | "skipped",
): number[] {
  return results
    .filter((r) => r.mutation_probe?.build_detection === state)
    .map((r) => r.index);
}

/** Most mutant indices one kind lists in the plan warning below: top-level
 * `warnings` are never cut by the envelope reduction, so the list is
 * bounded here. */
const MAX_MARKED_INDICES_LISTED = 20;

/**
 * The one top-level warning of a plan in which build-failure detection
 * could not settle some kills, naming those mutants by plan index;
 * `undefined` when there is none. Each such mutant's own warning (the
 * matched line, the cause, the log) sits in `results[i].warnings`, which a
 * reduced envelope cuts together with the row, so the plan says it once
 * where the reduction never reaches.
 */
export function buildDetectionPlanWarning(
  results: PlanMutantResult[],
): string | undefined {
  const kinds = (["ambiguous", "skipped"] as const).flatMap((state) => {
    const indices = markedIndices(results, state);
    if (indices.length === 0) return [];
    const listed = indices
      .slice(0, MAX_MARKED_INDICES_LISTED)
      .map((index) => `#${String(index)}`)
      .join(", ");
    const more = indices.length - MAX_MARKED_INDICES_LISTED;
    return [
      {
        count: indices.length,
        text: `${state} for ${listed}${more > 0 ? ` (and ${String(more)} more)` : ""}`,
      },
    ];
  });
  if (kinds.length === 0) return undefined;
  const total = kinds.reduce((sum, kind) => sum + kind.count, 0);
  return `build-failure detection could not settle ${String(total)} killed mutant${total === 1 ? "" : "s"} (by plan index): ${kinds.map((kind) => kind.text).join("; ")}; each verdict stays killed, see the mutant's own warnings in plan.results (in the full result when the envelope is reduced) and its log, or use --no-build-detect`;
}

/**
 * Runs a list of mutants against one baseline per distinct test command
 * (a mutant's own, else the plan's; compared once trimmed), in order,
 * each applied and then restored before the next is applied. The
 * pipeline is the single probe's, not a copy of it: the setup through
 * the first command's baseline is `openRunSetup`, the very function
 * `probe()` calls; every further command's baseline runs through the
 * same `runBaselineGate` that one did; and the mutate -> pre+test ->
 * restore -> verify -> classify step is `prepareMutant`/
 * `runMutantAttempt`, likewise shared, run once per mutant between that
 * setup and one shared teardown, under its own command's runtime and
 * against its own command's baseline output.
 *
 * The invariants this split holds to:
 *
 * - I1 exactly one baseline per distinct test command (so exactly one for
 *   a plan naming one command, whose run is unchanged by this), every one
 *   of them run before any mutant is applied.
 * - I2 the target is restored, and that restore verified by hash, before
 *   the next mutant is applied; the loop re-hashes the target itself
 *   before every apply, so a restore that silently did not happen stops
 *   the plan instead of letting mutant N+1 land on mutant N's content.
 * - I3 a restore that could not be verified is terminal: nothing further
 *   is applied and every remaining mutant is reported `not_run`, with
 *   the marker and the backup left exactly as the single probe leaves
 *   them.
 * - I4 the worktree is synced once per plan and cleaned up once, however
 *   the plan ends.
 * - I5 a signal restores the in-flight mutant and ends the plan: the
 *   handler owns the CURRENT mutant's restore state at every moment
 *   (`runMutantAttempt` re-arms it before each apply and clears it after
 *   each verified restore), and the loop stops rather than starting the
 *   next mutant. On the CLI the handler ends the process itself, with
 *   exit 130/143 and no output.
 * - I6 the single-probe path is unchanged: `probe()` runs the same
 *   setup, the same one step, and the same teardown it always did --
 *   which is now literally the same code, so a refusal a plan makes and
 *   the one a single probe makes for the same reason cannot drift apart
 *   again (they had: a target the baseline rewrote left its backup
 *   behind here and not there).
 */
async function runProbePlanPipeline(
  opts: ProbePlanOptions,
): Promise<ProbePlanResult> {
  const warnings: string[] = [];
  const isolationField = emptyIsolationField(opts.isolation);
  const cwd = path.resolve(opts.cwd);
  // Keep plan runs identical to single probes: resolve the caller's
  // relative log directory exactly once before any setup work begins.
  const logDir = path.resolve(cwd, opts.logDir);
  const gitRoot = findGitRoot(cwd);
  const root = gitRoot ?? path.resolve(cwd);
  const realRoot = resolveDeepestExisting(root);
  const gitApplyTimeoutMs = opts.timeoutMs ?? DEFAULT_GIT_APPLY_TIMEOUT_MS;
  const wtScratchRoot = logDir;

  // Every mutant's test command, resolved: its own, else the plan's. A
  // mutant left with neither has nothing to be measured with; the plan
  // file's own validation (`plan.ts`) refuses that before this point, so
  // only a library caller can reach this refusal, which names no results
  // (there is no baseline for any of them to belong to).
  const resolvedCommands: string[] = [];
  for (const [index, mutant] of opts.mutants.entries()) {
    const command = mutant.testCommand ?? opts.testCommand;
    if (command === undefined) {
      const refusal = `plan.test must be a non-empty string unless every mutant has its own "test" (plan.mutants[${String(index)}] has none)`;
      return {
        status: "usage_error",
        reason: "plan_invalid",
        refusal,
        warnings: [...warnings, refusal],
        baselines: [],
        results: [],
        summary: summarize([]),
        isolation: isolationField,
      };
    }
    resolvedCommands.push(command);
  }

  /** One baseline group: the mutants whose resolved test commands are
   * the same string once trimmed, in the order their commands first
   * appear. The first group's baseline is the setup's own (`openRunSetup`,
   * unchanged from a plan naming one command); every further group's
   * runs through the same gate before the first mutant is applied. */
  interface PlanGroup {
    index: number;
    /** As the group's first mutant spelled it: what its baseline and
     * every one of its mutants run. */
    command: string;
    /** The plan path that names `command`, for a refusal about it. */
    source: string;
    entries: number[];
  }
  const groups: PlanGroup[] = [];
  const groupByKey = new Map<string, PlanGroup>();

  /** One entry of the plan, resolved: every path in a plan file (`file`,
   * `patch`) is resolved against the invocation cwd, so one plan means
   * the same thing from wherever it is run with the same `--cwd`. */
  interface PlannedMutant {
    index: number;
    displayFile: string;
    absFile: string;
    /** `groups[group]` is the baseline this mutant is measured against. */
    group: number;
    spec: MutantStepSpec;
    /** See `PlanMutantSpec.expectReason`. */
    expectReason?: string;
  }
  const planned: PlannedMutant[] = opts.mutants.map((mutant, index) => {
    const displayFile = path.resolve(cwd, mutant.file);
    const command = resolvedCommands[index];
    const key = command.trim();
    let group = groupByKey.get(key);
    if (group === undefined) {
      group = {
        index: groups.length,
        command,
        source:
          mutant.testCommand !== undefined
            ? `plan.mutants[${String(index)}].test`
            : "plan.test",
        entries: [],
      };
      groups.push(group);
      groupByKey.set(key, group);
    }
    group.entries.push(index);
    return {
      index,
      displayFile,
      absFile: resolveDeepestExisting(displayFile),
      group: group.index,
      spec: {
        form: mutant.form,
        line: mutant.line,
        replaceText: mutant.replaceText,
        matchText: mutant.matchText,
        withText: mutant.withText,
        patchPath:
          mutant.patchPath === undefined
            ? undefined
            : path.resolve(cwd, mutant.patchPath),
        expect: mutant.expect ?? opts.expect,
        buildDetect: mutant.buildDetect ?? opts.buildDetect,
      },
      ...(mutant.expectReason !== undefined
        ? { expectReason: mutant.expectReason }
        : {}),
    };
  });
  // The plan's own setup logs (the worktree sync), folded into every
  // return from here on so a refusal after the sync still names the logs
  // it produced. Declared ahead of `refuse` below, which reads it.
  let setupLogPaths: string[] = [];
  /** The two fields every result carries about its baseline group. */
  const groupFields = (
    item: PlannedMutant,
  ): Pick<
    PlanMutantResult,
    "test_command" | "baseline_index" | "expect_reason"
  > => ({
    test_command: groups[item.group].command,
    baseline_index: item.group,
    ...(item.expectReason !== undefined
      ? { expect_reason: item.expectReason }
      : {}),
  });
  /** `reason` only for a mutant whose own group's baseline failed: a
   * mutant a terminal failure stopped the plan before reaching carries
   * none, the plan's own `reason` says what stopped it. */
  const notRunResult = (
    item: PlannedMutant,
    reason?: string,
  ): PlanMutantResult => ({
    index: item.index,
    file: item.displayFile,
    expect: item.spec.expect,
    status: "not_run",
    ...(reason !== undefined ? { reason } : {}),
    warnings: [],
    logs: [],
    ...groupFields(item),
  });
  /** Every group's baseline as it stands: `not_run` until it is run,
   * then what it found. Snapshotted by `baselinesSoFar` for each return,
   * so a returned array is never mutated afterwards. */
  const baselineRecords: PlanBaselineField[] = groups.map((group) => ({
    index: group.index,
    command: group.command,
    status: "not_run",
    entries: [...group.entries],
  }));
  const recordBaseline = (
    groupIndex: number,
    status: PlanBaselineField["status"],
    reason: string | undefined,
    exec: ExecPhaseField | undefined,
  ): void => {
    const group = groups[groupIndex];
    baselineRecords[groupIndex] = {
      index: group.index,
      command: group.command,
      status,
      ...(reason !== undefined ? { reason } : {}),
      ...(exec !== undefined
        ? {
            exitCode: exec.exitCode,
            durationMs: exec.durationMs,
            logPath: exec.logPath,
            timedOut: exec.timedOut,
          }
        : {}),
      entries: [...group.entries],
    };
  };
  const baselinesSoFar = (): PlanBaselineField[] =>
    baselineRecords.map((record) => ({
      ...record,
      entries: [...record.entries],
    }));
  /** Every verdict this plan has collected, in `planned` order: hoisted
   * out of the mutant loop so every exit path -- the loop's own returns,
   * a refusal before it, and the emergency-restore path in `finally` --
   * reports the verdicts that were actually reached instead of claiming
   * the plan never ran. */
  const results: PlanMutantResult[] = [];
  /** The mutant the loop is inside RIGHT NOW, cleared as soon as its
   * result is pushed: what the emergency-restore path in `finally`
   * reports for a mutant an unexpected error unwound the stack on, since
   * `not_run` would claim it was never attempted. */
  let inFlight:
    | {
        item: PlannedMutant;
        warnings: string[];
        logs: string[];
        mutant?: MutantField;
        mutantSummary?: string;
        verifiedAppliedVia?: string;
      }
    | undefined;
  /** The plan's results as they stand: every verdict collected, the
   * mutant in flight (when the caller has one to report), then `not_run`
   * for every mutant the plan never reached. */
  const resultsSoFar = (
    inFlightEntry?: PlanMutantResult,
  ): PlanMutantResult[] => {
    const reached = [
      ...results,
      ...(inFlightEntry === undefined ? [] : [inFlightEntry]),
    ];
    return [
      ...reached,
      ...planned.slice(reached.length).map((item) => notRunResult(item)),
    ];
  };
  const refuse = (
    status: ProbeStatus,
    reason: string,
    message?: string,
  ): ProbePlanResult => {
    const entries = resultsSoFar();
    return {
      status,
      reason,
      // The refusal's own text rides alongside the warning it appends,
      // so `--summary`'s note stays the refusal even when the shared
      // `warnings` array already carries a manifest-link warning or a
      // `-n/--line` derivation notice pushed before this refusal.
      ...(message !== undefined ? { refusal: message } : {}),
      warnings: message === undefined ? warnings : [...warnings, message],
      baselines: baselinesSoFar(),
      results: entries,
      summary: summarize(entries),
      isolation: isolationField,
      ...(setupLogPaths.length > 0 ? { dryRunLogPaths: setupLogPaths } : {}),
    };
  };

  // Validation, all of it before the lock, the marker, the baseline or
  // any worktree: a plan that cannot be used leaves nothing behind.
  if (planned.length === 0) {
    return refuse(
      "usage_error",
      "plan_empty",
      "--plan carries no mutants; a plan needs at least one",
    );
  }
  // The three `link` sources, merged here in their one documented
  // precedence: the repo defaults file (stored inside the repository,
  // read on every invocation), then
  // the plan's own `link` (both relative to the repository root and
  // both repository CONTENT, so both carry the phrase naming their file
  // and entry -- see `link-policy.ts`'s rule for what that provenance
  // costs them), then `--link` (relative to the invocation cwd, an
  // operator's own value). All three additive, never overriding one
  // another.
  const defaultsFile = readDefaultsFile(root);
  if (!defaultsFile.ok) {
    return refuse("usage_error", defaultsFile.reason, defaultsFile.message);
  }
  // A plan stored outside the containment root is not content of the
  // repository being probed, so its `link` is then operator input, judged
  // like `--link` (no `namedIn`, hence no `namedBy` provenance). It keeps the plan
  // file's own base (the repository root) and merge position.
  const planLinksAreOperatorInput =
    opts.planPath !== undefined &&
    linkSourceIsOperatorInput(
      {
        kind: "plan",
        planPath: opts.planPath,
        planRealPath: opts.planRealPath,
      },
      realRoot,
    );
  const manifestLinks = trustedManifestLinks(root);
  warnings.push(...manifestLinks.warnings);
  const mergedLinks = mergeLinkSources([
    {
      base: root,
      basePhrase: "the repository root",
      values: defaultsFile.links,
      namedIn: `the "link" list of ${defaultsFile.path}`,
      remedy: `remove the entry from ${defaultsFile.path}`,
    },
    {
      base: root,
      basePhrase: "the repository root",
      values: opts.planLinks ?? [],
      ...(planLinksAreOperatorInput
        ? {}
        : {
            namedIn: `the "link" list of ${opts.planPath ?? "the --plan file"}`,
          }),
      remedy: `remove the entry from ${opts.planPath ?? "the --plan file"}`,
    },
    manifestLinkGroup(root, manifestLinks.values),
    {
      base: cwd,
      basePhrase: "the invocation cwd",
      values: opts.links ?? [],
      remedy: "drop --link",
    },
  ]);
  // Same fail-closed check as the single probe (`probe()` above),
  // before the lock, the in-flight marker, the baseline or any
  // worktree: a plan whose `link` (its own, the defaults file's, or
  // `--link`'s) names a source that does not exist leaves nothing
  // behind, the same as every other plan-validation refusal above.
  // `checkOutsideRootExistence` mirrors the single probe's own
  // computation (see its docblock there): the effective isolation mode
  // this plan will actually run under, since `--allow-outside` combined
  // with `-i worktree` is refused outright below regardless of any
  // link.
  const effectiveIsolationForLinks =
    opts.isolation === "worktree" && gitRoot === undefined
      ? "inplace"
      : opts.isolation;
  const checkOutsideRootExistence =
    opts.allowOutside === true && effectiveIsolationForLinks !== "worktree";
  const linkSourceRefusal = firstLinkSourceRefusal(
    mergedLinks,
    root,
    realRoot,
    checkOutsideRootExistence,
    opts.allowOutside === true,
  );
  if (linkSourceRefusal !== undefined) {
    return refuse(
      "usage_error",
      linkSourceRefusal.reason,
      linkSourceRefusal.message,
    );
  }
  const links = mergedLinks.map((link) => ({
    display: link.value,
    // See the single-probe call site above: the fallback is reachable
    // for an operator's own `--link` alone, never for a readlink-derived
    // path.
    abs:
      resolveLinkSourceTarget(link.value) ?? resolveDeepestExisting(link.value),
    ...(link.namedBy !== undefined ? { namedBy: link.namedBy } : {}),
  }));
  for (const item of planned) {
    if (item.spec.form !== "patch" && item.spec.line === undefined) {
      return refuse(
        "usage_error",
        "plan_invalid",
        `plan.mutants[${String(item.index)}].line is required for the "${item.spec.form}" form`,
      );
    }
    if (item.spec.form === "patch" && opts.allowOutside) {
      // Same refusal the single probe makes for `-p` with
      // `--allow-outside`, and for the same reason: the dry run's
      // scratch placement is relative to the containment root, which a
      // path outside that root can escape with `../` components.
      return refuse(
        "usage_error",
        "patch_allow_outside_unsupported",
        `plan.mutants[${String(item.index)}] uses "patch", which cannot be combined with --allow-outside`,
      );
    }
    if (item.spec.form === "patch") {
      // Metadata only, the same check the single probe makes for `-p`
      // before anything hands the patch to `git apply`: an unusable
      // patch is a caller error naming the entry it belongs to, not a
      // mutant that turns out not to be applicable halfway through the
      // plan.
      const unusable = patchUnusableReason(
        item.spec.patchPath ?? "",
        `plan.mutants[${String(item.index)}].patch`,
      );
      if (unusable !== undefined) {
        return refuse("usage_error", "patch_not_readable", unusable);
      }
    }
  }

  let baseline: ExecPhaseField | undefined;
  // The locks and the run controller, handed over by `openRunSetup` the
  // moment they exist: from then on this function's own `finally` owns
  // the teardown, however the setup ends.
  let context: RunSetupContext | undefined;
  // Same purpose as the single probe's own `capturedRt`: captured once
  // `openRunSetup` succeeds so `finally`'s final rebuild can read it
  // after the plan's mutant loop (and `rt` itself) has gone out of
  // scope. One rebuild for the whole plan, not one per mutant.
  let capturedRt: FinalRebuildRuntime | undefined;
  // Mirrors the loop's own `terminal` (declared inside `try`, so not
  // otherwise visible to `finally`): `"restore_failed"` and
  // `"target_not_restored"` both mean the source was left in an
  // unconfirmed state on the NORMAL path, same reason the single
  // probe's `mutantRestoreFailed` exists.
  let capturedTerminal: string | undefined;
  // Whether ANY mutant this plan applied ever got as far as running its
  // own `--pre`/test against genuinely mutated content: see the single
  // probe's own `mutantApplied` and `MutantAttemptOutcome.applied`'s
  // docblock. A plan whose mutants all stopped at a never-applied reason
  // (a mutant never even reached `runMutantAttempt`, or reported
  // `applied: false` from inside it) leaves this `false`, and the final
  // rebuild has nothing to fix.
  let anyMutantApplied = false;
  let caughtError: unknown;
  // The normal path's result, for the same purpose as the single probe's
  // own `completed`.
  let completed: ProbePlanResult | undefined;

  try {
    const setup = await openRunSetup({
      cwd,
      root,
      gitRoot,
      realRoot,
      logDir,
      wtScratchRoot,
      isolation: opts.isolation,
      allowOutside: opts.allowOutside ?? false,
      links,
      timeoutMs: opts.timeoutMs,
      maxLogMiB: opts.maxLogMiB ?? DEFAULT_MAX_LOG_MIB,
      gitApplyTimeoutMs,
      // The first group's command: a plan naming one test command runs
      // exactly the setup and baseline it always did. A command that
      // came from a mutant's own `test` is named by that plan path in an
      // escape refusal; the plan-level one keeps the label it always had.
      testCommand: groups[0].command,
      ...(groups[0].source !== "plan.test"
        ? { testCommandLabel: groups[0].source }
        : {}),
      extraTestCommands: groups.slice(1).map((group) => ({
        command: group.command,
        label: group.source,
      })),
      preCommand: opts.preCommand,
      env: opts.env,
      requireBaselineEvidence: opts.requireBaselineEvidence,
      passRegex: opts.passRegex,
      exitOnSignal: opts.exitOnSignal ?? false,
      warnings,
      isolationField,
      targets: planned.map((item) => ({
        displayFile: item.displayFile,
        absFile: item.absFile,
        label: `plan.mutants[${String(item.index)}].file`,
        subject: item.displayFile,
      })),
      priorLogPaths: [],
      // Every refusal a plan makes before anything runs is a usage
      // error, this one included (AC9); the single probe reports the
      // same finding as `inconclusive`.
      outsideRootStatus: "usage_error",
      onContext: (runContext) => {
        context = runContext;
      },
      // No `beforeBaseline`: a plan computes each mutant inside the loop
      // below, right before it is applied.
      // A plan can open more than one target; leaving the restore slot
      // armed to whichever one `openTarget` opened last would restore
      // only that target on a signal mid-baseline and leave every other
      // target as the baseline wrote it. See the field's own docblock.
      armRestoreDuringBaseline: false,
    });
    if (!setup.ok) {
      const { refusal } = setup;
      if (refusal.logPaths !== undefined) setupLogPaths = refusal.logPaths;
      // The first group's own baseline gate refused: recorded as that
      // group's failure once its `--pre` or test command ran, and as
      // `not_run` with the reason when neither could be started. Any
      // other refusal came before a baseline existed, and every group
      // stays `not_run`.
      if (refusal.fromBaselineGate === true) {
        recordBaseline(
          0,
          refusal.baselineNotStarted === true ? "not_run" : "failed",
          refusal.reason,
          refusal.baseline,
        );
      }
      // Nothing was collected yet, so these are all `not_run` -- the
      // same helper the loop's own returns and the emergency path use,
      // rather than a second way of saying it.
      const entries = resultsSoFar();
      return {
        status: refusal.status,
        reason: refusal.reason,
        // The same carriage as the single form's identical return and
        // the plan's own `refuse()` helper: the refused run's note is
        // the refusal's text, never a warning pushed before it. A
        // refused plan whose mutants are all counted `not_run` prints no
        // note line at all, so this field serves the library caller
        // reading the result directly.
        ...(refusal.message === undefined ? {} : { refusal: refusal.message }),
        warnings: refusal.warnings,
        ...(refusal.baseline !== undefined
          ? { baseline: refusal.baseline }
          : {}),
        baselines: baselinesSoFar(),
        results: entries,
        summary: summarize(entries),
        isolation: isolationField,
        ...(setupLogPaths.length > 0 ? { dryRunLogPaths: setupLogPaths } : {}),
      };
    }
    const { rt } = setup.run;
    capturedRt = rt;
    baseline = setup.run.baseline;
    setupLogPaths = setup.run.logPaths;
    recordBaseline(0, "passed", undefined, baseline);
    // Keyed by the resolved path every planned mutant carries, so the
    // mutants that share a file share one backup and one restore.
    const targets = new Map<string, TargetSession>(
      setup.run.targets.map((target) => [target.absFile, target]),
    );
    // Per group: the runtime its mutants run under (the run's own, with
    // the group's test command) and the baseline output their classify
    // step compares against. Only groups whose baseline passed are here;
    // `failedGroups` holds the reason for the rest.
    const runnable = new Map<
      number,
      { rt: MutantRuntime; baselineOutput: BaselineOutput }
    >([[0, { rt, baselineOutput: setup.run.baselineOutput }]]);
    const failedGroups = new Map<number, string>();
    const gateTargets: BaselineGateTarget[] = setup.run.targets.map(
      (target) => ({ subject: target.displayFile, target }),
    );

    let terminal: string | undefined;
    // Every further group's baseline, before the first mutant is applied:
    // through the gate the first baseline went through, with the group's
    // own command. The backups and the (cleared) restore slot stay as the
    // setup left them across groups. A group whose baseline fails marks
    // only its own mutants `not_run`; a target any baseline rewrote, or a
    // stopped run, ends the plan, since every later measurement would
    // rest on a changed tree.
    for (const group of groups.slice(1)) {
      const groupRt: MutantRuntime = { ...rt, testCommand: group.command };
      const groupWarnings: string[] = [];
      const gate = await runBaselineGate({
        command: { testCommand: group.command, preCommand: rt.preCommand },
        rt: groupRt,
        passRegex: opts.passRegex,
        requireBaselineEvidence: opts.requireBaselineEvidence,
        warnings: groupWarnings,
        targets: gateTargets,
        // Nothing is settled or discarded here, whatever the gate found:
        // the plan goes on with its other groups, and the re-hash below
        // decides whether it may.
        settleNonMutating: () => Promise.resolve(),
        discardTargets: () => undefined,
      });
      const prefix = `plan.baselines[${String(group.index)}] (${group.command}): `;
      warnings.push(...groupWarnings.map((warning) => prefix + warning));
      if (gate.ok) {
        recordBaseline(group.index, "passed", undefined, gate.baseline);
        runnable.set(group.index, {
          rt: groupRt,
          baselineOutput: gate.baselineOutput,
        });
        continue;
      }
      if (gate.message !== undefined) warnings.push(prefix + gate.message);
      // A failing `--pre`'s own log, the same place the first group's
      // lands (the setup's logs).
      setupLogPaths.push(...gate.logPaths);
      // `started` is false only when neither `--pre` nor the test command
      // could be started at all (`pycache_isolation_failed`): recorded as
      // `not_run`, with that reason, rather than as a baseline that ran.
      recordBaseline(
        group.index,
        gate.started ? "failed" : "not_run",
        gate.reason,
        gate.baseline,
      );
      if (gate.reason === "aborted" || rt.crashHandlers.isHandling()) {
        terminal = "aborted";
        await settleTargetsAfterNonMutatingBaseline(
          gateTargets,
          warnings,
          rt.setRestoreState,
          `${prefix}the failing baseline run`,
        );
        break;
      }
      // A failing baseline is re-hashed here too (the gate re-hashes only
      // a passing one): the plan goes on, so a target it rewrote would
      // be what every later mutant is measured against.
      let targetChanged = gate.reason === "target_changed_during_baseline";
      let rewroteOnFailure = false;
      if (!targetChanged) {
        const changed = await firstTargetChangedSinceBackup(gateTargets);
        if (changed !== undefined) {
          targetChanged = true;
          rewroteOnFailure = true;
        }
      }
      if (targetChanged) {
        // Either way the plan ends here, every target left as the
        // baseline wrote it, and each backup goes the way the first
        // group's own baseline sends it in the same case.
        terminal = "target_changed_during_baseline";
        if (rewroteOnFailure) {
          // A failing baseline that rewrote a target: what a failing
          // first baseline gets, the rewritten target's backup kept
          // (named in a warning) and every other backup dropped.
          await settleTargetsAfterNonMutatingBaseline(
            gateTargets,
            warnings,
            rt.setRestoreState,
            `${prefix}the failing baseline run`,
          );
        } else {
          // A passing baseline that rewrote a target: what the first
          // baseline's own `target_changed_during_baseline` refusal
          // does, every backup dropped.
          for (const entry of gateTargets) entry.target.discardBackup();
        }
        break;
      }
      failedGroups.set(group.index, gate.reason);
    }

    // One mutant at a time, never in parallel: each is applied against a
    // target proven to be back at its pre-mutation content, tested, and
    // restored before the next one is even computed.
    for (const item of planned) {
      if (terminal !== undefined) {
        results.push(notRunResult(item));
        continue;
      }
      const groupFailure = failedGroups.get(item.group);
      if (groupFailure !== undefined) {
        results.push(notRunResult(item, groupFailure));
        continue;
      }
      const groupRun = runnable.get(item.group);
      const target = targets.get(item.absFile);
      // Unreachable in practice: every planned mutant's file was opened
      // by the `openRunSetup` call above (`setup.ts`'s own target-opening
      // loop), and this map is keyed by the same resolved path; every
      // group is either runnable or failed by now. Kept as a typed
      // narrowing that reports `not_run` rather than throwing, so a
      // future caller that plans a target it never opened cannot turn
      // that into an unhandled exception mid-plan.
      if (target === undefined || groupRun === undefined) {
        results.push(notRunResult(item));
        continue;
      }
      const mutantWarnings: string[] = [];
      // From here until this mutant's result is pushed, an unexpected
      // error unwinding the stack lands in `finally` with this mutant
      // applied: the emergency-restore path reports THIS entry rather
      // than calling it `not_run`.
      inFlight = { item, warnings: mutantWarnings, logs: [] };
      // I2, checked from the applying side: the previous mutant's
      // restore was verified when it ran, and the target is verified to
      // be back at its pre-mutation content here, before this mutant is
      // applied on top of it. A restore that silently did not happen
      // stops the plan instead of producing a verdict about a mutant
      // measured against another mutant's content.
      const currentHash = await sha256File(target.mutationFilePath).catch(
        () => undefined,
      );
      if (currentHash !== target.preHash) {
        terminal = "target_not_restored";
        results.push({
          index: item.index,
          file: item.displayFile,
          expect: item.spec.expect,
          status: "inconclusive",
          reason: "target_not_restored",
          warnings: [
            `${target.displayFile} was not at its pre-mutation content when this mutant was about to be applied; nothing further was applied, and ${backupLocationClause(target.session.backupPath)}` +
              restoreFailedRebuildClause(rt),
          ],
          logs: [],
          ...groupFields(item),
        });
        inFlight = undefined;
        continue;
      }
      const prepared = await prepareMutant(
        groupRun.rt,
        target,
        item.spec,
        mutantWarnings,
      );
      if (!prepared.ok) {
        // Nothing was applied, so this mutant is inconclusive on its own
        // and the plan continues -- unless the run itself was stopped.
        if (prepared.reason === "aborted" || rt.crashHandlers.isHandling()) {
          terminal = "aborted";
        }
        results.push({
          index: item.index,
          file: item.displayFile,
          expect: item.spec.expect,
          status: "inconclusive",
          reason: prepared.reason,
          warnings: mutantWarnings,
          // The line this mutant named is still known even though the
          // mutation was never computed on it: carry it (and nothing
          // else -- `before`/`after` were never derived, so they are not
          // invented) so a refused mutant's summary row reads
          // `file:line` like every other row. Only the named-line forms
          // have a line; a patch mutant refused by its dry run does not.
          ...(prepared.reason === "mutant_not_applicable" &&
          item.spec.line !== undefined
            ? { mutant: { line: item.spec.line } }
            : {}),
          ...(prepared.lineContent !== undefined
            ? { line_content: prepared.lineContent }
            : {}),
          logs: prepared.logPaths,
          ...groupFields(item),
        });
        inFlight = undefined;
        continue;
      }
      // The evidence the emergency-restore path needs to report this
      // mutant honestly: it is applied from here on.
      inFlight = {
        item,
        warnings: mutantWarnings,
        logs: prepared.logPaths,
        mutant: prepared.mutant,
        mutantSummary: prepared.mutantSummary,
        verifiedAppliedVia: prepared.verifiedAppliedVia,
      };
      // The group's own runtime (its test command) and its own baseline
      // output: a mutant is classified against the baseline of the
      // command it actually ran.
      const outcome = await runMutantAttempt(
        groupRun.rt,
        target,
        item.spec,
        {
          computed: prepared.computed,
          mutant: prepared.mutant,
          mutantSummary: prepared.mutantSummary,
          verifiedAppliedVia: prepared.verifiedAppliedVia,
          logPaths: prepared.logPaths,
        },
        mutantWarnings,
        groupRun.baselineOutput,
      );
      results.push({
        index: item.index,
        file: item.displayFile,
        expect: item.spec.expect,
        status: outcome.status,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        warnings: mutantWarnings,
        ...(outcome.mutant !== undefined ? { mutant: outcome.mutant } : {}),
        ...(outcome.mutation_probe !== undefined
          ? { mutation_probe: outcome.mutation_probe }
          : {}),
        ...(outcome.test !== undefined ? { test: outcome.test } : {}),
        logs: outcome.logPaths,
        ...groupFields(item),
      });
      inFlight = undefined;
      if (outcome.applied !== false) anyMutantApplied = true;
      // I3: a restore that could not be verified is terminal for the
      // plan. I5: so is a signal, whether this mutant's own phase
      // reported the abort or the handler is only just acting on it --
      // the next mutant must never start.
      if (outcome.restoreFailed) terminal = "restore_failed";
      else if (outcome.aborted || rt.crashHandlers.isHandling()) {
        terminal = "aborted";
      }
    }
    capturedTerminal = terminal;

    // The exit-code contract, one step stricter than "any expectation
    // violation is a finding": exit 1 (`survived`) is reserved for a
    // plan that CONCLUDED and found an expectation VIOLATED (a mutant
    // whose actual outcome disagreed with its own `expect`), so a plan
    // that stopped early, or one carrying a mutant nothing could be
    // learned from, is exit 2 (`inconclusive`) even when a violation is
    // among its results. This is driven by `expectation`, not by
    // `results[i].status` directly: `status` is each mutant's own
    // actual, measured outcome (independent of `expect`, see `step.ts`),
    // so counting raw `survived` here would make this plan's own verdict
    // (and exit code) ignore `expect` for any mutant declared with
    // `expect: "pass"`.
    const summary = summarize(results);
    const violatedCount = results.filter(
      (r) => r.mutation_probe?.expectation === "violated",
    ).length;
    let status: ProbeStatus;
    let reason: string | undefined = terminal;
    // Set only alongside a concluded `status` (`killed`/`survived`):
    // the same `violatedCount` that decides `status` itself, spelled in
    // the unambiguous `met`/`violated` words instead of the raw
    // `killed`/`survived` ones `status` reuses for its own aggregate
    // (see `ProbePlanResult.expectation`'s own docblock for why that
    // reuse is worth a separate, unambiguous field).
    let expectation: "met" | "violated" | undefined;
    if (terminal !== undefined) {
      status = "inconclusive";
    } else if (
      summary.inconclusive > 0 ||
      summary.not_run > 0 ||
      summary.build_failed > 0
    ) {
      status = "inconclusive";
      reason = "mutant_inconclusive";
    } else if (violatedCount > 0) {
      status = "survived";
      expectation = "violated";
    } else {
      status = "killed";
      expectation = "met";
    }
    completed = {
      status,
      ...(reason !== undefined ? { reason } : {}),
      ...(expectation !== undefined ? { expectation } : {}),
      warnings,
      baseline,
      baselines: baselinesSoFar(),
      results,
      summary,
      isolation: isolationField,
      dryRunLogPaths: setupLogPaths,
    };
    return completed;
  } catch (err) {
    caughtError = err;
    throw err;
  } finally {
    let emergencyResult: ProbePlanResult | undefined;
    // No context means the setup refused (or threw) before it took a
    // lock: nothing was opened, nothing is in flight, and there is
    // nothing to tear down.
    const inFlightRestore = context?.controller.getRestoreState();
    // See the single probe's own `restoreConfirmed`: false already when
    // the loop's own `terminal` (captured above the loop as
    // `capturedTerminal`, since `terminal` itself is scoped to `try`)
    // ended on an unconfirmed restore, further overridden below when an
    // in-flight restore reached only through this `finally` block could
    // not be verified either.
    let restoreConfirmed =
      capturedTerminal !== "restore_failed" &&
      capturedTerminal !== "target_not_restored";
    if (context !== undefined && inFlightRestore) {
      // Reached only when something unwound the stack (a thrown error)
      // while a mutation was still in flight and never went through one
      // of the explicit restore points above: no path out of this
      // function may leave a target mutated, whether it returns or
      // throws.
      const state = inFlightRestore;
      context.controller.setRestoreState(null);
      let restored = false;
      try {
        restored = state.restore();
      } catch {
        restored = false;
      }
      let verified = false;
      if (restored) {
        const hash = await sha256File(state.targetPath).catch(() => undefined);
        verified = hash === state.preHash;
      }
      restoreConfirmed = verified;
      if (verified) {
        removeMarkerFor(state.markerKey);
        // Same reasoning as the single probe's own emergency-restore
        // path: a mutation genuinely in flight when this fired means the
        // plan's rebuild gate applies regardless of what earlier mutants
        // in the loop did.
        anyMutantApplied = true;
      } else {
        const causeMessage =
          caughtError instanceof Error
            ? caughtError.message
            : caughtError !== undefined
              ? String(caughtError)
              : undefined;
        // The verdicts already collected are reported as they stand,
        // and the mutant that was in flight as what it is: applied, its
        // restore unverified. Only the mutants this plan never reached
        // are `not_run`.
        const entries = resultsSoFar(
          inFlight === undefined
            ? undefined
            : {
                index: inFlight.item.index,
                file: inFlight.item.displayFile,
                expect: inFlight.item.spec.expect,
                status: "inconclusive",
                reason: "restore_failed",
                warnings: inFlight.warnings,
                ...(inFlight.mutant !== undefined
                  ? { mutant: inFlight.mutant }
                  : {}),
                ...(inFlight.mutantSummary !== undefined &&
                inFlight.verifiedAppliedVia !== undefined
                  ? {
                      mutation_probe: {
                        mutant: inFlight.mutantSummary,
                        verified_applied_via: inFlight.verifiedAppliedVia,
                        result: "inconclusive" as const,
                        restored_verified: false,
                      },
                    }
                  : {}),
                logs: inFlight.logs,
                ...groupFields(inFlight.item),
              },
        );
        // See the single probe's own identical comment above this
        // same call: `capturedRt` is set by this point in practice,
        // the fallback exists only for the type checker.
        const refusal =
          `restore failed after an unexpected error${
            causeMessage ? ` (${causeMessage})` : ""
          }; ${backupLocationClause(state.backupPath)}` +
          restoreFailedRebuildClause(
            capturedRt ?? {
              preCommand: opts.preCommand,
              effectiveIsolation: isolationField.mode,
            },
          );
        emergencyResult = {
          status: "inconclusive",
          reason: "restore_failed",
          refusal,
          warnings: [...warnings, refusal],
          ...(baseline ? { baseline } : {}),
          baselines: baselinesSoFar(),
          results: entries,
          summary: summarize(entries),
          isolation: isolationField,
          ...(setupLogPaths.length > 0
            ? { dryRunLogPaths: setupLogPaths }
            : {}),
        };
      }
    }
    // The final rebuild: once per plan (I4, never once per mutant),
    // after every mutant the loop applied has been restored and before
    // the worktree cleanup and lock release below. See the single
    // probe's own comment above its `finalRebuildOrWarn` call for why
    // `emergencyResult`'s own `warnings` snapshot needs no patching
    // here: the two are mutually exclusive. `anyMutantApplied` mirrors
    // the single probe's own `mutantApplied` gate: a plan whose mutants
    // never got past a never-applied reason has no stale build output
    // to fix. `finalRebuildOrWarn` itself skips the rebuild attempt and
    // pushes the library-caller-only warning instead when the run's own
    // signal is already aborted, same as the single probe's call.
    {
      const { logPath: rebuildLogPath, logCapped: rebuildCapped } =
        await finalRebuildOrWarn(capturedRt, warnings, {
          restoreConfirmed,
          mutantApplied: anyMutantApplied,
        });
      // Only the plan's own verdict changes: each row reports its own
      // mutant run, which was not cut.
      if (rebuildCapped && completed !== undefined) {
        const { expectation: _dropped, ...rest } = completed;
        emergencyResult = {
          ...rest,
          status: "inconclusive",
          reason: "log_cap",
        };
      }
      // `setupLogPaths` is the exact array the normal-completion return
      // above names as `dryRunLogPaths` (set once from `setup.run.logPaths`
      // and never reassigned again on this path): pushing here still
      // reaches the delivered result, the same trick the single probe's
      // own `capturedLogPaths` uses.
      if (rebuildLogPath !== undefined) {
        setupLogPaths.push(rebuildLogPath);
      }
    }
    // Once per plan (I4), before the locks are released, so a concurrent
    // probe never observes the lock as free while this run's worktree
    // removal is still in flight.
    if (context !== undefined) {
      await context.controller.cleanupWtSession();
      context.controller.crashHandlers.remove();
      context.releaseLocks();
    }
    if (emergencyResult) return emergencyResult;
  }
}

/**
 * Runs a `--plan` batch: see `runProbePlanPipeline` above for the
 * pipeline itself; this wrapper only adds the `env` echo, the same as
 * `probe()` adds it over `runProbePipeline` for the single form -- every
 * `runProbePlanPipeline` return point (the normal completion, every
 * `refuse()` call, and the `finally` block's emergency-restore path)
 * gets it from this one place instead of repeating it at each of those.
 */
export async function probePlan(
  opts: ProbePlanOptions,
): Promise<ProbePlanResult> {
  requireLogLimit(opts.maxLogMiB);
  let result: ProbePlanResult;
  try {
    result = await runProbePlanPipeline(opts);
  } catch (err) {
    if (!(err instanceof UnresolvablePathError)) throw err;
    const refusal = unresolvablePathMessage(err);
    result = {
      status: "usage_error",
      reason: "file_outside_root",
      refusal,
      warnings: [refusal],
      baselines: [],
      results: [],
      summary: summarize([]),
      isolation: emptyIsolationField(opts.isolation),
    };
  }
  // Added here, on the one way out every plan result takes, so a plan
  // that stopped early says it for the kills it did collect too.
  const unsettled = buildDetectionPlanWarning(result.results);
  return {
    ...result,
    ...(unsettled !== undefined
      ? { warnings: [...result.warnings, unsettled] }
      : {}),
    ...(opts.env !== undefined && Object.keys(opts.env).length > 0
      ? { env: redactEnvOverrides(opts.env) }
      : {}),
  };
}
