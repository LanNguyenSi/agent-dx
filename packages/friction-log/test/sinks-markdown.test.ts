import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MarkdownFileSink } from "../src/sinks/markdown-file.js";
import { loadTemplate, render } from "../src/templates.js";
import type { Friction } from "../src/types.js";

let tmp: string;
let savedUmask: number;

// The mode assertions below are about the modes the sink itself asks for, so
// the machine umask must not be able to explain a group/world bit: pin 0o022
// (which would leave 0644 / 0755 on a plain default write) and restore it.
beforeEach(() => {
  savedUmask = process.umask(0o022);
  tmp = mkdtempSync(join(tmpdir(), "friction-log-test-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  process.umask(savedUmask);
});

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function friction(overrides: Partial<Friction> = {}): Friction {
  return {
    id: 42,
    sessionId: "sess-1",
    toolSurface: "mcp:agent-tasks/tasks_list",
    title: "tasks_list returns >100kB",
    description: "A 149kB blob overflows the agent context window.",
    capturedAt: "2026-05-17T19:00:00.000Z",
    severity: "high",
    category: "output-overflow",
    status: "open",
    recurrenceOfId: null,
    source: "manual",
    ...overrides,
  };
}

describe("MarkdownFileSink", () => {
  it("writes a markdown file with frontmatter and rendered body", async () => {
    const sink = new MarkdownFileSink(tmp);
    const t = loadTemplate("output-overflow");
    const rendered = render(t, friction());
    const result = await sink.file(friction(), rendered, {});
    expect(result.ok).toBe(true);
    expect(result.sinkTarget.startsWith(tmp)).toBe(true);
    const content = readFileSync(result.sinkTarget, "utf8");
    expect(content).toContain("friction_id: 42");
    expect(content).toContain("priority: HIGH");
    expect(content).toContain("mcp:agent-tasks/tasks_list");
    expect(content).toContain(
      "# mcp:agent-tasks/tasks_list: output overflows agent context",
    );
  });

  it("honors sinkTarget override directory", async () => {
    const sink = new MarkdownFileSink(tmp);
    const override = join(tmp, "subdir");
    const t = loadTemplate("workflow-friction");
    const rendered = render(t, friction());
    const result = await sink.file(friction(), rendered, {
      sinkTarget: override,
    });
    expect(result.sinkTarget.startsWith(override)).toBe(true);
  });

  it("builds a date-id-slug filename", async () => {
    const sink = new MarkdownFileSink(tmp);
    const t = loadTemplate("workflow-friction");
    const rendered = render(t, friction());
    const result = await sink.file(friction(), rendered, {});
    expect(result.sinkTarget).toMatch(
      /2026-05-17-42-tasks-list-returns-100kb\.md$/,
    );
  });

  it("creates a missing directory level 0700 and the note file 0600", async () => {
    const sink = new MarkdownFileSink(tmp);
    const target = join(tmp, "deep", "nested");
    const t = loadTemplate("output-overflow");
    const rendered = render(t, friction());
    const result = await sink.file(friction(), rendered, {
      sinkTarget: target,
    });
    expect(modeOf(join(tmp, "deep"))).toBe(0o700);
    expect(modeOf(target)).toBe(0o700);
    expect(modeOf(result.sinkTarget)).toBe(0o600);
    expect(modeOf(result.sinkTarget) & 0o077).toBe(0);
  });

  it("leaves an existing --sink-target directory's mode unchanged", async () => {
    const sink = new MarkdownFileSink(tmp);
    const target = join(tmp, "chosen");
    mkdirSync(target, { mode: 0o755 });
    const t = loadTemplate("workflow-friction");
    const rendered = render(t, friction());
    const result = await sink.file(friction(), rendered, {
      sinkTarget: target,
    });
    expect(modeOf(target)).toBe(0o755);
    expect(modeOf(result.sinkTarget)).toBe(0o600);
  });

  it("keeps an existing note file's mode when the same friction is re-filed", async () => {
    const sink = new MarkdownFileSink(tmp);
    const t = loadTemplate("workflow-friction");
    const rendered = render(t, friction());
    const first = await sink.file(friction(), rendered, {});
    expect(modeOf(first.sinkTarget)).toBe(0o600);
    chmodSync(first.sinkTarget, 0o644);
    const second = await sink.file(friction(), rendered, {});
    expect(second.sinkTarget).toBe(first.sinkTarget);
    expect(modeOf(second.sinkTarget)).toBe(0o644);
  });
});
