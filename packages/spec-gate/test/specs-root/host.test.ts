/**
 * The GitHub adapter and the `specsRoot` option: `reviewEnforcement` answers
 * for the paths of the root it was built for and `.spec-gate/`, and refuses
 * every other path before it asks the host anything. The option is read as
 * the other options are: a value that is not a valid root is refused at
 * construction.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ReviewPath } from "../../src/host/index.js";
import {
  PROTECTION_PATH,
  PULL_PATH,
  RULES_PATH,
  Stub,
  failing,
  giving,
  hostAt,
  protectionJson,
  pullJson,
  pullRequestRule,
} from "../host/stub.js";

let stub: Stub;

beforeAll(async () => {
  stub = await Stub.start();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => {
  stub.reset();
  stub.on(PULL_PATH, { json: pullJson() });
  stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
  stub.on(PROTECTION_PATH, { json: protectionJson() });
});

const OTHER = "github: reviewEnforcement was asked for another path";

describe("the specsRoot option of the GitHub adapter", () => {
  it("absent: specs/ and .spec-gate/ are answered, docs/specs/ is not", async () => {
    const host = hostAt(stub);
    expect(await giving(host.reviewEnforcement("specs/"))).toBe("enforced");
    expect(await giving(host.reviewEnforcement(".spec-gate/"))).toBe(
      "enforced",
    );
    await expect(
      host.reviewEnforcement("docs/specs/" as ReviewPath),
    ).rejects.toThrow(OTHER);
  });

  it("specs: the same as absent", async () => {
    const host = hostAt(stub, { specsRoot: "specs" });
    expect(await giving(host.reviewEnforcement("specs/"))).toBe("enforced");
    await expect(
      host.reviewEnforcement("docs/specs/" as ReviewPath),
    ).rejects.toThrow(OTHER);
  });

  it("docs/specs: docs/specs/ and .spec-gate/ are answered, specs/ is not", async () => {
    const host = hostAt(stub, { specsRoot: "docs/specs" });
    expect(await giving(host.reviewEnforcement("docs/specs/"))).toBe(
      "enforced",
    );
    expect(await giving(host.reviewEnforcement(".spec-gate/"))).toBe(
      "enforced",
    );
    await expect(
      host.reviewEnforcement("specs/" as ReviewPath),
    ).rejects.toThrow(OTHER);
  });

  it("docs/specs: a path below or above the root is not answered, and the host is not asked", async () => {
    const host = hostAt(stub, { specsRoot: "docs/specs" });
    for (const path of ["docs/", "docs/specs/a/", "docs/spec/", "docs/specs"]) {
      await expect(host.reviewEnforcement(path as ReviewPath)).rejects.toThrow(
        OTHER,
      );
    }
    expect(stub.hits).toEqual([]);
  });

  it("one read serves both paths of a configured root", async () => {
    const host = hostAt(stub, { specsRoot: "docs/specs" });
    await giving(host.reviewEnforcement("docs/specs/"));
    await giving(host.reviewEnforcement(".spec-gate/"));
    expect(stub.hits.map((hit) => hit.path)).toEqual([PULL_PATH, RULES_PATH]);
  });

  it.each([
    ["an absolute path", "/specs"],
    ["a parent segment", "../specs"],
    ["the empty string", ""],
    ["a trailing slash", "docs/specs/"],
    ["a leading hyphen in a later segment", "docs/-x"],
    [".spec-gate", ".spec-gate"],
    ["a number", 3],
    ["null", null],
  ])("%s is refused at construction", (_what, value) => {
    expect(() => hostAt(stub, { specsRoot: value as string })).toThrow(
      "github: specsRoot must be a valid spec root path",
    );
    expect(stub.hits).toEqual([]);
  });

  it("an unreadable pull request fails the asked path, as for the default root", async () => {
    stub.on(PULL_PATH, { status: 500 });
    const host = hostAt(stub, { specsRoot: "docs/specs" });
    const error = await failing(host.reviewEnforcement("docs/specs/"));
    expect(error.message).toBe(`github: GET ${PULL_PATH} answered 500`);
  });
});
