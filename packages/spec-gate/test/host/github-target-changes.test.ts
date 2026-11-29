/**
 * `targetChanges`: the host's record of the changes of the branch a pull
 * request targets, read from the list of events of the issue that has the
 * number of the pull request. The stub answers in the shape GitHub gives:
 * entries with `event`, `created_at`, an `actor` and the ids of the event,
 * the oldest first, and a `Link` header whose next entry names the list by
 * the id of the repository and carries the number of the next page.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  GITHUB_MAX_PAGES,
  GITHUB_PAGE_SIZE,
  type HostTargetChange,
} from "../../src/host/index.js";
import { conjunctIds } from "./conjunct-mutants.js";
import {
  eventJson,
  EVENTS_PATH,
  failing,
  giving,
  hostAt,
  P,
  PULL,
  PULL_PATH,
  Stub,
  TOKEN,
} from "./stub.js";

let stub: Stub;
/** Another origin: no request may reach it. */
let foreign: Stub;

beforeAll(async () => {
  // A stub answers nothing but what a test sets: a request for a list nobody served fails.
  stub = await Stub.start();
  foreign = await Stub.start();
});
afterAll(async () => {
  await stub.close();
  await foreign.close();
});
beforeEach(() => {
  stub.reset();
  foreign.reset();
});

/** The two events that change the target of a pull request, as GitHub names them. */
const CHANGED = "base_ref_changed";
const AUTOMATIC = "automatic_base_change_succeeded";

/** The request for page `n` of the events. */
const pageOf = (n: number, path = EVENTS_PATH): string =>
  `${path}?per_page=${GITHUB_PAGE_SIZE}&page=${n}`;

/** What the adapter makes of an event that changes the target, created at `time`. */
const change = (time: string): HostTargetChange => ({
  at: `2024-05-01T${time}Z`,
});

/** What follows `github: GET <path> ` when the list holds no event of the merge. */
const UNMERGED = "answered 200 (the events do not reach the merge)";

/** `count` events that change nothing about the target. */
const fill = (count: number): Record<string, unknown>[] =>
  Array.from({ length: count }, () => eventJson("labeled", "09:00:00"));

/**
 * The event GitHub writes when it merges the pull request. The list is asked
 * for after the merge, and one that does not hold this event is no record.
 */
const MERGED = "merged";
const merged = (): Record<string, unknown> => eventJson(MERGED, "12:00:00");

// eslint-disable-next-line no-unused-vars
type Link = (root: string, other: string) => string;

/** A next link as GitHub writes it for this list: the list by the id of the repository, and the number of the page. */
const next =
  (n: number): Link =>
  (root) =>
    `<${root}/repositories/4242/issues/${PULL}/events?per_page=100&page=${n}>; rel="next"`;

interface PageOf {
  /** The body: a list of events, or anything else. */
  json?: unknown;
  /** The status, when it is not 200. */
  status?: number;
  /** Further headers of the answer. */
  headers?: Record<string, string>;
  /** The `Link` header, from the root of the stub and the root of another origin. */
  link?: Link;
}

interface ChangesRow {
  /** The pages of the list, the first one first. */
  pages: PageOf[];
  /** Answer `chain` further pages of one event each, every page but the last with a next link; the event of the last one is the merge. */
  chain?: number;
  /** Other lists the stub holds, by their path: a correct adapter asks for none of them. */
  others?: Record<string, unknown>;
  /** The changes, or what follows `github: GET <path> ` in the message of the error. */
  expect: { changes: HostTargetChange[] } | { error: string };
  /** The pages the host is asked for, in order. */
  asked: number[];
}

const pagesTo = (n: number): number[] =>
  Array.from({ length: n }, (_, i) => i + 1);

/** Runs a row: the pages, the call, and the requests that were made. */
async function run(row: ChangesRow): Promise<void> {
  const pages: PageOf[] = [...row.pages];
  if (row.chain !== undefined) {
    const from = pages.length;
    for (let n = 1; n <= row.chain; n += 1) {
      pages.push({
        json: [n < row.chain ? eventJson("labeled", "09:00:00") : merged()],
        ...(n < row.chain ? { link: next(from + n + 1) } : {}),
      });
    }
  }
  pages.forEach((page, i) => {
    stub.on(pageOf(i + 1), {
      ...(page.status === undefined ? {} : { status: page.status }),
      json: page.json,
      headers: {
        ...page.headers,
        ...(page.link === undefined
          ? {}
          : { link: page.link(stub.url, foreign.url) }),
      },
    });
  });
  for (const [path, json] of Object.entries(row.others ?? {})) {
    stub.on(path, { json });
  }
  foreign.on(EVENTS_PATH, { json: [eventJson(CHANGED, "11:00:00")] });
  const call = hostAt(stub).targetChanges();
  if ("error" in row.expect) {
    expect((await failing(call)).message).toBe(
      `github: GET ${EVENTS_PATH} ${row.expect.error}`,
    );
  } else {
    expect(await giving(call)).toEqual(row.expect.changes);
  }
  // Nothing but the pages of this one list is asked for, each once, in order.
  expect(stub.hits.map((hit) => hit.url)).toEqual(
    row.asked.map((n) => pageOf(n)),
  );
  expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
  expect(foreign.hits).toEqual([]);
}

describe("the stub of this suite", () => {
  it("serves no events that a test did not set: a request without a route is an error, never an empty list", async () => {
    expect((await failing(hostAt(stub).targetChanges())).message).toBe(
      `github: GET ${EVENTS_PATH} answered 599`,
    );
    expect(stub.hitsOf(EVENTS_PATH)).toHaveLength(1);
  });
});

describe("targetChanges: the changes of the target of the pull request", () => {
  it("maps every event that changes the target to its time, in the order of the host, and reads nothing else of it", async () => {
    await run({
      pages: [
        {
          json: [
            eventJson("labeled", "09:10:00"),
            eventJson(CHANGED, "10:30:00"),
            eventJson("head_ref_force_pushed", "10:31:00"),
            eventJson(AUTOMATIC, "10:35:00"),
            eventJson("merged", "10:40:00"),
            eventJson("closed", "10:40:00"),
          ],
        },
      ],
      expect: { changes: [change("10:30:00"), change("10:35:00")] },
      asked: [1],
    });
  });

  it("the events are the ones of the issue with the number of the pull request, and the pull request itself is not asked for", async () => {
    expect(EVENTS_PATH).toBe(`${P}/issues/${PULL}/events`);
    stub.on(PULL_PATH, { status: 500, json: { message: "not asked for" } });
    await run({
      pages: [{ json: [eventJson(CHANGED, "10:30:00"), merged()] }],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    });
    expect(stub.hitsOf(PULL_PATH)).toEqual([]);
  });

  it("a list of the merge alone is a record: the host holds no change", async () => {
    await run({
      pages: [{ json: [merged()] }],
      expect: { changes: [] },
      asked: [1],
    });
  });

  it("a list without an event that changes the target is a record too", async () => {
    await run({
      pages: [{ json: [...fill(3), merged()] }],
      expect: { changes: [] },
      asked: [1],
    });
  });

  it.each([
    "labeled",
    "head_ref_force_pushed",
    "head_ref_deleted",
    "base_ref_force_pushed",
    "base_ref_deleted",
    "automatic_base_change_failed",
    "merged",
    "closed",
    "reopened",
    "renamed",
    "review_dismissed",
    "BASE_REF_CHANGED",
    "base_ref_changed ",
    "base_ref_changed_again",
    "x_base_ref_changed",
    "",
    "toString",
  ])("an event of the kind %j is no change of the target", async (kind) => {
    await run({
      pages: [{ json: [eventJson(kind, "10:30:00"), merged()] }],
      expect: { changes: [] },
      asked: [1],
    });
  });

  it("the kind is read from the event alone: a label, a title or an actor that carries the name of the event changes nothing", async () => {
    await run({
      pages: [
        {
          json: [
            eventJson("labeled", "10:30:00", {
              label: { name: CHANGED, color: "ffffff" },
            }),
            eventJson("renamed", "10:31:00", {
              rename: { from: "typo", to: CHANGED },
            }),
            eventJson("assigned", "10:32:00", {
              actor: { login: CHANGED, id: 2 },
              assignee: { login: AUTOMATIC, id: 3 },
            }),
            merged(),
          ],
        },
      ],
      expect: { changes: [] },
      asked: [1],
    });
  });

  it("the time is handed on as the host wrote it: a fraction and an offset are a time", async () => {
    const written = "2024-05-01T12:30:00.250+02:00";
    await run({
      pages: [
        { json: [eventJson(CHANGED, "", { created_at: written }), merged()] },
      ],
      expect: { changes: [{ at: written }] },
      asked: [1],
    });
  });

  it("an event needs no actor and no commit: what is not read may be missing", async () => {
    await run({
      pages: [
        {
          json: [
            { event: CHANGED, created_at: "2024-05-01T10:30:00Z" },
            eventJson(CHANGED, "10:31:00", { actor: null }),
            { event: MERGED, created_at: "2024-05-01T12:00:00Z" },
          ],
        },
      ],
      expect: { changes: [change("10:30:00"), change("10:31:00")] },
      asked: [1],
    });
  });
});

describe("targetChanges: every page of the list", () => {
  it("follows the next link page after page, and asks for every page at its own path", async () => {
    await run({
      pages: [
        { json: [eventJson(CHANGED, "10:10:00")], link: next(2) },
        { json: [eventJson("labeled", "10:20:00")], link: next(3) },
        { json: [eventJson(AUTOMATIC, "10:30:00"), merged()] },
      ],
      expect: { changes: [change("10:10:00"), change("10:30:00")] },
      asked: [1, 2, 3],
    });
  });

  it("a next link that names the list by the name of the repository is followed too", async () => {
    await run({
      pages: [
        {
          json: [eventJson("labeled", "10:10:00")],
          link: (root) =>
            `<${root}${EVENTS_PATH}?per_page=100&page=2>; rel="next"`,
        },
        { json: [eventJson(CHANGED, "10:30:00"), merged()] },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1, 2],
    });
  });

  it("a full page without a next link is not the end: the change on the page after it is read", async () => {
    await run({
      pages: [
        { json: fill(GITHUB_PAGE_SIZE) },
        { json: [eventJson(CHANGED, "10:30:00"), merged()] },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1, 2],
    });
  });

  it("a page one entry short of full, without a next link, is the end", async () => {
    await run({
      pages: [{ json: [...fill(GITHUB_PAGE_SIZE - 2), merged()] }],
      others: { [pageOf(2)]: [eventJson(CHANGED, "10:30:00")] },
      expect: { changes: [] },
      asked: [1],
    });
  });

  it("a list of exactly the page cap is read to its end", async () => {
    await run({
      pages: [{ json: [eventJson(CHANGED, "10:30:00")], link: next(2) }],
      chain: GITHUB_MAX_PAGES - 1,
      expect: { changes: [change("10:30:00")] },
      asked: pagesTo(GITHUB_MAX_PAGES),
    });
  });

  it("a list longer than the page cap throws: the pages that were read are not handed on as the record", async () => {
    await run({
      pages: [{ json: [eventJson(CHANGED, "10:30:00")], link: next(2) }],
      chain: GITHUB_MAX_PAGES,
      expect: { error: "answered 200 (more pages than the page cap)" },
      asked: pagesTo(GITHUB_MAX_PAGES),
    });
  });

  it("a failure on a later page throws: the pages read before it are not handed on as the record", async () => {
    await run({
      pages: [
        { json: [eventJson(CHANGED, "10:30:00")], link: next(2) },
        { status: 502, json: { message: "bad gateway" } },
      ],
      expect: { error: "answered 502" },
      asked: [1, 2],
    });
  });

  it.each([
    [
      "another page",
      next(3),
      "answered 200 (next link names another page)",
    ] as const,
    [
      "the events of another issue",
      ((root) =>
        `<${root}${P}/issues/8/events?per_page=100&page=2>; rel="next"`) as Link,
      "answered 200 (next link names another path)",
    ] as const,
    [
      "the timeline of the issue",
      ((root) =>
        `<${root}${P}/issues/${PULL}/timeline?per_page=100&page=2>; rel="next"`) as Link,
      "answered 200 (next link names another path)",
    ] as const,
    [
      "another origin",
      ((_root, other) =>
        `<${other}${EVENTS_PATH}?per_page=100&page=2>; rel="next"`) as Link,
      "answered 200 (next link leaves the API origin)",
    ] as const,
    [
      "nothing that can be read",
      (() => "page 2 is next") as Link,
      "answered 200 (next link not readable)",
    ] as const,
  ])(
    "a next link that names %s is an error, and no further page is asked for",
    async (_what, link, error) => {
      await run({
        pages: [
          { json: [eventJson("labeled", "10:10:00")], link },
          { json: [eventJson("labeled", "10:20:00")] },
        ],
        expect: { error },
        asked: [1],
      });
    },
  );
});

describe("targetChanges: a list that does not reach the merge is no record", () => {
  it("an empty list throws: the host has not written the merge yet, or the list is not the one of the pull request", async () => {
    await run({
      pages: [{ json: [] }],
      expect: { error: UNMERGED },
      asked: [1],
    });
  });

  it("a list without the event of the merge throws, whether it holds a change of the target or not", async () => {
    await run({
      pages: [{ json: [...fill(3), eventJson("closed", "12:00:00")] }],
      expect: { error: UNMERGED },
      asked: [1],
    });
    stub.reset();
    await run({
      pages: [
        {
          json: [
            eventJson(CHANGED, "10:30:00"),
            eventJson("closed", "12:00:00"),
          ],
        },
      ],
      expect: { error: UNMERGED },
      asked: [1],
    });
  });

  it.each([
    "MERGED",
    "Merged",
    "merged ",
    " merged",
    "merged_again",
    "unmerged",
    "merge",
    "closed",
    "referenced",
    "",
    "toString",
  ])("an event of the kind %j is not the merge", async (kind) => {
    await run({
      pages: [
        {
          json: [eventJson(CHANGED, "10:30:00"), eventJson(kind, "12:00:00")],
        },
      ],
      expect: { error: UNMERGED },
      asked: [1],
    });
  });

  it("the merge is read from the kind of an event alone: a label, a title or a commit that carries the word changes nothing", async () => {
    await run({
      pages: [
        {
          json: [
            eventJson("labeled", "10:30:00", {
              label: { name: MERGED, color: "ffffff" },
            }),
            eventJson("renamed", "10:31:00", {
              rename: { from: "typo", to: MERGED },
            }),
            eventJson("closed", "12:00:00", {
              merged: true,
              state: MERGED,
              commit_id: "merged",
              actor: { login: MERGED, id: 2 },
            }),
          ],
        },
      ],
      expect: { error: UNMERGED },
      asked: [1],
    });
  });

  it("the merge counts wherever it stands: first, between other events, last, or on a later page than a change", async () => {
    for (const json of [
      [
        merged(),
        eventJson(CHANGED, "10:30:00"),
        eventJson("closed", "12:00:00"),
      ],
      [
        eventJson(CHANGED, "10:30:00"),
        merged(),
        eventJson("closed", "12:00:00"),
      ],
      [
        eventJson(CHANGED, "10:30:00"),
        eventJson("closed", "12:00:00"),
        merged(),
      ],
    ]) {
      stub.reset();
      await run({
        pages: [{ json }],
        expect: { changes: [change("10:30:00")] },
        asked: [1],
      });
    }
    stub.reset();
    await run({
      pages: [
        { json: [eventJson(CHANGED, "10:30:00")], link: next(2) },
        { json: [merged()] },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1, 2],
    });
  });

  it("the pages are read to their end before the merge is missed: a list whose last page lacks it throws after every page was asked for", async () => {
    await run({
      pages: [
        { json: [eventJson("labeled", "09:50:00")], link: next(2) },
        { json: [eventJson(CHANGED, "10:30:00")] },
      ],
      expect: { error: UNMERGED },
      asked: [1, 2],
    });
  });

  it("an entry that cannot be typed is named before the missing merge", async () => {
    await run({
      pages: [{ json: [eventJson(CHANGED, "10:30:00"), { event: MERGED }] }],
      expect: { error: "answered 200 (an event has no time)" },
      asked: [1],
    });
  });
});

describe("targetChanges: a list that cannot be read is no record", () => {
  it.each([
    [403, {}, "answered 403"],
    [404, {}, "answered 404"],
    [410, {}, "answered 410"],
    [500, {}, "answered 500"],
    [
      301,
      { location: "https://host.example/elsewhere" },
      "answered 301 (redirect refused)",
    ],
    [403, { "x-ratelimit-remaining": "0" }, "answered 403 (rate limited)"],
    [429, { "retry-after": "60" }, "answered 429 (rate limited)"],
  ] as const)(
    "the status %i throws, whatever the body says",
    async (status, headers, error) => {
      await run({
        pages: [
          {
            status,
            headers,
            json: [eventJson(CHANGED, "10:30:00")],
          },
        ],
        expect: { error },
        asked: [1],
      });
    },
  );

  it.each([
    [
      "an object that carries a list",
      { 0: eventJson(CHANGED, "10:30:00"), length: 1 },
    ],
    ["null", null],
    ["a text", "no events"],
    ["an object with a message", { message: "Not Found" }],
  ])("a body that is %s is no list", async (_what, json) => {
    await run({
      pages: [{ json }],
      expect: { error: "answered 200 (not a list)" },
      asked: [1],
    });
  });

  it("a body that repeats the token is not read", async () => {
    await run({
      pages: [
        { json: [eventJson(CHANGED, "10:30:00", { note: `x ${TOKEN} y` })] },
      ],
      expect: { error: "answered 200 (body repeats the token)" },
      asked: [1],
    });
  });

  /**
   * An entry that cannot be typed. Each stands beside an event that changes
   * the target and after one that does not: dropped, or taken for the end
   * of the list, the entry would leave a list that reads as a record.
   */
  const UNTYPED: [string, unknown, string][] = [
    ["null", null, "an event is no object"],
    ["a text", CHANGED, "an event is no object"],
    ["a number", 7, "an event is no object"],
    [
      "a list that carries the fields",
      Object.assign([], { event: CHANGED, created_at: "2024-05-01T10:30:00Z" }),
      "an event is no object",
    ],
    [
      "without a kind",
      { created_at: "2024-05-01T10:30:00Z" },
      "an event has no kind",
    ],
    [
      "with a kind that is null",
      eventJson(CHANGED, "10:30:00", { event: null }),
      "an event has no kind",
    ],
    [
      "with a kind that is a number",
      eventJson(CHANGED, "10:30:00", { event: 7 }),
      "an event has no kind",
    ],
    [
      "with a kind that is a list",
      eventJson(CHANGED, "10:30:00", { event: [CHANGED] }),
      "an event has no kind",
    ],
    [
      "with a kind that is an object",
      eventJson(CHANGED, "10:30:00", { event: { name: CHANGED } }),
      "an event has no kind",
    ],
    ["without a time", { event: CHANGED }, "an event has no time"],
    [
      "with a time that is null",
      eventJson(CHANGED, "", { created_at: null }),
      "an event has no time",
    ],
    [
      "with a time as a number",
      eventJson(CHANGED, "", { created_at: 1714559400000 }),
      "an event has no time",
    ],
    [
      "with a time as a list",
      eventJson(CHANGED, "", { created_at: ["2024-05-01T10:30:00Z"] }),
      "an event has no time",
    ],
    [
      "with a date alone",
      eventJson(CHANGED, "", { created_at: "2024-05-01" }),
      "an event has no time",
    ],
    [
      "with a time without a zone",
      eventJson(CHANGED, "", { created_at: "2024-05-01T10:30:00" }),
      "an event has no time",
    ],
    [
      "with a time without seconds",
      eventJson(CHANGED, "", { created_at: "2024-05-01T10:30Z" }),
      "an event has no time",
    ],
    [
      "on 31 February",
      eventJson(CHANGED, "", { created_at: "2024-02-31T10:30:00Z" }),
      "an event has no time",
    ],
    [
      "at the hour 24",
      eventJson(CHANGED, "", { created_at: "2024-05-01T24:00:00Z" }),
      "an event has no time",
    ],
    [
      "with an empty time",
      eventJson(CHANGED, "", { created_at: "" }),
      "an event has no time",
    ],
    [
      "of another kind with a time that cannot be read",
      eventJson("labeled", "", { created_at: "yesterday" }),
      "an event has no time",
    ],
    [
      "of another kind without a time",
      { event: "labeled" },
      "an event has no time",
    ],
  ];

  it.each(UNTYPED)(
    "an entry %s throws, wherever it stands in the list",
    async (_what, entry, phrase) => {
      const good = () => eventJson(CHANGED, "10:30:00");
      const other = () => eventJson("labeled", "10:00:00");
      for (const json of [
        [entry, good()],
        [other(), entry, good()],
        [good(), other(), entry],
      ]) {
        stub.reset();
        await run({
          pages: [{ json }],
          expect: { error: `answered 200 (${phrase})` },
          asked: [1],
        });
      }
    },
  );

  it("an entry that cannot be typed on a later page throws as well", async () => {
    await run({
      pages: [
        { json: [eventJson(CHANGED, "10:30:00")], link: next(2) },
        { json: [{ event: CHANGED }] },
      ],
      expect: { error: "answered 200 (an event has no time)" },
      asked: [1, 2],
    });
  });
});

/**
 * Every conjunct of reading the changes of the target: which list is asked
 * for, how its pages end, what an entry must be and which entries are
 * changes. One row each; the row of an id fails when the change of that id
 * in `conjunct-mutants.ts` is made to the source.
 */
const CONJUNCTS: {
  id: string;
  function: string;
  conjunct: string;
  row: ChangesRow;
}[] = [
  {
    id: "C-TGC-01",
    function: "targetChanges",
    conjunct:
      "the record is the list of events of the issue, not its timeline, which leaves out a change the host made itself",
    row: {
      pages: [{ json: [eventJson(AUTOMATIC, "10:30:00"), merged()] }],
      others: { [`${P}/issues/${PULL}/timeline`]: [] },
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-02",
    function: "targetChanges",
    conjunct: "the issue is the one with the number of the pull request",
    row: {
      pages: [{ json: [eventJson(CHANGED, "10:30:00"), merged()] }],
      others: { [`${P}/issues/1/events`]: [] },
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-03",
    function: "targetChanges",
    conjunct:
      "a list past the page cap throws with its reason: it is never cut and never reported as a list that was not there",
    row: {
      pages: [{ json: [eventJson(CHANGED, "10:30:00")], link: next(2) }],
      chain: GITHUB_MAX_PAGES,
      expect: { error: "answered 200 (more pages than the page cap)" },
      asked: pagesTo(GITHUB_MAX_PAGES),
    },
  },
  {
    id: "C-TGC-04",
    function: "targetChanges",
    conjunct: "every event is looked at, not only the first",
    row: {
      pages: [
        {
          json: [
            eventJson("labeled", "10:10:00"),
            eventJson("labeled", "10:20:00"),
            eventJson(CHANGED, "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-05",
    function: "targetChanges",
    conjunct: "every event is looked at, not only the last",
    row: {
      pages: [
        {
          json: [
            eventJson(CHANGED, "10:10:00"),
            eventJson("labeled", "10:20:00"),
            eventJson("labeled", "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { changes: [change("10:10:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-06",
    function: "targetChanges",
    conjunct:
      "every event is looked at, the ones between the first and the last too",
    row: {
      pages: [
        {
          json: [
            eventJson("labeled", "10:10:00"),
            eventJson(CHANGED, "10:20:00"),
            eventJson("labeled", "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { changes: [change("10:20:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-07",
    function: "targetChanges",
    conjunct: "an entry that is no object is an error, never skipped",
    row: {
      pages: [{ json: [null, eventJson(CHANGED, "10:30:00"), merged()] }],
      expect: { error: "answered 200 (an event is no object)" },
      asked: [1],
    },
  },
  {
    id: "C-TGC-08",
    function: "targetChanges",
    conjunct: "an event without a kind is an error, never skipped",
    row: {
      pages: [
        {
          json: [
            { created_at: "2024-05-01T10:20:00Z" },
            eventJson(CHANGED, "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { error: "answered 200 (an event has no kind)" },
      asked: [1],
    },
  },
  {
    id: "C-TGC-09",
    function: "targetChanges",
    conjunct:
      "the kind is the event the host names, not another field of the entry",
    row: {
      pages: [
        {
          json: [
            eventJson("labeled", "10:20:00", { name: CHANGED }),
            eventJson(CHANGED, "10:30:00", { name: "labeled" }),
            merged(),
          ],
        },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-10",
    function: "targetChanges",
    conjunct:
      "the time is the creation time of the event, not another time it carries",
    row: {
      pages: [
        {
          json: [
            eventJson(CHANGED, "10:30:00", {
              updated_at: "2024-05-01T08:00:00Z",
            }),
            merged(),
          ],
        },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-11",
    function: "targetChanges",
    conjunct: "a time that does not exist is an error",
    row: {
      pages: [
        {
          json: [
            eventJson(CHANGED, "", { created_at: "2024-02-31T10:30:00Z" }),
            merged(),
          ],
        },
      ],
      expect: { error: "answered 200 (an event has no time)" },
      asked: [1],
    },
  },
  {
    id: "C-TGC-12",
    function: "targetChanges",
    conjunct: "the time is a text, not a value that only reads as one",
    row: {
      pages: [
        {
          json: [
            eventJson(CHANGED, "", { created_at: ["2024-05-01T10:30:00Z"] }),
            merged(),
          ],
        },
      ],
      expect: { error: "answered 200 (an event has no time)" },
      asked: [1],
    },
  },
  {
    id: "C-TGC-13",
    function: "targetChanges",
    conjunct:
      "every event must carry a time, whatever its kind: an entry that cannot be typed is never passed over as one of another kind",
    row: {
      pages: [
        {
          json: [
            eventJson("labeled", "", { created_at: null }),
            eventJson(CHANGED, "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { error: "answered 200 (an event has no time)" },
      asked: [1],
    },
  },
  {
    id: "C-TGC-14",
    function: "targetChanges",
    conjunct:
      "an event of another kind is passed over, and the list is read on",
    row: {
      pages: [
        {
          json: [
            eventJson("labeled", "10:20:00"),
            eventJson(CHANGED, "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-15",
    function: "targetChanges",
    conjunct: "an event of another kind is no change of the target",
    row: {
      pages: [
        {
          json: [
            eventJson("head_ref_force_pushed", "10:20:00"),
            eventJson("automatic_base_change_failed", "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { changes: [] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-16",
    function: "targetChanges",
    conjunct:
      "the events that are kept are the changes of the target, not the others",
    row: {
      pages: [
        {
          json: [
            eventJson("labeled", "10:20:00"),
            eventJson(CHANGED, "10:30:00"),
            merged(),
          ],
        },
      ],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-17",
    function: "targetChanges",
    conjunct: "the kind is compared with its case",
    row: {
      pages: [{ json: [eventJson("BASE_REF_CHANGED", "10:30:00"), merged()] }],
      expect: { changes: [] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-18",
    function: "targetChanges",
    conjunct: "a change of the target by an account is a change",
    row: {
      pages: [{ json: [eventJson(CHANGED, "10:30:00"), merged()] }],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-19",
    function: "targetChanges",
    conjunct: "a change of the target the host made itself is a change",
    row: {
      pages: [{ json: [eventJson(AUTOMATIC, "10:30:00"), merged()] }],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-20",
    function: "targetChanges",
    conjunct: "the kind is compared as a whole, not by how it begins",
    row: {
      pages: [{ json: [eventJson(`${CHANGED}_again`, "10:30:00"), merged()] }],
      expect: { changes: [] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-21",
    function: "targetChanges",
    conjunct:
      "a list that holds no event of the merge is an error, never a record: it does not reach the merge, and a change of the target could be among what it lacks",
    row: {
      pages: [
        {
          json: [
            eventJson("labeled", "09:50:00"),
            eventJson(CHANGED, "10:30:00"),
            eventJson("closed", "12:00:00"),
          ],
        },
      ],
      expect: { error: UNMERGED },
      asked: [1],
    },
  },
  {
    id: "C-TGC-22",
    function: "targetChanges",
    conjunct: "a list that holds the event of the merge is a record",
    row: {
      pages: [{ json: [eventJson(CHANGED, "10:30:00"), merged()] }],
      expect: { changes: [change("10:30:00")] },
      asked: [1],
    },
  },
  {
    id: "C-TGC-23",
    function: "targetChanges",
    conjunct: "the kind of the event of the merge is compared with its case",
    row: {
      pages: [
        {
          json: [
            eventJson(CHANGED, "10:30:00"),
            eventJson("MERGED", "12:00:00"),
          ],
        },
      ],
      expect: { error: UNMERGED },
      asked: [1],
    },
  },
  {
    id: "C-TGC-24",
    function: "targetChanges",
    conjunct:
      "the kind of the event of the merge is compared as a whole, not by how it begins",
    row: {
      pages: [
        {
          json: [
            eventJson(CHANGED, "10:30:00"),
            eventJson(`${MERGED}_again`, "12:00:00"),
          ],
        },
      ],
      expect: { error: UNMERGED },
      asked: [1],
    },
  },
];

describe("CONJUNCTS: reading the changes of the target", () => {
  it("the table and the list of changes name the same conjuncts, each once", () => {
    const ids = CONJUNCTS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(conjunctIds("github-target-changes"));
  });

  it.each(
    CONJUNCTS.map((entry) => [entry.id, entry.conjunct, entry.row] as const),
  )("%s: %s", async (_id, _conjunct, row) => {
    await run(row);
  });
});
