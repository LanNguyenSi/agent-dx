/**
 * Helpers for the `init` suites: temporary directories, the packaged assets
 * and a listing of a tree that tells a file from a link.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import { parse as parseYaml } from "yaml";

export const PKG_DIR = fileURLToPath(new URL("../../", import.meta.url));
export const ASSETS = path.join(PKG_DIR, "assets");

const made: string[] = [];

/** A fresh directory below the system temp directory, removed after the test. */
export function scratch(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "sg-init-")),
  );
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) {
    // the permission tests leave directories nobody may enter
    try {
      execFileSync("chmod", ["-R", "u+rwx", dir]);
    } catch {
      // nothing to loosen
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export const HARNESSES = ["claude", "codex", "opencode"] as const;
export type Harness = (typeof HARNESSES)[number];

export function assetText(rel: string): string {
  return fs.readFileSync(path.join(ASSETS, rel), "utf8");
}

/** The role names, from the directory itself. */
export function assetRoles(): string[] {
  return fs
    .readdirSync(path.join(ASSETS, "agents"))
    .map((name) => name.replace(/\.md$/, ""))
    .sort();
}

export const READ_ONLY_ROLE = "cold-reader";

/** The paths a harness gets, relative to the target and with `/` as separator. */
export function expectedPaths(harness: Harness): string[] {
  const skill = {
    claude: ".claude/skills/spec-gate/SKILL.md",
    codex: ".agents/skills/spec-gate/SKILL.md",
    opencode: ".opencode/skills/spec-gate/SKILL.md",
  }[harness];
  const dir = {
    claude: ".claude/agents",
    codex: ".codex/agents",
    opencode: ".opencode/agents",
  }[harness];
  const ext = harness === "codex" ? "toml" : "md";
  return [
    skill,
    ...assetRoles().map((role) => `${dir}/spec-gate-${role}.${ext}`),
  ];
}

/** Every entry below `root`, with its kind; a link is listed, never followed. */
export function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      const kind = stat.isSymbolicLink()
        ? "link"
        : stat.isDirectory()
          ? "dir"
          : stat.isFile()
            ? "file"
            : "other";
      out.push(`${kind} ${prefix}${name}`);
      if (kind === "dir") walk(full, `${prefix}${name}/`);
    }
  };
  walk(root, "");
  return out;
}

/** The frontmatter and the text after it of an installed Markdown file. */
export function splitMarkdown(text: string): {
  front: Record<string, unknown>;
  body: string;
} {
  const m = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text);
  if (m === null) throw new Error("no frontmatter");
  return {
    front: parseYaml(m[1] ?? "") as Record<string, unknown>,
    body: m[2] ?? "",
  };
}

/** What an asset role file holds: its name, description and body. */
export function assetRole(role: string): {
  description: string;
  body: string;
} {
  const text = assetText(`agents/${role}.md`);
  const m = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(text);
  if (m === null) throw new Error("no frontmatter");
  const front = parseYaml(m[1] ?? "") as { description: string };
  return { description: front.description, body: m[2] ?? "" };
}

/**
 * A reader for the TOML this installer writes: one `key = "basic string"` per
 * line, or `key = "..."` with escapes decoded. It knows nothing else, so a
 * line that is not of that shape fails the test.
 */
export function readToml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  if (lines.pop() !== "") throw new Error("no trailing newline");
  for (const line of lines) {
    const m = /^([a-z_]+) = "((?:[^"\\\n]|\\.)*)"$/.exec(line);
    if (m === null) throw new Error(`not a key and a basic string: ${line}`);
    const raw = m[2] ?? "";
    let value = "";
    for (let i = 0; i < raw.length; i += 1) {
      const c = raw[i]!;
      if (c !== "\\") {
        value += c;
        continue;
      }
      const e = raw[i + 1]!;
      i += 1;
      const simple: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        b: "\b",
        t: "\t",
        n: "\n",
        f: "\f",
        r: "\r",
      };
      if (e in simple) value += simple[e]!;
      else if (e === "u") {
        value += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
        i += 4;
      } else throw new Error(`unknown escape \\${e}`);
    }
    if (m[1]! in out) throw new Error(`key twice: ${m[1]}`);
    out[m[1]!] = value;
  }
  return out;
}
