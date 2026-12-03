/**
 * The level key `review_enforcement` of `config.yaml`: one case per input,
 * so the default never hides behind another key. A value outside the list
 * never falls back to the default: the file does not parse.
 */
import { describe, expect, it } from "vitest";
import { parseConfig, validateConfig } from "../../src/formats/index.js";

/** The level a document parses to; throws when it does not parse. */
function levelOf(doc: unknown): string {
  const r = validateConfig(doc);
  if (!r.ok) throw new Error(`not ok: ${JSON.stringify(r.errors)}`);
  return r.value.review_enforcement;
}

/** The errors of a document as `code @ path`; throws when it parses. */
function errorsOf(doc: unknown): string[] {
  const r = validateConfig(doc);
  if (r.ok) throw new Error("the document was expected not to parse");
  return r.errors.map((e) => `${e.code} @ ${e.path}`);
}

const NOT_A_STRING: [string, unknown][] = [
  ["a boolean", true],
  ["a number", 1],
  ["null", null],
  ["a list", ["report"]],
  ["a mapping", { level: "report" }],
];

describe("config.yaml review_enforcement", () => {
  it("absent: require", () => {
    expect(levelOf({})).toBe("require");
  });

  it("require: require", () => {
    expect(levelOf({ review_enforcement: "require" })).toBe("require");
  });

  it("report: report", () => {
    expect(levelOf({ review_enforcement: "report" })).toBe("report");
  });

  it("absent, whatever else is set: require", () => {
    expect(
      levelOf({
        questions: { warn_above: 2 },
        approvers: ["a"],
        agent_identities: ["bot"],
        signing_keys: ["k"],
      }),
    ).toBe("require");
  });

  it.each([
    ["another word", "never"],
    ["another case", "Report"],
    ["the empty string", ""],
    ["a padded value", " report"],
  ])("an unknown string (%s) is invalid-value, not a default", (_what, v) => {
    expect(errorsOf({ review_enforcement: v })).toEqual([
      "invalid-value @ review_enforcement",
    ]);
  });

  it.each(NOT_A_STRING)("%s is wrong-type, not a default", (_what, v) => {
    expect(errorsOf({ review_enforcement: v })).toEqual([
      "wrong-type @ review_enforcement",
    ]);
  });

  it("the other keys keep their values beside the level", () => {
    const r = validateConfig({
      questions: { warn_above: 2 },
      approvers: ["a"],
      agent_identities: ["bot"],
      signing_keys: ["k"],
      review_enforcement: "report",
    });
    expect(r).toMatchObject({
      ok: true,
      value: {
        questions: { warn_above: 2 },
        approvers: ["a"],
        agent_identities: ["bot"],
        signing_keys: ["k"],
        review_enforcement: "report",
      },
    });
  });
});

describe("config.yaml review_enforcement as text", () => {
  it("reads the value as a plain word", () => {
    const r = parseConfig("review_enforcement: report\n");
    expect(r.ok && r.value.review_enforcement).toBe("report");
  });

  it("a key without a value does not parse: an empty value is no default", () => {
    for (const text of [
      "review_enforcement:\n",
      "review_enforcement: null\n",
    ]) {
      expect(parseConfig(text).ok, text).toBe(false);
    }
  });

  it("a YAML boolean is not a level", () => {
    const r = parseConfig("review_enforcement: true\n");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.code)).toEqual(["wrong-type"]);
  });

  it("a key in another spelling is an unknown key", () => {
    expect(parseConfig("review-enforcement: report\n").ok).toBe(false);
    expect(parseConfig("Review_Enforcement: report\n").ok).toBe(false);
  });
});
