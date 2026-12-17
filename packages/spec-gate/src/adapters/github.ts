/**
 * The github adapter of intake.
 *
 * `spec-gate intake github <owner>/<name>#<number> --id <spec-id>` (or
 * `--github-repo <owner>/<name>` with the number alone) creates
 * `<root>/<id>/source/` in the target repository from one GitHub issue (the
 * spec root is `specs` unless `specs_root` in the settings at the fetched
 * commit names another, as for the file adapter): its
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
 * Host text is data, but it is written under `# <name>` headings. Two things
 * keep the boundaries where the code wrote them:
 * - The escape, the normal path: a host line that reads as a section heading
 *   is written with a leading backslash, and a section whose text ends inside
 *   an open code fence gets a closing fence. A section that was changed this
 *   way is recorded with `escaped: true`.
 * - The check, the guarantee: the composed ticket is read by the line model
 *   of the source ledger (`splitSourceLines`) before anything is written, and
 *   a ticket whose sections that model would read differently than written
 *   (a section name anywhere but on the heading lines the code wrote, or a
 *   heading that is not read as one) is refused as `section-forged`. The
 *   escape predicts the reader; the check asks it.
 *
 * Every failure path writes nothing: the issue and its comments are read,
 * scanned and composed in memory before the first byte is written, and a
 * write that fails half way is removed again by `writeSource`.
 */
import { DEFAULT_SPECS_ROOT } from "../formats/specs-root.js";
import { withGitTimeoutMs } from "../git/timeout.js";
import { specsRootAt } from "../lint/git/config.js";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { isLogin } from "../approve/logins.js";
import {
  holdsToken,
  readHostTimeout,
  readToken,
  TOKEN_VARIABLE,
} from "../cli-host.js";
import {
  fenceCloser,
  fenceOpener,
  isSpecId,
  MAX_INPUT_LENGTH,
  MAX_SPEC_ID_LENGTH,
  splitSourceLines,
} from "../formats/index.js";
import type { SourceLine } from "../formats/index.js";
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
import { requireCheckedRepo } from "../intake/git.js";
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
  await requireCheckedRepo(repo, timeoutMs);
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
/** A high surrogate without a low one after it, or a low one without a high one before it. */
const LONE_SURROGATE_RE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** An ATX heading: any spaces or tabs, `#` to `######`, then a space, a tab or the line end. */
const ATX_HEADING_RE = /^[ \t]*#{1,6}(?:[ \t]|$)/;

/** What the code writes above the text of a section: its heading and a blank line. */
function headingOf(name: string): string {
  return `# ${name}\n\n`;
}
/** The lines `headingOf` takes: the text of a section starts on the line after them. */
const HEADING_LINES = 2;

/**
 * The fence run that is still open at the end of `lines`, or `null` when no
 * fence stands open. The opener and the closer are those of
 * `splitSourceLines` itself (`fenceOpener`, `fenceCloser`), not a second
 * pattern.
 */
function openFence(lines: readonly string[]): string | null {
  let open: string | null = null;
  let closer: RegExp | null = null;
  for (const line of lines) {
    if (closer === null) {
      open = fenceOpener(line);
      if (open !== null) closer = fenceCloser(open);
    } else if (closer.test(line)) {
      open = null;
      closer = null;
    }
  }
  return open;
}

/** A section text as it stands in `ticket.md`, and whether an escape changed it. */
export interface RenderedSection {
  bytes: string;
  escaped: boolean;
}

/** What turns the host text of the section `name` into its text in `ticket.md`. */
export type SectionRenderer = typeof renderSection;

/**
 * The section text as it stands in `ticket.md`. CRLF and CR line endings
 * become LF and the trailing white space is removed. A host line the line
 * model reads as text is written with a leading backslash when
 * - the line model reads it as a unit that is one of the heading names
 *   (`# comment-2`, but also `   # comment-2`, `> # comment-2`,
 *   `**comment-2**` or a bare `comment-2`: `splitSourceLines` is asked, not a
 *   second pattern), or
 * - it is an ATX heading, whatever its text.
 * A line inside a code fence is code, not a heading, and stays as it is; so
 * does a line the line model reads no text in (an image alone, markers
 * alone). A text that ends inside an open fence is closed by a fence of the
 * same character and length. `escaped` says whether one of these changed the
 * text.
 *
 * The text is read where the reader of the ticket meets it: under the
 * heading of its section `name`, never at the start of a text. A byte order
 * mark at the start of a host text is skipped by `splitSourceLines` when it
 * is the first character it reads and kept when it is not, so a section read
 * on its own would read differently than the same section in the ticket. The
 * mark itself stays in the text, as the host gave it.
 *
 * A text over the size the line model reads is refused as `input-too-large`,
 * naming the section.
 */
export function renderSection(text: string, name = "body"): RenderedSection {
  const normal = text.replace(/\r\n?/g, "\n").trimEnd();
  const heading = headingOf(name);
  const limit = MAX_INPUT_LENGTH - heading.length;
  if (normal.length > limit) {
    throw new IntakeError(
      "input-too-large",
      `the text of section ${name} is ${normal.length} characters, the limit is ${limit}; nothing is written`,
    );
  }
  const split = splitSourceLines(`${heading}${normal}`);
  if (!split.ok) {
    throw new IntakeError(
      split.errors[0]?.code ?? "invalid-source",
      split.errors[0]?.message ?? "the issue text cannot be split into lines",
    );
  }
  // The lines of the host text the line model reads as text (a fenced line is
  // never one), and those among them that it reads as a heading name. The
  // heading the text is read under lands before line 1 and matches no line.
  const textLines = new Set<number>();
  const namedLines = new Set<number>();
  for (const unit of split.value) {
    if (unit.kind !== "text") continue;
    const line = unit.line - HEADING_LINES;
    textLines.add(line);
    if (SECTION_UNIT_RE.test(unit.normalized)) namedLines.add(line);
  }
  let escaped = false;
  const lines = normal.split("\n").map((line, i) => {
    if (!textLines.has(i + 1)) return line;
    if (namedLines.has(i + 1) || ATX_HEADING_RE.test(line)) {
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

/** A heading the code wrote: the section it names and its line in the ticket. */
export interface SectionHeading {
  name: string;
  /** 1-based line of `# <name>` in the composed ticket. */
  line: number;
}

/**
 * The check on the composed ticket, before anything is written: read by
 * `splitSourceLines`, the text units that carry a section name must be
 * exactly the headings the code wrote, each on its own line, in order. A
 * name on any other line is host text that reads as a boundary; a heading
 * that is missing or stands elsewhere was swallowed or moved by host text.
 * Either way the ticket is refused as `section-forged`, naming the section
 * whose text did it, never the text itself. Returns the units of the ticket.
 */
export function assertSectionBoundaries(
  ticket: string,
  headings: readonly SectionHeading[],
): SourceLine[] {
  const split = splitSourceLines(ticket);
  if (!split.ok) {
    throw new IntakeError(
      split.errors[0]?.code ?? "invalid-source",
      split.errors[0]?.message ?? "the issue text cannot be split into lines",
    );
  }
  const named = split.value.filter(
    (unit) => unit.kind === "text" && SECTION_UNIT_RE.test(unit.normalized),
  );
  const count = Math.max(named.length, headings.length);
  for (let i = 0; i < count; i++) {
    const read = named[i];
    const written = headings[i];
    if (
      read !== undefined &&
      written !== undefined &&
      read.line === written.line &&
      read.normalized === written.name
    ) {
      continue;
    }
    // The headings before this one were read as written, so the text that
    // broke the reading here is that of the section the last of them opens.
    const owner = headings[i - 1] ?? written;
    const where = owner === undefined ? "the ticket" : `section ${owner.name}`;
    if (
      read !== undefined &&
      (written === undefined || read.line < written.line)
    ) {
      throw new IntakeError(
        "section-forged",
        `the text of ${where} holds a line the line model reads as a section heading (line ${read.line} of the composed ticket); nothing is written`,
      );
    }
    throw new IntakeError(
      "section-forged",
      `the text of ${where} keeps the line model from reading the heading of section ${written!.name} where it was written (line ${written!.line} of the composed ticket); nothing is written`,
    );
  }
  return split.value;
}

/** The composed `ticket.md`, with what was made of each section and how the line model reads it. */
export interface ComposedTicket {
  ticket: string;
  /** The rendered text of each section, in the order of the sections. */
  rendered: RenderedSection[];
  /** The units of the ticket, as `splitSourceLines` reads them. */
  lines: SourceLine[];
}

/**
 * Refuses a host text that is not well-formed UTF-16 (a lone surrogate) as
 * `source-encoding`, naming the section. Written as UTF-8, a lone surrogate
 * becomes U+FFFD, so the line IDs of the composed text in memory would
 * differ from those of the file; refused before anything is composed, the
 * text that is checked is the text that is written.
 */
function assertWellFormedTexts(sections: readonly TicketSection[]): void {
  for (const section of sections) {
    if (LONE_SURROGATE_RE.test(section.text)) {
      throw new IntakeError(
        "source-encoding",
        `the text of section ${section.name} is not well-formed UTF-16 (it holds a lone surrogate); nothing is written`,
      );
    }
  }
}

/**
 * `ticket.md` of an issue intake: one block per section (its heading, a
 * blank line, its rendered text), in the order they are given, a blank line
 * between two blocks. Headings and closing fences are the only lines the
 * code writes: the rest of a section is the host's text with only the
 * escapes of `render` applied to it. A text that is not well-formed UTF-16
 * is refused first, as `source-encoding`. The composed text is returned only
 * when `assertSectionBoundaries` holds on it, whatever `render` returned.
 */
export function composeSections(
  sections: readonly TicketSection[],
  render: SectionRenderer = renderSection,
): ComposedTicket {
  assertWellFormedTexts(sections);
  const blocks: string[] = [];
  const rendered: RenderedSection[] = [];
  const headings: SectionHeading[] = [];
  let line = 1;
  for (const section of sections) {
    const made = render(section.text, section.name);
    const block = `${headingOf(section.name)}${made.bytes}`;
    headings.push({ name: section.name, line });
    // The lines of the block, then the blank line that joins two blocks.
    line += block.split("\n").length;
    blocks.push(block);
    rendered.push(made);
  }
  const ticket = blocks.join("\n");
  return { ticket, rendered, lines: assertSectionBoundaries(ticket, headings) };
}

/** The text of `composeSections`: `ticket.md` as it is written. */
export function composeTicket(sections: readonly TicketSection[]): string {
  return composeSections(sections).ticket;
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
  /**
   * Where `GITHUB_TOKEN`, `SPEC_GATE_GITHUB_TIMEOUT` and
   * `SPEC_GATE_GIT_TIMEOUT` are read from.
   */
  env?: NodeJS.ProcessEnv | undefined;
  /** A replacement for the global `fetch`. A seam for tests only. */
  fetch?: typeof globalThis.fetch | undefined;
  /** A test seam passed to the writer; never set by the CLI. */
  writeHooks?: WriteHooks | undefined;
  /**
   * A replacement for `renderSection`. A seam for tests only, never set by
   * the CLI: the boundary check runs on whatever it returns.
   */
  render?: SectionRenderer | undefined;
}

/**
 * The limit of every git call of this run is resolved once, and the calls that
 * go through the lint's git reads (the spec root at the fetched commit) take
 * it from the scope set here, so no call of the run has another limit.
 */
export async function intakeGithub(
  options: GitHubIntakeOptions,
): Promise<IntakeRun> {
  const timeoutMs = resolveGitTimeoutMs(
    options.gitTimeout,
    options.env ?? process.env,
  );
  return withGitTimeoutMs(timeoutMs, () => runIntakeGithub(options, timeoutMs));
}

async function runIntakeGithub(
  options: GitHubIntakeOptions,
  timeoutMs: number,
): Promise<IntakeRun> {
  if (!isSpecId(options.id)) {
    throw new IntakeError(
      "invalid-spec-id",
      `${JSON.stringify(options.id)} is not a spec ID: expected lower-case letters and digits in hyphen-separated groups, at most ${MAX_SPEC_ID_LENGTH} characters`,
    );
  }
  const { repository, number } = parseIssue(options.issue, options.githubRepo);
  const env = options.env ?? process.env;
  const token = readToken(env);
  const timeout = readHostTimeout(env);
  if (!timeout.ok) throw new IntakeError("bad-github-input", timeout.message);
  let reader;
  try {
    reader = createGitHubReader({
      repository,
      token,
      timeoutMs: timeout.timeoutMs,
      ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
      fetch: options.fetch ?? globalThis.fetch,
    });
  } catch (err) {
    throw new IntakeError(
      "bad-github-input",
      err instanceof Error ? err.message : String(err),
    );
  }
  // The input is valid; only now is the directory looked at, so an input
  // error is reported before a directory error.
  const repoDir = await resolveRepoDir(options.repo, timeoutMs);
  // The spec root is a setting of the commit the intake fetches, known only
  // after the fetch, as for `intake file`. The directory check is made first
  // under the default root and held: a remote that cannot be reached shows
  // it instead of its own error. The remote is fetched before the host API is
  // asked anything, so a refusal about the directory costs no API request;
  // when the fetched settings name another root, the check is made again
  // under that root.
  const sourceShown = (root: string): string =>
    path.posix.join(root, options.id, "source");
  const checkSourceFree = (root: string): void => {
    const dir = path.join(repoDir, ...root.split("/"), options.id, "source");
    if (pathTaken(dir)) {
      throw new IntakeError(
        "source-exists",
        `${sourceShown(root)} already exists; nothing was overwritten`,
      );
    }
  };
  let early: IntakeError | null = null;
  try {
    checkSourceFree(DEFAULT_SPECS_ROOT);
  } catch (err) {
    if (!(err instanceof IntakeError)) throw err;
    early = err;
  }
  let commit: string;
  try {
    commit = await remoteBaseCommit(
      repoDir,
      options.remote,
      timeoutMs,
      options.branch,
    );
  } catch (err) {
    throw early ?? err;
  }
  const root = specsRootAt(repoDir, commit);
  if (root !== DEFAULT_SPECS_ROOT) checkSourceFree(root);
  else if (early !== null) throw early;
  const shown = sourceShown(root);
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

  // Composed and checked in memory: a section over the size limit, a ticket
  // over it and a ticket whose boundaries the line model would read
  // differently are refused here, before the scans below read the text.
  const composed = composeSections(sections, options.render);
  const ticket = composed.ticket;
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
  const lines: SourceLineRef[] = composed.lines.map((l) => ({
    id: l.id,
    kind: l.kind,
  }));
  const metaSections: SourceSection[] = sections.map((s, i) => {
    const rendered = composed.rendered[i]!;
    return {
      name: s.name,
      author: s.author,
      sha256: sha256Hex(Buffer.from(rendered.bytes, "utf8")),
      ...(rendered.escaped ? { escaped: true } : {}),
      ...(s.divergence ? { divergence: DIVERGENCE_NO_LIVING_OWNER } : {}),
    };
  });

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
    { ...options.writeHooks, root },
  );
  return { stdout: "", exitCode: 0 };
}
