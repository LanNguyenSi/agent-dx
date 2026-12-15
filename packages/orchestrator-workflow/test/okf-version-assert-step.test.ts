import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The repo's two okf-kit installs (ci.yml's `okf-anchor-guard` job and
 * okf-staleness.yml) assert the CLI on PATH against the pin the install
 * step exported as OKF_KIT_PIN, exactly like the shipped template: the
 * assert step's `run:` body is the template's, byte for byte, and each copy
 * is replayed here under the shell Actions runs it (`bash --noprofile
 * --norc -eo pipefail`) against a stub `okf-kit` on PATH. The install
 * step's side of the contract (the `OKF_KIT_PIN` line in `$GITHUB_ENV`) is
 * replayed in docs-consistency.test.ts next to the install replay.
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const ASSERT_STEP = "Assert CLI version equals the pin";
const RETIRED_ASSERT_STEP = "Assert CLI is alive (output, not exit code)";

const TEMPLATE = "packages/okf-kit/templates/okf-staleness.yml";
const REPO_WORKFLOWS = [
  ".github/workflows/ci.yml",
  ".github/workflows/okf-staleness.yml",
];

const readRepoFile = (relPath: string): string =>
  readFileSync(join(repoRoot, relPath), "utf8");

// Small scanner, not a YAML parser (this package carries no YAML
// dependency): finds the `- name: <stepName>` line, then the step's
// `run: |` block, and dedents it to the text the runner's shell executes.
function extractStepRunBody(workflowText: string, stepName: string): string {
  const lines = workflowText.split("\n");
  const stepIndex = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  if (stepIndex === -1) {
    throw new Error(`step not found: ${stepName}`);
  }
  let runIndex = -1;
  for (let i = stepIndex + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "run: |") {
      runIndex = i;
      break;
    }
    if (/^\s*- name: /.test(lines[i])) {
      break;
    }
  }
  if (runIndex === -1) {
    throw new Error(`run: | not found for step: ${stepName}`);
  }
  const runIndent = lines[runIndex].match(/^(\s*)/)?.[1].length ?? 0;
  const bodyLines: string[] = [];
  let contentIndent: number | null = null;
  for (let i = runIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") {
      bodyLines.push("");
      continue;
    }
    const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
    if (indent <= runIndent) {
      break;
    }
    if (contentIndent === null) {
      contentIndent = indent;
    }
    bodyLines.push(line.slice(contentIndent));
  }
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") {
    bodyLines.pop();
  }
  return bodyLines.join("\n");
}

const countSteps = (workflowText: string, stepName: string): number =>
  workflowText.split("\n").filter((l) => l.trim() === `- name: ${stepName}`)
    .length;

const templateText = readRepoFile(TEMPLATE);
const templateBody = extractStepRunBody(templateText, ASSERT_STEP);

// Stub okf-kit on PATH printing `printed` on stdout; `pin` is exported as
// OKF_KIT_PIN only when given, so omitting it replays the unset case. The
// environment is built from scratch: an OKF_KIT_PIN inherited from the
// runner this test itself runs in must not leak into the unset case.
function runAssert(body: string, printed: string, pin?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ow-okf-assert-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const stub = join(bin, "okf-kit");
    writeFileSync(stub, "#!/bin/sh\nprintf '%s' \"${OKF_STUB_OUT}\"\nexit 0\n");
    chmodSync(stub, 0o755);
    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      OKF_STUB_OUT: printed,
    };
    if (pin !== undefined) {
      env.OKF_KIT_PIN = pin;
    }
    const res = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", body],
      { cwd: dir, encoding: "utf8", env },
    );
    return {
      status: res.status,
      output: `${res.stdout}${res.stderr}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("okf-kit assert step: the repo workflows carry the template's version-equals-pin assertion", () => {
  it("the template's assert step has a non-empty run: body (sanity: not vacuously true)", () => {
    expect(countSteps(templateText, ASSERT_STEP)).toBe(1);
    expect(templateBody.length).toBeGreaterThan(0);
  });

  describe.each(REPO_WORKFLOWS)("%s", (workflow) => {
    const text = readRepoFile(workflow);

    it("has exactly one version-equals-pin assert step and no retired alive-only step", () => {
      expect(countSteps(text, ASSERT_STEP)).toBe(1);
      expect(countSteps(text, RETIRED_ASSERT_STEP)).toBe(0);
    });

    it("its assert run: body equals the template's byte for byte", () => {
      expect(extractStepRunBody(text, ASSERT_STEP)).toBe(templateBody);
    });

    describe("assert run: body, executed", () => {
      const body = extractStepRunBody(text, ASSERT_STEP);

      it("passes and prints the version when the CLI prints the pin", () => {
        const res = runAssert(body, "1.2.3", "1.2.3");
        expect(res.status).toBe(0);
        expect(res.output).toContain("okf-kit 1.2.3");
        expect(res.output).not.toContain("::error");
      });

      it("fails with ::error naming both versions when the CLI prints a different version", () => {
        const res = runAssert(body, "9.9.9", "1.2.3");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain(
          "reports 9.9.9, expected the pinned 1.2.3",
        );
      });

      it("fails with the no-output ::error when the CLI prints nothing", () => {
        const res = runAssert(body, "", "1.2.3");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain("printed no output");
      });

      it("fails with the no-output ::error when the CLI prints nothing and OKF_KIT_PIN is unset", () => {
        const res = runAssert(body, "");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain("printed no output");
      });

      it("fails with an ::error naming OKF_KIT_PIN when the pin is unset", () => {
        const res = runAssert(body, "1.2.3");
        expect(res.status).toBe(1);
        expect(res.output).toContain("::error");
        expect(res.output).toContain("OKF_KIT_PIN is unset");
      });

      it("fails when the pin is set but empty and the CLI prints a version", () => {
        const res = runAssert(body, "1.2.3", "");
        expect(res.status).toBe(1);
        expect(res.output).toContain("OKF_KIT_PIN is unset");
      });
    });
  });
});

/*
 * The same two workflows print finding text (rule id, file, message) that the
 * change under check chose, into the job summary and into workflow commands.
 * The check step of okf-staleness.yml is the template's byte for byte, and
 * the anchor guard and freshness guard steps of ci.yml escape the same way;
 * each step's real `run:` body is executed here against a stub okf-kit and
 * a report with hostile text. The escaping rows of the template itself are in
 * the okf-kit package's staleness-template test.
 */
const CHECK_STEP = "Check bundle (warn-only)";
const ANCHOR_STEP = "Anchor-citation guard";
// Quoted in the workflow, so the quotes are part of the name the scanner sees.
const FRESHNESS_STEP =
  '"Freshness guard (strict): sources-fresh + sources-fresh-future"';
const TAIL = "full list in the job summary";
const FENCE = "```";

const freshnessFilter = (() => {
  const m = readRepoFile(REPO_WORKFLOWS[0]).match(
    /^ {6}FRESHNESS_FILTER: '(.*)'$/m,
  );
  if (!m) throw new Error("FRESHNESS_FILTER not found in ci.yml");
  return m[1];
})();

function runFindingStep(
  body: string,
  report: unknown,
  opts: { exit?: number; preReport?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ow-okf-hostile-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const reportFile = join(dir, "stub-report.json");
    writeFileSync(reportFile, JSON.stringify(report));
    const stub = join(bin, "okf-kit");
    writeFileSync(
      stub,
      `#!/bin/sh\ncat '${reportFile}'\nexit ${opts.exit ?? 1}\n`,
    );
    chmodSync(stub, 0o755);
    if (opts.preReport) {
      writeFileSync(
        join(dir, "okf-anchor-report.json"),
        JSON.stringify(report),
      );
    }
    const res = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", body],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          BUNDLE_PATH: "docs/okf",
          FRESHNESS_FILTER: freshnessFilter,
          GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
        },
      },
    );
    let summary = "";
    try {
      summary = readFileSync(join(dir, "summary.md"), "utf8");
    } catch {
      // The step died before it wrote a summary.
    }
    return {
      status: res.status,
      lines: res.stdout.split("\n").filter((l) => l !== ""),
      summary,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The lines between the first and the second fence line of a summary; fails
// the caller's expectation when finding text got a fence line of its own.
function fencedLines(summary: string): string[] {
  const lines = summary.split("\n");
  const fences = lines.flatMap((l, i) => (l === FENCE ? [i] : []));
  expect(fences).toHaveLength(2);
  return lines.slice(fences[0] + 1, fences[1]);
}

type HostileRow = {
  name: string;
  rule: string;
  file: string;
  message: string;
  ruleShown: string;
  fileShown: string;
  messageShown: string;
  // What a workflow command message shows (`%` encoded) where it differs.
  annFileShown?: string;
  annMessageShown?: string;
};

const hostileRows: HostileRow[] = [
  {
    name: "a line feed and a code fence in the file, a forged heading in the message",
    rule: "x\r\n```",
    file: "a\n```\n# pwn.md",
    message: "m\r\n```\n## forged heading",
    ruleShown: "x\\x0d\\x0a\\x60\\x60\\x60",
    fileShown: "a\\x0a\\x60\\x60\\x60\\x0a# pwn.md",
    messageShown: "m\\x0d\\x0a\\x60\\x60\\x60\\x0a## forged heading",
  },
  {
    name: "ESC, DEL, a C1 control, U+2028, U+2029 and a bidi override",
    rule: "r",
    file: "a\u001b[2Jb\u007fc\u0085d\u2028e\u2029f\u202eg.md",
    message: "m\u0000n",
    ruleShown: "r",
    fileShown: "a\\x1b[2Jb\\x7fc\\x85d\\u2028e\\u2029f\\u202eg.md",
    messageShown: "m\\x00n",
  },
  {
    name: "a percent-encoded line break and a second workflow command",
    rule: "r",
    file: "a%0A::error::injected%0D.md",
    message: "100 % sure %0A::error::x",
    ruleShown: "r",
    fileShown: "a%0A::error::injected%0D.md",
    messageShown: "100 % sure %0A::error::x",
    annFileShown: "a%250A::error::injected%250D.md",
    annMessageShown: "100 %25 sure %250A::error::x",
  },
  {
    name: "a raw line break before a second workflow command",
    rule: "r",
    file: "a\n::error title=forged::boom\n.md",
    message: "m\n::warning::w",
    ruleShown: "r",
    fileShown: "a\\x0a::error title=forged::boom\\x0a.md",
    messageShown: "m\\x0a::warning::w",
  },
  {
    name: "runs of backticks of every length",
    rule: "r",
    file: "a``b```c`````d`.md",
    message: "x ``` y `` z ````",
    ruleShown: "r",
    fileShown: "a``b\\x60\\x60\\x60c\\x60\\x60\\x60\\x60\\x60d`.md",
    messageShown: "x \\x60\\x60\\x60 y `` z \\x60\\x60\\x60\\x60",
  },
  {
    name: "a plain finding, unchanged",
    rule: "r",
    file: "docs/okf/a b.md",
    message: "Link target does not resolve: `missing.md` (see: a, b)",
    ruleShown: "r",
    fileShown: "docs/okf/a b.md",
    messageShown: "Link target does not resolve: `missing.md` (see: a, b)",
  },
];

describe("repo workflows print finding text only escaped", () => {
  const stalenessText = readRepoFile(REPO_WORKFLOWS[1]);
  const ciText = readRepoFile(REPO_WORKFLOWS[0]);
  const checkBody = extractStepRunBody(stalenessText, CHECK_STEP);
  const anchorBody = extractStepRunBody(ciText, ANCHOR_STEP);
  const freshnessBody = extractStepRunBody(ciText, FRESHNESS_STEP);

  // The jq definitions between `<<'JQ'` and the closing `JQ`, one trimmed
  // line each: the rule the escaping rows of the template pin character by
  // character, so a copy that drifts from it is found here.
  const jqDefs = (text: string): string[] => {
    const lines = text.split("\n").map((l) => l.trim());
    const start = lines.findIndex((l) => l.endsWith("<<'JQ'"));
    const end = lines.indexOf("JQ", start);
    expect(start, "heredoc not found").toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return lines.slice(start + 1, end);
  };

  it("every copy of the escaping definitions equals the template's", () => {
    const want = jqDefs(extractStepRunBody(templateText, CHECK_STEP));
    expect(want.length).toBeGreaterThan(10);
    expect(jqDefs(anchorBody)).toEqual(want);
    expect(jqDefs(freshnessBody)).toEqual(want);
    const example = readRepoFile(
      "packages/orchestrator-workflow/assets/skill/references/bundle-gate-in-ci.md",
    );
    // The example adds one definition of its own, for the file property.
    expect(jqDefs(example)).toEqual([
      ...want,
      'def prop: ann | gsub(":"; "%3A") | gsub(","; "%2C");',
    ]);
  });

  it("okf-staleness.yml's check run: body equals the template's byte for byte", () => {
    expect(countSteps(stalenessText, CHECK_STEP)).toBe(1);
    expect(checkBody).toBe(extractStepRunBody(templateText, CHECK_STEP));
  });

  it.each(hostileRows)(
    "okf-staleness.yml check step shows $name as inert text",
    (row) => {
      const finding = (severity: string) => ({
        severity,
        ruleId: row.rule,
        file: row.file,
        message: row.message,
      });
      const res = runFindingStep(checkBody, {
        summary: { errors: 1, warnings: 1, notices: 0 },
        findings: [finding("warning"), finding("error")],
      });
      expect(res.status).toBe(0);
      expect(fencedLines(res.summary)).toEqual([
        `WARNING ${row.ruleShown} ${row.fileShown}: ${row.messageShown}`,
        `ERROR ${row.ruleShown} ${row.fileShown}: ${row.messageShown}`,
      ]);
      const annFile = row.annFileShown ?? row.fileShown;
      expect(res.lines).toEqual([
        `::warning title=OKF bundle drift::${annFile}: 1 warning(s) (stale sources, unresolved citations and/or missing anchors), ${TAIL}`,
        `::error title=OKF bundle broken::${annFile}: 1 structural error(s), ${TAIL}`,
      ]);
    },
  );

  it.each(hostileRows)(
    "ci.yml anchor guard shows $name as inert text",
    (row) => {
      const res = runFindingStep(anchorBody, {
        summary: { errors: 0, warnings: 1, notices: 0 },
        findings: [
          {
            severity: "warning",
            ruleId: "citations-resolve",
            file: row.file,
            message: `${row.message} [anchor-required]`,
          },
        ],
      });
      expect(res.status).toBe(1);
      expect(fencedLines(res.summary)).toEqual([
        `${row.fileShown}: ${row.messageShown} [anchor-required]`,
      ]);
      expect(res.lines).toEqual([
        `::error title=OKF anchor drift::${row.annFileShown ?? row.fileShown}: ${row.annMessageShown ?? row.messageShown} [anchor-required]`,
      ]);
    },
  );

  it.each(hostileRows)(
    "ci.yml freshness guard shows $name as inert text",
    (row) => {
      const res = runFindingStep(
        freshnessBody,
        {
          summary: { errors: 0, warnings: 1, notices: 0 },
          findings: [
            {
              severity: "warning",
              ruleId: "sources-fresh",
              file: row.file,
              message: row.message,
            },
          ],
        },
        { preReport: "yes" },
      );
      expect(res.status).toBe(1);
      expect(fencedLines(res.summary)).toEqual([
        `sources-fresh ${row.fileShown}: ${row.messageShown}`,
      ]);
      expect(res.lines).toEqual([
        `::error title=OKF freshness drift::sources-fresh ${row.annFileShown ?? row.fileShown}: ${row.annMessageShown ?? row.messageShown}`,
      ]);
    },
  );
});
