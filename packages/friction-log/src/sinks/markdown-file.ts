import { closeSync, ftruncateSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openWriteTarget } from "../open-write-target.js";
import { defaultMarkdownSinkDir } from "../paths.js";
import type {
  FileOptions,
  FileResult,
  Friction,
  RenderedTemplate,
  Sink,
} from "../types.js";

export class MarkdownFileSink implements Sink {
  readonly name = "markdown-file";

  constructor(private readonly baseDir: string = defaultMarkdownSinkDir()) {
    // An explicit empty base dir is a mistake, never a fallback. An unset or
    // empty FRICTION_LOG_MARKDOWN_DIR already counts as unset in paths.ts; a
    // falsy `--sink-target` keeps its meaning of "use the base dir".
    if ((baseDir ?? "").trim() === "") {
      throw new Error(
        "friction-log: markdown sink base directory is empty (an empty FRICTION_LOG_MARKDOWN_DIR counts as unset)",
      );
    }
  }

  async file(
    friction: Friction,
    rendered: RenderedTemplate,
    opts: FileOptions,
  ): Promise<FileResult> {
    const targetDir = opts.sinkTarget ? resolve(opts.sinkTarget) : this.baseDir;
    // A note is as sensitive as the local db, so anything this sink creates is
    // private from the start: a directory level it has to create is 0700, and
    // a note it creates is 0600. `recursive` leaves a directory that already
    // exists (including an explicit `--sink-target`) exactly as it is, so its
    // mode stays the operator's choice, and the open mode only applies to a
    // newly created file, so re-filing the same friction keeps the mode of an
    // existing note rather than narrowing it. A link at the note path that
    // leads to a regular file or to nothing is refused, and a FIFO there
    // cannot hold the command up.
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const filename = buildFilename(friction);
    const fullPath = join(targetDir, filename);
    const content = renderMarkdown(friction, rendered);
    const { fd, stats } = openWriteTarget(fullPath, { nonBlocking: true });
    try {
      if (stats.isFile()) ftruncateSync(fd, 0);
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
    return {
      ok: true,
      sinkTarget: fullPath,
      message: `wrote ${fullPath}`,
    };
  }
}

function buildFilename(friction: Friction): string {
  const date = friction.capturedAt.slice(0, 10);
  const slug =
    friction.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || `friction-${friction.id}`;
  return `${date}-${friction.id}-${slug}.md`;
}

function renderMarkdown(
  friction: Friction,
  rendered: RenderedTemplate,
): string {
  // Frontmatter values are data: a friction imported from a hostile file (or
  // replayed from a peer export) can carry newlines, a leading quote, or a
  // `key: value` sequence. Every string scalar is therefore emitted as a
  // double-quoted YAML scalar, so a value stays a value and cannot add a
  // frontmatter key. `friction_id` is a SQLite integer and `priority` is a
  // template enum (`LOW`/`MEDIUM`/`HIGH`/`CRITICAL`, validated at load), so
  // those two stay bare; `labels` was already JSON-quoted and keeps its bytes.
  const frontmatter: string[] = [
    "---",
    `friction_id: ${friction.id}`,
    `captured_at: ${yamlScalar(friction.capturedAt)}`,
    `priority: ${rendered.priority}`,
    `labels: [${rendered.labels.map((l) => yamlScalar(l)).join(", ")}]`,
  ];
  if (friction.toolSurface)
    frontmatter.push(`tool_surface: ${yamlScalar(friction.toolSurface)}`);
  if (friction.category)
    frontmatter.push(`category: ${yamlScalar(friction.category)}`);
  if (friction.severity)
    frontmatter.push(`severity: ${yamlScalar(friction.severity)}`);
  if (friction.sessionId)
    frontmatter.push(`session_id: ${yamlScalar(friction.sessionId)}`);
  frontmatter.push(`source: ${yamlScalar(friction.source)}`);
  frontmatter.push("---");
  // The title goes into a heading, where a CR or LF would start a new line of
  // the note (and could imitate frontmatter or another heading), so runs of
  // them fold to a single space.
  const heading = rendered.title.replace(/[\r\n]+/g, " ");
  return `${frontmatter.join("\n")}\n\n# ${heading}\n\n${rendered.body}\n`;
}

/**
 * The value as a double-quoted YAML scalar. JSON.stringify covers the
 * YAML-shared escapes (quote, backslash, C0 controls, `\uXXXX` above that);
 * DEL, the C1 controls (including U+0085 NEL) and U+2028/U+2029 are also line
 * breaks or forbidden raw bytes for some YAML readers, so they get `\uXXXX`
 * here too. Ordinary strings come back byte-for-byte as before.
 */
function yamlScalar(s: string): string {
  return JSON.stringify(s).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
