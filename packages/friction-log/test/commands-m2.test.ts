import { spawn, spawnSync, execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCapped } from "../src/bounded-read.js";
import { runBilanz, formatBilanz } from "../src/commands/bilanz.js";
import { runFile } from "../src/commands/file.js";
import { runLog } from "../src/commands/log.js";
import { runRm } from "../src/commands/rm.js";
import { payloadToScanInput, runScan } from "../src/commands/scan.js";
import { runUpdate } from "../src/commands/update.js";
import { FrictionDb } from "../src/db.js";

let tmp: string;
let dbPath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "friction-log-m2-"));
  dbPath = join(tmp, "db.sqlite");
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeTranscript(name: string, lines: object[]): string {
  const p = join(tmp, name);
  writeFileSync(
    p,
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8",
  );
  return p;
}

describe("runScan", () => {
  it("upserts session and inserts unique candidates with source=scan", async () => {
    const transcript = writeTranscript("s1.jsonl", [
      {
        type: "user",
        timestamp: "2026-05-17T10:00:00Z",
        cwd: "/x",
        message: { role: "user", content: "hi" },
      },
      {
        type: "assistant",
        timestamp: "2026-05-17T10:01:00Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
        },
      },
      {
        type: "user",
        timestamp: "2026-05-17T10:01:02Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: "Exit code 2\nboom",
              is_error: true,
            },
          ],
        },
      },
    ]);

    const out = await runScan({
      transcriptPath: transcript,
      sessionId: "s1",
      dbPath,
    });
    expect(out.candidatesFound).toBe(1);
    expect(out.inserted).toBe(1);
    expect(out.skippedDuplicates).toBe(0);

    const db = new FrictionDb(dbPath);
    try {
      const session = db.getSession("s1");
      expect(session?.transcriptPath).toBe(transcript);
      expect(session?.adapter).toBe("claude-code");
      const frictions = db.listFrictionsForSession("s1");
      expect(frictions).toHaveLength(1);
      expect(frictions[0].source).toBe("scan");
      expect(frictions[0].title).toBe("Bash exited with code 2");
    } finally {
      db.close();
    }
  });

  it("is idempotent: re-running scan skips duplicates", async () => {
    const transcript = writeTranscript("s2.jsonl", [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: "Exit code 1",
              is_error: true,
            },
          ],
        },
      },
    ]);

    const first = await runScan({
      transcriptPath: transcript,
      sessionId: "s2",
      dbPath,
    });
    expect(first.inserted).toBe(1);
    const second = await runScan({
      transcriptPath: transcript,
      sessionId: "s2",
      dbPath,
    });
    expect(second.inserted).toBe(0);
    expect(second.skippedDuplicates).toBe(1);
  });

  it("refuses a transcript over the 128 MiB scan limit and stores no session or db", async () => {
    // The scanner runs before the db is opened, so a refusal must leave no db
    // file behind at all: no session, no friction.
    const big = join(tmp, "big.jsonl");
    const fd = openSync(big, "w");
    try {
      ftruncateSync(fd, 128 * 1024 * 1024 + 1);
    } finally {
      closeSync(fd);
    }
    await expect(
      runScan({ transcriptPath: big, sessionId: "big", dbPath }),
    ).rejects.toThrow(
      /is 134217729 bytes, over the 128 MiB \(134217728-byte\) limit/,
    );
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe("readCapped (bounded read helper)", () => {
  // The pipe (no reported size) and grow cases cannot be driven through
  // import/digest/scan reliably or cheaply (a pipe at the real 128 MiB limit
  // is slow, a mid-read grow is racy), so the reader's input space is covered
  // here as one table at a small limit, and the entry points above cover the
  // reported-size case at their real limits.
  const LIMIT = 4096;
  const EXTRA = 64 * 1024;
  function produce(kind: string): ReturnType<typeof readCapped> {
    if (kind === "under") {
      const p = join(tmp, "under.txt");
      writeFileSync(p, "hello");
      return readCapped(p, LIMIT);
    }
    if (kind === "exact") {
      const p = join(tmp, "exact.txt");
      writeFileSync(p, Buffer.alloc(LIMIT));
      return readCapped(p, LIMIT);
    }
    if (kind === "over") {
      const p = join(tmp, "over.txt");
      writeFileSync(p, Buffer.alloc(LIMIT + 1));
      return readCapped(p, LIMIT);
    }
    if (kind === "pipe") {
      // A FIFO reports size 0 but carries more than the limit: the reader must
      // stop shortly past the limit, not buffer the whole stream.
      const fifo = join(tmp, "pipe.txt");
      execFileSync("mkfifo", [fifo]);
      const writer = spawn(
        "/bin/sh",
        ["-c", `head -c ${LIMIT + EXTRA + 1024} /dev/zero > ${fifo}`],
        { stdio: "ignore" },
      );
      try {
        return readCapped(fifo, LIMIT);
      } finally {
        writer.kill();
      }
    }
    // missing
    return readCapped(join(tmp, "does-not-exist.txt"), LIMIT);
  }

  it.each(["under", "exact", "over", "pipe", "missing"])(
    "readCapped at a %s file honours the limit",
    (kind) => {
      const res = produce(kind);
      if (kind === "under" || kind === "exact") {
        expect(res.status).toBe("ok");
      } else if (kind === "over") {
        expect(res.status).toBe("too-large");
        if (res.status === "too-large") expect(res.size).toBe(LIMIT + 1);
      } else if (kind === "pipe") {
        // Refused, and refused without reading the whole stream: the reported
        // size is only a little past the limit, not the full LIMIT+EXTRA written.
        expect(res.status).toBe("too-large");
        if (res.status === "too-large") {
          expect(res.size).toBeGreaterThan(LIMIT);
          expect(res.size).toBeLessThanOrEqual(LIMIT + EXTRA);
        }
      } else {
        expect(res.status).toBe("error");
      }
    },
  );
});

describe("payloadToScanInput", () => {
  it("honors snake_case keys", () => {
    expect(
      payloadToScanInput({ session_id: "s", transcript_path: "/p" }),
    ).toEqual({
      sessionId: "s",
      transcriptPath: "/p",
      adapter: undefined,
    });
  });
  it("honors camelCase keys", () => {
    expect(
      payloadToScanInput({ sessionId: "s", transcriptPath: "/p" }),
    ).toEqual({
      sessionId: "s",
      transcriptPath: "/p",
      adapter: undefined,
    });
  });
});

describe("runBilanz", () => {
  it("formats a session with frictions and filed tasks", async () => {
    const transcript = writeTranscript("s3.jsonl", [
      {
        type: "user",
        timestamp: "2026-05-17T10:00:00Z",
        cwd: "/x",
        message: { role: "user", content: "hi" },
      },
      {
        type: "assistant",
        timestamp: "2026-05-17T10:01:00Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
        },
      },
      {
        type: "user",
        timestamp: "2026-05-17T10:01:02Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: "Exit code 1",
              is_error: true,
            },
          ],
        },
      },
    ]);
    await runScan({ transcriptPath: transcript, sessionId: "s3", dbPath });
    const frictions = (() => {
      const db = new FrictionDb(dbPath);
      try {
        return db.listFrictionsForSession("s3");
      } finally {
        db.close();
      }
    })();
    const sinkDir = join(tmp, "sink");
    await runFile({ frictionId: frictions[0].id, sinkTarget: sinkDir, dbPath });

    const out = await runBilanz({ sessionId: "s3", dbPath });
    expect(out.session.id).toBe("s3");
    expect(out.formatted).toContain("Dogfood bilanz");
    expect(out.formatted).toContain("Tools in friction candidates");
    expect(out.formatted).toContain("bash");
    expect(out.formatted).toContain("Frictions noticed");
    expect(out.formatted).toContain("Bash exited");
    expect(out.formatted).toContain("Tasks filed");
    expect(out.formatted).toContain("markdown-file");
  });

  it("highlights frictions without a filed task", async () => {
    const transcript = writeTranscript("s4.jsonl", [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: "Exit code 1",
              is_error: true,
            },
          ],
        },
      },
    ]);
    await runScan({ transcriptPath: transcript, sessionId: "s4", dbPath });
    const out = await runBilanz({ sessionId: "s4", dbPath });
    expect(out.formatted).toContain("Open frictions without a filed task");
    expect(out.formatted).toContain("friction-log file <id>");
  });

  it("throws when the requested session is not in the db", async () => {
    await expect(runBilanz({ sessionId: "nope", dbPath })).rejects.toThrow(
      /not found/,
    );
  });

  it("throws when no sessions exist and no id given", async () => {
    await expect(runBilanz({ dbPath })).rejects.toThrow(/no sessions/);
  });
});

describe("runRm", () => {
  it("removes a friction and any task rows pointing at it", async () => {
    const f = runLog({ title: "tmp", dbPath });
    const sinkDir = join(tmp, "sink");
    await runFile({ frictionId: f.id, sinkTarget: sinkDir, dbPath });
    const out = runRm({ frictionId: f.id, dbPath });
    expect(out.removed).toBe(true);
    const db = new FrictionDb(dbPath);
    try {
      expect(db.getFriction(f.id)).toBeNull();
      expect(db.listTasksForFriction(f.id)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("throws on missing friction", () => {
    expect(() => runRm({ frictionId: 9999, dbPath })).toThrow(/not found/);
  });
});

describe("runUpdate", () => {
  it("changes status", () => {
    const f = runLog({ title: "tmp", dbPath });
    const out = runUpdate({ frictionId: f.id, status: "wontfix", dbPath });
    expect(out.status).toBe("wontfix");
    const db = new FrictionDb(dbPath);
    try {
      expect(db.getFriction(f.id)?.status).toBe("wontfix");
    } finally {
      db.close();
    }
  });

  it("throws on missing friction", () => {
    expect(() =>
      runUpdate({ frictionId: 9999, status: "open", dbPath }),
    ).toThrow(/not found/);
  });
});

describe("formatBilanz", () => {
  it("handles the empty case gracefully", () => {
    const txt = formatBilanz({
      session: {
        id: "s",
        startedAt: "2026-05-17T10:00:00Z",
        endedAt: null,
        projectPaths: null,
        transcriptPath: null,
        adapter: "claude-code",
      },
      toolsExercised: [],
      frictions: [],
    });
    expect(txt).toContain("Dogfood bilanz");
    expect(txt).toContain("_none: no tool appeared in a friction candidate");
    expect(txt).toContain("_none recorded");
    expect(txt).toContain("_none yet_");
  });
});

const PKG = join(import.meta.dirname, "..");

function cliRun(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", join(PKG, "src", "cli.ts"), ...args],
    {
      cwd: PKG,
      encoding: "utf8",
      timeout: 20000,
      env: { ...process.env, FRICTION_LOG_SYNC_EXPORT_PATH: "" },
    },
  );
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("scan CLI over the 128 MiB limit", () => {
  function oversizedTranscript(name: string): string {
    const big = join(tmp, name);
    const fd = openSync(big, "w");
    try {
      ftruncateSync(fd, 128 * 1024 * 1024 + 1);
    } finally {
      closeSync(fd);
    }
    return big;
  }

  it("exits 1 naming the size and the limit", () => {
    const big = oversizedTranscript("cli-big.jsonl");
    const r = cliRun(["scan", "--transcript", big, "--db", dbPath]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("128 MiB");
    expect(r.stderr).toContain("134217729");
    expect(existsSync(dbPath)).toBe(false);
  }, 30000);

  it("with --silent prints one stderr line and exits 0, storing nothing", () => {
    const big = oversizedTranscript("cli-big-silent.jsonl");
    const r = cliRun(["scan", "--silent", "--transcript", big, "--db", dbPath]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    const lines = r.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("friction-log scan (silent)");
    expect(lines[0]).toContain("128 MiB");
    expect(existsSync(dbPath)).toBe(false);
  }, 30000);
});
