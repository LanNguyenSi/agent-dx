import { isV03OrLater } from "../spec-version.js";
import { isRecord } from "../util.js";
import type { Finding, Rule, Severity } from "../types.js";

const RULE_ID = "frontmatter-required";

export const frontmatterRequiredRule: Rule = {
  id: RULE_ID,
  description:
    "Every non-reserved markdown file must have a frontmatter block that parses and carries a non-empty string `type`. Under OKF v0.3 a missing frontmatter block and a missing or empty `type` are warnings instead: such a file is not a concept (the unparseable-YAML finding stays an error).",
  run(ctx) {
    const findings: Finding[] = [];
    // OKF v0.3 (section 3.2, conformance 11.1): a `.md` file with no
    // frontmatter block or no non-empty `type` is not a concept, and a
    // validator SHOULD warn about it -- it is no longer the structural
    // error v0.1 and v0.2 make it. An UNPARSEABLE block is still an error
    // under every version: that is a malformed frontmatter block, not the
    // absence of one, and only the absence is what the spec relaxes.
    const v03 = isV03OrLater(ctx.specVersion);
    const nonConceptSeverity: Severity = v03 ? "warning" : "error";
    for (const doc of ctx.docs) {
      if (doc.isReserved) continue;
      const { frontmatter } = doc;

      if (!frontmatter.present) {
        findings.push({
          ruleId: RULE_ID,
          severity: nonConceptSeverity,
          file: doc.relPath,
          message: v03
            ? "Missing frontmatter block: under OKF v0.3 a markdown file without a frontmatter block is not a concept; the file must open with a `---` line and close with a matching `---` line to be one."
            : "Missing frontmatter block: the file must open with a `---` line and close with a matching `---` line.",
        });
        continue;
      }

      if (frontmatter.parseError) {
        findings.push({
          ruleId: RULE_ID,
          severity: "error",
          file: doc.relPath,
          message: "Frontmatter block is not parseable YAML.",
          detail: frontmatter.parseError,
        });
        continue;
      }

      const type = isRecord(frontmatter.parsed)
        ? frontmatter.parsed.type
        : undefined;
      if (typeof type !== "string" || type.trim() === "") {
        findings.push({
          ruleId: RULE_ID,
          severity: nonConceptSeverity,
          file: doc.relPath,
          message: v03
            ? "Frontmatter `type` must be present and a non-empty string; under OKF v0.3 a markdown file without one is not a concept."
            : "Frontmatter `type` must be present and a non-empty string.",
        });
      }
    }
    return findings;
  },
};
