import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs, {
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it("reads a tiny transcript without a buffer sized to the 128 MiB limit", async () => {
    const transcript = join(tmp, "tiny.jsonl");
    writeFileSync(transcript, "{}\n");
    // Records the allocation behind every buffer handed to the file system
    // while the read runs, and passes the call through unchanged.
    let largest = 0;
    const real = fs.readSync;
    const spy = vi.spyOn(fs, "readSync").mockImplementation(((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      largest = Math.max(largest, buffer.buffer.byteLength);
      return real(fd, buffer, offset, length, position);
    }) as typeof fs.readSync);
    try {
      await runScan({ transcriptPath: transcript, dbPath });
    } finally {
      spy.mockRestore();
    }
    // Above zero: the read did go through the recorded call.
    expect(largest).toBeGreaterThan(0);
    expect(largest).toBeLessThan(1024 * 1024);
  });

  // The over-limit refusal is tested once per entry point: the two CLI cases
  // in "scan CLI over the 128 MiB limit" below (the scanner runs before the
  // db is opened, so those cases also prove no db file is created).
});

describe("readCapped (bounded read helper)", () => {
  // Every kind of input the reader tells apart has one row here, at a small
  // limit; the entry points cover their real limits. The pipes are not rows:
  // the scan and digest CLI cases below and in sync-export.test.ts cover them,
  // and the case after the table observes the memory of small pieces.
  const LIMIT = 4096;

  /** Appends to the file right after the reader has asked for its size. */
  function growAfterStat(file: string, more: string): void {
    const real = fs.fstatSync;
    vi.spyOn(fs, "fstatSync").mockImplementationOnce(((fd: number) => {
      const stat = real(fd);
      fs.appendFileSync(file, more);
      return stat;
    }) as typeof fs.fstatSync);
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const tooLarge = (exact: boolean) => ({
    status: "too-large",
    size: LIMIT + 1,
    exact,
  });
  // The first read asks for one byte more than the reported size, so a
  // two-byte character appended to a grown file is split over two chunks.
  const rows: {
    kind: string;
    content?: string;
    grow?: string;
    expected: Record<string, unknown>;
  }[] = [
    {
      kind: "an empty file",
      content: "",
      expected: { status: "ok", text: "" },
    },
    {
      kind: "a file under the limit",
      content: "h\u00e9llo",
      expected: { status: "ok", text: "h\u00e9llo" },
    },
    {
      kind: "a file of exactly the limit",
      content: "a".repeat(LIMIT - 1) + "z",
      expected: { status: "ok", text: "a".repeat(LIMIT - 1) + "z" },
    },
    {
      kind: "a file one byte over the limit",
      content: "a".repeat(LIMIT + 1),
      expected: tooLarge(true),
    },
    {
      kind: "a file that grows within the limit",
      content: "start",
      grow: "\u00e9 and the end",
      expected: { status: "ok", text: "start\u00e9 and the end" },
    },
    {
      kind: "a file that grows past the limit",
      content: "start",
      grow: "b".repeat(LIMIT),
      expected: tooLarge(false),
    },
  ];
  it.each(rows)("reads or refuses $kind", ({ content, grow, expected }) => {
    const file = join(tmp, "input.txt");
    writeFileSync(file, content ?? "");
    if (grow !== undefined) growAfterStat(file, grow);
    expect(readCapped(file, LIMIT)).toEqual(expected);
  });

  it.each([
    { kind: "a missing file", name: "missing.txt", code: "ENOENT" },
    { kind: "a directory", name: ".", code: "EISDIR" },
  ])("returns the error of $kind", ({ name, code }) => {
    expect(readCapped(join(tmp, name), LIMIT)).toMatchObject({
      status: "error",
      error: { code },
    });
  });

  it("holds memory to the bytes read from a pipe that delivers small pieces", () => {
    // A 512 KiB read limit against a pipe fed one 200-byte piece at a time
    // (paced so each read really gets a short read): the read must refuse
    // at the limit while holding memory close to the bytes it read, not one
    // 64 KiB allocation per read. A reader that allocated per read sits on
    // over 150 MB of buffers here instead of under 2 MB; the child measures
    // its own peak ArrayBuffer bytes around every read (untouched buffers
    // barely show in RSS, so resident memory would not see the difference).
    const limit = 512 * 1024;
    const fifo = join(tmp, "small-reads.fifo");
    execFileSync("mkfifo", [fifo]);
    const writerCode = join(tmp, "small-writer.mjs");
    writeFileSync(
      writerCode,
      `const fs = await import("node:fs");
         const sab = new Int32Array(new SharedArrayBuffer(4));
         const fd = fs.openSync(process.argv[2], "w");
         const b = Buffer.alloc(200, 1);
         for (let i = 0; i < ${Math.floor(limit / 200) + 50}; i++) {
           fs.writeSync(fd, b);
           Atomics.wait(sab, 0, 0, 0.05);
         }
        `,
    );
    const readerCode = join(tmp, "small-reader.mjs");
    writeFileSync(
      readerCode,
      `import { createRequire } from "node:module";
         const require = createRequire(import.meta.url);
         const fs = require("fs");
         const { readCapped } = await import(${JSON.stringify(join(PKG, "src", "bounded-read.ts"))});
         let peak = 0;
         const orig = fs.readSync;
         fs.readSync = function (...a) {
           const r = orig.apply(fs, a);
           const ab = process.memoryUsage().arrayBuffers;
           if (ab > peak) peak = ab;
           return r;
         };
         const res = await readCapped(process.argv[2], ${limit});
         console.log(JSON.stringify({ status: res.status, size: res.status === "too-large" ? res.size : null, exact: res.status === "too-large" ? res.exact : null, peak }));
        `,
    );
    const writer = spawn(process.execPath, [writerCode, fifo], {
      stdio: "ignore",
    });
    try {
      const child = spawnSync(
        process.execPath,
        ["--import", "tsx", readerCode, fifo],
        {
          cwd: PKG,
          encoding: "utf8",
          timeout: 60000,
          env: { HOME: tmp, PATH: process.env["PATH"] },
        },
      );
      expect(child.status).toBe(0);
      const out = JSON.parse(child.stdout.trim()) as {
        status: string;
        size: number | null;
        exact: boolean | null;
        peak: number;
      };
      // Refused at the limit, with an inexact size (more than the limit).
      expect(out.status).toBe("too-large");
      expect(out.size).toBe(limit + 1);
      expect(out.exact).toBe(false);
      expect(out.peak).toBeLessThan(20 * 1024 * 1024);
    } finally {
      writer.kill();
    }
  }, 90_000);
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
      env: {
        ...process.env,
        HOME: tmp,
        FRICTION_LOG_SYNC_EXPORT_PATH: "",
      },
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

  it("refuses a FIFO transcript that reports no size but streams past the limit", () => {
    // A FIFO's fstat size is 0, so only the bytes read can show it is over
    // the limit. The writer keeps feeding, so a reader that took the reported
    // size for granted would block or load the stream instead of refusing it
    // shortly past the limit. Without a known size the message says the
    // transcript is more than the limit rather than naming a byte count.
    const fifo = join(tmp, "cli-stream.fifo");
    execFileSync("mkfifo", [fifo]);
    const pieces = Math.floor((128 * 1024 * 1024) / 4096) + 2048;
    const writer = spawn(
      "/bin/sh",
      [
        "-c",
        `dd if=/dev/zero bs=4096 count=${pieces} 2>/dev/null > "$1"`,
        "sh",
        fifo,
      ],
      { stdio: "ignore" },
    );
    try {
      const r = cliRun(["scan", "--transcript", fifo, "--db", dbPath]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("is more than 134217728 bytes");
      expect(r.stderr).toContain("128 MiB");
      expect(existsSync(dbPath)).toBe(false);
    } finally {
      writer.kill();
    }
  }, 120000);
});

describe("scan CLI on a FIFO transcript within the limit", () => {
  it("reads it to its end across several chunks", () => {
    // A FIFO reports size 0, so its content arrives in 64 KiB chunks. The
    // tool call is the first line and its failed result the last one, several
    // chunks apart: a reader that returned only some of the chunks would lose
    // the friction or the name of the tool, and report no error.
    const toolCall = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
      },
    };
    const failedResult = {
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
    };
    const content = join(tmp, "within.jsonl");
    writeFileSync(
      content,
      `${JSON.stringify(toolCall)}\n${"{}\n".repeat(100_000)}${JSON.stringify(failedResult)}`,
    );
    const fifo = join(tmp, "within.fifo");
    execFileSync("mkfifo", [fifo]);
    const writer = spawn(
      "/bin/sh",
      ["-c", 'exec cat "$1" > "$2"', "sh", content, fifo],
      { stdio: "ignore" },
    );
    try {
      const r = cliRun(["scan", "--transcript", fifo, "--db", dbPath]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("candidates=1 inserted=1");
      const db = new FrictionDb(dbPath);
      try {
        const rows = db.listFrictions({});
        expect(rows.map((f) => f.toolSurface)).toEqual(["bash"]);
      } finally {
        db.close();
      }
    } finally {
      writer.kill();
    }
  }, 30000);
});

function scanWithSmallHeap(transcript: string, heapMb = 256) {
  return spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${heapMb}`,
      "--import",
      "tsx",
      join(PKG, "src", "cli.ts"),
      "scan",
      "--transcript",
      transcript,
      "--db",
      dbPath,
    ],
    {
      cwd: PKG,
      encoding: "utf8",
      timeout: 90000,
      env: {
        ...process.env,
        HOME: tmp,
        FRICTION_LOG_SYNC_EXPORT_PATH: "",
      },
    },
  );
}

// The line limit of the scan, in characters.
const LINE_LIMIT = 16_777_216;

const OVERSIZED_NOTE = (count: number) =>
  `friction-log scan: passed over ${count} transcript line(s) longer than the limit of ${LINE_LIMIT} characters`;

describe("scan CLI memory on a large transcript of ignorable lines", () => {
  it("scans 128 MiB of lines the scan ignores within a 256 MB heap", () => {
    // Every line is a bare {}: the scan reads it and keeps nothing from it.
    // A scan that kept every parsed line, or that materialized every line at
    // once (splitting on line feeds), needs several hundred MB of heap for
    // the 44 million lines and runs out of this one; a scan that holds one
    // line at a time finishes in seconds.
    const filler = join(tmp, "filler.jsonl");
    writeFileSync(filler, "{}\n".repeat(Math.floor((128 * 1024 * 1024) / 3)));
    const r = scanWithSmallHeap(filler);
    expect(r.signal).toBeNull();
    expect(r.stderr).not.toContain("heap out of memory");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("scanned session=");
  }, 120000);
});

describe("scan CLI memory on a large transcript of messages", () => {
  it("scans 127 MiB of user and assistant messages within a 384 MB heap", () => {
    // Every line is a message the scan reads. A scan that kept each parsed
    // message until the end runs out of this heap. The one character outside
    // Latin-1, as real transcripts have, doubles the size of the text in memory.
    const pair = ["user", "assistant"]
      .map((role) =>
        JSON.stringify({
          type: role,
          timestamp: "2026-05-17T10:00:00Z",
          cwd: "/x",
          message: {
            role,
            content: Array.from({ length: 8 }, () => ({
              type: "text",
              text: "ordinary words",
            })),
          },
        }),
      )
      .join("\n");
    const transcript = join(tmp, "messages.jsonl");
    writeFileSync(
      transcript,
      `${pair}\n`.repeat(Math.floor((127 * 1024 * 1024) / (pair.length + 1))) +
        '{"note":"\u2192"}\n',
    );
    const r = scanWithSmallHeap(transcript, 384);
    expect(r.stderr).not.toContain("heap out of memory");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("candidates=0");
  }, 120000);

  it("keeps a candidate without its message's text within a 256 MB heap", () => {
    // Every message gives a candidate with its own title, cut from 100 KiB of
    // error text. A candidate that held on to that text runs out of this heap.
    const transcript = join(tmp, "errors.jsonl");
    const filler = "y".repeat(100 * 1024);
    const fd = openSync(transcript, "w");
    try {
      for (let i = 0; i < 1270; i++) {
        writeFileSync(
          fd,
          `${JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu1",
                  content: `failure number ${i}\n${filler}`,
                  is_error: true,
                },
              ],
            },
          })}\n`,
        );
      }
    } finally {
      closeSync(fd);
    }
    const r = scanWithSmallHeap(transcript);
    expect(r.stderr).not.toContain("heap out of memory");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("candidates=1270 inserted=1270");
  }, 120000);

  it("passes over one dense line of 127 MiB within a 256 MB heap", () => {
    const transcript = join(tmp, "dense.jsonl");
    writeFileSync(
      transcript,
      `{"type":"user","message":{"role":"user","content":[${"{},".repeat(Math.floor((127 * 1024 * 1024) / 3))}{}]}}\n`,
    );
    const r = scanWithSmallHeap(transcript);
    expect(r.stderr).not.toContain("heap out of memory");
    expect(r.status).toBe(0);
    expect(r.stderr.trim()).toBe(OVERSIZED_NOTE(1));
  }, 120000);
});

describe("scan CLI line limit", () => {
  const toolCall = JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
    },
  });

  /** A failed tool result padded to a line of exactly `length` characters. */
  function failedResult(length: number): string {
    const line = (content: string) =>
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content,
              is_error: true,
            },
          ],
        },
      });
    const start = "Exit code 1\n";
    const padding = length - line(start).length;
    return line(start + "x".repeat(padding));
  }

  function storedTitles(): string[] {
    const db = new FrictionDb(dbPath);
    try {
      return db.listFrictions({}).map((f) => f.title);
    } finally {
      db.close();
    }
  }

  it("scans a line of exactly the limit and stores its tool error", () => {
    const line = failedResult(LINE_LIMIT);
    expect(line).toHaveLength(LINE_LIMIT);
    const transcript = join(tmp, "at-limit.jsonl");
    writeFileSync(transcript, `${toolCall}\n${line}\n`);
    const r = cliRun(["scan", "--transcript", transcript, "--db", dbPath]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(storedTitles()).toEqual(["Bash exited with code 1"]);
  }, 30000);

  it.each([
    { mode: "without --silent", flags: [] },
    { mode: "with --silent", flags: ["--silent"] },
  ])(
    "$mode passes over longer lines, notes their number and scans the rest",
    ({ flags }) => {
      const long = failedResult(LINE_LIMIT + 1);
      const transcript = join(tmp, "over-limit.jsonl");
      writeFileSync(
        transcript,
        `${toolCall}\n${long}\n${long}\n${failedResult(200)}\n`,
      );
      const r = cliRun([
        "scan",
        ...flags,
        "--transcript",
        transcript,
        "--db",
        dbPath,
      ]);
      expect(r.status).toBe(0);
      expect(r.stderr.trim()).toBe(OVERSIZED_NOTE(2));
      expect(r.stdout.includes("candidates=1 inserted=1")).toBe(
        flags.length === 0,
      );
      expect(storedTitles()).toEqual(["Bash exited with code 1"]);
    },
    30000,
  );
});
