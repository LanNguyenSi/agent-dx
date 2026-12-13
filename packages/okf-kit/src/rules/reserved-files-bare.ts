import { SUPPORTED_OKF_VERSION_TEXTS, readOkfVersion } from "../bundle.js";
import { isRecord } from "../util.js";
import type { Finding, Rule } from "../types.js";
import { isV02OrLater, isV03OrLater } from "../spec-version.js";

const RULE_ID = "reserved-files-bare";

// OKF v0.3 defines an extension key as ANY frontmatter key the spec does
// not define (section 2: "Extension key: A frontmatter key that this
// specification does not define (§4.1)"; section 4.1: "Consumers MUST NOT
// reject documents that contain unknown keys"), and section 8.1 permits
// extension keys on the bundle-root index.md on top of `okf_version`,
// `title`, `description` and `license`. The `x-<producer>-<name>` spelling
// is only the naming convention section 4.1 recommends to producers, not
// what makes a key an extension key, so under v0.3 every key is allowed on
// the bundle-root index.md EXCEPT the keys the spec defines for concept
// documents (sections 4.1, 5 and 10): the bundle root is not a concept,
// and carrying one of these keys is the misplaced concept frontmatter this
// rule has always rejected.
const V03_ROOT_INDEX_CONCEPT_KEYS: readonly string[] = [
  "type",
  "resource",
  "tags",
  "sources",
  "generated",
  "verified",
  "status",
  "superseded_by",
  "stale_after",
  "runtime",
  "parameters",
  "computation",
  "executor",
  "attester",
];

export const reservedFilesBareRule: Rule = {
  id: RULE_ID,
  description:
    "Reserved files (index.md, log.md, at any depth) must not carry a frontmatter block. Under OKF v0.2 and later the bundle-root index.md alone may carry a frontmatter block: under v0.2 exactly one key, `okf_version`; under v0.3 any key except the ones the spec defines for concept documents (section 8.1; section 2 (with section 4.1) defines any key the spec does not define as an extension key, and the `x-` spelling is only a naming convention). A bundle-root index.md whose block carries an `okf_version` this tool does not recognize is reported with the value it declares and the supported versions.",
  run(ctx) {
    const findings: Finding[] = [];
    for (const doc of ctx.docs) {
      if (!doc.isReserved) continue;
      if (doc.frontmatter.present) {
        const keys = isRecord(doc.frontmatter.parsed)
          ? Object.keys(doc.frontmatter.parsed)
          : [];
        // The v0.2 exception, in full: the BUNDLE ROOT index.md may carry a
        // frontmatter block with exactly the one key the spec allows it,
        // `okf_version`. Everything else stays a finding exactly as under
        // v0.1: any other key next to it (under v0.2 the version block is
        // the ONLY permitted content; v0.3 deliberately relaxes this, see
        // below), the key on a non-root index.md or on log.md,
        // and, under v0.1 (the resolved version, including via `--spec`),
        // any frontmatter block at all. A frontmatter that does not parse
        // is a block whose keys cannot be read, so it cannot qualify as
        // "exactly one key, okf_version" either.
        const isVersionBlock =
          doc.relPath === "index.md" &&
          keys.length === 1 &&
          keys[0] === "okf_version";
        if (isV02OrLater(ctx.specVersion) && doc.relPath === "index.md") {
          if (isVersionBlock) continue;
          if (isV03OrLater(ctx.specVersion)) {
            // The v0.3 relaxation of that exception: the BUNDLE ROOT
            // index.md may carry ANY key the spec does not define for
            // concept documents (section 8.1 with section 4.1: every key
            // the spec does not define is an extension key, whatever it
            // is named; `okf_version`, `title`, `description` and
            // `license` are among the keys it does allow). A block whose
            // keys cannot be read at all (unparseable frontmatter, empty
            // block) has no key to check and stays a finding, exactly as
            // under v0.2. A concept key stays an error, and the message
            // names the offending keys.
            const unexpected = keys.filter((key) =>
              V03_ROOT_INDEX_CONCEPT_KEYS.includes(key),
            );
            if (keys.length > 0 && unexpected.length === 0) continue;
            findings.push({
              ruleId: RULE_ID,
              severity: "error",
              file: doc.relPath,
              message:
                "Bundle-root `index.md` may carry a frontmatter block with any keys except the ones the OKF v0.3 spec defines for concept documents (`" +
                V03_ROOT_INDEX_CONCEPT_KEYS.join("`, `") +
                "`)" +
                (unexpected.length > 0
                  ? `; unexpected ${unexpected.length === 1 ? "key" : "keys"}: ${unexpected
                      .map((key) => `\`${key}\``)
                      .join(", ")}`
                  : "."),
            });
            continue;
          }
          findings.push({
            ruleId: RULE_ID,
            severity: "error",
            file: doc.relPath,
            message:
              "Bundle-root `index.md` may carry a frontmatter block with exactly one key, `okf_version`.",
          });
          continue;
        }
        // A block carrying an `okf_version` this tool does not recognize is
        // the author of a HALF-MIGRATED bundle who named a version this tool
        // does not have: detection could only resolve it to v0.1, and the
        // generic "reserved file must not carry a frontmatter block" below
        // would leave them guessing which key was the problem. Name the value
        // and what IS supported instead, whatever else the block carries.
        // A recognized value (`0.1`, or a `0.2` reached through `--spec v0.1`)
        // is a block this version forbids outright, so it keeps the generic
        // message.
        if (doc.relPath === "index.md" && keys.includes("okf_version")) {
          const declared = readOkfVersion(doc.frontmatter);
          if (declared.version === undefined) {
            findings.push({
              ruleId: RULE_ID,
              severity: "error",
              file: doc.relPath,
              message: `Bundle-root \`index.md\` declares \`okf_version: ${declared.text}\`, which is not a recognized OKF spec version (supported: ${SUPPORTED_OKF_VERSION_TEXTS.join(", ")}); the bundle is checked as v0.1.`,
            });
            continue;
          }
        }
        findings.push({
          ruleId: RULE_ID,
          severity: "error",
          file: doc.relPath,
          message: `Reserved file \`${doc.basename}\` must not carry a frontmatter block.`,
        });
      }
    }
    return findings;
  },
};
