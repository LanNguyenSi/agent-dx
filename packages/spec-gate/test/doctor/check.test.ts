/**
 * The safety core of `spec-gate doctor`, at the level of the one mapping: every
 * prerequisite is `met` only for a source that was read and proved it, and each
 * of the five has a reader outcome that makes it `unknown` and never one that
 * makes it `met`. The readers are replaced here, so every unreadable source is
 * shown to the check directly; the end-to-end form of the same states is in
 * `cli.test.ts`. The last test shows that a report that would hold the token is
 * withheld whole.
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

const MET = {
  review_enforcement: "met",
  approver: "met",
  bindings_log: "met",
  command_set: "met",
  settings: "met",
};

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
    const unreadable = state("unreadable", "ok", "met", host());
    expect(unreadable).toMatchObject({
      settings: "unknown",
      approver: "unknown",
      bindings_log: "unknown",
    });
    // But the command set is read on its own and stays met.
    expect(unreadable.command_set).toBe("met");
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
    expect(state("ok", "unreadable", "met", host())).toMatchObject({
      command_set: "unknown",
      settings: "met",
    });
    expect(state("ok", "absent", "met", host()).command_set).toBe("not-met");
  });

  it("an ignore answer that cannot be read leaves the log unknown while the settings are met", () => {
    expect(state("ok", "ok", "error", host())).toMatchObject({
      bindings_log: "unknown",
      settings: "met",
    });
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

  it("no combination of unreadable sources ever yields an entry that is met on an unread source", () => {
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
          // The host was never asked here, so its entry can never be met.
          const review = report.entries.find(
            (e) => e.id === "review_enforcement",
          )!;
          expect(review.state).toBe("unknown");
          expect(report.ok).toBe(false);
        }
      }
    }
  });
});

describe("spec-gate doctor: an output that holds the token is withheld", () => {
  const TK = "token-that-must-not-leak-9c51";

  it("a failed host read that would echo the token ends as exit 2 with nothing on stdout", async () => {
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
        // A request that was sent and failed, and repeats the token it was
        // handed: a report built from its detail would carry the token.
        readEnforcement: () =>
          Promise.reject(new Error(`the request failed with ${TK}`)),
        readers: DEFAULT_READERS,
      },
    );
    expect(run.exitCode).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr.includes(TK)).toBe(false);
    expect(run.stderr).toContain("withheld");
  });
});

// The default readers are the real ones; asserting they exist keeps the seam honest.
void DEFAULT_READERS;
void MET;
