import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The README's `hygiene` example prints a `"version"` field that must be
 * the package's own version: the CHANGELOG claims the example "shows the
 * current version", and a stale number there is a defect that was already
 * fixed once. Reads README.md and package.json from disk (never a fixture)
 * and fails when the example's version is not the package version. New
 * file: `readme-conformance.test.ts` pins docs/probe.md's refusal-reason
 * table and `readme-code-spacing.test.ts` pins inline-code spacing; neither
 * reads package.json, so neither catches a stale example version.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const README_PATH = path.join(__dirname, "..", "README.md");
const PKG_PATH = path.join(__dirname, "..", "package.json");

/** Every ```json fenced block body in `text`, in document order. */
function jsonFences(text: string): string[] {
  const lines = text.split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (/^\s*```json\s*$/.test(lines[i])) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      blocks.push(body.join("\n"));
    }
    i++;
  }
  return blocks;
}

interface EnvelopeLike {
  command?: unknown;
  version?: unknown;
}

/** The parsed ```json envelopes in the README that are a `hygiene` result. */
function hygieneExamples(text: string): EnvelopeLike[] {
  return jsonFences(text)
    .map((body) => {
      try {
        return JSON.parse(body) as EnvelopeLike;
      } catch {
        return null;
      }
    })
    .filter((o): o is EnvelopeLike => o !== null && o.command === "hygiene");
}

describe("README hygiene JSON example reports the package version", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8")) as {
    version: string;
  };
  const examples = hygieneExamples(readme);

  it("appears exactly once in README.md", () => {
    expect(examples).toHaveLength(1);
  });

  it("its version equals the version in package.json", () => {
    expect(examples).toHaveLength(1);
    expect(examples[0]?.version).toBe(pkg.version);
  });
});
