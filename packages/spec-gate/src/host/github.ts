/**
 * A host adapter for GitHub over its REST API (version `2022-11-28`).
 *
 * It supplies the typed facts of `HostAdapter` and nothing else, and fails
 * closed: an answer it does not expect makes the method throw, and the
 * approval check turns that into `host-failed`. It reads; it never writes
 * to the host.
 *
 * The token is sent only in the `Authorization` header, only to the API
 * origin given at construction, and only over TLS (or to a loopback
 * address). It is kept in a closure, so the adapter object does not hold
 * it. An error names the method, the path the adapter built, the status
 * and one fixed phrase: never the token, a response body or a header.
 *
 * `docs/approve.md` ("GitHub adapter") lists the endpoints, the mapping of
 * their fields and the limits.
 */
import type { TimedReview } from "../approve/facts.js";
import { isLogin } from "../approve/logins.js";
import { standingApprovals } from "../approve/reviews.js";
import {
  GITHUB_TOKEN_REFUSAL,
  cause,
  reasonPhrase,
  requestTimeoutMs,
} from "./request-limits.js";
import {
  REF_UPDATE_KINDS,
  REVIEW_STATES,
  reviewPathsOfOption,
  type CiRunAnswer,
  type Enforcement,
  type HostAdapter,
  type HostConfigCommit,
  type HostPullRequest,
  type HostRefUpdate,
  type HostReview,
  type HostTargetChange,
  type RefUpdateKind,
  type ReviewPath,
  type ReviewState,
} from "./types.js";

/** The API root used when `apiUrl` is not given. */
export const GITHUB_API_URL = "https://api.github.com";
/** The REST API version every request pins. */
export const GITHUB_API_VERSION = "2022-11-28";
/** The time one request may take by default, headers and body together. */
export const GITHUB_TIMEOUT_MS = 10_000;
/** The largest response body that is read. */
export const GITHUB_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** The number of entries asked for per page of a list. */
export const GITHUB_PAGE_SIZE = 100;
/** The most pages of one list that are read; a longer list throws. */
export const GITHUB_MAX_PAGES = 30;

export interface GitHubHostOptions {
  /** The repository the pull request targets: `<owner>/<name>`. */
  repository: string;
  /** The number of the pull request. */
  pullRequest: number;
  /** A token that may read the repository. */
  token: string;
  /**
   * The API root. Default `https://api.github.com`. It must be `https:`;
   * `http:` is accepted for a loopback host only.
   */
  apiUrl?: string;
  /**
   * The spec root of the repository (`specs_root` in the settings of the
   * default branch) whose review enforcement `reviewEnforcement` may be asked
   * about, besides `.spec-gate/`. Default `specs`. The adapter reads no
   * settings itself: whoever builds it says which root the check will ask
   * about, and a path outside that pair is refused.
   */
  specsRoot?: string;
  /**
   * The time one request may take, headers and body together, in
   * milliseconds. Default `GITHUB_TIMEOUT_MS`. The verbs set it from
   * `SPEC_GATE_GITHUB_TIMEOUT`.
   */
  timeoutMs?: number;
  /** A replacement for the global `fetch`. A seam for tests only. */
  fetch?: typeof globalThis.fetch;
}

const OWNER_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
/** Printable ASCII without a space: what a header value can carry safely. */
const TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;
const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "[::1]", "localhost"];
/** The statuses that send a client to another address. None is followed. */
const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** A branch name the approval check accepts in `refs/heads/<branch>`. */
const BRANCH_RE = /^[A-Za-z0-9._+/-]+$/;
/** The id of a workflow run: a positive integer in the safe range. */
const RUN_ID_RE = /^[1-9][0-9]{0,15}$/;
const RUN_URL_RE =
  /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/([1-9][0-9]{0,15})$/;
const TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
/** One entry of a `Link` header: a target in angle brackets and its parameters. */
const LINK_ENTRY_RE =
  /\s*<([^<>]*)>((?:\s*;\s*[A-Za-z*]+\s*=\s*(?:"[^"]*"|[^",;\s]+))*)\s*(?:,|$)/y;
/** How a `Link` header names a repository by its numeric id. */
const REPOSITORY_ID_PATH_RE = /^\/repositories\/[1-9][0-9]*$/;
/** The cursor a next link carries in `after`, for a list without page numbers. */
const CURSOR_RE = /^[A-Za-z0-9_=-]+$/;
/** One parameter of a `Link` entry: its name and its value, quoted or bare. */
const LINK_PARAM_RE = /;\s*([A-Za-z*]+)\s*=\s*(?:"([^"]*)"|([^",;\s]+))/g;
/**
 * The kinds of event that change the branch a pull request targets, as the
 * host names them: a change an account made, and a change the host made
 * itself (as after the branch below a stacked pull request went away).
 */
const TARGET_CHANGE_EVENTS: readonly string[] = [
  "base_ref_changed",
  "automatic_base_change_succeeded",
];

/** What a request gave: a parsed body for 200, else one of the statuses asked for. */
type Answer =
  | { status: 200; json: unknown; link: string | null }
  | { status: number; json?: undefined; link?: undefined };

/** A list, the mapped status that came instead, or `null` for a list past the page cap. */
type Listing =
  { ok: true; items: unknown[] } | { ok: false; status: number | null };

/** The reviews of a pull request, or the error that says why its list cannot be read as reviews. */
type Reviews =
  { ok: true; reviews: HostReview[] } | { ok: false; error: Error };

/** What one source says about a required review. */
type Evidence = "requires" | "none" | "unreadable";

function failure(path: string, status: number | null, reason?: string): Error {
  const head =
    status === null
      ? `github: GET ${path} failed`
      : `github: GET ${path} answered ${status}`;
  return new Error(
    reason === undefined ? head : `${head} (${reasonPhrase(reason)})`,
  );
}

/**
 * `text` with its ASCII letters in lower case. Names of owners and
 * repositories are compared this way: a letter outside ASCII that merely
 * folds to an ASCII letter is another name.
 */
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

function isCommitId(value: unknown): value is string {
  return typeof value === "string" && COMMIT_RE.test(value);
}

function isBranch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    BRANCH_RE.test(value) &&
    value.split("/").every((part) => part !== "" && !part.startsWith("."))
  );
}

/**
 * The instant an ISO 8601 date-time with seconds and a zone names, or
 * `null`. The rule of the approval check (`instantOf` there): a date or
 * time that does not exist is not rolled over.
 */
function instantOf(text: string): number | null {
  const m = TIME_RE.exec(text);
  if (m === null) return null;
  const written = m.slice(1, 7).map(Number);
  const [year, month, day, hour, minute, second] = written as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const back = [
    wall.getUTCFullYear(),
    wall.getUTCMonth() + 1,
    wall.getUTCDate(),
    wall.getUTCHours(),
    wall.getUTCMinutes(),
    wall.getUTCSeconds(),
  ];
  if (back.some((value, i) => value !== written[i])) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : null;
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
 * The run id `run` names for `repository` (lower case), or `null`. The
 * address form is read only when `addresses` is true: an address on
 * github.com names a run of that host, not of another API root.
 */
function runIdOf(
  run: unknown,
  repository: string,
  addresses: boolean,
): string | null {
  if (typeof run !== "string") return null;
  let id: string;
  if (RUN_ID_RE.test(run)) {
    id = run;
  } else {
    const m = addresses ? RUN_URL_RE.exec(run) : null;
    if (m === null) return null;
    if (asciiLower(`${m[1]}/${m[2]}`) !== repository) return null;
    id = m[3]!;
  }
  return Number.isSafeInteger(Number(id)) ? id : null;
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

/** What `connect` makes: the adapter, and the read of a branch's review enforcement it rests on. */
interface Connection {
  host: HostAdapter;
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  enforcementOf(branch: string): Promise<Enforcement>;
}

/**
 * Checks the options and makes the adapter of `createGitHubHost` together
 * with the read `readBranchReviewEnforcement` hands out. Nothing is sent
 * here: every read waits for its first call.
 */
function connect(options: GitHubHostOptions): Connection {
  if (!isRecord(options)) {
    throw new Error("github: options must be an object");
  }
  const { repository, pullRequest: pullNumber, token } = options;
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
  if (
    typeof pullNumber !== "number" ||
    !Number.isSafeInteger(pullNumber) ||
    pullNumber < 1
  ) {
    throw new Error("github: pullRequest must be a positive integer");
  }
  if (typeof token !== "string" || !TOKEN_RE.test(token)) {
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
  const reviewPaths = reviewPathsOfOption(options.specsRoot);
  const send = options.fetch ?? globalThis.fetch;
  if (typeof send !== "function") {
    throw new Error("github: no fetch is available");
  }

  const prefix = api.pathname.replace(/\/+$/, "");
  const root = `${api.origin}${prefix}`;
  const repoKey = asciiLower(`${owner}/${name}`);
  const repoPath = `/repos/${owner}/${name}`;
  const sameRepository = (fullName: unknown): boolean =>
    typeof fullName === "string" && asciiLower(fullName) === repoKey;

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
          throw failure(
            path,
            response.status,
            isTimeout(error) ? "timed out" : cause(error, "body not readable"),
          );
        }
        if (step.done || step.value === undefined) break;
        size += step.value.byteLength;
        if (size > GITHUB_MAX_BODY_BYTES) {
          void reader.cancel().catch(() => undefined);
          throw failure(path, response.status, "body over the size cap");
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
      throw failure(path, response.status, "invalid JSON");
    }
    // A body that repeats the token is not turned into values: a login or a
    // branch name read from it would carry the token into a report. The
    // parsed texts are searched, so an escape in the body hides nothing.
    if (holdsText(json, token)) {
      throw failure(path, response.status, "body repeats the token");
    }
    return json;
  }

  /**
   * One GET of `path` (below the API root, with `query`). 200 gives the
   * parsed body, a status in `mapped` gives that status, anything else
   * throws.
   */
  async function get(
    path: string,
    query: string,
    mapped: readonly number[] = [],
  ): Promise<Answer> {
    let response: Response;
    try {
      response = await send(`${root}${path}${query}`, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "spec-gate",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw failure(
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
      throw failure(path, status, "redirect refused");
    }
    if (
      (status === 403 || status === 429) &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after"))
    ) {
      throw failure(path, status, "rate limited");
    }
    if (mapped.includes(status)) return { status };
    throw failure(path, status);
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
      throw failure(path, 200, "next link not readable");
    }
    if (
      url.origin !== api.origin ||
      url.username !== "" ||
      url.password !== ""
    ) {
      throw failure(path, 200, "next link leaves the API origin");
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
      throw failure(path, 200, "next link names another path");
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
      throw failure(path, 200, "next link names another page");
    }
    return true;
  }

  /**
   * The cursor of the page after the one whose `Link` header is `link`, for
   * a list that hands on a cursor instead of a page number; `null` without
   * a next link. The link is checked as every next link is (`nextLink`).
   * Only the cursor is taken from it, and only in the form of a cursor: the
   * page itself is asked for at the adapter's own path.
   */
  function nextCursor(link: string | null, path: string): string | null {
    const next = nextLink(link, path);
    if (next === null) return null;
    const cursors = next.searchParams.getAll("after");
    if (cursors.length !== 1 || !CURSOR_RE.test(cursors[0]!)) {
      throw failure(path, 200, "next link names no cursor");
    }
    return cursors[0]!;
  }

  /**
   * Every entry of the list at `path`, all pages. A page is the last one
   * when it has no next link and is not full. The next page is asked for at
   * the adapter's own path, never at the address a header names.
   */
  async function list(
    path: string,
    mapped: readonly number[] = [],
    pastCap: "throw" | "report" = "throw",
  ): Promise<Listing> {
    const items: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const answer = await get(
        path,
        `?per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
        mapped,
      );
      if (answer.status !== 200) return { ok: false, status: answer.status };
      if (!Array.isArray(answer.json)) {
        throw failure(path, 200, "not a list");
      }
      for (const item of answer.json) items.push(item);
      const more =
        hasNext(answer.link ?? null, path, page) ||
        answer.json.length >= GITHUB_PAGE_SIZE;
      if (!more) return { ok: true, items };
      if (page >= GITHUB_MAX_PAGES) {
        if (pastCap === "report") return { ok: false, status: null };
        throw failure(path, 200, "more pages than the page cap");
      }
    }
  }

  /**
   * The entries of the list at `path` with `query`, for a list the host
   * pages by cursor and gives with the newest entry first: page after page
   * in the order of the host, from the first entry on with none left out.
   * A page is the last one when it has no next link. The list may end
   * before the host's does, in two cases, and what was read is then handed
   * on as it is: a full page without a next link, since no further page can
   * be asked for without a cursor, and a list of more pages than the cap.
   * The caller must not read the last entry as the end of the host's list.
   * A request that fails and a next link that fails its checks throw.
   */
  async function cursorList(path: string, query: string): Promise<unknown[]> {
    const entries: unknown[] = [];
    let after = "";
    for (let read = 1; ; read += 1) {
      const paged = `${query}&per_page=${GITHUB_PAGE_SIZE}${after}`;
      const { json: batch, link } = await get(path, paged);
      if (!Array.isArray(batch)) throw failure(path, 200, "no list");
      for (const entry of batch) entries.push(entry);
      const cursor = nextCursor(link ?? null, path);
      if (cursor === null) return entries;
      if (read >= GITHUB_MAX_PAGES) return entries;
      after = `&after=${encodeURIComponent(cursor)}`;
    }
  }

  /**
   * The submitted reviews of pull request `number`, all pages. A list that
   * arrives but cannot be read as reviews (an entry of another shape, more
   * pages than the cap) is reported, not thrown: the caller decides what an
   * unreadable list means. A request that fails throws.
   */
  async function readReviews(number: number): Promise<Reviews> {
    const path = `${repoPath}/pulls/${number}/reviews`;
    const unreadable = (reason: string): Reviews => ({
      ok: false,
      error: failure(path, 200, reason),
    });
    const listing = await list(path, [], "report");
    if (!listing.ok) return unreadable("more pages than the page cap");
    const reviews: HostReview[] = [];
    for (const entry of listing.items) {
      if (!isRecord(entry)) return unreadable("a review is no object");
      const state = entry.state;
      if (typeof state !== "string") {
        return unreadable("a review has no state");
      }
      // A pending review was never submitted: it is not a review.
      if (state === "PENDING") continue;
      if (!(REVIEW_STATES as readonly string[]).includes(state)) {
        return unreadable("a review has an unknown state");
      }
      const user = entry.user;
      const login = isRecord(user) ? user.login : undefined;
      const commit = entry.commit_id;
      const submittedAt = entry.submitted_at;
      if (!isLogin(login)) return unreadable("a review has no login");
      if (!isCommitId(commit)) {
        return unreadable("a review has no commit");
      }
      if (typeof submittedAt !== "string" || instantOf(submittedAt) === null) {
        return unreadable("a review has no submission time");
      }
      reviews.push({
        login,
        state: state as ReviewState,
        commit,
        submittedAt,
      });
    }
    return { ok: true, reviews };
  }

  async function readPullRequest(): Promise<{
    pull: HostPullRequest;
    branch: string;
  }> {
    const path = `${repoPath}/pulls/${pullNumber}`;
    const { json } = await get(path, "");
    if (!isRecord(json)) throw failure(path, 200, "not an object");
    const user = json.user;
    const head = json.head;
    const base = json.base;
    const author = isRecord(user) ? user.login : undefined;
    const headSha = isRecord(head) ? head.sha : undefined;
    const baseSha = isRecord(base) ? base.sha : undefined;
    const baseRef = isRecord(base) ? base.ref : undefined;
    const baseRepo = isRecord(base) ? base.repo : undefined;
    const isMerged = json.merged;
    const mergeSha = json.merge_commit_sha;
    if (json.number !== pullNumber) {
      throw failure(path, 200, "another pull request number");
    }
    if (!isLogin(author)) throw failure(path, 200, "no author login");
    if (!isCommitId(headSha)) throw failure(path, 200, "no head commit");
    if (!isCommitId(baseSha)) throw failure(path, 200, "no base commit");
    if (!isBranch(baseRef)) throw failure(path, 200, "no base branch");
    if (!isRecord(baseRepo) || !sameRepository(baseRepo.full_name)) {
      throw failure(path, 200, "the base is in another repository");
    }
    // Merged is what the host says in so many words, a boolean. For an open
    // pull request `merge_commit_sha` is the trial merge the host computed,
    // which is on no branch: it is read for a merged pull request only.
    if (typeof isMerged !== "boolean") {
      throw failure(path, 200, "no merged state");
    }
    let landed: string | null = null;
    if (isMerged) {
      if (!isCommitId(mergeSha)) throw failure(path, 200, "no merge commit");
      landed = mergeSha;
    }
    return {
      pull: {
        number: pullNumber,
        author,
        head: headSha,
        base: baseSha,
        targetRef: `refs/heads/${baseRef}`,
        merged: isMerged,
        mergeCommit: landed,
      },
      branch: baseRef,
    };
  }

  let pullOnce: ReturnType<typeof readPullRequest> | undefined;
  const pullRequestOnce = () => (pullOnce ??= readPullRequest());

  /** What the active rules of rulesets say for `branch`. */
  async function rulesetEvidence(branch: string): Promise<Evidence> {
    const path = `${repoPath}/rules/branches/${branch}`;
    const listing = await list(path, [403, 404]);
    if (!listing.ok) return "unreadable";
    let requires = false;
    for (const rule of listing.items) {
      if (!isRecord(rule)) throw failure(path, 200, "a rule is no object");
      const type = rule.type;
      if (typeof type !== "string") {
        throw failure(path, 200, "a rule has no type");
      }
      if (type !== "pull_request") continue;
      const parameters = rule.parameters;
      if (parameters === undefined) continue;
      const count = isRecord(parameters)
        ? parameters.required_approving_review_count
        : undefined;
      if (typeof count !== "number" || !Number.isSafeInteger(count)) {
        throw failure(path, 200, "a pull request rule has no review count");
      }
      if (count >= 1) requires = true;
    }
    return requires ? "requires" : "none";
  }

  /** What the classic branch protection of `branch` says. */
  async function protectionEvidence(branch: string): Promise<Evidence> {
    const path = `${repoPath}/branches/${branch}/protection`;
    const answer = await get(path, "", [403, 404]);
    // 404 is the answer for a branch without protection and for a token
    // that may not see it; the two are not told apart.
    if (answer.status !== 200) return "unreadable";
    if (!isRecord(answer.json)) throw failure(path, 200, "not an object");
    const reviews = answer.json.required_pull_request_reviews;
    if (reviews === undefined || reviews === null) return "none";
    if (!isRecord(reviews)) {
      throw failure(path, 200, "the review settings are no object");
    }
    const count = reviews.required_approving_review_count;
    if (count === undefined) return "none";
    if (typeof count !== "number" || !Number.isSafeInteger(count)) {
      throw failure(path, 200, "the review count is no integer");
    }
    return count >= 1 ? "requires" : "none";
  }

  /** Whether a review is enforced on `branch`: the rulesets first, then the classic protection. */
  async function enforcementOf(branch: string): Promise<Enforcement> {
    const rulesets = await rulesetEvidence(branch);
    if (rulesets === "requires") return "enforced";
    const protection = await protectionEvidence(branch);
    if (protection === "requires") return "enforced";
    return rulesets === "none" && protection === "none"
      ? "not-enforced"
      : "unknown";
  }

  async function readEnforcement(): Promise<Enforcement> {
    const { branch } = await pullRequestOnce();
    return enforcementOf(branch);
  }

  let enforcementOnce: Promise<Enforcement> | undefined;

  /**
   * The login of the latest approval of commit `head` that stood when the
   * pull request was merged at `mergedAt`, by the rule of the approval
   * check; `null` without one. A review after the merge did not let the
   * change in, and an approval of another commit is not an approval of what
   * was merged.
   */
  function latestApprover(
    reviews: readonly HostReview[],
    head: string,
    mergedAt: number,
  ): string | null {
    const timed: TimedReview[] = reviews
      .map((review, index) => ({
        ...review,
        at: instantOf(review.submittedAt)!,
        index,
      }))
      .filter((review) => review.at <= mergedAt);
    let best: { login: string; at: number } | null = null;
    for (const approval of standingApprovals(timed)) {
      if (approval.commit !== head) continue;
      // The login is the one of the account's latest approval, so the
      // latest approval under that login is the one that stands.
      const at = timed
        .filter((r) => r.state === "APPROVED" && r.login === approval.login)
        .reduce((max, r) => Math.max(max, r.at), -Infinity);
      if (best === null || at > best.at) best = { login: approval.login, at };
    }
    return best?.login ?? null;
  }

  /**
   * The merged pull request into `branch` whose merge commit is `commit`:
   * its number, its head commit and its merge time as the host gave them;
   * `null` when there is none or more than one.
   */
  async function mergedPullOf(
    commit: string,
    branch: string,
  ): Promise<{ number: number; head: unknown; mergedAt: string } | null> {
    const path = `${repoPath}/commits/${commit}/pulls`;
    const listing = await list(path);
    if (!listing.ok) throw failure(path, listing.status);
    const merged: { number: number; head: unknown; mergedAt: string }[] = [];
    for (const entry of listing.items) {
      if (!isRecord(entry)) {
        throw failure(path, 200, "a pull request is no object");
      }
      const number = entry.number;
      const head = entry.head;
      const mergedAt = entry.merged_at;
      const mergeCommit = entry.merge_commit_sha;
      const base = entry.base;
      const baseRef = isRecord(base) ? base.ref : undefined;
      const baseRepo = isRecord(base) ? base.repo : undefined;
      if (
        typeof number !== "number" ||
        !Number.isSafeInteger(number) ||
        number < 1 ||
        (mergedAt !== null && typeof mergedAt !== "string") ||
        (mergeCommit !== null && typeof mergeCommit !== "string") ||
        typeof baseRef !== "string" ||
        !isRecord(baseRepo) ||
        typeof baseRepo.full_name !== "string"
      ) {
        throw failure(path, 200, "a pull request has an unexpected shape");
      }
      if (
        mergedAt !== null &&
        mergeCommit === commit &&
        baseRef === branch &&
        sameRepository(baseRepo.full_name)
      ) {
        merged.push({
          number,
          head: isRecord(head) ? head.sha : undefined,
          mergedAt,
        });
      }
    }
    return merged.length === 1 ? merged[0]! : null;
  }

  const host: HostAdapter = {
    async pullRequest(): Promise<HostPullRequest> {
      return { ...(await pullRequestOnce()).pull };
    },

    async reviews(): Promise<HostReview[]> {
      // A review that cannot be read is never dropped: the reviews that
      // remain would tell another story.
      const read = await readReviews(pullNumber);
      if (!read.ok) throw read.error;
      return read.reviews;
    },

    async reviewEnforcement(path: ReviewPath): Promise<Enforcement> {
      if (!reviewPaths.includes(path)) {
        throw new Error("github: reviewEnforcement was asked for another path");
      }
      // Rulesets and branch protection hold for the whole branch, so the
      // answer is the same for every path.
      return (enforcementOnce ??= readEnforcement());
    },

    async lastConfigCommit(): Promise<HostConfigCommit> {
      const { branch } = await pullRequestOnce();
      const path = `${repoPath}/commits`;
      const { json } = await get(
        path,
        `?sha=${encodeURIComponent(branch)}&path=.spec-gate&per_page=1`,
      );
      if (!Array.isArray(json)) throw failure(path, 200, "not a list");
      if (json.length === 0) return { commit: null, approver: null };
      const first: unknown = json[0];
      const commit = isRecord(first) ? first.sha : undefined;
      if (!isCommitId(commit)) throw failure(path, 200, "no commit id");
      const merged = await mergedPullOf(commit, branch);
      if (merged === null) return { commit, approver: null };
      // Without the commit that was merged and the time of the merge no
      // approval can be tied to the change: the approver is unknown.
      const mergedAt = instantOf(merged.mergedAt);
      if (!isCommitId(merged.head) || mergedAt === null) {
        return { commit, approver: null };
      }
      // Unknown is an answer here, so reviews that cannot be read do not
      // fail the fact for every pull request of the repository.
      const read = await readReviews(merged.number);
      if (!read.ok) return { commit, approver: null };
      return {
        commit,
        approver: latestApprover(read.reviews, merged.head, mergedAt),
      };
    },

    async ciRunStatus(commit: string, run: string): Promise<CiRunAnswer> {
      const unverified: CiRunAnswer = {
        status: "unverified",
        conclusion: null,
      };
      if (!isCommitId(commit)) return unverified;
      const id = runIdOf(run, repoKey, api.origin === GITHUB_API_URL);
      if (id === null) return unverified;
      const path = `${repoPath}/actions/runs/${id}`;
      const answer = await get(path, "", [404]);
      if (answer.status !== 200) return unverified;
      const json = answer.json;
      if (!isRecord(json)) throw failure(path, 200, "not an object");
      const runId = json.id;
      const headSha = json.head_sha;
      const status = json.status;
      const repo = json.repository;
      const fullName = isRecord(repo) ? repo.full_name : undefined;
      if (
        typeof runId !== "number" ||
        typeof headSha !== "string" ||
        (status !== null && typeof status !== "string") ||
        typeof fullName !== "string"
      ) {
        throw failure(path, 200, "a run has an unexpected shape");
      }
      if (
        String(runId) !== id ||
        !sameRepository(fullName) ||
        headSha !== commit ||
        status !== "completed"
      ) {
        return unverified;
      }
      // How the whole run ended; a missing or odd value is no conclusion,
      // which the caller reads as a run that fits no result.
      const conclusion = json.conclusion;
      return {
        status: "verified",
        conclusion: typeof conclusion === "string" ? conclusion : null,
      };
    },

    async targetRefUpdates(): Promise<HostRefUpdate[]> {
      const { branch } = await pullRequestOnce();
      const ref = `refs/heads/${branch}`;
      const path = `${repoPath}/activity`;
      const listed = await cursorList(path, `?ref=${encodeURIComponent(ref)}`);
      const updates: HostRefUpdate[] = [];
      // An entry that cannot be read is never dropped: without it the
      // entries that remain would name another commit for a time.
      for (const update of listed) {
        if (!isRecord(update)) {
          throw failure(path, 200, "an update is no object");
        }
        const before = update.before;
        const after = update.after;
        const at = update.timestamp;
        const kind = update.activity_type;
        // The host is asked for one branch; an entry of another one shows
        // that it answered another question.
        if (update.ref !== ref) {
          throw failure(path, 200, "an update of another ref");
        }
        if (!isCommitId(before) || !isCommitId(after)) {
          throw failure(path, 200, "an update has no commit");
        }
        if (typeof at !== "string" || instantOf(at) === null) {
          throw failure(path, 200, "an update has no time");
        }
        if (!(REF_UPDATE_KINDS as readonly unknown[]).includes(kind)) {
          throw failure(path, 200, "an update of an unknown kind");
        }
        updates.push({ before, after, at, kind: kind as RefUpdateKind });
      }
      return updates;
    },

    async targetChanges(): Promise<HostTargetChange[]> {
      // A pull request is an issue of the same number, and the events of
      // that issue are the host's record of what happened to it. The list
      // is read to its end or not at all: past the page cap it throws.
      const path = `${repoPath}/issues/${pullNumber}/events`;
      const events = await list(path);
      if (!events.ok) throw failure(path, events.status);
      const changes: HostTargetChange[] = [];
      let merged = false;
      // An event that cannot be read is never dropped, whatever kind it
      // names: it could be the change of the target that follows a review.
      for (const event of events.items) {
        if (!isRecord(event)) {
          throw failure(path, 200, "an event is no object");
        }
        const kind = event.event;
        const created = event.created_at;
        if (typeof kind !== "string") {
          throw failure(path, 200, "an event has no kind");
        }
        if (typeof created !== "string" || instantOf(created) === null) {
          throw failure(path, 200, "an event has no time");
        }
        if (kind === "merged") merged = true;
        if (!TARGET_CHANGE_EVENTS.includes(kind)) continue;
        changes.push({ at: created });
      }
      // The list is asked for in the merged mode, and the host writes an event
      // of its own when it merges a pull request. A list without that event
      // does not reach the merge: what it lacks could hold a change of the
      // target, so it is no record, however complete it looks.
      if (!merged) {
        throw failure(path, 200, "the events do not reach the merge");
      }
      return changes;
    },
  };
  return { host, enforcementOf };
}

/**
 * A `HostAdapter` for one pull request of one GitHub repository.
 *
 * One adapter is one view: it asks for the pull request and for the review
 * enforcement of its target branch once and keeps the answer (a failure
 * too), so the branch whose enforcement it reports is the branch it reports
 * as the target. Make a new adapter for a new check.
 */
export function createGitHubHost(options: GitHubHostOptions): HostAdapter {
  return connect(options).host;
}

/** The options of `readBranchReviewEnforcement`: those of the adapter, with a branch in place of the pull request. */
export type GitHubBranchOptions = Omit<GitHubHostOptions, "pullRequest"> & {
  /** The branch whose review enforcement is read. */
  branch: string;
};

/**
 * The pull request number of a connection that is never asked about a pull
 * request (the branch-level read below, and an adapter that is only asked
 * about CI runs): the largest number that stays exact, so a wrong call reads
 * a pull request that does not exist instead of a real one.
 */
export const NO_PULL_REQUEST = Number.MAX_SAFE_INTEGER;

/**
 * Whether the host enforces a review on one branch of a repository, read
 * without a pull request: the two sources `reviewEnforcement` reads, for the
 * branch the caller names, and nothing else: the rules of the branch (a
 * list, read page by page) and, when they do not prove the review, its
 * classic protection. Options that do not fit are refused before anything
 * is sent, as by `createGitHubHost`. The read does not check that the
 * branch exists.
 */
export function readBranchReviewEnforcement(
  options: GitHubBranchOptions,
): Promise<Enforcement> {
  const { enforcementOf } = connect({
    ...options,
    pullRequest: NO_PULL_REQUEST,
  });
  const { branch: asked } = options;
  if (!isBranch(asked)) {
    throw new Error("github: branch must be the name of a branch");
  }
  return enforcementOf(asked);
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "TimeoutError"
  );
}
