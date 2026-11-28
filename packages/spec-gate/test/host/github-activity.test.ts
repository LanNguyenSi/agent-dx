/**
 * `targetRefUpdates`: the host's record of the updates of the target branch,
 * read from the list of repository activities of that branch. The stub
 * answers in the shape GitHub gives: entries with `before`, `after`, `ref`,
 * `timestamp`, `activity_type` and an `actor`, the newest first, and a
 * `Link` header whose next entry names the list by the id of the repository
 * and carries a cursor in `after`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  GITHUB_MAX_PAGES,
  GITHUB_PAGE_SIZE,
  REF_UPDATE_KINDS,
  type HostRefUpdate,
} from "../../src/host/index.js";
import { conjunctIds } from "./conjunct-mutants.js";
import {
  BASE,
  failing,
  FORBIDDEN_CHARACTERS,
  giving,
  hostAt,
  P,
  PULL_PATH,
  pullJson,
  REPOSITORY,
  sha,
  Stub,
} from "./stub.js";

let stub: Stub;
/** Another origin: no request may reach it. */
let foreign: Stub;

beforeAll(async () => {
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

const ACTIVITY = `${P}/activity`;
const A = sha("1");
const B = sha("2");
const C = sha("3");
const D = sha("4");
/** The id git writes for a ref that does not exist. */
const NONE = sha("0");
/** A cursor in the form GitHub hands on: URL-safe base64 without padding. */
const CURSOR = Buffer.from("cursor:v2:2024-05-01T09:00:00.000000Z:42").toString(
  "base64url",
);

const refOf = (branch: string): string => `refs/heads/${branch}`;

/** The request for a page of the record of `branch`: the first page without a cursor. */
const pageOf = (branch: string, cursor: string | null): string =>
  `${ACTIVITY}?ref=${encodeURIComponent(refOf(branch))}&per_page=${GITHUB_PAGE_SIZE}${
    cursor === null ? "" : `&after=${encodeURIComponent(cursor)}`
  }`;

let activityId = 0;

/** An activity as `GET /repos/{owner}/{repo}/activity` gives it, at `time` of one day. */
function activity(
  before: string,
  after: string,
  time: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  activityId += 1;
  return {
    id: activityId,
    node_id: `PSH_${activityId}`,
    before,
    after,
    ref: refOf("main"),
    timestamp: `2024-05-01T${time}Z`,
    activity_type: "push",
    actor: { login: "dev", id: 1, type: "User" },
    ...over,
  };
}

/** What the adapter makes of `activity(before, after, time)`. */
const update = (
  before: string,
  after: string,
  time: string,
  kind: HostRefUpdate["kind"] = "push",
): HostRefUpdate => ({ before, after, at: `2024-05-01T${time}Z`, kind });

/** `count` activities, each one second older than the one before it. */
const fill = (count: number): Record<string, unknown>[] =>
  Array.from({ length: count }, (_, i) =>
    activity(
      A,
      B,
      `09:${String(59 - Math.floor(i / 60)).padStart(2, "0")}:${String(59 - (i % 60)).padStart(2, "0")}`,
    ),
  );

// eslint-disable-next-line no-unused-vars
type Link = (root: string, other: string) => string;

/**
 * A next link as GitHub writes it for this list: the list by the id of the
 * repository, and the cursor, written as it stands in the address, in
 * `after`.
 */
const next =
  (cursor: string, branch = "main"): Link =>
  (root) =>
    `<${root}/repositories/4242/activity?ref=${encodeURIComponent(refOf(branch))}&per_page=100&after=${cursor}>; rel="next"`;

interface PageOf {
  /** The cursor this page is asked for with; the first page has none. */
  cursor?: string;
  /** The body: a list of activities, or anything else. */
  json: unknown;
  /** The `Link` header, from the root of the stub and the root of another origin. */
  link?: Link;
}

interface ActivityRow {
  /** The branch the pull request targets; `main` when left out. */
  branch?: string;
  pages: PageOf[];
  /** Answer `chain` pages of one activity each, page n with cursor `c<n>`, every page but the last with a next link. */
  chain?: number;
  expect: { updates: HostRefUpdate[] } | { count: number } | { error: string };
  /** The cursors of the requests the host gets, in order: `null` for the first page. */
  asked: (string | null)[];
}

const cursorsTo = (n: number): (string | null)[] =>
  Array.from({ length: n }, (_, i) => (i === 0 ? null : `c${i + 1}`));

/** Runs a row: the pull request, the pages, the call, and the requests that were made. */
async function run(row: ActivityRow): Promise<void> {
  const branch = row.branch ?? "main";
  stub.on(PULL_PATH, {
    json: pullJson({
      base: { ref: branch, sha: BASE, repo: { full_name: REPOSITORY } },
    }),
  });
  const pages: PageOf[] = [...row.pages];
  if (row.chain !== undefined) {
    for (let n = 1; n <= row.chain; n += 1) {
      pages.push({
        ...(n === 1 ? {} : { cursor: `c${n}` }),
        json: [activity(A, B, "09:00:00")],
        ...(n < row.chain ? { link: next(`c${n + 1}`) } : {}),
      });
    }
  }
  for (const page of pages) {
    stub.on(pageOf(branch, page.cursor ?? null), {
      json: page.json,
      headers:
        page.link === undefined
          ? {}
          : { link: page.link(stub.url, foreign.url) },
    });
  }
  foreign.on(ACTIVITY, { json: [activity(C, D, "09:00:00")] });
  const call = hostAt(stub).targetRefUpdates();
  if ("error" in row.expect) {
    expect((await failing(call)).message).toBe(
      `github: GET ${ACTIVITY} answered 200 (${row.expect.error})`,
    );
  } else {
    const updates = await giving(call);
    if ("updates" in row.expect) expect(updates).toEqual(row.expect.updates);
    else expect(updates).toHaveLength(row.expect.count);
  }
  expect(stub.hitsOf(ACTIVITY).map((hit) => hit.url)).toEqual(
    row.asked.map((cursor) => pageOf(branch, cursor)),
  );
  expect(foreign.hits).toEqual([]);
}

describe("targetRefUpdates: the record of the target branch", () => {
  it("maps every activity to an update, the newest first, and reads nothing else of it", async () => {
    await run({
      pages: [
        {
          json: [
            activity(C, D, "10:40:00", { activity_type: "pr_merge" }),
            activity(B, C, "10:20:00"),
            activity(NONE, B, "09:00:00", { activity_type: "branch_creation" }),
          ],
        },
      ],
      expect: {
        updates: [
          update(C, D, "10:40:00", "pr_merge"),
          update(B, C, "10:20:00"),
          update(NONE, B, "09:00:00", "branch_creation"),
        ],
      },
      asked: [null],
    });
  });

  it("asks for the branch the pull request targets, as a full ref name, and reads the pull request once", async () => {
    await run({
      branch: "release/1.0",
      pages: [
        { json: [activity(A, B, "09:00:00", { ref: refOf("release/1.0") })] },
      ],
      expect: { updates: [update(A, B, "09:00:00")] },
      asked: [null],
    });
    expect(stub.hits.map((hit) => hit.url)).toEqual([
      PULL_PATH,
      `${ACTIVITY}?ref=refs%2Fheads%2Frelease%2F1.0&per_page=100`,
    ]);
    expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
  });

  it("one adapter reads the pull request once for the pull request and the record", async () => {
    stub.on(PULL_PATH, { json: pullJson() });
    stub.on(pageOf("main", null), { json: [activity(A, B, "09:00:00")] });
    const host = hostAt(stub);
    await giving(host.pullRequest());
    await giving(host.targetRefUpdates());
    await giving(host.targetRefUpdates());
    expect(stub.hitsOf(PULL_PATH)).toHaveLength(1);
    // The record is asked for on every call.
    expect(stub.hitsOf(ACTIVITY)).toHaveLength(2);
  });

  it("an empty record is a record", async () => {
    await run({
      pages: [{ json: [] }],
      expect: { updates: [] },
      asked: [null],
    });
  });

  it.each(REF_UPDATE_KINDS.map((kind) => [kind] as const))(
    "the kind %s is handed on as it is",
    async (kind) => {
      await run({
        pages: [
          { json: [activity(A, B, "09:00:00", { activity_type: kind })] },
        ],
        expect: { updates: [update(A, B, "09:00:00", kind)] },
        asked: [null],
      });
    },
  );

  it("an id of 64 digits is a commit id, and the id of no commit is handed on as it is", async () => {
    const long = "c".repeat(64);
    await run({
      pages: [
        {
          json: [
            activity(long, NONE, "10:00:00", {
              activity_type: "branch_deletion",
            }),
          ],
        },
      ],
      expect: { updates: [update(long, NONE, "10:00:00", "branch_deletion")] },
      asked: [null],
    });
  });

  it("the text of an activity that is no fact of the update is not read: an actor is not needed", async () => {
    await run({
      pages: [{ json: [activity(A, B, "09:00:00", { actor: null })] }],
      expect: { updates: [update(A, B, "09:00:00")] },
      asked: [null],
    });
  });

  it("follows the cursor of the next link, page after page, and asks for every page at its own path", async () => {
    await run({
      pages: [
        { json: [activity(C, D, "10:40:00")], link: next(CURSOR) },
        {
          cursor: CURSOR,
          json: [activity(B, C, "10:20:00")],
          link: next("abc_DEF-123"),
        },
        { cursor: "abc_DEF-123", json: [activity(A, B, "09:00:00")] },
      ],
      expect: {
        updates: [
          update(C, D, "10:40:00"),
          update(B, C, "10:20:00"),
          update(A, B, "09:00:00"),
        ],
      },
      asked: [null, CURSOR, "abc_DEF-123"],
    });
  });

  it("a next link that names the list by the name of the repository is followed too", async () => {
    await run({
      pages: [
        {
          json: [activity(B, C, "10:20:00")],
          link: (root) =>
            `<${root}${ACTIVITY}?ref=refs%2Fheads%2Fmain&after=c2>; rel="next"`,
        },
        { cursor: "c2", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { count: 2 },
      asked: [null, "c2"],
    });
  });

  it.each([[401], [403], [404], [500], [503]])(
    "a host that answers %i throws: the record is never guessed",
    async (status) => {
      stub.on(PULL_PATH, { json: pullJson() });
      stub.on(ACTIVITY, { status, json: { message: "Not Found" } });
      const error = await failing(hostAt(stub).targetRefUpdates());
      expect(error.message).toBe(`github: GET ${ACTIVITY} answered ${status}`);
      expect(stub.hitsOf(ACTIVITY)).toHaveLength(1);
    },
  );

  it("a failure on a later page throws: no shortened record is handed on", async () => {
    stub.on(PULL_PATH, { json: pullJson() });
    stub.on(pageOf("main", null), {
      json: [activity(B, C, "10:20:00")],
      headers: { link: next("c2")(stub.url, foreign.url) },
    });
    stub.on(pageOf("main", "c2"), { status: 502, json: {} });
    const error = await failing(hostAt(stub).targetRefUpdates());
    expect(error.message).toBe(`github: GET ${ACTIVITY} answered 502`);
  });

  it("a pull request that cannot be read throws before the record is asked for", async () => {
    stub.on(PULL_PATH, { status: 404, json: { message: "Not Found" } });
    stub.on(ACTIVITY, { json: [activity(A, B, "09:00:00")] });
    const error = await failing(hostAt(stub).targetRefUpdates());
    expect(error.message).toBe(`github: GET ${PULL_PATH} answered 404`);
    expect(stub.hitsOf(ACTIVITY)).toEqual([]);
  });

  it.each([
    ["no ref", { ref: undefined }],
    ["a ref that is null", { ref: null }],
    ["the short name of the branch", { ref: "main" }],
    ["a tag of that name", { ref: "refs/tags/main" }],
    ["a ref with something after it", { ref: "refs/heads/main2" }],
  ])("an activity with %s is an update of another ref", async (_what, over) => {
    await run({
      pages: [{ json: [activity(A, B, "09:00:00", over)] }],
      expect: { error: "an update of another ref" },
      asked: [null],
    });
  });

  it.each([
    ["no before", { before: undefined }],
    ["a before that is null", { before: null }],
    ["a short before", { before: A.slice(0, 12) }],
    ["an upper-case before", { before: "A".repeat(40) }],
    ["no after", { after: undefined }],
    ["an after that is a branch name", { after: "main" }],
    ["an after of 41 digits", { after: `${A}1` }],
  ])("an activity with %s has no commit", async (_what, over) => {
    await run({
      pages: [{ json: [activity(A, B, "09:00:00", over)] }],
      expect: { error: "an update has no commit" },
      asked: [null],
    });
  });

  it.each([
    ["no timestamp", { timestamp: undefined }],
    ["a timestamp that is null", { timestamp: null }],
    ["a timestamp as number", { timestamp: 1714554000 }],
    ["a timestamp without a zone", { timestamp: "2024-05-01T09:00:00" }],
    ["a date alone", { timestamp: "2024-05-01" }],
    ["31 February", { timestamp: "2024-02-31T09:00:00Z" }],
    ["the hour 24", { timestamp: "2024-05-01T24:00:00Z" }],
  ])("an activity with %s has no time", async (_what, over) => {
    await run({
      pages: [{ json: [activity(A, B, "09:00:00", over)] }],
      expect: { error: "an update has no time" },
      asked: [null],
    });
  });

  it.each([
    ["no type", { activity_type: undefined }],
    ["a type the adapter does not know", { activity_type: "tag_creation" }],
    ["a type from the prototype", { activity_type: "toString" }],
    ["a type that is a list", { activity_type: ["push"] }],
    ["an empty type", { activity_type: "" }],
  ])("an activity with %s is of an unknown kind", async (_what, over) => {
    await run({
      pages: [{ json: [activity(A, B, "09:00:00", over)] }],
      expect: { error: "an update of an unknown kind" },
      asked: [null],
    });
  });

  it.each([
    ["null", null],
    ["a text", "push"],
    ["a list", [activity(A, B, "09:00:00")]],
    ["a number", 7],
  ])("an entry that is %s is no update", async (_what, entry) => {
    await run({
      pages: [{ json: [activity(B, C, "10:00:00"), entry] }],
      expect: { error: "an update is no object" },
      asked: [null],
    });
  });

  it.each([
    ["an object", { message: "ok" }],
    ["null", null],
    ["a text", "[]"],
  ])("a body that is %s is no list", async (_what, json) => {
    await run({
      pages: [{ json }],
      expect: { error: "no list" },
      asked: [null],
    });
  });
});

describe("targetRefUpdates: the cursor of a next link", () => {
  it.each(["A", "z", "0", "9", "_", "-", "="])(
    "a cursor may hold %j",
    async (char) => {
      const cursor = `ab${char}cd`;
      await run({
        pages: [
          {
            json: [activity(B, C, "10:20:00")],
            link: next(encodeURIComponent(cursor)),
          },
          { cursor, json: [activity(A, B, "09:00:00")] },
        ],
        expect: { count: 2 },
        asked: [null, cursor],
      });
    },
  );

  it("a cursor with padding is sent on as one value, its sign written as an escape", async () => {
    await run({
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("YWJj%3D%3D") },
        { cursor: "YWJj==", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { count: 2 },
      asked: [null, "YWJj=="],
    });
    expect(stub.hitsOf(ACTIVITY)[1]!.url).toBe(
      `${ACTIVITY}?ref=refs%2Fheads%2Fmain&per_page=100&after=YWJj%3D%3D`,
    );
  });

  // What a cursor may not hold, one test each: nothing but the cursor is
  // taken from a header, so no character of it may start another parameter,
  // another path or another address.
  it.each([
    // The sign that pads a cursor is the one character of the list a cursor holds.
    ...FORBIDDEN_CHARACTERS.filter((char) => char !== "="),
    "+",
    "/",
    ".",
    "\n",
    "\u0000",
  ])(
    "a cursor with %j in it is no cursor, and no further page is asked for",
    async (char) => {
      for (const cursor of [`ab${char}cd`, `${char}abcd`, `abcd${char}`]) {
        stub.reset();
        await run({
          pages: [
            {
              json: [activity(B, C, "10:20:00")],
              link: next(encodeURIComponent(cursor)),
            },
          ],
          expect: { error: "next link names no cursor" },
          asked: [null],
        });
      }
    },
  );

  it("a plus in the address of a next link is a space, which no cursor holds", async () => {
    await run({
      pages: [{ json: [activity(B, C, "10:20:00")], link: next("ab+cd") }],
      expect: { error: "next link names no cursor" },
      asked: [null],
    });
  });
});

/**
 * Every conjunct of reading the record: the cursor of a next link, the
 * pages of a list paged by cursor, and the entries of the record. One row
 * each; the row of an id fails when the change of that id in
 * `conjunct-mutants.ts` is made to the source.
 */
const CONJUNCTS: {
  id: string;
  function: string;
  conjunct: string;
  row: ActivityRow;
}[] = [
  {
    id: "C-CUR-01",
    function: "nextCursor",
    conjunct: "the Link header that is read is the one of the answer",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("c2") },
        { cursor: "c2", json: [activity(A, B, "09:00:00")] },
      ],
      expect: {
        updates: [update(B, C, "10:20:00"), update(A, B, "09:00:00")],
      },
      asked: [null, "c2"],
    },
  },
  {
    id: "C-CUR-02",
    function: "nextCursor",
    conjunct: "a next link is compared with the list that was asked for",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("c2") },
        { cursor: "c2", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { count: 2 },
      asked: [null, "c2"],
    },
  },
  {
    id: "C-CUR-03",
    function: "nextCursor",
    conjunct: "without a next link there is no cursor and no further page",
    row: {
      pages: [
        {
          json: [activity(A, B, "09:00:00")],
          link: (root) => `<${root}${ACTIVITY}?after=c0>; rel="prev"`,
        },
      ],
      expect: { updates: [update(A, B, "09:00:00")] },
      asked: [null],
    },
  },
  {
    id: "C-CUR-04",
    function: "nextCursor",
    conjunct: "a next link with two cursors names none",
    row: {
      pages: [
        {
          json: [activity(B, C, "10:20:00")],
          link: (root) => `<${root}${ACTIVITY}?after=c2&after=c3>; rel="next"`,
        },
        { cursor: "c2", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { error: "next link names no cursor" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-05",
    function: "nextCursor",
    conjunct: "a cursor has the form of a cursor",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("a%20b") },
        { cursor: "a b", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { error: "next link names no cursor" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-06",
    function: "nextCursor",
    conjunct:
      "a next link without a cursor names none: a page number is no cursor",
    row: {
      pages: [
        {
          json: [activity(B, C, "10:20:00")],
          link: (root) => `<${root}${ACTIVITY}?page=2>; rel="next"`,
        },
      ],
      expect: { error: "next link names no cursor" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-07",
    function: "CURSOR_RE",
    conjunct: "a cursor is checked from its first character",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("%26abc") },
        { cursor: "&abc", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { error: "next link names no cursor" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-08",
    function: "CURSOR_RE",
    conjunct: "a cursor is checked to its last character",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("abc%26") },
        { cursor: "abc&", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { error: "next link names no cursor" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-09",
    function: "CURSOR_RE",
    conjunct: "an empty cursor is no cursor",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("") },
        { cursor: "", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { error: "next link names no cursor" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-10",
    function: "cursorList",
    conjunct: "every page counts once against the cap",
    row: {
      pages: [],
      chain: GITHUB_MAX_PAGES,
      expect: { count: GITHUB_MAX_PAGES },
      asked: cursorsTo(GITHUB_MAX_PAGES),
    },
  },
  {
    id: "C-CUR-11",
    function: "cursorList",
    conjunct: "a further page is asked for with the cursor",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("c2") },
        { cursor: "c2", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { count: 2 },
      asked: [null, "c2"],
    },
  },
  {
    id: "C-CUR-12",
    function: "cursorList",
    conjunct: "the list is asked for at its own path",
    row: {
      pages: [{ json: [activity(A, B, "09:00:00")] }],
      expect: { count: 1 },
      asked: [null],
    },
  },
  {
    id: "C-CUR-13",
    function: "cursorList",
    conjunct: "the list is asked for with its query",
    row: {
      pages: [{ json: [activity(A, B, "09:00:00")] }],
      expect: { count: 1 },
      asked: [null],
    },
  },
  {
    id: "C-CUR-14",
    function: "cursorList",
    conjunct: "a body that is no list is an error, not an empty record",
    row: {
      pages: [{ json: { message: "ok" } }],
      expect: { error: "no list" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-15",
    function: "cursorList",
    conjunct: "every entry of a page is taken, not only the first",
    row: {
      pages: [
        {
          json: [
            activity(C, D, "10:40:00"),
            activity(B, C, "10:20:00"),
            activity(A, B, "09:00:00"),
          ],
        },
      ],
      expect: { count: 3 },
      asked: [null],
    },
  },
  {
    id: "C-CUR-16",
    function: "cursorList",
    conjunct: "every entry of a page is taken, not only the last",
    row: {
      pages: [
        {
          json: [
            activity(C, D, "10:40:00"),
            activity(B, C, "10:20:00"),
            activity(A, B, "09:00:00"),
          ],
        },
      ],
      expect: { count: 3 },
      asked: [null],
    },
  },
  {
    id: "C-CUR-17",
    function: "cursorList",
    conjunct: "the entries keep the order of the host",
    row: {
      pages: [
        {
          json: [activity(B, C, "10:20:00"), activity(A, B, "09:00:00")],
        },
      ],
      expect: {
        updates: [update(B, C, "10:20:00"), update(A, B, "09:00:00")],
      },
      asked: [null],
    },
  },
  {
    id: "C-CUR-18",
    function: "cursorList",
    conjunct: "the next link of the answer decides whether a page follows",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("c2") },
        { cursor: "c2", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { count: 2 },
      asked: [null, "c2"],
    },
  },
  {
    id: "C-CUR-19",
    function: "cursorList",
    conjunct:
      "the next link is compared with the list, not with the repository",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("c2") },
        { cursor: "c2", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { count: 2 },
      asked: [null, "c2"],
    },
  },
  {
    id: "C-CUR-20",
    function: "cursorList",
    conjunct: "a page with a next link is never the last, whichever page it is",
    row: {
      pages: [],
      chain: 3,
      expect: { count: 3 },
      asked: cursorsTo(3),
    },
  },
  {
    id: "C-CUR-21",
    function: "cursorList",
    conjunct: "a full page without a next link is not taken for the end",
    row: {
      pages: [{ json: fill(GITHUB_PAGE_SIZE) }],
      expect: { error: "a full page without a next link" },
      asked: [null],
    },
  },
  {
    id: "C-CUR-22",
    function: "cursorList",
    conjunct: "a page one entry short of full, without a next link, is the end",
    row: {
      pages: [{ json: fill(GITHUB_PAGE_SIZE - 1) }],
      expect: { count: GITHUB_PAGE_SIZE - 1 },
      asked: [null],
    },
  },
  {
    id: "C-CUR-23",
    function: "cursorList",
    conjunct: "a record of exactly the cap of pages is read",
    row: {
      pages: [],
      chain: GITHUB_MAX_PAGES,
      expect: { count: GITHUB_MAX_PAGES },
      asked: cursorsTo(GITHUB_MAX_PAGES),
    },
  },
  {
    id: "C-CUR-24",
    function: "cursorList",
    conjunct:
      "a record of more pages than the cap is an error, never a shortened record",
    row: {
      pages: [],
      chain: GITHUB_MAX_PAGES + 1,
      expect: { error: "more pages than the page cap" },
      asked: cursorsTo(GITHUB_MAX_PAGES),
    },
  },
  {
    id: "C-CUR-25",
    function: "cursorList",
    conjunct: "the cursor is written into the address as one value",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00")], link: next("YWJj%3D") },
        { cursor: "YWJj=", json: [activity(A, B, "09:00:00")] },
      ],
      expect: { count: 2 },
      asked: [null, "YWJj="],
    },
  },
  {
    id: "C-ACT-01",
    function: "targetRefUpdates",
    conjunct: "the branch is the one the pull request targets",
    row: {
      branch: "release",
      pages: [
        { json: [activity(A, B, "09:00:00", { ref: refOf("release") })] },
      ],
      expect: { updates: [update(A, B, "09:00:00")] },
      asked: [null],
    },
  },
  {
    id: "C-ACT-02",
    function: "targetRefUpdates",
    conjunct: "the record is the list of activities of the repository",
    row: {
      pages: [{ json: [activity(A, B, "09:00:00")] }],
      expect: { count: 1 },
      asked: [null],
    },
  },
  {
    id: "C-ACT-03",
    function: "targetRefUpdates",
    conjunct: "the name of the ref is written into the address as one value",
    row: {
      branch: "release/1.0+x",
      pages: [
        { json: [activity(A, B, "09:00:00", { ref: refOf("release/1.0+x") })] },
      ],
      expect: { count: 1 },
      asked: [null],
    },
  },
  {
    id: "C-ACT-04",
    function: "targetRefUpdates",
    conjunct: "the host is asked for the one ref",
    row: {
      pages: [{ json: [activity(A, B, "09:00:00")] }],
      expect: { count: 1 },
      asked: [null],
    },
  },
  {
    id: "C-ACT-05",
    function: "targetRefUpdates",
    conjunct: "every activity becomes an update, not only the first",
    row: {
      pages: [
        {
          json: [
            activity(C, D, "10:40:00"),
            activity(B, C, "10:20:00"),
            activity(A, B, "09:00:00"),
          ],
        },
      ],
      expect: { count: 3 },
      asked: [null],
    },
  },
  {
    id: "C-ACT-06",
    function: "targetRefUpdates",
    conjunct: "every activity becomes an update, not only the last",
    row: {
      pages: [
        {
          json: [
            activity(C, D, "10:40:00"),
            activity(B, C, "10:20:00"),
            activity(A, B, "09:00:00"),
          ],
        },
      ],
      expect: { count: 3 },
      asked: [null],
    },
  },
  {
    id: "C-ACT-07",
    function: "targetRefUpdates",
    conjunct: "an activity between the first and the last is read like them",
    row: {
      pages: [
        {
          json: [
            activity(C, D, "10:40:00"),
            activity(B, "main", "10:20:00"),
            activity(A, B, "09:00:00"),
          ],
        },
      ],
      expect: { error: "an update has no commit" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-08",
    function: "targetRefUpdates",
    conjunct: "an entry that is no object is an error, never dropped",
    row: {
      pages: [
        {
          json: [
            activity(B, C, "10:20:00"),
            "push",
            activity(A, B, "09:00:00"),
          ],
        },
      ],
      expect: { error: "an update is no object" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-09",
    function: "targetRefUpdates",
    conjunct: "an activity of another branch is an error",
    row: {
      pages: [
        {
          json: [
            activity(B, C, "10:20:00"),
            activity(A, B, "09:00:00", { ref: refOf("feature") }),
          ],
        },
      ],
      expect: { error: "an update of another ref" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-10",
    function: "targetRefUpdates",
    conjunct: "the ref of an activity is compared with its case",
    row: {
      pages: [{ json: [activity(A, B, "09:00:00", { ref: refOf("Main") })] }],
      expect: { error: "an update of another ref" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-11",
    function: "targetRefUpdates",
    conjunct: "the commit before is a full commit id",
    row: {
      pages: [{ json: [activity(A.slice(0, 12), B, "09:00:00")] }],
      expect: { error: "an update has no commit" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-12",
    function: "targetRefUpdates",
    conjunct: "the commit after is a full commit id",
    row: {
      pages: [{ json: [activity(A, "main", "09:00:00")] }],
      expect: { error: "an update has no commit" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-13",
    function: "targetRefUpdates",
    conjunct: "the time names an instant that exists",
    row: {
      pages: [
        {
          json: [
            activity(A, B, "09:00:00", { timestamp: "2024-02-31T09:00:00Z" }),
          ],
        },
      ],
      expect: { error: "an update has no time" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-14",
    function: "targetRefUpdates",
    conjunct: "the time is a text, not a value that only reads as one",
    row: {
      pages: [
        {
          json: [
            activity(A, B, "09:00:00", { timestamp: ["2024-05-01T09:00:00Z"] }),
          ],
        },
      ],
      expect: { error: "an update has no time" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-15",
    function: "targetRefUpdates",
    conjunct: "an activity of a kind the adapter does not know is an error",
    row: {
      pages: [
        {
          json: [activity(A, B, "09:00:00", { activity_type: "tag_creation" })],
        },
      ],
      expect: { error: "an update of an unknown kind" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-16",
    function: "targetRefUpdates",
    conjunct: "the kind is compared with its case",
    row: {
      pages: [
        { json: [activity(A, B, "09:00:00", { activity_type: "PUSH" })] },
      ],
      expect: { error: "an update of an unknown kind" },
      asked: [null],
    },
  },
  {
    id: "C-ACT-17",
    function: "targetRefUpdates",
    conjunct: "the updates keep the order of the host",
    row: {
      pages: [
        { json: [activity(B, C, "10:20:00"), activity(A, B, "09:00:00")] },
      ],
      expect: {
        updates: [update(B, C, "10:20:00"), update(A, B, "09:00:00")],
      },
      asked: [null],
    },
  },
  {
    id: "C-ACT-18",
    function: "targetRefUpdates",
    conjunct: "before is the commit the host names as before",
    row: {
      pages: [{ json: [activity(A, B, "09:00:00")] }],
      expect: { updates: [update(A, B, "09:00:00")] },
      asked: [null],
    },
  },
  {
    id: "C-ACT-19",
    function: "targetRefUpdates",
    conjunct: "after is the commit the host names as after",
    row: {
      pages: [{ json: [activity(A, B, "09:00:00")] }],
      expect: { updates: [update(A, B, "09:00:00")] },
      asked: [null],
    },
  },
  {
    id: "C-ACT-20",
    function: "targetRefUpdates",
    conjunct:
      "the time is the timestamp of the activity, not another time it carries",
    row: {
      pages: [
        {
          json: [
            activity(A, B, "09:00:00", { created_at: "2024-05-01T08:00:00Z" }),
          ],
        },
      ],
      expect: { updates: [update(A, B, "09:00:00")] },
      asked: [null],
    },
  },
];

describe("CONJUNCTS: reading the record of the target branch", () => {
  it("the table and the list of changes name the same conjuncts, each once", () => {
    const ids = CONJUNCTS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(conjunctIds("github-activity"));
  });

  it.each(
    CONJUNCTS.map((entry) => [entry.id, entry.conjunct, entry.row] as const),
  )("%s: %s", async (_id, _conjunct, row) => {
    await run(row);
  });
});
