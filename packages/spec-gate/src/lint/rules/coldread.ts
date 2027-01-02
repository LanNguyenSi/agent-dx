/**
 * The cold-read rules: was `review/coldread.md` written for the normative
 * layer as it is now, and did the reader work without the author's context.
 *
 * - `coldread` (error, needs git, gated, full profile): the file exists, and
 *   its `digest` is the digest of the normative layer, computed here from
 *   the inputs the lint read (`spec.md`, `testplan.yaml`) and the argv lists
 *   at `commands_ref`, read through the lint's own git reader. The digest
 *   comes from the canonical code, never from a spawned `spec-gate digest`.
 *   A digest that cannot be computed is an error, never a pass. This proves
 *   freshness (the cold read names the current layer), not that a reading
 *   took place.
 * - `coldread-not-independent` (warning, gated, full profile): the cold read
 *   says `independent: false`. It cannot be acknowledged.
 * - `coldread-outcome` (warning, gated, full profile, ackable): the cold
 *   read records how the cold-read loop ended, and the loop did not end
 *   clean. `round` and `open` name the counts; when both are there and
 *   `high + medium` is above 0 the warning names the counts and the round,
 *   with its own message once the round reaches `COLDREAD_LOOP_CAP`, the
 *   cap of the loop; when a key is missing the counts are unknown.
 *
 * The file's own problems (a link, not UTF-8, too large; a frontmatter that
 * does not parse) are the loader's `file` and `format` findings, and this
 * rule is skipped for them (`input-failed`). Absence is reported here and
 * not through `needs`, because a skip for an absent input would be silent
 * outside `--final`.
 *
 * In probe mode (`--probe-commands`) both rules read
 * `review/coldread.probe.md` instead, and the digest is computed with the
 * probe command set; outside probe mode that file is never read.
 */
import { DigestError } from "../../canonical/errors.js";
import {
  computeDigest,
  referencedCommandNames,
} from "../../canonical/digest.js";
import { COLDREAD_FILE } from "../../formats/index.js";
import { templatesAtCommandsRef } from "../commands-at-ref.js";
import { COLDREAD_PROBE_FILE } from "../probe.js";
import { LintGitError, assertCommit } from "../git/index.js";
import { valueOf } from "../inputs.js";
import type { GitInputs, RuleContext, RuleDef, RuleFinding } from "../types.js";

const FULL: RuleDef["profiles"] = ["full"];

/** The repository of a rule that declared `needsGit`; the engine skips the rule otherwise. */
function gitOf(ctx: RuleContext): GitInputs {
  if (ctx.git === undefined) {
    throw new Error("a rule read git inputs it did not declare in needsGit");
  }
  return ctx.git;
}

/**
 * The digest of the normative layer the lint is looking at, or the fixed
 * code of why there is none. Mirrors `computeSpecDigest`: the commit
 * `commands_ref` must be a commit, and the argv lists are read only for
 * the commands the test plan names.
 */
function currentDigest(
  ctx: RuleContext,
): { ok: true; digest: string } | { ok: false; code: string } {
  const spec = valueOf(ctx.inputs.spec);
  const testPlan = valueOf(ctx.inputs.testplan);
  const git = gitOf(ctx);
  const ref = spec.frontmatter.commands_ref;
  try {
    assertCommit(git.repo, ref);
    const names = referencedCommandNames(testPlan);
    const commands: Record<string, readonly string[]> = {};
    if (names.length > 0) {
      const templates = templatesAtCommandsRef(
        git.repo,
        ref,
        git.reference,
        ctx.probe?.text,
      );
      if (!templates.ok) return { ok: false, code: templates.code };
      for (const name of names) {
        const argv = templates.byName.get(name);
        // A name the set lacks is left out; `computeDigest` refuses it.
        if (argv !== undefined) commands[name] = argv;
      }
    }
    return { ok: true, digest: computeDigest({ spec, testPlan, commands }) };
  } catch (err) {
    if (err instanceof LintGitError || err instanceof DigestError) {
      return { ok: false, code: err.code };
    }
    throw err;
  }
}

/** The cold read of the run: the probe cold read in probe mode only. */
function coldreadFile(ctx: RuleContext): string {
  return ctx.probe !== undefined ? COLDREAD_PROBE_FILE : COLDREAD_FILE;
}

export function checkColdread(ctx: RuleContext): RuleFinding[] {
  const file = coldreadFile(ctx);
  const cold = ctx.inputs.coldread;
  if (cold === undefined || cold.state === "absent") {
    return [
      {
        file,
        path: "$",
        code: "coldread-missing",
        message: `${file} does not exist: a full spec needs a cold read of the current normative layer (the digest that spec-gate digest prints, and whether the reader worked independently)`,
      },
    ];
  }
  if (cold.state !== "ok") return [];
  const current = currentDigest(ctx);
  if (!current.ok) {
    return [
      {
        file,
        path: "frontmatter.digest",
        code: "coldread-digest-failed",
        message: `the digest of the current normative layer could not be computed (${current.code}), so the cold read is not compared and does not pass`,
      },
    ];
  }
  if (cold.value.digest !== current.digest) {
    return [
      {
        file,
        path: "frontmatter.digest",
        code: "coldread-stale",
        message: `the cold read names digest ${cold.value.digest}, the current normative layer has digest ${current.digest}: the cold read was written for another version of the spec`,
      },
    ];
  }
  return [];
}

export function checkColdreadNotIndependent(ctx: RuleContext): RuleFinding[] {
  const file = coldreadFile(ctx);
  const cold = ctx.inputs.coldread;
  if (cold?.state !== "ok" || cold.value.independent) return [];
  return [
    {
      file,
      path: "frontmatter.independent",
      code: "coldread-not-independent",
      message: `${file} says independent: false, the cold reader worked with the author's context or its blind read took in a file closed to it; the cold read counts as freshness only`,
    },
  ];
}

/**
 * The cap of the cold-read loop: the cold-reader role reads at most this
 * many times, so a cold read that names this round or a later one says the
 * loop ended at the cap.
 */
export const COLDREAD_LOOP_CAP = 3;

/** The id an ack of `coldread-outcome` names. */
const OUTCOME_ACK_ID = "open";

export function checkColdreadOutcome(ctx: RuleContext): RuleFinding[] {
  const file = coldreadFile(ctx);
  const cold = ctx.inputs.coldread;
  if (cold?.state !== "ok") return [];
  const { round, open } = cold.value;
  if (round === undefined || open === undefined) {
    const missing = [
      ...(round === undefined ? ["round"] : []),
      ...(open === undefined ? ["open"] : []),
    ];
    return [
      {
        file,
        path: "frontmatter",
        id: OUTCOME_ACK_ID,
        code: "coldread-outcome-unknown",
        message: `${file} does not record how the cold-read loop ended (${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} missing from its frontmatter): the findings the cold read leaves open are unknown`,
      },
    ];
  }
  if (open.high + open.medium === 0) return [];
  const counts = `high ${open.high}, medium ${open.medium}`;
  if (round >= COLDREAD_LOOP_CAP) {
    return [
      {
        file,
        path: "frontmatter.open",
        id: OUTCOME_ACK_ID,
        code: "coldread-outcome-cap",
        message: `${file} says the cold read at round ${round} leaves open findings (${counts}): the cold-read loop ended at the cap of ${COLDREAD_LOOP_CAP} rounds with open findings still open`,
      },
    ];
  }
  return [
    {
      file,
      path: "frontmatter.open",
      id: OUTCOME_ACK_ID,
      code: "coldread-outcome-open",
      message: `${file} says the cold read at round ${round} leaves open findings (${counts}): the cold read is not clean yet`,
    },
  ];
}
/** The cold-read rules, in the order of `docs/lint.md`. */
export const COLDREAD_RULES: readonly RuleDef[] = [
  {
    id: "coldread",
    level: "error",
    profiles: FULL,
    gated: true,
    ackable: false,
    needsGit: true,
    summary:
      "review/coldread.md exists and its digest is the digest of the normative layer now, computed from spec.md, testplan.yaml and the argv at commands_ref (coldread-missing, coldread-stale, coldread-digest-failed). The check proves the cold read was written for the current layer, not that a reading took place.",
    needs: ["spec", "testplan"],
    uses: ["coldread"],
    check: checkColdread,
  },
  {
    id: "coldread-not-independent",
    level: "warning",
    profiles: FULL,
    gated: true,
    ackable: false,
    summary:
      "review/coldread.md says independent: false: the cold reader worked with the author's context, or its blind read took in a file closed to it. Cannot be acknowledged.",
    needs: [],
    uses: ["coldread"],
    check: checkColdreadNotIndependent,
  },
  {
    id: "coldread-outcome",
    level: "warning",
    profiles: FULL,
    gated: true,
    ackable: true,
    summary:
      "review/coldread.md records how the cold-read loop ended and did not end clean: open findings (high and medium above 0) below the cap of 3 rounds (coldread-outcome-open), at the cap or later (coldread-outcome-cap: the loop ended there with open findings), or with the round and open keys missing so the counts are unknown (coldread-outcome-unknown). Acknowledge with id open.",
    needs: [],
    uses: ["coldread"],
    check: checkColdreadOutcome,
  },
];
