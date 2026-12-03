/**
 * The `specs_root` key of `config.yaml` and the resolver every layout
 * check goes through: one case per input, so the default never hides behind
 * another key and each invalid form has its own test.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SPECS_ROOT,
  isSpecLayoutPath,
  parseConfig,
  reviewPathOfRoot,
  specsRootOf,
  specsRootProblem,
  validateConfig,
} from "../../src/formats/index.js";

/** The root a document parses to; throws when it does not parse. */
function rootOf(doc: unknown): string {
  const r = validateConfig(doc);
  if (!r.ok) throw new Error(`not ok: ${JSON.stringify(r.errors)}`);
  return r.value.specs_root;
}

/** The errors of a document as `code @ path`; throws when it parses. */
function errorsOf(doc: unknown): string[] {
  const r = validateConfig(doc);
  if (r.ok) throw new Error("the document was expected not to parse");
  return r.errors.map((e) => `${e.code} @ ${e.path}`);
}

describe("config.yaml specs_root", () => {
  it("the default is specs", () => {
    expect(DEFAULT_SPECS_ROOT).toBe("specs");
  });

  it("absent: specs", () => {
    expect(rootOf({})).toBe("specs");
  });

  it("absent, whatever else is set: specs", () => {
    expect(
      rootOf({
        questions: { warn_above: 2 },
        approvers: ["a"],
        review_enforcement: "report",
        approval: "none",
      }),
    ).toBe("specs");
  });

  it("specs is valid", () => {
    expect(rootOf({ specs_root: "specs" })).toBe("specs");
  });

  it("docs/specs is valid", () => {
    expect(rootOf({ specs_root: "docs/specs" })).toBe("docs/specs");
  });

  it("a dotted and a hyphenated name is valid", () => {
    expect(rootOf({ specs_root: "a.b/c-d_e" })).toBe("a.b/c-d_e");
  });

  it("the other keys keep their values beside the root", () => {
    expect(
      validateConfig({
        approvers: ["a"],
        approval: "none",
        specs_root: "docs/specs",
      }),
    ).toMatchObject({
      ok: true,
      value: { approvers: ["a"], approval: "none", specs_root: "docs/specs" },
    });
  });

  it("parses from the text of the file", () => {
    const r = parseConfig("specs_root: docs/specs\n");
    expect(r).toMatchObject({ ok: true, value: { specs_root: "docs/specs" } });
  });

  it.each([
    ["an absolute path", "/specs"],
    ["a parent segment", "../specs"],
    ["a parent segment inside", "docs/../specs"],
    ["a leading ./", "./specs"],
    ["a . segment inside", "docs/./specs"],
    ["the empty string", ""],
    ["a single dot", "."],
    ["two dots", ".."],
    ["the root of the filesystem", "/"],
    ["a trailing slash", "specs/"],
    ["a doubled slash", "docs//specs"],
    [".spec-gate", ".spec-gate"],
    ["below .spec-gate", ".spec-gate/x"],
    ["below .spec-gate in another case", ".Spec-Gate/x"],
    [".git", ".git"],
    ["below .git", ".git/specs"],
    ["below .git in another case", ".GIT/specs"],
    ["a backslash", "docs\\specs"],
    ["a space", "my specs"],
    ["a glob character", "specs/*"],
    ["a leading hyphen", "-specs"],
    ["a control character", "specs\u0007"],
  ])("%s is invalid-value, not a default", (_what, value) => {
    expect(errorsOf({ specs_root: value })).toEqual([
      "invalid-value @ specs_root",
    ]);
  });

  it.each([
    ["a boolean", true],
    ["a number", 1],
    ["null", null],
    ["a list", ["specs"]],
    ["a mapping", { path: "specs" }],
  ])("%s is wrong-type, not a default", (_what, value) => {
    expect(errorsOf({ specs_root: value })).toEqual([
      "wrong-type @ specs_root",
    ]);
  });

  it("an invalid root leaves the other keys' errors standing", () => {
    expect(errorsOf({ specs_root: "/x", approval: "maybe" })).toEqual([
      "invalid-value @ approval",
      "invalid-value @ specs_root",
    ]);
  });
});

describe("the spec root resolver", () => {
  // One case per validation branch: each input would also be refused by a
  // later branch, so the reason names the branch that decides.
  it.each([
    ["a value that is no string", 3, /must be a string/],
    ["the empty string", "", /must not be empty/],
    ["an absolute path", "/specs", /not an absolute one/],
    ["a backslash", "docs\\specs", /separator/],
    ["a doubled slash", "docs//specs", /empty segment/],
    ["a trailing slash", "specs/", /empty segment/],
    ["a . segment", "docs/./specs", /\. or \.\. segment/],
    ["a .. segment", "docs/../specs", /\. or \.\. segment/],
    ["a character outside the set", "my specs", /may only use the characters/],
    ["a leading hyphen", "-specs", /must not start with -/],
    [".spec-gate", ".spec-gate", /must not be \.spec-gate or below it/],
    ["below .Spec-Gate", ".Spec-Gate/x", /must not be \.Spec-Gate or below it/],
    [".git", ".git", /must not be \.git or below it/],
  ])("%s is refused for its own reason", (_what, value, reason) => {
    expect(specsRootProblem(value)).toMatch(reason);
  });

  it("names no problem for a valid root and the problem otherwise", () => {
    expect(specsRootProblem("docs/specs")).toBeNull();
    expect(specsRootProblem("docs/../specs")).toMatch(/\.\./);
    expect(specsRootProblem(3)).toMatch(/string/);
  });

  it("gives the root only for a valid one", () => {
    expect(specsRootOf("docs/specs")).toBe("docs/specs");
    expect(specsRootOf("/x")).toBeNull();
    expect(specsRootOf(undefined)).toBeNull();
  });

  it("the review path of a root is the root and a slash", () => {
    expect(reviewPathOfRoot("specs")).toBe("specs/");
    expect(reviewPathOfRoot("docs/specs")).toBe("docs/specs/");
  });

  it.each([
    ["specs", "specs/a", true],
    ["specs", "specs", false],
    ["specs", "specs/a/b", false],
    ["specs", "other/a", false],
    ["specs", "docs/specs/a", false],
    ["specs", "specs/", false],
    ["specs", "", false],
    ["docs/specs", "docs/specs/a", true],
    ["docs/specs", "docs/specs", false],
    ["docs/specs", "docs/specs/a/b", false],
    ["docs/specs", "specs/a", false],
    ["docs/specs", "docs/a", false],
    ["docs/specs", "docs/other/a", false],
    ["docs/specs", "x/docs/specs/a", false],
    ["a/b/c", "a/b/c/s", true],
    ["a/b/c", "a/b/s", false],
  ])("isSpecLayoutPath under root %s: %s is %s", (root, specPath, expected) => {
    expect(isSpecLayoutPath(specPath, root)).toBe(expected);
  });
});
