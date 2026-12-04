import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { GATE_VERSION } from "../gate-version.js";

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[]): Promise<CliRun> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      cliPath,
      ...args,
    ]);
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: e.code ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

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

const tmpRoots: string[] = [];

function makeSpecDir(doc: Record<string, unknown> | string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-triage-"));
  tmpRoots.push(dir);
  const text = typeof doc === "string" ? doc : JSON.stringify(doc, null, 2);
  fs.writeFileSync(path.join(dir, "triage.json"), text);
  return dir;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("spec-gate triage", () => {
  it("derives the class, writes it back and prints the report", async () => {
    const dir = makeSpecDir(
      discovererDoc({ code_related: { value: "no", evidence: "not code" } }),
    );
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      class: "unsuitable",
      rule_version: 1,
      row: 1,
      unknown_fields: [],
      profile: null,
      gate_version: GATE_VERSION,
    });
    const written = JSON.parse(
      fs.readFileSync(path.join(dir, "triage.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(written["class"]).toBe("unsuitable");
    expect(written["rule_version"]).toBe(1);
  });

  it("overwrites an earlier class that disagrees with the fields", async () => {
    const dir = makeSpecDir(
      discovererDoc({
        single_goal: { value: "no", evidence: "two goals" },
        class: "actionable",
        rule_version: 1,
      }),
    );
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ class: "split", row: 3 });
    const written = JSON.parse(
      fs.readFileSync(path.join(dir, "triage.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(written["class"]).toBe("split");
  });

  it("keeps every other field and the key order, 2-space, trailing newline", async () => {
    const dir = makeSpecDir(
      discovererDoc({ trivial: { value: "yes", evidence: "one line" } }),
    );
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(0);
    const text = fs.readFileSync(path.join(dir, "triage.json"), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "trivial": {');
    expect(text).toContain("one line");
    const written = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(written)).toEqual([
      "single_goal",
      "code_related",
      "core_is_decision",
      "scope_within_request",
      "multiple_repos",
      "trivial",
      "blocking_unknowns",
      "class",
      "rule_version",
    ]);
  });

  it("a parse error exits 1, prints the parser errors, file unchanged", async () => {
    const dir = makeSpecDir("{ not json");
    const before = fs.readFileSync(path.join(dir, "triage.json"));
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("invalid-json");
    expect(fs.readFileSync(path.join(dir, "triage.json"))).toEqual(before);
  });

  it("a field the format rejects exits 1 and leaves the file unchanged", async () => {
    const dir = makeSpecDir(
      discovererDoc({ code_related: { value: "maybe", evidence: "x" } }),
    );
    const before = fs.readFileSync(path.join(dir, "triage.json"));
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("invalid-value");
    expect(fs.readFileSync(path.join(dir, "triage.json"))).toEqual(before);
  });

  it("a missing triage.json is a named error that exits 2", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-triage-"));
    tmpRoots.push(dir);
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(2);
    expect(run.stderr.trim()).toBe(`triage: no triage.json in ${dir}`);
  });

  it("a directory named triage.json is a named read error and stays there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-triage-"));
    tmpRoots.push(dir);
    const file = path.join(dir, "triage.json");
    fs.mkdirSync(file);
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(2);
    expect(run.stderr.trim()).toBe(`triage: cannot read ${file}: EISDIR`);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  describe("input decoding and size", () => {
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

    async function runOn(bytes: Buffer): Promise<{
      run: CliRun;
      same: boolean;
      listing: string[];
    }> {
      const dir = makeSpecDir("");
      const file = path.join(dir, "triage.json");
      fs.writeFileSync(file, bytes);
      const run = await runCli(["triage", dir]);
      return {
        run,
        same: fs.readFileSync(file).equals(bytes),
        listing: fs.readdirSync(dir),
      };
    }

    it("invalid UTF-8 inside a string exits 2, names the reason and leaves the bytes alone", async () => {
      const { head, tail } = docAround();
      const { run, same, listing } = await runOn(
        Buffer.concat([head, Buffer.from([0xff]), tail]),
      );
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("is not valid UTF-8");
      expect(same).toBe(true);
      expect(listing).toEqual(["triage.json"]);
    });

    it("invalid UTF-8 outside a string exits 2, not 1, and leaves the bytes alone", async () => {
      const { head, tail } = docAround();
      const { run, same } = await runOn(
        Buffer.concat([Buffer.from([0xff]), head, Buffer.from("x"), tail]),
      );
      expect(run.code).toBe(2);
      expect(run.stderr).toContain("is not valid UTF-8");
      expect(run.stderr).not.toContain("invalid-json");
      expect(same).toBe(true);
    });

    it("a file over 4 MiB exits 2, names the limit and leaves the bytes alone", async () => {
      const dir = makeSpecDir("{}");
      const file = path.join(dir, "triage.json");
      fs.truncateSync(file, 4 * 1024 * 1024 + 1);
      const before = fs.readFileSync(file);
      const run = await runCli(["triage", dir]);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain("bytes, the limit is 4194304");
      expect(fs.readFileSync(file).equals(before)).toBe(true);
    });

    it("more than 1,048,576 characters but under 4 MiB exits 1 as a format error", async () => {
      const { head, tail } = docAround();
      const { run, same } = await runOn(
        Buffer.concat([head, Buffer.from("y".repeat(1_048_577)), tail]),
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("input-too-large");
      expect(same).toBe(true);
    });

    it("a UTF-8 byte order mark exits 1 as not JSON and leaves the bytes alone", async () => {
      const { head, tail } = docAround();
      const { run, same } = await runOn(
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          head,
          Buffer.from("x"),
          tail,
        ]),
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("invalid-json");
      expect(same).toBe(true);
    });
  });

  it("a symlinked triage.json is refused with a named error and the target is untouched", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-triage-"));
    tmpRoots.push(dir);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-triage-"));
    tmpRoots.push(outside);
    const target = path.join(outside, "real-triage.json");
    fs.writeFileSync(target, JSON.stringify(discovererDoc(), null, 2));
    const before = fs.readFileSync(target);
    fs.symlinkSync(target, path.join(dir, "triage.json"));
    const run = await runCli(["triage", dir]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("is a symlink, refusing to read it");
    expect(fs.readFileSync(target)).toEqual(before);
    expect(fs.lstatSync(path.join(dir, "triage.json")).isSymbolicLink()).toBe(
      true,
    );
  });

  it("a spec directory that is a link is refused in every spelling and the target is untouched", async () => {
    const real = makeSpecDir(discovererDoc());
    const file = path.join(real, "triage.json");
    const before = fs.readFileSync(file);
    const holder = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-triage-"));
    tmpRoots.push(holder);
    const link = path.join(holder, "spec-link");
    fs.symlinkSync(real, link);
    for (const suffix of ["", "/", "/."]) {
      const run = await runCli(["triage", `${link}${suffix}`]);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain("is a symlink, refusing to read it");
      expect(fs.readFileSync(file)).toEqual(before);
    }
  });

  it("a read-only triage.json is a named write error with the bytes unchanged", async () => {
    const dir = makeSpecDir(discovererDoc());
    const file = path.join(dir, "triage.json");
    const before = fs.readFileSync(file);
    fs.chmodSync(file, 0o444);
    try {
      const run = await runCli(["triage", dir]);
      expect(run.code).toBe(2);
      expect(run.stderr.trim()).toBe(`triage: cannot write ${file}: EACCES`);
      expect(fs.readFileSync(file)).toEqual(before);
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });

  it("a read-only spec directory is a named write error with the bytes unchanged", async () => {
    const dir = makeSpecDir(discovererDoc());
    const file = path.join(dir, "triage.json");
    const before = fs.readFileSync(file);
    fs.chmodSync(dir, 0o555);
    try {
      const run = await runCli(["triage", dir]);
      expect(run.code).toBe(2);
      expect(run.stderr.trim()).toBe(`triage: cannot write ${file}: EACCES`);
      expect(fs.readFileSync(file)).toEqual(before);
      expect(fs.readdirSync(dir)).toEqual(["triage.json"]);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it("the report profile follows the class", async () => {
    for (const [doc, profile] of [
      [discovererDoc({ trivial: { value: "yes", evidence: "e" } }), "light"],
      [discovererDoc(), "full"],
      [
        discovererDoc({ core_is_decision: { value: "yes", evidence: "e" } }),
        null,
      ],
    ] as [Record<string, unknown>, string | null][]) {
      const dir = makeSpecDir(doc);
      const run = await runCli(["triage", dir]);
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout).profile, JSON.stringify(doc)).toBe(profile);
    }
  });

  it("requires the <spec-dir> argument, a usage error that exits 2", async () => {
    const run = await runCli(["triage"]);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("missing required argument");
  });

  it("an unknown option and an extra argument are usage errors that exit 2", async () => {
    const dir = makeSpecDir(discovererDoc());
    const before = fs.readFileSync(path.join(dir, "triage.json"));
    const unknown = await runCli(["triage", dir, "--nope"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toContain("unknown option");
    const extra = await runCli(["triage", dir, dir]);
    expect(extra.code).toBe(2);
    expect(extra.stdout).toBe("");
    expect(fs.readFileSync(path.join(dir, "triage.json"))).toEqual(before);
  });

  it("--help exits 0", async () => {
    const run = await runCli(["triage", "--help"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("<spec-dir>");
  });
});
