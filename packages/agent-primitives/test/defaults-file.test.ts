import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULTS_FILE_MAX_BYTES,
  DEFAULTS_FILE_NAME,
  readDefaultsFile,
} from "../src/probe/defaults-file.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-defaults-file-test-"),
  );
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeDefaultsFile(dir: string, contents: string): void {
  fs.writeFileSync(path.join(dir, DEFAULTS_FILE_NAME), contents);
}

describe("readDefaultsFile", () => {
  it("an absent file is not an error: present false, links empty", () => {
    const root = makeTmpDir();
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.present).toBe(false);
    expect(result.links).toEqual([]);
    expect(result.path).toBe(path.join(root, DEFAULTS_FILE_NAME));
  });

  it("reads a valid { link: [...] } file", () => {
    const root = makeTmpDir();
    writeDefaultsFile(
      root,
      JSON.stringify({ link: ["vendor", "docroot/core"] }),
    );
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.present).toBe(true);
    expect(result.links).toEqual(["vendor", "docroot/core"]);
  });

  it("a file with no link key at all reads as present with an empty links list", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({}));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.present).toBe(true);
    expect(result.links).toEqual([]);
  });

  it("refuses an unknown key, naming the path and the key", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({ link: ["vendor"], extra: true }));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain(path.join(root, DEFAULTS_FILE_NAME));
    expect(result.message).toContain('"extra"');
  });

  it("refuses unparsable JSON, naming the path", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, "{ not json");
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain(path.join(root, DEFAULTS_FILE_NAME));
    expect(result.message).toContain("not valid JSON");
  });

  it("refuses a JSON value that is not an object (an array, a string, a number)", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify(["vendor"]));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain("must be a JSON object");
  });

  it("refuses link that is not an array", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({ link: "vendor" }));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain("must be an array of strings");
  });

  it("refuses a link entry carrying a $(...) command substitution or a backtick, naming the entry", () => {
    const root = makeTmpDir();
    writeDefaultsFile(
      root,
      JSON.stringify({ link: ["vendor", "$(rm -rf /)"] }),
    );
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain("link[1]");
    expect(result.message).toMatch(/\$\(/);
  });

  it("refuses a directory at the defaults-file path as not readable", () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, DEFAULTS_FILE_NAME));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_not_readable");
    expect(result.message).toContain("not a regular file");
  });

  it.each([
    { name: "a link to a regular file", make: "file" },
    { name: "a dangling link", make: "dangling" },
  ])(
    "refuses $name at the defaults-file path as a symbolic link",
    ({ make }) => {
      const root = makeTmpDir();
      const link = path.join(root, DEFAULTS_FILE_NAME);
      if (make === "file") {
        const real = path.join(root, "real.json");
        fs.writeFileSync(real, JSON.stringify({ link: ["vendor"] }));
        fs.symlinkSync(real, link);
      } else {
        fs.symlinkSync(path.join(root, "no-such-file.json"), link);
      }
      const result = readDefaultsFile(root);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("defaults_file_not_readable");
      expect(result.message).toContain("symbolic link");
    },
  );

  it("refuses a file over the size cap as not readable", () => {
    const root = makeTmpDir();
    writeDefaultsFile(
      root,
      JSON.stringify({ link: ["x".repeat(DEFAULTS_FILE_MAX_BYTES + 1)] }),
    );
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_not_readable");
    expect(result.message).toContain("cap");
  });

  it("names both known keys in the unknown-key message now that verify is one of them", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({ typoKey: true }));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('only "link" and "verify" are known keys');
  });

  it("reads a valid verify section into checks and order, keeping a valid link list beside it", () => {
    const root = makeTmpDir();
    writeDefaultsFile(
      root,
      JSON.stringify({
        link: ["vendor"],
        verify: {
          checks: { build: "compile", "test:ci": "test_ci" },
          order: ["test:ci"],
        },
      }),
    );
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.links).toEqual(["vendor"]);
    expect(result.verify).toEqual({
      checks: { build: "compile", "test:ci": "test_ci" },
      order: ["test:ci"],
    });
    expect(Object.getPrototypeOf(result.verify?.checks)).toBeNull();
  });

  it("reads a verify section with no order key as an empty order", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({ verify: { checks: { a: "a" } } }));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verify?.order).toEqual([]);
  });

  it("an absent file carries no verify key at all", () => {
    const root = makeTmpDir();
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect("verify" in result).toBe(false);
  });

  it("refuses an empty checks object with its own empty_preset reason", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({ verify: { checks: {} } }));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("empty_preset");
    expect(result.message).toContain('"verify.checks" is empty');
  });

  it("refuses an unknown key inside the verify section, naming the full path (the top level's fail-closed rule, applied to the section)", () => {
    const root = makeTmpDir();
    writeDefaultsFile(
      root,
      JSON.stringify({
        verify: { checks: { b: "compile" }, oder: ["b"] },
      }),
    );
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain(
      'unknown key "verify.oder" (only "checks" and "order" are known)',
    );
  });

  it("an unknown key inside verify is refused even when it is the only key there", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({ verify: { oder: ["b"] } }));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain('unknown key "verify.oder"');
  });

  it("a checks and order section with no key beside it is still accepted (the rule is about unknown keys, not about a minimum)", () => {
    const root = makeTmpDir();
    writeDefaultsFile(
      root,
      JSON.stringify({ verify: { checks: { b: "compile" }, order: ["b"] } }),
    );
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verify).toEqual({ checks: { b: "compile" }, order: ["b"] });
  });

  it("refuses an empty-string script name with its own message, not the leading-character one", () => {
    const root = makeTmpDir();
    writeDefaultsFile(root, JSON.stringify({ verify: { checks: { b: "" } } }));
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain(
      'value for "b" must be a non-empty script name',
    );
    expect(result.message).not.toContain("must start with a letter or a digit");
  });

  it("refuses an invalid verify alongside a valid link, so the whole file (and with it every probe link) is refused", () => {
    const root = makeTmpDir();
    writeDefaultsFile(
      root,
      JSON.stringify({
        link: ["vendor"],
        verify: { checks: { build: "npm i" } },
      }),
    );
    const result = readDefaultsFile(root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("defaults_file_invalid");
    expect(result.message).toContain('value for "build" must match');
  });
});
