import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseBindings,
  parseBindingsLog,
  sha256Tag,
} from "../../src/formats/index.js";
import {
  bindSpecDir,
  bindStatusProblem,
  serializeBindings,
} from "../../src/state/index.js";
import { lintSpecDir } from "../../src/lint/index.js";
import { runCli } from "../lint/helpers.js";
import {
  BIND_BINDINGS,
  bindOk,
  commitSpec,
  draftRepo,
  lintGit,
  proposedRepo,
  readSpec,
  regather,
  writeSpec,
} from "./helpers.js";

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (fs.statSync(file).isFile()) out[name] = fs.readFileSync(file, "utf8");
  }
  return out;
}

describe("bindStatusProblem", () => {
  it("follows the binding status the kind needs at proposed", () => {
    // red-first: new may move on to existing, never back
    expect(bindStatusProblem("red-first", "new", "new")).toBeNull();
    expect(bindStatusProblem("red-first", "new", "existing")).toBeNull();
    expect(bindStatusProblem("red-first", "existing", "existing")).toBeNull();
    expect(bindStatusProblem("red-first", "existing", "new")).toMatch(
      /never back/,
    );
    // stays-green: existing only
    expect(bindStatusProblem("stays-green", "existing", "existing")).toBeNull();
    expect(bindStatusProblem("stays-green", "existing", "new")).toMatch(
      /needs binding status existing/,
    );
    // any: either way
    for (const [a, b] of [
      ["new", "existing"],
      ["existing", "new"],
    ] as const) {
      expect(bindStatusProblem("measurement", a, b)).toBeNull();
    }
    // manual: no binding at all
    expect(bindStatusProblem("manual", "new", "new")).toMatch(
      /takes no binding/,
    );
  });
});

describe("serializeBindings", () => {
  it("writes a file that parses back to the same bindings, in key order", () => {
    const bindings = {
      "TP-2": { status: "existing" as const, fixtures: [] },
      "TP-1": {
        status: "new" as const,
        selector: "a: b # not a comment",
        file: "test/x.test.ts",
        fixtures: ["test/f.json"],
        notes: "yes",
      },
    };
    const text = serializeBindings(bindings);
    const parsed = parseBindings(text);
    expect(parsed.ok && parsed.value).toEqual(bindings);
    expect(Object.keys(parsed.ok ? parsed.value : {})).toEqual([
      "TP-2",
      "TP-1",
    ]);
    expect(text).not.toContain("fixtures: []");
  });
});

describe("spec-gate bind", { timeout: 60_000 }, () => {
  it("appends one bind entry with the full binding and rewrites bindings.yaml; the lint at HEAD then passes", async () => {
    const { repo } = await proposedRepo();
    const before = readSpec(repo, "bindings.log");
    const result = bindSpecDir(repo.spec, "TP-2", {
      status: "existing",
      selector: "login still works",
      file: "test/login.test.ts",
      fixtures: ["test/users.json"],
    });
    expect(result).toEqual({ ok: true, tp: "TP-2", seq: 2 });
    const log = readSpec(repo, "bindings.log");
    expect(log.startsWith(before)).toBe(true);
    const parsed = parseBindingsLog(log);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.binds).toEqual([
        {
          seq: 2,
          kind: "bind",
          tp: "TP-2",
          binding: {
            status: "existing",
            selector: "login still works",
            file: "test/login.test.ts",
            fixtures: ["test/users.json"],
          },
          prev: sha256Tag(before.trimEnd()),
        },
      ]);
    }
    const bindings = parseBindings(readSpec(repo, "bindings.yaml"));
    expect(bindings.ok && bindings.value).toEqual({
      "TP-1": {
        status: "new",
        selector: "rejects old token",
        file: "test/auth.test.ts",
        fixtures: [],
      },
      "TP-2": {
        status: "existing",
        selector: "login still works",
        file: "test/login.test.ts",
        fixtures: ["test/users.json"],
      },
    });
    await commitSpec(repo, "bind");
    // The baseline envelope of TP-2 still carries the old selector: the row
    // is stale and unproven, errors now that the spec is proposed, until the
    // baseline is gathered again for the new selector.
    expect(
      lintGit(repo).errors.map((f) => [f.rule, f.id, f.code ?? null]),
    ).toEqual([
      ["stale-evidence", "TP-2", "selector-mismatch"],
      ["unproven", "TP-2", null],
    ]);
    regather(repo, "TP-2", "login still works");
    await commitSpec(repo, "baseline gathered again");
    expect(lintGit(repo).errors).toEqual([]);
  });

  it("refuses a TP ID that is not a test-plan row, and one without a binding (no new or renamed ID)", async () => {
    const { repo } = await proposedRepo();
    const before = snapshot(repo.spec);
    for (const [tp, message] of [
      ["TP-9", /"TP-9" is not a row of testplan\.yaml/],
      ["TP-3", /TP-3 has no binding in bindings\.yaml/],
      ["AC-1", /"AC-1" is not a row of testplan\.yaml/],
    ] as const) {
      const result = bindSpecDir(repo.spec, tp, { status: "existing" });
      expect(result.ok, tp).toBe(false);
      if (!result.ok) expect(result.message).toMatch(message);
    }
    expect(snapshot(repo.spec)).toEqual(before);
  });

  it("refuses a spec that is not proposed", async () => {
    const { repo } = await draftRepo();
    const before = snapshot(repo.spec);
    const result = bindSpecDir(repo.spec, "TP-1", { status: "new" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/the status is draft/);
    expect(snapshot(repo.spec)).toEqual(before);
  });

  it("refuses a binding the bindings parser refuses", async () => {
    const { repo } = await proposedRepo();
    const before = snapshot(repo.spec);
    for (const request of [
      { status: "maybe" },
      { status: "new", selector: "-x" },
      { status: "new", file: "../outside" },
      { status: "new", fixtures: ["/abs"] },
      { status: "new", selector: "" },
    ]) {
      const result = bindSpecDir(repo.spec, "TP-1", request);
      expect(result.ok, JSON.stringify(request)).toBe(false);
      if (!result.ok)
        expect(result.message).toMatch(/the new binding is not valid/);
    }
    expect(snapshot(repo.spec)).toEqual(before);
  });

  it("refuses a status the row's kind does not allow, and allows red-first new to existing", async () => {
    const { repo } = await proposedRepo();
    const before = snapshot(repo.spec);
    const stays = bindSpecDir(repo.spec, "TP-2", { status: "new" });
    expect(stays.ok).toBe(false);
    if (!stays.ok)
      expect(stays.message).toMatch(
        /TP-2: kind stays-green needs binding status existing/,
      );
    expect(snapshot(repo.spec)).toEqual(before);

    expect(bindSpecDir(repo.spec, "TP-1", { status: "existing" }).ok).toBe(
      true,
    );
    const afterForward = snapshot(repo.spec);
    const back = bindSpecDir(repo.spec, "TP-1", { status: "new" });
    expect(back.ok).toBe(false);
    if (!back.ok) expect(back.message).toMatch(/never back/);
    expect(snapshot(repo.spec)).toEqual(afterForward);
  });

  it("refuses a missing or broken bindings.log", async () => {
    const { repo } = await proposedRepo();
    const log = readSpec(repo, "bindings.log");
    writeSpec(repo, "bindings.log", log.replace('"seq":1', '"seq":2'));
    const broken = bindSpecDir(repo.spec, "TP-1", { status: "new" });
    expect(broken.ok).toBe(false);
    if (!broken.ok)
      expect(broken.message).toMatch(/bindings\.log does not parse \(log-seq/);
    fs.rmSync(path.join(repo.spec, "bindings.log"));
    const missing = bindSpecDir(repo.spec, "TP-1", { status: "new" });
    expect(missing.ok).toBe(false);
    if (!missing.ok)
      expect(missing.message).toMatch(/bindings\.log does not exist/);
    expect(readSpec(repo, "bindings.yaml")).not.toContain("fixtures");
  });

  it("refuses a spec directory that is a symlink", async () => {
    const { repo } = await proposedRepo();
    const link = path.join(repo.dir, "specs", "link");
    fs.symlinkSync("s1", link);
    const result = bindSpecDir(link, "TP-1", { status: "new" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/is a symlink/);
  });

  it("writes bindings.log before bindings.yaml: a failing second write leaves the log one entry ahead", async () => {
    const { repo } = await proposedRepo();
    const yaml = path.join(repo.spec, "bindings.yaml");
    const before = readSpec(repo, "bindings.yaml");
    fs.chmodSync(yaml, 0o444);
    try {
      const result = bindSpecDir(repo.spec, "TP-1", {
        status: "new",
        selector: "second name",
      });
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.message).toMatch(
          /already holds the entry, run the same bind again/,
        );
      const log = parseBindingsLog(readSpec(repo, "bindings.log"));
      expect(log.ok && log.value.binds.map((b) => b.binding.selector)).toEqual([
        "second name",
      ]);
      expect(readSpec(repo, "bindings.yaml")).toBe(before);
    } finally {
      fs.chmodSync(yaml, 0o644);
    }
    // running the same bind again repairs the state
    bindOk(repo, "TP-1", { status: "new", selector: "second name" });
    await commitSpec(repo, "repaired");
    expect(lintGit(repo).errors).toEqual([]);
  });

  it("binding-status takes a red-first row at existing only when bindings.log holds a bind entry for it", async () => {
    const { repo } = await proposedRepo();
    const statusErrors = () => {
      const result = lintSpecDir(repo.spec, {});
      if (!result.ok) throw new Error(result.message);
      return result.report.errors.filter((f) => f.rule === "binding-status");
    };
    expect(statusErrors()).toEqual([]);
    // a hand edit to existing, with no bind entry: an error
    writeSpec(
      repo,
      "bindings.yaml",
      readSpec(repo, "bindings.yaml").replace(
        "TP-1:\n  status: new",
        "TP-1:\n  status: existing",
      ),
    );
    expect(statusErrors().map((f) => f.id)).toEqual(["TP-1"]);
    writeSpec(repo, "bindings.yaml", BIND_BINDINGS);
    // through bind: accepted
    bindOk(repo, "TP-1", { status: "existing", selector: "rejects old token" });
    expect(statusErrors()).toEqual([]);
    // an entry for another row does not count for TP-1, and a broken log none
    const log = readSpec(repo, "bindings.log");
    writeSpec(repo, "bindings.log", log.replace('"tp":"TP-1"', '"tp":"TP-2"'));
    expect(statusErrors().map((f) => f.id)).toEqual(["TP-1"]);
    writeSpec(repo, "bindings.log", log.replace('"seq":2', '"seq":3'));
    expect(statusErrors().map((f) => f.id)).toEqual(["TP-1"]);
  });

  it("the CLI: exit 0 when written, 2 on a refusal or a usage error", async () => {
    const { repo } = await proposedRepo();
    const ok = await runCli([
      "bind",
      repo.spec,
      "TP-1",
      "--status",
      "new",
      "--selector",
      "rejects a stale token",
      "--fixtures",
      "a.json",
      "--fixtures",
      "b.json",
      "--notes",
      "renamed",
    ]);
    expect(ok).toEqual({
      code: 0,
      stdout: "bound TP-1 (entry 2)\n",
      stderr: "",
    });
    const bindings = parseBindings(readSpec(repo, "bindings.yaml"));
    expect(bindings.ok && bindings.value["TP-1"]).toEqual({
      status: "new",
      selector: "rejects a stale token",
      // the bind does not give --file, so the row keeps the file it has
      file: "test/auth.test.ts",
      fixtures: ["a.json", "b.json"],
      notes: "renamed",
    });
    const refused = await runCli([
      "bind",
      repo.spec,
      "TP-9",
      "--status",
      "new",
    ]);
    expect(refused.code).toBe(2);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toMatch(/^spec-gate: bind: "TP-9" is not a row/);
    const usage = await runCli(["bind", repo.spec, "TP-1"]);
    expect(usage.code).toBe(2);
    expect(usage.stdout).toBe("");
  });
});

// A proposed spec whose red-first row TP-1 carries all four optional binding
// fields, so keep, replace and clear can be seen on each of them through the
// CLI. TP-2 stays as the stays-green row with its baseline.
const FULL_BINDINGS =
  "TP-1:\n  status: new\n  selector: rejects old token\n  file: test/auth.test.ts\n  fixtures: [test/f1.json, test/f2.json]\n  notes: keep me\n" +
  "TP-2:\n  status: existing\n  selector: login works\n";
const NO_NOTES_BINDINGS =
  "TP-1:\n  status: new\n  selector: rejects old token\n  file: test/auth.test.ts\n  fixtures: [test/f1.json, test/f2.json]\n" +
  "TP-2:\n  status: existing\n  selector: login works\n";
// The whole binding of TP-1 once every field is kept: a status-only bind.
const FULL_TP1 = {
  status: "new",
  selector: "rejects old token",
  file: "test/auth.test.ts",
  fixtures: ["test/f1.json", "test/f2.json"],
  notes: "keep me",
} as Record<string, unknown>;

describe(
  "spec-gate bind keeps, replaces and clears fields",
  { timeout: 120_000 },
  () => {
    // One row per input combination; `expect` is the whole TP-1 binding that
    // bindings.yaml and the appended log entry must both hold afterwards.
    const cases: {
      name: string;
      bindings?: string;
      args: string[];
      expect: Record<string, unknown>;
    }[] = [
      {
        name: "status only keeps all four fields",
        args: ["--status", "new"],
        expect: { ...FULL_TP1 },
      },
      {
        name: "--selector replaces only the selector",
        args: ["--status", "new", "--selector", "rejects a fresh token"],
        expect: { ...FULL_TP1, selector: "rejects a fresh token" },
      },
      {
        name: "--file replaces only the file",
        args: ["--status", "new", "--file", "test/new.test.ts"],
        expect: { ...FULL_TP1, file: "test/new.test.ts" },
      },
      {
        name: "--fixtures replaces the whole list, not appended",
        args: ["--status", "new", "--fixtures", "test/g.json"],
        expect: { ...FULL_TP1, fixtures: ["test/g.json"] },
      },
      {
        name: "--notes replaces only the notes",
        args: ["--status", "new", "--notes", "a new note"],
        expect: { ...FULL_TP1, notes: "a new note" },
      },
      {
        name: "--clear selector drops the selector, keeps the rest",
        args: ["--status", "new", "--clear", "selector"],
        expect: {
          status: "new",
          file: FULL_TP1["file"],
          fixtures: FULL_TP1["fixtures"],
          notes: FULL_TP1["notes"],
        },
      },
      {
        name: "--clear file drops the file, keeps the rest",
        args: ["--status", "new", "--clear", "file"],
        expect: {
          status: "new",
          selector: FULL_TP1["selector"],
          fixtures: FULL_TP1["fixtures"],
          notes: FULL_TP1["notes"],
        },
      },
      {
        name: "--clear fixtures empties the list, keeps the rest",
        args: ["--status", "new", "--clear", "fixtures"],
        expect: {
          status: "new",
          selector: FULL_TP1["selector"],
          file: FULL_TP1["file"],
          fixtures: [],
          notes: FULL_TP1["notes"],
        },
      },
      {
        name: "--clear notes drops the notes, keeps the rest",
        args: ["--status", "new", "--clear", "notes"],
        expect: {
          status: "new",
          selector: FULL_TP1["selector"],
          file: FULL_TP1["file"],
          fixtures: FULL_TP1["fixtures"],
        },
      },
      {
        name: "--clear of a field the row does not have, or twice, is not an error",
        bindings: NO_NOTES_BINDINGS,
        args: ["--status", "new", "--clear", "notes", "--clear", "notes"],
        expect: {
          status: "new",
          selector: FULL_TP1["selector"],
          file: FULL_TP1["file"],
          fixtures: FULL_TP1["fixtures"],
        },
      },
    ];

    it("keeps a field it is not given, replaces one it gives, clears one with --clear", async () => {
      const { repo } = await proposedRepo({ "bindings.yaml": FULL_BINDINGS });
      for (const c of cases) {
        writeSpec(repo, "bindings.yaml", c.bindings ?? FULL_BINDINGS);
        const run = await runCli(["bind", repo.spec, "TP-1", ...c.args]);
        expect(run.code, c.name).toBe(0);
        expect(run.stderr, c.name).toBe("");
        expect(run.stdout, c.name).toMatch(/^bound TP-1 \(entry \d+\)\n$/);
        const parsed = parseBindings(readSpec(repo, "bindings.yaml"));
        expect(parsed.ok, c.name).toBe(true);
        if (parsed.ok) expect(parsed.value["TP-1"], c.name).toEqual(c.expect);
        const log = parseBindingsLog(readSpec(repo, "bindings.log"));
        expect(log.ok, c.name).toBe(true);
        if (log.ok) {
          const last = log.value.binds[log.value.binds.length - 1]!;
          expect(last.tp, c.name).toBe("TP-1");
          expect(last.binding, c.name).toEqual(c.expect);
        }
      }
    });

    it("refuses an unknown --clear value and a --clear of a field that is also given, writing nothing", async () => {
      const { repo } = await proposedRepo({ "bindings.yaml": FULL_BINDINGS });
      const refusals: { name: string; args: string[]; message: RegExp }[] = [
        {
          name: "unknown --clear value names the field",
          args: ["--clear", "bogus"],
          message: /--clear "bogus" is not a clearable field/,
        },
        {
          name: "--clear selector with --selector is refused",
          args: ["--clear", "selector", "--selector", "a valid selector"],
          message: /--clear selector and --selector cannot be given together/,
        },
        {
          name: "--clear file with --file is refused",
          args: ["--clear", "file", "--file", "test/x.test.ts"],
          message: /--clear file and --file cannot be given together/,
        },
        {
          name: "--clear fixtures with --fixtures is refused",
          args: ["--clear", "fixtures", "--fixtures", "test/g.json"],
          message: /--clear fixtures and --fixtures cannot be given together/,
        },
        {
          name: "--clear notes with --notes is refused",
          args: ["--clear", "notes", "--notes", "a new note"],
          message: /--clear notes and --notes cannot be given together/,
        },
        {
          name: "an empty --selector stays refused",
          args: ["--selector", ""],
          message: /the new binding is not valid/,
        },
      ];
      for (const c of refusals) {
        const before = snapshot(repo.spec);
        const run = await runCli([
          "bind",
          repo.spec,
          "TP-1",
          "--status",
          "new",
          ...c.args,
        ]);
        expect(run.code, c.name).toBe(2);
        expect(run.stdout, c.name).toBe("");
        expect(run.stderr, c.name).toMatch(c.message);
        expect(snapshot(repo.spec), c.name).toEqual(before);
      }
    });

    it("keeps the four fields a status-only bind does not give in both files, and the committed lint stays clean", async () => {
      const { repo } = await proposedRepo({ "bindings.yaml": FULL_BINDINGS });
      const run = await runCli(["bind", repo.spec, "TP-1", "--status", "new"]);
      expect(run).toEqual({
        code: 0,
        stdout: "bound TP-1 (entry 2)\n",
        stderr: "",
      });
      const parsed = parseBindings(readSpec(repo, "bindings.yaml"));
      expect(parsed.ok && parsed.value["TP-1"]).toEqual(FULL_TP1);
      const log = parseBindingsLog(readSpec(repo, "bindings.log"));
      expect(log.ok).toBe(true);
      if (log.ok)
        expect(log.value.binds[log.value.binds.length - 1]!.binding).toEqual(
          FULL_TP1,
        );
      await commitSpec(repo, "status-only bind");
      expect(lintGit(repo).errors).toEqual([]);
    });

    it("repairs a bind stopped after the log write, also when it relies on kept and cleared fields", async () => {
      const { repo } = await proposedRepo({ "bindings.yaml": FULL_BINDINGS });
      const yaml = path.join(repo.spec, "bindings.yaml");
      const before = readSpec(repo, "bindings.yaml");
      const rest = { ...FULL_TP1 };
      delete rest["notes"];
      fs.chmodSync(yaml, 0o444);
      try {
        const run = await runCli([
          "bind",
          repo.spec,
          "TP-1",
          "--status",
          "new",
          "--clear",
          "notes",
        ]);
        expect(run.code).toBe(2);
        expect(run.stderr).toMatch(
          /already holds the entry, run the same bind/,
        );
        const mid = parseBindingsLog(readSpec(repo, "bindings.log"));
        expect(mid.ok && mid.value.binds.length).toBe(1);
        if (mid.ok) expect(mid.value.binds[0]!.binding).toEqual(rest);
        expect(readSpec(repo, "bindings.yaml")).toBe(before);
      } finally {
        fs.chmodSync(yaml, 0o644);
      }
      const again = await runCli([
        "bind",
        repo.spec,
        "TP-1",
        "--status",
        "new",
        "--clear",
        "notes",
      ]);
      expect(again).toEqual({
        code: 0,
        stdout: "bound TP-1 (entry 3)\n",
        stderr: "",
      });
      const parsed = parseBindings(readSpec(repo, "bindings.yaml"));
      expect(parsed.ok && parsed.value["TP-1"]).toEqual(rest);
      await commitSpec(repo, "repaired");
      expect(lintGit(repo).errors).toEqual([]);
    });
  },
);
