/**
 * `spec-gate coldread archive`, driven through the built CLI. New file: the
 * verb is new and no existing suite hosts a cold-read file move.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import { runCli, type CliRun } from "../lint/helpers.js";
import { commitSpec, draftRepo, type Proposable } from "./helpers.js";

// Each case builds a repository and runs git and the built CLI.
const SUITE = { timeout: 60_000 };

const COLDREAD = "review/coldread.md";
const PROBE = "review/coldread.probe.md";
const HISTORY = "review/history";

const abs = (spec: string, rel: string) => path.join(spec, rel);
const read = (spec: string, rel: string) =>
  fs.readFileSync(abs(spec, rel), "utf8");
const exists = (spec: string, rel: string) => fs.existsSync(abs(spec, rel));
const write = (spec: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(abs(spec, rel)), { recursive: true });
  fs.writeFileSync(abs(spec, rel), text);
};

/** The cold read of the draft fixture, with its `round` line replaced or removed. */
function withRound(text: string, round: number | null): string {
  const replaced = text.replace(
    /^round: .*\n/m,
    round === null ? "" : `round: ${round}\n`,
  );
  if (replaced === text && round !== null) {
    throw new Error("the cold read has no round line to replace");
  }
  return replaced;
}

const archive = (spec: string, ...args: string[]): Promise<CliRun> =>
  runCli(["coldread", "archive", spec, ...args]);

interface Row {
  name: string;
  /** Sets up the spec directory; `cold` is the fixture's cold read text. */
  // eslint-disable-next-line no-unused-vars
  prepare: (spec: string, cold: string) => void;
  args?: string[];
  /** The directory the verb is pointed at, below the spec directory. */
  at?: string;
  code: number;
  /** Text the one stderr line holds on a refusal. */
  refusal?: string;
  /** Files below the spec directory that exist afterwards. */
  present: string[];
  /** Files below the spec directory that are gone afterwards. */
  absent: string[];
  /** The file the archive is a copy of, and its archive name. */
  moved?: { from: string; to: string };
  /** Runs after the verb, also on failure; undoes what `prepare` locked. */
  // eslint-disable-next-line no-unused-vars
  restore?: (spec: string) => void;
}

const ROWS: Row[] = [
  {
    name: "a cold read of round 2 goes to r2",
    prepare: (spec, cold) => write(spec, COLDREAD, withRound(cold, 2)),
    code: 0,
    present: [`${HISTORY}/coldread.r2.md`],
    absent: [COLDREAD],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r2.md` },
  },
  {
    name: "the round key wins over the archives already there",
    prepare: (spec, cold) => {
      write(spec, COLDREAD, withRound(cold, 3));
      write(spec, `${HISTORY}/coldread.r1.md`, "older\n");
    },
    code: 0,
    present: [`${HISTORY}/coldread.r3.md`, `${HISTORY}/coldread.r1.md`],
    absent: [COLDREAD, `${HISTORY}/coldread.r2.md`],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r3.md` },
  },
  {
    name: "without a round key and with r1 present it goes to r2",
    prepare: (spec, cold) => {
      write(spec, COLDREAD, withRound(cold, null));
      write(spec, `${HISTORY}/coldread.r1.md`, "older\n");
    },
    code: 0,
    present: [`${HISTORY}/coldread.r2.md`],
    absent: [COLDREAD],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r2.md` },
  },
  {
    name: "without a round key it takes one more than the highest archive, not the file count",
    prepare: (spec, cold) => {
      write(spec, COLDREAD, withRound(cold, null));
      write(spec, `${HISTORY}/coldread.r1.md`, "older\n");
      write(spec, `${HISTORY}/coldread.r3.md`, "older\n");
    },
    code: 0,
    present: [`${HISTORY}/coldread.r4.md`],
    absent: [COLDREAD, `${HISTORY}/coldread.r2.md`],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r4.md` },
  },
  {
    name: "without a round key and without a history it goes to r1",
    prepare: (spec, cold) => write(spec, COLDREAD, withRound(cold, null)),
    code: 0,
    present: [`${HISTORY}/coldread.r1.md`],
    absent: [COLDREAD],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r1.md` },
  },
  {
    name: "an archive of the same name is never replaced",
    prepare: (spec, cold) => {
      write(spec, COLDREAD, withRound(cold, 2));
      write(spec, `${HISTORY}/coldread.r2.md`, "kept\n");
    },
    code: 2,
    refusal: `${HISTORY}/coldread.r2.md already exists`,
    present: [COLDREAD, `${HISTORY}/coldread.r2.md`],
    absent: [],
  },
  {
    name: "no cold read and no probe artefact is refused",
    prepare: (spec) => fs.rmSync(abs(spec, COLDREAD)),
    code: 2,
    refusal: `${COLDREAD} does not exist`,
    present: [],
    absent: [COLDREAD, HISTORY],
  },
  {
    name: "--probe moves the probe artefact to coldread.probe.r<n> and leaves the cold read",
    prepare: (spec, cold) => write(spec, PROBE, withRound(cold, 2)),
    args: ["--probe"],
    code: 0,
    present: [COLDREAD, `${HISTORY}/coldread.probe.r2.md`],
    absent: [PROBE, `${HISTORY}/coldread.r1.md`],
    moved: { from: PROBE, to: `${HISTORY}/coldread.probe.r2.md` },
  },
  {
    name: "without --probe the cold read goes and the probe artefact stays when both exist",
    prepare: (spec, cold) => write(spec, PROBE, cold),
    code: 0,
    present: [PROBE, `${HISTORY}/coldread.r1.md`],
    absent: [COLDREAD],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r1.md` },
  },
  {
    name: "when only the probe artefact exists it goes without --probe, counting its own kind",
    prepare: (spec, cold) => {
      fs.rmSync(abs(spec, COLDREAD));
      write(spec, PROBE, withRound(cold, null));
      write(spec, `${HISTORY}/coldread.r4.md`, "other kind\n");
      write(spec, `${HISTORY}/coldread.probe.r1.md`, "older\n");
    },
    code: 0,
    present: [`${HISTORY}/coldread.probe.r2.md`],
    absent: [PROBE, `${HISTORY}/coldread.probe.r4.md`],
    moved: { from: PROBE, to: `${HISTORY}/coldread.probe.r2.md` },
  },
  {
    name: "--probe without a probe artefact is refused",
    prepare: () => undefined,
    args: ["--probe"],
    code: 2,
    refusal: `${PROBE} does not exist`,
    present: [COLDREAD],
    absent: [HISTORY],
  },
  {
    name: "a spec that is no longer a draft is refused",
    prepare: (spec) => {
      const text = read(spec, "spec.md");
      write(spec, "spec.md", text.replace("status: draft", "status: proposed"));
    },
    code: 2,
    refusal: "draft spec only",
    present: [COLDREAD],
    absent: [HISTORY],
  },
  {
    name: "a directory that is not <root>/<name> is refused",
    prepare: () => undefined,
    at: "source",
    code: 2,
    refusal: "must be a spec directory",
    present: [COLDREAD],
    absent: [HISTORY],
  },
  {
    name: "a cold read that does not parse is refused and stays",
    prepare: (spec) => write(spec, COLDREAD, "no frontmatter\n"),
    code: 2,
    refusal: "not a valid cold read",
    present: [COLDREAD],
    absent: [HISTORY],
  },
  {
    name: "a history that is a file is refused and the cold read stays",
    prepare: (spec) => write(spec, HISTORY, "in the way\n"),
    code: 2,
    refusal: "must be a real directory",
    present: [COLDREAD],
    absent: [],
  },
  {
    name: "a history that is a symlink to a directory elsewhere is refused and nothing is written through it",
    prepare: (spec) => {
      const outside = path.join(spec, "..", "outside-history");
      fs.mkdirSync(outside);
      fs.mkdirSync(abs(spec, "review"), { recursive: true });
      fs.symlinkSync(outside, abs(spec, HISTORY));
    },
    code: 2,
    refusal: "must be a real directory",
    present: [COLDREAD],
    absent: [
      "../outside-history/coldread.r1.md",
      "../outside-history/coldread.r2.md",
    ],
  },
  {
    name: "a source that cannot be removed leaves no archive and no new history directory",
    prepare: (spec, cold) => {
      write(spec, COLDREAD, withRound(cold, 2));
      fs.mkdirSync(abs(spec, HISTORY));
      fs.chmodSync(abs(spec, "review"), 0o555);
    },
    restore: (spec) => fs.chmodSync(abs(spec, "review"), 0o755),
    code: 2,
    refusal: "nothing was archived",
    present: [COLDREAD, HISTORY],
    absent: [`${HISTORY}/coldread.r2.md`],
  },
  {
    name: "without a round key a probe archive of the other kind does not count toward the cold read number",
    prepare: (spec, cold) => {
      write(spec, COLDREAD, withRound(cold, null));
      write(spec, `${HISTORY}/coldread.probe.r3.md`, "other kind\n");
    },
    code: 0,
    present: [`${HISTORY}/coldread.r1.md`, `${HISTORY}/coldread.probe.r3.md`],
    absent: [COLDREAD, `${HISTORY}/coldread.r4.md`],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r1.md` },
  },
  {
    name: "a byte order mark at the start of the source is kept in the archive",
    prepare: (spec, cold) =>
      write(spec, COLDREAD, `\uFEFF${withRound(cold, 2)}`),
    code: 0,
    present: [`${HISTORY}/coldread.r2.md`],
    absent: [COLDREAD],
    moved: { from: COLDREAD, to: `${HISTORY}/coldread.r2.md` },
  },
];

describe("coldread archive", SUITE, () => {
  it.each(ROWS)(
    "$name",
    async ({
      prepare,
      args,
      at,
      code,
      refusal,
      present,
      absent,
      moved,
      restore,
    }) => {
      const { repo } = await draftRepo();
      const cold = read(repo.spec, COLDREAD);
      prepare(repo.spec, cold);
      try {
        await check();
      } finally {
        restore?.(repo.spec);
      }

      async function check() {
        const before =
          moved === undefined ? undefined : read(repo.spec, moved.from);
        const kept = present
          .filter(
            (rel) => rel.startsWith(`${HISTORY}/`) && exists(repo.spec, rel),
          )
          .map((rel) => [rel, read(repo.spec, rel)] as const);

        const run = await archive(
          at === undefined ? repo.spec : abs(repo.spec, at),
          ...(args ?? []),
        );

        expect(run.code, run.stderr).toBe(code);
        if (refusal === undefined) {
          expect(run.stderr).toBe("");
          expect(run.stdout).toContain(`as ${moved!.to}`);
        } else {
          expect(run.stdout).toBe("");
          expect(run.stderr.trim().split("\n")).toHaveLength(1);
          expect(run.stderr).toContain(refusal);
        }
        for (const rel of present)
          expect(exists(repo.spec, rel), rel).toBe(true);
        for (const rel of absent)
          expect(exists(repo.spec, rel), rel).toBe(false);
        if (moved !== undefined) {
          expect(read(repo.spec, moved.to)).toBe(before);
        }
        // A refusal and a file that was already there are left as they were.
        for (const [rel, text] of kept) {
          if (moved === undefined || rel !== moved.to) {
            expect(read(repo.spec, rel), rel).toBe(text);
          }
        }
      }
    },
  );

  it("a refusal on a symlinked spec directory writes nothing", async () => {
    const { repo } = await draftRepo();
    const link = path.join(repo.dir, "specs", "link");
    fs.symlinkSync(repo.spec, link);
    const run = await archive(link);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("is a symlink");
    expect(exists(repo.spec, COLDREAD)).toBe(true);
    expect(exists(repo.spec, HISTORY)).toBe(false);
  });
});

describe("what reads review/history", SUITE, () => {
  const lint = (repo: Proposable["repo"]) =>
    runCli([
      "lint",
      repo.spec,
      "--final",
      "--repo",
      repo.dir,
      "--default-ref",
      REMOTE_MAIN,
    ]);
  const digest = (repo: Proposable["repo"]) =>
    runCli(["digest", repo.spec, "--repo", repo.dir]);

  it("the final lint neither reads nor flags the archives, and the digest does not change", async () => {
    const { repo } = await draftRepo();
    const cold = read(repo.spec, COLDREAD);
    const lintBefore = await lint(repo);
    const digestBefore = await digest(repo);
    expect(lintBefore.code, lintBefore.stdout).toBe(0);

    const moved = await archive(repo.spec);
    expect(moved.code, moved.stderr).toBe(0);
    // Archives that would not parse as cold reads sit next to the real one.
    write(repo.spec, `${HISTORY}/coldread.r9.md`, "not a cold read\n");
    write(repo.spec, `${HISTORY}/coldread.probe.r1.md`, "not a cold read\n");

    // The archived read is not found in place of the missing one.
    const missing = await lint(repo);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain('"rule":"coldread"');
    expect(missing.stdout).not.toContain("history");

    write(repo.spec, COLDREAD, cold);
    const lintAfter = await lint(repo);
    expect(lintAfter.code, lintAfter.stdout).toBe(0);
    expect(lintAfter.stdout).toBe(lintBefore.stdout);
    expect((await digest(repo)).stdout).toBe(digestBefore.stdout);
  });

  it("an archived probe artefact no longer stops propose", async () => {
    const base = await draftRepo();
    const probe = read(base.repo.spec, COLDREAD);
    write(base.repo.spec, PROBE, probe);
    await commitSpec(base.repo, "probe artefact");
    const propose = (spec: string) =>
      runCli([
        "propose",
        spec,
        "--repo",
        base.repo.dir,
        "--default-ref",
        REMOTE_MAIN,
      ]);

    const refused = await propose(base.repo.spec);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("probe-artefact-present");

    const moved = await archive(base.repo.spec, "--probe");
    expect(moved.code, moved.stderr).toBe(0);
    await commitSpec(base.repo, "archive the probe artefact");
    const proposed = await propose(base.repo.spec);
    expect(proposed.code, proposed.stderr).toBe(0);
    expect(exists(base.repo.spec, `${HISTORY}/coldread.probe.r1.md`)).toBe(
      true,
    );
  });
});
