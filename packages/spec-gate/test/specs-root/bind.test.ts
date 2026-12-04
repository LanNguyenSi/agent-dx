/**
 * `bind` under `specs_root`: the spec directory must sit at `<root>/<name>`,
 * the root being the one the working tree's settings name (the default
 * `specs` without them, and outside a git work tree), as for `answer`.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindSpecDir } from "../../src/state/index.js";
import { proposedRepo, readSpec } from "../state/helpers.js";

const REQUEST = { status: "existing", selector: "second name" } as const;

const created: string[] = [];
let proposed: Record<string, string> = {};

beforeAll(async () => {
  const { repo } = await proposedRepo();
  for (const name of fs.readdirSync(repo.spec)) {
    const file = path.join(repo.spec, name);
    if (fs.statSync(file).isFile()) proposed[name] = readSpec(repo, name);
  }
}, 60_000);

afterAll(() => {
  proposed = {};
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Place {
  top: string;
  spec: string;
}

/**
 * A scratch directory with the proposed spec at `at` below it. `config` is
 * the text of the settings file (`undefined`: none); `git: false` leaves the
 * scratch directory outside any work tree.
 */
function place(
  at: string,
  options: { config?: string; git?: boolean } = {},
): Place {
  const top = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-bind-root-")),
  );
  created.push(top);
  if (options.git !== false) {
    execFileSync("git", ["init", "-q"], { cwd: top, timeout: 30_000 });
  }
  if (options.config !== undefined) {
    fs.mkdirSync(path.join(top, ".spec-gate"));
    fs.writeFileSync(
      path.join(top, ".spec-gate", "config.yaml"),
      options.config,
    );
  }
  const spec = path.join(top, ...at.split("/"));
  fs.mkdirSync(spec, { recursive: true });
  for (const [name, text] of Object.entries(proposed)) {
    fs.writeFileSync(path.join(spec, name), text);
  }
  return { top, spec };
}

const rootIs = (root: string): string => `specs_root: ${root}\n`;

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir)) {
    out[name] = fs.readFileSync(path.join(dir, name), "utf8");
  }
  return out;
}

function accepted(p: Place): void {
  const before = snapshot(p.spec);
  const result = bindSpecDir(p.spec, "TP-1", REQUEST);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(snapshot(p.spec)["bindings.log"]).not.toBe(before["bindings.log"]);
}

function refused(p: Place): string {
  const before = snapshot(p.spec);
  const result = bindSpecDir(p.spec, "TP-1", REQUEST);
  expect(result.ok, JSON.stringify(result)).toBe(false);
  expect(snapshot(p.spec)).toEqual(before);
  return result.ok ? "" : result.message;
}

describe("bind: the spec directory under the default root", () => {
  it("a git work tree without settings accepts specs/<name>", () => {
    accepted(place("specs/s1"));
  });

  it("specs_root absent from the settings accepts specs/<name>", () => {
    accepted(place("specs/s1", { config: "approval: none\n" }));
  });

  it("specs_root: specs accepts specs/<name>", () => {
    accepted(place("specs/s1", { config: rootIs("specs") }));
  });

  it("outside a git work tree accepts specs/<name>", () => {
    accepted(place("specs/s1", { git: false }));
  });

  it("outside a git work tree ignores a settings file and keeps the default root", () => {
    const p = place("a/b/c/s1", { git: false, config: rootIs("a/b/c") });
    expect(refused(p)).toBe(
      `bind: ${p.spec} must be a spec directory specs/<name>`,
    );
  });

  it("a directory that is not specs/<name> is refused, with the message of answer", () => {
    const p = place("loose/s1");
    expect(refused(p)).toBe(
      `bind: ${p.spec} must be a spec directory specs/<name>`,
    );
  });
});

describe("bind: the spec directory under a configured root", () => {
  it("a root of one segment other than specs", () => {
    accepted(place("rfcs/s1", { config: rootIs("rfcs") }));
  });

  it("a nested root a/b/c accepts a/b/c/<name>", () => {
    accepted(place("a/b/c/s1", { config: rootIs("a/b/c") }));
  });

  it("a nested root refuses specs/<name> and names the root", () => {
    const p = place("specs/s1", { config: rootIs("a/b/c") });
    expect(refused(p)).toBe(
      `bind: ${p.spec} must be a spec directory a/b/c/<name>`,
    );
  });

  it("a nested root refuses a directory one level deeper than <name>", () => {
    refused(place("a/b/c/s1/inner", { config: rootIs("a/b/c") }));
  });

  it("a nested root refuses a directory with other segments in front of the root", () => {
    refused(place("x/a/b/c/s1", { config: rootIs("a/b/c") }));
  });

  it("the default root refuses a specs directory below another directory of the work tree", () => {
    refused(place("vendor/specs/s1"));
  });

  it("a spec directory reached through a link to a directory above it is measured by its real place", () => {
    const p = place("a/b/c/s1", { config: rootIs("a/b/c") });
    const holder = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-bind-link-")),
    );
    created.push(holder);
    const link = path.join(holder, "alias");
    fs.symlinkSync(p.top, link);
    accepted({ top: p.top, spec: path.join(link, "a", "b", "c", "s1") });
  });
});

describe("bind: a settings file that cannot be used is refused", () => {
  it("an invalid specs_root", () => {
    const message = refused(
      place("specs/s1", { config: rootIs("../elsewhere") }),
    );
    expect(message).toContain("specs_root");
    expect(message.startsWith("bind: ")).toBe(true);
  });

  it("a settings file that does not parse", () => {
    refused(place("specs/s1", { config: "approval: [\n" }));
  });
});
