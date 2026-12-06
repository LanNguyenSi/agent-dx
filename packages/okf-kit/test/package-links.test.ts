import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PKG_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** The markdown files the published package ships and links between. */
function shippedMarkdown(): string[] {
  const docs = fs
    .readdirSync(path.join(PKG_ROOT, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => path.join(PKG_ROOT, "docs", name));
  return [path.join(PKG_ROOT, "README.md"), ...docs];
}

/** Link targets of a markdown text: inline `](target)` and `[ref]: target`, outside code. */
function linkTargets(markdown: string): string[] {
  const withoutFences = markdown.replace(
    /^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm,
    "",
  );
  const withoutCode = withoutFences.replace(/`[^`\n]*`/g, "");
  const targets: string[] = [];
  for (const match of withoutCode.matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
    targets.push(match[1]);
  }
  for (const match of withoutCode.matchAll(/^\s*\[[^\]]+\]:\s*<?(\S+)/gm)) {
    targets.push(match[1]);
  }
  return targets;
}

const isRelative = (target: string): boolean =>
  !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("#");

describe("links in the published README and docs", () => {
  it("finds the links it is meant to judge", () => {
    expect(linkTargets("[a](b.md) and `[c](d.md)`\n[r]: e.md\n")).toEqual([
      "b.md",
      "e.md",
    ]);
    const fenced = "```md\n[x](../x.md)\n```\n[y](y.md)\n";
    expect(linkTargets(fenced)).toEqual(["y.md"]);
  });

  it("no relative link leaves the package directory, and each one points at a file that exists", () => {
    const outside: string[] = [];
    const missing: string[] = [];
    let judged = 0;
    for (const file of shippedMarkdown()) {
      for (const target of linkTargets(fs.readFileSync(file, "utf8"))) {
        if (!isRelative(target)) continue;
        judged++;
        const withoutFragment = decodeURI(target.split("#")[0]);
        if (withoutFragment === "") continue;
        const resolved = path.resolve(path.dirname(file), withoutFragment);
        const rel = path.relative(PKG_ROOT, resolved);
        const where = `${path.relative(PKG_ROOT, file)} -> ${target}`;
        if (rel === ".." || rel.startsWith(`..${path.sep}`)) {
          outside.push(where);
        } else if (!fs.existsSync(resolved)) {
          missing.push(where);
        }
      }
    }
    expect(judged).toBeGreaterThan(20);
    expect(outside).toEqual([]);
    expect(missing).toEqual([]);
  });

  it("the README links its own LICENSE file, which the package ships", () => {
    expect(fs.existsSync(path.join(PKG_ROOT, "LICENSE"))).toBe(true);
    const readme = fs.readFileSync(path.join(PKG_ROOT, "README.md"), "utf8");
    expect(linkTargets(readme)).toContain("./LICENSE");
  });
});
