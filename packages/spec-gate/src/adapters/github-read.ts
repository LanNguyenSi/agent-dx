/**
 * The read-only request layer of the GitHub REST API (version
 * `2022-11-28`) for the verbs that read a source: the intake adapter of
 * `src/adapters/github.ts`.
 *
 * It sends `GET` and nothing else, and it reads one repository. It fails
 * closed: a status, a body or a next link it does not expect throws, and the
 * caller turns that into a refusal. It has no way to write: there is no
 * method to set, no body to send, and a redirect is never followed.
 *
 * The same guards hold here as in `src/host/github.ts`: the API root is
 * `https:` (or `http:` for a loopback host) and carries no credentials, a
 * query or a fragment; the token goes in the `Authorization` header of that
 * root only and an empty token sends no header at all; one request may take
 * `GITHUB_TIMEOUT_MS`; a body over `GITHUB_MAX_BODY_BYTES` is refused; a
 * list is read page by page at the caller's own path, at most
 * `GITHUB_MAX_PAGES` pages, and a body that repeats the token is never
 * handed on. Only the constants are shared: they are imported from
 * `github.ts`, so the limits of the two readers are one number; the request
 * machinery itself is not shared, and the two can drift in how they apply
 * it.
 *
 * The request machinery is not shared with `github.ts` by import: that file
 * is pinned line by line by `test/host/github-source.test.ts`, so its
 * closures cannot move out of it. What this module holds instead is the
 * smallest part of the same rules that a reader needs, and one guard more
 * than a reader has any use for: the method of a request.
 *
 * It sits with the adapter that uses it rather than in `src/host/`, because
 * `test/approve/docs.test.ts` pins `src/host/` to one module that may name a
 * connection at all: the adapter of the approval check. A second reader of
 * the host joins it beside its own caller instead of loosening that pin.
 *
 * Every error is one line: the method, the path the layer built, the status
 * and one fixed phrase. Never the token, a response body or a header.
 */
import {
  GITHUB_API_URL,
  GITHUB_API_VERSION,
  GITHUB_MAX_BODY_BYTES,
  GITHUB_MAX_PAGES,
  GITHUB_PAGE_SIZE,
  GITHUB_TIMEOUT_MS,
} from "../host/github.js";
import {
  GITHUB_TOKEN_REFUSAL,
  cause,
  reasonPhrase,
  requestTimeoutMs,
} from "../host/request-limits.js";

const OWNER_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
/** Printable ASCII without a space: what a header value can carry safely. */
const TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;
const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "[::1]", "localhost"];
/** The statuses that send a client to another address. None is followed. */
const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
/** One entry of a `Link` header: a target in angle brackets and its parameters. */
const LINK_ENTRY_RE =
  /\s*<([^<>]*)>((?:\s*;\s*[A-Za-z*]+\s*=\s*(?:"[^"]*"|[^",;\s]+))*)\s*(?:,|$)/y;
/** How a `Link` header names a repository by its numeric id. */
const REPOSITORY_ID_PATH_RE = /^\/repositories\/[1-9][0-9]*$/;
/** One parameter of a `Link` entry: its name and its value, quoted or bare. */
const LINK_PARAM_RE = /;\s*([A-Za-z*]+)\s*=\s*(?:"([^"]*)"|([^",;\s]+))/g;

/** What a request gave: a parsed body for 200, else one of the statuses asked for. */
export interface GitHubAnswer {
  readonly status: number;
  readonly json?: unknown;
  readonly link?: string | null;
}

export interface GitHubReadOptions {
  /** The repository the issue lies in: `<owner>/<name>`. */
  repository: string;
  /**
   * A token that may read the repository; the empty string reads
   * unauthenticated and sends no `Authorization` header.
   */
  token: string;
  /**
   * The API root. Default `https://api.github.com`. It must be `https:`;
   * `http:` is accepted for a loopback host only.
   */
  apiUrl?: string | undefined;
  /**
   * The time one request may take, headers and body together, in
   * milliseconds. Default `GITHUB_TIMEOUT_MS`.
   */
  timeoutMs?: number | undefined;
  /**
   * A replacement for the global `fetch`. A seam for tests only; every
   * request that comes through it is checked for its method here.
   */
  fetch: typeof globalThis.fetch;
}

export interface GitHubReader {
  /** The parsed API root. */
  readonly api: URL;
  /** The repository below the API root: `/repos/<owner>/<name>`. */
  readonly repositoryPath: string;
  /**
   * One GET of `path` (below the API root, with `query`). 200 gives the
   * parsed body and the `Link` header, a status in `mapped` gives that
   * status, anything else throws a `GitHubReadFailure`.
   */
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  get(path: string, query: string, mapped?: number[]): Promise<GitHubAnswer>;
  /**
   * Every entry of the list at `path`, all pages up to the page cap. A page
   * is the last one when it has no next link and is not full. The next page
   * is asked for at the caller's own path, never at the address a header
   * names; a list with more pages than the cap throws.
   */
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  list(path: string, mapped?: readonly number[]): Promise<unknown[]>;
}

/** The three facts of a read that failed, for the caller that names the failure. */
export interface GitHubReadFailureInfo {
  readonly path: string;
  /** The status that came back, or `null` when nothing came back at all. */
  readonly status: number | null;
  /** The fixed phrase of the guard that refused, or `null`. */
  readonly reason: string | null;
}

/**
 * The key the facts of a failure hide under. It is not enumerable, so an
 * error of this layer still has no own enumerable key: an error shows its
 * message and nothing else.
 */
const FAILURE_INFO = Symbol("githubReadFailure");

function readFailed(
  path: string,
  status: number | null,
  reason?: string,
): Error {
  const head =
    status === null
      ? `github: GET ${path} failed`
      : `github: GET ${path} answered ${status}`;
  const error = new Error(
    reason === undefined ? head : `${head} (${reasonPhrase(reason)})`,
  );
  Object.defineProperty(error, FAILURE_INFO, {
    value: { path, status, reason: reason ?? null },
  });
  return error;
}

/**
 * The facts of a failure this layer threw, or `null` for another error. The
 * caller names a refusal by them: a status, a redirect, a body over the cap,
 * a timeout and a list past the page cap are five different refusals.
 */
export function readFailureInfo(err: unknown): GitHubReadFailureInfo | null {
  if (!(err instanceof Error)) return null;
  const info = (err as { [FAILURE_INFO]?: GitHubReadFailureInfo })[
    FAILURE_INFO
  ];
  return info === undefined ? null : info;
}

/** The path of the address a request would go to, for a message that names no more. */
function pathOf(input: Parameters<typeof globalThis.fetch>[0]): string {
  try {
    return new URL(String(input)).pathname;
  } catch {
    return "/";
  }
}

/**
 * The fetch of a reader: the given one, wrapped so that no request but a GET
 * can leave. The method of the request the layer builds is `GET`, so the
 * guard refuses only a caller that asks for something else: a read has no
 * other way out.
 */
export function readOnlyFetch(
  fetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  if (typeof fetch !== "function") {
    throw new Error("github: no fetch is available");
  }
  return (input, init) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      throw readFailed(pathOf(input), null, `a ${method} request is refused`);
    }
    return fetch(input, { ...init, method: "GET" });
  };
}

/** `text` with its ASCII letters in lower case; a fold of another letter is another name. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `needle` occurs in a text or a key anywhere in a parsed JSON value. */
function holdsText(value: unknown, needle: string): boolean {
  const open: unknown[] = [value];
  while (open.length > 0) {
    const item = open.pop();
    if (typeof item === "string") {
      if (item.includes(needle)) return true;
    } else if (Array.isArray(item)) {
      for (const entry of item) open.push(entry);
    } else if (isRecord(item)) {
      for (const [key, entry] of Object.entries(item)) {
        if (key.includes(needle)) return true;
        open.push(entry);
      }
    }
  }
  return false;
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "TimeoutError"
  );
}

/** The API root as a parsed address, or a refusal that does not repeat it. */
function apiRootOf(apiUrl: string): URL {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error("github: apiUrl must be a URL");
  }
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(
      "github: apiUrl must be https (http only for a loopback host)",
    );
  }
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "github: apiUrl must not carry credentials, a query or a fragment",
    );
  }
  return url;
}

/**
 * The target of the `rel="next"` entry of a `Link` header: `null` without
 * such an entry, `undefined` when the header cannot be read as a list of
 * links or names two next pages.
 */
function nextTarget(header: string | null): string | null | undefined {
  if (header === null) return null;
  const entry = new RegExp(LINK_ENTRY_RE.source, LINK_ENTRY_RE.flags);
  let next: string | null = null;
  while (entry.lastIndex < header.length) {
    const m = entry.exec(header);
    if (m === null) return undefined;
    // The relation is the value of the first parameter named `rel`. Text
    // inside the quoted value of another parameter is not a parameter.
    const rel = [...m[2]!.matchAll(LINK_PARAM_RE)].find(
      (param) => param[1]!.toLowerCase() === "rel",
    );
    const names = (rel?.[2] ?? rel?.[3] ?? "").toLowerCase().split(/\s+/);
    if (!names.includes("next")) continue;
    if (next !== null) return undefined;
    next = m[1]!;
  }
  return next;
}

/**
 * A reader for one repository. `fetch` is guarded here, so a caller cannot
 * hand an unguarded one in by mistake.
 */
export function createGitHubReader(options: GitHubReadOptions): GitHubReader {
  if (!isRecord(options)) {
    throw new Error("github: options must be an object");
  }
  const { repository, token } = options;
  const [owner, name, ...rest] =
    typeof repository === "string" ? repository.split("/") : [];
  if (
    owner === undefined ||
    name === undefined ||
    rest.length > 0 ||
    !OWNER_RE.test(owner) ||
    !NAME_RE.test(name) ||
    name === "." ||
    name === ".."
  ) {
    throw new Error("github: repository must be <owner>/<name>");
  }
  // The empty token reads unauthenticated; any other text must be a header
  // value, and a token that is not a text at all is a configuration that
  // went wrong.
  if (typeof token !== "string" || (token !== "" && !TOKEN_RE.test(token))) {
    throw new Error(GITHUB_TOKEN_REFUSAL);
  }
  const { apiUrl } = options;
  const timeoutMs = requestTimeoutMs(options.timeoutMs, GITHUB_TIMEOUT_MS);
  // Only a missing option means the default: a value of another type, null
  // included, is a configuration that went wrong, not a wish for github.com.
  if (apiUrl !== undefined && typeof apiUrl !== "string") {
    throw new Error("github: apiUrl must be a URL");
  }
  const api = apiRootOf(apiUrl ?? GITHUB_API_URL);
  const send = readOnlyFetch(options.fetch);

  const prefix = api.pathname.replace(/\/+$/, "");
  const root = `${api.origin}${prefix}`;
  const repoPath = `/repos/${owner}/${name}`;

  /** The body of a 200 answer as JSON, read up to the cap. */
  async function bodyOf(response: Response, path: string): Promise<unknown> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        let step: { done: boolean; value?: Uint8Array };
        try {
          step = await reader.read();
        } catch (error) {
          throw readFailed(
            path,
            response.status,
            isTimeout(error) ? "timed out" : cause(error, "body not readable"),
          );
        }
        if (step.done || step.value === undefined) break;
        size += step.value.byteLength;
        if (size > GITHUB_MAX_BODY_BYTES) {
          void reader.cancel().catch(() => undefined);
          throw readFailed(path, response.status, "body over the size cap");
        }
        chunks.push(step.value);
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let json: unknown;
    try {
      json = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      throw readFailed(path, response.status, "invalid JSON");
    }
    // A body that repeats the token is not turned into values: a login or a
    // title read from it would carry the token into a file. The parsed texts
    // are searched, so an escape in the body hides nothing.
    if (token !== "" && holdsText(json, token)) {
      throw readFailed(path, response.status, "body repeats the token");
    }
    return json;
  }

  async function get(
    path: string,
    query: string,
    mapped: readonly number[] = [],
  ): Promise<GitHubAnswer> {
    let response: Response;
    try {
      response = await send(`${root}${path}${query}`, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          ...(token === "" ? {} : { Authorization: `Bearer ${token}` }),
          "User-Agent": "spec-gate",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const info = readFailureInfo(error);
      if (info !== null) throw error;
      throw readFailed(
        path,
        null,
        isTimeout(error) ? "timed out" : cause(error, "no answer"),
      );
    }
    const status = response.status;
    if (status === 200) {
      return {
        status,
        json: await bodyOf(response, path),
        link: response.headers.get("link"),
      };
    }
    void response.body?.cancel().catch(() => undefined);
    if (REDIRECT_STATUSES.includes(status)) {
      throw readFailed(path, status, "redirect refused");
    }
    if (
      (status === 403 || status === 429) &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after"))
    ) {
      throw readFailed(path, status, "rate limited");
    }
    if (mapped.includes(status)) return { status };
    throw readFailed(path, status);
  }

  /**
   * The address the `Link` header of a page of the list at `path` names as
   * the next page, or `null` without such a link. The link must stay on the
   * API origin and name the same list (by the repository's name or by its
   * numeric id).
   */
  function nextLink(link: string | null, path: string): URL | null {
    const target = nextTarget(link);
    if (target === null) return null;
    let url: URL | undefined;
    try {
      if (target !== undefined) url = new URL(target);
    } catch {
      url = undefined;
    }
    if (url === undefined) {
      throw readFailed(path, 200, "next link not readable");
    }
    if (
      url.origin !== api.origin ||
      url.username !== "" ||
      url.password !== ""
    ) {
      throw readFailed(path, 200, "next link leaves the API origin");
    }
    // The list below the repository, and the repository as the link names it.
    const tail = path.slice(repoPath.length);
    const below =
      url.pathname.startsWith(`${prefix}/`) && url.pathname.endsWith(tail)
        ? url.pathname.slice(prefix.length, url.pathname.length - tail.length)
        : null;
    const sameList =
      below !== null &&
      (asciiLower(below) === asciiLower(repoPath) ||
        REPOSITORY_ID_PATH_RE.test(below));
    if (!sameList) {
      throw readFailed(path, 200, "next link names another path");
    }
    return url;
  }

  /**
   * Whether the `Link` header of page `page` of `path` names a next page,
   * which must be page `page + 1` of the same list (see `nextLink`).
   */
  function hasNext(link: string | null, path: string, page: number): boolean {
    const url = nextLink(link, path);
    if (url === null) return false;
    const pages = url.searchParams.getAll("page");
    if (pages.length !== 1 || pages[0] !== String(page + 1)) {
      throw readFailed(path, 200, "next link names another page");
    }
    return true;
  }

  async function list(
    path: string,
    mapped: readonly number[] = [],
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const answer = await get(
        path,
        `?per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
        mapped,
      );
      if (answer.status !== 200) throw readFailed(path, answer.status);
      if (!Array.isArray(answer.json)) {
        throw readFailed(path, 200, "not a list");
      }
      for (const item of answer.json) items.push(item);
      const more =
        hasNext(answer.link ?? null, path, page) ||
        answer.json.length >= GITHUB_PAGE_SIZE;
      if (!more) return items;
      if (page >= GITHUB_MAX_PAGES) {
        throw readFailed(path, 200, "more pages than the page cap");
      }
    }
  }

  return { api, repositoryPath: repoPath, get, list };
}
