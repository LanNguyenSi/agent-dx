import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runInit } from "../src/init.js";
import { DEFAULT_MODELS } from "../src/models.js";
import { OPERATOR_HOME_ENV } from "../src/operator-manifest.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

type Command = "setup" | "apply" | "adopt";

let home: string;
let target: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rewrite-backup-home-"));
  target = mkdtempSync(join(tmpdir(), "rewrite-backup-target-"));
});

afterEach(() => {
  chmodSync(home, 0o755);
  rmSync(home, { recursive: true, force: true });
  rmSync(target, { recursive: true, force: true });
});

const manifestPath = () => join(home, "manifest.json");
const backupPath = () => join(home, "manifest.json.bak");

function cli(...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", ...args],
    {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, [OPERATOR_HOME_ENV]: home },
    },
  );
}

/** Runs one of the three commands so that it rewrites an existing manifest:
 * `setup` with a harness that differs from the stored one, `apply` and
 * `adopt` by registering the target directory. */
function runCommand(command: Command) {
  if (command === "setup") return cli("setup", "--yes", "--harness", "codex");
  if (command === "apply") return cli("apply", "--target", target, "--yes");
  return cli("adopt", target);
}

/** A first `setup --yes` writes the normalised manifest; for `adopt` the
 * target also gets an installed kit so the command can read it. */
function prepare(command: Command): Record<string, unknown> {
  const first = cli("setup", "--yes");
  expect(first.status, first.stderr).toBe(0);
  if (command === "adopt") {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });
  }
  return JSON.parse(readFileSync(manifestPath(), "utf8"));
}

function writeJson(path: string, value: unknown): string {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(path, text, "utf8");
  return text;
}

function warningLines(stderr: string): string[] {
  return stderr.split("\n").filter((line) => line.startsWith("warning: "));
}

const COMMANDS: Command[] = ["setup", "apply", "adopt"];

describe.each(COMMANDS)("%s rewriting the operator manifest", (command) => {
  it("warns once per dropped field, keeps a byte-identical backup and writes the normalised file", () => {
    const base = prepare(command);
    const defaults = base.defaults as Record<string, unknown>;
    const junk = writeJson(manifestPath(), {
      ...base,
      mysteryTop: "secret-top-value",
      defaults: {
        ...defaults,
        mysteryDefault: "secret-default-value",
        models: { ...(defaults.models as object), reviewer: "bad id!" },
      },
    });

    const result = runCommand(command);
    expect(result.status, result.stderr).toBe(0);

    expect(warningLines(result.stderr)).toEqual([
      "warning: mysteryTop: unknown top-level key, dropped",
      "warning: defaults.mysteryDefault: unknown key, dropped",
      "warning: defaults.models.reviewer: not a valid model id, dropped",
    ]);
    expect(result.stderr).not.toContain("secret-top-value");
    expect(result.stderr).not.toContain("secret-default-value");
    expect(result.stderr).not.toContain("bad id!");
    expect(result.stderr).toContain(`backup: the previous operator manifest`);
    expect(result.stderr).toContain(backupPath());

    expect(readFileSync(backupPath(), "utf8")).toBe(junk);
    const rewritten = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(rewritten.mysteryTop).toBeUndefined();
    expect(rewritten.defaults.mysteryDefault).toBeUndefined();
    expect(rewritten.defaults.models.reviewer).not.toBe("bad id!");
  });

  it("a clean manifest is rewritten without warning or backup and leaves an older backup alone", () => {
    prepare(command);
    writeFileSync(backupPath(), "older backup", "utf8");

    const result = runCommand(command);
    expect(result.status, result.stderr).toBe(0);

    expect(warningLines(result.stderr)).toEqual([]);
    expect(result.stderr).not.toContain("backup:");
    expect(readFileSync(backupPath(), "utf8")).toBe("older backup");
  });

  it("a clean manifest rewrite creates no backup when none existed", () => {
    prepare(command);
    const result = runCommand(command);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(backupPath())).toBe(false);
  });

  it("an unreadable targets entry gives one count warning and a backup", () => {
    const base = prepare(command);
    const junk = writeJson(manifestPath(), {
      ...base,
      targets: [
        {
          path: "relative/dir",
          lastAppliedVersion: "1.0.0",
          lastAppliedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    const result = runCommand(command);
    expect(result.status, result.stderr).toBe(0);

    const warnings = warningLines(result.stderr);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^warning: targets: 1 entry /);
    expect(warnings[0]).not.toContain("relative/dir");
    expect(readFileSync(backupPath(), "utf8")).toBe(junk);
  });

  it("two unreadable targets entries are counted as entries", () => {
    const base = prepare(command);
    writeJson(manifestPath(), { ...base, targets: [1, "two"] });

    const result = runCommand(command);
    expect(result.status, result.stderr).toBe(0);
    expect(warningLines(result.stderr)).toHaveLength(1);
    expect(warningLines(result.stderr)[0]).toMatch(
      /^warning: targets: 2 entries /,
    );
  });

  it("a readable entry next to an unreadable one is not counted as dropped", () => {
    const base = prepare(command);
    writeJson(manifestPath(), {
      ...base,
      targets: [
        {
          path: "/tmp/kept-target",
          lastAppliedVersion: "1.0.0",
          lastAppliedAt: "2026-01-01T00:00:00.000Z",
        },
        1,
      ],
    });

    const result = runCommand(command);
    expect(result.status, result.stderr).toBe(0);
    expect(warningLines(result.stderr)).toHaveLength(1);
    expect(warningLines(result.stderr)[0]).toMatch(
      /^warning: targets: 1 entry /,
    );
  });

  it("a backup that cannot be written leaves the manifest byte-identical and exits non-zero", () => {
    const base = prepare(command);
    const junk = writeJson(manifestPath(), { ...base, mysteryTop: 1 });
    mkdirSync(backupPath());

    const result = runCommand(command);
    expect(result.status).toBe(command === "adopt" ? 2 : 1);
    expect(result.stderr).toContain("could not write the backup");
    expect(result.stderr).toContain(
      "Could not update the operator manifest at",
    );
    expect(result.stderr).not.toContain("    at ");
    if (command === "setup") {
      expect(result.stderr).toContain("nothing was changed");
    }
    expect(readFileSync(manifestPath(), "utf8")).toBe(junk);
    expect(statSync(backupPath()).isDirectory()).toBe(true);
    if (command === "apply") {
      expect(result.stderr).toContain("was not registered");
    }
  });
});

/** The two drop lines that name a value keep a secret-shaped raw value out
 * of the message while still naming what the rewrite wrote. */
const BAD_PROFILE = "secret-stored-profile";
const BAD_TIERS = "secret-stored-tiers";

/** Overwrites the stored manifest with one whose `defaults.profile` is not a
 * profile and whose `defaults.tiers` is not a boolean, and returns its text
 * (what the backup must hold byte-identically). */
function corruptProfileAndTiers(
  base: Record<string, unknown>,
  which: "profile" | "tiers" | "both",
): string {
  const defaults = base.defaults as Record<string, unknown>;
  const corrupted: Record<string, unknown> = { ...defaults };
  if (which !== "tiers") corrupted.profile = BAD_PROFILE;
  if (which !== "profile") corrupted.tiers = BAD_TIERS;
  return writeJson(manifestPath(), { ...base, defaults: corrupted });
}

describe("setup with a flag over an invalid stored profile or tiers", () => {
  it("names the profile the flag writes, not the reader default, and writes it", () => {
    const base = prepare("setup");
    const junk = corruptProfileAndTiers(base, "profile");

    const result = cli("setup", "--yes", "--profile", "minimal");
    expect(result.status, result.stderr).toBe(0);

    expect(warningLines(result.stderr)).toEqual([
      'warning: defaults.profile: not a valid profile, replaced by "minimal"',
    ]);
    expect(result.stderr).not.toContain(BAD_PROFILE);
    expect(result.stderr).not.toContain('"full"');
    expect(result.stdout).toContain("Profile: minimal");
    expect(readFileSync(backupPath(), "utf8")).toBe(junk);
    const rewritten = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(rewritten.defaults.profile).toBe("minimal");
  });

  it("names the tiers value the flag writes, not the reader default, and writes it", () => {
    const base = prepare("setup");
    const junk = corruptProfileAndTiers(base, "tiers");

    const result = cli("setup", "--yes", "--tiers");
    expect(result.status, result.stderr).toBe(0);

    expect(warningLines(result.stderr)).toEqual([
      "warning: defaults.tiers: not a boolean, replaced by true",
    ]);
    expect(result.stderr).not.toContain(BAD_TIERS);
    expect(readFileSync(backupPath(), "utf8")).toBe(junk);
    const rewritten = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(rewritten.defaults.tiers).toBe(true);
  });

  it("names both written values when both stored defaults are invalid", () => {
    const base = prepare("setup");
    const junk = corruptProfileAndTiers(base, "both");

    const result = cli("setup", "--yes", "--profile", "minimal", "--tiers");
    expect(result.status, result.stderr).toBe(0);

    expect(warningLines(result.stderr)).toEqual([
      'warning: defaults.profile: not a valid profile, replaced by "minimal"',
      "warning: defaults.tiers: not a boolean, replaced by true",
    ]);
    expect(result.stderr).not.toContain(BAD_PROFILE);
    expect(result.stderr).not.toContain(BAD_TIERS);
    expect(readFileSync(backupPath(), "utf8")).toBe(junk);
    const rewritten = JSON.parse(readFileSync(manifestPath(), "utf8"));
    expect(rewritten.defaults.profile).toBe("minimal");
    expect(rewritten.defaults.tiers).toBe(true);
  });

  it("writes nothing and warns about nothing when the flag equals the reader default", () => {
    const base = prepare("setup");
    const junk = corruptProfileAndTiers(base, "both");

    const result = cli("setup", "--yes", "--profile", "full");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Unchanged.");
    expect(warningLines(result.stderr)).toEqual([]);
    expect(existsSync(backupPath())).toBe(false);
    expect(readFileSync(manifestPath(), "utf8")).toBe(junk);
  });

  it("writes nothing and warns about nothing without a flag over an invalid stored profile", () => {
    const base = prepare("setup");
    const junk = corruptProfileAndTiers(base, "profile");

    const result = cli("setup", "--yes");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Unchanged.");
    expect(warningLines(result.stderr)).toEqual([]);
    expect(existsSync(backupPath())).toBe(false);
    expect(readFileSync(manifestPath(), "utf8")).toBe(junk);
  });
});

describe.each(["apply", "adopt"] as const)(
  "%s rewriting an invalid stored profile and tiers",
  (command) => {
    it("names the reader defaults it writes, unchanged from before the flag rephrasing", () => {
      const base = prepare(command);
      const junk = corruptProfileAndTiers(base, "both");

      const result = runCommand(command);
      expect(result.status, result.stderr).toBe(0);

      expect(warningLines(result.stderr)).toEqual([
        'warning: defaults.profile: not a valid profile, replaced by "full"',
        "warning: defaults.tiers: not a boolean, replaced by false",
      ]);
      expect(result.stderr).not.toContain(BAD_PROFILE);
      expect(result.stderr).not.toContain(BAD_TIERS);
      expect(readFileSync(backupPath(), "utf8")).toBe(junk);
      const rewritten = JSON.parse(readFileSync(manifestPath(), "utf8"));
      expect(rewritten.defaults.profile).toBe("full");
      expect(rewritten.defaults.tiers).toBe(false);
    });
  },
);

describe("no-write cases", () => {
  it("setup with unchanged defaults over a manifest carrying junk warns about nothing and writes nothing", () => {
    const base = prepare("setup");
    const junk = writeJson(manifestPath(), { ...base, mysteryTop: 1 });

    const result = cli("setup", "--yes");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Unchanged.");
    expect(warningLines(result.stderr)).toEqual([]);
    expect(existsSync(backupPath())).toBe(false);
    expect(readFileSync(manifestPath(), "utf8")).toBe(junk);
  });

  it("adopt without a manifest bootstraps it with no backup and no warning", () => {
    runInit({
      targetDir: target,
      harnesses: ["claude"],
      models: { ...DEFAULT_MODELS },
    });
    const result = cli("adopt", target);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(manifestPath())).toBe(true);
    expect(existsSync(backupPath())).toBe(false);
    expect(warningLines(result.stderr)).toEqual([]);
  });

  it("adopt --json keeps stdout to one JSON object with the base shape while warning on stderr", () => {
    const base = prepare("adopt");
    writeJson(manifestPath(), { ...base, mysteryTop: 1 });

    const result = cli("adopt", target, "--json");
    expect(result.status, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "bootstrapped",
        "exitCode",
        "operatorHome",
        "operatorVersion",
        "registered",
        "target",
      ].sort(),
    );
    expect(warningLines(result.stderr)).toEqual([
      "warning: mysteryTop: unknown top-level key, dropped",
    ]);
    expect(existsSync(backupPath())).toBe(true);
  });
});

const isRoot = process.getuid ? process.getuid() === 0 : false;

describe.skipIf(isRoot).each(COMMANDS)(
  "%s failing to write the manifest for a reason other than the backup",
  (command) => {
    it("does not take the backup-failure path", () => {
      const base = prepare(command);
      const clean = writeJson(manifestPath(), base);
      chmodSync(home, 0o555);

      const result = runCommand(command);
      chmodSync(home, 0o755);

      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toContain("could not write the backup");
      expect(result.stderr).not.toContain("nothing was changed");
      expect(result.stderr).not.toContain("Fix the backup path");
      expect(existsSync(backupPath())).toBe(false);
      expect(readFileSync(manifestPath(), "utf8")).toBe(clean);
    });
  },
);

describe("adopt --json when the backup cannot be written", () => {
  it("prints one JSON error object on stdout and exits 2", () => {
    const base = prepare("adopt");
    const junk = writeJson(manifestPath(), { ...base, mysteryTop: 1 });
    mkdirSync(backupPath());

    const result = cli("adopt", target, "--json");
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error).toBe("operator-manifest-write-failed");
    expect(parsed.exitCode).toBe(2);
    expect(parsed.message).toContain("could not write the backup");
    expect(readFileSync(manifestPath(), "utf8")).toBe(junk);
  });
});
