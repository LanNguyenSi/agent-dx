import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import {
  execCommand,
  signalNumberFromExitCode,
  stdioWatchBoundMs,
} from "../src/exec.js";
import { execCommand as execCommandFromIndex } from "../src/index.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-exec-test-"),
  );
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("execCommand", () => {
  it("captures exit 0 and stdoutTail for a simple command", async () => {
    const logDir = makeTmpDir();
    const result = await execCommand("echo hi", { logDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdoutTail.trim()).toBe("hi");
    expect(result.timedOut).toBe(false);
    expect(fs.existsSync(result.logPath)).toBe(true);
    expect(fs.readFileSync(result.logPath, "utf8").trim()).toBe("hi");
  });

  it("captures a non-zero exit code and stderr", async () => {
    const logDir = makeTmpDir();
    const result = await execCommand("echo boom 1>&2; exit 3", { logDir });
    expect(result.exitCode).toBe(3);
    expect(result.stderrTail.trim()).toBe("boom");
  });

  it("caps tails to the last 60 lines and at most 6000 characters per stream", async () => {
    const logDir = makeTmpDir();
    // 200 lines, each well under 6000 chars alone, to test the line cap.
    // Counted with a `while` loop and `$(( ))` arithmetic (both POSIX shell)
    // rather than `seq`, which is not in POSIX and is absent on some
    // minimal images.
    const result = await execCommand(
      "i=1; while [ $i -le 200 ]; do echo line-$i; i=$((i+1)); done",
      {
        logDir,
      },
    );
    const lines = result.stdoutTail.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBeLessThanOrEqual(60);
    expect(lines[lines.length - 1]).toBe("line-200");
    expect(result.stdoutTail.length).toBeLessThanOrEqual(6000);

    const logDir2 = makeTmpDir();
    // One very long single line, to test the character cap independent of
    // the line cap.
    const longLine = "y".repeat(20000);
    const result2 = await execCommand(`printf '%s' '${longLine}'`, {
      logDir: logDir2,
    });
    expect(result2.stdoutTail.length).toBeLessThanOrEqual(6000);
  });

  it("hits the timeout and reports timedOut: true for a long-running command", async () => {
    const logDir = makeTmpDir();
    const result = await execCommand("sleep 5", { logDir, timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  }, 10000);

  it("an aborted signal kills the child and resolves with aborted: true instead of leaving it running", async () => {
    const logDir = makeTmpDir();
    const controller = new AbortController();
    const promise = execCommand("sleep 5", {
      logDir,
      signal: controller.signal,
    });
    // Give the child a moment to actually start before aborting it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    const result = await promise;
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
  }, 10000);

  it("kills the child straight away, and reports aborted: true, for a signal that is already aborted when the call starts", async () => {
    const logDir = makeTmpDir();
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const result = await execCommand("sleep 10", {
      logDir,
      signal: controller.signal,
    });
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    // The pre-check runs before the command could plausibly finish: an
    // already-aborted signal must not be noticed only once the child has
    // run to completion.
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15000);

  // The second row is the shape of `sh -c '...; true'` and `npm test`: the
  // command ends on the SIGTERM the timeout sends (so the run settles),
  // while a descendant in the same group ignores it and is only reached by
  // the SIGKILL that follows the grace. The third row aborts the run while
  // it waits for that SIGKILL: the abort ends the wait with the SIGKILL at
  // once instead of sitting out the rest of the grace. A descendant that
  // exits on SIGTERM ends the run well before the grace is up: the wait
  // for the SIGKILL stops as soon as nothing of the group is left. The
  // fourth row has no wrapper at all: the command itself ignores SIGTERM,
  // so the run only settles once the SIGKILL after the grace has landed.
  it.each([
    {
      descendant: "a descendant that exits on SIGTERM",
      ignoresSigterm: false,
      abortAfterMs: undefined,
      maxElapsedMs: 3500,
      direct: false,
    },
    {
      descendant: "a descendant that ignores SIGTERM",
      ignoresSigterm: true,
      abortAfterMs: undefined,
      maxElapsedMs: 8000,
      direct: false,
    },
    {
      descendant: "a descendant that ignores SIGTERM, aborted during the grace",
      ignoresSigterm: true,
      abortAfterMs: 2500,
      maxElapsedMs: 3500,
      direct: false,
    },
    {
      descendant: "the command itself ignoring SIGTERM",
      ignoresSigterm: true,
      abortAfterMs: undefined,
      maxElapsedMs: 8000,
      direct: true,
    },
  ])(
    "--timeout kills the whole process group of a run with $descendant",
    async ({ ignoresSigterm, abortAfterMs, maxElapsedMs, direct }) => {
      const logDir = makeTmpDir();
      const dir = makeTmpDir();
      const heartbeat = path.join(dir, "heartbeat.txt");
      const workerPath = path.join(dir, "worker.js");
      const spawnerPath = path.join(dir, "spawner.js");

      // The worker is a descendant that inherits the command's stdout and
      // stderr and outlives the command's own process unless the whole
      // group is signalled. It would run far longer than the timeout, and
      // its heartbeat file says whether it is still running.
      fs.writeFileSync(
        workerPath,
        [
          "const fs = require('node:fs');",
          ...(ignoresSigterm ? ["process.on('SIGTERM', () => {});"] : []),
          "let n = 0;",
          "const tick = () => {",
          "  n += 1;",
          `  fs.writeFileSync(${JSON.stringify(heartbeat)}, String(n));`,
          "};",
          "tick();",
          "const id = setInterval(tick, 100);",
          "setTimeout(() => { clearInterval(id); process.exit(0); }, 12000);",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        spawnerPath,
        [
          "const { spawn } = require('node:child_process');",
          `spawn(process.execPath, [${JSON.stringify(workerPath)}], {`,
          "  stdio: 'inherit',",
          "});",
          "setTimeout(() => { process.exit(0); }, 12000);",
          "",
        ].join("\n"),
      );

      const controller = new AbortController();
      if (abortAfterMs !== undefined) {
        setTimeout(() => controller.abort(), abortAfterMs);
      }
      const started = Date.now();
      const result = await execCommand(
        direct
          ? `node ${JSON.stringify(workerPath)}`
          : `node ${JSON.stringify(spawnerPath)}`,
        {
          logDir,
          timeoutMs: 2000,
          signal: controller.signal,
          ...(direct ? { argv: [process.execPath, workerPath] } : {}),
        },
      );
      const elapsed = Date.now() - started;

      expect(result.timedOut).toBe(true);
      // The run settled on the command's own end, before any abort.
      expect(result.aborted).toBe(false);
      // Bounded by the timeout plus the kill and flush grace, not by the
      // descendant's own 12s lifetime; an abort during the grace ends it
      // sooner than the grace would.
      expect(elapsed).toBeLessThan(maxElapsedMs);
      // The descendant really started, so the assertion below is about a
      // process that existed rather than one that never ran.
      expect(fs.existsSync(heartbeat)).toBe(true);
      // And it is gone, not merely orphaned: its heartbeat stops.
      const countAtReturn = fs.readFileSync(heartbeat, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(fs.readFileSync(heartbeat, "utf8")).toBe(countAtReturn);
    },
    30000,
  );

  it("settles a short grace after the command's own exit, with the command's own exit code, when a descendant in its own process group outlives it holding stdio, and says the captured output may be incomplete", async () => {
    const logDir = makeTmpDir();
    const dir = makeTmpDir();
    const heartbeat = path.join(dir, "heartbeat.txt");
    const pidFile = path.join(dir, "worker.pid");
    const workerPath = path.join(dir, "worker.js");
    const spawnerPath = path.join(dir, "spawner.js");

    // The descendant is spawned `detached: true` (a process group of its
    // own, so the group signal exec.ts sends on a timeout cannot reach
    // it) with `stdio: 'inherit'` (so it holds the command's stdout and
    // stderr open long after the command itself is gone). `close` on
    // exec.ts's child therefore does not arrive until this worker exits;
    // only the `exit` event plus the flush grace can settle the run.
    // It records its own pid so this test can clean it up rather than
    // leaving a process behind for the rest of the suite.
    fs.writeFileSync(
      workerPath,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "let n = 0;",
        "const tick = () => {",
        "  n += 1;",
        `  fs.writeFileSync(${JSON.stringify(heartbeat)}, String(n));`,
        "};",
        "tick();",
        "const id = setInterval(tick, 100);",
        "setTimeout(() => { clearInterval(id); process.exit(0); }, 12000);",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      spawnerPath,
      [
        "const { spawn } = require('node:child_process');",
        `const child = spawn(process.execPath, [${JSON.stringify(workerPath)}], {`,
        "  stdio: 'inherit',",
        "  detached: true,",
        "});",
        "child.unref();",
        "process.exit(7);",
        "",
      ].join("\n"),
    );

    const started = Date.now();
    const result = await execCommand(`node ${JSON.stringify(spawnerPath)}`, {
      logDir,
    });
    const elapsed = Date.now() - started;

    try {
      // The command's own exit code, not a null from a kill and not the
      // descendant's.
      expect(result.exitCode).toBe(7);
      expect(result.timedOut).toBe(false);
      // Bounded by the flush grace after the command's own exit, nowhere
      // near the descendant's 12s lifetime. The bound sits well below that
      // lifetime (a run that waited for the descendant takes 12s or more)
      // and far above the 250 ms grace, so a loaded host that starts the
      // command late does not fail it.
      expect(elapsed).toBeLessThan(8000);
      // Settling that way means anything still in flight on the pipes was
      // dropped, and the result says so.
      expect(result.outputMayBeIncomplete).toBe(true);
      expect(result.stdioClosed).toBe(false);
      // The descendant really did outlive the call, so the assertions
      // above are about the flush-grace path rather than a command that
      // simply had no descendant.
      expect(fs.existsSync(heartbeat)).toBe(true);
    } finally {
      // Never leave the worker running for the rest of the suite.
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      } catch {
        // Already gone, or never started.
      }
    }
  }, 30000);

  it("does not report outputMayBeIncomplete for a command whose stdio closes with it, and reports stdioClosed: true", async () => {
    const logDir = makeTmpDir();
    const result = await execCommand("echo hi", { logDir });
    expect(result.outputMayBeIncomplete).toBe(false);
    expect(result.stdioClosed).toBe(true);
  });

  it("flags stdoutTruncated exactly when more than the line bound of real lines was printed: false at 59 and at 60 newline-terminated lines, true at 61", async () => {
    // Every line ends in a newline, so `split("\n")` yields one phantom
    // empty element past the real lines; the bound must be applied to
    // the real count, not to the split length, or 60 real lines would
    // read as 61 and the bound would be off by one at the boundary.
    const logDir = makeTmpDir();
    const printLines = (n: number, stream: "log" | "error") =>
      `node -e "for(let i=0;i<${n};i++)console.${stream}('line '+i)"`;

    const at59 = await execCommand(printLines(59, "log"), { logDir });
    expect(at59.exitCode).toBe(0);
    expect(at59.stdoutTruncated).toBe(false);
    expect(at59.stderrTruncated).toBe(false);

    const at60 = await execCommand(printLines(60, "log"), { logDir });
    expect(at60.exitCode).toBe(0);
    expect(at60.stdoutTruncated).toBe(false);
    expect(at60.stderrTruncated).toBe(false);
    expect(at60.stdoutTail.split("\n").filter((l) => l !== "")).toHaveLength(
      60,
    );
    // The kept tail is the buffer itself at the bound: every real line
    // present, in order, and the trailing newline the command printed
    // still there (it is set aside for the line count, then put back).
    expect(at60.stdoutTail.startsWith("line 0\n")).toBe(true);
    expect(at60.stdoutTail.endsWith("line 59\n")).toBe(true);

    const at61 = await execCommand(printLines(61, "log"), { logDir });
    expect(at61.exitCode).toBe(0);
    expect(at61.stdoutTruncated).toBe(true);
    expect(at61.stderrTruncated).toBe(false);

    const err61 = await execCommand(printLines(61, "error"), { logDir });
    expect(err61.exitCode).toBe(0);
    expect(err61.stdoutTruncated).toBe(false);
    expect(err61.stderrTruncated).toBe(true);
  });

  it("reports stdioClosed: false on the flush-grace shortcut, then calls onStdioClosed once the descendant that was holding the pipes truly exits, not fabricated by this call's own cleanup", async () => {
    const logDir = makeTmpDir();
    const dir = makeTmpDir();
    const pidFile = path.join(dir, "worker.pid");
    const workerPath = path.join(dir, "worker.js");
    const spawnerPath = path.join(dir, "spawner.js");

    // Same shape as the flush-grace test above (a detached, stdio:
    // 'inherit' grandchild the group-kill cannot reach), but this
    // worker holds the pipes for 3000ms -- twelve times the 250ms
    // flush grace -- and stamps the wall clock twice with its own
    // `Date.now()`: once at the top of its script, once immediately
    // before it exits. Every bound below is then an ordering against
    // those two stamps, measured by the worker's own clock, never a
    // budget counted from this test's `Date.now()` call, so a loaded
    // machine spending an extra half-second on node start-ups cannot
    // eat the margin.
    // `onStdioClosed` firing only between the worker's own start and
    // exit stamps (and after the settle) is still the proof this call
    // waited for a genuine close rather than forcing one the moment
    // it gave up on the flush grace.
    const workerLifetimeMs = 3000;
    const startedAtFile = path.join(dir, "worker-started-at.txt");
    const exitedAtFile = path.join(dir, "worker-exited-at.txt");
    fs.writeFileSync(
      workerPath,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `fs.writeFileSync(${JSON.stringify(startedAtFile)}, String(Date.now()));`,
        `setTimeout(() => {`,
        `  fs.writeFileSync(${JSON.stringify(exitedAtFile)}, String(Date.now()));`,
        "  process.exit(0);",
        `}, ${workerLifetimeMs});`,
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      spawnerPath,
      [
        "const { spawn } = require('node:child_process');",
        `const child = spawn(process.execPath, [${JSON.stringify(workerPath)}], {`,
        "  stdio: 'inherit',",
        "  detached: true,",
        "});",
        "child.unref();",
        "process.exit(7);",
        "",
      ].join("\n"),
    );

    // The close notification is awaited by event rather than by a
    // fixed sleep tuned to one machine's process start-ups, and the
    // timing assertions below are orderings against the worker's own
    // clock stamps rather than elapsed time from this test's start:
    // under load, node start-ups can take half a second, while nothing
    // about the worker's own start-to-settle-to-close ordering changes.
    let closedAt: number | undefined;
    let notifyClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      notifyClosed = resolve;
    });
    const result = await execCommand(`node ${JSON.stringify(spawnerPath)}`, {
      logDir,
      onStdioClosed: () => {
        closedAt = Date.now();
        notifyClosed();
      },
    });
    const settledAt = Date.now();

    try {
      expect(result.exitCode).toBe(7);
      expect(result.stdioClosed).toBe(false);
      expect(result.outputMayBeIncomplete).toBe(true);
      // onStdioClosed has NOT fired yet at settle time: proof the early
      // resolve did not also fabricate a close.
      expect(closedAt).toBeUndefined();

      // The genuine close must arrive while the watch is still held:
      // the watch bound exec.ts keeps after settling on the shortcut
      // is the last moment the notification can ever fire, so this
      // race gives it that bound plus slack for a loaded machine's
      // event-loop delays, and a notification that never arrives (or
      // is suppressed as a give-up teardown's) stays undefined.
      const watchSlackMs = 2000;
      await Promise.race([
        closed,
        new Promise((resolve) =>
          setTimeout(resolve, stdioWatchBoundMs() + watchSlackMs).unref(),
        ),
      ]);
      expect(closedAt).toBeDefined();

      const workerStartedAt = Number(fs.readFileSync(startedAtFile, "utf8"));
      const workerExitedAt = Number(fs.readFileSync(exitedAtFile, "utf8"));
      // The worker really started and really exited, so the orderings
      // below are about a process that existed rather than one that
      // never ran.
      expect(Number.isFinite(workerStartedAt)).toBe(true);
      expect(Number.isFinite(workerExitedAt)).toBe(true);
      // Event ordering, no wall clock from this test's start: the
      // settle happened while the worker was still alive and holding
      // the pipes open. Nothing had closed at that point, so the only
      // way this call could have settled at all is the flush-grace
      // shortcut; if settling waited for the real `close` instead,
      // this call would settle after the worker's exit stamp and this
      // would fail.
      expect(settledAt).toBeLessThan(workerExitedAt);
      // The notification arrived only after the worker's own exit
      // stamp: a genuine closure of the pipes it was holding, and no
      // earlier than the worker's full lifetime measured from its own
      // start stamp.
      expect(closedAt!).toBeGreaterThanOrEqual(workerExitedAt);
      expect(closedAt! - workerStartedAt).toBeGreaterThanOrEqual(
        workerLifetimeMs,
      );
      // And it arrived while the watch was still held, not at the
      // give-up bound: measured from the worker's own start, bounded
      // by its lifetime plus the watch bound itself.
      expect(closedAt! - workerStartedAt).toBeLessThan(
        workerLifetimeMs + stdioWatchBoundMs(),
      );
    } finally {
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      } catch {
        // Already gone, or never started.
      }
    }
  }, 30000);

  it("never reports a true closure for the close its own watch-bound give-up produces: onStdioClosed stays silent when the pipes are torn down at the bound", async () => {
    const logDir = makeTmpDir();
    const dir = makeTmpDir();
    const pidFile = path.join(dir, "worker.pid");
    const workerPath = path.join(dir, "worker.js");
    const spawnerPath = path.join(dir, "spawner.js");

    // Same detached, stdio-inheriting grandchild as above, but this one
    // holds the pipes for 1500ms: past the 250ms flush grace AND past
    // the watch bound, shortened to 400ms through the test seam. At
    // 400ms this call gives up and destroys its own end of the pipes,
    // which makes the child process object emit a `close` of its own
    // making. That close must not reach `onStdioClosed`: nothing about
    // the worker has changed, it is still holding (and could still be
    // writing through) whatever it inherited.
    fs.writeFileSync(
      workerPath,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "setTimeout(() => { process.exit(0); }, 1500);",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      spawnerPath,
      [
        "const { spawn } = require('node:child_process');",
        `const child = spawn(process.execPath, [${JSON.stringify(workerPath)}], {`,
        "  stdio: 'inherit',",
        "  detached: true,",
        "});",
        "child.unref();",
        "process.exit(7);",
        "",
      ].join("\n"),
    );

    const previous = process.env.AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS;
    process.env.AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS = "400";
    let closedAt: number | undefined;
    const started = Date.now();
    try {
      const result = await execCommand(`node ${JSON.stringify(spawnerPath)}`, {
        logDir,
        onStdioClosed: () => {
          closedAt = Date.now() - started;
        },
      });
      expect(result.exitCode).toBe(7);
      expect(result.stdioClosed).toBe(false);
      expect(closedAt).toBeUndefined();

      // Well past the 400ms give-up: the forced teardown has happened
      // and produced its close, and onStdioClosed must still be silent.
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(closedAt).toBeUndefined();

      // And past the worker's own exit too: the pipes this call held
      // are gone, so the worker's genuine exit can no longer be
      // observed either; "treated as never closing" means exactly that.
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(closedAt).toBeUndefined();
    } finally {
      if (previous === undefined) {
        delete process.env.AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS;
      } else {
        process.env.AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS = previous;
      }
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
      } catch {
        // Already gone, or never started.
      }
    }
  }, 10000);

  it("does not report aborted: true for a command that finishes on its own with a signal given", async () => {
    const logDir = makeTmpDir();
    const controller = new AbortController();
    const result = await execCommand("echo hi", {
      logDir,
      signal: controller.signal,
    });
    expect(result.aborted).toBe(false);
    expect(result.exitCode).toBe(0);
  });

  it("runs in the given cwd", async () => {
    const logDir = makeTmpDir();
    const cwd = makeTmpDir();
    const result = await execCommand("pwd", { logDir, cwd });
    expect(result.stdoutTail.trim()).toBe(fs.realpathSync(cwd));
  });

  it("decodes a multi-byte UTF-8 character split across two data chunks without producing replacement characters", async () => {
    const logDir = makeTmpDir();
    // "é" is 0xC3 0xA9 in UTF-8; emitting the two bytes as separate `node
    // -e` writes with a pause between them forces two separate stdout
    // `data` chunks, each landing mid-character. Decoding each chunk
    // independently (e.g. Buffer#toString) would turn each lone byte into
    // U+FFFD. Bytes are emitted from node rather than a shell `printf`
    // escape (`\xNN`), which dash (the default /bin/sh on Debian/Ubuntu,
    // including the ubuntu-24.04 CI image) does not interpret the way
    // bash does.
    const result = await execCommand(
      `node -e "process.stdout.write(Buffer.from([0xc3]))" && sleep 0.1 && node -e "process.stdout.write(Buffer.from([0xa9]))"`,
      {
        logDir,
      },
    );
    expect(result.stdoutTail).toBe("é");
    expect(result.stdoutTail).not.toContain("�");
  });

  it("flushes an incomplete trailing multi-byte sequence via decoder.end() instead of dropping it silently", async () => {
    const logDir = makeTmpDir();
    // A single 0xC3 byte (the start of a 2-byte UTF-8 sequence for "é")
    // with no continuation byte ever sent: the command exits while the
    // decoder is still holding it back. Without the decoder.end() flush
    // in exec.ts's `finish`, this byte is simply lost and stdoutTail is
    // empty.
    const result = await execCommand(
      `node -e "process.stdout.write(Buffer.from([0xc3]))"`,
      { logDir },
    );
    expect(result.stdoutTail.length).toBeGreaterThan(0);
  });

  it("surfaces a log write failure in ExecResult instead of crashing the process", async () => {
    const logDir = makeTmpDir();
    // Pre-create a directory at the exact path execCommand will try to
    // open as the log FILE: fs.createWriteStream trying to open a
    // directory for writing fails with EISDIR, asynchronously, on the
    // stream's 'error' event -- exactly the class of failure the log
    // stream's error listener exists to catch instead of crashing.
    fs.mkdirSync(path.join(logDir, "a-directory"));
    const result = await execCommand("echo hi", {
      logDir,
      logFileName: "a-directory",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdoutTail.trim()).toBe("hi");
    expect(result.logWriteFailed).toBe(true);
    expect(result.logWriteError).toBeTruthy();
  });

  it("re-exports execCommand from ../src/index.js with identical behavior", async () => {
    const logDir = makeTmpDir();
    const result = await execCommandFromIndex("echo hi", { logDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdoutTail.trim()).toBe("hi");
  });
});

describe("execCommand: maxLogMiB", () => {
  /** 1024 bytes. */
  const LIMIT_MIB = 1 / 1024;
  const LIMIT_BYTES = 1024;

  it.each([
    {
      shape: "one byte over, from a command that exits 0 by itself",
      cmd: "head -c 1025 /dev/zero",
      capped: true,
    },
    {
      shape: "exactly the limit",
      cmd: "head -c 1024 /dev/zero",
      capped: false,
    },
    {
      shape: "stdout and stderr under it each, over it together",
      cmd: "head -c 600 /dev/zero; head -c 600 /dev/zero >&2",
      capped: true,
    },
    {
      shape: "600 raw bytes of invalid UTF-8 that decode to 1800",
      cmd: "head -c 600 /dev/zero | tr '\\0' '\\377'",
      capped: true,
    },
    {
      shape: "a cut character at the end of stdout, decoded only at the end",
      cmd: "head -c 1022 /dev/zero; printf '\\342\\202'",
      capped: true,
    },
    {
      shape: "a cut character at the end of stderr, decoded only at the end",
      cmd: "{ head -c 1022 /dev/zero; printf '\\342\\202'; } >&2",
      capped: true,
    },
  ])("$shape: logCapped $capped", async ({ cmd, capped }) => {
    const result = await execCommand(cmd, {
      logDir: makeTmpDir(),
      maxLogMiB: LIMIT_MIB,
    });

    expect(result.logCapped).toBe(capped);
    expect(fs.statSync(result.logPath).size).toBeLessThanOrEqual(LIMIT_BYTES);
  });

  // The command would outlive the test without the cut: what it writes is
  // finite, so a missing cut costs a failed assertion, not the disk.
  it("kills the whole process group at the cut and keeps what was written before it", async () => {
    const result = await execCommand(
      "echo first; sleep 0.3; sleep 30 & head -c 100000 /dev/zero; wait",
      { logDir: makeTmpDir(), maxLogMiB: LIMIT_MIB, timeoutMs: 10_000 },
    );

    expect(result.logCapped).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBeNull();
    // Nothing of the group is left holding the pipes.
    expect(result.outputMayBeIncomplete).toBe(false);
    expect(fs.readFileSync(result.logPath, "utf8")).toBe("first\n");
  }, 20_000);

  // The command and what it starts ignore SIGTERM, so only a SIGKILL ends
  // the run before the sleep does.
  it("ends a command that ignores SIGTERM at the cut", async () => {
    const result = await execCommand(
      "trap '' TERM; head -c 4096 /dev/zero; sleep 8",
      { logDir: makeTmpDir(), maxLogMiB: LIMIT_MIB },
    );

    expect(result.logCapped).toBe(true);
    expect(result.durationMs).toBeLessThan(5_000);
  }, 20_000);

  // The cut character on stderr is three bytes, decoded when the pipe
  // ends: small enough to fit under the limit on its own.
  it("writes nothing after the first piece it dropped", async () => {
    const result = await execCommand(
      "printf '\\342\\202' >&2; head -c 1025 /dev/zero",
      { logDir: makeTmpDir(), maxLogMiB: LIMIT_MIB },
    );

    expect(result.logCapped).toBe(true);
    expect(fs.readFileSync(result.logPath, "utf8")).not.toContain("\uFFFD");
  });

  it("without the option the log is not limited", async () => {
    const result = await execCommand("head -c 3000000 /dev/zero", {
      logDir: makeTmpDir(),
    });

    expect(result.logCapped).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(fs.statSync(result.logPath).size).toBe(3_000_000);
  });

  it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY])(
    "refuses maxLogMiB %s before it starts anything",
    async (maxLogMiB) => {
      const logDir = path.join(makeTmpDir(), "logs");

      await expect(
        execCommand("echo hi", { logDir, maxLogMiB }),
      ).rejects.toThrow(RangeError);
      expect(fs.existsSync(logDir)).toBe(false);
    },
  );
});

describe("signalNumberFromExitCode(): the 128 + N band's own boundaries", () => {
  // The band is 129 through 192 (128 + every signal number a POSIX
  // system can deliver, 1..31 shared by macOS and Linux plus Linux's
  // real-time signals 32..64); 128 and 193 sit one step outside either
  // edge and must stay outside.
  it("128 is outside the band: there is no signal 0 to die of", () => {
    expect(signalNumberFromExitCode(128)).toBeUndefined();
  });

  it("129 is the band's low edge: signal 1", () => {
    expect(signalNumberFromExitCode(129)).toBe(1);
  });

  it("192 is the band's high edge: signal 64", () => {
    expect(signalNumberFromExitCode(192)).toBe(64);
  });

  it("193 is outside the band: an 8-bit exit status cannot encode signal 65", () => {
    expect(signalNumberFromExitCode(193)).toBeUndefined();
  });

  it("null carries no exit code at all, so it is not in the band either", () => {
    expect(signalNumberFromExitCode(null)).toBeUndefined();
  });
});
