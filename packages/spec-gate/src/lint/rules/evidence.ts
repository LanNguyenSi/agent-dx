/**
 * The evidence rules: is the runner's evidence in the layout, and is it
 * attributable, fresh and external enough to count. The layout itself
 * (names, kinds of entries, parse) is the loader's (`load.ts`), so these
 * rules only see parsed envelopes and never repeat a layout finding.
 *
 * - `stale-evidence` (needs git): a row whose `baseline` envelopes all no
 *   longer match what the spec was written against; one envelope free of
 *   every cause is enough for the row, so a later clean line makes an
 *   earlier dirty one harmless; for a `stays-green` row the clean envelope
 *   must also report a green run (`result: pass`, exit 0). The five causes are the
 *   commit, the cleanliness, the command-set digest, the selector and an
 *   indeterminable row command (`command-unknown`: the row is not
 *   `static` and its binding has no selector, or the row is selector-bound
 *   and no command of the set carries the placeholder; a `static` row is
 *   never selector-bound and one naming no command of the set is reported by
 *   `static-command-unknown`).
 *   The expected digest is `expectedCommandsDigest` of the one command the
 *   row uses in `.spec-gate/commands.yaml` at `commands_ref`, read at that
 *   commit like the reference-state rules do, never at the head or the
 *   default tip; an indeterminable command fails closed, it never skips
 *   the digest silently. The expected selector is the `null` of a `static`
 *   row, its binding selector otherwise. `closure` envelopes are never stale
 *   (`staleEvidenceApplies`).
 * - `unproven`: a `stays-green` row with no fresh, passing `baseline`
 *   envelope. It judges the causes visible in the envelope's own fields
 *   (commit, dirty, selector); the digest cause belongs to
 *   `stale-evidence`, the only evidence rule that reads the repository. The
 *   level follows `stale-evidence`: a warning in a draft, an error at the
 *   gate, never acknowledged.
 * - `self-reported`: a row whose file holds an envelope of `producer:
 *   local` or `host`. `producer: ci` is not judged here: closure marks it verified
 *   only when the host vouches for its run (`--github-repo`), which lint
 *   has no part of.
 * - `evidence-unknown-row`: a well-named `evidence/TP-<n>.jsonl` whose
 *   `TP-<n>` is no test-plan row.
 *
 * The row's expected selector and command come from the shared
 * `expectedSelector`, `selectorBound` and `rowTemplate` of
 * `commands-at-ref.ts`, the same rule `plan-evidence` and `closure` use, so
 * that all three judge a `static` row with a `null` selector and its
 * `check_command_ref` command whatever its binding carries.
 */
import {
  EVIDENCE_DIR,
  EVIDENCE_FILE_SUFFIX,
  expectedCommandsDigest,
  staleEvidenceApplies,
  type EvidenceEnvelope,
  type TestPlanRow,
} from "../../formats/index.js";
import {
  COMMANDS_PATH,
  expectedSelector,
  rowTemplate,
  selectorBound,
  templatesAtCommandsRef,
  type Templates,
} from "../commands-at-ref.js";
import { LintGitError } from "../git/index.js";
import { valueOf } from "../inputs.js";
import type {
  GitInputs,
  Loaded,
  RuleContext,
  RuleDef,
  RuleFinding,
} from "../types.js";

const TESTPLAN = "testplan.yaml";
const FULL: RuleDef["profiles"] = ["full"];

/** The value of an input a rule declared in `uses`, or undefined when absent. */
function used<T>(input: Loaded<T> | undefined): T | undefined {
  return input?.state === "ok" ? input.value : undefined;
}

/** The repository of a rule that declared `needsGit`; the engine skips the rule otherwise. */
function gitOf(ctx: RuleContext): GitInputs {
  if (ctx.git === undefined) {
    throw new Error("a rule read git inputs it did not declare in needsGit");
  }
  return ctx.git;
}

function evidenceFile(tpId: string): string {
  return `${EVIDENCE_DIR}/${tpId}${EVIDENCE_FILE_SUFFIX}`;
}

// ------------------------------------------------------------- stale-evidence

function staleEvidenceCheck(ctx: RuleContext): RuleFinding[] {
  const spec = valueOf(ctx.inputs.spec);
  const plan = valueOf(ctx.inputs.testplan);
  const bindings = used(ctx.inputs.bindings) ?? {};
  const evidence = used(ctx.inputs.evidence);
  if (evidence === undefined) return [];
  const baseCommit = spec.frontmatter.base_commit;
  const rowsById = new Map(plan.map((row) => [row.id, row]));
  const baseline: {
    tpId: string;
    row: TestPlanRow | undefined;
    env: EvidenceEnvelope;
    index: number;
  }[] = [];
  for (const [tpId, envelopes] of Object.entries(evidence)) {
    envelopes.forEach((env, index) => {
      if (!staleEvidenceApplies(env.phase)) return;
      baseline.push({ tpId, row: rowsById.get(tpId), env, index });
    });
  }
  if (baseline.length === 0) return [];

  const needsTemplates = baseline.some(
    (item) =>
      item.row !== undefined &&
      (item.row.kind === "static" ||
        selectorBound(item.row, bindings[item.row.id])),
  );
  const findings: RuleFinding[] = [];
  let templates: Templates | undefined;
  if (needsTemplates) {
    const git = gitOf(ctx);
    templates = templatesAtCommandsRef(
      git.repo,
      spec.frontmatter.commands_ref,
      git.reference,
      ctx.probe?.text,
    );
    if (!templates.ok) {
      findings.push({
        file: `repo:${COMMANDS_PATH}`,
        path: "$",
        id: "commands",
        code: templates.code,
        message: `${templates.message}; the commands_digest of the baseline envelopes was not checked`,
      });
    }
  }

  // The causes of each baseline envelope, grouped by row: a row is stale
  // only when none of its baseline envelopes is free of every cause (and, for
  // a stays-green row, reports a green run).
  const byRow = new Map<
    string,
    { causes: RuleFinding[]; env: EvidenceEnvelope }[]
  >();
  for (const { tpId, row, env, index } of baseline) {
    const causes: RuleFinding[] = [];
    const file = evidenceFile(tpId);
    const at = (cause: string) =>
      `${tpId} ${file}[${index + 1}]: baseline envelope ${cause}`;
    if (env.commit !== baseCommit) {
      causes.push({
        file,
        path: `[${index}]`,
        line: index + 1,
        id: tpId,
        code: "commit-mismatch",
        message: `${at(`names commit ${env.commit}, the spec was written against base_commit ${baseCommit}`)}`,
      });
    }
    if (env.dirty) {
      causes.push({
        file,
        path: `[${index}]`,
        line: index + 1,
        id: tpId,
        code: "dirty",
        message: `${at("was gathered on a dirty work tree (dirty: true)")}`,
      });
    }
    if (row !== undefined) {
      const binding = bindings[tpId];
      const bound = selectorBound(row, binding);
      let unknownCommand: string | undefined;
      if (row.kind !== "static" && !bound) {
        unknownCommand = "row is not static and its binding has no selector";
      } else if (templates?.ok === true) {
        const template = rowTemplate(
          row,
          binding,
          templates.selectorArgv,
          templates.byName,
        );
        if (template === undefined) {
          if (bound) {
            unknownCommand = `selector-bound row but no command with {selector} in ${COMMANDS_PATH} at commands_ref`;
          }
        } else if (env.commands_digest !== expectedCommandsDigest(template)) {
          causes.push({
            file,
            path: `[${index}]`,
            line: index + 1,
            id: tpId,
            code: "digest-mismatch",
            message: `${at("holds a commands_digest that is not the digest of the one command the row uses at commands_ref")}`,
          });
        }
      }
      if (unknownCommand !== undefined) {
        causes.push({
          file,
          path: `[${index}]`,
          line: index + 1,
          id: tpId,
          code: "command-unknown",
          message: `${at(`has no determinable command to compare its digest with: ${unknownCommand}`)}`,
        });
      }
    }
    if (row !== undefined) {
      const expected = expectedSelector(row, bindings[tpId]);
      if (env.selector !== expected) {
        causes.push({
          file,
          path: `[${index}]`,
          line: index + 1,
          id: tpId,
          code: "selector-mismatch",
          message: `${at(`carries selector ${JSON.stringify(env.selector)}, the selector its row expects is ${JSON.stringify(expected)} (null for a static row)`)}`,
        });
      }
    }
    byRow.set(tpId, [...(byRow.get(tpId) ?? []), { causes, env }]);
  }
  for (const [tpId, perEnvelope] of byRow.entries()) {
    // A stays-green row is cleared only by a clean envelope that also
    // reports a green run; a clean failing line leaves a stale passing one
    // standing. A row of another kind is cleared by any clean line.
    const needsGreen = rowsById.get(tpId)?.kind === "stays-green";
    const cleared = perEnvelope.some(
      ({ causes, env }) =>
        causes.length === 0 && (!needsGreen || reportsGreen(env)),
    );
    if (cleared) continue;
    findings.push(...perEnvelope.flatMap(({ causes }) => causes));
  }
  return findings;
}

/** A git read that could not run is a finding of the rule, never a pass. */
export function checkStaleEvidence(ctx: RuleContext): RuleFinding[] {
  try {
    return staleEvidenceCheck(ctx);
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return [
      {
        file: `repo:${COMMANDS_PATH}`,
        path: "$",
        id: "commands",
        code: err.code,
        message: `the check could not read the repository (${err.code}); the baseline envelopes were not checked against the command set`,
      },
    ];
  }
}

// -------------------------------------------------------------------- unproven

/**
 * Whether an envelope reports a green run: a `baseline` envelope with
 * `result: pass` and exit 0. The one predicate of both rules for what proves
 * a stays-green row green; the causes of staleness are judged apart.
 */
function reportsGreen(env: EvidenceEnvelope): boolean {
  return env.phase === "baseline" && env.result === "pass" && env.exit === 0;
}

/**
 * Whether one envelope proves the row green at `base_commit`: it reports a
 * green run and is not stale by the fields it carries itself. The digest
 * cause is not judged here; `stale-evidence` owns it because it is the only
 * evidence rule that reads the repository.
 */
function provesGreen(
  env: EvidenceEnvelope,
  baseCommit: string,
  expected: string | null,
): boolean {
  return (
    reportsGreen(env) &&
    !env.dirty &&
    env.commit === baseCommit &&
    env.selector === expected
  );
}

export function checkUnproven(ctx: RuleContext): RuleFinding[] {
  const spec = valueOf(ctx.inputs.spec);
  const plan = valueOf(ctx.inputs.testplan);
  const bindings = used(ctx.inputs.bindings) ?? {};
  const evidence = used(ctx.inputs.evidence) ?? {};
  const baseCommit = spec.frontmatter.base_commit;
  const findings: RuleFinding[] = [];
  for (const row of plan) {
    if (row.kind !== "stays-green") continue;
    const proven = (evidence[row.id] ?? []).some((env) =>
      provesGreen(env, baseCommit, expectedSelector(row, bindings[row.id])),
    );
    if (proven) continue;
    findings.push({
      file: TESTPLAN,
      path: `${row.id}.kind`,
      id: row.id,
      message: `${row.id} is stays-green and has no fresh passing baseline envelope in ${evidenceFile(row.id)}: the claim that it stays green rests on no evidence gathered at base_commit and matching the row (the command set at commands_ref also needs a command with {selector}; plan-evidence names a missing one)`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------- self-reported

export function checkSelfReported(ctx: RuleContext): RuleFinding[] {
  const evidence = used(ctx.inputs.evidence) ?? {};
  const findings: RuleFinding[] = [];
  for (const [tpId, envelopes] of Object.entries(evidence)) {
    const found = envelopes.find(
      (env) => env.producer === "local" || env.producer === "host",
    );
    if (found === undefined) continue;
    findings.push({
      file: evidenceFile(tpId),
      path: "$",
      id: tpId,
      message: `${tpId} has an envelope of producer ${found.producer}: a run the spec directory itself reports. producer ci is not judged here: closure marks it verified only when the host vouches for its run and the run ended in a way that fits the envelope's result (--github-repo)`,
    });
  }
  return findings;
}

// --------------------------------------------------------- evidence-unknown-row

export function checkEvidenceUnknownRow(ctx: RuleContext): RuleFinding[] {
  const plan = valueOf(ctx.inputs.testplan);
  const evidence = used(ctx.inputs.evidence) ?? {};
  const rows = new Set(plan.map((row) => row.id));
  const findings: RuleFinding[] = [];
  for (const tpId of Object.keys(evidence)) {
    if (rows.has(tpId)) continue;
    findings.push({
      file: evidenceFile(tpId),
      path: "$",
      id: tpId,
      message: `${evidenceFile(tpId)} names ${tpId}, which is no test-plan row: the file name is the mapping from an envelope to its row`,
    });
  }
  return findings;
}

// -------------------------------------------------------------------- registry

/**
 * The evidence rules, in the order of `docs/lint.md`. All four run in the
 * full profile only and are not gated; `stale-evidence` is the only one
 * that reads the repository, so it is the one skipped `no-git` without
 * git inputs. It is a warning in a plain lint of a draft, so no
 * `rule-skipped` error there, and an error under `--final`, so a final run
 * that could not read the repository fails with `rule-skipped`.
 */
export const EVIDENCE_RULES: readonly RuleDef[] = [
  {
    id: "stale-evidence",
    level: "warning",
    gateLevel: "error",
    profiles: FULL,
    gated: false,
    ackable: false,
    needsGit: true,
    summary:
      "A row has baseline envelopes and none is free of every stale cause; an envelope is stale when its commit is not the frontmatter base_commit, its work tree was dirty, its commands_digest is not the expected digest of the one command its row uses at commands_ref, its row has no determinable command (a row that is not static and whose binding has no selector, or a selector-bound row while no command of the set carries {selector}; a static row is never selector-bound, its command is its check_command_ref entry), or its selector is not the selector its row expects (null for a static row, its binding selector otherwise); closure envelopes are never stale, and one clean envelope clears the row's other lines; for a stays-green row the clearing envelope must also have result pass and exit 0, so a stale passing line next to a clean failing or skipped one is still stale. An unreadable command set is reported with ID commands. A warning in a plain lint of a draft, an error when the status is proposed or under --final; it cannot be acknowledged, gather the baseline again.",
    needs: ["spec", "testplan"],
    uses: ["bindings", "evidence"],
    check: checkStaleEvidence,
  },
  {
    id: "unproven",
    level: "warning",
    gateLevel: "error",
    profiles: FULL,
    gated: false,
    ackable: false,
    summary:
      "A stays-green row has no baseline envelope with result pass and exit 0 that is unstale by its own fields: commit equal to base_commit, work tree clean, selector equal to the row's binding selector. The digest cause is judged by stale-evidence, the only evidence rule that reads the repository. A warning in a plain lint of a draft, an error when the status is proposed or under --final; it cannot be acknowledged, gather the baseline. A row whose command set has no command with {selector} can never be proven: plan-evidence names the missing command.",
    needs: ["spec", "testplan"],
    uses: ["bindings", "evidence"],
    check: checkUnproven,
  },
  {
    id: "self-reported",
    level: "warning",
    profiles: FULL,
    gated: false,
    ackable: true,
    summary:
      "A row's evidence file holds an envelope of producer local or host. producer ci is not judged by lint: closure marks it verified only when the host vouches for its run and the run ended in a way that fits the envelope's result (closure --github-repo). Acknowledge with the row ID.",
    needs: [],
    uses: ["evidence"],
    check: checkSelfReported,
  },
  {
    id: "evidence-unknown-row",
    level: "error",
    profiles: FULL,
    gated: false,
    ackable: false,
    summary:
      "Every well-named evidence/TP-<n>.jsonl names a test-plan row: the file name is the mapping from an envelope to its row, and a file for an unknown TP ID is an error.",
    needs: ["testplan"],
    uses: ["evidence"],
    check: checkEvidenceUnknownRow,
  },
];
