import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS,
  noStdinContentError,
  readStdin,
  stdinFirstByteTimeoutMs,
  type StdinLike,
} from "../src/stdin.js";
import { MAX_FILE_BYTES } from "../src/util/bounded-read.js";

// A plain EventEmitter satisfies `StdinLike` (see its comment in
// src/stdin.ts) without spinning up a real stream or a subprocess, so
// `readStdin`'s arm-once/disarm-on-first-chunk behavior is pinned here at
// unit-test speed and precision (fake timers), while test/cli.test.ts keeps
// the end-to-end subprocess coverage for the two argv-visible shapes.
// The fake delivers Buffer chunks, exactly what a real stdin delivers when
// `readStdin` does NOT call setEncoding: readStdin decodes the bytes itself
// (a StringDecoder), so a fake emitting strings would test an input shape
// production never produces.
class FakeStdin extends EventEmitter implements StdinLike {
  paused = false;
  // Separate from `paused` (which only records the latest state) so a
  // test can assert pause() fired exactly once, from the timeout handler
  // alone, rather than merely that it fired at least once.
  pauseCallCount = 0;
  pause(): void {
    this.paused = true;
    this.pauseCallCount++;
  }
  emitData(text: string | Buffer): void {
    this.emit("data", Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8"));
  }
}

describe("stdinFirstByteTimeoutMs", () => {
  it("undefined env falls back to the default", () => {
    expect(stdinFirstByteTimeoutMs({})).toBe(
      DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS,
    );
    expect(DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS).toBe(10_000);
  });

  it("a non-numeric value falls back to the default", () => {
    expect(
      stdinFirstByteTimeoutMs({ SLOP_DETECTOR_STDIN_TIMEOUT_MS: "abc" }),
    ).toBe(DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS);
  });

  it("a negative value falls back to the default", () => {
    expect(
      stdinFirstByteTimeoutMs({ SLOP_DETECTOR_STDIN_TIMEOUT_MS: "-5" }),
    ).toBe(DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS);
  });

  it("zero falls back to the default (must be strictly positive)", () => {
    expect(
      stdinFirstByteTimeoutMs({ SLOP_DETECTOR_STDIN_TIMEOUT_MS: "0" }),
    ).toBe(DEFAULT_STDIN_FIRST_BYTE_TIMEOUT_MS);
  });

  it("a valid positive value is used as-is", () => {
    expect(
      stdinFirstByteTimeoutMs({ SLOP_DETECTOR_STDIN_TIMEOUT_MS: "250" }),
    ).toBe(250);
  });
});

describe("readStdin", () => {
  it("resolves with the collected data on end", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    stdin.emitData("hello ");
    stdin.emitData("world");
    stdin.emit("end");
    await expect(promise).resolves.toBe("hello world");
  });

  it("rejects with the never-written error if nothing arrives before the bound", async () => {
    vi.useFakeTimers();
    try {
      const stdin = new FakeStdin();
      const promise = readStdin(50, stdin);
      const assertion = expect(promise).rejects.toThrow(
        /stdin produced no data for 50ms and never ended/,
      );
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
      expect(stdin.paused).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the guard is disarmed on the first chunk and never re-armed: a stall after data does not reject", async () => {
    vi.useFakeTimers();
    try {
      const stdin = new FakeStdin();
      const promise = readStdin(50, stdin);
      stdin.emitData("partial");
      // Longer than the bound, well past where a re-armed timer would have
      // fired again -- this is the mutant (a)-killing assertion: restoring
      // the old re-arm-on-every-chunk behavior makes this reject instead.
      await vi.advanceTimersByTimeAsync(500);
      stdin.emitData(" more");
      stdin.emit("end");
      await expect(promise).resolves.toBe("partial more");
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates a stream error and clears the timer", async () => {
    vi.useFakeTimers();
    try {
      const stdin = new FakeStdin();
      const promise = readStdin(1_000, stdin);
      const boom = new Error("boom");
      stdin.emit("error", boom);
      await expect(promise).rejects.toBe(boom);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("late data and end after the bound fired do not re-arm the guard or change the outcome", async () => {
    vi.useFakeTimers();
    try {
      const stdin = new FakeStdin();
      const promise = readStdin(50, stdin);
      // Attach the rejection handler before advancing the clock, so the
      // rejection this produces is observed and never surfaces as an
      // unhandled rejection.
      const assertion = expect(promise).rejects.toThrow(
        /stdin produced no data for 50ms and never ended/,
      );
      await vi.advanceTimersByTimeAsync(50);
      // The promise already settled (rejected); a producer that shows up
      // late must not change that outcome or throw on its own.
      stdin.emitData("too late");
      // Advance past the bound again before `end`: if the data handler
      // above wrongly re-armed the guard, this is where that second
      // timer fires and calls pause() a second time. The real `end`
      // handler's own disarm() would clean up any dangling timer either
      // way, so checking timer count only after `end` cannot catch a
      // re-arm that already fired and settled in between; the pause()
      // count below is what actually discriminates it.
      await vi.advanceTimersByTimeAsync(50);
      stdin.emit("end");
      await assertion;
      // A data handler that re-armed the guard (instead of staying a
      // no-op once already disarmed) would leave a fresh timer pending
      // here.
      expect(vi.getTimerCount()).toBe(0);
      // pause() fires exactly once, from the timeout handler itself; a
      // mutant that drops that call leaves this at 0, and a mutant that
      // re-arms the guard in the data handler leaves this at 2 (once
      // from the original bound, once from the re-armed timer that
      // fires on the second advance above).
      expect(stdin.pauseCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an immediate end with no data resolves '' and clears the timer", async () => {
    vi.useFakeTimers();
    try {
      const stdin = new FakeStdin();
      const promise = readStdin(1_000, stdin);
      stdin.emit("end");
      await expect(promise).resolves.toBe("");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the timer on the success path (data then end)", async () => {
    vi.useFakeTimers();
    try {
      const stdin = new FakeStdin();
      const promise = readStdin(1_000, stdin);
      stdin.emitData("hello");
      stdin.emit("end");
      await expect(promise).resolves.toBe("hello");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // The size bound: piped content is capped by the same non-configurable
  // MAX_FILE_BYTES as a scanned file (src/util/bounded-read.ts), counted in
  // the RAW BYTES of each chunk, never in a re-encoding of the decoded
  // text. The fixtures make the units observable: each `€` costs 3 bytes
  // and each invalid 0xFF byte decodes to a U+FFFD that would cost 3 bytes
  // if re-encoded, so both make "over the limit in bytes" and "far under
  // it in characters (or in raw bytes)" true at once -- a reader counting
  // characters or decoded bytes refuses them, a raw-byte reader scans them
  // exactly like the same bytes in a file.
  const emitInChunks = (stdin: FakeStdin, data: Buffer): void => {
    for (let i = 0; i < data.length; i += 100_000) {
      stdin.emit("data", data.subarray(i, i + 100_000));
    }
  };
  const utf8 = (text: string): Buffer => Buffer.from(text, "utf8");
  const OVER_ASCII = utf8("a".repeat(MAX_FILE_BYTES + 1));
  const EXACT_ASCII = utf8("a".repeat(MAX_FILE_BYTES));
  // floor(MAX/3) `€` fill the limit 3 bytes at a time; 2 `a` complete it.
  const EXACT_MULTIBYTE = utf8(
    "€".repeat(Math.floor(MAX_FILE_BYTES / 3)) + "aa",
  );
  // One byte over the limit in bytes, well under it in characters.
  const OVER_MULTIBYTE = utf8("€".repeat(Math.floor(MAX_FILE_BYTES / 3) + 1));
  // Invalid bytes: each 0xFF decodes to a 3-byte U+FFFD, so a reader
  // counting decoded (or re-encoded) bytes sees 3x the raw size and
  // refuses what the raw count, and a file of the same bytes, accepts.
  const UNDER_INVALID = Buffer.alloc(MAX_FILE_BYTES - 1000, 0xff);
  const EXACT_INVALID = Buffer.alloc(MAX_FILE_BYTES, 0xff);
  const OVER_INVALID = Buffer.alloc(MAX_FILE_BYTES + 1, 0xff);

  const rejectionOf = async (promise: Promise<string>): Promise<Error> => {
    let err: Error | undefined;
    await promise.then(
      () => {
        err = new Error(
          "readStdin resolved; expected the over-limit rejection",
        );
      },
      (e: unknown) => {
        err = e as Error;
      },
    );
    expect(err).toBeInstanceOf(Error);
    return err!;
  };

  it("ASCII input of exactly the limit resolves (input at the limit is read, not refused)", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    emitInChunks(stdin, EXACT_ASCII);
    stdin.emit("end");
    await expect(promise).resolves.toBe(EXACT_ASCII.toString("utf8"));
    expect(stdin.pauseCallCount).toBe(0);
  });

  it("multi-byte input of exactly the limit in BYTES resolves (3-byte `€` counted as bytes, not characters)", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    emitInChunks(stdin, EXACT_MULTIBYTE);
    stdin.emit("end");
    await expect(promise).resolves.toBe(EXACT_MULTIBYTE.toString("utf8"));
    expect(stdin.pauseCallCount).toBe(0);
  });

  it("invalid bytes below the RAW limit are scanned (decoded U+FFFD must not inflate the counted size)", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    emitInChunks(stdin, UNDER_INVALID);
    stdin.emit("end");
    // Decoded exactly as `setEncoding("utf8")` did: one U+FFFD per byte,
    // and scanned, not refused -- the same 0xFF bytes as a file are.
    await expect(promise).resolves.toBe("\uFFFD".repeat(UNDER_INVALID.length));
    expect(stdin.pauseCallCount).toBe(0);
  });

  it("invalid bytes of exactly the RAW limit in BYTES resolve", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    emitInChunks(stdin, EXACT_INVALID);
    stdin.emit("end");
    await expect(promise).resolves.toBe("\uFFFD".repeat(EXACT_INVALID.length));
    expect(stdin.pauseCallCount).toBe(0);
  });

  it("invalid bytes one over the RAW limit reject (raw bytes decide, not the decoded inflation)", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    emitInChunks(stdin, OVER_INVALID);
    stdin.emit("end");
    const err = await rejectionOf(promise);
    expect(err.message).toContain(`${MAX_FILE_BYTES}-byte`);
    expect(stdin.pauseCallCount).toBe(1);
  });

  it("ASCII input one byte over the limit rejects with a usage error naming the limit and its own advice", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    emitInChunks(stdin, OVER_ASCII);
    const err = await rejectionOf(promise);
    expect(err.message).toContain(`${MAX_FILE_BYTES}-byte`);
    expect(err.message).toContain("(5 MiB) read limit");
    expect(err.message).toContain("nothing was scanned");
    // Its own advice (F of the over-limit shape): the empty-stdin advice
    // ("pipe it in, or pass a path") is wrong when the content is too big
    // -- an oversized FILE hits the same limit.
    expect(err.message).not.toContain("Pipe content in");
    expect(err.message).toMatch(/same limit/);
    expect(stdin.pauseCallCount).toBe(1);
  });

  it("multi-byte input over the limit in BYTES rejects although it is under it in characters", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    emitInChunks(stdin, OVER_MULTIBYTE);
    const err = await rejectionOf(promise);
    expect(err.message).toContain(`${MAX_FILE_BYTES}-byte`);
    expect(stdin.pauseCallCount).toBe(1);
  });

  it("a multi-byte character and a BOM split across chunk boundaries decode whole (the StringDecoder is stream-wide, not per chunk)", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    const full = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]), // UTF-8 BOM
      utf8("ab€€cd"),
      utf8("€").subarray(0, 2), // input that ends inside a character
    ]);
    // Chunk boundaries cut the BOM after one byte and the first `€`
    // through its middle: a decoder restarted per chunk would emit U+FFFD
    // for each fragment, a stream-wide one reassembles both. The decoded
    // text is what today's `setEncoding("utf8")` produced (Node's
    // StringDecoder), BOM included as a leading U+FEFF.
    stdin.emit("data", full.subarray(0, 1));
    stdin.emit("data", full.subarray(1, 5));
    stdin.emit("data", full.subarray(5));
    stdin.emit("end");
    await expect(promise).resolves.toBe("\uFEFFab€€cd\uFFFD");
  });

  it("once over the limit the reader stops: later data and end do not change the rejection or pause again", async () => {
    const stdin = new FakeStdin();
    const promise = readStdin(1_000, stdin);
    const assertion = expect(promise).rejects.toThrow(/read limit/);
    emitInChunks(stdin, OVER_ASCII);
    // More chunks after the verdict: the data handler must ignore them, so
    // nothing re-fires the pause (pauseCallCount stays at the one from the
    // rejection itself) and the rejection stands after `end`.
    emitInChunks(stdin, OVER_ASCII);
    stdin.emit("end");
    await assertion;
    expect(stdin.pauseCallCount).toBe(1);
  });
});

describe("noStdinContentError", () => {
  it("names --stdin-path and the reason", () => {
    const err = noStdinContentError("stdin is a TTY, so nothing was piped in");
    expect(err!.message).toContain("stdin is a TTY");
    expect(err!.message).toContain("--stdin-path");
    expect(err!.message).toMatch(/nothing was scanned/);
  });
});
