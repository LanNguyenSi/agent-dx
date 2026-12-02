import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The empty-string test a pattern gets at config load runs under the match
// time bound. No realistic pattern that passes the structural check can run
// long on an empty input, so the bound's answer is stubbed here.
vi.mock("../src/util/bounded-match.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/util/bounded-match.js")>();
  return { ...actual, testStandalone: () => "timeout" as const };
});

import { loadConfig } from "../src/config.js";
import { MATCH_TIMEOUT_MS } from "../src/util/bounded-match.js";

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function configFile(yaml: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slop-cfg-bound-"));
  scratchDirs.push(dir);
  const file = path.join(dir, "slop.config.yml");
  fs.writeFileSync(file, yaml);
  return file;
}

describe("config-load empty-string test under the bound", () => {
  it.each([
    ["placement.markers", "placement:\n  markers:\n    - 'needle'\n"],
    ["placement.allow", "placement:\n  allow:\n    - 'needle'\n"],
    ["review.allow", "review:\n  allow:\n    - 'needle'\n"],
  ])("%s refuses a pattern that does not finish", (field, yaml) => {
    // The issue list is embedded as JSON in the error message, so the quotes
    // around the pattern arrive escaped.
    let message = "";
    try {
      loadConfig(configFile(yaml));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(
      `Regular expression in ${field} did not finish within the ${MATCH_TIMEOUT_MS} ms match bound on an empty string: `,
    );
    expect(message).toContain("needle");
  });

  it("leaves a config without regex fields alone", () => {
    expect(() =>
      loadConfig(configFile("ignorePaths:\n  - 'x/**'\n")),
    ).not.toThrow();
  });
});
