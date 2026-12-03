import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertNoToken, intakeGithub } from "../src/adapters/github.js";
import { readOnlyFetch } from "../src/adapters/github-read.js";
import { IntakeError } from "../src/intake/index.js";
import type { SourceMeta } from "../src/intake/index.js";
import { Stub } from "./host/stub.js";

const execFileAsync = promisify(execFile);

/** No helper that runs git or the CLI may hang the suite. */
const HELPER_TIMEOUT_MS = 30_000;

/** The suite waits on git and on a refused request; the 5 s default is below that. */
vi.setConfig({ testTimeout: 60_000 });

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/** A token of the suite: no pattern of the secret scan matches it. */
const TOKEN = "unit-test-token-SENTINEL-2f6c81";
const REPO = "acme/widgets";
const ISSUE_PATH = "/repos/acme/widgets/issues/5";
const COMMENTS_PATH = `${ISSUE_PATH}/comments`;

const fixtureAt = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/intake-github/${name}`, import.meta.url));

/** A recorded response of the GitHub REST API, as `test/fixtures/intake-github` holds it. */
function fixture(name: string): any {
  return JSON.parse(fs.readFileSync(fixtureAt(name), "utf8"));
}

const sha256 = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

/**
 * A `fetch` of the fixtures. No test talks to the real API: every route is a
 * recorded response shape, and every request that leaves is recorded, so a
 * test can read its method and its headers.
 */
interface FakeReply {
  status?: number;
  json?: unknown;
  /** The body as text; `body` wins over `json`. */
  body?: string;
  headers?: Record<string, string>;
  /** Thrown instead of answered. */
  error?: unknown;
}

type FakeRoute =
  | FakeReply
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  | ((url: URL) => FakeReply);

interface FakeFetch {
  readonly fetch: typeof globalThis.fetch;
  /** Every request that came through, in order. */
  readonly calls: {
    url: string;
    method: string;
    headers: Record<string, string>;
  }[];
}

function fakeFetch(routes: Record<string, FakeRoute>): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  const send = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input));
    calls.push({
      url: `${url.pathname}${url.search}`,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const route = routes[url.pathname];
    if (route === undefined) {
      throw new Error(`the fake fetch holds no route for ${url.pathname}`);
    }
    const reply = typeof route === "function" ? route(url) : route;
    if (reply.error !== undefined) throw reply.error;
    const body =
      reply.body ??
      (reply.json === undefined ? "" : JSON.stringify(reply.json));
    return new Response(body, {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  };
  return { fetch: send as typeof globalThis.fetch, calls };
}

/** The routes of the fixture issue with `comments` comments. */
function okRoutes(comments: unknown[] = []): Record<string, FakeRoute> {
  return {
    [ISSUE_PATH]: { json: fixture("issue.json") },
    [COMMENTS_PATH]: { json: comments },
  };
}

/** One page of the comment list as the host gives it: 100 entries and a next link. */
function fullPage(page: number): FakeReply {
  const one = fixture("comment.json");
  const items = Array.from({ length: 100 }, (_, i) => ({
    ...one,
    id: 30000 + page * 100 + i,
  }));
  return {
    json: items,
    headers: {
      link: `<https://api.github.com${COMMENTS_PATH}?per_page=100&page=${page + 1}>; rel="next"`,
    },
  };
}

// The repository the runs write into: a working tree with a bare origin, made
// once for the suite; every run of every test gets its own spec ID.
interface Fixture {
  root: string;
  repo: string;
  remoteHead: string;
}

const created: string[] = [];
let repoReady: Promise<Fixture> | null = null;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: HELPER_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  return stdout;
}

function repoFixture(): Promise<Fixture> {
  repoReady ??= (async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-intake-gh-"));
    created.push(root);
    const repo = path.join(root, "repo");
    const remote = path.join(root, "remote.git");
    fs.mkdirSync(repo);
    fs.mkdirSync(remote);
    await git(repo, "-c", "init.defaultBranch=main", "init", "-q");
    await git(repo, "config", "user.email", "t@example.com");
    await git(repo, "config", "user.name", "t");
    fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
    await git(repo, "add", "base.txt");
    await git(repo, "commit", "-qm", "base");
    await git(remote, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
    await git(repo, "remote", "add", "origin", remote);
    await git(repo, "push", "-q", "origin", "HEAD:main");
    return {
      root,
      repo,
      remoteHead: (await git(repo, "rev-parse", "HEAD")).trim(),
    };
  })();
  return repoReady;
}

/** A directory that is no git repository: enough for a refusal named before any git call. */
function plainDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "spec-gate-intake-gh-plain-"),
  );
  created.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const sourceDir = (repo: string, id: string): string =>
  path.join(repo, "specs", id, "source");

function readMeta(repo: string, id: string): SourceMeta {
  return JSON.parse(
    fs.readFileSync(path.join(sourceDir(repo, id), "meta.json"), "utf8"),
  ) as SourceMeta;
}

function readTicket(repo: string, id: string): string {
  return fs.readFileSync(path.join(sourceDir(repo, id), "ticket.md"), "utf8");
}

/** The ticket an issue and its comments compose: the format docs/formats.md describes. */
function expectedTicket(issue: any, comments: unknown[]): string {
  const block = (name: string, text: unknown): string =>
    `# ${name}\n\n${String(text ?? "").replace(/\s+$/, "")}\n`;
  return [
    block("body", issue.body),
    ...comments.map((c, i) =>
      block(`comment-${i + 1}`, (c as { body?: unknown }).body),
    ),
  ].join("\n");
}

/** One run of the adapter against `dir`, with the fixtures behind the seam. */
function run(
  dir: string,
  f: FakeFetch,
  over: Record<string, unknown> = {},
): Promise<{ stdout: string; exitCode: number }> {
  return intakeGithub({
    issue: `${REPO}#5`,
    id: "sg-gh-run",
    repo: dir,
    remote: "origin",
    raw: true,
    env: { GITHUB_TOKEN: TOKEN },
    fetch: f.fetch,
    ...over,
  });
}

/** The error of a run that must refuse. */
async function refusal(call: Promise<unknown>): Promise<IntakeError> {
  try {
    await call;
  } catch (caught) {
    expect(caught).toBeInstanceOf(IntakeError);
    return caught as IntakeError;
  }
  throw new Error("the run did not refuse");
}

/** The refusal of a run against the fixtures, with nothing written behind it. */
async function refused(
  id: string,
  routes: Record<string, FakeRoute>,
  over: Record<string, unknown> = {},
): Promise<IntakeError> {
  const { repo } = await repoFixture();
  const f = fakeFetch(routes);
  const err = await refusal(run(repo, f, { id, ...over }));
  expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
  return err;
}

describe("spec-gate intake github: the source it writes", () => {
  it("writes the body and every comment as a section, with its author", async () => {
    const { repo, remoteHead } = await repoFixture();
    const issue = fixture("issue.json");
    const comments = fixture("comments.json");
    const f = fakeFetch(okRoutes(comments));
    const id = "sg-gh-sections";
    const done = await run(repo, f, { id });
    expect(done).toEqual({ stdout: "", exitCode: 0 });

    const ticket = readTicket(repo, id);
    expect(ticket).toBe(expectedTicket(issue, comments));
    // The headings are the only lines the code writes; the text is the host's.
    expect(ticket.split("\n").filter((l) => l.startsWith("# "))).toEqual([
      "# body",
      "# comment-1",
      "# comment-2",
      "# comment-3",
    ]);

    const meta = readMeta(repo, id);
    expect(Object.keys(meta)).toEqual([
      "adapter",
      "origin",
      "fetched_at",
      "sha256",
      "trust",
      "sections",
      "attachments",
      "raw",
      "lines",
      "base_commit",
      "commands_ref",
    ]);
    expect(meta.adapter).toBe("github");
    expect(meta.origin).toBe("https://github.com/acme/widgets/issues/5");
    expect(meta.trust).toBe("untrusted");
    expect(meta.attachments).toEqual([]);
    expect(meta.raw).toBe(true);
    expect(meta.sha256).toBe(sha256(ticket));
    expect(meta.base_commit).toBe(remoteHead);
    expect(meta.commands_ref).toBe(remoteHead);
    expect(meta.fetched_at).toMatch(
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/,
    );
    expect(meta.sections.map((s) => [s.name, s.author])).toEqual([
      ["body", "dana"],
      ["comment-1", "dana"],
      ["comment-2", "otto"],
      ["comment-3", "Dana"],
    ]);
    // The hash of a section is the hash of its text as the file holds it.
    expect(meta.sections.map((s) => s.sha256)).toEqual(
      [issue.body, ...comments.map((c: any) => c.body)]
        .map((t: unknown) => `${String(t ?? "").replace(/\s+$/, "")}\n`)
        .map((t: string) => sha256(t)),
    );
    expect(meta.lines.length).toBeGreaterThan(0);
    expect(meta.lines.every((l) => /^L[0-9]+-[0-9a-f]{12}$/.test(l.id))).toBe(
      true,
    );
  });

  it("marks a comment of another author and no comment of the issue author", async () => {
    const { repo } = await repoFixture();
    const f = fakeFetch(okRoutes(fixture("comments.json")));
    const id = "sg-gh-divergence";
    await run(repo, f, { id });
    const meta = readMeta(repo, id);
    expect(meta.sections.map((s) => s.divergence)).toEqual([
      undefined,
      // The author of the issue speaks again: no divergence.
      undefined,
      // Someone else speaks: a divergence no one in the source owns.
      "no-living-owner",
      // The same login in another ASCII case is the same author.
      undefined,
    ]);
    // The field is only present when it says something, and it is the last key.
    expect(Object.keys(meta.sections[1]!)).toEqual([
      "name",
      "author",
      "sha256",
    ]);
    expect(Object.keys(meta.sections[2]!)).toEqual([
      "name",
      "author",
      "sha256",
      "divergence",
    ]);
    expect(readTicket(repo, id)).toContain("Would you drop the reload test");
  });

  it("keeps an issue with no body and no comments to its body section", async () => {
    const { repo } = await repoFixture();
    const issue = fixture("issue-empty-body.json");
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    const id = "sg-gh-empty";
    await run(repo, f, { id });
    const ticket = readTicket(repo, id);
    expect(ticket).toBe("# body\n\n\n");
    const meta = readMeta(repo, id);
    expect(meta.sections.map((s) => [s.name, s.author, s.divergence])).toEqual([
      ["body", "dana", undefined],
    ]);
    expect(meta.sha256).toBe(sha256(ticket));
  });

  it("reads a list of comments page by page at its own path", async () => {
    const { repo } = await repoFixture();
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: (url) =>
        Number(url.searchParams.get("page")) < 3
          ? fullPage(Number(url.searchParams.get("page")))
          : { json: structuredClone(fixture("comments.json")) },
    });
    const id = "sg-gh-pages";
    await run(repo, f, { id });
    expect(
      f.calls.filter((c) => c.url.startsWith(COMMENTS_PATH)).map((c) => c.url),
    ).toEqual([
      `${COMMENTS_PATH}?per_page=100&page=1`,
      `${COMMENTS_PATH}?per_page=100&page=2`,
      `${COMMENTS_PATH}?per_page=100&page=3`,
    ]);
    // The body, two pages of 100, and the three comments of the last page.
    expect(readMeta(repo, id).sections).toHaveLength(204);
  });

  it("withholds ticket.md and records raw: false with --no-raw", async () => {
    const { repo } = await repoFixture();
    const comments = fixture("comments.json");
    const f = fakeFetch(okRoutes(comments));
    const id = "sg-gh-noraw";
    await run(repo, f, { id, raw: false });
    expect(fs.existsSync(path.join(sourceDir(repo, id), "ticket.md"))).toBe(
      false,
    );
    const meta = readMeta(repo, id);
    expect(meta.raw).toBe(false);
    // The hash and the line references are recorded either way.
    expect(meta.sha256).toBe(
      sha256(expectedTicket(fixture("issue.json"), comments)),
    );
    expect(meta.lines.length).toBeGreaterThan(0);
  });

  it("keeps a body that is only white space to one empty section", async () => {
    const { repo } = await repoFixture();
    const issue = structuredClone(fixture("issue.json"));
    issue.body = "   \n\n  \n";
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    const id = "sg-gh-blank";
    await run(repo, f, { id });
    expect(readTicket(repo, id)).toBe("# body\n\n\n");
  });
});

describe("spec-gate intake github: read-only, whatever comes back", () => {
  it("issues GET and nothing else", async () => {
    const { repo } = await repoFixture();
    const f = fakeFetch(okRoutes(fixture("comments.json")));
    await run(repo, f, { id: "sg-gh-methods" });
    expect(f.calls.length).toBeGreaterThan(1);
    expect([...new Set(f.calls.map((c) => c.method))]).toEqual(["GET"]);
  });

  it("refuses a method that is not GET and sends nothing", async () => {
    const sent: (string | undefined)[] = [];
    const inner = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(init?.method);
      return new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;
    const guarded = readOnlyFetch(inner);
    const issue = "https://api.github.com/repos/acme/widgets/issues/5";
    // The guard takes the one spelling the layer itself builds; nothing else
    // leaves, so a write cannot be smuggled in by another spelling either.
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "get"]) {
      expect(() => guarded(issue, { method })).toThrow(
        new RegExp(`a ${method} request is refused`),
      );
    }
    expect(sent).toEqual([]);
    // No method at all is the GET a fetch of no method means.
    await guarded(issue, {});
    await guarded(issue, { method: "GET" });
    expect(sent).toEqual(["GET", "GET"]);
    expect(() =>
      readOnlyFetch(undefined as unknown as typeof globalThis.fetch),
    ).toThrow(/no fetch is available/);
  });

  it("never reaches for the global fetch when a seam is given", async () => {
    const { repo } = await repoFixture();
    const real = globalThis.fetch;
    let reached = 0;
    globalThis.fetch = (async (
      ...args: Parameters<typeof globalThis.fetch>
    ) => {
      reached += 1;
      return real(...args);
    }) as typeof globalThis.fetch;
    try {
      const f = fakeFetch(okRoutes(fixture("comments.json")));
      await run(repo, f, { id: "sg-gh-no-global" });
    } finally {
      globalThis.fetch = real;
    }
    expect(reached).toBe(0);
  });

  it("refuses 401, 403 and 404 of the issue by name", async () => {
    for (const [status, code] of [
      [401, "github-unauthorized"],
      [403, "github-forbidden"],
      [404, "github-not-found"],
    ] as const) {
      const err = await refused(`sg-gh-issue-${status}`, {
        [ISSUE_PATH]: { status, json: { message: "no" } },
        [COMMENTS_PATH]: { json: [] },
      });
      expect(err.code).toBe(code);
      expect(err.message).toBe(
        `${code}: github: GET ${ISSUE_PATH} answered ${status}`,
      );
    }
  });

  it("refuses 401, 403 and 404 of the comment list by name", async () => {
    for (const [status, code] of [
      [401, "github-unauthorized"],
      [403, "github-forbidden"],
      [404, "github-not-found"],
    ] as const) {
      const err = await refused(`sg-gh-comments-${status}`, {
        [ISSUE_PATH]: { json: fixture("issue.json") },
        [COMMENTS_PATH]: { status, json: { message: "no" } },
      });
      expect(err.code).toBe(code);
      expect(err.message).toBe(
        `${code}: github: GET ${COMMENTS_PATH} answered ${status}`,
      );
    }
  });

  it("refuses a redirect and follows nothing", async () => {
    const err = await refused("sg-gh-redirect", {
      [ISSUE_PATH]: {
        status: 302,
        headers: { location: "https://other.example/issues/5" },
        body: "",
      },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(err.code).toBe("github-redirect");
    expect(err.message).toContain("redirect refused");
  });

  it("refuses a body over the size cap", async () => {
    const err = await refused("sg-gh-oversize", {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { body: `{"x":"${"y".repeat(4 * 1024 * 1024 + 10)}"}` },
    });
    expect(err.code).toBe("github-body-too-large");
    expect(err.message).toContain("body over the size cap");
  });

  it("refuses a request that times out", async () => {
    const aborted = new Error("the signal fired");
    aborted.name = "TimeoutError";
    const err = await refused("sg-gh-timeout", {
      [ISSUE_PATH]: { error: aborted },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(err.code).toBe("github-timeout");
    expect(err.message).toContain("timed out");
  });

  it("refuses a rate-limited answer by name and not as a missing permission", async () => {
    for (const status of [403, 429]) {
      const err = await refused(`sg-gh-rate-${status}`, {
        [ISSUE_PATH]: {
          status,
          headers: { "x-ratelimit-remaining": "0" },
          json: { message: "rate limit exceeded" },
        },
        [COMMENTS_PATH]: { json: [] },
      });
      expect(err.code).toBe("github-rate-limited");
      expect(err.message).toContain("rate limited");
    }
  });

  it("refuses a list with more pages than the page cap", async () => {
    const err = await refused("sg-gh-pages-cap", {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: (url) => fullPage(Number(url.searchParams.get("page"))),
    });
    expect(err.code).toBe("github-too-many-pages");
    expect(err.message).toContain("more pages than the page cap");
  });

  it("refuses another status, a lost connection and a body that is no JSON", async () => {
    const fiveHundred = await refused("sg-gh-500", {
      [ISSUE_PATH]: { status: 500, json: { message: "boom" } },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(fiveHundred.code).toBe("github-request-failed");

    const noAnswer = await refused("sg-gh-no-answer", {
      [ISSUE_PATH]: { error: new Error("socket closed") },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(noAnswer.code).toBe("github-request-failed");
    expect(noAnswer.message).toContain("no answer");

    const broken = await refused("sg-gh-broken-json", {
      [ISSUE_PATH]: { body: "{ nope" },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(broken.code).toBe("github-request-failed");
    expect(broken.message).toContain("invalid JSON");
  });

  it("refuses a comment list that is no list", async () => {
    const err = await refused("sg-gh-no-list", {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: { not: "a list" } },
    });
    expect(err.code).toBe("github-request-failed");
    expect(err.message).toContain("not a list");
  });

  it("refuses a next link that leaves the API origin", async () => {
    const err = await refused("sg-gh-bad-link", {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: (url) =>
        Number(url.searchParams.get("page")) === 1
          ? {
              ...fullPage(1),
              headers: {
                link: `<https://other.example${COMMENTS_PATH}?per_page=100&page=2>; rel="next"`,
              },
            }
          : { json: [] },
    });
    expect(err.code).toBe("github-request-failed");
    expect(err.message).toContain("next link leaves the API origin");
  });
});

describe("spec-gate intake github: the token", () => {
  it("never shows the token in a value, an error or a written file", async () => {
    const { repo } = await repoFixture();
    const issue = structuredClone(fixture("issue.json"));
    issue.body = `see the token ${TOKEN} here`;
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    const id = "sg-gh-token-body";
    const err = await refusal(run(repo, f, { id }));
    expect(err.code).toBe("github-request-failed");
    expect(err.message).toContain("body repeats the token");
    expect(err.message).not.toContain(TOKEN);
    expect(err.stack ?? "").not.toContain(TOKEN);
    expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    // The token went nowhere but the Authorization header of the API root.
    expect(f.calls.map((c) => Object.keys(c.headers).sort())).toEqual([
      ["Accept", "Authorization", "User-Agent", "X-GitHub-Api-Version"],
    ]);
    expect(f.calls[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("refuses a repository name that holds the token instead of writing it into meta.json", async () => {
    const { repo } = await repoFixture();
    const pathOf = `/repos/${TOKEN}/widgets/issues/5`;
    const f = fakeFetch({
      [pathOf]: { json: fixture("issue.json") },
      [`${pathOf}/comments`]: { json: [] },
    });
    const id = "sg-gh-token-origin";
    const err = await refusal(
      run(repo, f, { id, issue: `${TOKEN}/widgets#5` }),
    );
    expect(err.code).toBe("token-in-output");
    expect(err.message).toContain("meta.json");
    expect(err.message).not.toContain(TOKEN);
    expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
  });

  it("sends no Authorization header with an empty GITHUB_TOKEN", async () => {
    const { repo } = await repoFixture();
    const f = fakeFetch(okRoutes(fixture("comments.json")));
    const id = "sg-gh-unauthenticated";
    await run(repo, f, { id, env: { GITHUB_TOKEN: "" } });
    expect(f.calls.length).toBeGreaterThan(1);
    for (const call of f.calls) {
      expect(Object.keys(call.headers).sort()).toEqual([
        "Accept",
        "User-Agent",
        "X-GitHub-Api-Version",
      ]);
    }
  });

  it("holds the last check of a text that would carry the token", () => {
    expect(() => assertNoToken(`x ${TOKEN} y`, TOKEN, "meta.json")).toThrow(
      /token-in-output/,
    );
    expect(() =>
      assertNoToken("a clean text", TOKEN, "meta.json"),
    ).not.toThrow();
    // An unauthenticated run has no token to hold back.
    expect(() => assertNoToken(TOKEN, "", "meta.json")).not.toThrow();
  });
});

describe("spec-gate intake github: what it refuses before it reads", () => {
  const bad = [
    "7",
    "",
    "#",
    "#5",
    "acme/widgets",
    "acme/widgets#",
    "acme/widgets#0",
    "acme/widgets#-1",
    "acme/widgets#5#6",
    "acme/widgets#5x",
    "acme//widgets#5",
    "/widgets#5",
    "acme/widgets/#5",
    "a cme/widgets#5",
    "acme/widgets#9007199254740993",
    "../escape#5",
    "acme/.#5",
  ];
  for (const issue of bad) {
    it(`refuses <issue> ${JSON.stringify(issue)}`, async () => {
      const f = fakeFetch({});
      const err = await refusal(
        intakeGithub({
          issue,
          id: "sg-gh-bad-issue",
          repo: plainDir(),
          remote: "origin",
          raw: true,
          env: { GITHUB_TOKEN: TOKEN },
          fetch: f.fetch,
        }),
      );
      expect(err.code).toBe("bad-issue");
      expect(f.calls).toEqual([]);
    });
  }

  it("reads a bare number together with --github-repo", async () => {
    const { repo } = await repoFixture();
    const f = fakeFetch(okRoutes([]));
    const id = "sg-gh-repo-flag";
    await run(repo, f, { id, issue: "5", githubRepo: REPO });
    expect(readMeta(repo, id).origin).toBe(
      "https://github.com/acme/widgets/issues/5",
    );
  });

  it("refuses --github-repo together with an issue that names its repository", async () => {
    const f = fakeFetch({});
    for (const githubRepo of [REPO, "other/name"]) {
      const err = await refusal(
        intakeGithub({
          issue: `${REPO}#5`,
          githubRepo,
          id: "sg-gh-two-repos",
          repo: plainDir(),
          remote: "origin",
          raw: true,
          env: { GITHUB_TOKEN: TOKEN },
          fetch: f.fetch,
        }),
      );
      expect(err.code).toBe("bad-issue");
    }
    expect(f.calls).toEqual([]);
  });

  it("refuses a bare number that is no number with --github-repo", async () => {
    const f = fakeFetch({});
    for (const issue of ["05", "5 ", "0", "-5", "1e2", "5.0", "five"]) {
      const err = await refusal(
        intakeGithub({
          issue,
          githubRepo: REPO,
          id: "sg-gh-bad-number",
          repo: plainDir(),
          remote: "origin",
          raw: true,
          env: { GITHUB_TOKEN: TOKEN },
          fetch: f.fetch,
        }),
      );
      expect(err.code, issue).toBe("bad-issue");
    }
    expect(f.calls).toEqual([]);
  });

  it("refuses a spec ID that is not one before anything else", async () => {
    const f = fakeFetch({});
    const err = await refusal(
      intakeGithub({
        issue: `${REPO}#5`,
        id: "SG_GH",
        repo: plainDir(),
        remote: "origin",
        raw: true,
        env: { GITHUB_TOKEN: TOKEN },
        fetch: f.fetch,
      }),
    );
    expect(err.code).toBe("invalid-spec-id");
    expect(f.calls).toEqual([]);
  });

  it("refuses an existing source/ without asking the host", async () => {
    const { repo } = await repoFixture();
    const id = "sg-gh-twice";
    fs.mkdirSync(sourceDir(repo, id), { recursive: true });
    const f = fakeFetch(okRoutes([]));
    const err = await refusal(run(repo, f, { id }));
    expect(err.code).toBe("source-exists");
    expect(f.calls).toEqual([]);
  });

  it("refuses a repository name the host refuses and an API root that is no https root", async () => {
    const noHost = await refusal(
      intakeGithub({
        issue: "5",
        githubRepo: "not a repository",
        id: "sg-gh-bad-repo",
        repo: plainDir(),
        remote: "origin",
        raw: true,
        env: { GITHUB_TOKEN: TOKEN },
        fetch: fakeFetch({}).fetch,
      }),
    );
    expect(noHost.code).toBe("bad-github-input");
    expect(noHost.message).toContain("repository must be <owner>/<name>");

    const f = fakeFetch({});
    const plainHttp = await refusal(
      intakeGithub({
        issue: `${REPO}#5`,
        id: "sg-gh-bad-api",
        repo: plainDir(),
        remote: "origin",
        raw: true,
        apiUrl: "http://api.invalid/v3",
        env: { GITHUB_TOKEN: TOKEN },
        fetch: f.fetch,
      }),
    );
    expect(plainHttp.code).toBe("bad-github-input");
    expect(plainHttp.message).toContain("https");
    expect(f.calls).toEqual([]);
  });

  it("refuses an issue number that is a pull request", async () => {
    const err = await refused("sg-gh-is-pr", {
      [ISSUE_PATH]: { json: fixture("issue-pull-request.json") },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(err.code).toBe("github-shape");
    expect(err.message).toContain("pull request");
  });

  it("refuses an answer for another issue, an issue without a login and a comment without one", async () => {
    const other = structuredClone(fixture("issue.json"));
    other.number = 6;
    const noLogin = structuredClone(fixture("issue.json"));
    noLogin.user = { id: 101, type: "User" };
    for (const [id, issue] of [
      ["sg-gh-other-number", other],
      ["sg-gh-no-login", noLogin],
    ] as const) {
      const err = await refused(id, {
        [ISSUE_PATH]: { json: issue },
        [COMMENTS_PATH]: { json: [] },
      });
      expect(err.code, id).toBe("github-shape");
    }
    const comments = structuredClone(fixture("comments.json"));
    (comments[0] as any).user = { id: 101, type: "User" };
    const err = await refused("sg-gh-comment-no-login", okRoutes(comments));
    expect(err.code).toBe("github-shape");
    expect(err.message).toContain("a comment");
  });

  it("refuses a body that is neither text nor null", async () => {
    const broken = structuredClone(fixture("issue.json"));
    broken.body = { nested: true };
    const err = await refused("sg-gh-bad-body", {
      [ISSUE_PATH]: { json: broken },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(err.code).toBe("github-shape");
    expect(err.message).toContain("body");
  });
});

describe("spec-gate intake github: the secret scan of the composed ticket", () => {
  const cases = [
    {
      pattern: "private-key",
      probe: "before\n-----BEGIN RSA PRIVATE KEY-----\nafter",
      marker: "BEGIN RSA PRIVATE KEY",
      hidden: "PRIVATE KEY",
    },
    {
      pattern: "aws-access-key-id",
      probe: "key AKIAIOSFODNN7EXAMPLE here",
      marker: "AKIAIOSFODNN7EXAMPLE",
      hidden: "AKIAIOSFODNN7EXAMPLE",
    },
    {
      pattern: "github-token",
      probe: `auth ghp_${"a".repeat(36)}`,
      marker: "ghp_",
      hidden: `ghp_${"a".repeat(36)}`,
    },
    {
      pattern: "slack-token",
      probe: "ping xoxb-12345",
      marker: "xoxb-",
      hidden: "xoxb-12345",
    },
    {
      pattern: "secret-assignment",
      probe: 'password = "supersecretvalue123"',
      marker: "supersecretvalue123",
      hidden: "supersecretvalue123",
    },
  ];

  for (const c of cases) {
    it(`refuses a secret in the body by pattern and line (${c.pattern})`, async () => {
      const issue = structuredClone(fixture("issue.json"));
      issue.body = `line one\n${c.probe}\nline three\n`;
      const err = await refused(`sg-gh-secret-body-${c.pattern}`, {
        [ISSUE_PATH]: { json: issue },
        [COMMENTS_PATH]: { json: [] },
      });
      const ticket = expectedTicket(issue, []);
      // The line of the composed ticket that holds the match.
      const at = ticket.split("\n").findIndex((l) => l.includes(c.marker)) + 1;
      expect(at).toBeGreaterThan(1);
      expect(err.code).toBe("secret-scan");
      expect(err.message).toContain(`the ${c.pattern} pattern`);
      expect(err.message).toContain(`line ${at} of`);
      expect(err.message).not.toContain(c.hidden);
    });

    it(`refuses a secret in a comment by pattern and line (${c.pattern})`, async () => {
      const issue = fixture("issue.json");
      const comments = structuredClone(fixture("comments.json")) as any[];
      comments[1].body = `first\n${c.probe}\n`;
      const err = await refused(
        `sg-gh-secret-comment-${c.pattern}`,
        okRoutes(comments),
      );
      const ticket = expectedTicket(issue, comments);
      const at = ticket.split("\n").findIndex((l) => l.includes(c.marker)) + 1;
      expect(err.code).toBe("secret-scan");
      expect(err.message).toContain(`the ${c.pattern} pattern`);
      // The line of the composed ticket, counted by the file it would write.
      expect(err.message).toContain(`line ${at} of`);
      expect(at).toBeGreaterThan(1);
    });
  }

  it("refuses a NUL byte in a body before the scan reads it", async () => {
    const issue = structuredClone(fixture("issue.json"));
    issue.body = "a b\u0000c";
    const err = await refused("sg-gh-nul", {
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(err.code).toBe("source-encoding");
    expect(err.message).toContain("ticket.md");
  });
});

/**
 * The built command against the loopback stub of the API and a repository on
 * disk. No test talks to the real API. Every run is scanned: the token must
 * not be on stdout, on stderr or in a written file.
 */
describe(
  "spec-gate intake github: the built command",
  { timeout: 60_000 },
  () => {
    let stub: Stub;

    beforeAll(async () => {
      stub = await Stub.start();
    });
    afterAll(async () => {
      await stub.close();
    });

    interface CliRun {
      code: number;
      stdout: string;
      stderr: string;
    }

    async function cli(
      args: string[],
      env: NodeJS.ProcessEnv = { ...process.env, GITHUB_TOKEN: TOKEN },
    ): Promise<CliRun> {
      const { repo } = await repoFixture();
      try {
        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          [cliPath, ...args],
          {
            cwd: repo,
            env,
            timeout: HELPER_TIMEOUT_MS,
            killSignal: "SIGKILL",
          },
        );
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return {
          code: e.code ?? 1,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? "",
        };
      }
    }

    const flags = (id: string, ...rest: string[]): string[] => [
      "intake",
      "github",
      `${REPO}#5`,
      "--id",
      id,
      "--api-url",
      stub.url,
      ...rest,
    ];

    it("writes the source and prints nothing; every request was a GET", async () => {
      const { repo, remoteHead } = await repoFixture();
      const comments = fixture("comments.json");
      stub.reset();
      stub.on(ISSUE_PATH, { json: fixture("issue.json") });
      stub.on(COMMENTS_PATH, { json: comments });
      const id = "sg-gh-cli";
      const done = await cli(flags(id, "--repo", repo));
      expect(done.code).toBe(0);
      expect(done.stdout).toBe("");
      expect(done.stderr).toBe("");
      expect(readTicket(repo, id)).toBe(
        expectedTicket(fixture("issue.json"), comments),
      );
      const meta = readMeta(repo, id);
      expect(meta.adapter).toBe("github");
      expect(meta.origin).toBe(`${stub.url}/${REPO}/issues/5`);
      expect(meta.base_commit).toBe(remoteHead);
      expect(meta.sections[2]!.divergence).toBe("no-living-owner");
      expect(done.stdout).not.toContain(TOKEN);
      expect(done.stderr).not.toContain(TOKEN);
      expect(
        fs.readFileSync(path.join(sourceDir(repo, id), "meta.json"), "utf8"),
      ).not.toContain(TOKEN);
      expect([...new Set(stub.hits.map((h) => h.method))]).toEqual(["GET"]);
      expect(stub.hitsOf(ISSUE_PATH)[0]!.headers.authorization).toBe(
        `Bearer ${TOKEN}`,
      );
    });

    it("refuses 404 with exit 2 and writes nothing", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      stub.on(ISSUE_PATH, { status: 404, json: { message: "Not Found" } });
      const id = "sg-gh-cli-404";
      const done = await cli(flags(id, "--repo", repo));
      expect(done.code).toBe(2);
      expect(done.stdout).toBe("");
      expect(done.stderr).toBe(
        `spec-gate: github-not-found: github: GET ${ISSUE_PATH} answered 404\n`,
      );
      expect(done.stderr).not.toContain(TOKEN);
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    });

    it("refuses 401 and 403 of the host with exit 2 and writes nothing", async () => {
      for (const [status, code] of [
        [401, "github-unauthorized"],
        [403, "github-forbidden"],
      ] as const) {
        const { repo } = await repoFixture();
        stub.reset();
        stub.on(ISSUE_PATH, { status, json: { message: "no" } });
        const id = `sg-gh-cli-${status}`;
        const done = await cli(flags(id, "--repo", repo));
        expect(done.code).toBe(2);
        expect(done.stderr).toContain(`spec-gate: ${code}:`);
        expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
      }
    });

    it("refuses a redirect with exit 2 and follows nothing", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      stub.on(ISSUE_PATH, {
        status: 302,
        headers: { location: `${stub.url}/elsewhere` },
        body: "",
      });
      const id = "sg-gh-cli-redirect";
      const done = await cli(flags(id, "--repo", repo));
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("github-redirect");
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
      expect(stub.hits).toHaveLength(1);
    });

    it("refuses a body over the size cap with exit 2", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      stub.on(ISSUE_PATH, {
        body: `{"x":"${"y".repeat(4 * 1024 * 1024 + 10)}"}`,
      });
      const id = "sg-gh-cli-oversize";
      const done = await cli(flags(id, "--repo", repo));
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("github-body-too-large");
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    });

    it("refuses an answer that never comes with exit 2 (the request timeout)", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      stub.on(ISSUE_PATH, { hang: "before-headers" });
      const id = "sg-gh-cli-hang";
      const done = await cli(flags(id, "--repo", repo));
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("github-timeout");
      expect(done.stderr).toContain("timed out");
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    }, 40_000);

    it("refuses a rate-limited answer by name, never as a missing permission", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      stub.on(ISSUE_PATH, {
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
        json: { message: "rate limit exceeded" },
      });
      const id = "sg-gh-cli-rate";
      const done = await cli(flags(id, "--repo", repo));
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("github-rate-limited");
      expect(done.stderr).toContain("rate limited");
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    });

    it("reads a bare number with --github-repo and keeps ticket.md out with --no-raw", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      stub.on(ISSUE_PATH, { json: fixture("issue.json") });
      stub.on(COMMENTS_PATH, { json: fixture("comments.json") });
      const id = "sg-gh-cli-number";
      const done = await cli([
        "intake",
        "github",
        "5",
        "--id",
        id,
        "--repo",
        repo,
        "--github-repo",
        REPO,
        "--api-url",
        stub.url,
        "--no-raw",
      ]);
      expect(done.code).toBe(0);
      expect(fs.existsSync(path.join(sourceDir(repo, id), "ticket.md"))).toBe(
        false,
      );
      expect(readMeta(repo, id).raw).toBe(false);
    });

    it("refuses a token given as an option and does not echo its value", async () => {
      const done = await cli([
        "intake",
        "github",
        `${REPO}#5`,
        "--id",
        "sg-gh-cli-token-option",
        "--token=oops-cli-secret-58",
      ]);
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("unknown option");
      expect(done.stderr).not.toContain("oops-cli-secret-58");
    });

    it("refuses a missing --id with exit 2", async () => {
      const done = await cli(["intake", "github", `${REPO}#5`]);
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("--id");
    });

    it("lists its read-only flags in its help and itself in the intake help", async () => {
      const help = await cli(["intake", "github", "--help"]);
      expect(help.code).toBe(0);
      for (const flag of [
        "--id <spec-id>",
        "--github-repo <owner/name>",
        "--api-url <url>",
        "--no-raw",
        "--git-timeout <seconds>",
        "GITHUB_TOKEN",
      ]) {
        expect(help.stdout).toContain(flag);
      }
      const intake = await cli(["intake", "--help"]);
      expect(intake.code).toBe(0);
      expect(intake.stdout).toContain("github [options] <issue>");
      expect(intake.stdout).toContain("file [options] <path>");
    });
  },
);
