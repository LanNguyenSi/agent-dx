import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { fileURLToPath } from "node:url";
import { MAX_FILE_BYTES } from "../../src/lint/files.js";
import { runTriage, triageExitCode } from "../../src/triage/run.js";

function discovererDoc(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const values: Record<string, string> = {
    single_goal: "yes",
    code_related: "yes",
    core_is_decision: "no",
    scope_within_request: "yes",
    multiple_repos: "no",
    trivial: "no",
  };
  const doc: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) {
    doc[name] = { value, evidence: "the discoverer's note" };
  }
  doc["blocking_unknowns"] = [];
  return { ...doc, ...overrides };
}

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

const tmpRoots: string[] = [];

function mkdtemp(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `spec-gate-run-${label}-`));
  tmpRoots.push(dir);
  return dir;
}

function makeSpecDir(): { dir: string; file: string; before: Buffer } {
  const dir = mkdtemp("spec");
  const file = path.join(dir, "triage.json");
  fs.writeFileSync(file, JSON.stringify(discovererDoc(), null, 2));
  const before = fs.readFileSync(file);
  return { dir, file, before };
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("runTriage with a symlinked spec directory", () => {
  for (const suffix of ["", "/", "/."]) {
    it(`refuses a spec directory that is a link, spelled with the suffix ${JSON.stringify(suffix)}, before any read and leaves the target alone`, () => {
      const { dir: real, file, before } = makeSpecDir();
      const mtime = fs.statSync(file).mtimeMs;
      const link = path.join(mkdtemp("link"), "spec-link");
      fs.symlinkSync(real, link);
      const result = runTriage(`${link}${suffix}`);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a refusal");
      expect(result.kind).toBe("symlink");
      expect(result.message).toBe(
        `triage: ${link}${suffix} is a symlink, refusing to read it`,
      );
      expect(fs.readFileSync(file)).toEqual(before);
      expect(fs.statSync(file).mtimeMs).toBe(mtime);
      expect(fs.readdirSync(real)).toEqual(["triage.json"]);
    });
  }

  it("keeps the outcome for a real directory, a missing path and a regular file", () => {
    const { dir } = makeSpecDir();
    expect(runTriage(dir).ok).toBe(true);
    const root = mkdtemp("plain");
    const missing = runTriage(path.join(root, "nope"));
    expect(missing).toMatchObject({ ok: false, kind: "missing-file" });
    // Without a parent there is no place for a lock file either.
    const deeper = runTriage(path.join(root, "nope", "spec"));
    expect(deeper).toMatchObject({ ok: false, kind: "missing-file" });
    const regular = path.join(root, "file");
    fs.writeFileSync(regular, "x");
    const refused = runTriage(regular);
    expect(refused).toMatchObject({
      ok: false,
      kind: "read-error",
      message: `triage: cannot read ${path.join(regular, "triage.json")}: ENOTDIR`,
    });
  });
});

describe("runTriage write path", () => {
  // A fixed umask that strips group and other write bits, so a mode that
  // carries them (0664, 0666) shows whether the bits are set explicitly.
  let previousUmask = 0;
  beforeAll(() => {
    previousUmask = process.umask(0o022);
  });
  afterAll(() => {
    process.umask(previousUmask);
  });

  for (const mode of [0o600, 0o640, 0o664, 0o666]) {
    it(`keeps a 0${mode.toString(8)} file at 0${mode.toString(8)} after triage`, () => {
      const { dir, file } = makeSpecDir();
      fs.chmodSync(file, mode);
      const result = runTriage(dir);
      expect(result.ok).toBe(true);
      expect(fs.statSync(file).mode & 0o7777).toBe(mode);
      expect(fs.readdirSync(dir)).toEqual(["triage.json"]);
    });
  }

  it("does not delete a foreign regular file at the temporary name", () => {
    const { dir, file, before } = makeSpecDir();
    const temp = `${file}.tmp-${process.pid}`;
    const foreign = "foreign content, never ours";
    fs.writeFileSync(temp, foreign);
    const result = runTriage(dir);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a write error");
    expect(result.kind).toBe("write-error");
    expect(result.message).toContain("EEXIST");
    expect(fs.readFileSync(temp, "utf8")).toBe(foreign);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it("does not delete a symlink at the temporary name or touch its target", () => {
    const { dir, file, before } = makeSpecDir();
    const outside = mkdtemp("outside");
    const target = path.join(outside, "target.txt");
    fs.writeFileSync(target, "target content");
    const targetBefore = fs.readFileSync(target);
    const temp = `${file}.tmp-${process.pid}`;
    fs.symlinkSync(target, temp);
    const result = runTriage(dir);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a write error");
    expect(result.kind).toBe("write-error");
    expect(result.message).toContain("EEXIST");
    expect(fs.lstatSync(temp).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target)).toEqual(targetBefore);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it("drops setuid and sticky bits and keeps the permission bits", () => {
    for (const [given, expected] of [
      [0o4644, 0o644],
      [0o1644, 0o644],
    ] as const) {
      const { dir, file } = makeSpecDir();
      fs.chmodSync(file, given);
      // The fixture must really carry the bit, or the case proves nothing.
      expect(fs.statSync(file).mode & 0o7777).toBe(given);
      const result = runTriage(dir);
      expect(result.ok).toBe(true);
      expect(fs.statSync(file).mode & 0o7777).toBe(expected);
    }
  });

  it("leaves no temporary file behind when setting the mode fails", () => {
    const { dir, file, before } = makeSpecDir();
    const temp = `${file}.tmp-${process.pid}`;
    const spy = vi.spyOn(fs, "chmodSync").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    try {
      const result = runTriage(dir);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a write error");
      expect(result.kind).toBe("write-error");
      expect(result.message).toContain("EPERM");
      expect(fs.existsSync(temp)).toBe(false);
      expect(fs.readFileSync(file)).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves no temporary file behind when the rename fails", () => {
    const { dir, file, before } = makeSpecDir();
    const temp = `${file}.tmp-${process.pid}`;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("disk out of space"), { code: "ENOSPC" });
    });
    try {
      const result = runTriage(dir);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a write error");
      expect(result.kind).toBe("write-error");
      expect(result.message).toContain("ENOSPC");
      expect(fs.existsSync(temp)).toBe(false);
      expect(fs.readFileSync(file)).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
});

/** The bytes of a valid triage.json whose first evidence reads `MARK`, split around it. */
function docAround(): { head: Buffer; tail: Buffer } {
  const text = JSON.stringify(
    discovererDoc({ single_goal: { value: "yes", evidence: "MARK" } }),
    null,
    2,
  );
  const at = text.indexOf("MARK");
  return {
    head: Buffer.from(text.slice(0, at), "utf8"),
    tail: Buffer.from(text.slice(at + 4), "utf8"),
  };
}

/** A spec directory whose triage.json holds exactly `bytes`. */
function specDirWith(bytes: Buffer): { dir: string; file: string } {
  const dir = mkdtemp("bytes");
  const file = path.join(dir, "triage.json");
  fs.writeFileSync(file, bytes);
  return { dir, file };
}

/** The refusal of a run, and the proof that it left the directory as it was. */
function refusal(
  bytes: Buffer,
): Extract<ReturnType<typeof runTriage>, { ok: false }> {
  const { dir, file } = specDirWith(bytes);
  const result = runTriage(dir);
  if (result.ok) throw new Error("expected a refusal");
  // The postcondition the next reader sees: the same bytes, no temporary file.
  expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  expect(fs.readdirSync(dir)).toEqual(["triage.json"]);
  return result;
}

describe("runTriage input decoding and size", () => {
  const invalid: [string, number[]][] = [
    ["a byte that is never valid UTF-8", [0xff]],
    ["a lone continuation byte", [0x80]],
    ["a lead byte followed by an ASCII byte", [0xc3, 0x28]],
    [
      "a multi-byte sequence cut short by the next character",
      [0xe2, 0x82, 0x28],
    ],
    ["an overlong encoding", [0xc0, 0xaf]],
  ];

  for (const [label, bad] of invalid) {
    it(`${label} inside a JSON string is refused as not UTF-8 and the file is byte-identical`, () => {
      const { head, tail } = docAround();
      const result = refusal(Buffer.concat([head, Buffer.from(bad), tail]));
      expect(result.kind).toBe("not-utf8");
      expect(result.message).toContain("is not valid UTF-8");
      expect(triageExitCode(result)).toBe(2);
    });

    it(`${label} outside a JSON string is refused as not UTF-8, not as a parse error`, () => {
      const { head, tail } = docAround();
      const whole = Buffer.concat([head, Buffer.from("x"), tail]);
      for (const bytes of [
        Buffer.concat([Buffer.from(bad), whole]),
        Buffer.concat([whole, Buffer.from(bad)]),
      ]) {
        const result = refusal(bytes);
        expect(result.kind).toBe("not-utf8");
        expect(triageExitCode(result)).toBe(2);
      }
    });
  }

  it("a multi-byte sequence truncated at the end of the file is refused as not UTF-8", () => {
    const { head, tail } = docAround();
    const whole = Buffer.concat([head, Buffer.from("x"), tail]);
    const inside = Buffer.concat([head, Buffer.from([0xe2, 0x82])]);
    for (const bytes of [
      Buffer.concat([whole, Buffer.from([0xe2, 0x82])]),
      inside,
    ]) {
      const result = refusal(bytes);
      expect(result.kind).toBe("not-utf8");
      expect(triageExitCode(result)).toBe(2);
    }
  });

  it("valid multi-byte UTF-8 is read exactly and written back unchanged", () => {
    const { head, tail } = docAround();
    const evidence = "caf\u00e9 \u65e5\u672c \u{1F600}";
    const { dir, file } = specDirWith(
      Buffer.concat([head, Buffer.from(evidence, "utf8"), tail]),
    );
    const result = runTriage(dir);
    expect(result.ok).toBe(true);
    const written = JSON.parse(fs.readFileSync(file, "utf8")) as {
      single_goal: { evidence: string };
    };
    expect(written.single_goal.evidence).toBe(evidence);
  });

  it("a file over the byte limit is refused from its size, without a read, and stays as it is", () => {
    const { dir, file } = specDirWith(Buffer.from("{}"));
    fs.truncateSync(file, MAX_FILE_BYTES + 1);
    const before = fs.readFileSync(file);
    const readSync = vi.spyOn(fs, "readSync");
    const readFile = vi.spyOn(fs, "readFileSync");
    try {
      const result = runTriage(dir);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected a refusal");
      expect(result.kind).toBe("too-large");
      expect(result.message).toBe(
        `triage: ${file} is ${MAX_FILE_BYTES + 1} bytes, the limit is ${MAX_FILE_BYTES}`,
      );
      expect(triageExitCode(result)).toBe(2);
      expect(readSync).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      readSync.mockRestore();
      readFile.mockRestore();
    }
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["triage.json"]);
  });

  it("a file of exactly the byte limit is read and judged by the format (a format error, not a size refusal)", () => {
    const { head, tail } = docAround();
    const doc = Buffer.concat([head, Buffer.from("x"), tail]);
    const padded = Buffer.concat([
      doc,
      Buffer.alloc(MAX_FILE_BYTES - doc.length, 0x20),
    ]);
    expect(padded.length).toBe(MAX_FILE_BYTES);
    const result = refusal(padded);
    expect(result.kind).toBe("parse-error");
    expect(triageExitCode(result)).toBe(1);
  });

  it("more than 1,048,576 characters but under the byte limit is a format error, exit 1, file unchanged", () => {
    const { head, tail } = docAround();
    const result = refusal(
      Buffer.concat([head, Buffer.from("y".repeat(1_048_577)), tail]),
    );
    expect(result.kind).toBe("parse-error");
    expect(result.errors?.map((e) => e.code)).toEqual(["input-too-large"]);
    expect(triageExitCode(result)).toBe(1);
  });

  it("a UTF-8 byte order mark stays a format error (not JSON), exit 1, file unchanged", () => {
    const { head, tail } = docAround();
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const result = refusal(Buffer.concat([bom, head, Buffer.from("x"), tail]));
    expect(result.kind).toBe("parse-error");
    expect(result.errors?.map((e) => e.code)).toEqual(["invalid-json"]);
    expect(triageExitCode(result)).toBe(1);
  });

  it("a file that grew after its size was taken is a read error, not a truncated read", () => {
    const { dir, file, before } = makeSpecDir();
    // Every read hands back as many bytes as asked for, one more than the size told.
    const fill = (
      _fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
    ): number => {
      buffer.fill(0x20, offset, offset + length);
      return length;
    };
    const spy = vi
      .spyOn(fs, "readSync")
      .mockImplementation(fill as unknown as typeof fs.readSync);
    try {
      const result = runTriage(dir);
      expect(result).toMatchObject({
        ok: false,
        kind: "read-error",
        message: `triage: cannot read ${file}: the file changed while it was being read`,
      });
      if (result.ok) throw new Error("expected a refusal");
      expect(triageExitCode(result)).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["triage.json"]);
  });

  it.skipIf(process.platform === "win32")(
    "a path swapped for a link after the first check is refused at the open and the target stays as it is",
    () => {
      const { file: target, before } = makeSpecDir();
      const dir = mkdtemp("swap");
      const file = path.join(dir, "triage.json");
      fs.symlinkSync(target, file);
      // The first check sees a regular file; only the open meets the link.
      const real = fs.lstatSync;
      const spy = vi
        .spyOn(fs, "lstatSync")
        .mockImplementation(((p: fs.PathLike, options?: object) =>
          p === file
            ? real(target)
            : real(p, options as undefined)) as unknown as typeof fs.lstatSync);
      try {
        const result = runTriage(dir);
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error("expected a refusal");
        expect(result.kind).toBe("read-error");
        expect(result.message).toContain(`cannot read ${file}`);
        expect(triageExitCode(result)).toBe(2);
      } finally {
        spy.mockRestore();
      }
      expect(fs.readFileSync(target).equals(before)).toBe(true);
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    },
  );

  it("a valid file still derives, writes and exits 0", () => {
    const { dir } = makeSpecDir();
    expect(runTriage(dir).ok).toBe(true);
  });

  // A child process with a hard kill: a regression that opens the pipe
  // blocking would hang an in-process call and never fail the test.
  it.skipIf(process.platform === "win32")(
    "a named pipe at triage.json is a read error and never blocks the run",
    () => {
      const dir = mkdtemp("fifo");
      const file = path.join(dir, "triage.json");
      execFileSync("mkfifo", [file]);
      const child = spawnSync(process.execPath, [cliPath, "triage", dir], {
        encoding: "utf8",
        timeout: 15000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(child.error).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(2);
      expect(child.stderr).toContain(`cannot read ${file}: not a regular file`);
      expect(fs.readdirSync(dir)).toEqual(["triage.json"]);
    },
    30000,
  );
});

describe("triageExitCode", () => {
  const kinds = [
    ["missing-file", 2],
    ["symlink", 2],
    ["read-error", 2],
    ["too-large", 2],
    ["not-utf8", 2],
    ["parse-error", 1],
    ["write-error", 2],
  ] as const;
  for (const [kind, code] of kinds) {
    it(`${kind} exits ${code}`, () => {
      expect(triageExitCode({ ok: false, kind, file: "f", message: "m" })).toBe(
        code,
      );
    });
  }
});
