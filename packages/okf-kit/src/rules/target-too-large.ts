import { describeLimit } from "../bounded-read.js";
import type { Finding, Rule } from "../types.js";

const RULE_ID = "target-too-large";

/**
 * Reports every citation target that a reading rule (`citations-resolve`,
 * `prose-line-references`, `citation-drift`) did not read because it is over
 * the file size limit, one `error` per target and citing document. It reads
 * `ctx.oversizedTargets`, which those rules fill while they run, so it must
 * stay the LAST rule in the registry.
 */
export const targetTooLargeRule: Rule = {
  id: RULE_ID,
  description:
    "A file cited by line, anchor or prose reference is over the file size limit: it was not read and no citation of it was judged. One error per target and citing document.",
  run(ctx) {
    const seen = new Set<string>();
    const findings: Finding[] = [];
    for (const t of ctx.oversizedTargets) {
      const key = `${t.doc}\0${t.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        ruleId: RULE_ID,
        severity: "error",
        file: t.doc,
        message: `Cited file \`${t.target}\` is ${t.size} bytes, over the ${describeLimit(t.limit)} (${t.limit} bytes) limit; it was not read and no citation of it was judged.`,
      });
    }
    return findings;
  },
};
