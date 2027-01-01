/**
 * The safety core of `spec-gate doctor`, at the level of the one mapping: every
 * prerequisite is `met` only for a source that was read and proved it, and each
 * of the five has a reader outcome that makes it `unknown` and never one that
 * makes it `met`. The readers are replaced here, so every unreadable source is
 * shown to the check directly; the end-to-end form of the same states is in
 * `cli.test.ts`. Two more blocks show that a run whose output would hold the
 * token is withheld whole, on stdout and on stderr, and that the time limit
 * reaches the host adapter.
 */
import { describe, expect, it } from "vitest";
import { LintGitError, type IgnoreVerdict } from "../../src/lint/git/exec.js";
import {
  checkDoctor,
  DEFAULT_READERS,
  runDoctor,
  type DoctorReaders,
  type HostAnswer,
} from "../../src/doctor/index.js";

const OK_CONFIG = "approvers: [alice]\nagent_identities: [spec-bot]\n";
const OK_COMMANDS =
  'commands:\n  typecheck:\n    argv: ["npm", "run", "typecheck"]\n';

type Source = "ok" | "absent" | "invalid" | "unreadable";
type Ignore = "met" | "ignored" | "error";

/** Readers whose every source answers `how`, for the safety negatives. */
function readersFor(
  config: Source = "ok",
  commands: Source = "ok",
  ignore: Ignore = "met",
): DoctorReaders {
  const blob = (text: string, code: Source): string => {
    if (code === "ok") return text;
    if (code === "absent")
      throw new LintGitError("path-missing", "a path does not exist");
    if (code === "invalid") return 'approvers: "this is not a list"\n';
    throw new LintGitError("git-failed", "git could not be read");
  };
  return {
    readBlob: (_repo, _commit, repoPath) => {
      if (repoPath.endsWith("config.yaml")) return blob(OK_CONFIG, config);
      if (repoPath.endsWith("commands.yaml"))
        return blob(OK_COMMANDS, commands);
      throw new LintGitError("path-missing", "not a path the check reads");
    },
    ignoreVerdict: (): IgnoreVerdict => {
      if (ignore === "met") return { ignored: false };
      if (ignore === "ignored")
        return {
          ignored: true,
          source: ".gitignore",
          line: 3,
          pattern: "specs/*/bindings.log",
        };
      throw new LintGitError(
        "git-failed",
        "git could not check the ignore rules",
      );
    },
  };
}

const host = (over: HostAnswer = { kind: "no-flags" }): HostAnswer => over;

function state(
  config: Source,
  commands: Source,
  ignore: Ignore,
  h: HostAnswer,
) {
  const report = checkDoctor(
    "/repo",
    "deadbeef",
    "main",
    h,
    readersFor(config, commands, ignore),
  );
  return Object.fromEntries(report.entries.map((e) => [e.id, e.state]));
}

/** The states the settings source alone decides, for `approver` and `settings`. */
const FROM_CONFIG: Record<Source, { approver: string; settings: string }> = {
  ok: { approver: "met", settings: "met" },
  absent: { approver: "not-met", settings: "not-met" },
  invalid: { approver: "unknown", settings: "not-met" },
  unreadable: { approver: "unknown", settings: "unknown" },
};

/** The state a command-set source decides for `command_set`. */
const FROM_COMMANDS: Record<Source, string> = {
  ok: "met",
  absent: "not-met",
  invalid: "not-met",
  unreadable: "unknown",
};

/** The state an ignore answer decides for `bindings_log`, once the root is known. */
const FROM_IGNORE: Record<Ignore, string> = {
  met: "met",
  ignored: "not-met",
  error: "unknown",
};

/** The whole expected report of one combination of sources. */
function expected(
  config: Source,
  commands: Source,
  ignore: Ignore,
): Record<string, string> {
  const rootKnown = config === "ok" || config === "absent";
  return {
    review_enforcement: "unknown",
    approver: FROM_CONFIG[config].approver,
    bindings_log: rootKnown ? FROM_IGNORE[ignore] : "unknown",
    command_set: FROM_COMMANDS[commands],
    settings: FROM_CONFIG[config].settings,
  };
}

describe("spec-gate doctor: the one mapping to states", () => {
  it("everything read and proved: every entry met and ok", () => {
    const report = checkDoctor(
      "/repo",
      "deadbeef",
      "main",
      host({ kind: "answer", enforcement: "enforced" }),
      readersFor(),
    );
    expect(report.ok).toBe(true);
    expect(report.entries.map((e) => e.state)).toEqual([
      "met",
      "met",
      "met",
      "met",
      "met",
    ]);
  });

  it("no source proves a review: the review entry is never met", () => {
    expect(state("ok", "ok", "met", host({ kind: "no-flags" }))).toMatchObject({
      review_enforcement: "unknown",
    });
    expect(
      state("ok", "ok", "met", host({ kind: "failed", detail: "boom" })),
    ).toMatchObject({ review_enforcement: "unknown" });
    expect(
      state(
        "ok",
        "ok",
        "met",
        host({ kind: "answer", enforcement: "unknown" }),
      ),
    ).toMatchObject({ review_enforcement: "unknown" });
    expect(
      state(
        "ok",
        "ok",
        "met",
        host({ kind: "answer", enforcement: "not-enforced" }),
      ),
    ).toMatchObject({ review_enforcement: "not-met" });
  });

  it("a settings source that cannot be read makes settings, approver and the log unknown, never met", () => {
    const report = checkDoctor(
      "/repo",
      "deadbeef",
      "main",
      host(),
      readersFor("unreadable", "ok", "met"),
    );
    const states = Object.fromEntries(
      report.entries.map((e) => [e.id, e.state]),
    );
    expect(states).toMatchObject({
      settings: "unknown",
      approver: "unknown",
      bindings_log: "unknown",
    });
    // But the command set is read on its own and stays met.
    expect(states.command_set).toBe("met");
    // The reason carries the known cause of the failed read.
    for (const id of ["settings", "approver", "bindings_log"]) {
      expect(report.entries.find((e) => e.id === id)!.reason).toContain(
        "git could not be read",
      );
    }
  });

  it("a cause that is no LintGitError is named as a failed read, its own text not carried", () => {
    const readers: DoctorReaders = {
      ...readersFor(),
      readBlob: (_repo, _commit, repoPath) => {
        if (repoPath.endsWith("config.yaml")) {
          throw new Error("no such file /home/person/private/config.yaml");
        }
        return OK_COMMANDS;
      },
    };
    const report = checkDoctor("/repo", "deadbeef", "main", host(), readers);
    const states = Object.fromEntries(
      report.entries.map((e) => [e.id, e.state]),
    );
    expect(states).toMatchObject({
      settings: "unknown",
      approver: "unknown",
      bindings_log: "unknown",
      command_set: "met",
    });
    // A message of an unknown error never reaches the report: it could hold a
    // path outside the repository.
    for (const id of ["settings", "approver", "bindings_log"]) {
      const entry = report.entries.find((e) => e.id === id)!;
      expect(entry.reason).not.toContain("/home/person");
      expect(entry.reason).toContain("the read failed");
    }
  });

  it("an absent settings file is read as no approvers and the default spec root", () => {
    // With no settings file there is no approver and no configured root, so the
    // approver reads not-met and the log is asked under the default root. Only
    // a file that is unreadable or invalid makes these unknown.
    expect(state("absent", "ok", "met", host())).toMatchObject({
      settings: "not-met",
      approver: "not-met",
      bindings_log: "met",
    });
  });

  it("an invalid settings file makes the approver and the log unknown, the settings not-met", () => {
    expect(state("invalid", "ok", "met", host())).toMatchObject({
      settings: "not-met",
      approver: "unknown",
      bindings_log: "unknown",
    });
  });

  it("a command set that cannot be read is unknown while the settings are met", () => {
    const unreadable = checkDoctor(
      "/repo",
      "deadbeef",
      "main",
      host(),
      readersFor("ok", "unreadable", "met"),
    );
    expect(
      Object.fromEntries(unreadable.entries.map((e) => [e.id, e.state])),
    ).toMatchObject({
      command_set: "unknown",
      settings: "met",
    });
    expect(
      unreadable.entries.find((e) => e.id === "command_set")!.reason,
    ).toContain("git could not be read");
    expect(state("ok", "absent", "met", host()).command_set).toBe("not-met");
  });

  it("an ignore answer that cannot be read leaves the log unknown while the settings are met", () => {
    const errored = checkDoctor(
      "/repo",
      "deadbeef",
      "main",
      host(),
      readersFor("ok", "ok", "error"),
    );
    expect(
      Object.fromEntries(errored.entries.map((e) => [e.id, e.state])),
    ).toMatchObject({
      bindings_log: "unknown",
      settings: "met",
    });
    expect(
      errored.entries.find((e) => e.id === "bindings_log")!.reason,
    ).toContain("git could not check the ignore rules");
    expect(state("ok", "ok", "ignored", host()).bindings_log).toBe("not-met");
  });

  it("one non-met or unknown source makes the whole report not ok", () => {
    for (const report of [
      checkDoctor(
        "/repo",
        "c",
        "main",
        host(),
        readersFor("ok", "ok", "ignored"),
      ),
      checkDoctor("/repo", "c", "main", host(), readersFor("unreadable")),
    ]) {
      expect(report.ok).toBe(false);
      expect(report.entries.some((e) => e.state !== "met")).toBe(true);
    }
  });

  it("every combination of sources reads as its own expected state, never met on an unread source", () => {
    const sources: Source[] = ["ok", "absent", "invalid", "unreadable"];
    const ignores: Ignore[] = ["met", "ignored", "error"];
    for (const config of sources) {
      for (const commands of sources) {
        for (const ignore of ignores) {
          const report = checkDoctor(
            "/repo",
            "c",
            "main",
            host({ kind: "no-flags" }),
            readersFor(config, commands, ignore),
          );
          // Every entry, not only the review: the host was never asked here,
          // and each source has its own expected state (an unreadable one is
          // never met, an absent or invalid one is judged as read).
          expect(
            Object.fromEntries(report.entries.map((e) => [e.id, e.state])),
          ).toEqual(expected(config, commands, ignore));
          expect(report.ok).toBe(false);
        }
      }
    }
  });
});

const TK = "token-that-must-not-leak-9c51";

describe("spec-gate doctor: an output that holds the token is withheld", () => {
  // The second token holds a format character, which the printed line escapes.
  it.each([
    ["plain", TK],
    ["with a format character", "token\u200bthat-must-not-leak"],
  ])(
    "a failed host read that would echo the token (%s) ends as exit 2 with nothing on stdout",
    async (_label, token) => {
      const run = await runDoctor(
        {
          repo: "/repo",
          defaultRef: "refs/remotes/origin/main",
          githubRepo: "acme/widgets",
          branch: "main",
        },
        { GITHUB_TOKEN: token },
        {
          resolveGit: () => ({
            ok: true,
            git: {
              repo: "/repo",
              reference: "deadbeef",
              diffBase: "deadbeef",
              head: "deadbeef",
            },
          }),
          // A request that was sent and failed, and repeats the token it was
          // handed: a report built from its detail would carry the token.
          readEnforcement: () =>
            Promise.reject(new Error(`the request failed with ${token}`)),
          readers: DEFAULT_READERS,
        },
      );
      expect(run.exitCode).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr.includes(token)).toBe(false);
      expect(run.stderr).toContain("withheld");
    },
  );

  it("a host option refused synchronously with the token in its message is withheld on stderr, not only on stdout", async () => {
    const run = await runDoctor(
      {
        repo: "/repo",
        defaultRef: "refs/remotes/origin/main",
        githubRepo: "acme/widgets",
        branch: "main",
      },
      { GITHUB_TOKEN: TK },
      {
        resolveGit: () => ({
          ok: true,
          git: {
            repo: "/repo",
            reference: "deadbeef",
            diffBase: "deadbeef",
            head: "deadbeef",
          },
        }),
        // An option that does not fit: the adapter throws before it sends
        // anything, and its message repeats the token it was handed, so the
        // refusal that names the cause writes the token to stderr.
        readEnforcement: () => {
          throw new Error(`the token ${TK} is not valid`);
        },
        readers: readersFor(),
      },
    );
    expect(run.exitCode).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr.includes(TK)).toBe(false);
    expect(run.stderr).toContain("withheld");
  });
});

describe("spec-gate doctor: the time limit of a request", () => {
  it.each([
    ["1", 1_000],
    ["3600", 3_600_000],
  ])(
    "SPEC_GATE_GITHUB_TIMEOUT=%s reaches the host adapter",
    async (value, expectedMs) => {
      const limits: number[] = [];
      await runDoctor(
        {
          repo: "/repo",
          defaultRef: "refs/remotes/origin/main",
          githubRepo: "acme/widgets",
          branch: "main",
        },
        { GITHUB_TOKEN: TK, SPEC_GATE_GITHUB_TIMEOUT: value },
        {
          resolveGit: () => ({
            ok: true,
            git: {
              repo: "/repo",
              reference: "deadbeef",
              diffBase: "deadbeef",
              head: "deadbeef",
            },
          }),
          readEnforcement: (options) => {
            limits.push(options.timeoutMs ?? -1);
            return Promise.reject(new Error("not asked here"));
          },
          readers: readersFor(),
        },
      );
      expect(limits).toEqual([expectedMs]);
    },
  );
});
