// A file of its own: it replaces openSync for the whole module graph, to
// rename a directory between the two opens of an `--out` target, and fstatSync,
// to show one descriptor as a file on another filesystem.
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Called after the open that follows a link (the one without O_CREAT) with the
// descriptor it returned. Besides it and the fstatSync below, everything in
// node:fs is the real module.
const state = vi.hoisted(() => ({
  target: "",
  afterFollow: (_fd: number): void => {},
  onOtherDevice: undefined as number | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      const fd = real.openSync(...args);
      const [path, flags] = args;
      if (
        path === state.target &&
        typeof flags === "number" &&
        !(flags & real.constants.O_CREAT)
      ) {
        state.afterFollow(fd);
      }
      return fd;
    },
    fstatSync: (fd: number) => {
      const stats = real.fstatSync(fd);
      if (fd === state.onOtherDevice) stats.dev += 1;
      return stats;
    },
  };
});

import { runExport } from "../src/commands/export.js";
import { FrictionDb } from "../src/db.js";

let tmp: string;
let dbPath: string;
let dir: string;
let victim: string;
let held: number | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "friction-log-link-swap-"));
  dbPath = join(tmp, "db.sqlite");
  dir = join(tmp, "out");
  mkdirSync(dir);
  victim = join(tmp, "victim.txt");
  writeFileSync(victim, "untouched\n");
  const db = new FrictionDb(dbPath);
  try {
    db.insertFriction({ title: "a", source: "manual" });
  } finally {
    db.close();
  }
});

afterEach(() => {
  state.target = "";
  state.afterFollow = () => {};
  state.onOtherDevice = undefined;
  if (held !== undefined) closeSync(held);
  held = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

function plantLink(name: string): string {
  const out = join(dir, name);
  symlinkSync(victim, out);
  state.target = out;
  return out;
}

// Once the link has been followed, the directory of --out is swapped for a
// link to this process's descriptor directory.
function exportWithSwap(out: string): number | undefined {
  let followed: number | undefined;
  state.afterFollow = (fd) => {
    followed = fd;
    renameSync(dir, `${dir}.orig`);
    symlinkSync("/proc/self/fd", dir);
  };
  expect(() => runExport({ format: "json", out, dbPath })).toThrow(
    `symbolic link ${out}`,
  );
  expect(readFileSync(victim, "utf8")).toBe("untouched\n");
  return followed;
}

describe.runIf(process.platform === "linux")(
  "export --out when its directory is swapped for the descriptor directory",
  () => {
    it("refuses a number whose descriptor holds another file", () => {
      const other = join(tmp, "other.txt");
      writeFileSync(other, "other\n");
      held = openSync(other, "r");

      const followed = exportWithSwap(plantLink(String(held)));

      expect(followed).toBeDefined();
    });

    it("refuses a number whose descriptor holds the same inode number on another filesystem", () => {
      held = openSync(victim, "r");
      state.onOtherDevice = held;

      const followed = exportWithSwap(plantLink(String(held)));

      expect(followed).toBeDefined();
    });

    it("refuses a number that no descriptor holds", () => {
      const followed = exportWithSwap(plantLink("999"));

      expect(followed).toBeDefined();
    });

    it("refuses the number of the descriptor that open itself got", () => {
      let own: number | undefined;
      state.afterFollow = (fd) => {
        own = fd;
      };
      const first = plantLink("first");
      expect(() => runExport({ format: "json", out: first, dbPath })).toThrow(
        "symbolic link",
      );

      const followed = exportWithSwap(plantLink(String(own)));

      expect(followed).toBe(own);
    });

    it("refuses a name that only reads as the number of a descriptor on the target", () => {
      held = openSync(victim, "r");

      const followed = exportWithSwap(plantLink(`${held}.0`));

      expect(followed).toBeDefined();
    });
  },
);
