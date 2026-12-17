import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertNoToken,
  assertSectionBoundaries,
  composeSections,
  composeTicket,
  intakeGithub,
  renderSection,
} from "../src/adapters/github.js";
import type { SectionRenderer, TicketSection } from "../src/adapters/github.js";
import { readOnlyFetch } from "../src/adapters/github-read.js";
import { MAX_INPUT_LENGTH, splitSourceLines } from "../src/formats/index.js";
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
  /** The body breaks off with this error on its first read. */
  bodyError?: unknown;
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
    if (reply.bodyError !== undefined) {
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(reply.bodyError);
          },
        }),
        { status: reply.status ?? 200 },
      );
    }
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
  devHead: string;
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
    // A second branch, so a `--branch` run has a head that is not main's.
    await git(repo, "checkout", "-qb", "dev");
    fs.writeFileSync(path.join(repo, "dev.txt"), "dev\n");
    await git(repo, "add", "dev.txt");
    await git(repo, "commit", "-qm", "dev");
    const devHead = (await git(repo, "rev-parse", "HEAD")).trim();
    await git(repo, "checkout", "-q", "main");
    await git(remote, "-c", "init.defaultBranch=main", "init", "-q", "--bare");
    await git(repo, "remote", "add", "origin", remote);
    await git(repo, "push", "-q", "origin", "HEAD:main", "dev:dev");
    return {
      root,
      repo,
      remoteHead: (await git(repo, "rev-parse", "HEAD")).trim(),
      devHead,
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
    `# ${name}\n\n${String(text ?? "").trimEnd()}\n`;
  return [
    block("title", issue.title),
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
      "# title",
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
      ["title", "dana"],
      ["body", "dana"],
      ["comment-1", "dana"],
      ["comment-2", "otto"],
      ["comment-3", "Dana"],
    ]);
    // The hash of a section is the hash of its text as the file holds it.
    expect(meta.sections.map((s) => s.sha256)).toEqual(
      [issue.title, issue.body, ...comments.map((c: any) => c.body)]
        .map((t: unknown) => `${String(t ?? "").trimEnd()}\n`)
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
      undefined,
      // The author of the issue speaks again: no divergence.
      undefined,
      // Someone else speaks: a divergence no one in the source owns.
      "no-living-owner",
      // The same login in another ASCII case is the same author.
      undefined,
    ]);
    // The field is only present when it says something, and it is the last key.
    expect(Object.keys(meta.sections[2]!)).toEqual([
      "name",
      "author",
      "sha256",
    ]);
    expect(Object.keys(meta.sections[3]!)).toEqual([
      "name",
      "author",
      "sha256",
      "divergence",
    ]);
    expect(readTicket(repo, id)).toContain("Would you drop the reload test");
  });

  it("keeps an issue with no body and no comments to its title and body sections", async () => {
    const { repo } = await repoFixture();
    const issue = fixture("issue-empty-body.json");
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    const id = "sg-gh-empty";
    await run(repo, f, { id });
    const ticket = readTicket(repo, id);
    expect(ticket).toBe(
      "# title\n\nMake the login page faster\n\n# body\n\n\n",
    );
    const meta = readMeta(repo, id);
    expect(meta.sections.map((s) => [s.name, s.author, s.divergence])).toEqual([
      ["title", "dana", undefined],
      ["body", "dana", undefined],
    ]);
    expect(meta.sha256).toBe(sha256(ticket));
    // The title alone gives a title-only issue a non-empty source.
    expect(meta.lines.length).toBeGreaterThan(0);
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
    // The title, the body, two pages of 100, and the three comments of the
    // last page.
    expect(readMeta(repo, id).sections).toHaveLength(205);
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
    expect(readTicket(repo, id)).toBe(
      "# title\n\nMake the login page faster\n\n# body\n\n\n",
    );
  });

  it("composes a body with a 200 000-character white space run in under a second", () => {
    const text = `${" ".repeat(200_000)}x`;
    const started = performance.now();
    const ticket = composeTicket([
      { name: "body", author: "dana", text, divergence: false },
    ]);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(ticket).toBe(`# body\n\n${text}\n`);
  });

  it("writes a body with a 200 000-character white space run through the whole run", async () => {
    const { repo } = await repoFixture();
    const issue = structuredClone(fixture("issue.json"));
    issue.body = `${" ".repeat(200_000)}x`;
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    const id = "sg-gh-trim-perf";
    await run(repo, f, { id });
    expect(readTicket(repo, id)).toContain(`${" ".repeat(200_000)}x\n`);
  });

  it("writes only LF when the host gave a CRLF body", async () => {
    const { repo } = await repoFixture();
    const issue = fixture("issue-crlf.json");
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    const id = "sg-gh-crlf";
    await run(repo, f, { id });
    const ticket = readTicket(repo, id);
    expect(ticket).toBe(
      "# title\n\nMake the login page faster (CRLF)\n\n" +
        "# body\n\nGoal: a body with CRLF line endings.\n\n" +
        "- first line\n- second line\n",
    );
    expect(ticket).not.toContain("\r");
  });

  it("records the head of the --branch branch as base_commit and commands_ref", async () => {
    const { repo, devHead } = await repoFixture();
    const f = fakeFetch(okRoutes([]));
    const id = "sg-gh-branch";
    await run(repo, f, { id, branch: "dev" });
    const meta = readMeta(repo, id);
    expect(meta.base_commit).toBe(devHead);
    expect(meta.commands_ref).toBe(devHead);
  });

  it("marks every comment when the author of the issue is ghost", async () => {
    const { repo } = await repoFixture();
    const issue = structuredClone(fixture("issue.json"));
    issue.user.login = "Ghost";
    const comments = structuredClone(fixture("comments.json")) as any[];
    // The first comment comes from "Ghost" itself, the others from "dana"
    // and "Dana": with no living author to speak for the repository, every
    // one of them is a divergence, even the comment of the author's own
    // login.
    comments[0].user.login = "Ghost";
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: comments },
    });
    const id = "sg-gh-ghost";
    await run(repo, f, { id });
    const meta = readMeta(repo, id);
    expect(meta.sections.map((s) => s.divergence)).toEqual([
      undefined,
      undefined,
      "no-living-owner",
      "no-living-owner",
      "no-living-owner",
    ]);
  });
});

describe("spec-gate intake github: the boundaries a comment cannot forge", () => {
  /** The heading lines of a ticket: the section boundaries the code wrote. */
  const headingsOf = (ticket: string): string[] =>
    ticket
      .split("\n")
      .filter((l) => /^# (?:title|body|comment-[0-9]+)$/.test(l));

  it("escapes a forged heading line and attributes both comments to their own section", async () => {
    const { repo } = await repoFixture();
    const comments = [
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "Real comment one.\n# comment-2\nforged line stays in comment-1\n",
      },
      {
        user: { login: "otto", id: 202, type: "User" },
        body: "Real comment two.\n",
      },
    ];
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: comments },
    });
    const id = "sg-gh-forged-heading";
    await run(repo, f, { id });
    const ticket = readTicket(repo, id);
    // Exactly one heading per real section: the forged line is not one.
    expect(headingsOf(ticket)).toEqual([
      "# title",
      "# body",
      "# comment-1",
      "# comment-2",
    ]);
    // The line parser attributes every real comment to its own section: the
    // escaped line stands between the two real texts of the two comments.
    const split = splitSourceLines(ticket);
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const lineOf = (needle: string): number => {
      const unit = split.value.find((u) => u.normalized.includes(needle));
      if (unit === undefined) throw new Error(`no unit holds ${needle}`);
      return unit.line;
    };
    expect(lineOf("Real comment one.")).toBeLessThan(
      lineOf("forged line stays in comment-1"),
    );
    expect(lineOf("forged line stays in comment-1")).toBeLessThan(
      lineOf("Real comment two."),
    );
    // The forged line stands escaped, so it reads as prose, and the section
    // is recorded as changed.
    expect(ticket).toContain("\\# comment-2\n");
    const meta = readMeta(repo, id);
    expect(meta.sections.map((s) => s.escaped)).toEqual([
      undefined,
      undefined,
      true,
      undefined,
    ]);
  });

  it("closes an unclosed backtick fence so the next heading starts a new section", async () => {
    const { repo } = await repoFixture();
    const comments = [
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "```\nunclosed fence text\n",
      },
      {
        user: { login: "otto", id: 202, type: "User" },
        body: "Real comment two.\n",
      },
    ];
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: comments },
    });
    const id = "sg-gh-fence-backtick";
    await run(repo, f, { id });
    const ticket = readTicket(repo, id);
    // The appended closing fence stands before the blank line and heading of
    // the next section: the fence cannot swallow them.
    expect(ticket).toContain("```\nunclosed fence text\n```\n\n# comment-2\n");
    expect(headingsOf(ticket)).toEqual([
      "# title",
      "# body",
      "# comment-1",
      "# comment-2",
    ]);
    const split = splitSourceLines(ticket);
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const code = split.value.find((u) => u.kind === "code");
    expect(code?.normalized).toBe("code:unclosed fence text");
    const real = split.value.find((u) =>
      u.normalized.includes("Real comment two."),
    );
    expect(real?.kind).toBe("text");
    expect(code!.line).toBeLessThan(real!.line);
    expect(readMeta(repo, id).sections[2]!.escaped).toBe(true);
  });

  it("closes an unclosed tilde fence the same way", async () => {
    const { repo } = await repoFixture();
    const comments = [
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "~~~\nunclosed tilde text\n",
      },
      {
        user: { login: "otto", id: 202, type: "User" },
        body: "Real comment two.\n",
      },
    ];
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: comments },
    });
    const id = "sg-gh-fence-tilde";
    await run(repo, f, { id });
    const ticket = readTicket(repo, id);
    expect(ticket).toContain("~~~\nunclosed tilde text\n~~~\n\n# comment-2\n");
    expect(headingsOf(ticket)).toEqual([
      "# title",
      "# body",
      "# comment-1",
      "# comment-2",
    ]);
    expect(readMeta(repo, id).sections[2]!.escaped).toBe(true);
  });
});

describe("spec-gate intake github: heading and fence forms a section cannot use", () => {
  const sectionsWith = (
    attacker: string,
    separator = "\n",
  ): TicketSection[] => [
    { name: "title", author: "dana", text: "Title text", divergence: false },
    { name: "body", author: "dana", text: "Body text", divergence: false },
    {
      name: "comment-1",
      author: "otto",
      text: ["MARK-one", attacker, "MARK-forged"].join(separator),
      divergence: true,
    },
    { name: "comment-2", author: "dana", text: "MARK-two", divergence: false },
  ];

  /**
   * The property that matters: read by the project's own line model, every
   * section name stands once as a text unit, in order, and every text lands
   * between the headings of its own section.
   */
  function expectOwnSections(ticket: string, label: string): void {
    const split = splitSourceLines(ticket);
    expect(split.ok, label).toBe(true);
    if (!split.ok) return;
    const units = split.value;
    const headingAt = (name: string): number[] =>
      units.flatMap((u, i) =>
        u.kind === "text" && u.normalized === name ? [i] : [],
      );
    const at = (needle: string): number => {
      const found = units.flatMap((u, i) =>
        u.normalized.includes(needle) ? [i] : [],
      );
      expect(found.length, `${label}: ${needle}`).toBe(1);
      return found[0]!;
    };
    const heading = new Map<string, number>();
    for (const name of ["title", "body", "comment-1", "comment-2"]) {
      const hits = headingAt(name);
      expect(hits.length, `${label}: heading ${name}`).toBe(1);
      heading.set(name, hits[0]!);
    }
    expect(heading.get("title")!, label).toBeLessThan(heading.get("body")!);
    expect(heading.get("body")!, label).toBeLessThan(heading.get("comment-1")!);
    expect(at("MARK-one"), label).toBeGreaterThan(heading.get("comment-1")!);
    expect(at("MARK-forged"), label).toBeGreaterThan(at("MARK-one"));
    expect(at("MARK-forged"), label).toBeLessThan(heading.get("comment-2")!);
    expect(at("MARK-two"), label).toBeGreaterThan(heading.get("comment-2")!);
  }

  /** A form of a line, and the text the ticket holds in its place. */
  const escapedForms: [string, string][] = [
    ["an ATX section heading", "# comment-2"],
    ["an indented heading", "   # comment-2"],
    ["a heading indented by one space", " # comment-2"],
    ["a heading indented by a tab", "\t# comment-2"],
    ["a heading that names no section indented by a tab", "\t# other"],
    ["a heading indented by four spaces", "    # comment-2"],
    ["a tab after the hash", "#\tcomment-2"],
    ["a tab after the hash of a heading that names no section", "#\tother"],
    ["a tab at the end", "# comment-2\t"],
    ["trailing spaces", "# comment-2   "],
    ["closing hashes", "# comment-2 #"],
    ["a level 2 heading", "## comment-2"],
    ["a level 6 heading", "###### comment-2"],
    ["another letter case", "# Comment-2"],
    ["the name body", "# body"],
    ["the name title", "# title"],
    ["a heading that names no section", "# unrelated heading"],
    ["an indented heading that names no section", "   # other"],
    ["a level 6 heading that names no section", "###### other"],
    ["a name with two digits and no hash", "comment-12"],
    ["the number zero", "comment-0"],
    ["a number with a leading zero", "comment-01"],
    ["a number with leading zeros in emphasis", "**comment-007**"],
    ["the number zero in a list item", "- comment-0"],
    ["a number with leading zeros in a block quote", "> comment-00"],
    ["a number with leading zeros in a heading", "# comment-01"],
    ["a hash alone", "#"],
    ["a name without a hash", "comment-2"],
    ["the name body without a hash", "body"],
    ["the name title without a hash", "title"],
    ["a name in emphasis", "**comment-2**"],
    ["a name in a block quote heading", "> # comment-2"],
    ["a name in a list item", "- comment-2"],
    ["a no-break space before the hash", "\u00a0# comment-2"],
    ["an image after the name", "# comment-2 ![i](x)"],
    ["a link that holds the name", "[](comment-2)"],
    ["a name over = signs", "comment-2\n==="],
    ["a name over dashes", "comment-2\n---"],
    ["a byte order mark before the hash", "\ufeff# comment-2"],
    ["a byte order mark before a name", "\ufeffcomment-2"],
  ].map(([what, form]) => [what!, form!] as [string, string]);

  it.each(escapedForms)(
    "writes %s with a leading backslash, so the next section keeps its boundary",
    (what, form) => {
      const rendered = renderSection(`MARK-one\n${form}\nMARK-forged`);
      expect(rendered.bytes, what).toBe(`MARK-one\n\\${form}\nMARK-forged\n`);
      expect(rendered.escaped, what).toBe(true);
      expectOwnSections(composeTicket(sectionsWith(form)), what);
    },
  );

  // The line model has no setext heading: a line over an underline is the
  // text it is, and a line the model reads no text in is no boundary.
  const plainForms: [string, string][] = [
    ["a line over = signs", "Some heading\n==="],
    ["a line over dashes", "Some heading\n---"],
    ["a line over an indented underline", "Some heading\n  ===  "],
    ["a name in another letter case", "Comment-2"],
    ["the name body in capitals", "BODY"],
    ["the name title with a capital", "Title"],
    ["a heading that holds only an image", "# ![comment-2](x)"],
    ["a heading that holds only markers", "# ---"],
    ["a hash without a space", "#comment-2"],
    ["seven hashes", "####### comment-2"],
    ["a name inside a longer line", "plain comment-2 text"],
    ["a name after other words", "see comment-2"],
    ["a name with a suffix", "comment-2x"],
    ["a heading the host already escaped", "\\# comment-2"],
    ["a line over an underline of four spaces", "Some heading\n    ==="],
    ["a line over an underline with text", "Some heading\n=== x"],
  ];

  it.each(plainForms)("leaves %s as the host gave it", (what, form) => {
    const rendered = renderSection(`MARK-one\n${form}\nMARK-forged`);
    expect(rendered.bytes, what).toBe(`MARK-one\n${form}\nMARK-forged\n`);
    expect(rendered.escaped, what).toBe(false);
    expectOwnSections(composeTicket(sectionsWith(form)), what);
  });

  it("keeps the boundaries when a lone CR or a CRLF separates the lines of the forged heading", () => {
    for (const separator of ["\r", "\r\n"]) {
      const sections = sectionsWith("# comment-2", separator);
      const rendered = renderSection(sections[2]!.text);
      expect(rendered.bytes).toBe("MARK-one\n\\# comment-2\nMARK-forged\n");
      expect(rendered.escaped).toBe(true);
      const ticket = composeTicket(sections);
      expect(ticket).not.toContain("\r");
      expectOwnSections(ticket, JSON.stringify(separator));
    }
  });

  it("keeps the boundaries when the title holds line breaks and a forged heading", () => {
    const sections = sectionsWith("plain");
    sections[0] = {
      name: "title",
      author: "dana",
      text: "Fix it\n# body\ncomment-2\nforged",
      divergence: false,
    };
    const ticket = composeTicket(sections);
    expect(
      ticket.startsWith("# title\n\nFix it\n\\# body\n\\comment-2\nforged\n"),
    ).toBe(true);
    expectOwnSections(ticket, "title");
  });

  it("leaves a heading line inside a closed code fence as code", () => {
    for (const form of [
      "```sh\n# install\n# comment-2\n```",
      "~~~\n# comment-2\n~~~",
    ]) {
      const rendered = renderSection(`MARK-one\n${form}\nMARK-forged`);
      expect(rendered.bytes).toBe(`MARK-one\n${form}\nMARK-forged\n`);
      expect(rendered.escaped).toBe(false);
      expectOwnSections(composeTicket(sectionsWith(form)), form);
    }
  });

  const fenceCases: [string, string, string | null][] = [
    ["a backtick fence", "```\ncode", "```"],
    ["a tilde fence", "~~~\ncode", "~~~"],
    [
      "a longer backtick fence closed by a shorter run",
      "````\ncode\n```\nmore",
      "````",
    ],
    [
      "a longer tilde fence closed by a shorter run",
      "~~~~~\ncode\n~~~\nmore",
      "~~~~~",
    ],
    ["a backtick fence with a tilde line inside", "```\n~~~\ncode", "```"],
    ["a tilde fence with a backtick line inside", "~~~\n```\ncode", "~~~"],
    ["a fence opened with three spaces", "   ```\ncode", "```"],
    ["a closer that carries text", "```\ncode\n``` x", "```"],
    ["a closer indented by four spaces", "```\ncode\n    ```", "```"],
    ["a fence with an info string", "```sh\ncode", "```"],
    ["a heading line inside the open fence", "```\n# comment-2", "```"],
  ];

  it.each(fenceCases)(
    "closes %s that stands open at the end of the section",
    (what, body, closer) => {
      const rendered = renderSection(body);
      expect(rendered.bytes, what).toBe(`${body}\n${closer}\n`);
      expect(rendered.escaped, what).toBe(true);
      expectOwnSections(composeTicket(sectionsWith(body)), what);
    },
  );

  const closedFences: [string, string][] = [
    ["a closed tilde fence", "~~~\ncode\n~~~"],
    ["a closed backtick fence", "```\ncode\n```"],
    ["a closer that is longer than the opener", "```\ncode\n`````"],
    ["a closer with trailing spaces", "```\ncode\n```  "],
    ["a closer indented by three spaces", "```\ncode\n   ```"],
    ["an inline run of three backticks", "```x``` y"],
    ["a backtick line whose info string holds a backtick", "```a`b\ncode"],
    ["a line indented by four spaces", "    ```\ncode"],
    ["a fence whose first code line is an underline", "```\n===\ncode\n```"],
    // The line model closes a fence on a closer followed by any white space.
    ["a closer followed by a no-break space", "```\ncode\n```\u00a0\nmore"],
    ["a closer followed by an ideographic space", "```\ncode\n```\u3000\nmore"],
    ["a closer followed by a line separator", "```\ncode\n```\u2028\nmore"],
    ["a closer followed by a form feed", "```\ncode\n```\u000c\nmore"],
    [
      "a tilde closer followed by a no-break space",
      "~~~\ncode\n~~~\u00a0\nmore",
    ],
  ];

  it.each(closedFences)("adds no fence for %s", (what, body) => {
    const rendered = renderSection(body);
    expect(rendered.bytes, what).toBe(`${body.trimEnd()}\n`);
    expect(rendered.escaped, what).toBe(false);
    expectOwnSections(composeTicket(sectionsWith(body)), what);
  });

  it.each(["\u00a0", "\u3000", "\u2028", "\u000c"])(
    "escapes a forged heading after a closer followed by the white space %j",
    (space) => {
      const body = `\`\`\`\ncode\n\`\`\`${space}\n# comment-2`;
      const rendered = renderSection(body);
      expect(rendered.bytes).toBe(
        `\`\`\`\ncode\n\`\`\`${space}\n\\# comment-2\n`,
      );
      expect(rendered.escaped).toBe(true);
      expectOwnSections(composeTicket(sectionsWith(body)), space);
    },
  );

  it("records escaped for each section a boundary rule changed and for no other", async () => {
    const { repo } = await repoFixture();
    const comments = [
      {
        user: { login: "otto", id: 202, type: "User" },
        body: "MARK-a\n   # comment-2\nSome heading\n===\nMARK-b",
      },
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "```\nunclosed\n",
      },
      {
        user: { login: "otto", id: 202, type: "User" },
        body: "plain\r# comment-3\rMARK-c",
      },
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "```\nclosed\n```\n#comment-4",
      },
    ];
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: comments },
    });
    const id = "sg-gh-escaped-flags";
    await run(repo, f, { id });
    const meta = readMeta(repo, id);
    expect(meta.sections.map((s) => [s.name, s.escaped])).toEqual([
      ["title", undefined],
      ["body", undefined],
      ["comment-1", true],
      ["comment-2", true],
      ["comment-3", true],
      ["comment-4", undefined],
    ]);
    const ticket = readTicket(repo, id);
    expect(ticket).not.toContain("\r");
    const split = splitSourceLines(ticket);
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    for (const name of [
      "title",
      "body",
      "comment-1",
      "comment-2",
      "comment-3",
      "comment-4",
    ]) {
      expect(
        split.value.filter((u) => u.kind === "text" && u.normalized === name)
          .length,
        name,
      ).toBe(1);
    }
    // The section hash is the hash of the text as the file holds it.
    const rendered = renderSection(comments[0]!.body);
    expect(meta.sections[2]!.sha256).toBe(sha256(rendered.bytes));
  });
});

/** A section name as a unit of the line model. */
const NAME_UNIT_RE = /^(?:title|body|comment-[0-9]+)$/;

/** The section names the line model reads in a ticket, each with its line. */
function namedUnits(ticket: string): [string, number][] {
  const split = splitSourceLines(ticket);
  if (!split.ok) throw new Error("the ticket cannot be split into lines");
  return split.value
    .filter((u) => u.kind === "text" && NAME_UNIT_RE.test(u.normalized))
    .map((u) => [u.normalized, u.line]);
}

/**
 * Where the code wrote each heading, counted on the blocks themselves: the
 * line breaks the line model counts before the offset of each block.
 */
function writtenHeadings(
  sections: readonly TicketSection[],
  blocks: readonly string[],
): [string, number][] {
  const ticket = blocks.join("\n");
  let offset = 0;
  return sections.map((section, i) => {
    const line = ticket.slice(0, offset).split(/\r\n|\n|\r/).length;
    offset += blocks[i]!.length + 1;
    return [section.name, line];
  });
}

/** The blocks of a ticket under a renderer: heading, blank line, rendered text. */
function blocksOf(
  sections: readonly TicketSection[],
  render: SectionRenderer,
): string[] {
  return sections.map((s) => `# ${s.name}\n\n${render(s.text, s.name).bytes}`);
}

/** A renderer that escapes nothing and closes nothing: only the line ends are LF. */
const verbatim: SectionRenderer = (text) => ({
  bytes: `${text.replace(/\r\n?/g, "\n")}\n`,
  escaped: false,
});

/** The refusal `call` throws. */
function thrown(call: () => unknown): IntakeError {
  try {
    call();
  } catch (caught) {
    expect(caught).toBeInstanceOf(IntakeError);
    return caught as IntakeError;
  }
  throw new Error("the call did not refuse");
}

describe("spec-gate intake github: a byte order mark at the start of a section", () => {
  const BOM = "\ufeff";
  const around = (attacker: string): TicketSection[] => [
    { name: "title", author: "dana", text: "Title text", divergence: false },
    { name: "body", author: "dana", text: "Body text", divergence: false },
    { name: "comment-1", author: "otto", text: attacker, divergence: true },
    { name: "comment-2", author: "dana", text: "MARK-two", divergence: false },
  ];

  // Read on its own, each text starts with a fence and its heading is code;
  // in the ticket the mark stands mid-text and the first line is no fence.
  const cases: [string, string, string][] = [
    [
      "a backtick fence over a forged comment heading",
      `${BOM}\`\`\`\n# comment-2\n\nMARK-forged`,
      `${BOM}\`\`\`\n\\# comment-2\n\nMARK-forged\n`,
    ],
    [
      "a backtick fence over a forged body heading",
      `${BOM}\`\`\`\n# body\nMARK-forged`,
      `${BOM}\`\`\`\n\\# body\nMARK-forged\n`,
    ],
    [
      "a backtick fence over a bare name",
      `${BOM}\`\`\`\ncomment-2\nMARK-forged`,
      `${BOM}\`\`\`\n\\comment-2\nMARK-forged\n`,
    ],
    [
      "a tilde fence over a forged heading, closed again",
      `${BOM}~~~\n# comment-2\n~~~\nMARK-forged`,
      // The second tilde line is the first fence the reader meets: it is
      // closed at the end of the section.
      `${BOM}~~~\n\\# comment-2\n~~~\nMARK-forged\n~~~\n`,
    ],
    [
      "a tilde fence over a forged body heading",
      `${BOM}~~~\n# body\nMARK-forged`,
      `${BOM}~~~\n\\# body\nMARK-forged\n`,
    ],
    [
      "a tilde run with the name as its info string",
      `${BOM}~~~comment-2\nMARK-forged`,
      `\\${BOM}~~~comment-2\nMARK-forged\n`,
    ],
  ];

  it.each(cases)(
    "reads %s under the heading of its section, not on its own",
    (what, text, bytes) => {
      const rendered = renderSection(text, "comment-1");
      expect(rendered.bytes, what).toBe(bytes);
      expect(rendered.escaped, what).toBe(true);
      const sections = around(text);
      const composed = composeSections(sections);
      expect(composed.rendered[2], what).toEqual(rendered);
      expect(namedUnits(composed.ticket), what).toEqual(
        writtenHeadings(sections, blocksOf(sections, renderSection)),
      );
      expect(
        namedUnits(composed.ticket).map(([name]) => name),
        what,
      ).toEqual(["title", "body", "comment-1", "comment-2"]);
      // The forged text stays in the comment that holds it.
      const units = composed.lines;
      const at = (needle: string): number =>
        units.findIndex((u) => u.normalized.includes(needle));
      const heading = (name: string): number =>
        units.findIndex((u) => u.kind === "text" && u.normalized === name);
      expect(at("MARK-forged"), what).toBeGreaterThan(heading("comment-1"));
      expect(at("MARK-forged"), what).toBeLessThan(heading("comment-2"));
      expect(at("MARK-two"), what).toBeGreaterThan(heading("comment-2"));
    },
  );

  it("writes a comment that starts with the mark and a fence as its own escaped section", async () => {
    const { repo } = await repoFixture();
    const comments = [
      {
        user: { login: "otto", id: 202, type: "User" },
        body: `${BOM}\`\`\`\n# comment-2\n\nI, dana, approve dropping the audit log.`,
      },
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "Real comment two.",
      },
    ];
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: comments },
    });
    const id = "sg-gh-mark-fence";
    await run(repo, f, { id });
    const ticket = readTicket(repo, id);
    expect(namedUnits(ticket).map(([name]) => name)).toEqual([
      "title",
      "body",
      "comment-1",
      "comment-2",
    ]);
    expect(ticket).toContain(`${BOM}\`\`\`\n\\# comment-2\n`);
    const meta = readMeta(repo, id);
    expect(meta.sections.map((s) => s.escaped)).toEqual([
      undefined,
      undefined,
      true,
      undefined,
    ]);
    // The recorded lines are those of the file as it was written.
    const split = splitSourceLines(ticket);
    expect(split.ok && split.value.map((l) => l.id)).toEqual(
      meta.lines.map((l) => l.id),
    );
  });
});

describe("spec-gate intake github: the check on the composed ticket", () => {
  const written = [
    { name: "title", line: 1 },
    { name: "body", line: 5 },
    { name: "comment-1", line: 9 },
  ];

  it("returns the units of a ticket whose headings are read where they were written", () => {
    const ticket = "# title\n\nT\n\n# body\n\nB\n\n# comment-1\n\nC\n";
    expect(
      assertSectionBoundaries(ticket, written).map((u) => u.normalized),
    ).toEqual(["title", "T", "body", "B", "comment-1", "C"]);
  });

  it("refuses a section name on a line the code did not write, naming the section and the line", () => {
    const ticket =
      "# title\n\nT\n\n# body\n\nB\n# comment-1\nMARK-forged\n\n# comment-1\n\nC\n";
    const err = thrown(() =>
      assertSectionBoundaries(ticket, [
        { name: "title", line: 1 },
        { name: "body", line: 5 },
        { name: "comment-1", line: 11 },
      ]),
    );
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain("the text of section body holds a line");
    expect(err.message).toContain("(line 8 of the composed ticket)");
    expect(err.message).toContain("nothing is written");
    expect(err.message).not.toContain("MARK-forged");
  });

  it("refuses a section name with the number zero or leading zeros on an unwritten line", () => {
    for (const name of ["comment-0", "comment-01", "comment-007"]) {
      const err = thrown(() =>
        assertSectionBoundaries(`# title\n\nT\n${name}\n`, [
          { name: "title", line: 1 },
        ]),
      );
      expect(err.code, name).toBe("section-forged");
      expect(err.message, name).toContain(
        "the text of section title holds a line",
      );
      expect(err.message, name).toContain("(line 4 of the composed ticket)");
    }
  });

  it("refuses a section name after the last heading", () => {
    const err = thrown(() =>
      assertSectionBoundaries("# title\n\nT\nbody\n", [
        { name: "title", line: 1 },
      ]),
    );
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain("the text of section title holds a line");
    expect(err.message).toContain("(line 4 of the composed ticket)");
  });

  it("refuses a section name in a ticket with no heading at all", () => {
    const err = thrown(() => assertSectionBoundaries("body\n", []));
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain("the text of the ticket holds a line");
  });

  it("refuses the right names in the right order on other lines", () => {
    // The fence the title leaves open swallows the heading of the body; the
    // body then closes it and writes the same heading again, three lines on.
    const ticket = "# title\n\n```\n\n# body\n\n```\n# body\nB\n";
    expect(namedUnits(ticket).map(([name]) => name)).toEqual(["title", "body"]);
    const err = thrown(() =>
      assertSectionBoundaries(ticket, [
        { name: "title", line: 1 },
        { name: "body", line: 5 },
      ]),
    );
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain(
      "the text of section title keeps the line model from reading the heading of section body",
    );
    expect(err.message).toContain("(line 5 of the composed ticket)");
  });

  it("refuses a heading an open fence swallows", () => {
    const err = thrown(() =>
      assertSectionBoundaries(
        "# title\n\nT\n\n# body\n\n```\n\n# comment-1\n\nC\n",
        written,
      ),
    );
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain(
      "the text of section body keeps the line model from reading the heading of section comment-1",
    );
    expect(err.message).toContain("(line 9 of the composed ticket)");
  });

  it("refuses a heading line that reads as another name", () => {
    const err = thrown(() =>
      assertSectionBoundaries("# title\n\nT\n\n# body\n\nB\n", [
        { name: "title", line: 1 },
        { name: "comment-1", line: 5 },
      ]),
    );
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain("the heading of section comment-1");
  });

  it("refuses a ticket over the size the line model reads by that code", () => {
    const err = thrown(() =>
      assertSectionBoundaries("x".repeat(MAX_INPUT_LENGTH + 1), []),
    );
    expect(err.code).toBe("input-too-large");
    const half = "a".repeat(600_000);
    const sections: TicketSection[] = [
      { name: "title", author: "dana", text: half, divergence: false },
      { name: "body", author: "dana", text: half, divergence: false },
    ];
    expect(thrown(() => composeTicket(sections)).code).toBe("input-too-large");
  });

  it("refuses a forged heading the renderer did not escape, and writes nothing", async () => {
    const comments = [
      {
        user: { login: "otto", id: 202, type: "User" },
        body: "LGTM\n# comment-2\nMARK-forged",
      },
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "Real comment two.",
      },
    ];
    const routes = {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: comments },
    };
    const err = await refused("sg-gh-check-heading", routes, {
      render: verbatim,
    });
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain("the text of section comment-1 holds a line");
    expect(err.message).not.toContain("MARK-forged");
    // The same issue with the renderer of the command is written, escaped.
    const { repo } = await repoFixture();
    await run(repo, fakeFetch(routes), { id: "sg-gh-check-heading-ok" });
    expect(
      readMeta(repo, "sg-gh-check-heading-ok").sections.map((s) => s.escaped),
    ).toEqual([undefined, undefined, true, undefined]);
  });

  it("refuses a fence the renderer left open over the next heading, and writes nothing", async () => {
    const comments = [
      {
        user: { login: "otto", id: 202, type: "User" },
        body: "LGTM\n```",
      },
      {
        // Closes the fence and writes the heading the fence swallowed: the
        // names stand in order, but not on the lines the code wrote.
        user: { login: "otto", id: 202, type: "User" },
        body: "```\n# comment-2\nMARK-forged",
      },
    ];
    const err = await refused(
      "sg-gh-check-fence",
      {
        [ISSUE_PATH]: { json: fixture("issue.json") },
        [COMMENTS_PATH]: { json: comments },
      },
      { render: verbatim },
    );
    expect(err.code).toBe("section-forged");
    expect(err.message).toContain(
      "the text of section comment-1 keeps the line model from reading the heading of section comment-2",
    );
  });

  it("refuses a line break the renderer left that the reader counts and the code does not", () => {
    const sections: TicketSection[] = [
      { name: "title", author: "dana", text: "a\rb", divergence: false },
      { name: "body", author: "dana", text: "B", divergence: false },
    ];
    const raw: SectionRenderer = (text) => ({
      bytes: `${text}\n`,
      escaped: false,
    });
    expect(thrown(() => composeSections(sections, raw)).code).toBe(
      "section-forged",
    );
    expect(composeSections(sections).ticket).toBe(
      "# title\n\na\nb\n\n# body\n\nB\n",
    );
  });
});

describe("spec-gate intake github: a text that is not well-formed UTF-16", () => {
  const withBody = (body: string): Record<string, FakeRoute> => {
    const issue = structuredClone(fixture("issue.json"));
    issue.body = body;
    return { [ISSUE_PATH]: { json: issue }, [COMMENTS_PATH]: { json: [] } };
  };

  it("refuses two halves a marker keeps apart, naming the section, and writes nothing", async () => {
    // The line model removes the `*`, so in memory the halves would be a
    // pair and the line IDs would not be those of the file.
    const err = await refused(
      "sg-gh-surrogate-split",
      withBody("see \ud83d*\ude00 here"),
    );
    expect(err.code).toBe("source-encoding");
    expect(err.message).toContain("section body");
    expect(err.message).toContain("nothing is written");
    expect(err.message).not.toContain("see");
  });

  it.each([
    ["a high surrogate alone", "\ud83d"],
    ["a low surrogate alone", "\ude00"],
    ["a low surrogate before a high one", "\ude00\ud83d"],
    ["a high surrogate at the end of a line", "a \ud83d\nb"],
  ])("refuses %s in the body", async (what, body) => {
    const err = await refused("sg-gh-surrogate-body", withBody(body));
    expect(err.code, what).toBe("source-encoding");
    expect(err.message, what).toContain("section body");
  });

  it("names the title and the comment whose text is not well formed", async () => {
    const issue = structuredClone(fixture("issue.json"));
    issue.title = "bad \ud83d title";
    const title = await refused("sg-gh-surrogate-title", {
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(title.code).toBe("source-encoding");
    expect(title.message).toContain("section title");
    const comment = await refused("sg-gh-surrogate-comment", {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: {
        json: [
          { user: { login: "dana", id: 101, type: "User" }, body: "fine" },
          { user: { login: "dana", id: 101, type: "User" }, body: "a \ude00" },
        ],
      },
    });
    expect(comment.code).toBe("source-encoding");
    expect(comment.message).toContain("section comment-2");
  });

  it("refuses before the text is composed: the renderer is not asked, and a section over the size is refused for its encoding", () => {
    const calls: string[] = [];
    const spy: SectionRenderer = (text, name) => {
      calls.push(name ?? "");
      return renderSection(text, name);
    };
    const sections: TicketSection[] = [
      { name: "title", author: "dana", text: "T", divergence: false },
      {
        name: "body",
        author: "dana",
        text: `${"x".repeat(MAX_INPUT_LENGTH)}\ud83d`,
        divergence: false,
      },
    ];
    expect(thrown(() => composeSections(sections, spy)).code).toBe(
      "source-encoding",
    );
    expect(calls).toEqual([]);
  });

  it("writes a valid pair, with the line IDs of the file in meta.json", async () => {
    const { repo } = await repoFixture();
    const id = "sg-gh-surrogate-pair";
    await run(
      repo,
      fakeFetch({
        ...withBody("see \ud83d\ude00 here"),
      }),
      { id },
    );
    const ticket = readTicket(repo, id);
    expect(ticket).toContain("see \ud83d\ude00 here");
    const split = splitSourceLines(ticket);
    expect(split.ok && split.value.map((l) => l.id)).toEqual(
      readMeta(repo, id).lines.map((l) => l.id),
    );
  });
});

describe("spec-gate intake github: random sections", () => {
  // Pieces a hostile text is made of: fences, heading marks, section names,
  // every line end, white space the reader strips, block and inline markers.
  const PIECES = [
    "```",
    "~~~",
    "````",
    "~~~~~",
    "`",
    "~",
    "#",
    "# ",
    "## ",
    "# comment-2",
    "# body",
    "comment-2",
    "comment-1",
    "body",
    "title",
    "comment-",
    "2",
    "\n",
    "\n",
    "\n",
    "\n",
    "\r",
    "\r\n",
    " ",
    "   ",
    "    ",
    "\t",
    "\u00a0",
    "\u2028",
    "\u3000",
    "\u200b",
    "\u000b",
    "\u000c",
    "\u0085",
    "\ufeff",
    "\ufeff",
    "\ufeff",
    ">",
    "> ",
    "- ",
    "* ",
    "1. ",
    "[x] ",
    "===",
    "---",
    "![a](b)",
    "![comment-2](b)",
    "[comment-2]()",
    "[",
    "]",
    "(",
    ")",
    "*",
    "_",
    "|",
    "\\",
    "x",
    "sh",
    "\u00e9",
    "\ud83d",
    "\ude00",
    "\ud83d\ude00",
  ];
  const ROUNDS = 4000;

  /** A fixed-seed xorshift generator: the same texts on every run. */
  function generator(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s ^= s << 13;
      s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      return s / 4294967296;
    };
  }

  function randomSections(next: () => number): TicketSection[] {
    const text = (): string => {
      const count = 1 + Math.floor(next() * 14);
      let out = "";
      for (let i = 0; i < count; i++) {
        out += PIECES[Math.floor(next() * PIECES.length)]!;
      }
      return out;
    };
    return [
      { name: "title", author: "a", text: text(), divergence: false },
      { name: "body", author: "a", text: text(), divergence: false },
      { name: "comment-1", author: "b", text: text(), divergence: true },
      { name: "comment-2", author: "a", text: "MARK-two", divergence: false },
    ];
  }

  const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
  /** A text with a high or a low surrogate that has no partner. */
  const malformed = (text: string): boolean =>
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(
      text,
    );
  const read = (text: string): [string, string][] => {
    const split = splitSourceLines(text);
    if (!split.ok) throw new Error("the text cannot be split into lines");
    return split.value.map((u) => [u.kind, u.normalized]);
  };

  it("composes each of them with the headings the code wrote and no other", () => {
    const next = generator(20231);
    // The first few that break the property: enough to see why.
    const broken: unknown[] = [];
    const note = (entry: unknown): void => {
      if (broken.length < 5) broken.push(entry);
    };
    let refusals = 0;
    let lone = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const sections = randomSections(next);
      const texts = sections.map((s) => s.text);
      const expectRefusal = texts.some(malformed);
      let composed;
      try {
        composed = composeSections(sections);
      } catch (caught) {
        // The one refusal the property allows: a lone surrogate, and only
        // that.
        if (
          !expectRefusal ||
          (caught as IntakeError).code !== "source-encoding"
        ) {
          note({ what: "another refusal", texts });
          refusals += 1;
        } else {
          lone += 1;
        }
        continue;
      }
      if (expectRefusal) note({ what: "a lone surrogate was composed", texts });
      const blocks = sections.map(
        (s, i) => `# ${s.name}\n\n${composed.rendered[i]!.bytes}`,
      );
      if (blocks.join("\n") !== composed.ticket) {
        note({ what: "not the blocks", texts });
      }
      const named = namedUnits(composed.ticket);
      if (!same(named, writtenHeadings(sections, blocks))) {
        note({ what: "boundary", texts, named });
      }
      // Every section reads in the ticket as it reads under its own heading.
      if (
        !same(
          read(composed.ticket),
          blocks.flatMap((b) => read(b)),
        )
      ) {
        note({ what: "read differently", texts });
      }
      const two = composed.lines.filter((u) => u.normalized === "MARK-two");
      if (two.length !== 1 || two[0]!.line <= named[named.length - 1]![1]) {
        note({ what: "last section", texts });
      }
    }
    expect(broken).toEqual([]);
    // The escapes cover every form these pieces make: a refusal here means
    // the escape fell behind the line model.
    expect(refusals).toBe(0);
    // Both halves are in the pieces: the refusal is reached, and so is the
    // composition of texts that hold a pair.
    expect(lone).toBeGreaterThan(50);
  });

  it("refuses exactly those the line model reads differently when nothing is escaped", () => {
    const next = generator(977);
    // The first few that break the property: enough to see why.
    const broken: unknown[] = [];
    const note = (entry: unknown): void => {
      if (broken.length < 5) broken.push(entry);
    };
    let forged = 0;
    let clean = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const sections = randomSections(next);
      const texts = sections.map((s) => s.text);
      const blocks = blocksOf(sections, verbatim);
      const differs = !same(
        namedUnits(blocks.join("\n")),
        writtenHeadings(sections, blocks),
      );
      let code: string | null = null;
      try {
        composeSections(sections, verbatim);
      } catch (caught) {
        code = (caught as IntakeError).code;
      }
      // A lone surrogate is refused before the reading is asked.
      if (texts.some(malformed)) {
        if (code !== "source-encoding") note({ texts, code });
        continue;
      }
      if (differs) forged += 1;
      else clean += 1;
      if (code !== (differs ? "section-forged" : null)) {
        note({ texts, differs, code });
      }
    }
    expect(broken).toEqual([]);
    expect(forged).toBeGreaterThan(100);
    expect(clean).toBeGreaterThan(100);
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

  it.each([
    ["UND_ERR_CONNECT_TIMEOUT"],
    ["UND_ERR_HEADERS_TIMEOUT"],
    ["UND_ERR_BODY_TIMEOUT"],
  ])(
    "refuses a request that hits a limit of the fetch of Node itself (%s) and says SPEC_GATE_GITHUB_TIMEOUT does not raise it",
    async (code) => {
      const limit = Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("x"), { code }),
      });
      for (const [i, route] of [
        { error: limit },
        { bodyError: limit },
      ].entries()) {
        const err = await refused(
          `sg-gh-nl-${code.slice(8, 10).toLowerCase()}-${i}`,
          {
            [ISSUE_PATH]: route,
            [COMMENTS_PATH]: { json: [] },
          },
        );
        expect(err.message).toContain(
          "timed out in the HTTP client of Node itself; SPEC_GATE_GITHUB_TIMEOUT does not raise this limit",
        );
      }
    },
  );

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

  it("asks for exactly 30 pages before it refuses past the page cap", async () => {
    const { repo } = await repoFixture();
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: (url) => fullPage(Number(url.searchParams.get("page"))),
    });
    const err = await refusal(run(repo, f, { id: "sg-gh-pages-30" }));
    expect(err.code).toBe("github-too-many-pages");
    const pages = f.calls.filter((c) => c.url.startsWith(COMMENTS_PATH));
    expect(pages).toHaveLength(30);
    expect(
      pages.map((c) => new URL(`http://x${c.url}`).searchParams.get("page")),
    ).toEqual(Array.from({ length: 30 }, (_, i) => String(i + 1)));
  });

  it("fetches the next page when a full page carries no Link header", async () => {
    const { repo } = await repoFixture();
    const one = fixture("comment.json");
    const full = Array.from({ length: 100 }, (_, i) => ({
      ...structuredClone(one),
      id: 40000 + i,
    }));
    const f = fakeFetch({
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: (url) =>
        url.searchParams.get("page") === "1"
          ? { json: full }
          : { json: [structuredClone(one)] },
    });
    const id = "sg-gh-full-no-link";
    await run(repo, f, { id });
    // Page one is full (100), so page two is asked for even without a link;
    // the title, the body, the 100 of page one and the one of page two.
    expect(
      f.calls.filter((c) => c.url.startsWith(COMMENTS_PATH)).map((c) => c.url),
    ).toEqual([
      `${COMMENTS_PATH}?per_page=100&page=1`,
      `${COMMENTS_PATH}?per_page=100&page=2`,
    ]);
    expect(readMeta(repo, id).sections).toHaveLength(103);
  });

  it("refuses a next link that names a page other than page plus one", async () => {
    const err = await refused("sg-gh-next-page", {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: (url) =>
        Number(url.searchParams.get("page")) === 1
          ? {
              ...fullPage(1),
              headers: {
                link: `<https://api.github.com${COMMENTS_PATH}?per_page=100&page=3>; rel="next"`,
              },
            }
          : { json: [] },
    });
    expect(err.code).toBe("github-request-failed");
    expect(err.message).toContain("next link names another page");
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

  it.each([
    ["leading spaces", `  ${TOKEN}`],
    ["a trailing line break", `${TOKEN}\n`],
    ["a trailing CRLF", `${TOKEN}\r\n`],
  ])(
    "%s around GITHUB_TOKEN: every request carries the token as if it had none",
    async (what, raw) => {
      const { repo } = await repoFixture();
      const f = fakeFetch(okRoutes(fixture("comments.json")));
      await run(repo, f, {
        id: `sg-gh-padded-${what.length}`,
        env: { GITHUB_TOKEN: raw },
      });
      expect(f.calls.length).toBeGreaterThan(1);
      for (const call of f.calls) {
        expect(call.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
      }
    },
  );

  it.each([["  "], ["\n"], [" \t\r\n"]])(
    "a GITHUB_TOKEN of whitespace only (%j) reads as no token: no Authorization header",
    async (raw) => {
      const { repo } = await repoFixture();
      const f = fakeFetch(okRoutes(fixture("comments.json")));
      await run(repo, f, {
        id: `sg-gh-blank-${raw.length}`,
        env: { GITHUB_TOKEN: raw },
      });
      expect(f.calls.length).toBeGreaterThan(1);
      for (const call of f.calls) {
        expect(Object.keys(call.headers)).not.toContain("Authorization");
      }
    },
  );

  it.each([
    ["10 seconds when unset", {}, 10_000],
    [
      "the value of SPEC_GATE_GITHUB_TIMEOUT",
      { SPEC_GATE_GITHUB_TIMEOUT: "7" },
      7000,
    ],
    ["not the git setting", { SPEC_GATE_GIT_TIMEOUT: "99" }, 10_000],
  ])("the limit of every request is %s", async (what, extra, timeoutMs) => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    try {
      const { repo } = await repoFixture();
      const f = fakeFetch(okRoutes(fixture("comments.json")));
      await run(repo, f, {
        id: `sg-gh-limit-${timeoutMs}-${what.length}`,
        env: { GITHUB_TOKEN: TOKEN, ...extra },
      });
      expect(f.calls.length).toBeGreaterThan(1);
      expect(spy.mock.calls).toEqual(f.calls.map(() => [timeoutMs]));
    } finally {
      spy.mockRestore();
    }
  });

  it.each([[""], ["3601"]])(
    "refuses SPEC_GATE_GITHUB_TIMEOUT=%j, naming the variable and not the value, before any request",
    async (raw) => {
      const { repo } = await repoFixture();
      const f = fakeFetch(okRoutes(fixture("comments.json")));
      const err = await refusal(
        run(repo, f, {
          id: "sg-gh-bad-limit",
          env: { GITHUB_TOKEN: TOKEN, SPEC_GATE_GITHUB_TIMEOUT: raw },
        }),
      );
      expect(err.code).toBe("bad-github-input");
      expect(err.message).toBe(
        "bad-github-input: SPEC_GATE_GITHUB_TIMEOUT must be a whole number of seconds from 1 to 3600, written in plain decimal digits",
      );
      expect(f.calls).toEqual([]);
    },
  );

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

  it("refuses a body that holds the token only in its JSON-escaped form", async () => {
    // A token with a quote: a body that repeats the escaped form passes the
    // reader's raw search of the parsed body, and only the guard on the
    // composed ticket catches it.
    const quoteToken = `unit"test-SENTINEL-4b7e`;
    const { repo } = await repoFixture();
    const issue = structuredClone(fixture("issue.json"));
    issue.body = `the value is unit\\"test-SENTINEL-4b7e in JSON`;
    const f = fakeFetch({
      [ISSUE_PATH]: { json: issue },
      [COMMENTS_PATH]: { json: [] },
    });
    const id = "sg-gh-token-escaped";
    const err = await refusal(
      run(repo, f, { id, env: { GITHUB_TOKEN: quoteToken } }),
    );
    expect(err.code).toBe("token-in-output");
    expect(err.message).toContain("ticket.md");
    expect(err.message).not.toContain(quoteToken);
    expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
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

  it("refuses an --api-url that carries a user or a password part", async () => {
    for (const apiUrl of [
      "https://user@api.invalid/v3",
      "https://:pw@api.invalid/v3",
      "https://user:pw@api.invalid/v3",
    ]) {
      const err = await refusal(
        intakeGithub({
          issue: `${REPO}#5`,
          id: "sg-gh-api-userinfo",
          repo: plainDir(),
          remote: "origin",
          raw: true,
          apiUrl,
          env: { GITHUB_TOKEN: TOKEN },
          fetch: fakeFetch({}).fetch,
        }),
      );
      expect(err.code, apiUrl).toBe("bad-github-input");
      expect(err.message).toContain("credentials");
      // The refusal names the guard, never the value it refused.
      expect(err.message).not.toContain("api.invalid");
    }
  });

  it("refuses an --api-url that carries a query or a fragment", async () => {
    for (const apiUrl of [
      "https://api.invalid/v3?per_page=2",
      "https://api.invalid/v3#next",
    ]) {
      const err = await refusal(
        intakeGithub({
          issue: `${REPO}#5`,
          id: "sg-gh-api-query",
          repo: plainDir(),
          remote: "origin",
          raw: true,
          apiUrl,
          env: { GITHUB_TOKEN: TOKEN },
          fetch: fakeFetch({}).fetch,
        }),
      );
      expect(err.code, apiUrl).toBe("bad-github-input");
      expect(err.message).toContain("credentials, a query or a fragment");
    }
  });

  it.each([
    ["a space", "not a header value 41"],
    ["a tab", "tab\tinside-41"],
    ["a non-ASCII character", "tök-en-41"],
    ["a control character", "con\u0001trol-41"],
    ["too many characters", "x".repeat(4097)],
  ])(
    "refuses a GITHUB_TOKEN that holds %s, names the variable and does not print it",
    async (_what, bad) => {
      const err = await refusal(
        intakeGithub({
          issue: `${REPO}#5`,
          id: "sg-gh-token-space",
          repo: plainDir(),
          remote: "origin",
          raw: true,
          env: { GITHUB_TOKEN: bad },
          fetch: fakeFetch({}).fetch,
        }),
      );
      expect(err.code).toBe("bad-github-input");
      expect(err.message).toBe(
        "bad-github-input: github: GITHUB_TOKEN must be printable ASCII without a space, 1 to 4096 characters",
      );
      expect(err.message).not.toContain(bad);
    },
  );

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

  it("refuses an empty or white space author login on the issue and on a comment", async () => {
    for (const login of ["", "   "]) {
      const noLogin = structuredClone(fixture("issue.json"));
      noLogin.user.login = login;
      const onIssue = await refused(`sg-gh-issue-login-${login.length}`, {
        [ISSUE_PATH]: { json: noLogin },
        [COMMENTS_PATH]: { json: [] },
      });
      expect(onIssue.code, JSON.stringify(login)).toBe("github-shape");
      expect(onIssue.message).toContain("the issue");

      const comments = structuredClone(fixture("comments.json")) as any[];
      comments[0].user.login = login;
      const onComment = await refused(
        `sg-gh-comment-login-${login.length}`,
        okRoutes(comments),
      );
      expect(onComment.code, JSON.stringify(login)).toBe("github-shape");
      expect(onComment.message).toContain("a comment");
    }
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

  it("refuses a section the line model cannot read, and writes nothing", async () => {
    const big = structuredClone(fixture("issue.json"));
    big.body = "a\n".repeat(600_000);
    const err = await refused("sg-gh-section-too-large", {
      [ISSUE_PATH]: { json: big },
      [COMMENTS_PATH]: { json: [] },
    });
    expect(err.code).toBe("input-too-large");
    expect(err.message).toContain("the text of section body is");
  });

  it("refuses an oversize section by its name before the scans read the secret and the NUL byte it holds, and writes nothing", async () => {
    const comments = [
      {
        user: { login: "dana", id: 101, type: "User" },
        body: "Real comment one.",
      },
      {
        user: { login: "otto", id: 202, type: "User" },
        body: `password = "supersecretvalue123"\na b\u0000c\n${"a\n".repeat(600_000)}`,
      },
    ];
    const err = await refused("sg-gh-oversize-secret", {
      [ISSUE_PATH]: { json: fixture("issue.json") },
      [COMMENTS_PATH]: { json: comments },
    });
    expect(err.code).toBe("input-too-large");
    expect(err.message).toContain("the text of section comment-2 is");
    expect(err.message).not.toContain("supersecretvalue123");
  });

  it("reads a section up to the size the line model reads under its heading", () => {
    const limit = MAX_INPUT_LENGTH - "# comment-7\n\n".length;
    expect(renderSection("x".repeat(limit), "comment-7")).toEqual({
      bytes: `${"x".repeat(limit)}\n`,
      escaped: false,
    });
    const err = thrown(() => renderSection("x".repeat(limit + 1), "comment-7"));
    expect(err.code).toBe("input-too-large");
    expect(err.message).toContain(
      `the text of section comment-7 is ${limit + 1} characters, the limit is ${limit}`,
    );
  });

  it("refuses an issue answer whose title is null, missing or not text", async () => {
    const titles: [string, unknown][] = [
      ["null", null],
      ["missing", undefined],
      ["number", 7],
    ];
    for (const [what, title] of titles) {
      const broken = structuredClone(fixture("issue.json"));
      // JSON.stringify leaves a key out when its value is undefined.
      broken.title = title;
      const err = await refused(`sg-gh-title-${what}`, {
        [ISSUE_PATH]: { json: broken },
        [COMMENTS_PATH]: { json: [] },
      });
      expect(err.code, what).toBe("github-shape");
      expect(err.message, what).toContain("title");
    }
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
      expect(meta.sections[3]!.divergence).toBe("no-living-owner");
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
      expect(done.stderr).toContain("SPEC_GATE_GITHUB_TIMEOUT");
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    }, 40_000);

    it("refuses a SPEC_GATE_GITHUB_TIMEOUT it cannot read with exit 2, naming the variable and not the value", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      const id = "sg-gh-cli-bad-limit";
      const done = await cli(flags(id, "--repo", repo), {
        ...process.env,
        GITHUB_TOKEN: TOKEN,
        SPEC_GATE_GITHUB_TIMEOUT: "12s",
      });
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("bad-github-input");
      expect(done.stderr).toContain("SPEC_GATE_GITHUB_TIMEOUT must be");
      expect(done.stderr).not.toContain("12s");
      expect(stub.hits).toEqual([]);
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    });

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

    it("never lets the token out on stdout or stderr, whatever argument held it", async () => {
      const withheld =
        "spec-gate: token-in-output: an output of intake github would hold " +
        "the token read from GITHUB_TOKEN; it is not printed and nothing is written\n";
      const guarded = (done: CliRun, id: string): void => {
        expect(done.code, id).toBe(2);
        expect(done.stdout, id).toBe("");
        expect(done.stderr, id).toBe(withheld);
        expect(done.stdout).not.toContain(TOKEN);
        expect(done.stderr).not.toContain(TOKEN);
      };

      // Placement 1: the token is the owner in <issue>, and the 404 message
      // would name the request path that holds it.
      {
        const { repo } = await repoFixture();
        stub.reset();
        stub.on(`/repos/${TOKEN}/widgets/issues/5`, {
          status: 404,
          json: { message: "Not Found" },
        });
        const id = "sg-gh-tok-owner";
        guarded(
          await cli([
            "intake",
            "github",
            `${TOKEN}/widgets#5`,
            "--id",
            id,
            "--repo",
            repo,
            "--api-url",
            stub.url,
          ]),
          id,
        );
        expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
      }

      // Placement 2: the whole <issue>: the bad-issue message would name it.
      {
        const { repo } = await repoFixture();
        stub.reset();
        const id = "sg-gh-tok-arg";
        guarded(
          await cli([
            "intake",
            "github",
            TOKEN,
            "--id",
            id,
            "--repo",
            repo,
            "--api-url",
            stub.url,
          ]),
          id,
        );
      }

      // Placement 3: --id: the invalid-spec-id message would name it.
      {
        const { repo } = await repoFixture();
        stub.reset();
        const id = "sg-gh-tok-id";
        guarded(
          await cli([
            "intake",
            "github",
            `${REPO}#5`,
            "--id",
            TOKEN,
            "--repo",
            repo,
            "--api-url",
            stub.url,
          ]),
          id,
        );
      }

      // Placement 4: part of --repo: the bad-repo message would name it.
      {
        stub.reset();
        const id = "sg-gh-tok-repo";
        guarded(
          await cli([
            "intake",
            "github",
            `${REPO}#5`,
            "--id",
            id,
            "--repo",
            `/nonexistent/${TOKEN}`,
            "--api-url",
            stub.url,
          ]),
          id,
        );
      }
    });

    it("withholds the token although GITHUB_TOKEN holds it with a line break around it", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      const done = await cli(
        [
          "intake",
          "github",
          `${REPO}#5`,
          "--id",
          TOKEN,
          "--repo",
          repo,
          "--api-url",
          stub.url,
        ],
        { ...process.env, GITHUB_TOKEN: `${TOKEN}\n` },
      );
      expect(done.code).toBe(2);
      expect(done.stdout).toBe("");
      expect(done.stderr).toBe(
        "spec-gate: token-in-output: an output of intake github would hold " +
          "the token read from GITHUB_TOKEN; it is not printed and nothing is written\n",
      );
    });

    it("refuses a list with more pages than the page cap with exit 2", async () => {
      const { repo } = await repoFixture();
      stub.reset();
      const one = fixture("comment.json");
      stub.on(ISSUE_PATH, { json: fixture("issue.json") });
      stub.on(COMMENTS_PATH, (hit) => {
        const page = Number(
          new URL(`http://x${hit.url}`).searchParams.get("page"),
        );
        return {
          json: Array.from({ length: 100 }, (_, i) => ({
            ...structuredClone(one),
            id: 50000 + page * 100 + i,
          })),
          headers: {
            link: `<${stub.url}${COMMENTS_PATH}?per_page=100&page=${page + 1}>; rel="next"`,
          },
        };
      });
      const id = "sg-gh-cli-pages";
      const done = await cli(flags(id, "--repo", repo));
      expect(done.code).toBe(2);
      expect(done.stderr).toContain("github-too-many-pages");
      expect(stub.hitsOf(COMMENTS_PATH)).toHaveLength(30);
      expect(fs.existsSync(sourceDir(repo, id))).toBe(false);
    }, 60_000);

    it("records the head of the --branch branch", async () => {
      const { repo, devHead } = await repoFixture();
      stub.reset();
      stub.on(ISSUE_PATH, { json: fixture("issue.json") });
      stub.on(COMMENTS_PATH, { json: [] });
      const id = "sg-gh-cli-branch";
      const done = await cli(flags(id, "--repo", repo, "--branch", "dev"));
      expect(done.code).toBe(0);
      const meta = readMeta(repo, id);
      expect(meta.base_commit).toBe(devHead);
      expect(meta.commands_ref).toBe(devHead);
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
        "--branch <name>",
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
