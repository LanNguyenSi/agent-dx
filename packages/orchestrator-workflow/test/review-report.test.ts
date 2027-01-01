import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ARRAY_ELEMENT_EXPECTED,
  ENUM_VALUES,
  FIELD_KINDS,
  FINDING_FIELDS,
  MAPPING_LIST_ELEMENT_EXPECTED,
  REPRODUCTION_FIELDS,
  STRUCTURAL_ONLY_NOTE,
  TOP_LEVEL_FIELDS,
  WITHDRAWN_FIELDS,
  expectedTextFor,
  extractYamlSource,
  validateReviewReport,
} from "../src/review-report.js";
import type { FieldKind, SchemaFieldName } from "../src/review-report.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES_DIR = join(PACKAGE_DIR, "test/fixtures/review-report");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES_DIR, name), "utf8");
}

/**
 * A fresh parse of `valid.yaml`'s inner document as a plain object, one
 * per call so a test that deletes a key never leaks that mutation into
 * another test. `valid.yaml` carries one fully-populated `findings[0]`
 * and `withdrawn[0]` entry, and a filled `reproduction`, precisely so
 * this doubles as the base document every generated case below mutates:
 * each field of each of the four contract constants has a real location
 * to delete or overwrite.
 */
function validDoc(): Record<string, unknown> {
  const { yamlText } = extractYamlSource(fixture("valid.yaml"));
  return parseYaml(yamlText) as Record<string, unknown>;
}

describe("validateReviewReport: complete valid returns", () => {
  it("passes a fenced, complete reviewer return with no diagnostics or warnings", () => {
    const result = validateReviewReport(fixture("valid.yaml"));
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("passes an unfenced (literal YAML) reviewer return the same way", () => {
    const result = validateReviewReport(fixture("valid-unfenced.yaml"));
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it("passes empty findings/missing_tests/residual_risks/withdrawn/runbook_notes lists", () => {
    const result = validateReviewReport(fixture("valid-unfenced.yaml"));
    expect(result.valid).toBe(true);
  });
});

describe("validateReviewReport: runbook_notes", () => {
  it("says an empty list is fine when the field is missing or not a list", () => {
    const missing = validDoc();
    delete missing.runbook_notes;
    expect(validateReviewReport(JSON.stringify(missing)).diagnostics).toEqual([
      {
        path: "runbook_notes",
        expected: "array (may be empty)",
        got: "missing",
      },
    ]);
    const wrongType = { ...validDoc(), runbook_notes: "none" };
    expect(validateReviewReport(JSON.stringify(wrongType)).diagnostics).toEqual(
      [
        {
          path: "runbook_notes",
          expected: "array (may be empty)",
          got: '"none"',
        },
      ],
    );
  });
});

describe("validateReviewReport: fence handling", () => {
  it("tolerates prose after the closing fence as a warning, not a failure", () => {
    const result = validateReviewReport(fixture("prose-after.yaml"));
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      "prose found after the closing ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("tolerates prose before the opening fence as a warning, not a raw YAML parse error (fix-round, review finding L1)", () => {
    const result = validateReviewReport(fixture("prose-before.yaml"));
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([
      "prose found before the opening ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("extractYamlSource locates a fence anywhere in the input and names the discarded leading prose", () => {
    const { yamlText, warnings } = extractYamlSource(
      "Here is my report:\n```yaml\nstatus: reviewed\n```\n",
    );
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "prose found before the opening ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("extractYamlSource strips exactly one leading/trailing fence and names trailing prose", () => {
    const { yamlText, warnings } = extractYamlSource(
      "```yaml\nstatus: reviewed\n```\ntrailing note\n",
    );
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "prose found after the closing ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("extractYamlSource treats unfenced input as literal YAML with no warnings", () => {
    const { yamlText, warnings } = extractYamlSource("status: reviewed\n");
    expect(yamlText).toBe("status: reviewed\n");
    expect(warnings).toEqual([]);
  });

  it("strips a language-less bare ``` fence the same way as a ```yaml one (fix-round, review finding L2)", () => {
    const result = validateReviewReport(fixture("valid-bare-fence.yaml"));
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it("extractYamlSource strips a bare ``` fence with no language tag", () => {
    const { yamlText, warnings } = extractYamlSource(
      "```\nstatus: reviewed\n```\n",
    );
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([]);
  });

  it("a fenced snippet inside a description value does not close the block early: the closing fence must start at column 0 (fix-round, review finding L3)", () => {
    const raw = fixture("valid-inner-fence.yaml");
    const { yamlText, warnings } = extractYamlSource(raw);
    // The whole document survives extraction, including the indented
    // inner fence and every field written after it; the pre-fix pattern
    // closed the block at the inner fence and truncated the document
    // mid-value, which surfaced as diagnostics about fields the return
    // actually carried.
    expect(yamlText).toContain("const value = record[key];");
    expect(yamlText).toContain("method_applied: rigorous");
    expect(warnings).toEqual([]);

    const result = validateReviewReport(raw);
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it("a fence closed by a longer run of backticks still ends at that line and the yaml text is extracted", () => {
    const { yamlText, warnings } = extractYamlSource(
      "```yaml\nstatus: reviewed\n`````\n",
    );
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([]);
  });

  it("an indented opening fence is not a fence, so a column-0 closer after it is not paired with it", () => {
    const raw = "  ```yaml\nstatus: reviewed\n`````\n";
    expect(extractYamlSource(raw).yamlText).toBe(raw);
  });

  it("prefers a later ```yaml fence over an earlier untagged fence, warns the earlier fence was skipped, and does not also call it prose", () => {
    const raw = "```bash\necho not yaml\n```\n```yaml\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    // Only the skip warning fires: the text preceding the chosen fence
    // is exactly the skipped ```bash fence plus whitespace, so the
    // before-warning (which would otherwise call that same fenced block
    // "prose") is suppressed.
    expect(warnings).toEqual([
      "1 earlier fenced block without a yaml/yml tag was skipped in favor of the later `yaml` fenced block; only that later block was validated",
    ]);
  });

  it("still warns about real prose ahead of a skipped fence, distinct from the skipped fence itself", () => {
    const raw =
      "Some notes first.\n```bash\necho not yaml\n```\n```yaml\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "1 earlier fenced block without a yaml/yml tag was skipped in favor of the later `yaml` fenced block; only that later block was validated",
      "prose found before the opening ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("names the plural skip warning when two earlier fences are skipped for a yaml fence last (M4)", () => {
    const raw =
      "```bash\necho 1\n```\n```\necho 2\n```\n```yaml\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "2 earlier fenced blocks without a yaml/yml tag were skipped in favor of the later `yaml` fenced block; only that later block was validated",
    ]);
  });

  it("prefers a later yaml fence over CRLF-terminated skipped fences, with no stray \\r left in the chosen text (M3)", () => {
    const raw =
      "```bash\r\necho not yaml\r\n```\r\n```yaml\r\nstatus: reviewed\r\n```\r\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(yamlText).not.toContain("\r");
    expect(warnings).toEqual([
      "1 earlier fenced block without a yaml/yml tag was skipped in favor of the later `yaml` fenced block; only that later block was validated",
    ]);
  });

  it("recognises a yaml tag followed by attributes (```yaml title=x), which the pre-widening capture matched no fence for at all", () => {
    const raw = "```yaml title=x\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([]);
  });

  it("prefers a later ```yaml fence over an earlier ```bash title=x fence, recognising the attribute-bearing fence as skipped rather than as unmatched", () => {
    const raw =
      "```bash title=x\necho not yaml\n```\n```yaml\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "1 earlier fenced block without a yaml/yml tag was skipped in favor of the later `yaml` fenced block; only that later block was validated",
    ]);
  });

  it("prefers a later ```yaml title=x fence over an earlier plain untagged fence: the tag test reads only the first word, not the whole info string", () => {
    const raw =
      "```bash\necho not yaml\n```\n```yaml title=x\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "1 earlier fenced block without a yaml/yml tag was skipped in favor of the later `yaml` fenced block; only that later block was validated",
    ]);
  });

  it("keeps first-fence behaviour when neither of two fences is tagged yaml/yml", () => {
    const raw = "```\nstatus: reviewed\n```\n```\nrole: reviewer\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    // No skip warning (neither fence is tagged yaml/yml, so the first is
    // kept, as before this task); the second fence still reads as
    // trailing prose after the chosen (first) one, same as any other
    // discarded trailing text.
    expect(warnings).toEqual([
      "prose found after the closing ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("treats a ```yml tag the same as ```yaml", () => {
    const raw = "```yml\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([]);
  });

  it("prefers a ```yaml fence found after an earlier untagged fence, the same as one found after a differently-tagged fence", () => {
    const raw = "```\nrole: reviewer\n```\n```yaml\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "1 earlier fenced block without a yaml/yml tag was skipped in favor of the later `yaml` fenced block; only that later block was validated",
    ]);
  });

  it("recognises a fence opened with four backticks: the tag is the info string after the whole run, not the run's leftover backticks", () => {
    const raw = "````yaml\nstatus: reviewed\n````\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([]);
  });

  it("prefers a later ````yaml fence over an earlier ```bash fence, with the skip warning as the only warning", () => {
    const raw =
      "```bash\necho not yaml\n```\n````yaml\nstatus: reviewed\n````\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([
      "1 earlier fenced block without a yaml/yml tag was skipped in favor of the later `yaml` fenced block; only that later block was validated",
    ]);
  });

  it("closes a four-backtick fence at its own four-backtick run, not at a ``` line at column 0 inside the body", () => {
    // Four backticks are what a reviewer reaches for when the return
    // itself quotes a fenced snippet at column 0, where the indentation
    // rule pinned above does not help: the closing run must be at least
    // as long as the opening one, so the inner ``` pair is body text.
    const raw =
      "````yaml\nstatus: reviewed\nnote: see the snippet below\n```ts\nconst value = record[key];\n```\nmethod_applied: rigorous\n````\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toContain("const value = record[key];");
    expect(yamlText).toContain("method_applied: rigorous");
    expect(warnings).toEqual([]);
  });

  it("reads a comma-joined tag as one word: ```yaml,title=x is not a yaml fence, so an earlier ```bash fence is kept", () => {
    const raw =
      "```bash\necho not yaml\n```\n```yaml,title=x\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("echo not yaml");
    expect(warnings).toEqual([
      "prose found after the closing ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("still warns for a report followed by a kit reference heading, which only validate-briefing exempts", () => {
    const raw = `${fixture("valid.yaml")}\n## Test rules\n\nbody\n`;
    expect(validateReviewReport(raw).warnings).toContain(
      "prose found after the closing ```yaml fence; only the fenced block was validated",
    );
    expect(extractYamlSource(raw).warnings).toEqual([
      "prose found after the closing ```yaml fence; only the fenced block was validated",
    ]);
  });

  it("treats a lone ```js title=x fence as a fence, not as unfenced literal YAML", () => {
    const raw = "```js title=x\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe("status: reviewed");
    expect(warnings).toEqual([]);
  });

  it("does not close a fence at a run trailed by prose: the closing line carries nothing but whitespace after its run", () => {
    // Drop that tail clause and this input closes at "``` end", so the
    // return validates as the fenced block plus a prose-after warning
    // instead of being handed to the parser whole.
    const raw = "```yaml\nstatus: reviewed\n``` end\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe(raw);
    expect(warnings).toEqual([]);
  });

  it("treats an opener longer than every closing run as no fence at all, rather than splitting the run so its leftover backticks start the tag", () => {
    const raw = "````yaml\nstatus: reviewed\n```\n";
    const { yamlText, warnings } = extractYamlSource(raw);
    expect(yamlText).toBe(raw);
    expect(warnings).toEqual([]);
  });

  it("returns promptly on a long backtick run with no closer: the opening run is never re-entered at a shorter length", () => {
    // The lookarounds around the run are what bound this. Re-entering a
    // 2000-backtick run at every shorter length from every offset inside
    // it, each retry rescanning the lazy body, takes tens of seconds on
    // this ~22 KB input; the bound is loose enough that only that class
    // of blow-up trips it.
    const raw = "`".repeat(2000) + "yaml\n" + "status: reviewed\n".repeat(1200);
    const startedAt = performance.now();
    const { yamlText, warnings } = extractYamlSource(raw);
    const elapsedMs = performance.now() - startedAt;
    expect(yamlText).toBe(raw);
    expect(warnings).toEqual([]);
    expect(elapsedMs).toBeLessThan(2000);
  });

  // Fence detection is shared with `validate-briefing`. The time of a long
  // input is compared with the time of an input a tenth its size, so a slow
  // machine does not fail a linear scan and a quadratic one cannot pass.
  // The return itself is unfenced: a fenced one would close the open fences.
  it.each([
    ["a run of backticks at the start", (n: number) => `${"`".repeat(n)}\n`],
    [
      "an opening fence that never closes, then a run",
      (n: number) => `\`\`\`yaml\n${"`".repeat(n)}x\n`,
    ],
    [
      "many opening fences and no closing line",
      (n: number) => "```x\n".repeat(Math.ceil(n / 5)),
    ],
    [
      "many fences opened and closed",
      (n: number) => "```\nx\n```\n".repeat(Math.ceil(n / 12)),
    ],
  ])("finds the fences in time linear in the input: %s", (_name, build) => {
    const timeOf = (n: number): number => {
      const raw = `${build(n)}${stringifyYaml(validDoc())}`;
      const started = performance.now();
      validateReviewReport(raw);
      return performance.now() - started;
    };
    const best = (n: number): number =>
      Math.min(timeOf(n), timeOf(n), timeOf(n));
    timeOf(2_000);
    const small = Math.max(best(20_000), 20);
    expect(best(200_000)).toBeLessThan(small * 40);
  });
});

describe("validateReviewReport: edge-case inputs behave sanely", () => {
  it("reports a root-level diagnostic for a completely empty file rather than throwing", () => {
    const result = validateReviewReport(fixture("empty.yaml"));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      { path: "<root>", expected: "a YAML mapping (object)", got: "null" },
    ]);
  });

  it("reports a root-level diagnostic for a non-mapping (bare scalar) document", () => {
    const result = validateReviewReport(fixture("non-mapping-scalar.yaml"));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "<root>",
        expected: "a YAML mapping (object)",
        got: '"just a plain scalar string, not a mapping"',
      },
    ]);
  });

  it("reports a root-level parse diagnostic for multi-document YAML instead of throwing", () => {
    const result = validateReviewReport(fixture("multi-document.yaml"));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].path).toBe("<root>");
    expect(result.diagnostics[0].expected).toBe("valid YAML");
  });

  it("accepts a complete, correctly fenced return with CRLF line endings throughout", () => {
    const result = validateReviewReport(fixture("valid-crlf.yaml"));
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });
});

/**
 * Schema-derived coverage. ONE generator, driven by the four contract
 * constants and by the per-field `FIELD_KINDS` descriptor they sit next
 * to in `src/review-report.ts`, produces every case in this block. It
 * replaces the three hand-enumerated tables earlier rounds added (a
 * deletion table, an enum table, a predicate table): each of those
 * enumerated one kind of check, and each time the next kind turned out
 * to be unpinned -- the wrong-type and wrong-shape rejection branches
 * survived a full suite while a comment claimed type was covered.
 * Deriving the cases from the schema is what closes that class: a field
 * cannot sit in a constant without a declared kind (a compile error in
 * `FIELD_KINDS`) or without a checker (a compile error in the dispatch
 * tables), and a kind cannot exist without its own input classes here (a
 * compile error in `REJECTED_VALUES`/`ACCEPTED_VALUES`).
 *
 * What the generated cases pin, for every field of every constant:
 *
 * - presence: a deleted key is exactly one `missing` diagnostic at that
 *   field's path;
 * - type: every JS type the declared kind rejects (a number, a string,
 *   an array, a mapping, a YAML boolean, and a bare `key:` that parses
 *   as null) is exactly one diagnostic at that path;
 * - enum membership: a string outside the enum is rejected, a YAML
 *   boolean is rejected (the `yes`/`no` spellings are strings, not
 *   booleans), and every spelling the enum does list is accepted;
 * - non-emptiness: an empty string and a blank one are both rejected
 *   where the kind is `non-empty-string`, and the empty string is
 *   accepted where the kind is `string`;
 * - scalar tolerance: a number is accepted where the kind is `scalar`
 *   and rejected where it is `string`;
 * - container shape: a non-array `findings`/`withdrawn` and a
 *   non-mapping `reproduction` are rejected at the container's own path,
 *   a scalar or null element at the element's path, and an empty list is
 *   accepted;
 * - array element kind: a non-string element (a number, a mapping) of a
 *   plain `array`-kind field (`summary`, `missing_tests`,
 *   `residual_risks`) is rejected at `<field>[<index>]`, expecting
 *   `string`, while an empty-array field and a string element (including
 *   an empty string) are accepted;
 * - the diagnostic itself: path, `expected` (the schema's own
 *   `expectedTextFor`, never a text retyped here) and `got` are asserted
 *   in full, and a rejecting case must produce exactly one diagnostic,
 *   so a checker that also fires at another path fails as well.
 *
 * What it does not pin: semantic adequacy or any cross-field rule, which
 * this validator deliberately never judges; and a rule added INSIDE an
 * existing checker without a new FieldKind (a length bound on a string,
 * say) is generated for by nothing here and needs its own kind or its
 * own named test to be pinned. Emptiness of a plain `array`-kind
 * field's own string elements is likewise not judged (see
 * {@link checkArrayField}'s own doc comment in `src/review-report.ts`).
 *
 * Where a new field or kind must be declared: a new contract field goes
 * into its constant, into the matching dispatch table, and into
 * `FIELD_KINDS`, which are typed against each other; a new kind goes
 * into `FieldKind`, into `KIND_EXPECTED` (both in `src`), and into
 * `REJECTED_VALUES` and `ACCEPTED_VALUES` below. Nothing else needs a
 * new test: the cases for that field or kind are generated from those
 * declarations.
 */
describe("validateReviewReport: schema-derived coverage of every field and input class", () => {
  /** One input value, with the rendering the validator gives it in `got`. */
  interface ProbeValue {
    label: string;
    value: unknown;
    got: string;
  }

  const NUMBER: ProbeValue = { label: "a number", value: 42, got: "42" };
  const TEXT: ProbeValue = {
    label: "a string",
    value: "a plain string",
    got: '"a plain string"',
  };
  const ARRAY: ProbeValue = {
    label: "an array",
    value: ["x"],
    got: "array(length=1)",
  };
  const MAPPING: ProbeValue = {
    label: "a mapping",
    value: { nested: "v" },
    got: "mapping",
  };
  const BOOLEAN: ProbeValue = {
    label: "a YAML boolean",
    value: true,
    got: "true",
  };
  const NULL: ProbeValue = {
    label: "null (a key written with no value)",
    value: null,
    got: "null",
  };
  const EMPTY_STRING: ProbeValue = {
    label: "an empty string",
    value: "",
    got: '""',
  };
  const BLANK_STRING: ProbeValue = {
    label: "a blank (whitespace-only) string",
    value: "   ",
    got: '"   "',
  };
  const EMPTY_ARRAY: ProbeValue = {
    label: "an empty array",
    value: [],
    got: "array(length=0)",
  };
  const NUMERIC_STRING: ProbeValue = {
    label: "a numeric string",
    value: "5",
    got: '"5"',
  };
  const OUT_OF_ENUM: ProbeValue = {
    label: "a string outside the enum",
    value: "not-a-real-enum-value",
    got: '"not-a-real-enum-value"',
  };

  /**
   * Values every field of that kind must reject. Keyed by `FieldKind`, so
   * a kind added to the schema without its own rejected values fails to
   * typecheck instead of generating no cases.
   */
  const REJECTED_VALUES: Record<FieldKind, readonly ProbeValue[]> = {
    enum: [NUMBER, ARRAY, MAPPING, BOOLEAN, NULL],
    string: [NUMBER, ARRAY, MAPPING, BOOLEAN, NULL],
    "non-empty-string": [
      NUMBER,
      ARRAY,
      MAPPING,
      BOOLEAN,
      NULL,
      EMPTY_STRING,
      BLANK_STRING,
    ],
    scalar: [ARRAY, MAPPING, BOOLEAN, NULL],
    array: [NUMBER, TEXT, MAPPING, BOOLEAN, NULL],
    "mapping-list": [NUMBER, TEXT, MAPPING, BOOLEAN, NULL],
    mapping: [NUMBER, TEXT, ARRAY, BOOLEAN, NULL],
  };

  /**
   * Values every field of that kind must accept, which is what separates
   * one kind from its neighbours: the empty string separates `string`
   * from `non-empty-string`, a number separates `scalar` from `string`,
   * and an empty list separates `array`/`mapping-list` from a checker
   * that demanded content. `enum` is empty here because its accepted
   * values are the enum's own spellings, generated per field below.
   */
  const ACCEPTED_VALUES: Record<FieldKind, readonly ProbeValue[]> = {
    enum: [],
    string: [EMPTY_STRING, TEXT],
    "non-empty-string": [TEXT],
    scalar: [NUMBER, NUMERIC_STRING],
    array: [EMPTY_ARRAY, ARRAY],
    "mapping-list": [EMPTY_ARRAY],
    mapping: [],
  };

  /** Elements a `mapping-list` must reject at the element's own path. */
  const NON_MAPPING_ELEMENTS: readonly ProbeValue[] = [NUMBER, NULL];

  /** Elements a plain `array`-kind field must reject at the element's own path. */
  const NON_STRING_ELEMENTS: readonly ProbeValue[] = [
    NUMBER,
    MAPPING,
    NULL,
    BOOLEAN,
  ];

  /**
   * The four contract constants, each with the validator's own path
   * format for its fields and the record inside a fresh `validDoc()` that
   * owns them. `valid.yaml` carries one fully populated `findings[0]`,
   * one `withdrawn[0]` and a filled `reproduction` precisely so every
   * field of every constant has a real location to mutate.
   */
  interface Level {
    constant: string;
    fields: readonly SchemaFieldName[];
    path: (field: string) => string;
    owner: (doc: Record<string, any>) => Record<string, unknown>;
  }

  const LEVELS: readonly Level[] = [
    {
      constant: "TOP_LEVEL_FIELDS",
      fields: TOP_LEVEL_FIELDS,
      path: (field) => field,
      owner: (doc) => doc,
    },
    {
      constant: "FINDING_FIELDS",
      fields: FINDING_FIELDS,
      path: (field) => `findings[0].${field}`,
      owner: (doc) => doc.findings[0],
    },
    {
      constant: "REPRODUCTION_FIELDS",
      fields: REPRODUCTION_FIELDS,
      path: (field) => `reproduction.${field}`,
      owner: (doc) => doc.reproduction,
    },
    {
      constant: "WITHDRAWN_FIELDS",
      fields: WITHDRAWN_FIELDS,
      path: (field) => `withdrawn[0].${field}`,
      owner: (doc) => doc.withdrawn[0],
    },
  ];

  type CaseClass = "missing" | "wrong-type" | "out-of-enum" | "accepted";

  interface GeneratedCase {
    name: string;
    constant: string;
    field: SchemaFieldName;
    kind: FieldKind;
    klass: CaseClass;
    apply: (doc: Record<string, any>) => void;
    /**
     * The single diagnostic this case must produce, or `undefined` for an
     * accepted case, which must produce none.
     */
    diagnostic?: { path: string; expected: string; got: string };
  }

  function buildCases(): GeneratedCase[] {
    const cases: GeneratedCase[] = [];
    for (const level of LEVELS) {
      for (const field of level.fields) {
        const kind: FieldKind = FIELD_KINDS[field];
        const path = level.path(field);
        const expected = expectedTextFor(field);
        const common = { constant: level.constant, field, kind };
        const setter =
          (value: unknown) =>
          (doc: Record<string, any>): void => {
            level.owner(doc)[field] = value;
          };

        cases.push({
          ...common,
          name: `${path} (${kind}): a deleted key is one missing diagnostic`,
          klass: "missing",
          apply: (doc) => {
            delete level.owner(doc)[field];
          },
          diagnostic: { path, expected, got: "missing" },
        });

        for (const probe of REJECTED_VALUES[kind]) {
          cases.push({
            ...common,
            name: `${path} (${kind}): rejects ${probe.label}`,
            klass: "wrong-type",
            apply: setter(probe.value),
            diagnostic: { path, expected, got: probe.got },
          });
        }

        if (kind === "enum") {
          cases.push({
            ...common,
            name: `${path} (enum): rejects ${OUT_OF_ENUM.label}`,
            klass: "out-of-enum",
            apply: setter(OUT_OF_ENUM.value),
            diagnostic: { path, expected, got: OUT_OF_ENUM.got },
          });
          for (const allowed of ENUM_VALUES[field]) {
            cases.push({
              ...common,
              name: `${path} (enum): accepts the spelling "${allowed}"`,
              klass: "accepted",
              apply: setter(allowed),
            });
          }
        }

        if (kind === "mapping-list") {
          for (const probe of NON_MAPPING_ELEMENTS) {
            cases.push({
              ...common,
              name: `${path} (mapping-list): rejects an element that is ${probe.label}`,
              klass: "wrong-type",
              apply: setter([probe.value]),
              diagnostic: {
                path: `${path}[0]`,
                expected: MAPPING_LIST_ELEMENT_EXPECTED,
                got: probe.got,
              },
            });
          }
        }

        if (kind === "array") {
          for (const probe of NON_STRING_ELEMENTS) {
            cases.push({
              ...common,
              name: `${path} (array): rejects an element that is ${probe.label}`,
              klass: "wrong-type",
              apply: setter([probe.value]),
              diagnostic: {
                path: `${path}[0]`,
                expected: ARRAY_ELEMENT_EXPECTED,
                got: probe.got,
              },
            });
          }
        }

        for (const probe of ACCEPTED_VALUES[kind]) {
          cases.push({
            ...common,
            name: `${path} (${kind}): accepts ${probe.label}`,
            klass: "accepted",
            apply: setter(probe.value),
          });
        }
      }
    }
    return cases;
  }

  const CASES = buildCases();

  function casesFor(level: Level, field: SchemaFieldName): GeneratedCase[] {
    return CASES.filter(
      (entry) => entry.constant === level.constant && entry.field === field,
    );
  }

  it("self-check: every constant entry has at least a missing and a wrong-type case, and no case names a field no constant declares", () => {
    for (const level of LEVELS) {
      for (const field of level.fields) {
        const label = `${level.constant}.${field}`;
        const classes = casesFor(level, field).map((entry) => entry.klass);
        expect(classes, label).toContain("missing");
        expect(classes, label).toContain("wrong-type");
        expect(classes.length, label).toBeGreaterThanOrEqual(2);
      }
    }
    const covered = [
      ...new Set(CASES.map((entry) => `${entry.constant}.${entry.field}`)),
    ].sort();
    const declared = LEVELS.flatMap((level) =>
      level.fields.map((field) => `${level.constant}.${field}`),
    ).sort();
    expect(covered).toEqual(declared);
  });

  it("self-check: every enum-kind field is declared in ENUM_VALUES and gets an out-of-enum case plus one accepted case per spelling", () => {
    const enumFields = Object.entries(FIELD_KINDS)
      .filter(([, kind]) => kind === "enum")
      .map(([field]) => field)
      .sort();
    expect(enumFields).toEqual(Object.keys(ENUM_VALUES).sort());
    for (const level of LEVELS) {
      for (const field of level.fields) {
        if (FIELD_KINDS[field] !== "enum") continue;
        const label = `${level.constant}.${field}`;
        const classes = casesFor(level, field).map((entry) => entry.klass);
        expect(classes, label).toContain("out-of-enum");
        expect(
          classes.filter((klass) => klass === "accepted").length,
          label,
        ).toBe(ENUM_VALUES[field].length);
      }
    }
  });

  it("self-check: the generated case count per constant array", () => {
    const counts: Record<string, number> = {};
    for (const entry of CASES) {
      counts[entry.constant] = (counts[entry.constant] ?? 0) + 1;
    }
    // Fields times input classes, per constant. These numbers move only
    // when the contract gains a field or an enum spelling, or when a kind
    // gains an input class: each is a deliberate change, so update the
    // numbers together with it rather than loosening this to a bound. A
    // generator whose case list was emptied or shortened fails here
    // whatever else it still produces.
    expect(counts).toEqual({
      TOP_LEVEL_FIELDS: 118,
      FINDING_FIELDS: 61,
      REPRODUCTION_FIELDS: 31,
      WITHDRAWN_FIELDS: 17,
    });
  });

  // A plain loop rather than `it.each`, which renders an interpolated
  // `$name` through a truncating inspector: several generated cases for
  // one field then read identically in the report, and a failing case is
  // no longer identifiable by its own title.
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const doc = validDoc();
      testCase.apply(doc);
      const result = validateReviewReport(stringifyYaml(doc));
      if (testCase.diagnostic === undefined) {
        expect(result.diagnostics).toEqual([]);
        expect(result.valid).toBe(true);
        return;
      }
      expect(result.diagnostics).toEqual([testCase.diagnostic]);
      expect(result.valid).toBe(false);
    });
  }

  it("rejects a YAML boolean where the enum spells yes/no, with a diagnostic naming the three spellings", () => {
    const doc = validDoc();
    (doc.findings as Record<string, unknown>[])[0].introduced_by_delta = true;
    const result = validateReviewReport(stringifyYaml(doc));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "findings[0].introduced_by_delta",
        expected: "yes | no | unknown",
        got: "true",
      },
    ]);
  });

  it("accepts an unknown extra top-level key: the contract's fields are required, additions are not forbidden", () => {
    const doc = validDoc();
    doc.an_extra_key_the_contract_does_not_name = "some value";
    const result = validateReviewReport(stringifyYaml(doc));
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });
});

describe("validateReviewReport: reproduction text of a rigorous or adversarial review", () => {
  // Each row sets method_applied and the reproduction fields of a fresh valid
  // return. `blank` lists the reproduction fields that must be reported.
  const rows: Array<{
    name: string;
    methodApplied: string;
    reproduction: Record<string, unknown>;
    blank: string[];
  }> = [
    {
      name: "rigorous with a blank method",
      methodApplied: "rigorous",
      reproduction: { method: "  " },
      blank: ["method"],
    },
    {
      name: "rigorous with an empty result",
      methodApplied: "rigorous",
      reproduction: { result: "" },
      blank: ["result"],
    },
    {
      name: "adversarial with both blank",
      methodApplied: "adversarial",
      reproduction: { method: "", result: " " },
      blank: ["method", "result"],
    },
    {
      name: "normal keeps blank texts valid",
      methodApplied: "normal",
      reproduction: { method: "", result: "" },
      blank: [],
    },
    ...["normal", "rigorous", "adversarial"].map((methodApplied) => ({
      name: `${methodApplied} with not_applicable and filled texts`,
      methodApplied,
      reproduction: { matches_implementer_claim: "not_applicable" },
      blank: [],
    })),
    {
      name: "rigorous with a numeric result is not blank",
      methodApplied: "rigorous",
      reproduction: { result: 3 },
      blank: [],
    },
  ];

  for (const row of rows) {
    it(row.name, () => {
      const doc = validDoc();
      doc.method_applied = row.methodApplied;
      Object.assign(
        doc.reproduction as Record<string, unknown>,
        row.reproduction,
      );
      const result = validateReviewReport(stringifyYaml(doc));
      expect(result.diagnostics.map((d) => d.path)).toEqual(
        row.blank.map((field) => `reproduction.${field}`),
      );
      expect(result.valid).toBe(row.blank.length === 0);
    });
  }
});

describe("validateReviewReport: array element-kind edge cases beyond the generated single-element probes", () => {
  it("reports one diagnostic per offending element, each at its own index, alongside untouched valid elements", () => {
    const doc = validDoc();
    doc.summary = ["a real bullet", 42, { nested: "v" }, "another bullet"];
    const result = validateReviewReport(stringifyYaml(doc));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      { path: "summary[1]", expected: "string", got: "42" },
      { path: "summary[2]", expected: "string", got: "mapping" },
    ]);
  });

  it("accepts an empty string element: emptiness is not judged, only element kind", () => {
    const doc = validDoc();
    doc.missing_tests = ["", "   ", "a real gap"];
    const result = validateReviewReport(stringifyYaml(doc));
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it("checks missing_tests and residual_risks independently of summary and of each other", () => {
    const doc = validDoc();
    doc.missing_tests = [7];
    doc.residual_risks = [{ nested: "v" }];
    const result = validateReviewReport(stringifyYaml(doc));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      { path: "missing_tests[0]", expected: "string", got: "7" },
      { path: "residual_risks[0]", expected: "string", got: "mapping" },
    ]);
  });

  it("rejects a bare blank bullet and a ~ bullet as null, not as an empty string", () => {
    // A bare `- ` or `- ~` bullet parses as YAML null, not as an empty
    // string: only an explicitly quoted placeholder is a string that
    // passes. `stringifyYaml`'s own rendering of a JS `null` element
    // would write `- null`, not a bare bullet, so this is asserted
    // against literal YAML source text instead of a stringified doc, the
    // same way `extractYamlSource`'s own fence tests read raw text.
    const raw = [
      "status: reviewed",
      "role: reviewer",
      "task_id: T-003",
      "summary:",
      "  - ",
      "  - ~",
      '  - ""',
      "findings: []",
      "acceptance_recommendation: accept_with_notes",
      "missing_tests: []",
      "residual_risks: []",
      "reproduction:",
      '  method: ""',
      '  sample_size: ""',
      '  result: ""',
      "  matches_implementer_claim: not_applicable",
      "method_applied: normal",
      "withdrawn: []",
      "runbook_notes: []",
      "",
    ].join("\n");
    const result = validateReviewReport(raw);
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      { path: "summary[0]", expected: "string", got: "null" },
      { path: "summary[1]", expected: "string", got: "null" },
    ]);
  });
});

describe("validateReviewReport: missing required fields", () => {
  it("reports a precise diagnostic for a missing acceptance_recommendation", () => {
    const result = validateReviewReport(
      fixture("missing-acceptance-recommendation.yaml"),
    );
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "acceptance_recommendation",
        expected: ENUM_VALUES.acceptance_recommendation.join(" | "),
        got: "missing",
      },
    ]);
  });

  it("reports a precise diagnostic for a missing method_applied", () => {
    const result = validateReviewReport(fixture("missing-method-applied.yaml"));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "method_applied",
        expected: ENUM_VALUES.method_applied.join(" | "),
        got: "missing",
      },
    ]);
  });

  it("reports a precise diagnostic for a findings entry missing severity", () => {
    const result = validateReviewReport(fixture("missing-severity.yaml"));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "findings[0].severity",
        expected: ENUM_VALUES.severity.join(" | "),
        got: "missing",
      },
    ]);
  });
});

describe("validateReviewReport: invalid enum values", () => {
  it("reports a precise diagnostic for an invalid severity spelling", () => {
    const result = validateReviewReport(fixture("invalid-enum.yaml"));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "findings[0].severity",
        expected: ENUM_VALUES.severity.join(" | "),
        got: '"severe"',
      },
    ]);
  });

  it("rejects every field's out-of-enum value with its own diagnostic", () => {
    const base = {
      status: "reviewed",
      role: "reviewer",
      task_id: "T-000",
      summary: [],
      findings: [],
      acceptance_recommendation: "accept",
      missing_tests: [],
      residual_risks: [],
      reproduction: {
        method: "m",
        sample_size: "1",
        result: "r",
        matches_implementer_claim: "matched",
      },
      method_applied: "normal",
      withdrawn: [],
      runbook_notes: [],
    };

    function toYaml(record: Record<string, unknown>): string {
      // Minimal hand-rolled emitter is unnecessary: reuse the `yaml`
      // package indirectly by round-tripping through JSON-compatible
      // structures is out of scope here; instead compose the handful of
      // top-level scalar overrides directly as YAML text.
      const lines = Object.entries(record).map(([key, value]) => {
        if (typeof value === "object") {
          return `${key}: ${JSON.stringify(value)}`;
        }
        return `${key}: ${String(value)}`;
      });
      return lines.join("\n");
    }

    const statusResult = validateReviewReport(
      toYaml({ ...base, status: "review-in-progress" }),
    );
    expect(statusResult.diagnostics).toContainEqual({
      path: "status",
      expected: "reviewed",
      got: '"review-in-progress"',
    });

    const roleResult = validateReviewReport(
      toYaml({ ...base, role: "implementer" }),
    );
    expect(roleResult.diagnostics).toContainEqual({
      path: "role",
      expected: "reviewer",
      got: '"implementer"',
    });

    const recommendationResult = validateReviewReport(
      toYaml({ ...base, acceptance_recommendation: "looks-fine" }),
    );
    expect(recommendationResult.diagnostics).toContainEqual({
      path: "acceptance_recommendation",
      expected: ENUM_VALUES.acceptance_recommendation.join(" | "),
      got: '"looks-fine"',
    });

    const methodResult = validateReviewReport(
      toYaml({ ...base, method_applied: "thorough" }),
    );
    expect(methodResult.diagnostics).toContainEqual({
      path: "method_applied",
      expected: ENUM_VALUES.method_applied.join(" | "),
      got: '"thorough"',
    });
  });
});

describe("validateReviewReport: never implies acceptance", () => {
  it("STRUCTURAL_ONLY_NOTE names semantic adequacy, waivers, and orchestrator acceptance", () => {
    expect(STRUCTURAL_ONLY_NOTE).toContain("does not judge semantic adequacy");
    expect(STRUCTURAL_ONLY_NOTE).toContain("cannot waive findings");
    expect(STRUCTURAL_ONLY_NOTE).toContain(
      "does not constitute orchestrator acceptance",
    );
  });

  it("passing validation never prints an accepting word (accept/approve/pass the review)", () => {
    const result = validateReviewReport(fixture("valid.yaml"));
    expect(result.valid).toBe(true);
    // The validator's own vocabulary is "structurally valid", never
    // "accepted"/"approved": those verbs belong to the orchestrator.
    expect(JSON.stringify(result).toLowerCase()).not.toMatch(
      /\baccepted\b|\bapproved\b/,
    );
  });
});

describe("validateReviewReport: malformed YAML", () => {
  it("reports a root-level diagnostic for unparsable YAML instead of throwing", () => {
    const result = validateReviewReport("```yaml\nstatus: [reviewed\n```\n");
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0].path).toBe("<root>");
  });

  it("reports a root-level diagnostic when the document is not a mapping", () => {
    const result = validateReviewReport("- just\n- a\n- list\n");
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0]).toMatchObject({
      path: "<root>",
      expected: "a YAML mapping (object)",
    });
  });
});

describe("CLI: orchestrator-workflow validate-review-report", () => {
  function run(args: string[], input?: string) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "validate-review-report", ...args],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        timeout: 30_000,
        input,
      },
    );
  }

  it("exits 0 for a valid file, printing the verdict and the structural-only note to the same stream (stdout)", () => {
    const result = run([join(FIXTURES_DIR, "valid.yaml")]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Structurally valid reviewer return.");
    // fix-round, review finding L5: the verdict and its qualifying note
    // must land on the same stream; previously the verdict printed to
    // stdout while the note printed to stderr, splitting one reading in
    // two.
    expect(result.stdout).toContain(STRUCTURAL_ONLY_NOTE);
    expect(result.stderr).toBe("");
  });

  it("exits 1 for a file missing acceptance_recommendation, naming the field and printing the note to the same stream (stdout)", () => {
    const result = run([
      join(FIXTURES_DIR, "missing-acceptance-recommendation.yaml"),
    ]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("acceptance_recommendation");
    expect(result.stdout).toContain(STRUCTURAL_ONLY_NOTE);
    expect(result.stderr).toBe("");
  });

  const hint = (positions: string) =>
    `Hint: the Round-2 halt rule may apply to ${positions} (recurrence: repeated, introduced_by_delta: yes or unknown). If it does, decide split or redesign in 03-decisions.md before the next implementer spawn. This hint is neither a finding nor an authorization: whether the class was addressed before stays the orchestrator's judgment.`;

  it.each<[string, Array<[string, string]>, string | undefined, string?]>([
    ["repeated with yes", [["repeated", "yes"]], "findings[0]"],
    ["repeated with unknown", [["repeated", "unknown"]], "findings[0]"],
    ["repeated with no", [["repeated", "no"]], undefined],
    ["new", [["new", "yes"]], undefined],
    [
      "several matching findings",
      [
        ["new", "unknown"],
        ["repeated", "yes"],
        ["repeated", "no"],
        ["repeated", "unknown"],
      ],
      "findings[1], findings[3]",
    ],
    [
      "a match in an invalid return",
      [["repeated", "yes"]],
      undefined,
      "looks-fine",
    ],
  ])(
    "halt-rule notice: %s",
    (_name, pairs, positions, invalidRecommendation) => {
      const doc = validDoc();
      const [base] = doc.findings as Array<Record<string, unknown>>;
      doc.findings = pairs.map(([recurrence, introduced_by_delta]) => ({
        ...base,
        description: "MARKER-FROM-THE-RETURN",
        recurrence,
        introduced_by_delta,
      }));
      if (invalidRecommendation) {
        doc.acceptance_recommendation = invalidRecommendation;
      }
      const input = stringifyYaml(doc);
      const status = invalidRecommendation ? 1 : 0;

      const text = run(["-"], input);
      expect(text.status).toBe(status);
      expect(text.stderr).toBe("");
      expect(
        text.stdout.split("\n").filter((l) => l.includes("Hint:")),
      ).toEqual(positions ? [hint(positions)] : []);
      expect(text.stdout).not.toContain("MARKER-FROM-THE-RETURN");

      const json = run(["-", "--format", "json"], input);
      expect(json.status).toBe(status);
      const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
      expect(parsed.notice).toBe(positions ? hint(positions) : undefined);
      expect(json.stdout).not.toContain("MARKER-FROM-THE-RETURN");
    },
  );

  it("reads from stdin when given -", () => {
    const result = run(["-"], fixture("valid.yaml"));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Structurally valid reviewer return.");
  });

  it("--format json prints a single JSON object with the diagnostics list", () => {
    const result = run([
      join(FIXTURES_DIR, "invalid-enum.yaml"),
      "--format",
      "json",
    ]);
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.valid).toBe(false);
    expect(parsed.diagnostics).toEqual([
      {
        path: "findings[0].severity",
        expected: ENUM_VALUES.severity.join(" | "),
        got: '"severe"',
      },
    ]);
    expect(parsed.note).toBe(STRUCTURAL_ONLY_NOTE);
  });

  it("exits 2 for an unreadable file, printing the note too (fix-round, review finding L5)", () => {
    const result = run([join(FIXTURES_DIR, "does-not-exist.yaml")]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Could not read");
    expect(result.stderr).toContain(STRUCTURAL_ONLY_NOTE);
  });

  it("exits 2 for an unreadable file with --format json, emitting the JSON envelope on stdout (the documented exception to plain-text usage errors)", () => {
    const result = run([
      join(FIXTURES_DIR, "does-not-exist.yaml"),
      "--format",
      "json",
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as {
      valid: boolean;
      diagnostics: Array<{ path: string; expected: string; got: string }>;
      note: string;
    };
    expect(parsed.valid).toBe(false);
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.diagnostics[0].path).toBe("<file>");
    expect(parsed.diagnostics[0].expected).toBe("a readable file");
    expect(parsed.diagnostics[0].got).toContain("does-not-exist.yaml");
    expect(parsed.note).toBe(STRUCTURAL_ONLY_NOTE);
  });

  describe("bounded and piped inputs", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "review-report-input-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    // Pinned here, not read from the source: an oversized input of either
    // validator ends at 256 KiB, not at the kit-wide 8 MiB.
    const INPUT_LIMIT = 262144;

    it.each(["file", "stdin"])(
      "exits 2 for a %s over the read limit, with the JSON envelope under --format json",
      (source) => {
        // A valid return followed by a comment, so only the size is wrong.
        const input = `${stringifyYaml(validDoc())}# ${"x".repeat(INPUT_LIMIT)}`;
        const file = join(dir, "big.yaml");
        writeFileSync(file, input);
        const arg = source === "file" ? file : "-";
        const stdin = source === "file" ? undefined : input;
        const words = `${source === "file" ? file : "stdin"} is over the read limit of ${INPUT_LIMIT} bytes (256 KiB)`;

        const text = run([arg], stdin);
        expect(text.status).toBe(2);
        expect(text.stdout).toBe("");
        expect(text.stderr).toContain(words);

        const json = run([arg, "--format", "json"], stdin);
        expect(json.status).toBe(2);
        expect(json.stderr).toBe("");
        expect(JSON.parse(json.stdout)).toEqual({
          valid: false,
          diagnostics: [
            { path: "<file>", expected: "a readable file", got: words },
          ],
          warnings: [],
          note: STRUCTURAL_ONLY_NOTE,
        });
      },
    );

    it.each(["file", "stdin"])(
      "reads an input of exactly 262144 bytes from the %s and gives the verdict of its unpadded text",
      (source) => {
        const doc = stringifyYaml(validDoc());
        const atLimit = `${doc}# ${"#".repeat(INPUT_LIMIT - Buffer.byteLength(doc) - 3)}\n`;
        expect(Buffer.byteLength(atLimit)).toBe(INPUT_LIMIT);
        const file = join(dir, "at-limit.yaml");
        writeFileSync(file, atLimit);

        const padded = run(
          [source === "file" ? file : "-"],
          source === "file" ? undefined : atLimit,
        );
        const unpadded = run([join(FIXTURES_DIR, "valid.yaml")]);
        expect(padded.status).toBe(0);
        expect(padded.stdout).toBe(unpadded.stdout);
      },
    );

    // A nesting the parser cannot follow, inside the limit: a verdict, never
    // a crash and never an unbounded wait.
    it("ends with a documented verdict for a deeply nested input of exactly 262144 bytes", () => {
      const deep = `x: ${"[".repeat(131_070)}`;
      const atLimit = `${deep}${"#".repeat(INPUT_LIMIT - Buffer.byteLength(deep) - 1)}\n`;
      expect(Buffer.byteLength(atLimit)).toBe(INPUT_LIMIT);
      const file = join(dir, "deep.yaml");
      writeFileSync(file, atLimit);
      const started = Date.now();
      const result = run([file]);
      expect(result.signal).toBeNull();
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("expected valid YAML");
      expect(Date.now() - started).toBeLessThan(10_000);
    });

    // Several MiB of the two shapes that made the old 8 MiB bound slow: the
    // read refuses them, so no parser ever sees them.
    it.each([
      ["a deeply nested input", "x: " + "[".repeat(4 * 1024 * 1024)],
      [
        "a mapping with very many keys",
        Array.from({ length: 300_000 }, (_, i) => `k${i}: v`).join("\n"),
      ],
    ] as const)(
      "ends with the 256 KiB limit for %s of several MiB, in bounded time",
      (shape, text) => {
        expect(Buffer.byteLength(text)).toBeGreaterThan(2 * 1024 * 1024);
        const file = join(dir, `huge-${shape.length}.yaml`);
        writeFileSync(file, text);
        const started = Date.now();
        const result = run([file]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(
          `${file} is over the read limit of ${INPUT_LIMIT} bytes (256 KiB)`,
        );
        // The bound is generous on purpose: an input inside the old 8 MiB is
        // parsed, and this one is not read at all past the limit.
        expect(Date.now() - started).toBeLessThan(10_000);
      },
    );

    // The writer blocks in its open until the reader arrives, then writes and
    // is gone at once.
    it.skipIf(process.platform === "win32")(
      "reads a named pipe whose writer already waits",
      async () => {
        const pipe = join(dir, "pipe");
        execFileSync("mkfifo", [pipe]);
        const writer = spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
             const text = fs.readFileSync(process.argv[2]);
             fs.writeSync(1, "ready");
             fs.writeFileSync(process.argv[1], text);`,
            pipe,
            join(FIXTURES_DIR, "valid.yaml"),
          ],
          { stdio: ["ignore", "pipe", "ignore"], timeout: 25_000 },
        );
        await new Promise((done) => writer.stdout.once("data", done));
        await new Promise((done) => setTimeout(done, 300));
        // Pauses after the open, so the writer is done and gone by then.
        const preload = join(dir, "pause-after-open.mjs");
        writeFileSync(
          preload,
          `import fs from "node:fs";
           import { syncBuiltinESMExports } from "node:module";
           const { openSync } = fs;
           fs.openSync = (path, ...rest) => {
             const fd = openSync(path, ...rest);
             if (path === ${JSON.stringify(pipe)}) {
               Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
             }
             return fd;
           };
           syncBuiltinESMExports();`,
        );
        const result = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "--import",
            pathToFileURL(preload).href,
            "src/cli.ts",
            "validate-review-report",
            pipe,
          ],
          { cwd: PACKAGE_DIR, encoding: "utf8", timeout: 15_000 },
        );
        writer.kill();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("Structurally valid reviewer return.");
      },
      40_000,
    );

    // An operator can name a pipe (`<(command)` is /dev/fd/N). The writer is
    // slower than the reader in both rows.
    it.skipIf(process.platform === "win32").each([
      ["a named pipe opened for writing later", false],
      ["an inherited non-blocking pipe without data yet", true],
    ])(
      "waits for %s",
      async (_label, inherited) => {
        const pipe = join(dir, "pipe");
        execFileSync("mkfifo", [pipe]);
        const reader = inherited
          ? openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK)
          : undefined;
        let writer = inherited ? openSync(pipe, "w") : undefined;
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            "src/cli.ts",
            "validate-review-report",
            inherited ? "/dev/fd/3" : pipe,
          ],
          {
            cwd: PACKAGE_DIR,
            stdio: ["ignore", "pipe", "pipe", reader ?? "ignore"],
            timeout: 25_000,
          },
        );
        let output = "";
        child.stdout!.on("data", (chunk) => (output += String(chunk)));
        child.stderr!.on("data", (chunk) => (output += String(chunk)));
        const closed = new Promise<number | null>((done) =>
          child.on("close", done),
        );
        if (reader !== undefined) closeSync(reader);
        await new Promise((done) => setTimeout(done, 3_000));
        const written = fixture("valid.yaml");
        // Non-blocking, so a child that is already gone fails the test, not hangs it.
        writer ??= openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
        writeSync(writer, written);
        closeSync(writer);
        expect(await closed, output).toBe(0);
        expect(output).toContain("Structurally valid reviewer return.");
      },
      30_000,
    );
  });

  it("exits 2 for an unknown --format value, printing the note too (fix-round, review finding L5)", () => {
    const result = run([join(FIXTURES_DIR, "valid.yaml"), "--format", "xml"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown --format value");
    expect(result.stderr).toContain(STRUCTURAL_ONLY_NOTE);
  });

  it("exits 2 for a missing <file> argument, not 1 (fix-round, review finding L1)", () => {
    const result = run([]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("missing required argument");
  });

  it("masks control characters in the usage error for an unknown option", () => {
    const result = run(["--no\u001b[31mpe"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--no\\u001b[31mpe");
    expect(result.stderr).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  });

  it("exits 2 for an unknown option, the same usage-error code as a missing argument", () => {
    const result = run([join(FIXTURES_DIR, "valid.yaml"), "--bogus"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown option");
  });

  it("exits 2 for an excess positional argument instead of silently validating only the first (fix-round, review finding M1)", () => {
    const result = run([
      join(FIXTURES_DIR, "valid.yaml"),
      join(FIXTURES_DIR, "invalid-enum.yaml"),
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("too many arguments");
  });

  it("a usage error (missing <file>) prints plain text to stderr and nothing to stdout even with --format json (fix-round, review finding L4: --format governs the validation verdict only, not commander's own usage errors)", () => {
    const result = run(["--format", "json"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("missing required argument");
    expect(result.stdout).toBe("");
  });
});

/**
 * Every line this command prints about its input -- a reviewer return's
 * own text, a YAML library warning quoting a source line, a file name, an
 * argument -- is printed by the renderers in `src/review-report.ts`, which
 * escape control and format characters. The inputs below are built from
 * escapes, never from raw code points in this file.
 */
describe("CLI: validate-review-report escapes every text line it prints", () => {
  const dir = mkdtempSync(join(tmpdir(), "ow-review-report-escape-"));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(name: string, content: string): string {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  }

  function run(args: string[], input?: string) {
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "validate-review-report", ...args],
      {
        cwd: PACKAGE_DIR,
        encoding: "utf8",
        timeout: 30_000,
        input,
      },
    );
  }

  /**
   * What a consumer must never see: a C0 or C1 control, DEL, the line and
   * paragraph separators, U+2065, or any format character. A line feed is
   * the only byte allowed between lines (this command never prints a tab,
   * and the renderer escapes one it received).
   */
  const UNSAFE =
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u2065\p{Cf}]/u;

  /** The escaped form of each hostile code point, as it must be printed. */
  const HOSTILE = "reviewed\u202e\u009b\u001b\u200b\u0085";
  const HOSTILE_ESCAPED = "reviewed\\u202e\\u009b\\u001b\\u200b\\u0085";

  /** A valid return with one summary element carrying an unknown YAML tag. */
  function taggedReturn(): string {
    const tagged = fixture("valid.yaml").replace(
      '  - "Validator implemented and tested."',
      '  - !x "stay in scope" # \u001b[2K\u202e',
    );
    expect(tagged).not.toBe(fixture("valid.yaml"));
    return tagged;
  }

  it("escapes an enum value carrying reordering, invisible and C1 characters in the got line", () => {
    const path = write(
      "hostile-enum.yaml",
      stringifyYaml({ ...validDoc(), status: HOSTILE }),
    );
    const result = run([path]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `  status: expected reviewed, got "${HOSTILE_ESCAPED}"`,
    );
    for (const escape of [
      "\\u202e",
      "\\u009b",
      "\\u001b",
      "\\u200b",
      "\\u0085",
    ]) {
      expect(result.stdout).toContain(escape);
    }
    expect(result.stdout).not.toMatch(UNSAFE);
    expect(result.stderr).toBe("");
  });

  it("escapes a YAML library warning and prints nothing the library printed itself", () => {
    const path = write("tagged.yaml", taggedReturn());
    const result = run([path]);
    // The unknown tag is a warning, not an error: the return still validates.
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/^warning: YAML: Unresolved tag: !x/);
    // The warning quotes the source line, whose control characters reach
    // this output only as escapes, and its own newlines are escaped too, so
    // the whole warning stays on the one `warning:` line.
    expect(result.stderr).toContain("\\u001b[2K\\u202e");
    expect(result.stderr.split("\n").filter((line) => line.length > 0)).toEqual(
      [expect.stringMatching(/^warning: YAML: Unresolved tag: !x/)],
    );
    expect(result.stderr).not.toMatch(UNSAFE);
    expect(result.stdout).not.toMatch(UNSAFE);
  });

  it("escapes an unknown --format value that carries an escape sequence", () => {
    const path = write("valid-format.yaml", fixture("valid.yaml"));
    const result = run([path, "--format", "x\u001b[31m\u202e"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      'Unknown --format value: x\\u001b[31m\\u202e (expected "text" or "json")',
    );
    expect(result.stderr).not.toMatch(UNSAFE);
    expect(result.stdout).toBe("");
  });

  it("escapes the name of an unreadable file in the label and the message", () => {
    const name = "gone\u001b[31m\u202e.yaml";
    const result = run([join(dir, name)]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Could not read");
    expect(result.stderr).toContain("gone\\u001b[31m\\u202e.yaml");
    expect(result.stderr).not.toMatch(UNSAFE);
    expect(result.stdout).toBe("");
    const json = run([join(dir, name), "--format", "json"]);
    expect(json.status).toBe(2);
    expect(json.stdout.trimEnd()).not.toMatch(UNSAFE);
    expect(JSON.parse(json.stdout).diagnostics[0].got).toContain(name);
  });

  it("keeps --format json byte-identical for an ordinary report and parses to the same value", () => {
    const asBefore = JSON.stringify({
      valid: true,
      diagnostics: [],
      warnings: [],
      note: STRUCTURAL_ONLY_NOTE,
    });
    const result = run([join(FIXTURES_DIR, "valid.yaml"), "--format", "json"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${asBefore}\n`);
    expect(JSON.parse(result.stdout)).toEqual(JSON.parse(asBefore));
    expect(result.stdout).not.toMatch(UNSAFE);
  });

  it("escapes C1, line and paragraph separators and format characters in JSON output as \\uXXXX, losslessly", () => {
    const value = "pro\u202ese\u2028\u2029\u009b\u0085\u200b\u00ad";
    const input = stringifyYaml({ ...validDoc(), status: value });
    const result = run(["-", "--format", "json"], input);
    expect(result.status).toBe(1);
    expect(result.stdout.trimEnd()).not.toMatch(UNSAFE);
    for (const escape of [
      "\\u202e",
      "\\u2028",
      "\\u2029",
      "\\u009b",
      "\\u0085",
    ]) {
      expect(result.stdout).toContain(escape);
    }
    // Lossless: the parsed value is exactly what the unescaped output
    // parsed to, so only the bytes of the JSON text changed.
    const parsed = JSON.parse(result.stdout) as {
      diagnostics: { path: string; got: string }[];
    };
    expect(parsed.diagnostics[0].path).toBe("status");
    expect(parsed.diagnostics[0].got).toBe(JSON.stringify(value));
  });

  it.each([
    ["enum value, text", () => run([writeHostile()])],
    ["enum value, json", () => run([writeHostile(), "--format", "json"])],
    ["YAML warning, text", () => run([writeTagged()])],
    ["YAML warning, json", () => run([writeTagged(), "--format", "json"])],
    [
      "unknown --format",
      () => run([writeTagged(), "--format", "\u001b\u202e"]),
    ],
    [
      "unreadable file, text",
      () => run([join(dir, "gone\u001b[31m\u202e.yaml")]),
    ],
    [
      "unreadable file, json",
      () => run([join(dir, "gone\u001b[31m\u202e.yaml"), "--format", "json"]),
    ],
  ])(
    "postcondition: the whole stdout+stderr stream of %s carries no control or format code point",
    (_case, invoke) => {
      const result = invoke();
      // The consumer's reading: everything the process wrote, both streams
      // together, must be free of every code point a terminal acts on.
      expect(`${result.stdout}${result.stderr}`).not.toMatch(UNSAFE);
    },
  );

  function writeHostile(): string {
    return write(
      "postcondition-hostile.yaml",
      stringifyYaml({ ...validDoc(), status: HOSTILE }),
    );
  }

  function writeTagged(): string {
    return write("postcondition-tagged.yaml", taggedReturn());
  }

  it("prints nothing the YAML library warns about a collection-valued mapping key", () => {
    // A mapping key that is itself a collection makes the library warn while
    // converting the document, quoting the key with JSON.stringify, which
    // leaves U+202E and U+009B raw. The parser must not let that through.
    const collectionKey = fixture("valid.yaml").replace(
      "\n",
      "\n? [a\u202e\u009b, b]\n: x\n",
    );
    expect(collectionKey).not.toBe(fixture("valid.yaml"));
    const result = run([write("collection-key.yaml", collectionKey)]);
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(UNSAFE);
    expect(result.stdout).not.toContain("Keys with collection values");
    expect(result.stderr).not.toContain("Keys with collection values");
    expect(result.stderr).not.toContain("Warning:");
    expect(result.stdout).not.toContain("Warning:");
  });
});
