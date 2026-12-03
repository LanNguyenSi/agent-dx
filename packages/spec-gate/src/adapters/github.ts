/**
 * The github adapter of intake.
 *
 * `spec-gate intake github <owner>/<name>#<number> --id <spec-id>` (or
 * `--github-repo <owner>/<name>` with the number alone) creates
 * `specs/<id>/source/` in the target repository from one GitHub issue: its
 * title, its body and its comments become the sections of `ticket.md`, and
 * `meta.json` records the issue URL, one section per title, body and comment
 * with its author, and the base and command-set commits of the target
 * repository. Everything that does not depend on the adapter (the secret
 * scan, the meta model, the remote head, the writing) is the shared code of
 * `src/intake/`.
 *
 * Four rules govern the whole command:
 * - The adapter reads and never writes to the host: `GET` only, with no
 *   option that could send anything else (`src/adapters/github-read.ts`).
 * - The token is the environment variable `GITHUB_TOKEN` and nothing else:
 *   there is no option for it, an empty variable reads unauthenticated, and
 *   no output and no written file holds it (`holdsToken` of `src/cli-host.ts`
 *   is the last check before a write).
 * - Issue content is data. No link in it is followed, nothing it names is
 *   downloaded, its attachments are not even listed, and the secret scan
 *   refuses credentials before anything is written.
 * - `base_commit` and `commands_ref` are set by code only: they are the head
 *   of the remote default branch (or of the branch `--branch` names) after a
 *   fetch, as with the file adapter.
 *
 * A comment whose author is not the author of the issue is a divergence
 * candidate with no living owner: its section in `meta.json` carries
 * `divergence: "no-living-owner"`, because nothing in the source says who
 * speaks for the repository there. The same holds for every comment when the
 * author of the issue is `ghost`: that login names no living account, so
 * even a comment of the author itself has no owner.
 *
 * Host text is data, but it is written under `# <name>` headings: a line of
 * it that reads as a section heading is written with a leading backslash,
 * and a section whose text ends inside an open code fence gets a closing
 * fence, so that no host text can forge a section boundary. A section that
 * was changed this way is recorded with `escaped: true`.
 *
 * Every failure path writes nothing: the issue and its comments are read,
 * scanned and composed in memory before the first byte is written, and a
 * write that fails half way is removed again by `writeSource`.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { isLogin } from "../approve/logins.js";
import { holdsToken, readToken, TOKEN_VARIABLE } from "../cli-host.js";
import {
  isSpecId,
  MAX_SPEC_ID_LENGTH,
  splitSourceLines,
} from "../formats/index.js";
import { createGitHubReader, readFailureInfo } from "./github-read.js";
import {
  assertScannableText,
  DIVERGENCE_NO_LIVING_OWNER,
  errnoCode,
  findSecret,
  gitToplevel,
  IntakeError,
  remoteBaseCommit,
  resolveGitTimeoutMs,
  serializeMeta,
  sha256Hex,
  writeSource,
} from "../intake/index.js";
import type {
  SourceLineRef,
  SourceMeta,
  SourceSection,
  WriteHooks,
} from "../intake/index.js";
import type { IntakeRun } from "./file.js";

/** `<owner>/<name>#<number>`: the one argument form that names a repository itself. */
const ISSUE_RE =
  /^([A-Za-z0-9_][A-Za-z0-9_-]{0,38})\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,14})$/;
/** A bare issue number, only read together with `--github-repo`. */
const NUMBER_RE = /^[1-9][0-9]{0,14}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `text` with its ASCII letters in lower case. GitHub logins are compared
 * this way: a letter outside ASCII that merely folds to an ASCII letter is
 * another name.
 */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** The repository and number the argument and `--github-repo` give, or a refusal. */
function parseIssue(
  issue: string,
  githubRepo: string | undefined,
): { repository: string; number: number } {
  const number = ISSUE_RE.exec(issue);
  if (number !== null) {
    if (githubRepo !== undefined) {
      throw new IntakeError(
        "bad-issue",
        `<issue> names the repository itself; --github-repo is only for a bare number`,
      );
    }
    if (number[2] === "." || number[2] === "..") {
      throw new IntakeError(
        "bad-issue",
        `${JSON.stringify(issue)} names no repository`,
      );
    }
    const value = Number(number[3]!);
    if (!Number.isSafeInteger(value)) {
      throw new IntakeError(
        "bad-issue",
        `${JSON.stringify(issue)} names an issue number too large to read`,
      );
    }
    return { repository: `${number[1]}/${number[2]}`, number: value };
  }
  if (githubRepo === undefined) {
    throw new IntakeError(
      "bad-issue",
      `${JSON.stringify(issue)} is not <owner>/<name>#<number>, and a bare number needs --github-repo`,
    );
  }
  if (!NUMBER_RE.test(issue)) {
    throw new IntakeError(
      "bad-issue",
      `with --github-repo, <issue> must be the issue number alone (a positive integer)`,
    );
  }
  const value = Number(issue);
  if (!Number.isSafeInteger(value)) {
    throw new IntakeError(
      "bad-issue",
      `${JSON.stringify(issue)} names an issue number too large to read`,
    );
  }
  return { repository: githubRepo, number: value };
}

/** True when something (also a dangling symlink) is at `p`. */
function pathTaken(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveRepoDir(
  repo: string | undefined,
  timeoutMs: number,
): Promise<string> {
  if (repo === undefined) return gitToplevel(process.cwd(), timeoutMs);
  try {
    if (!fs.statSync(repo).isDirectory()) {
      throw new IntakeError("bad-repo", "not a directory");
    }
  } catch (err) {
    throw new IntakeError(
      "bad-repo",
      `--repo ${JSON.stringify(repo)} is not a directory${err instanceof IntakeError ? "" : ` (${errnoCode(err)})`}`,
    );
  }
  return path.resolve(repo);
}

/** The refusal a status the caller asked for by name gives. */
function statusRefusal(status: number): string {
  return status === 401
    ? "github-unauthorized"
    : status === 403
      ? "github-forbidden"
      : status === 404
        ? "github-not-found"
        : "github-request-failed";
}

/** The refusal that names a failed read by the guard that refused it. */
function githubError(err: unknown): IntakeError {
  const info = readFailureInfo(err);
  if (info === null) {
    return new IntakeError("github-request-failed", String(err));
  }
  const message = err instanceof Error ? err.message : String(err);
  const code =
    info.reason === "redirect refused"
      ? "github-redirect"
      : info.reason === "body over the size cap"
        ? "github-body-too-large"
        : info.reason === "timed out"
          ? "github-timeout"
          : info.reason === "more pages than the page cap"
            ? "github-too-many-pages"
            : info.reason === "rate limited"
              ? "github-rate-limited"
              : statusRefusal(info.status ?? 0);
  return new IntakeError(code, message);
}

/** The issue URL `origin` records: built by code from the repository and number. */
function issueUrl(
  apiOrigin: string,
  repository: string,
  number: number,
): string {
  const host = new URL(apiOrigin);
  // api.github.com serves its issues at github.com; another root's web
  // address is unknown to spec-gate, so its own origin stands.
  const web =
    host.origin === "https://api.github.com"
      ? "https://github.com"
      : host.origin;
  return `${web}/${repository}/issues/${number}`;
}

/** One section of `ticket.md`: a title, a body or a comment, with what is recorded of it. */
export interface TicketSection {
  name: string;
  author: string;
  /** The text as the host gave it; `renderSection` decides what stands in the file. */
  text: string;
  divergence: boolean;
}

/**
 * What the code itself writes as a heading: the unit text of a section
 * heading in the line model. A host line that reads as one of these units
 * would put a second boundary of the same name into the source ledger.
 */
const SECTION_UNIT_RE = /^(?:title|body|comment-[0-9]+)$/;
/** An ATX heading in CommonMark terms: `#` to `######`, then a space, a tab or the line end. */
const ATX_HEADING_RE = /^[ \t]*#{1,6}(?:[ \t]|$)/;
/** The underline of a setext heading: `=` or `-` only, up to three spaces before it. */
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** A fence opener: up to three spaces, then three or more of one character. */
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The opener of the fence that is still open at the end of `lines`, or `null`
 * when no fence stands open: the opener line and its matching closer cancel,
 * anything else in between holds the fence open (as CommonMark counts it, and
 * as `splitSourceLines` reads it).
 */
function openFence(lines: readonly string[]): string | null {
  let open: string | null = null;
  for (const line of lines) {
    if (open === null) {
      const m = FENCE_OPEN_RE.exec(line);
      // A backtick fence holds no backtick in its info string.
      if (
        m !== null &&
        !(m[1]![0] === "`" && line.includes("`", m[0].length))
      ) {
        open = m[1]!;
      }
    } else {
      const closer = new RegExp(
        `^ {0,3}${open[0] === "`" ? "`" : "~"}{${open.length},}\\s*$`,
      );
      if (closer.test(line)) open = null;
    }
  }
  return open;
}

/**
 * The section text as it stands in `ticket.md`. CRLF and CR line endings
 * become LF and the trailing white space is removed. A host line is written
 * with a leading backslash when it reads as a heading or starts one:
 * - the project's own line model reads it as a unit that is one of the
 *   heading names (`# comment-2`, but also `   # comment-2`, `> # comment-2`,
 *   `**comment-2**` or a bare `comment-2`: `splitSourceLines` is asked, not a
 *   second pattern);
 * - it is an ATX heading, whatever its text;
 * - it is followed by a setext underline.
 * A line inside a code fence is code, not a heading, and stays as it is. A
 * text that ends inside an open fence is closed by a fence of the same
 * character and length. `escaped` says whether one of these changed the text.
 */
export function renderSection(text: string): {
  bytes: string;
  escaped: boolean;
} {
  const normal = text.replace(/\r\n?/g, "\n").trimEnd();
  const split = splitSourceLines(normal);
  if (!split.ok) {
    throw new IntakeError(
      split.errors[0]?.code ?? "invalid-source",
      split.errors[0]?.message ?? "the issue text cannot be split into lines",
    );
  }
  // The lines the line model reads as text (a fenced line is never one), and
  // those among them that it reads as a heading name.
  const textLines = new Set<number>();
  const namedLines = new Set<number>();
  for (const unit of split.value) {
    if (unit.kind !== "text") continue;
    textLines.add(unit.line);
    if (SECTION_UNIT_RE.test(unit.normalized)) namedLines.add(unit.line);
  }
  const source = normal.split("\n");
  let escaped = false;
  const lines = source.map((line, i) => {
    if (!textLines.has(i + 1)) return line;
    const next = source[i + 1];
    if (
      namedLines.has(i + 1) ||
      ATX_HEADING_RE.test(line) ||
      (next !== undefined && SETEXT_UNDERLINE_RE.test(next))
    ) {
      escaped = true;
      return `\\${line}`;
    }
    return line;
  });
  const open = openFence(lines);
  if (open !== null) {
    lines.push(open);
    escaped = true;
  }
  return { bytes: `${lines.join("\n")}\n`, escaped };
}

/**
 * The bytes one section adds to `ticket.md`: its heading, a blank line, and
 * its rendered text. The hash of a section is the hash of the rendered text.
 */
function blockOf(section: TicketSection): string {
  return `# ${section.name}\n\n${renderSection(section.text).bytes}`;
}

/**
 * `ticket.md` of an issue intake: one block per section, in the order they
 * are given, a blank line between two blocks. Headings and closing fences
 * are the only lines the code writes: the rest of a section is the host's
 * text with only `renderSection`'s escapes applied to it.
 */
export function composeTicket(sections: readonly TicketSection[]): string {
  return sections.map((s) => blockOf(s)).join("\n");
}

/** The last check before a file or an output: nothing that holds the token is written. */
export function assertNoToken(
  text: string,
  token: string,
  shown: string,
): void {
  if (holdsToken(text, token)) {
    throw new IntakeError(
      "token-in-output",
      `${shown} would hold the token read from ${TOKEN_VARIABLE}; the value is not printed and nothing is written`,
    );
  }
}

/** The title, author and body of the issue, or the refusal that says what the answer is not. */
function readIssue(
  json: unknown,
  number: number,
): { title: string; author: string; body: string } {
  const refused = (what: string): IntakeError =>
    new IntakeError("github-shape", `the issue answer holds ${what}`);
  if (!isRecord(json)) throw refused("no object");
  if (json.number !== number) throw refused("another issue number");
  // A pull request is an issue of the same number; its discussion is not a
  // request that can become a spec on its own.
  if (json.pull_request !== undefined && json.pull_request !== null) {
    throw refused("a pull_request key: the number is a pull request");
  }
  const title = json.title;
  if (typeof title !== "string") throw refused("no title text");
  const user = json.user;
  const author = isRecord(user) ? user.login : undefined;
  if (!isLogin(author)) throw refused("no author login");
  const body = json.body;
  if (body !== null && typeof body !== "string") {
    throw refused("a body that is neither text nor null");
  }
  return { title, author, body: body ?? "" };
}

/** The author and body of one comment of the list, or the refusal that says what it is not. */
function readComment(json: unknown): { author: string; body: string } {
  const refused = (what: string): IntakeError =>
    new IntakeError("github-shape", `a comment answer holds ${what}`);
  if (!isRecord(json)) throw refused("no object");
  const user = json.user;
  const author = isRecord(user) ? user.login : undefined;
  if (!isLogin(author)) throw refused("no author login");
  const body = json.body;
  if (body !== null && typeof body !== "string") {
    throw refused("a body that is neither text nor null");
  }
  return { author, body: body ?? "" };
}

export interface GitHubIntakeOptions {
  /** `<owner>/<name>#<number>`, or the issue number alone with `githubRepo`. */
  issue: string;
  /** `--github-repo`: the repository of a bare issue number. */
  githubRepo?: string | undefined;
  id: string;
  repo?: string | undefined;
  remote: string;
  /**
   * The remote branch whose head sets `base_commit` and `commands_ref`
   * (`--branch`); undefined reads the remote's default branch, as before.
   */
  branch?: string | undefined;
  raw: boolean;
  /** The raw `--git-timeout` value, in seconds; undefined when not given. */
  gitTimeout?: string | undefined;
  /** `--api-url`: the API root of the host. */
  apiUrl?: string | undefined;
  /** Where `GITHUB_TOKEN` and `SPEC_GATE_GIT_TIMEOUT` are read from. */
  env?: NodeJS.ProcessEnv | undefined;
  /** A replacement for the global `fetch`. A seam for tests only. */
  fetch?: typeof globalThis.fetch | undefined;
  /** A test seam passed to the writer; never set by the CLI. */
  writeHooks?: WriteHooks | undefined;
}

export async function intakeGithub(
  options: GitHubIntakeOptions,
): Promise<IntakeRun> {
  const timeoutMs = resolveGitTimeoutMs(
    options.gitTimeout,
    options.env ?? process.env,
  );
  if (!isSpecId(options.id)) {
    throw new IntakeError(
      "invalid-spec-id",
      `${JSON.stringify(options.id)} is not a spec ID: expected lower-case letters and digits in hyphen-separated groups, at most ${MAX_SPEC_ID_LENGTH} characters`,
    );
  }
  const { repository, number } = parseIssue(options.issue, options.githubRepo);
  const repoDir = await resolveRepoDir(options.repo, timeoutMs);
  const sourceDir = path.join(repoDir, "specs", options.id, "source");
  const shown = path.posix.join("specs", options.id, "source");
  if (pathTaken(sourceDir)) {
    throw new IntakeError(
      "source-exists",
      `${shown} already exists; nothing was overwritten`,
    );
  }
  const token = readToken(options.env ?? process.env);
  let reader;
  try {
    reader = createGitHubReader({
      repository,
      token,
      ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
      fetch: options.fetch ?? globalThis.fetch,
    });
  } catch (err) {
    throw new IntakeError(
      "bad-github-input",
      err instanceof Error ? err.message : String(err),
    );
  }
  const issuePath = `${reader.repositoryPath}/issues/${number}`;
  const commentsPath = `${issuePath}/comments`;
  let issueJson: unknown;
  let commentJson: unknown[];
  try {
    const answer = await reader.get(issuePath, "", [401, 403, 404]);
    if (answer.status !== 200) {
      throw new IntakeError(
        statusRefusal(answer.status),
        `github: GET ${issuePath} answered ${answer.status}`,
      );
    }
    issueJson = answer.json;
    commentJson = await reader.list(commentsPath, [401, 403, 404]);
  } catch (err) {
    if (err instanceof IntakeError) throw err;
    throw githubError(err);
  }
  const issue = readIssue(issueJson, number);
  // The login `ghost` is the identity a deleted account leaves behind: it
  // names no living owner, so every comment of such an issue is a divergence
  // whatever its author spells itself.
  const ghostAuthor = asciiLower(issue.author) === "ghost";
  const sections: TicketSection[] = [
    {
      name: "title",
      author: issue.author,
      text: issue.title,
      divergence: false,
    },
    { name: "body", author: issue.author, text: issue.body, divergence: false },
  ];
  commentJson.forEach((entry, i) => {
    const comment = readComment(entry);
    sections.push({
      name: `comment-${i + 1}`,
      author: comment.author,
      text: comment.body,
      // Someone who is not the author of the issue speaks here: a divergence
      // no one in the source owns. The comparison ignores ASCII case, because
      // a login is not case sensitive.
      divergence:
        ghostAuthor || asciiLower(comment.author) !== asciiLower(issue.author),
    });
  });

  const ticket = composeTicket(sections);
  const bytes = Buffer.from(ticket, "utf8");
  assertScannableText(bytes, `${shown}/ticket.md`);
  const secret = findSecret(ticket);
  if (secret) {
    throw new IntakeError(
      "secret-scan",
      `line ${secret.line} of the ticket the issue composes matches the ${secret.pattern} pattern; the value is not printed and nothing is written`,
    );
  }
  // The host refuses a body that repeats the token on its own; this is the
  // check on what is written, where two sections can spell a token neither
  // holds alone.
  assertNoToken(ticket, token, `${shown}/ticket.md`);
  const split = splitSourceLines(ticket);
  if (!split.ok) {
    throw new IntakeError(
      split.errors[0]?.code ?? "invalid-source",
      split.errors[0]?.message ?? "the issue text cannot be split into lines",
    );
  }
  const lines: SourceLineRef[] = split.value.map((l) => ({
    id: l.id,
    kind: l.kind,
  }));
  const metaSections: SourceSection[] = sections.map((s) => {
    const rendered = renderSection(s.text);
    return {
      name: s.name,
      author: s.author,
      sha256: sha256Hex(Buffer.from(rendered.bytes, "utf8")),
      ...(rendered.escaped ? { escaped: true } : {}),
      ...(s.divergence ? { divergence: DIVERGENCE_NO_LIVING_OWNER } : {}),
    };
  });

  const commit = await remoteBaseCommit(
    repoDir,
    options.remote,
    timeoutMs,
    options.branch,
  );
  const meta: SourceMeta = {
    adapter: "github",
    origin: issueUrl(reader.api.origin, repository, number),
    fetched_at: new Date().toISOString(),
    sha256: sha256Hex(bytes),
    trust: "untrusted",
    sections: metaSections,
    attachments: [],
    raw: options.raw,
    lines,
    base_commit: commit,
    commands_ref: commit,
  };
  const serialised = serializeMeta(meta);
  assertNoToken(serialised, token, `${shown}/meta.json`);
  writeSource(
    repoDir,
    options.id,
    shown,
    {
      ticket: options.raw ? bytes : null,
      meta: serialised,
    },
    options.writeHooks,
  );
  return { stdout: "", exitCode: 0 };
}
