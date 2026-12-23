import { existsSync, statSync } from "node:fs";
import {
  describeOverLimit,
  readCapped,
  TRANSCRIPT_MAX_FILE_BYTES,
  TRANSCRIPT_MAX_LINE_CHARS,
} from "../bounded-read.js";
import type { Scanner, ScannerInput, ScannerOutput } from "../types.js";

interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input?: unknown;
}

interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: unknown;
  is_error?: boolean;
}

interface TextBlock {
  type: "text";
  text: string;
}

type ContentBlock =
  | ToolUseBlock
  | ToolResultBlock
  | TextBlock
  | { type: string; [k: string]: unknown };

interface MessageEntry {
  type: "user" | "assistant";
  message?: {
    role: string;
    content?: string | ContentBlock[];
  };
  timestamp?: string;
  cwd?: string;
  sessionId?: string;
  uuid?: string;
}

interface PermissionEntry {
  type: "permission-mode";
  sessionId?: string;
}

type TranscriptEntry =
  MessageEntry | PermissionEntry | { type: string; [k: string]: unknown };

const FRICTION_PHRASE_PATTERNS: RegExp[] = [
  /\bdidn['']?t work\b/i,
  /\bdoesn['']?t work\b/i,
  /\bnot working\b/i,
  /\bunexpected(ly)?\b/i,
  /\bblocked by\b/i,
  /\bfunktioniert nicht\b/i,
  /\bklappt nicht\b/i,
  /\bunerwartet\b/i,
  /\bschl[äa]gt fehl\b/i,
];

const MAX_PHRASE_LINE_CHARS = 280;

interface RawFrictionCandidate {
  toolSurface: string | null;
  title: string;
  description: string | null;
  severity: "low" | "medium" | "high" | null;
  category: string;
}

export class ClaudeCodeAdapter implements Scanner {
  readonly name = "claude-code";

  async scan(input: ScannerInput): Promise<ScannerOutput> {
    const transcriptPath = input.transcriptPath;
    if (!transcriptPath) {
      throw new Error(
        "friction-log: claude-code adapter requires --transcript <path>",
      );
    }
    if (!existsSync(transcriptPath)) {
      throw new Error(
        `friction-log: transcript not found at ${transcriptPath}`,
      );
    }

    const read = readCapped(transcriptPath, TRANSCRIPT_MAX_FILE_BYTES);
    if (read.status === "too-large") {
      throw new Error(
        `friction-log: transcript ${transcriptPath} ${describeOverLimit(read.size, TRANSCRIPT_MAX_FILE_BYTES, read.exact)}`,
      );
    }
    if (read.status === "error") throw read.error as Error;

    const sessionId =
      input.sessionId ?? deriveSessionIdFromPath(transcriptPath);
    // One pass feeds both collectors, so no parsed message outlives its turn.
    const bounds = boundsCollector();
    const candidates = candidateCollector();
    let oversizedLines = 0;
    for (const entry of readMessageEntries(read.text, () => oversizedLines++)) {
      bounds.add(entry);
      candidates.add(entry);
    }
    const { startedAt, endedAt, cwds } = bounds.result();

    return {
      session: {
        id: sessionId,
        startedAt,
        endedAt,
        projectPaths: cwds.length > 0 ? cwds : null,
        transcriptPath,
      },
      frictionCandidates: candidates.result(),
      ...(oversizedLines > 0 ? { oversizedLines } : {}),
    };
  }
}

/**
 * Parse a transcript's JSONL text into the entries the scan uses, yielding only
 * `user` and `assistant` message entries, one at a time.
 *
 * Only these two types carry anything downstream reads (session bounds come
 * from their timestamps and cwds; friction candidates come from their content
 * blocks): every other line, including a bare `{}`, contributes nothing. An
 * entry is yielded and not kept, so the parsed forms of at most two lines (the
 * one being read and the one before it) are held, not that of the whole
 * transcript.
 *
 * The text is walked line by line without materializing every line at once:
 * `text.split("\n")` would keep an array of tens of millions of strings
 * simultaneously for a large file, which is what pushed a 128 MiB transcript
 * past a 2 GB heap. Here each line slice is transient. Blank and unparseable
 * lines are skipped. A line longer than the line limit is not parsed at all;
 * `onOversized` is called once for it and the walk goes on.
 */
function* readMessageEntries(
  text: string,
  onOversized: () => void,
): Generator<MessageEntry> {
  const len = text.length;
  let start = 0;
  while (start <= len) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = len;
    if (end - start > TRANSCRIPT_MAX_LINE_CHARS) {
      onOversized();
    } else {
      const trimmed = text.slice(start, end).trim();
      if (trimmed) {
        let entry: MessageEntry | undefined;
        try {
          const parsed = JSON.parse(trimmed) as TranscriptEntry;
          if (isMessageEntry(parsed)) entry = parsed;
        } catch {
          // Malformed line: skipped, as a real transcript may hold one.
        }
        if (entry) yield entry;
      }
    }
    if (end === len) break;
    start = end + 1;
  }
}

function deriveSessionIdFromPath(transcriptPath: string): string {
  const base =
    transcriptPath.replace(/\\/g, "/").split("/").pop() ?? transcriptPath;
  return base.replace(/\.jsonl$/i, "");
}

function boundsCollector() {
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  const cwds = new Set<string>();
  return {
    add(e: MessageEntry): void {
      const ts = e.timestamp;
      if (ts) {
        if (!startedAt || ts < startedAt) startedAt = ts;
        if (!endedAt || ts > endedAt) endedAt = ts;
      }
      if (typeof e.cwd === "string" && e.cwd.length > 0) cwds.add(e.cwd);
    },
    result: () => ({
      startedAt: startedAt ?? fileMtimeIso(),
      endedAt,
      cwds: [...cwds],
    }),
  };
}

function fileMtimeIso(): string {
  return new Date().toISOString();
}

function isMessageEntry(e: TranscriptEntry): e is MessageEntry {
  return e.type === "user" || e.type === "assistant";
}

function candidateCollector() {
  const toolUseById = new Map<string, string>();
  const out: RawFrictionCandidate[] = [];
  const seenTitles = new Set<string>();

  return {
    add(entry: MessageEntry): void {
      const blocks = normalizeContent(entry.message?.content);

      for (const block of blocks) {
        if (block.type === "tool_use") {
          const tu = block as ToolUseBlock;
          toolUseById.set(tu.id, tu.name);
        } else if (block.type === "tool_result") {
          const tr = block as ToolResultBlock;
          if (!tr.is_error) continue;
          const toolName = toolUseById.get(tr.tool_use_id) ?? "unknown-tool";
          const errText = stringifyContent(tr.content);
          const candidate = toolErrorCandidate(toolName, errText);
          addUnique(out, seenTitles, candidate);
        } else if (block.type === "text" && entry.type === "assistant") {
          const text = (block as TextBlock).text ?? "";
          for (const c of phraseCandidates(text)) {
            addUnique(out, seenTitles, c);
          }
        }
      }
    },
    result: () => out,
  };
}

function addUnique(
  out: RawFrictionCandidate[],
  seen: Set<string>,
  candidate: RawFrictionCandidate,
): void {
  const key = `${candidate.toolSurface ?? ""}|${candidate.title}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({
    ...candidate,
    title: detach(candidate.title),
    description: candidate.description && detach(candidate.description),
  });
}

/**
 * A copy of `s` with storage of its own. A substring can keep the whole string
 * it was cut from alive, so a candidate built from a slice of a message would
 * keep that message's text until the scan ends. The UTF-16 round trip leaves
 * every code unit as it was.
 */
function detach(s: string): string {
  return Buffer.from(s, "utf16le").toString("utf16le");
}

function normalizeContent(
  content: string | ContentBlock[] | undefined,
): ContentBlock[] {
  if (!content) return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  return content;
}

function stringifyContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c && typeof c === "object" && "text" in c)
          return String((c as { text: unknown }).text);
        return JSON.stringify(c);
      })
      .join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

function toolErrorCandidate(
  toolName: string,
  errText: string,
): RawFrictionCandidate {
  const firstLine = errText.split("\n")[0]?.trim() ?? "";
  const exitMatch = /^Exit code (\d+)/i.exec(firstLine);
  if (toolName === "Bash" && exitMatch) {
    const code = exitMatch[1];
    return {
      toolSurface: "bash",
      title: `Bash exited with code ${code}`,
      description: truncate(errText, 2000),
      severity: "medium",
      category: "tool-error",
    };
  }
  const summary = truncate(firstLine || errText, 120);
  return {
    toolSurface: toolName,
    title: `${toolName} returned an error: ${summary}`,
    description: truncate(errText, 2000),
    severity: "medium",
    category: "tool-error",
  };
}

function phraseCandidates(text: string): RawFrictionCandidate[] {
  const candidates: RawFrictionCandidate[] = [];
  const paragraphs = text.split(/\n{2,}/);
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_PHRASE_LINE_CHARS)
      continue;
    if (trimmed.endsWith("?")) continue;
    for (const pattern of FRICTION_PHRASE_PATTERNS) {
      const m = pattern.exec(trimmed);
      if (m) {
        candidates.push({
          toolSurface: null,
          title: `friction phrase: ${truncate(trimmed, 100)}`,
          description: trimmed,
          severity: "low",
          category: "workflow-friction",
        });
        break;
      }
    }
  }
  return candidates;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

export function fileExistsCheck(p: string): boolean {
  return existsSync(p) && statSync(p).isFile();
}
