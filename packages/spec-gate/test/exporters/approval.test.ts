/**
 * `spec-gate export --format ow` and the `approval` level of
 * `.spec-gate/config.yaml`: the export is not gated on an approval, so with
 * `approval: none` on the default branch the briefing starts with a line
 * that says the spec is not approved. Without the key, and with `required`,
 * the briefing is the one it always was, byte for byte.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  EXPORT_NOT_APPROVED_LINE,
  exportSpecDir,
} from "../../src/exporters/index.js";
import { runCli } from "../lint/helpers.js";
import { FIXTURES, REMOTE_MAIN, exportArgs, makeMergedRepo } from "./repo.js";

vi.setConfig({ testTimeout: 60_000 });

const GOLDEN = fs.readFileSync(path.join(FIXTURES, "golden.yaml"), "utf8");
const BASE = "approvers: [alice]\nagent_identities: [spec-bot]\n";
const EXPORT_TIMEOUT_MS = 60_000;

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** The merged repository with `config` as its settings file (`null`: none). */
async function repoWith(config: string | null) {
  const repo = await makeMergedRepo({
    beforeCommit: (dir) => {
      if (config === null) return;
      fs.mkdirSync(path.join(dir, ".spec-gate"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".spec-gate", "config.yaml"), config);
    },
  });
  roots.push(repo.dir);
  return repo;
}

/** The briefing without its `spec_ref` line: the commit id is not part of it. */
const dropRef = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !line.startsWith("spec_ref:"))
    .join("\n");

async function exported(config: string | null): Promise<string> {
  const repo = await repoWith(config);
  const run = await runCli(["export", ...exportArgs(repo)], EXPORT_TIMEOUT_MS);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  return run.stdout;
}

describe("export --format ow: the approval level", () => {
  it("no settings file: the golden briefing, without a line", async () => {
    const text = await exported(null);
    expect(text).toBe(GOLDEN);
    expect(text).not.toContain("not approved");
  });

  it.each([
    ["settings without the key", BASE],
    ["approval: required", `${BASE}approval: required\n`],
    [
      "approval: required beside review_enforcement: report",
      `${BASE}review_enforcement: report\napproval: required\n`,
    ],
  ])("%s: the same briefing, without a line", async (_what, config) => {
    const text = await exported(config);
    expect(dropRef(text)).toBe(dropRef(GOLDEN));
    expect(text).not.toContain("not approved");
    expect(text.startsWith("spec_ref: ")).toBe(true);
  });

  it("approval: none: the first line says not approved, the rest is the same briefing", async () => {
    const text = await exported(`${BASE}approval: none\n`);
    const [first, ...rest] = text.split("\n");
    expect(first).toBe(EXPORT_NOT_APPROVED_LINE);
    expect(first!.startsWith("# not approved (approval: none)")).toBe(true);
    expect(dropRef(rest.join("\n"))).toBe(dropRef(GOLDEN));
    // One line, and only at the top.
    expect(text.split("not approved")).toHaveLength(2);
  });

  it("approval: none: the briefing still parses to the same document", async () => {
    const text = await exported(`${BASE}approval: none\n`);
    const doc = parseYaml(text) as Record<string, unknown>;
    const golden = parseYaml(GOLDEN) as Record<string, unknown>;
    expect(Object.keys(doc)).toEqual(Object.keys(golden));
    expect({ ...doc, spec_ref: "" }).toEqual({ ...golden, spec_ref: "" });
  });

  it("approval: none is deterministic: two runs print the same bytes", async () => {
    const repo = await repoWith(`${BASE}approval: none\n`);
    const one = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    const two = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(two.stdout).toBe(one.stdout);
    expect(one.code).toBe(0);
  });

  it.each([
    ["a value outside the list", `${BASE}approval: sometimes\n`],
    ["a value that is no string", `${BASE}approval: 0\n`],
    ["a file that is no mapping", "- approval\n"],
  ])(
    "settings that do not parse (%s): a line says the level is not readable, never silence",
    async (_what, config) => {
      const text = await exported(config);
      const [first, ...rest] = text.split("\n");
      expect(first).toBe(
        "# approval level not readable (.spec-gate/config.yaml at the default ref cannot be read or does not parse)",
      );
      expect(dropRef(rest.join("\n"))).toBe(dropRef(GOLDEN));
    },
  );

  it("reads the level at the default ref, not in the work tree", async () => {
    const repo = await repoWith(BASE);
    fs.writeFileSync(
      path.join(repo.dir, ".spec-gate", "config.yaml"),
      `${BASE}approval: none\n`,
    );
    const run = await runCli(
      ["export", ...exportArgs(repo)],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.code).toBe(0);
    expect(run.stdout).not.toContain("not approved");

    const none = await repoWith(`${BASE}approval: none\n`);
    fs.writeFileSync(
      path.join(none.dir, ".spec-gate", "config.yaml"),
      `${BASE}approval: required\n`,
    );
    const again = await runCli(
      ["export", ...exportArgs(none)],
      EXPORT_TIMEOUT_MS,
    );
    expect(again.stdout.split("\n")[0]).toBe(EXPORT_NOT_APPROVED_LINE);
  });

  it.each([
    ["none", "required", true],
    ["required", "none", false],
  ] as const)(
    "the default ref says %s and a later commit on HEAD says %s: the default ref decides",
    async (atRef, atHead, line) => {
      const repo = await repoWith(`${BASE}approval: ${atRef}\n`);
      fs.writeFileSync(
        path.join(repo.dir, ".spec-gate", "config.yaml"),
        `${BASE}approval: ${atHead}\n`,
      );
      // HEAD moves on; the default ref stays where it was.
      execFileSync(
        "git",
        ["-C", repo.dir, "commit", "-q", "-am", "the settings change on HEAD"],
        {
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@example.invalid",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@example.invalid",
          },
        },
      );
      const run = await runCli(
        ["export", ...exportArgs(repo)],
        EXPORT_TIMEOUT_MS,
      );
      expect(run.code).toBe(0);
      if (line) {
        expect(run.stdout.split("\n")[0]).toBe(EXPORT_NOT_APPROVED_LINE);
      } else {
        expect(run.stdout).not.toContain("not approved");
        expect(run.stdout.startsWith("#")).toBe(false);
      }
    },
  );

  it("in process: the outcome text carries the line", async () => {
    const repo = await repoWith(`${BASE}approval: none\n`);
    const outcome = exportSpecDir(repo.spec, {
      format: "ow",
      repo: repo.dir,
      defaultRef: REMOTE_MAIN,
    });
    expect(outcome.ok && outcome.text.split("\n")[0]).toBe(
      EXPORT_NOT_APPROVED_LINE,
    );
  });

  it("a refusal prints no line", async () => {
    const repo = await repoWith(`${BASE}approval: none\n`);
    const run = await runCli(
      ["export", repo.spec, "--format", "ow", "--repo", repo.dir],
      EXPORT_TIMEOUT_MS,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).not.toContain("not approved");
  });
});
