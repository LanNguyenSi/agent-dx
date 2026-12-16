import { unknownSpecReason } from "../bundle.js";
import { describeLimit } from "../bounded-read.js";
import type { Finding, Rule } from "../types.js";

const RULE_ID = "doc-too-large";

export const docTooLargeRule: Rule = {
  id: RULE_ID,
  description:
    "A bundle document over the file size limit is not read: it is one error naming the file, its size and the limit, and no other rule judges its content.",
  run(ctx) {
    const unknown = unknownSpecReason(ctx, true);
    return ctx.oversizedDocs.map((doc): Finding => ({
      ruleId: RULE_ID,
      severity: "error",
      file: doc.relPath,
      message: `Document is ${doc.size} bytes, over the ${describeLimit(doc.limit)} (${doc.limit} bytes) limit; it was not read and no rule judged its content.`,
      ...(unknown !== undefined && doc === ctx.specUnknownBy
        ? { detail: `${unknown}; no other rule ran` }
        : {}),
    }));
  },
};
