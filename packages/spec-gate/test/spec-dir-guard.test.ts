/**
 * The lock and the compare of the verbs that change a spec directory. New
 * file: one table over the six verbs, and no existing suite hosts more than
 * one of them.
 */
// The base no-unused-vars rule reads the names in a signature as variables.
/* eslint-disable no-unused-vars */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { specDirMatchesCommit } from "../src/approve/git.js";
import { computeSpecDigest } from "../src/canonical/index.js";
import { RULES, writeAck, type RuleDef } from "../src/lint/index.js";
import {
  answerSpecDir,
  archiveColdRead,
  bindSpecDir,
  proposeSpecDir,
} from "../src/state/index.js";
import { runTriage } from "../src/triage/run.js";
import { runBounded } from "./canonical/helpers.js";
import { REMOTE_MAIN, SPEC_REL, type Repo } from "./lint/git-helpers.js";
import { runCli } from "./lint/helpers.js";
import {
  clockAt,
  draftRepo,
  draftSpecDir,
  gitOf,
  proposedRepo,
  question,
  questionsFile,
} from "./state/helpers.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// The cases build repositories and run git and the built CLI.
const SUITE = { timeout: 60_000 };

const CLOCK = clockAt("2010-05-06T07:08:09Z");
const ANSWER = {
  question: "QN-1",
  answer: "yes",
  channel: "chat",
  author: "alice",
};

const lockOf = (spec: string) =>
  path.join(path.dirname(spec), `.${path.basename(spec)}.spec-gate-lock`);

const OTHERS_LOCK =
  '{"pid":4711,"host":"other-host","time":"2000-01-31T12:00:00.000Z"}\n';

const file = (spec: string, name: string) => path.join(spec, name);
const read = (spec: string, name: string) =>
  fs.readFileSync(file(spec, name), "utf8");
const write = (spec: string, name: string, text: string) =>
  fs.writeFileSync(file(spec, name), text);

/** Every file below the spec directory, to prove that nothing was written. */
function snapshot(dir: string, sub = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(dir, sub), {
    withFileTypes: true,
  })) {
    const rel = sub === "" ? entry.name : `${sub}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, snapshot(dir, rel));
    else out[rel] = read(dir, rel);
  }
  return out;
}

const answerDir = () =>
  draftSpecDir({
    "questions.json": questionsFile([question("QN-1")], []),
  });

interface Verb {
  name: string;
  /** A spec directory the verb writes to, and the CLI arguments that do it. */
  setUp: () => Promise<{ spec: string; args: string[] }>;
  /** A change of the directory that makes the verb refuse on what it reads. */
  spoil: (spec: string) => void;
  /** The exit code of that refusal. */
  spoiled: number;
  /** What a refused write names. */
  target: string;
}

const VERBS: Verb[] = [
  {
    name: "answer",
    setUp: async () => {
      const spec = answerDir();
      return {
        spec,
        args: ["answer", spec, "QN-1", "--answer", "yes"].concat(
          "--channel",
          "chat",
          "--author",
          "alice",
        ),
      };
    },
    spoil: (spec) => write(spec, "questions.json", "{"),
    spoiled: 2,
    target: "questions.json",
  },
  {
    name: "bind",
    setUp: async () => {
      const { repo } = await proposedRepo();
      return {
        spec: repo.spec,
        args: ["bind", repo.spec, "TP-1", "--status", "existing"],
      };
    },
    spoil: (spec) => write(spec, "bindings.log", "{"),
    spoiled: 2,
    target: "bindings.log",
  },
  {
    name: "lint-ack",
    setUp: async () => {
      const spec = draftSpecDir({ "triage.json": null });
      return {
        spec,
        args: ["lint-ack", spec, "profile-default", "triage", "--reason", "r"],
      };
    },
    spoil: (spec) => write(spec, "acks.yaml", "not: ["),
    spoiled: 2,
    target: "acks.yaml",
  },
  {
    name: "triage",
    setUp: async () => {
      const spec = draftSpecDir();
      return { spec, args: ["triage", spec] };
    },
    spoil: (spec) => write(spec, "triage.json", "{"),
    spoiled: 1,
    target: "triage.json",
  },
  {
    name: "propose",
    setUp: async () => {
      const { repo } = await draftRepo();
      return {
        spec: repo.spec,
        args: ["propose", repo.spec, "--repo", repo.dir].concat(
          "--default-ref",
          REMOTE_MAIN,
        ),
      };
    },
    spoil: (spec) => write(spec, "bindings.log", "{}\n"),
    spoiled: 2,
    target: "spec.md",
  },
  {
    name: "coldread archive",
    setUp: async () => {
      const { repo } = await draftRepo();
      return { spec: repo.spec, args: ["coldread", "archive", repo.spec] };
    },
    spoil: (spec) => write(spec, "review/coldread.md", "no cold read\n"),
    spoiled: 2,
    target: "review/history",
  },
];

describe("the lock of a verb that changes a spec directory", SUITE, () => {
  it.each(VERBS)(
    "$name: a held lock is refused before anything is read, and every run of its own releases",
    async ({ setUp, spoil, spoiled, name }) => {
      const { spec, args } = await setUp();
      const clean = snapshot(spec);
      const lock = lockOf(spec);

      // Held by another run: refused as that, not for the spoiled content.
      spoil(spec);
      const dirty = snapshot(spec);
      fs.writeFileSync(lock, OTHERS_LOCK);
      const held = await runCli(args);
      expect(held.code).toBe(2);
      expect(held.stderr).toContain(
        `${name}: the lock file ${path.basename(lock)} beside the spec directory is held by process 4711 on host other-host since 2000-01-31T12:00:00.000Z; when no such process runs, delete the file`,
      );
      expect(held.stderr).not.toContain(path.dirname(spec));
      expect(fs.readFileSync(lock, "utf8")).toBe(OTHERS_LOCK);
      expect(snapshot(spec)).toEqual(dirty);

      // A refusal inside the lock releases it.
      fs.rmSync(lock);
      const refused = await runCli(args);
      expect(refused.code).toBe(spoiled);
      expect(refused.stderr).not.toContain("lock file");
      expect(fs.existsSync(lock)).toBe(false);

      // So does a run that writes.
      for (const [rel, text] of Object.entries(clean)) write(spec, rel, text);
      for (const rel of Object.keys(dirty)) {
        if (!(rel in clean)) fs.rmSync(file(spec, rel));
      }
      const written = await runCli(args);
      expect(written.stderr).toBe("");
      expect(written.code).toBe(0);
      expect(fs.existsSync(lock)).toBe(false);
      expect(snapshot(spec)).not.toEqual(clean);
    },
  );

  it.skipIf(process.getuid?.() === 0).each(VERBS)(
    "$name: a parent directory that cannot be written is a refused write",
    async ({ setUp, target, name }) => {
      const { spec, args } = await setUp();
      const before = snapshot(spec);
      const parent = path.dirname(spec);
      fs.chmodSync(parent, 0o555);
      try {
        const run = await runCli(args);
        expect(run.code).toBe(2);
        expect(run.stderr).toContain(`${name}: cannot write ${target}: EACCES`);
        expect(run.stderr).not.toContain(parent);
      } finally {
        fs.chmodSync(parent, 0o755);
      }
      expect(snapshot(spec)).toEqual(before);
    },
  );

  it("is exclusive from the read to the write: a second answer in between is refused", () => {
    const spec = answerDir();
    let second: ReturnType<typeof answerSpecDir> | undefined;
    // The clock is read between the read and the write of the first call.
    const first = answerSpecDir(spec, ANSWER, () => {
      second = answerSpecDir(spec, { ...ANSWER, answer: "no" }, CLOCK);
      return CLOCK();
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, code: "spec-dir-locked" });
    const message = second?.ok === false ? second.message : "";
    expect(message).toContain(
      `held by process ${process.pid} on host ${os.hostname()} since `,
    );
    expect(JSON.parse(read(spec, "questions.json")).answers).toMatchObject([
      { answer: "yes" },
    ]);
    expect(fs.existsSync(lockOf(spec))).toBe(false);
  });

  it("is released when the run throws", () => {
    const spec = answerDir();
    expect(() =>
      answerSpecDir(spec, ANSWER, () => {
        throw new Error("no clock");
      }),
    ).toThrow("no clock");
    expect(fs.existsSync(lockOf(spec))).toBe(false);
  });

  it("removes only its own lock: one that took its name during the run stays", () => {
    const spec = answerDir();
    const result = answerSpecDir(spec, ANSWER, () => {
      // A person deletes the lock and another run takes the name.
      fs.rmSync(lockOf(spec));
      fs.writeFileSync(lockOf(spec), OTHERS_LOCK);
      return CLOCK();
    });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(lockOf(spec), "utf8")).toBe(OTHERS_LOCK);
  });

  it("stays a run that wrote when its lock was deleted under it", () => {
    const spec = answerDir();
    const result = answerSpecDir(spec, ANSWER, () => {
      fs.rmSync(lockOf(spec));
      return CLOCK();
    });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(lockOf(spec))).toBe(false);
  });

  it("leaves no lock and writes nothing when the record of the lock cannot be written", () => {
    const spec = answerDir();
    const before = snapshot(spec);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    });
    const result = answerSpecDir(spec, ANSWER, CLOCK);
    vi.restoreAllMocks();
    expect(result).toMatchObject({ ok: false, code: "write-failed" });
    expect(result.ok ? "" : result.message).toContain(
      "cannot write questions.json: ENOSPC",
    );
    expect(fs.existsSync(lockOf(spec))).toBe(false);
    expect(snapshot(spec)).toEqual(before);
  });

  const record = (over: Record<string, unknown>) =>
    JSON.stringify({
      pid: 1,
      host: "h",
      time: "2000-01-31T12:00:00Z",
      ...over,
    });

  it.each<[string, (lock: string) => void]>([
    ["an empty file", (lock) => fs.writeFileSync(lock, "")],
    ["text that is no JSON", (lock) => fs.writeFileSync(lock, "SECRET")],
    ["JSON null", (lock) => fs.writeFileSync(lock, "null")],
    [
      "a pid that is no number",
      (lock) => fs.writeFileSync(lock, record({ pid: "SECRET" })),
    ],
    [
      "a host with a control character",
      (lock) => fs.writeFileSync(lock, record({ host: "SECRET\u001b[2J" })),
    ],
    [
      "a time of another shape",
      (lock) => fs.writeFileSync(lock, record({ time: "SECRET" })),
    ],
    [
      "a valid time followed by more",
      (lock) =>
        fs.writeFileSync(
          lock,
          record({ time: "2000-01-31T12:00:00ZSECRET\u001b[2J" }),
        ),
    ],
    [
      "a valid time after other text",
      (lock) =>
        fs.writeFileSync(lock, record({ time: "SECRET 2000-01-31T12:00:00Z" })),
    ],
    [
      "a pid that is no integer",
      (lock) => fs.writeFileSync(lock, record({ pid: 1.5 })),
    ],
    [
      "a host that is no string",
      (lock) => fs.writeFileSync(lock, record({ host: 5 })),
    ],
    [
      "a time that is no string",
      (lock) =>
        fs.writeFileSync(lock, record({ time: ["2000-01-31T12:00:00Z"] })),
    ],
    [
      "a host longer than a host name",
      (lock) => fs.writeFileSync(lock, record({ host: "SECRET".repeat(50) })),
    ],
    ["a directory", (lock) => fs.mkdirSync(lock)],
    ["a link to nowhere", (lock) => fs.symlinkSync("nowhere", lock)],
  ])(
    "refuses a lock file that names no process and echoes none of it: %s",
    (_name, occupy) => {
      const spec = answerDir();
      const before = snapshot(spec);
      occupy(lockOf(spec));
      const result = answerSpecDir(spec, ANSWER, CLOCK);
      expect(result).toMatchObject({ ok: false, code: "spec-dir-locked" });
      const message = result.ok ? "" : result.message;
      expect(message).toContain(
        "held by a process its lock file does not name",
      );
      expect(message).not.toContain("SECRET");
      expect(fs.lstatSync(lockOf(spec))).toBeDefined();
      expect(fs.existsSync(path.join(path.dirname(spec), "nowhere"))).toBe(
        false,
      );
      expect(snapshot(spec)).toEqual(before);
    },
  );

  interface Reread {
    name: string;
    /** What happens to the lock right before the read of that number. */
    before: Record<number, (lock: string) => void>;
    says: string;
    advises: boolean;
    /** The least time the refusal takes: the reads alone take almost none. */
    atLeastMs?: number;
  }
  const written = (lock: string) => fs.writeFileSync(lock, OTHERS_LOCK);
  const removed = (lock: string) => fs.rmSync(lock);
  const named = "held by process 4711 on host other-host since ";
  const released = "was just released; run the command again";

  // The second run meets the lock before its holder has written the record, or
  // as the holder ends.
  it.each<Reread>([
    {
      name: "the record appears after a few reads",
      before: { 5: written },
      says: named,
      advises: true,
    },
    {
      name: "the empty file is removed",
      before: { 2: removed },
      says: released,
      advises: false,
    },
    {
      name: "the file is gone before the first read",
      before: { 1: removed },
      says: released,
      advises: false,
    },
    {
      name: "another run takes the released name",
      before: { 1: removed, 3: written },
      says: named,
      advises: true,
    },
    {
      name: "a record is there at the first read and is not read again",
      before: { 1: written, 2: removed },
      says: named,
      advises: true,
    },
    {
      name: "the file stays empty for the whole wait",
      before: {},
      says: "held by a process its lock file does not name",
      advises: true,
      atLeastMs: 100,
    },
  ])(
    "words the refusal by what a second look finds: $name",
    ({ before, says, advises, atLeastMs = 0 }) => {
      const spec = answerDir();
      const lock = lockOf(spec);
      fs.writeFileSync(lock, "");
      const open = fs.openSync;
      let reads = 0;
      vi.spyOn(fs, "openSync").mockImplementation(((
        ...args: Parameters<typeof fs.openSync>
      ) => {
        // A read opens with numeric flags; the taking of the lock with "wx".
        if (args[0] === lock && typeof args[1] === "number") {
          before[++reads]?.(lock);
        }
        return open(...args);
      }) as typeof fs.openSync);
      const started = performance.now();
      const result = answerSpecDir(spec, ANSWER, CLOCK);
      const elapsed = performance.now() - started;
      vi.restoreAllMocks();
      expect(result).toMatchObject({ ok: false, code: "spec-dir-locked" });
      const message = result.ok ? "" : result.message;
      expect(message).toContain(says);
      expect(elapsed).toBeGreaterThanOrEqual(atLeastMs);
      expect(message.includes("delete the file")).toBe(advises);
    },
  );

  it("is the same lock for a spec directory given as '.'", async () => {
    const spec = draftSpecDir();
    const before = snapshot(spec);
    fs.writeFileSync(lockOf(spec), OTHERS_LOCK);
    const run = await runBounded(process.execPath, [CLI, "triage", "."], {
      cwd: spec,
    });
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(
      `triage: the lock file ${path.basename(lockOf(spec))} beside the spec directory is held by process 4711`,
    );
    expect(snapshot(spec)).toEqual(before);
  });

  interface Named {
    name: string;
    setUp: () => Promise<string>;
    /** What the library result names a refusal as. */
    run: (spec: string) => unknown;
    held: string;
    unwritable: string;
  }

  const code = (result: object) =>
    "code" in result ? result.code : "kind" in result ? result.kind : "";

  it.skipIf(process.getuid?.() === 0).each<Named>([
    {
      name: "answer",
      setUp: async () => answerDir(),
      run: (spec) => code(answerSpecDir(spec, ANSWER, CLOCK)),
      held: "spec-dir-locked",
      unwritable: "write-failed",
    },
    {
      name: "triage",
      setUp: async () => draftSpecDir(),
      run: (spec) => code(runTriage(spec)),
      held: "locked",
      unwritable: "write-error",
    },
    {
      name: "coldread archive",
      setUp: async () => (await draftRepo()).repo.spec,
      run: (spec) => code(archiveColdRead(spec)),
      held: "spec-dir-locked",
      unwritable: "write-failed",
    },
  ])(
    "$name: the result names a held lock and a refused write apart",
    async ({ setUp, run, held, unwritable }) => {
      const spec = await setUp();
      fs.writeFileSync(lockOf(spec), OTHERS_LOCK);
      expect(run(spec)).toBe(held);
      fs.rmSync(lockOf(spec));
      fs.chmodSync(path.dirname(spec), 0o555);
      try {
        expect(run(spec)).toBe(unwritable);
      } finally {
        fs.chmodSync(path.dirname(spec), 0o755);
      }
    },
  );

  it("lies beside the spec directory: one left behind changes no digest and no compare with the commit", async () => {
    const { repo, proposed } = await proposedRepo();
    const digest = computeSpecDigest(repo.spec, { repo: repo.dir });
    fs.writeFileSync(lockOf(repo.spec), OTHERS_LOCK);
    expect(computeSpecDigest(repo.spec, { repo: repo.dir })).toBe(digest);
    // The compare `approve-check` and `closure` make at the head.
    expect(specDirMatchesCommit(repo.dir, proposed, SPEC_REL, repo.spec)).toBe(
      true,
    );
  });
});

describe("a file changed by hand between the read and the write", SUITE, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Runs `edit` once, right after the first call of `fs[fn]` on `match`. */
  function after(
    fn: "openSync" | "chmodSync" | "linkSync",
    match: (args: unknown[]) => boolean,
    edit: () => void,
  ): void {
    const real = fs[fn] as (...args: unknown[]) => unknown;
    let done = false;
    vi.spyOn(fs, fn).mockImplementation(((...args: unknown[]) => {
      const out = real(...args);
      if (!done && match(args)) {
        done = true;
        edit();
      }
      return out;
    }) as never);
  }
  const temp =
    (name: string) =>
    ([target]: unknown[]) =>
      String(target).endsWith(`${path.sep}${name}.tmp-${process.pid}`);

  interface Edit {
    name: string;
    setUp: () => Promise<string>;
    /** Edits `target` by hand at a point after the verb read it. */
    run: (spec: string, edit: () => void) => unknown;
    target: string;
    /** The text the hand leaves there. */
    hand: (spec: string) => string;
    /** What the refusal says after the changed file. */
    then: string;
    /** Other files of the directory the refused run has changed. */
    written?: string[];
  }

  const appended = (name: string) => (spec: string) => `${read(spec, name)}\n`;
  const bind = (spec: string) =>
    bindSpecDir(spec, "TP-1", { status: "existing" });
  const proposed = async () => (await proposedRepo()).repo.spec;
  const rule = (check: () => void): RuleDef => ({
    id: "hand-edit",
    level: "warning",
    profiles: ["light", "full"],
    gated: false,
    ackable: true,
    summary: "edits a file",
    needs: [],
    check: () => {
      check();
      return [];
    },
  });
  let proposable: Repo;

  it.each<Edit>([
    {
      name: "answer",
      setUp: async () => answerDir(),
      run: (spec, edit) =>
        answerSpecDir(spec, ANSWER, () => {
          edit();
          return CLOCK();
        }),
      target: "questions.json",
      hand: appended("questions.json"),
      then: "",
    },
    {
      name: "bind, bindings.yaml before the log is written",
      setUp: proposed,
      run: (spec, edit) => {
        // The log is the last file bind reads, after bindings.yaml.
        after(
          "openSync",
          ([target]) => String(target).endsWith("bindings.log"),
          edit,
        );
        return bind(spec);
      },
      target: "bindings.yaml",
      hand: appended("bindings.yaml"),
      then: "; nothing was written",
    },
    {
      name: "bind, bindings.log while it is replaced",
      setUp: proposed,
      run: (spec, edit) => {
        after("chmodSync", temp("bindings.log"), edit);
        return bind(spec);
      },
      target: "bindings.log",
      hand: appended("bindings.log"),
      then: "; nothing was written",
    },
    {
      name: "bind, bindings.yaml after the log is written",
      setUp: proposed,
      run: (spec, edit) => {
        after("chmodSync", temp("bindings.yaml"), edit);
        return bind(spec);
      },
      target: "bindings.yaml",
      hand: appended("bindings.yaml"),
      then: "; bindings.log already holds the entry, run the same bind again",
      written: ["bindings.log"],
    },
    {
      name: "lint-ack, a file that was there",
      setUp: async () =>
        draftSpecDir({
          "acks.yaml": "- {rule: other, id: AC-1, reason: r}\n",
        }),
      run: (spec, edit) => {
        after("chmodSync", temp("acks.yaml"), edit);
        return writeAck(spec, "profile-default", "triage", "r");
      },
      target: "acks.yaml",
      hand: appended("acks.yaml"),
      then: "",
    },
    {
      name: "lint-ack, a file that was absent",
      setUp: async () => draftSpecDir(),
      run: (spec, edit) => {
        after("openSync", temp("acks.yaml"), edit);
        return writeAck(spec, "profile-default", "triage", "r");
      },
      target: "acks.yaml",
      hand: () => "# mine\n",
      then: "",
    },
    {
      name: "triage",
      setUp: async () => draftSpecDir(),
      run: (spec, edit) => {
        after("chmodSync", temp("triage.json"), edit);
        return runTriage(spec);
      },
      target: "triage.json",
      hand: appended("triage.json"),
      then: "",
    },
    {
      name: "propose",
      setUp: async () => {
        const { repo } = await draftRepo();
        proposable = repo;
        return repo.spec;
      },
      // A rule of the final lint runs between the read and the write.
      run: (spec, edit) =>
        proposeSpecDir(spec, gitOf(proposable), [...RULES, rule(edit)]),
      target: "spec.md",
      hand: appended("spec.md"),
      then: "; nothing was written",
    },
    {
      name: "coldread archive",
      setUp: async () => (await draftRepo()).repo.spec,
      run: (spec, edit) => {
        after("linkSync", () => true, edit);
        return archiveColdRead(spec);
      },
      target: "review/coldread.md",
      hand: appended("review/coldread.md"),
      then: "; nothing was archived",
    },
  ])(
    "$name: refused, and the edit stays",
    async ({ setUp, run, target, hand, then, written = [] }) => {
      const spec = await setUp();
      const before = snapshot(spec);
      let text = "";
      const result = run(spec, () => {
        text = hand(spec);
        write(spec, target, text);
      });
      expect(result).toMatchObject({
        message: expect.stringContaining(
          `${target} changed since it was read and was left as it is; run the command again${then}`,
        ),
      });
      expect(read(spec, target)).toBe(text);
      const rest = snapshot(spec);
      for (const name of [target, ...written]) {
        delete rest[name];
        delete before[name];
      }
      expect(rest).toEqual(before);
      expect(fs.existsSync(lockOf(spec))).toBe(false);
    },
  );
});
