import {
  closeSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  realpathSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { FrictionDb, type ListFrictionsFilter } from "../db.js";
import { openWriteTarget } from "../open-write-target.js";
import { defaultDbPath } from "../paths.js";
import type { Friction, FrictionSource, FrictionStatus } from "../types.js";
import { parseAge } from "./list.js";

export type ExportFormat = "json" | "csv" | "md";

export interface ExportCommandInput {
  format: ExportFormat;
  out?: string;
  query?: string;
  status?: FrictionStatus;
  tool?: string;
  category?: string;
  source?: FrictionSource;
  age?: string;
  limit?: number;
  dbPath?: string;
}

export interface ExportRecord {
  id: number;
  sessionId: string | null;
  toolSurface: string | null;
  title: string;
  description: string | null;
  capturedAt: string;
  severity: string | null;
  category: string | null;
  status: string;
  recurrenceOfId: number | null;
  source: string;
  tags: string[];
}

export interface ExportCommandOutput {
  format: ExportFormat;
  rendered: string;
  out: string | null;
  count: number;
}

export function runExport(input: ExportCommandInput): ExportCommandOutput {
  const db = new FrictionDb(input.dbPath ?? defaultDbPath());
  try {
    const filter: ListFrictionsFilter = {
      status: input.status,
      tool: input.tool,
      category: input.category,
      source: input.source,
      sinceIso: parseAge(input.age),
      limit: input.limit,
    };
    const frictions =
      input.query && input.query.trim()
        ? db.searchFrictions(input.query, filter)
        : db.listFrictions(filter);
    const records: ExportRecord[] = frictions.map((f) => ({
      ...frictionToExport(f),
      tags: db.tagsFor(f.id),
    }));
    const rendered = render(input.format, records);
    if (input.out) {
      writeOwnerOnlyFile(input.out, rendered);
    }
    return {
      format: input.format,
      rendered,
      out: input.out ?? null,
      count: records.length,
    };
  } finally {
    db.close();
  }
}

/**
 * Write the `--out` file with mode 0600. The open flag covers a new file;
 * fchmod also narrows an existing regular file that an older release or
 * another program left wider. The open does not truncate: the mode is set
 * first and the file emptied after, so a failed fchmod (fatal here, the user
 * asked for this file) leaves the old content intact. A device, pipe or
 * socket (`/dev/null`, a piped `/dev/stdout`) is written as is, without a mode
 * change, and so is the file this process's own stdout or stderr is
 * redirected to. A symbolic link at `path` that leads to any other regular
 * file, or to nothing, is refused; an inherited descriptor (`/dev/fd/3`),
 * which Linux presents as a link, is not such a link.
 */
/**
 * `--out` spellings of this process's own stdout or stderr. They are written
 * through the inherited stream instead of being opened again: on Linux
 * `/dev/stdout` resolves to `/proc/self/fd/1`, and opening that gives a new
 * file description (offset 0, no append) for a redirected file and fails with
 * ENXIO for a socket, which is what a parent's `pipe` stdio usually is.
 */
const STD_STREAM_PATHS: Readonly<Record<string, 1 | 2>> = {
  "/dev/stdout": 1,
  "/dev/fd/1": 1,
  "/proc/self/fd/1": 1,
  "/dev/stderr": 2,
  "/dev/fd/2": 2,
  "/proc/self/fd/2": 2,
};

export function writeOwnerOnlyFile(path: string, data: string): void {
  const named = STD_STREAM_PATHS[path];
  if (named !== undefined) {
    writeToStdStream(named, data);
    return;
  }
  const { fd, stats: st } = openWriteTarget(path, {
    mayFollowTo: (target, opened) =>
      ownStdStream(target) !== undefined ||
      isOwnDescriptorEntry(path, opened, target),
  });
  let own: 1 | 2 | undefined;
  try {
    own = ownStdStream(st);
    if (own === undefined) {
      if (st.isFile()) {
        fchmodSync(fd, 0o600);
        ftruncateSync(fd, 0);
      }
      writeFileSync(fd, data, "utf8");
    }
  } finally {
    closeSync(fd);
  }
  if (own !== undefined) writeToStdStream(own, data);
}

function writeToStdStream(std: 1 | 2, data: string): void {
  (std === 1 ? process.stdout : process.stderr).write(data);
}

/**
 * Whether the file just opened as `fd` through `path` is the one this process
 * already holds as the descriptor `path` names: an entry of its own
 * descriptor table, such as `/dev/fd/3` on Linux, where `/dev/fd` leads to
 * `/proc/self/fd` and each entry is a link the kernel keeps. The path only
 * says which descriptor to compare with. The opened file has to be that
 * descriptor's file, and the descriptor cannot be `fd` itself, so a directory
 * swapped after the open does not let through a file the process did not
 * already hold under that number. Without `/proc/self/fd` (macOS, where
 * `/dev/fd/N` is not a link) this is false.
 */
function isOwnDescriptorEntry(
  path: string,
  fd: number,
  opened: Stats,
): boolean {
  const name = basename(path);
  if (!/^\d+$/.test(name)) return false;
  const named = Number(name);
  if (named === fd) return false;
  try {
    if (
      realpathSync.native(dirname(path)) !==
      realpathSync.native("/proc/self/fd")
    ) {
      return false;
    }
    const held = fstatSync(named);
    return held.dev === opened.dev && held.ino === opened.ino;
  } catch {
    return false;
  }
}

/**
 * Which of this process's stdout (1) or stderr (2) already points at the file
 * `st` describes, if either does: `--out` names the caller's own redirect
 * target in some other spelling (`/dev//stdout`, a symlink to it, or the
 * redirected file itself). That file belongs to the caller's redirect (`>` or
 * `>>`), so it is written through the inherited stream: no mode change, no
 * truncation, and an append redirect keeps its content and offset.
 */
function ownStdStream(st: Stats): 1 | 2 | undefined {
  for (const std of [1, 2] as const) {
    try {
      const s = fstatSync(std);
      if (s.dev === st.dev && s.ino === st.ino) return std;
    } catch {
      // a closed stdout or stderr cannot be the target
    }
  }
  return undefined;
}

export function frictionToExport(f: Friction): Omit<ExportRecord, "tags"> {
  return {
    id: f.id,
    sessionId: f.sessionId,
    toolSurface: f.toolSurface,
    title: f.title,
    description: f.description,
    capturedAt: f.capturedAt,
    severity: f.severity,
    category: f.category,
    status: f.status,
    recurrenceOfId: f.recurrenceOfId,
    source: f.source,
  };
}

function render(format: ExportFormat, records: ExportRecord[]): string {
  if (format === "json") return JSON.stringify(records, null, 2) + "\n";
  if (format === "csv") return renderCsv(records);
  return renderMarkdown(records);
}

const CSV_COLUMNS: Array<keyof ExportRecord> = [
  "id",
  "sessionId",
  "toolSurface",
  "title",
  "description",
  "capturedAt",
  "severity",
  "category",
  "status",
  "recurrenceOfId",
  "source",
  "tags",
];

function renderCsv(records: ExportRecord[]): string {
  const header = CSV_COLUMNS.join(",");
  const rows = records.map((r) =>
    CSV_COLUMNS.map((c) => csvCell(r[c])).join(","),
  );
  return [header, ...rows].join("\n") + "\n";
}

/**
 * Formula-injection guard: a spreadsheet program (or a CSV importer feeding
 * one) evaluates a cell that begins with `=`, `+`, `@` or a TAB/CR separator
 * as a formula, so an exported field that came from a hostile transcript or an
 * imported note could run a formula on the machine that opens the CSV. Every
 * cell that starts with one of those gets a leading `'`, which the reader
 * shows verbatim. A leading `-` is deliberately not neutralised, so negative
 * numbers and dash-led text stay verbatim; a spreadsheet can still evaluate
 * such a cell (for example `-1+1`), so it remains a formula vector.
 *
 * The same rule is applied to every piece that follows an inner `;`, not only
 * to the first character: a reader whose list separator is `;` splits the
 * value there and evaluates what follows, so `a;=b` becomes `a;'=b` (and
 * `=a;b` becomes `'=a;b`). A piece that starts with a space is not a trigger,
 * exactly as a cell that starts with a space is not one either, so `a; =x` is
 * left alone; the unneutralised `-` and the space-led piece are the two
 * remaining gaps.
 * The prefix is applied before the quote check, so the quoting rule below is
 * unchanged; it applies to stdout and `--out` alike. `md` and `json` render
 * raw data and are left alone.
 */
function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = Array.isArray(v) ? v.join("|") : String(v);
  const cell = s
    .split(";")
    .map((piece) => (/^[=+@\t\r]/.test(piece) ? `'${piece}` : piece))
    .join(";");
  if (/[",\n\r]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

function renderMarkdown(records: ExportRecord[]): string {
  if (records.length === 0) return "_no frictions match the filter_\n";
  const parts: string[] = [
    `# friction-log export (${records.length} records)`,
    "",
  ];
  for (const r of records) {
    parts.push(`## #${r.id}: ${r.title}`);
    parts.push("");
    parts.push(`- captured: \`${r.capturedAt}\``);
    parts.push(`- status: ${r.status}  source: ${r.source}`);
    if (r.toolSurface) parts.push(`- tool: \`${r.toolSurface}\``);
    if (r.category) parts.push(`- category: ${r.category}`);
    if (r.severity) parts.push(`- severity: ${r.severity}`);
    if (r.recurrenceOfId != null)
      parts.push(`- recurrence-of: #${r.recurrenceOfId}`);
    if (r.tags.length) parts.push(`- tags: ${r.tags.join(", ")}`);
    if (r.description) {
      parts.push("");
      parts.push(r.description);
    }
    parts.push("");
  }
  return parts.join("\n");
}
