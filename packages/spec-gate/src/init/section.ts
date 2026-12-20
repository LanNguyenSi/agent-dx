/**
 * The one place that decides what `AGENTS.md` becomes: `planSection` computes
 * the new file from the old text and the section, and nothing else produces
 * the bytes that `init --agents-md` writes to that file.
 *
 * The file belongs to the user and may carry sections of other kits. The
 * invariant of this module: for an existing file, the bytes outside the one
 * well-formed spec-gate fence are the same before and after, and a file whose
 * fence is not well-formed gets no plan that writes.
 *
 * - The fence is two lines, `SECTION_BEGIN` and `SECTION_END`. A marker counts
 *   only as a whole line (a trailing CR of a CRLF file and a leading BOM on the
 *   first line aside). A line that is a marker with other whitespace around it,
 *   or text that merely mentions a marker, is not a fence; the first of the two
 *   makes the file `malformed`, the second is plain text.
 * - Lines inside a fenced code block do not count, so an example in a code
 *   block is not a fence. A code block that is never closed is not taken for
 *   one: the file is read as if it had none, so a second run finds the fence a
 *   first run appended.
 * - Exactly one begin line and one end line, the begin first, with no other
 *   kit's marker (`<!-- name:begin -->` or `:end`) between them and none of
 *   them open around them. Anything else is `malformed`, never written, with
 *   or without `--force`.
 * - Only the lines between the two markers are replaced. The markers, every
 *   byte before the begin line and every byte after the end line stay.
 * - A file with no fence gets the fence appended after all of its bytes; a
 *   missing final line feed is completed first. The line ending of the new
 *   lines is the one of the file's first line, or of the begin line when the
 *   fence is replaced.
 */
const BEGIN_LINE = "<!-- spec-gate:begin -->";
const END_LINE = "<!-- spec-gate:end -->";

export const SECTION_BEGIN = BEGIN_LINE;
export const SECTION_END = END_LINE;

/** The bound on what is read of an existing `AGENTS.md`. */
export const MAX_AGENTS_MD_BYTES = 1024 * 1024;

/** A marker of another kit: `<!-- name:begin -->` or `<!-- name:end -->`. */
const FOREIGN = /^<!--\s*([A-Za-z0-9._-]+):(begin|end)\s*-->$/;
const CODE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CODE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** What is wrong with the text between the markers, or undefined when nothing is. */
export function sectionBodyProblem(body: string): string | undefined {
  if (body.trim() === "") return "is empty";
  if (body.includes("\r")) return "holds a carriage return";
  if (body.includes("\uFEFF")) return "holds a byte order mark";
  for (const line of body.split("\n")) {
    if (markOf(line) !== undefined) return "holds a marker line";
    if (CODE_OPEN.test(line)) return "holds a fenced code block";
  }
  return undefined;
}

interface Line {
  /** Without the line feed and without a CR in front of it. */
  text: string;
  /** Index of the first character. */
  start: number;
  /** The line feed or CR LF that ends the line; empty for the last line without one. */
  term: "\n" | "\r\n" | "";
}

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start <= text.length) {
    const lf = text.indexOf("\n", start);
    if (lf === -1) {
      if (start < text.length) {
        lines.push({ text: text.slice(start), start, term: "" });
      }
      break;
    }
    const crlf = lf > start && text[lf - 1] === "\r";
    lines.push({
      text: text.slice(start, crlf ? lf - 1 : lf),
      start,
      term: crlf ? "\r\n" : "\n",
    });
    start = lf + 1;
  }
  return lines;
}

interface Mark {
  kind: "begin" | "end" | "foreign-begin" | "foreign-end";
  /** The marker is the whole line, with nothing around it. */
  exact: boolean;
  name?: string;
}

function markOf(text: string): Mark | undefined {
  const trimmed = text.trim();
  if (trimmed === BEGIN_LINE) {
    return { kind: "begin", exact: text === BEGIN_LINE };
  }
  if (trimmed === END_LINE) return { kind: "end", exact: text === END_LINE };
  const foreign = FOREIGN.exec(trimmed);
  if (foreign === null) return undefined;
  return {
    kind: foreign[2] === "begin" ? "foreign-begin" : "foreign-end",
    exact: true,
    name: foreign[1] ?? "",
  };
}

/** The mark of every line, and whether a code block is still open at the end. */
function marksOf(
  lines: readonly Line[],
  trackCode: boolean,
): { marks: (Mark | undefined)[]; open: boolean } {
  const marks: (Mark | undefined)[] = [];
  let code: { char: string; length: number } | undefined;
  lines.forEach((line, index) => {
    const text = index === 0 ? line.text.replace(/^\uFEFF/, "") : line.text;
    if (trackCode) {
      if (code !== undefined) {
        const close = CODE_CLOSE.exec(text);
        const run = close?.[1] ?? "";
        if (run[0] === code.char && run.length >= code.length) code = undefined;
        marks.push(undefined);
        return;
      }
      const open = CODE_OPEN.exec(text);
      const run = open?.[1] ?? "";
      if (open !== null && !(run[0] === "`" && (open[2] ?? "").includes("`"))) {
        code = { char: run[0] ?? "`", length: run.length };
        marks.push(undefined);
        return;
      }
    }
    marks.push(markOf(text));
  });
  return { marks, open: code !== undefined };
}

type Found =
  | { kind: "none" }
  | { kind: "malformed" }
  | {
      kind: "fence";
      /** Index of the first character after the begin line. */
      bodyStart: number;
      /** Index of the first character of the end line. */
      bodyEnd: number;
      /** The line ending of the begin line. */
      eol: "\n" | "\r\n";
      /** The lines between the markers, with LF between them. */
      body: string;
    };

function findFence(text: string): Found {
  const lines = splitLines(text);
  let scan = marksOf(lines, true);
  if (scan.open) scan = marksOf(lines, false);
  const { marks } = scan;
  const begins: number[] = [];
  const ends: number[] = [];
  marks.forEach((mark, index) => {
    if (mark?.kind === "begin") begins.push(index);
    if (mark?.kind === "end") ends.push(index);
  });
  if (begins.length === 0 && ends.length === 0) return { kind: "none" };
  const begin = begins[0];
  const end = ends[0];
  if (
    begins.length !== 1 ||
    ends.length !== 1 ||
    begin === undefined ||
    end === undefined ||
    end < begin ||
    marks[begin]?.exact !== true ||
    marks[end]?.exact !== true
  ) {
    return { kind: "malformed" };
  }
  // Another kit's fence around ours, or its marker between ours: replacing
  // the lines in between would change its bytes.
  const open = new Set<string>();
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i];
    if (mark === undefined) continue;
    if (mark.kind === "foreign-begin") {
      if (i > begin && i < end) return { kind: "malformed" };
      if (i < begin) open.add(mark.name ?? "");
    } else if (mark.kind === "foreign-end") {
      if (i > begin && i < end) return { kind: "malformed" };
      if (i < begin) open.delete(mark.name ?? "");
    }
  }
  if (open.size > 0) return { kind: "malformed" };
  const beginLine = lines[begin];
  const endLine = lines[end];
  if (beginLine === undefined || endLine === undefined) {
    return { kind: "malformed" };
  }
  const eol = beginLine.term === "\r\n" ? "\r\n" : "\n";
  const bodyStart = lines[begin + 1]?.start ?? endLine.start;
  return {
    kind: "fence",
    bodyStart,
    bodyEnd: endLine.start,
    eol,
    body: lines
      .slice(begin + 1, end)
      .map((line) => line.text)
      .join("\n"),
  };
}

function block(body: string, eol: string): string {
  return `${BEGIN_LINE}${eol}${body.split("\n").join(eol)}${eol}${END_LINE}${eol}`;
}

/** The line ending of the first line of `text`, LF when it has none. */
function eolOf(text: string): "\n" | "\r\n" {
  const lf = text.indexOf("\n");
  return lf > 0 && text[lf - 1] === "\r" ? "\r\n" : "\n";
}

/** What `init` does to `AGENTS.md`, and the full text it would write. */
export type SectionPlan =
  /** No file: it is created holding the fence only. */
  | { state: "create"; content: string }
  /** A file with no fence: the fence is appended. */
  | { state: "append"; content: string }
  /** The fence holds the section. */
  | { state: "unchanged" }
  /**
   * A well-formed fence with other text: `found` is that text (LF between its
   * lines), `content` the file with only the lines between the markers replaced.
   */
  | { state: "differs"; found: string; content: string }
  /** A broken, duplicated, reversed or entangled fence: never written. */
  | { state: "malformed" };

/**
 * The plan for `existing` (undefined when there is no file) and the section
 * `body` (LF between lines, no final line break). The only function that
 * produces the text written to `AGENTS.md`.
 */
export function planSection(
  existing: string | undefined,
  body: string,
): SectionPlan {
  if (sectionBodyProblem(body) !== undefined) return { state: "malformed" };
  if (existing === undefined) {
    return { state: "create", content: block(body, "\n") };
  }
  const found = findFence(existing);
  if (found.kind === "malformed") return { state: "malformed" };
  if (found.kind === "none") {
    const eol = eolOf(existing);
    let separator: string;
    if (existing === "" || /\n[ \t]*\r?\n$/.test(existing)) separator = "";
    else if (existing.endsWith("\n")) separator = eol;
    else separator = `${eol}${eol}`;
    return {
      state: "append",
      content: `${existing}${separator}${block(body, eol)}`,
    };
  }
  if (found.body === body) return { state: "unchanged" };
  const inner = `${body.split("\n").join(found.eol)}${found.eol}`;
  return {
    state: "differs",
    found: found.body,
    content: `${existing.slice(0, found.bodyStart)}${inner}${existing.slice(found.bodyEnd)}`,
  };
}
