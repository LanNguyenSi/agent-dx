/**
 * Carrying a greenfield draft spec over to a new spec ID.
 *
 * A greenfield spec cannot pass the final lint or the digest under its own
 * spec ID: its `commands_ref` was set at intake, before the command set
 * gained the command its `static` row names. `intake file --carry-from
 * <old-id>` writes a fresh `source/` for the new ID exactly as a plain intake
 * does (the refs are the remote default head, nothing carried sets them) and
 * copies the translation files of `<root>/<old-id>/` beside it. `spec.md`
 * changes in three frontmatter values only, `id`, `base_commit` and
 * `commands_ref`, each on one line; every other byte stays as it was.
 *
 * This module reads and checks; it writes nothing. Every check happens
 * before the first byte is written, so a refusal leaves the file system as
 * it was, and the old spec directory is only ever read.
 */
import fs from "node:fs";
import path from "node:path";
import {
  isSpecId,
  parseBindings,
  parseJsonText,
  parseQuestions,
  parseSpec,
  parseTestPlan,
  parseTriage,
  parseYamlText,
  stripBom,
} from "../formats/index.js";
import type { ParseResult, Spec, TestPlan } from "../formats/index.js";
import { MAX_SPEC_FILE_BYTES } from "../hardened-file.js";
import { errnoCode, IntakeError } from "./errors.js";
import type { SourceAttachment, SourceLineRef, SourceSection } from "./meta.js";

/** The files copied from the old spec directory; each must be present. */
export const CARRY_REQUIRED_FILES = [
  "spec.md",
  "testplan.yaml",
  "bindings.yaml",
] as const;

/** The files copied from the old spec directory when it holds them. */
export const CARRY_OPTIONAL_FILES = ["questions.json", "triage.json"] as const;

/** Every file a carry-over writes into `<root>/<new-id>/` besides `source/`. */
export const CARRY_FILES: readonly string[] = [
  ...CARRY_REQUIRED_FILES,
  ...CARRY_OPTIONAL_FILES,
];

/** The reason of the greenfield default, as the translator writes it. */
export const GREENFIELD_REASON = "greenfield per discovery";

/** The frontmatter keys a carry-over rewrites; nothing else changes. */
export const CARRY_REWRITTEN_KEYS = [
  "id",
  "base_commit",
  "commands_ref",
] as const;
type RewrittenKey = (typeof CARRY_REWRITTEN_KEYS)[number];

// eslint-disable-next-line no-unused-vars
type Parser = (text: string) => ParseResult<unknown>;

const PARSERS: Readonly<Record<string, Parser>> = {
  "spec.md": parseSpec,
  "testplan.yaml": parseTestPlan,
  "bindings.yaml": parseBindings,
  "questions.json": parseQuestions,
  "triage.json": parseTriage,
};

/** What the new intake would record about its source, for the comparison. */
export interface NewSource {
  bytes: Buffer;
  sha256: string;
  raw: boolean;
  sections: SourceSection[];
  attachments: SourceAttachment[];
  lines: SourceLineRef[];
}

/** The old spec directory, read and checked. */
export interface CarrySource {
  oldId: string;
  /** The old spec directory as a repository path, `<root>/<old-id>`. */
  dir: string;
  /** The raw bytes of each carried file, by file name. */
  files: Map<string, Buffer>;
  /** The text of the old `spec.md`. */
  specText: string;
  /** The old `source/meta.json`, decoded. */
  meta: Record<string, unknown>;
  /** The old `source/ticket.md`, or null when the old intake wrote none. */
  ticket: Buffer | null;
}

function invalid(message: string): IntakeError {
  return new IntakeError("carry-source-invalid", message);
}

function isInside(realRepo: string, real: string): boolean {
  return real.startsWith(`${realRepo}${path.sep}`);
}

/**
 * Checks one path below the repository before it is read. A missing path
 * returns `null`. A path whose real location is outside the repository, or
 * that is a symlink itself, is refused as `carry-source-invalid`; the
 * containment check comes first, so a symlink that leaves the repository is
 * named as leaving it. A file of another kind is refused with `fileCode`.
 * The lstat of a path that passed is returned, so a file can be read only
 * if it is still the one that was checked.
 */
function checkComponent(
  realRepo: string,
  abs: string,
  shown: string,
  kind: "directory" | "file",
  fileCode: CarryFileCode = "carry-file-invalid",
): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    return null;
  }
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch (err) {
    throw invalid(`${shown} cannot be resolved (${errnoCode(err)})`);
  }
  if (!isInside(realRepo, real)) {
    throw invalid(`${shown} resolves outside the repository`);
  }
  if (stat.isSymbolicLink()) {
    throw invalid(`${shown} is a symlink; a regular ${kind} is required`);
  }
  const right = kind === "directory" ? stat.isDirectory() : stat.isFile();
  if (!right) {
    const message = `${shown} is not a regular ${kind}`;
    throw kind === "directory"
      ? invalid(message)
      : new IntakeError(fileCode, message);
  }
  return stat;
}

/**
 * A carried file that cannot be used is `carry-file-invalid`; a file of the
 * old source that cannot be used means the source cannot be compared.
 */
type CarryFileCode = "carry-file-invalid" | "carry-source-differs";

/**
 * Reads a file `checkComponent` passed. No link is followed at the open, so a
 * path swapped for a symlink after the check fails here instead of being
 * read; the opened file must be the one that was checked (same device and
 * inode) and must have no second hard link, which would let a file outside
 * the repository be read through a name inside it. The size is decided on
 * the descriptor, before any byte is read: a file over the limit of every
 * file of a spec directory is refused with the code of the file, and no more
 * bytes than that size are read, also when the file grows meanwhile.
 */
function readChecked(
  abs: string,
  shown: string,
  checked: fs.Stats,
  code: CarryFileCode = "carry-file-invalid",
): Buffer {
  const noFollow: unknown = fs.constants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow <= 0) {
    throw new IntakeError(
      code,
      `${shown} cannot be read: this platform has no O_NOFOLLOW, so a link cannot be refused at the open`,
    );
  }
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO swapped in after the check must not block the open.
    fd = fs.openSync(
      abs,
      fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    // A path swapped for a link after the check is a link to refuse, which
    // is the same refusal as a link found by the check.
    if (errnoCode(err) === "ELOOP") {
      throw invalid(`${shown} is a symlink; a regular file is required`);
    }
    throw new IntakeError(code, `${shown} cannot be read (${errnoCode(err)})`);
  }
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== checked.dev || opened.ino !== checked.ino) {
      throw invalid(`${shown} changed while it was being read`);
    }
    if (opened.nlink > 1) {
      throw invalid(`${shown} has more than one hard link`);
    }
    if (opened.size > MAX_SPEC_FILE_BYTES) {
      throw new IntakeError(
        code,
        `${shown} is ${opened.size} bytes, the limit is ${MAX_SPEC_FILE_BYTES}`,
      );
    }
    const bytes = Buffer.alloc(opened.size);
    let filled = 0;
    while (filled < bytes.length) {
      const n = fs.readSync(fd, bytes, filled, bytes.length - filled, null);
      if (n === 0) break;
      filled += n;
    }
    return bytes.subarray(0, filled);
  } catch (err) {
    if (err instanceof IntakeError) throw err;
    throw new IntakeError(code, `${shown} cannot be read (${errnoCode(err)})`);
  } finally {
    fs.closeSync(fd);
  }
}

/** True when the spec holds the greenfield default and a static row covering it. */
export function isGreenfieldSpec(spec: Spec, plan: TestPlan): boolean {
  return spec.defaults.some(
    (d) =>
      d.reason === GREENFIELD_REASON &&
      d.affects_behavior === true &&
      plan.some(
        (row) =>
          row.kind === "static" &&
          row.covers.includes(d.id) &&
          typeof row.check_command_ref === "string",
      ),
  );
}

/**
 * Refuses an old spec ID that is not a spec ID (`..`, a slash): the old
 * directory is found by the ID under the spec root only, never from a path.
 * The refusal does not depend on the root, so it can be made before the
 * settings of the repository are known.
 */
export function assertCarryId(oldId: string): void {
  if (!isSpecId(oldId)) {
    throw invalid(
      `--carry-from ${JSON.stringify(oldId)} is not a spec ID; the old spec is named by its ID under the spec root of the target repository`,
    );
  }
}

/**
 * Reads and checks `<root>/<oldId>/` of `repoDir`, where `root` is the valid
 * spec root of the repository (`specs` unless its settings say otherwise).
 * The ID is checked as `assertCarryId` does. Each path read on the way must
 * stay inside the repository and be no symlink.
 */
export function readCarrySource(
  repoDir: string,
  oldId: string,
  root: string,
): CarrySource {
  assertCarryId(oldId);
  let realRepo: string;
  try {
    realRepo = fs.realpathSync(repoDir);
  } catch (err) {
    throw invalid(`the repository cannot be resolved (${errnoCode(err)})`);
  }
  const rootParts = root.split("/");
  const specsDir = path.join(repoDir, ...rootParts);
  const oldDir = path.join(specsDir, oldId);
  const shownDir = path.posix.join(root, oldId);
  // Every directory of the root from the top (`docs`, `docs/specs`), then
  // the old spec directory.
  const components: [string, string][] = [
    ...rootParts.map((_, i): [string, string] => {
      const shown = rootParts.slice(0, i + 1).join("/");
      return [path.join(repoDir, shown), shown];
    }),
    [oldDir, shownDir],
  ];
  for (const [abs, shown] of components) {
    if (checkComponent(realRepo, abs, shown, "directory") === null) {
      throw invalid(`${shown} does not exist`);
    }
  }

  const files = new Map<string, Buffer>();
  for (const name of CARRY_FILES) {
    const abs = path.join(oldDir, name);
    const shown = path.posix.join(shownDir, name);
    const checked = checkComponent(realRepo, abs, shown, "file");
    if (checked === null) {
      if ((CARRY_REQUIRED_FILES as readonly string[]).includes(name)) {
        throw new IntakeError(
          "carry-file-invalid",
          `${shown} does not exist; a carry-over needs spec.md, testplan.yaml and bindings.yaml`,
        );
      }
      continue;
    }
    files.set(name, readChecked(abs, shown, checked));
  }

  const decoded = new Map<string, unknown>();
  for (const [name, bytes] of files) {
    const parse = PARSERS[name]!;
    const result = parse(bytes.toString("utf8"));
    if (!result.ok) {
      const first = result.errors[0];
      throw new IntakeError(
        "carry-file-invalid",
        `${path.posix.join(shownDir, name)} does not parse${first ? `: ${first.code} at ${first.path}` : ""}`,
      );
    }
    decoded.set(name, result.value);
  }
  const spec = decoded.get("spec.md") as Spec;
  const plan = decoded.get("testplan.yaml") as TestPlan;
  if (spec.frontmatter.status !== "draft") {
    throw new IntakeError(
      "carry-not-draft",
      `${shownDir}/spec.md has status ${spec.frontmatter.status}; only a draft spec is carried over`,
    );
  }
  if (!isGreenfieldSpec(spec, plan)) {
    throw new IntakeError(
      "carry-not-greenfield",
      `${shownDir} holds no greenfield default (a DF line with reason "${GREENFIELD_REASON}" and affects_behavior: true) with a static test-plan row covering it`,
    );
  }
  const specBytes = files.get("spec.md")!;
  const specText = specBytes.toString("utf8");
  if (!Buffer.from(specText, "utf8").equals(specBytes)) {
    throw new IntakeError(
      "carry-file-invalid",
      `${shownDir}/spec.md is not valid UTF-8`,
    );
  }
  // Fails before the fetch when a rewritten value is not on one line.
  locateRewrittenLines(specText, spec);

  const sourceDir = path.join(oldDir, "source");
  const shownSource = `${shownDir}/source`;
  if (checkComponent(realRepo, sourceDir, shownSource, "directory") === null) {
    throw new IntakeError(
      "carry-source-differs",
      `${shownSource} does not exist; the old source cannot be compared`,
    );
  }
  const metaAbs = path.join(sourceDir, "meta.json");
  const metaShown = `${shownSource}/meta.json`;
  const cannotCompare = (why: string): IntakeError =>
    new IntakeError(
      "carry-source-differs",
      `${metaShown} ${why}; the old source cannot be compared`,
    );
  const metaChecked = checkComponent(
    realRepo,
    metaAbs,
    metaShown,
    "file",
    "carry-source-differs",
  );
  if (metaChecked === null) {
    throw cannotCompare("does not exist");
  }
  const decodedMeta = parseJsonText(
    readChecked(
      metaAbs,
      metaShown,
      metaChecked,
      "carry-source-differs",
    ).toString("utf8"),
  );
  if (!decodedMeta.ok) {
    throw cannotCompare(
      `is not strict JSON (${decodedMeta.errors[0]?.code ?? "invalid-json"})`,
    );
  }
  const meta = decodedMeta.value;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    throw cannotCompare("is not a JSON object");
  }
  let ticket: Buffer | null = null;
  const ticketAbs = path.join(sourceDir, "ticket.md");
  const ticketShown = `${shownSource}/ticket.md`;
  const ticketChecked = checkComponent(
    realRepo,
    ticketAbs,
    ticketShown,
    "file",
    "carry-source-differs",
  );
  if (ticketChecked !== null) {
    ticket = readChecked(
      ticketAbs,
      ticketShown,
      ticketChecked,
      "carry-source-differs",
    );
  }
  return {
    oldId,
    dir: shownDir,
    files,
    specText,
    meta: meta as Record<string, unknown>,
    ticket,
  };
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The new source equals the old one: the same hash and bytes, the same
 * sections (author included) and attachments, the same line IDs, and the
 * same choice of raw. `--no-raw` is accepted only when the old intake wrote
 * no `ticket.md` either, and a raw old intake must have a `ticket.md` with
 * exactly the new bytes.
 */
export function assertSameSource(source: CarrySource, next: NewSource): void {
  const shown = `${source.dir}/source`;
  const differs = (what: string): IntakeError =>
    new IntakeError(
      "carry-source-differs",
      `${what} differs from ${shown}; a carry-over needs the same source as the old intake`,
    );
  const old = source.meta;
  if (old["adapter"] !== "file") throw differs("the adapter");
  if (old["sha256"] !== next.sha256) throw differs("the hash of the file");
  if (old["raw"] !== next.raw) throw differs("raw (--no-raw)");
  if (next.raw) {
    if (source.ticket === null || !source.ticket.equals(next.bytes)) {
      throw differs("the bytes of the file");
    }
  } else if (source.ticket !== null) {
    throw differs("raw (--no-raw)");
  }
  if (!sameJson(old["sections"], next.sections)) throw differs("the sections");
  if (!sameJson(old["attachments"], next.attachments)) {
    throw differs("the attachments");
  }
  if (!sameJson(old["lines"], next.lines)) throw differs("the line IDs");
}

interface TextLine {
  /** The line as the spec parser reads it, without its line end. */
  content: string;
  /** The line end as it is in the file: `\r\n`, `\n` or nothing. */
  end: string;
}

function splitKeepingEnds(text: string): TextLine[] {
  const out: TextLine[] = [];
  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf("\n", start);
    if (nl < 0) {
      out.push({ content: text.slice(start), end: "" });
      break;
    }
    const crlf = nl > start && text[nl - 1] === "\r";
    out.push({
      content: text.slice(start, crlf ? nl - 1 : nl),
      end: crlf ? "\r\n" : "\n",
    });
    start = nl + 1;
  }
  return out;
}

const KEY_LINE_RE = /^(id|base_commit|commands_ref):/;

/** The single-line YAML value of `line`, or undefined when it is none. */
function singleLineValue(line: string, key: string): unknown {
  const parsed = parseYamlText(`${line}\n`);
  if (!parsed.ok) return undefined;
  const value = parsed.value as Record<string, unknown> | null;
  if (typeof value !== "object" || value === null) return undefined;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === key ? value[key] : undefined;
}

/**
 * The index of the one line that holds each rewritten key in the
 * frontmatter of `text`. A key that is not at the start of exactly one
 * frontmatter line, or whose line read alone does not give the value the
 * whole frontmatter gives (a value that continues on the next line, a
 * block scalar), is `carry-frontmatter-unchangeable`.
 */
function locateRewrittenLines(
  text: string,
  spec: Spec,
): { lines: TextLine[]; bom: string; at: Record<RewrittenKey, number> } {
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const lines = splitKeepingEnds(stripBom(text));
  const unchangeable = (message: string): IntakeError =>
    new IntakeError("carry-frontmatter-unchangeable", message);
  const close = lines.findIndex((l, i) => i > 0 && l.content === "---");
  if (lines[0]?.content !== "---" || close < 0) {
    throw unchangeable("the frontmatter of spec.md cannot be found");
  }
  const at: Partial<Record<RewrittenKey, number>> = {};
  for (let i = 1; i < close; i++) {
    const m = KEY_LINE_RE.exec(lines[i]!.content);
    if (m === null) continue;
    const key = m[1] as RewrittenKey;
    if (at[key] !== undefined) {
      throw unchangeable(`${key} is on more than one frontmatter line`);
    }
    at[key] = i;
  }
  for (const key of CARRY_REWRITTEN_KEYS) {
    const i = at[key];
    if (i === undefined) {
      throw unchangeable(`${key} does not start a frontmatter line of its own`);
    }
    if (singleLineValue(lines[i]!.content, key) !== spec.frontmatter[key]) {
      throw unchangeable(`${key} is not exactly one line in the frontmatter`);
    }
  }
  return { lines, bom, at: at as Record<RewrittenKey, number> };
}

function formatLine(key: RewrittenKey, value: string): string {
  const plain = `${key}: ${value}`;
  return singleLineValue(plain, key) === value
    ? plain
    : `${key}: ${JSON.stringify(value)}`;
}

/**
 * The text of the old `spec.md` with `id`, `base_commit` and `commands_ref`
 * set to `values`: each of the three lines is replaced (its line end kept),
 * every other byte is unchanged. The result is parsed again and must give
 * exactly the old spec with those three values, or nothing is written.
 */
export function rewriteSpecFrontmatter(
  text: string,
  values: Record<RewrittenKey, string>,
): string {
  const old = parseSpec(text);
  if (!old.ok) {
    throw new IntakeError("carry-file-invalid", "spec.md does not parse");
  }
  const { lines, bom, at } = locateRewrittenLines(text, old.value);
  const next = lines.map((l) => ({ ...l }));
  for (const key of CARRY_REWRITTEN_KEYS) {
    next[at[key]]!.content = formatLine(key, values[key]);
  }
  const out = bom + next.map((l) => l.content + l.end).join("");
  const parsed = parseSpec(out);
  const expected = {
    ...old.value,
    frontmatter: { ...old.value.frontmatter, ...values },
  };
  if (!parsed.ok || !sameJson(parsed.value, expected)) {
    throw new IntakeError(
      "carry-frontmatter-unchangeable",
      "spec.md with the new id, base_commit and commands_ref does not parse to the old spec with those three values",
    );
  }
  return out;
}

/**
 * The files written into `<root>/<new-id>/`: the carried files byte for byte,
 * `spec.md` with the three frontmatter values rewritten.
 */
export function carriedFiles(
  source: CarrySource,
  newId: string,
  commit: string,
): { name: string; data: Buffer }[] {
  const spec = rewriteSpecFrontmatter(source.specText, {
    id: newId,
    base_commit: commit,
    commands_ref: commit,
  });
  return CARRY_FILES.filter((name) => source.files.has(name)).map((name) => ({
    name,
    data:
      name === "spec.md" ? Buffer.from(spec, "utf8") : source.files.get(name)!,
  }));
}
