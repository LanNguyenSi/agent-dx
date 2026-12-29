import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MarkdownFileSink } from "../src/sinks/markdown-file.js";
import { loadTemplate, render } from "../src/templates.js";
import type { Friction } from "../src/types.js";

const PKG = join(import.meta.dirname, "..");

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
    const written = readFileSync(first.sinkTarget, "utf8");
    // Longer than the note, so a re-file that does not empty it leaves a tail.
    writeFileSync(first.sinkTarget, "x".repeat(written.length + 500));
    const second = await sink.file(friction(), rendered, {});
    expect(second.sinkTarget).toBe(first.sinkTarget);
    expect(modeOf(second.sinkTarget)).toBe(0o644);
    expect(readFileSync(second.sinkTarget, "utf8")).toBe(written);
  });

  it.each([
    ["a regular file", true],
    ["nothing", false],
  ])(
    "refuses a link at the note path to %s and leaves the target alone",
    async (_label, exists) => {
      const sink = new MarkdownFileSink(tmp);
      const rendered = render(loadTemplate("workflow-friction"), friction());
      const notePath = (await sink.file(friction(), rendered, {})).sinkTarget;
      unlinkSync(notePath);
      const target = join(tmp, "victim.txt");
      if (exists) {
        writeFileSync(target, "untouched\n");
        chmodSync(target, 0o644);
      }
      symlinkSync(target, notePath);

      await expect(sink.file(friction(), rendered, {})).rejects.toThrow(
        `symbolic link ${notePath}`,
      );

      expect(lstatSync(notePath).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(exists);
      if (exists) {
        expect(readFileSync(target, "utf8")).toBe("untouched\n");
        expect(modeOf(target)).toBe(0o644);
      }
    },
  );

  it("leaves no descriptor open, whether a note is written or refused", async () => {
    const sink = new MarkdownFileSink(tmp);
    const rendered = render(loadTemplate("workflow-friction"), friction());
    const refused = friction({ id: 43 });
    const notePath = (await sink.file(refused, rendered, {})).sinkTarget;
    unlinkSync(notePath);
    const target = join(tmp, "victim.txt");
    writeFileSync(target, "untouched\n");
    symlinkSync(target, notePath);
    const openDescriptors = () => readdirSync("/dev/fd").length;

    const before = openDescriptors();
    for (let i = 0; i < 5; i += 1) {
      await sink.file(friction(), rendered, {});
      await expect(sink.file(refused, rendered, {})).rejects.toThrow(
        "symbolic link",
      );
    }

    expect(openDescriptors()).toBe(before);
  });

  it("writes through a link at the note path to a device", async () => {
    const sink = new MarkdownFileSink(tmp);
    const rendered = render(loadTemplate("workflow-friction"), friction());
    const notePath = (await sink.file(friction(), rendered, {})).sinkTarget;
    unlinkSync(notePath);
    symlinkSync("/dev/null", notePath);

    await expect(sink.file(friction(), rendered, {})).resolves.toMatchObject({
      ok: true,
    });
  });

  it("writes into a sink directory that is itself a link", async () => {
    const real = join(tmp, "real");
    mkdirSync(real);
    const linked = join(tmp, "linked");
    symlinkSync(real, linked);
    const sink = new MarkdownFileSink(linked);
    const rendered = render(loadTemplate("workflow-friction"), friction());

    await sink.file(friction(), rendered, {});

    expect(readdirSync(real)).toHaveLength(1);
  });

  // A blocking open of a FIFO stops the whole thread, so the command runs in a
  // child that the timeout can kill.
  it.each([
    ["a FIFO", false],
    ["a link to a FIFO", true],
  ])(
    "does not block `file` when %s sits at the note path",
    (_label, viaLink) => {
      const notes = join(tmp, "notes");
      const env = {
        ...process.env,
        HOME: tmp,
        XDG_CONFIG_HOME: join(tmp, "cfg"),
        XDG_DATA_HOME: join(tmp, "data"),
        FRICTION_LOG_CONFIG: join(tmp, "none.yml"),
        FRICTION_LOG_DB: join(tmp, "db.sqlite"),
        FRICTION_LOG_SYNC_EXPORT_PATH: "",
      };
      const cli = (...args: string[]) =>
        spawnSync(
          process.execPath,
          ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args],
          { cwd: PKG, encoding: "utf8", timeout: 15_000, env },
        );
      expect(cli("log", "--title", "a").status).toBe(0);
      expect(cli("file", "1", "--sink-target", notes).status).toBe(0);
      const [name] = readdirSync(notes);
      const notePath = join(notes, name!);
      unlinkSync(notePath);
      const fifo = viaLink ? join(tmp, "fifo") : notePath;
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      if (viaLink) symlinkSync(fifo, notePath);

      const res = cli("file", "1", "--sink-target", notes);

      expect(res.error).toBeUndefined();
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("ENXIO");
      expect(res.stderr).toContain(notePath);
    },
    60_000,
  );
});
