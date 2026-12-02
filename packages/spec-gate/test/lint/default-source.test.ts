import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { lintSpecDir, type LintReport } from "../../src/lint/index.js";
import { edited, specDir } from "./helpers.js";

/**
 * Measurement (AC4): three behaviour defaults whose `reason` cites a path that
 * describes the area but settles nothing between the options the default picked.
 * The lint cannot tell this from a settled reason: it only checks that an
 * `affects_behavior: true` default is covered by a test-plan row. This records
 * that blind spot, and the cold-reader duty that closes it.
 */

const DEFAULTS =
  "## Defaults\n\n" +
  "- DF-1: The session store keeps the two most recent sessions active.\n" +
  "  - reason: src/auth/sessions.ts already models a session list\n" +
  "  - affects_behavior: true\n\n" +
  "- DF-2: A session ends after thirty days of use.\n" +
  "  - reason: src/auth/sessions.ts is the module that holds sessions\n" +
  "  - affects_behavior: true\n\n" +
  "- DF-3: An ended session is removed without a notice to the user.\n" +
  "  - reason: src/auth/sessions.ts owns session removal\n" +
  "  - affects_behavior: true\n\n";

const readRole = (rel: string): string =>
  fs.readFileSync(
    fileURLToPath(new URL(`../../${rel}`, import.meta.url)),
    "utf8",
  );

function lintWithDefaults(): LintReport {
  const files = {
    "spec.md": edited("spec.md", "## Non-goals", `${DEFAULTS}## Non-goals`),
    "testplan.yaml": edited(
      "testplan.yaml",
      "covers: [AC-1]",
      "covers: [AC-1, DF-1, DF-2, DF-3]",
    ),
  };
  const result = lintSpecDir(specDir(files), {});
  if (!result.ok) throw new Error(result.message);
  return result.report;
}

describe("an unsettled behaviour default is a cold-reader duty, not a lint finding", () => {
  it("the lint accepts three behaviour defaults whose reasons settle nothing", () => {
    const report = lintWithDefaults();
    // Every default is covered by the plan row, so df-coverage is silent.
    expect(
      [...report.errors, ...report.warnings].filter(
        (f) => f.rule === "df-coverage",
      ),
    ).toEqual([]);
    // No rule of the lint reads whether a reason settles the choice.
    const onDefaults = [...report.errors, ...report.warnings].filter((f) =>
      f.path.startsWith("DF-"),
    );
    expect(onDefaults).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("the cold-reader default-source duty names exactly this case", () => {
    const duties = (
      (/## Duties\n([\s\S]*?)\n## /.exec(
        readRole("assets/agents/cold-reader.md"),
      ) ?? [])[1] ?? ""
    ).replace(/\s+/g, " ");
    const duty = duties
      .split("- **")
      .find((b) => b.startsWith("Default source."));
    expect(duty).toBeDefined();
    // It names a reason that cites a path that does not settle the choice.
    expect(duty).toContain("affects_behavior: true");
    expect(duty).toContain("settles the choice");
    expect(duty).toContain("settles nothing");
  });
});
