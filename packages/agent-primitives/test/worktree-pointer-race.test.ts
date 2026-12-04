import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writePointer } from "../src/worktree/create.js";

const posix = process.platform !== "win32";
const maybe = posix ? describe : describe.skip;

const roots: string[] = [];
function temp(): string {
  const d = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pointer-race-")),
  );
  roots.push(d);
  return d;
}
afterEach(() => {
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A git work tree that ignores `.ai/run`, as the pointer requires. */
function worktree(): string {
  const dir = temp();
  execFileSync("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".ai/run\n");
  return dir;
}

maybe("writePointer: no write through a planted link", () => {
  it("writes the pointer with mode 0600 whatever the umask", () => {
    for (const umask of [0o022, 0o000]) {
      const wt = worktree();
      const before = process.umask(umask);
      let result: ReturnType<typeof writePointer>;
      try {
        result = writePointer(wt, "/runs/one");
      } finally {
        process.umask(before);
      }
      expect(result).toEqual({
        status: "written",
        path: path.join(wt, ".ai", "run"),
        target: "/runs/one",
      });
      expect(fs.readFileSync(path.join(wt, ".ai", "run"), "utf8")).toBe(
        "/runs/one\n",
      );
      expect(fs.lstatSync(path.join(wt, ".ai", "run")).mode & 0o777).toBe(
        0o600,
      );
    }
  });

  it("writes the pointer with mode 0600 under a umask that would leave it 0400", () => {
    const wt = worktree();
    fs.mkdirSync(path.join(wt, ".ai"), { mode: 0o700 });
    const before = process.umask(0o277);
    let result: ReturnType<typeof writePointer>;
    try {
      result = writePointer(wt, "/runs/one");
    } finally {
      process.umask(before);
    }
    expect(result.status).toBe("written");
    expect(fs.lstatSync(path.join(wt, ".ai", "run")).mode & 0o777).toBe(0o600);
  });

  it("creates the pointer private from the first system call, not only after a chmod", () => {
    const wt = worktree();
    const spy = vi.spyOn(fs, "openSync");
    try {
      writePointer(wt, "/runs/one");
      const opened = spy.mock.calls.filter(([p]) =>
        String(p).endsWith(path.join(".ai", "run")),
      );
      expect(opened).toHaveLength(1);
      expect(opened[0]?.[2]).toBe(0o600);
    } finally {
      spy.mockRestore();
    }
  });

  it("writes into an existing real .ai directory", () => {
    const wt = worktree();
    fs.mkdirSync(path.join(wt, ".ai"));
    expect(writePointer(wt, "/runs/one").status).toBe("written");
  });

  it("refuses a .ai that is swapped for a link after the first look, and writes nothing outside", () => {
    const wt = worktree();
    const outside = temp();
    const result = writePointer(wt, "/runs/one", {
      afterPrecheck: () => fs.symlinkSync(outside, path.join(wt, ".ai")),
    });
    expect(result.status).toBe("skipped");
    if (result.status !== "skipped") return;
    expect(result.reason).toContain(".ai");
    expect(result.reason).toContain("symbolic link");
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("refuses a .ai that turns into a link between the second look and the real-path check", () => {
    const wt = worktree();
    const outside = temp();
    const result = writePointer(wt, "/runs/one", {
      afterRecheck: () => {
        fs.rmSync(path.join(wt, ".ai"), { recursive: true });
        fs.symlinkSync(outside, path.join(wt, ".ai"));
      },
    });
    expect(result.status).toBe("skipped");
    if (result.status !== "skipped") return;
    expect(result.reason).toContain("resolves outside the new worktree");
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("does not follow a link planted at the pointer itself after the checks", () => {
    const wt = worktree();
    const outside = temp();
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "untouched\n");
    const result = writePointer(wt, "/runs/one", {
      afterRecheck: () => fs.symlinkSync(victim, path.join(wt, ".ai", "run")),
    });
    expect(result.status).toBe("skipped");
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched\n");
  });

  it("does not write through a hard link planted at the pointer after the checks", () => {
    const wt = worktree();
    const outside = temp();
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "untouched-content-long-enough\n", {
      mode: 0o644,
    });
    const result = writePointer(wt, "/runs/one", {
      afterRecheck: () => fs.linkSync(victim, path.join(wt, ".ai", "run")),
    });
    expect(result.status).toBe("skipped");
    expect(fs.readFileSync(victim, "utf8")).toBe(
      "untouched-content-long-enough\n",
    );
    expect(fs.statSync(victim).mode & 0o777).toBe(0o644);
  });

  it("does not overwrite a regular file planted at the pointer after the checks", () => {
    const wt = worktree();
    const result = writePointer(wt, "/runs/one", {
      afterRecheck: () =>
        fs.writeFileSync(path.join(wt, ".ai", "run"), "planted-content\n", {
          mode: 0o644,
        }),
    });
    expect(result.status).toBe("skipped");
    expect(fs.readFileSync(path.join(wt, ".ai", "run"), "utf8")).toBe(
      "planted-content\n",
    );
    expect(fs.lstatSync(path.join(wt, ".ai", "run")).mode & 0o777).toBe(0o644);
  });

  it("skips as before when .ai is already a link or .ai/run already exists", () => {
    const wt = worktree();
    const outside = temp();
    fs.symlinkSync(outside, path.join(wt, ".ai"));
    const linked = writePointer(wt, "/runs/one");
    expect(linked.status).toBe("skipped");
    expect(fs.readdirSync(outside)).toEqual([]);

    const wt2 = worktree();
    fs.mkdirSync(path.join(wt2, ".ai"));
    fs.writeFileSync(path.join(wt2, ".ai", "run"), "old\n");
    const existing = writePointer(wt2, "/runs/one");
    expect(existing.status).toBe("skipped");
    expect(fs.readFileSync(path.join(wt2, ".ai", "run"), "utf8")).toBe("old\n");
  });
});
