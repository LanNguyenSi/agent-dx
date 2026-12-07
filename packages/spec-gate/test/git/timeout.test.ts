import { describe, expect, it } from "vitest";
import {
  GIT_DEFAULT_TIMEOUT_SECONDS,
  GIT_INTAKE_DEFAULT_TIMEOUT_SECONDS,
  GIT_TIMEOUT_ENV,
  GIT_TIMEOUT_MS,
  GitTimeoutSettingError,
  defaultGitTimeoutMs,
  resolveGitTimeoutMs,
  withGitTimeoutMs,
} from "../../src/git/timeout.js";

const NO_ENV: NodeJS.ProcessEnv = {};

function refusal(fn: () => unknown): GitTimeoutSettingError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(GitTimeoutSettingError);
    return err as GitTimeoutSettingError;
  }
  throw new Error("expected a refusal");
}

const INVALID = [
  "",
  "abc",
  "0",
  "-5",
  "1.5",
  "1e3",
  " 45",
  "45 ",
  "3601",
  "007",
  " 45",
];

describe("the limit of a verb that has no flag", () => {
  it("the defaults are 30 seconds for every verb but intake and 15 for intake", () => {
    expect(GIT_DEFAULT_TIMEOUT_SECONDS).toBe(30);
    expect(GIT_INTAKE_DEFAULT_TIMEOUT_SECONDS).toBe(15);
    expect(GIT_TIMEOUT_MS).toBe(30_000);
    expect(GIT_TIMEOUT_ENV).toBe("SPEC_GATE_GIT_TIMEOUT");
  });

  it("env absent: the default of 30 seconds wins", () => {
    expect(defaultGitTimeoutMs(NO_ENV)).toBe(30_000);
  });

  it("env '45': the environment wins over the default", () => {
    expect(defaultGitTimeoutMs({ SPEC_GATE_GIT_TIMEOUT: "45" })).toBe(45_000);
  });

  it("the bounds 1 and 3600 are accepted", () => {
    expect(defaultGitTimeoutMs({ SPEC_GATE_GIT_TIMEOUT: "1" })).toBe(1000);
    expect(defaultGitTimeoutMs({ SPEC_GATE_GIT_TIMEOUT: "3600" })).toBe(
      3_600_000,
    );
  });

  for (const value of INVALID) {
    it(`env ${JSON.stringify(value)}: refused, the message names the setting and not the value`, () => {
      const err = refusal(() =>
        defaultGitTimeoutMs({ SPEC_GATE_GIT_TIMEOUT: value }),
      );
      expect(err.message).toContain("SPEC_GATE_GIT_TIMEOUT");
      expect(err.message).toContain("1 to 3600");
      const withoutRange = err.message.replace("1 to 3600", "");
      if (value.trim() !== "") expect(withoutRange).not.toContain(value);
    });
  }
});

describe("the limit of a verb that has a flag", () => {
  const intake = (flag: string | undefined, env: NodeJS.ProcessEnv) =>
    resolveGitTimeoutMs(flag, env, GIT_INTAKE_DEFAULT_TIMEOUT_SECONDS);

  it("neither set: the default of the verb wins", () => {
    expect(intake(undefined, NO_ENV)).toBe(15_000);
    expect(resolveGitTimeoutMs(undefined, NO_ENV, 30)).toBe(30_000);
  });

  it("env alone wins over the default", () => {
    expect(intake(undefined, { SPEC_GATE_GIT_TIMEOUT: "45" })).toBe(45_000);
  });

  it("flag alone wins over the default", () => {
    expect(intake("20", NO_ENV)).toBe(20_000);
  });

  it("flag and a valid env: the flag wins", () => {
    expect(intake("20", { SPEC_GATE_GIT_TIMEOUT: "45" })).toBe(20_000);
  });

  it("flag and an invalid env: the flag wins and the environment is not read", () => {
    let reads = 0;
    const env: NodeJS.ProcessEnv = {};
    Object.defineProperty(env, "SPEC_GATE_GIT_TIMEOUT", {
      get() {
        reads += 1;
        return "abc";
      },
      enumerable: true,
    });
    expect(intake("20", env)).toBe(20_000);
    expect(reads).toBe(0);
  });

  it("an invalid flag and a valid env: refused, naming the flag, the env never replaces it", () => {
    const err = refusal(() => intake("abc", { SPEC_GATE_GIT_TIMEOUT: "45" }));
    expect(err.message).toContain("--git-timeout");
    expect(err.message).not.toContain("abc");
  });

  for (const value of INVALID) {
    it(`flag ${JSON.stringify(value)}: refused, the message names the flag and not the value`, () => {
      const err = refusal(() => intake(value, NO_ENV));
      expect(err.message).toContain("--git-timeout");
      const withoutRange = err.message.replace("1 to 3600", "");
      if (value.trim() !== "") expect(withoutRange).not.toContain(value);
    });
  }
});

describe("withGitTimeoutMs", () => {
  it("sets the limit of every call inside, whatever the environment says, and ends with the scope", () => {
    const env = { SPEC_GATE_GIT_TIMEOUT: "45" };
    expect(defaultGitTimeoutMs(env)).toBe(45_000);
    const inside = withGitTimeoutMs(7000, () => defaultGitTimeoutMs(env));
    expect(inside).toBe(7000);
    expect(defaultGitTimeoutMs(env)).toBe(45_000);
  });

  it("holds after an await and does not leak into a concurrent scope", async () => {
    const pause = () => new Promise((r) => setTimeout(r, 5));
    const seen = await Promise.all([
      withGitTimeoutMs(1000, async () => {
        await pause();
        return defaultGitTimeoutMs(NO_ENV);
      }),
      withGitTimeoutMs(2000, async () => {
        await pause();
        await pause();
        return defaultGitTimeoutMs(NO_ENV);
      }),
      (async () => {
        await pause();
        return defaultGitTimeoutMs(NO_ENV);
      })(),
    ]);
    expect(seen).toEqual([1000, 2000, 30_000]);
  });
});
