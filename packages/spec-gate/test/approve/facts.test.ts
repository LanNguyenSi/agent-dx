import { describe, expect, it } from "vitest";
import { readHostFacts } from "../../src/approve/index.js";
import {
  REF_UPDATE_KINDS,
  REVIEW_PATHS,
  type HostAdapter,
} from "../../src/host/index.js";
import {
  NO_COMMIT,
  hostFor,
  moved,
  pullRequestOf,
  retargeted,
  review,
  type Scenario,
} from "./helpers.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
/** No repository is read here: the facts are checked on their own. */
const S: Scenario = { dir: "", spec: "", c1: BASE, draft: BASE, head: HEAD };

const boom = () => {
  throw new Error("token=SECRET https://host.example/api");
};

/** The facts of the open mode, where the updates of the target branch are not asked for. */
const openFacts = (host: HostAdapter) =>
  readHostFacts(host, "open", REVIEW_PATHS);

describe("readHostFacts: a good host", () => {
  it("hands every fact on, the reviews with their time and position", async () => {
    const host = hostFor(S, {
      reviews: [
        review("alice", "APPROVED", HEAD, 1),
        {
          login: "bob",
          state: "COMMENTED",
          commit: BASE,
          submittedAt: "2024-05-01T12:00:00.250+02:00",
        },
      ],
      enforcement: { "specs/": "enforced", ".spec-gate/": "unknown" },
    });
    expect(await openFacts(host)).toEqual({
      pullRequest: {
        ok: true,
        value: {
          number: 7,
          author: "dev",
          head: HEAD,
          base: BASE,
          targetRef: "refs/heads/main",
          merged: false,
          mergeCommit: null,
        },
      },
      reviews: {
        ok: true,
        value: [
          {
            login: "alice",
            state: "APPROVED",
            commit: HEAD,
            submittedAt: "2024-05-01T10:01:00Z",
            at: Date.UTC(2024, 4, 1, 10, 1),
            index: 0,
          },
          {
            login: "bob",
            state: "COMMENTED",
            commit: BASE,
            submittedAt: "2024-05-01T12:00:00.250+02:00",
            at: Date.UTC(2024, 4, 1, 10, 0, 0, 250),
            index: 1,
          },
        ],
      },
      enforcement: {
        "specs/": { ok: true, value: "enforced" },
        ".spec-gate/": { ok: true, value: "unknown" },
      },
      configCommit: { ok: true, value: { commit: BASE, approver: "bob" } },
      targetRefUpdates: null,
      targetChanges: null,
    });
  });

  it("asks in a fixed order and never for a CI run", async () => {
    const host = hostFor(S);
    await openFacts(host);
    expect(host.calls).toEqual([
      "pullRequest",
      "reviews",
      "reviewEnforcement specs/",
      "reviewEnforcement .spec-gate/",
      "lastConfigCommit",
    ]);
  });

  it("keeps only the fields of the type: an extra key of the host is dropped", async () => {
    const facts = await openFacts(
      hostFor(S, {
        pullRequest: pullRequestOf(S, { body: "digest: sha256:feed" }),
        configCommit: { commit: null, approver: null, note: "x" },
      }),
    );
    expect(facts.pullRequest).toEqual({
      ok: true,
      value: pullRequestOf(S),
    });
    expect(facts.configCommit).toEqual({
      ok: true,
      value: { commit: null, approver: null },
    });
  });

  it("an empty review list is a fact", async () => {
    const facts = await openFacts(hostFor(S, { reviews: [] }));
    expect(facts.reviews).toEqual({ ok: true, value: [] });
  });
});

describe("readHostFacts: a method that fails gives no fact", () => {
  it("a method that rejects", async () => {
    const facts = await openFacts(
      hostFor(S, {
        pullRequest: boom,
        reviews: boom,
        enforcement: boom,
        configCommit: boom,
      }),
    );
    expect(facts).toEqual({
      pullRequest: { ok: false },
      reviews: { ok: false },
      enforcement: { "specs/": { ok: false }, ".spec-gate/": { ok: false } },
      configCommit: { ok: false },
      targetRefUpdates: null,
      targetChanges: null,
    });
    expect(JSON.stringify(facts)).not.toContain("SECRET");
  });

  it("a method that throws before it returns a promise, and a method that is missing", async () => {
    const good = hostFor(S);
    const host = {
      ...good,
      pullRequest: boom,
      reviews: undefined,
      reviewEnforcement: "enforced",
      lastConfigCommit: null,
    } as unknown as HostAdapter;
    expect(await openFacts(host)).toEqual({
      pullRequest: { ok: false },
      reviews: { ok: false },
      enforcement: { "specs/": { ok: false }, ".spec-gate/": { ok: false } },
      configCommit: { ok: false },
      targetRefUpdates: null,
      targetChanges: null,
    });
  });

  it("a value whose fields throw when read", async () => {
    const trap = new Proxy(
      {},
      {
        get: boom,
        getOwnPropertyDescriptor: boom,
        has: boom,
        ownKeys: boom,
      },
    );
    const facts = await openFacts(
      hostFor(S, { pullRequest: trap, reviews: [trap], configCommit: trap }),
    );
    expect(facts.pullRequest).toEqual({ ok: false });
    expect(facts.reviews).toEqual({ ok: false });
    expect(facts.configCommit).toEqual({ ok: false });
  });

  it("one failed method leaves the facts of the others", async () => {
    const facts = await openFacts(
      hostFor(S, {
        reviews: boom,
        enforcement: { "specs/": "enforced", ".spec-gate/": boom },
      }),
    );
    expect(facts.pullRequest.ok).toBe(true);
    expect(facts.reviews).toEqual({ ok: false });
    expect(facts.enforcement).toEqual({
      "specs/": { ok: true, value: "enforced" },
      ".spec-gate/": { ok: false },
    });
    expect(facts.configCommit.ok).toBe(true);
  });
});

describe("readHostFacts: a value that is not of the type gives no fact", () => {
  it.each([
    ["null", null],
    ["a string", "pull request 7"],
    ["an array", [pullRequestOf(S)]],
    ["an array that carries the fields", Object.assign([], pullRequestOf(S))],
    ["no number", pullRequestOf(S, { number: undefined })],
    ["a number as text", pullRequestOf(S, { number: "7" })],
    ["the number 0", pullRequestOf(S, { number: 0 })],
    ["a fraction as number", pullRequestOf(S, { number: 1.5 })],
    ["no author", pullRequestOf(S, { author: undefined })],
    ["an empty author", pullRequestOf(S, { author: "" })],
    ["an author with a space", pullRequestOf(S, { author: "de v" })],
    ["a short head", pullRequestOf(S, { head: HEAD.slice(0, 12) })],
    ["an upper-case head", pullRequestOf(S, { head: HEAD.toUpperCase() })],
    ["a branch name as head", pullRequestOf(S, { head: "pr" })],
    ["no base", pullRequestOf(S, { base: undefined })],
    ["a ref name as base", pullRequestOf(S, { base: "refs/heads/main" })],
    ["a short target ref", pullRequestOf(S, { targetRef: "main" })],
    ["a tag as target ref", pullRequestOf(S, { targetRef: "refs/tags/v1" })],
    [
      "a target ref with a space",
      pullRequestOf(S, { targetRef: "refs/heads/ma in" }),
    ],
    [
      "fields that are inherited, not own",
      Object.create(pullRequestOf(S)) as unknown,
    ],
    ["no merged state", pullRequestOf(S, { merged: undefined })],
    ["a merged state that is null", pullRequestOf(S, { merged: null })],
    ["a merged state as text", pullRequestOf(S, { merged: "true" })],
    ["a merged state as a number", pullRequestOf(S, { merged: 1 })],
    ["no merge commit field", pullRequestOf(S, { mergeCommit: undefined })],
    [
      "a short merge commit",
      pullRequestOf(S, { merged: true, mergeCommit: BASE.slice(0, 12) }),
    ],
    [
      "an upper-case merge commit",
      pullRequestOf(S, { merged: true, mergeCommit: BASE.toUpperCase() }),
    ],
    [
      "a merge commit that is a list",
      pullRequestOf(S, { merged: true, mergeCommit: [BASE] }),
    ],
    ["a merge commit that is false", pullRequestOf(S, { mergeCommit: false })],
  ])("the pull request: %s", async (_what, value) => {
    const facts = await openFacts(hostFor(S, { pullRequest: value }));
    expect(facts.pullRequest).toEqual({ ok: false });
  });

  it("the pull request: the merge facts are handed on as given, merged or not", async () => {
    for (const over of [
      { merged: true, mergeCommit: BASE },
      { merged: true, mergeCommit: null },
      { merged: false, mergeCommit: BASE },
      { merged: false, mergeCommit: null },
    ]) {
      const facts = await openFacts(
        hostFor(S, { pullRequest: pullRequestOf(S, over) }),
      );
      expect(facts.pullRequest).toMatchObject({ ok: true, value: over });
    }
  });

  const good = review("alice", "APPROVED", HEAD, 1);
  it.each([
    ["null", null],
    ["an object", { 0: good, length: 1 }],
    ["an entry that is null", [good, null]],
    ["an entry that is a string", [good, "APPROVED"]],
    [
      "an entry that is an array carrying the fields",
      [Object.assign([], good)],
    ],
    ["a login with a line end", [{ ...good, login: "alice\nbob" }]],
    ["no login", [{ ...good, login: undefined }]],
    ["a state the check does not know", [{ ...good, state: "PENDING" }]],
    ["a lower-case state", [{ ...good, state: "approved" }]],
    ["a state from the prototype", [{ ...good, state: "toString" }]],
    ["no commit", [{ ...good, commit: null }]],
    ["a short commit", [{ ...good, commit: HEAD.slice(0, 7) }]],
    ["no time", [{ ...good, submittedAt: null }]],
    [
      "a time without a zone",
      [{ ...good, submittedAt: "2024-05-01T10:00:00" }],
    ],
    ["a date without a time", [{ ...good, submittedAt: "2024-05-01" }]],
    ["a time as number", [{ ...good, submittedAt: 1714557600000 }]],
    ["a month 13", [{ ...good, submittedAt: "2024-13-01T10:00:00Z" }]],
    ["31 February", [{ ...good, submittedAt: "2024-02-31T10:00:00Z" }]],
    [
      "30 February in a year that is no leap year",
      [{ ...good, submittedAt: "2023-02-30T10:00:00Z" }],
    ],
    [
      "29 February in a year that is no leap year",
      [{ ...good, submittedAt: "2023-02-29T10:00:00Z" }],
    ],
    ["the hour 24", [{ ...good, submittedAt: "2024-05-01T24:00:00Z" }]],
    ["the minute 60", [{ ...good, submittedAt: "2024-05-01T10:60:00Z" }]],
    ["a day 0", [{ ...good, submittedAt: "2024-05-00T10:00:00Z" }]],
    [
      "an offset that is no offset",
      [{ ...good, submittedAt: "2024-05-01T10:00:00+99:99" }],
    ],
    ["one bad entry after good ones", [good, good, { ...good, state: 1 }]],
  ])("the reviews: %s", async (_what, value) => {
    const facts = await openFacts(hostFor(S, { reviews: value }));
    expect(facts.reviews).toEqual({ ok: false });
  });

  it.each([
    ["null", null],
    ["true", true],
    ["upper case", "ENFORCED"],
    ["another word", "required"],
    ["a word from the prototype", "constructor"],
    ["the empty string", ""],
  ])("the enforcement: %s", async (_what, value) => {
    const facts = await openFacts(hostFor(S, { enforcement: () => value }));
    expect(facts.enforcement).toEqual({
      "specs/": { ok: false },
      ".spec-gate/": { ok: false },
    });
  });

  it.each([
    ["null", null],
    ["the word unknown", "unknown"],
    [
      "an array that carries the fields",
      Object.assign([], { commit: BASE, approver: "bob" }),
    ],
    ["no commit key", { approver: "bob" }],
    ["no approver key", { commit: BASE }],
    ["a short commit", { commit: BASE.slice(0, 7), approver: "bob" }],
    ["an approver with a space", { commit: BASE, approver: "b ob" }],
    ["an empty approver", { commit: BASE, approver: "" }],
  ])("the last config commit: %s", async (_what, value) => {
    const facts = await openFacts(hostFor(S, { configCommit: value }));
    expect(facts.configCommit).toEqual({ ok: false });
  });

  it("the last config commit: unknown is null, for either field alone too", async () => {
    for (const value of [
      { commit: null, approver: null },
      { commit: BASE, approver: null },
      { commit: null, approver: "bob" },
    ]) {
      const facts = await openFacts(hostFor(S, { configCommit: value }));
      expect(facts.configCommit).toEqual({ ok: true, value });
    }
  });

  it("a leap day is a day, and the instant is the one written, offset and fraction included", async () => {
    const facts = await openFacts(
      hostFor(S, {
        reviews: [
          { ...good, submittedAt: "2024-02-29T10:00:00Z" },
          { ...good, submittedAt: "2024-02-29T23:59:59.5-01:00" },
          { ...good, submittedAt: "2024-12-31T23:59:59Z" },
        ],
      }),
    );
    expect(facts.reviews.ok && facts.reviews.value.map((r) => r.at)).toEqual([
      Date.UTC(2024, 1, 29, 10),
      Date.UTC(2024, 2, 1, 0, 59, 59, 500),
      Date.UTC(2024, 11, 31, 23, 59, 59),
    ]);
  });

  it("a review dated on a day that does not exist does not move in the order: the list is no fact", async () => {
    // Rolled over, 31 February would land after the request for changes of
    // 29 February and stand as the latest review.
    const facts = await openFacts(
      hostFor(S, {
        reviews: [
          {
            ...good,
            state: "CHANGES_REQUESTED",
            submittedAt: "2024-02-29T10:00:00Z",
          },
          { ...good, submittedAt: "2024-02-31T10:00:00Z" },
        ],
      }),
    );
    expect(facts.reviews).toEqual({ ok: false });
  });

  it("a SHA-256 commit id is a commit id", async () => {
    const long = "c".repeat(64);
    const facts = await openFacts(
      hostFor(S, {
        pullRequest: pullRequestOf(S, { head: long }),
        reviews: [review("alice", "APPROVED", long)],
      }),
    );
    expect(facts.pullRequest.ok).toBe(true);
    expect(facts.reviews.ok).toBe(true);
  });
});

describe("readHostFacts: the updates of the target branch", () => {
  const made = moved(NO_COMMIT, BASE, "09:00", "branch_creation");
  const push = moved(BASE, HEAD, "09:30");
  const merge = moved(HEAD, BASE, "10:40", "pr_merge");
  const facts = (value: unknown) =>
    readHostFacts(
      hostFor(S, { targetRefUpdates: value }),
      "merged",
      REVIEW_PATHS,
    );

  it("after the merge the host is asked for them once, last", async () => {
    const host = hostFor(S);
    await readHostFacts(host, "merged", REVIEW_PATHS);
    expect(host.calls).toEqual([
      "pullRequest",
      "reviews",
      "reviewEnforcement specs/",
      "reviewEnforcement .spec-gate/",
      "lastConfigCommit",
      "targetRefUpdates",
      "targetChanges",
    ]);
  });

  it("in the open mode the host is not asked, and the fact is null whatever the host would say", async () => {
    const host = hostFor(S, { targetRefUpdates: boom });
    expect((await openFacts(host)).targetRefUpdates).toBeNull();
    expect(host.calls).not.toContain("targetRefUpdates");
  });

  it("hands the list on in the order of the host, each update with its instant and only the fields of the type", async () => {
    const read = await facts([
      { ...merge, actor: "dev", ref: "refs/heads/main" },
      { ...push, at: "2024-05-01T11:30:00.250+02:00" },
      made,
    ]);
    expect(read.targetRefUpdates).toEqual({
      ok: true,
      value: [
        { ...merge, instant: Date.UTC(2024, 4, 1, 10, 40) },
        {
          ...push,
          at: "2024-05-01T11:30:00.250+02:00",
          instant: Date.UTC(2024, 4, 1, 9, 30, 0, 250),
        },
        { ...made, instant: Date.UTC(2024, 4, 1, 9, 0) },
      ],
    });
  });

  it("an empty list is a fact, and so are two updates of one instant and ids of 64 digits", async () => {
    expect((await facts([])).targetRefUpdates).toEqual({ ok: true, value: [] });
    const long = "c".repeat(64);
    const read = await facts([
      moved(long, long, "09:00"),
      moved("0".repeat(64), long, "09:00", "branch_creation"),
    ]);
    expect(read.targetRefUpdates?.ok).toBe(true);
  });

  it.each(REF_UPDATE_KINDS.map((kind) => [kind] as const))(
    "the kind %s is a kind",
    async (kind) => {
      const read = await facts([moved(BASE, HEAD, "09:30", kind)]);
      expect(read.targetRefUpdates).toMatchObject({
        ok: true,
        value: [{ kind }],
      });
    },
  );

  it("a method that fails gives no fact, leaves the other facts and keeps nothing of what was thrown", async () => {
    const read = await facts(boom);
    expect(read.targetRefUpdates).toEqual({ ok: false });
    expect(read.pullRequest.ok).toBe(true);
    expect(read.reviews.ok).toBe(true);
    expect(JSON.stringify(read)).not.toContain("SECRET");
  });

  it("a method that is missing gives no fact", async () => {
    const host = {
      ...hostFor(S),
      targetRefUpdates: undefined,
    } as unknown as HostAdapter;
    expect(
      (await readHostFacts(host, "merged", REVIEW_PATHS)).targetRefUpdates,
    ).toEqual({
      ok: false,
    });
  });

  it.each([
    ["null", null],
    ["a string", "push"],
    ["an object that carries a list", { 0: push, length: 1 }],
    ["an entry that is null", [push, null]],
    ["an entry that is a string", [push, "push"]],
    [
      "an entry that is an array carrying the fields",
      [Object.assign([], push)],
    ],
    ["fields that are inherited, not own", [Object.create(push) as unknown]],
    ["no before", [{ ...push, before: undefined }]],
    ["a before that is null", [{ ...push, before: null }]],
    ["a short before", [{ ...push, before: BASE.slice(0, 12) }]],
    ["an upper-case before", [{ ...push, before: BASE.toUpperCase() }]],
    ["no after", [{ ...push, after: undefined }]],
    ["a short after", [{ ...push, after: HEAD.slice(0, 7) }]],
    ["a branch name as after", [{ ...push, after: "main" }]],
    ["no time", [{ ...push, at: undefined }]],
    ["a time as number", [{ ...push, at: 1714555800000 }]],
    ["a time without a zone", [{ ...push, at: "2024-05-01T09:30:00" }]],
    ["31 February", [{ ...push, at: "2024-02-31T09:30:00Z" }]],
    ["the hour 24", [{ ...push, at: "2024-05-01T24:00:00Z" }]],
    ["no kind", [{ ...push, kind: undefined }]],
    ["a kind the check does not know", [{ ...push, kind: "tag_creation" }]],
    ["an upper-case kind", [{ ...push, kind: "PUSH" }]],
    ["a kind from the prototype", [{ ...push, kind: "toString" }]],
    ["a kind that is a list", [{ ...push, kind: ["push"] }]],
    ["one bad entry after good ones", [merge, push, { ...made, kind: 1 }]],
    ["an update that is newer than the one before it", [push, merge, made]],
    [
      "an update that is newer than the one before it by a millisecond",
      [push, { ...made, at: "2024-05-01T09:30:00.001Z" }],
    ],
    ["the oldest update first", [made, push, merge]],
  ])("no fact: %s", async (_what, value) => {
    expect((await facts(value)).targetRefUpdates).toEqual({ ok: false });
  });

  it("a value whose fields throw when read gives no fact", async () => {
    const trap = new Proxy(
      {},
      {
        get: boom,
        getOwnPropertyDescriptor: boom,
        has: boom,
        ownKeys: boom,
      },
    );
    expect((await facts([trap])).targetRefUpdates).toEqual({ ok: false });
    expect((await facts(trap)).targetRefUpdates).toEqual({ ok: false });
  });
});

describe("readHostFacts: the changes of the target of the pull request", () => {
  const facts = (value: unknown) =>
    readHostFacts(hostFor(S, { targetChanges: value }), "merged", REVIEW_PATHS);

  it("after the merge the host is asked for them once, after the updates of the target branch", async () => {
    const host = hostFor(S);
    await readHostFacts(host, "merged", REVIEW_PATHS);
    expect(host.calls.filter((call) => call === "targetChanges")).toEqual([
      "targetChanges",
    ]);
    expect(host.calls.at(-1)).toBe("targetChanges");
    expect(host.calls.at(-2)).toBe("targetRefUpdates");
  });

  it("in the open mode the host is not asked, and the fact is null whatever the host would say", async () => {
    for (const value of [boom, [], [retargeted("10:30")], null]) {
      const host = hostFor(S, { targetChanges: value });
      expect((await openFacts(host)).targetChanges).toBeNull();
      expect(host.calls).not.toContain("targetChanges");
    }
  });

  it("hands every change on in the order of the host, each with its instant and only the fields of the type", async () => {
    const read = await facts([
      { ...retargeted("10:30"), actor: "dev", event: "base_ref_changed" },
      { at: "2024-05-01T11:30:00.250+02:00" },
      retargeted("10:35"),
    ]);
    expect(read.targetChanges).toEqual({
      ok: true,
      value: [
        { ...retargeted("10:30"), instant: Date.UTC(2024, 4, 1, 10, 30) },
        {
          at: "2024-05-01T11:30:00.250+02:00",
          instant: Date.UTC(2024, 4, 1, 9, 30, 0, 250),
        },
        { ...retargeted("10:35"), instant: Date.UTC(2024, 4, 1, 10, 35) },
      ],
    });
  });

  it("an empty list is a fact, and so are two changes of one instant: no order is asked of the list", async () => {
    expect((await facts([])).targetChanges).toEqual({ ok: true, value: [] });
    const read = await facts([retargeted("10:30"), retargeted("10:30")]);
    expect(read.targetChanges).toMatchObject({
      ok: true,
      value: [{ at: "2024-05-01T10:30:00Z" }, { at: "2024-05-01T10:30:00Z" }],
    });
  });

  it("a method that fails gives no fact, leaves the other facts and keeps nothing of what was thrown", async () => {
    for (const value of [
      boom,
      () => Promise.reject(new Error("token=SECRET https://host.example/api")),
    ]) {
      const read = await facts(value);
      expect(read.targetChanges).toEqual({ ok: false });
      expect(read.pullRequest.ok).toBe(true);
      expect(read.reviews.ok).toBe(true);
      expect(read.targetRefUpdates?.ok).toBe(true);
      expect(JSON.stringify(read)).not.toContain("SECRET");
    }
  });

  it("a method that is missing gives no fact", async () => {
    const host = {
      ...hostFor(S),
      targetChanges: undefined,
    } as unknown as HostAdapter;
    expect(
      (await readHostFacts(host, "merged", REVIEW_PATHS)).targetChanges,
    ).toEqual({
      ok: false,
    });
  });

  const good = retargeted("09:30");

  it.each([
    ["null", null],
    ["nothing", undefined],
    ["a string", "2024-05-01T09:30:00Z"],
    ["a number", 0],
    ["an object that carries a list", { 0: good, length: 1 }],
    ["one change that is not in a list", good],
    ["an entry that is null", [good, null]],
    ["an entry that is a time alone", [good, "2024-05-01T09:30:00Z"]],
    ["an entry that is an array carrying the field", [Object.assign([], good)]],
    ["a field that is inherited, not own", [Object.create(good) as unknown]],
    ["an entry without a time", [{}]],
    ["a time under another name", [{ created_at: good.at }]],
    ["a time that is null", [{ at: null }]],
    ["a time as number", [{ at: 1714555800000 }]],
    ["a time as a date", [{ at: new Date("2024-05-01T09:30:00Z") }]],
    ["a time as a list", [{ at: [good.at] }]],
    ["a date alone", [{ at: "2024-05-01" }]],
    ["a time without a zone", [{ at: "2024-05-01T09:30:00" }]],
    ["a time without seconds", [{ at: "2024-05-01T09:30Z" }]],
    ["31 February", [{ at: "2024-02-31T09:30:00Z" }]],
    ["the hour 24", [{ at: "2024-05-01T24:00:00Z" }]],
    ["an empty time", [{ at: "" }]],
    ["one bad entry after good ones", [good, retargeted("09:40"), { at: 1 }]],
    ["one bad entry before good ones", [{ at: 1 }, good]],
    [
      "a hole in the list",
      Object.assign(Array<unknown>(3), { 0: good, 2: good }),
    ],
  ])("no fact: %s", async (_what, value) => {
    expect((await facts(value)).targetChanges).toEqual({ ok: false });
  });

  it("a value whose fields throw when read gives no fact", async () => {
    const trap = new Proxy(
      {},
      {
        get: boom,
        getOwnPropertyDescriptor: boom,
        has: boom,
        ownKeys: boom,
      },
    );
    expect((await facts([trap])).targetChanges).toEqual({ ok: false });
    expect((await facts(trap)).targetChanges).toEqual({ ok: false });
  });
});
