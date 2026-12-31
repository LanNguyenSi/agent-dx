// The shipped warn-only workflow template is the single source other repos
// copy their okf-staleness.yml from. These tests pin the properties the
// consuming repos rely on, so an edit that drops a flag, adds a second
// repo-specific line, or leaves the template out of the npm package fails
// here instead of silently diverging in the fleet.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_PATH } from "./helpers.js";
import { parse } from "yaml";

const read = (rel: string): string =>
  readFileSync(new URL(rel, import.meta.url), "utf8");

const template = read("../templates/okf-staleness.yml");
const pkg = JSON.parse(read("../package.json")) as {
  files: string[];
  version: string;
};

describe("templates/okf-staleness.yml", () => {
  it("is shipped in the npm package", () => {
    expect(pkg.files).toContain("templates");
  });

  it("names itself as generated from the template, not as a pattern to keep in sync", () => {
    expect(template).toMatch(/GENERATED FROM THE OKF-KIT TEMPLATE/);
    expect(template).not.toMatch(/keep them\s+# in sync/);
  });

  it("carries exactly two repo-specific lines: default branch and bundle path", () => {
    const markers = template.match(/REPO-SPECIFIC \(\d of 2\)/g) ?? [];
    expect(markers).toHaveLength(2);
    expect(template).toMatch(/^ {4}branches: \[[\w-]+\]$/m);
    expect(template).toMatch(/^ {6}BUNDLE_PATH: \S+$/m);
  });

  it("installs exactly one exact semver pin", () => {
    const pins =
      template.match(/npm install -g okf-kit@(\d+\.\d+\.\d+)\b/g) ?? [];
    expect(pins).toHaveLength(1);
  });

  it("runs the check with --require-anchors against BUNDLE_PATH and stays warn-only", () => {
    expect(template).toContain(
      'okf-kit check --json --require-anchors "${BUNDLE_PATH}" > okf-report.json',
    );
    expect(template).not.toMatch(/^\s*okf-kit check[^\n]*--strict/m);
    // Only a tool/usage error (anything but 0 or 1) may fail the job.
    expect(template).toContain(
      'if [ "${code}" -ne 0 ] && [ "${code}" -ne 1 ]; then',
    );
    expect(template.trimEnd().endsWith("exit 0")).toBe(true);
  });

  it("bounds the job with timeout-minutes", () => {
    const job = (
      parse(template) as {
        jobs: { "okf-staleness": { "timeout-minutes"?: number } };
      }
    ).jobs["okf-staleness"];
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  it("uses a full checkout so sources-fresh sees real history", () => {
    expect(template).toMatch(/fetch-depth: 0/);
  });
});

interface Step {
  name?: string;
  shell?: string;
  run?: string;
}

const steps = (
  parse(template) as { jobs: { "okf-staleness": { steps: Step[] } } }
).jobs["okf-staleness"].steps;

const checkStep = steps.find((s) => s.name === "Check bundle (warn-only)");
const installStep = steps.find((s) => s.name === "Install okf-kit (exact pin)");
const assertStep = steps.find(
  (s) => s.name === "Assert CLI version equals the pin",
);

describe("shipped templates pin actions by commit", () => {
  const dir = new URL("../templates/", import.meta.url);
  it("every uses: line is a 40-hex SHA with a version comment", () => {
    const files = readdirSync(dir);
    expect(files.length).toBeGreaterThan(0);
    let seen = 0;
    for (const f of files) {
      const lines = readFileSync(new URL(f, dir), "utf8").split("\n");
      for (const line of lines) {
        if (!/^\s*-?\s*uses:/.test(line)) continue;
        seen += 1;
        expect(line).toMatch(/@[0-9a-f]{40} # v\d/);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });
});

describe("templates/okf-staleness.yml pin", () => {
  it("states the same version in the header as the install line pins", () => {
    const header = template.match(/pinned to okf-kit\s+#?\s*(\d+\.\d+\.\d+)/);
    const install = template.match(/npm install -g okf-kit@(\d+\.\d+\.\d+)/);
    expect(header).not.toBeNull();
    expect(install).not.toBeNull();
    expect(header?.[1]).toBe(install?.[1]);
  });

  it("install pin equals the version this package publishes as", () => {
    // The header-vs-install test above lets a whole template pin a version
    // package.json never published; this ties the pin to the package's own
    // version, the way .github/workflows/ci.yml derives its pin.
    const install = template.match(/npm install -g okf-kit@(\d+\.\d+\.\d+)/);
    expect(install).not.toBeNull();
    expect(install?.[1]).toBe(pkg.version);
  });
});

// Runs the template's own check `run:` script under the Actions bash
// invocation and returns what a reader of the job sees: the exit status, the
// workflow commands on stdout and the step summary file. The okf-kit on PATH
// is a stub that prints `stubStdout` (a JSON document written to a file, so
// no quoting is needed) and exits with `exit`, or the real CLI when `real`
// is set (it first lays out the bundle in the working directory). The run is
// bounded by `timeoutMs`, so a hang fails the test instead of the job. The
// timeout kills bash only: a child that really hangs would outlive the test.
const runCheck = (
  stubStdout: string,
  opts: {
    exit?: number;
    real?: (dir: string) => void;
    timeoutMs?: number;
  } = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "okf-staleness-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const stub = join(bin, "okf-kit");
    if (opts.real) {
      opts.real(dir);
      writeFileSync(stub, `#!/bin/sh\nexec node '${CLI_PATH}' "$@"\n`);
    } else {
      const reportFile = join(dir, "stub-report.json");
      writeFileSync(reportFile, stubStdout);
      writeFileSync(
        stub,
        `#!/bin/sh\ncat '${reportFile}'\nexit ${opts.exit ?? 0}\n`,
      );
    }
    chmodSync(stub, 0o755);
    const res = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", checkStep?.run ?? ""],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          BUNDLE_PATH: "docs/okf",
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
      stdout: res.stdout,
      summary,
      timedOut: res.signal !== null || res.error !== undefined,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("templates/okf-staleness.yml check step, executed", () => {
  const report = (errors: number, warnings: number, findings: string) =>
    `{"summary":{"errors":${errors},"warnings":${warnings},"notices":0},"findings":[${findings}]}`;

  it("finds the check step", () => {
    expect(checkStep?.run).toBeTruthy();
  });

  it("stays green on a clean bundle (exit 0)", () => {
    expect(runCheck(report(0, 0, ""), { exit: 0 }).status).toBe(0);
  });

  it("stays green when the check exits 1 with findings (warn-only)", () => {
    const f = '{"severity":"error","ruleId":"x","file":"a.md","message":"m"}';
    expect(runCheck(report(1, 0, f), { exit: 1 }).status).toBe(0);
  });

  it("fails red on a tool/usage error (exit 2)", () => {
    expect(runCheck(report(0, 0, ""), { exit: 2 }).status).not.toBe(0);
  });

  // The summary text tells a reader which `path:N` citations the
  // citations-resolve rule checks. The set comes from the rule's source (the
  // set is not exported), so a recognised extension added to the rule without
  // the template, or the other way round, fails here in both directions.
  it("names exactly the extensions citations-resolve recognises in the job summary", () => {
    const rule = read("../src/rules/citations-resolve.ts");
    const block = rule.match(
      /const RECOGNISED_EXTS = new Set\(\[([^\]]*)\]\);/,
    )?.[1];
    const recognised = [...(block ?? "").matchAll(/"(\w+)"/g)].map((m) => m[1]);
    expect(recognised.length).toBeGreaterThan(0);

    const f = '{"severity":"warning","ruleId":"x","file":"a.md","message":"m"}';
    const { summary } = runCheck(report(0, 1, f), { exit: 0 });
    const listed = summary.match(/extensions: ((?:\.\w+(?:, )?)+)\)/)?.[1];
    expect(listed).toBeDefined();
    const named = (listed ?? "").split(", ").map((e) => e.replace(/^\./, ""));
    expect(new Set(named)).toEqual(new Set(recognised));
    expect(named).toHaveLength(recognised.length);
  });
});

describe("templates/okf-staleness.yml check step, hostile finding text", () => {
  const FENCE = "```";
  const TAIL = "full list in the job summary";

  // The finding lines between the first and the second fence line. Fails the
  // caller's expectation when text got a fence line of its own.
  const fenced = (summary: string): string[] => {
    const lines = summary.split("\n");
    const fences = lines.flatMap((l, i) => (l === FENCE ? [i] : []));
    expect(fences).toHaveLength(2);
    return lines.slice(fences[0] + 1, fences[1]);
  };

  // Every code point the template must replace, and the direct neighbours of
  // each range that must stay raw. Narrowing any range of the set shows up as
  // a raw control character (or a changed neighbour) in the exact output.
  const replaced: number[] = [
    ...Array.from({ length: 0x20 }, (_, i) => i),
    0x7f,
    ...Array.from({ length: 0x20 }, (_, i) => 0x80 + i),
    0x061c,
    0x200e,
    0x200f,
    ...Array.from({ length: 7 }, (_, i) => 0x2028 + i),
    ...Array.from({ length: 4 }, (_, i) => 0x2066 + i),
  ];
  const neighbours = [
    0x20, 0x7e, 0xa0, 0x061b, 0x061d, 0x200d, 0x2010, 0x2027, 0x202f, 0x2065,
    0x206a,
  ];
  const hex = (cp: number) =>
    cp < 0x100
      ? `\\x${cp.toString(16).padStart(2, "0")}`
      : `\\u${cp.toString(16).padStart(4, "0")}`;
  // Raw neighbours first, then each replaced code point between two letters.
  const allRaw =
    neighbours.map((c) => String.fromCodePoint(c)).join("") +
    replaced.map((c) => `<${String.fromCodePoint(c)}>`).join("");
  const allShown =
    neighbours.map((c) => String.fromCodePoint(c)).join("") +
    replaced.map((c) => `<${hex(c)}>`).join("");

  // One warning and one error with the same hostile text; `file`, `message`
  // and `rule` are the raw values, `*Shown` what the job must show instead.
  const rows: {
    name: string;
    rule: string;
    file: string;
    message: string;
    ruleShown: string;
    fileShown: string;
    messageShown: string;
    // The file as a workflow command message shows it (`%` encoded).
    annFileShown?: string;
  }[] = [
    {
      name: "a file name with a line feed and a code fence",
      rule: "links-resolve",
      file: "a\n```\n# pwn.md",
      message: "m",
      ruleShown: "links-resolve",
      fileShown: "a\\x0a\\x60\\x60\\x60\\x0a# pwn.md",
      messageShown: "m",
    },
    {
      name: "a rule id and a message with a carriage return and a forged line",
      rule: "x\r\n```",
      file: "a.md",
      message: "m\r\n```\n## forged heading",
      ruleShown: "x\\x0d\\x0a\\x60\\x60\\x60",
      fileShown: "a.md",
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
      message: "m",
      ruleShown: "r",
      fileShown: "a%0A::error::injected%0D.md",
      messageShown: "m",
      annFileShown: "a%250A::error::injected%250D.md",
    },
    {
      name: "a raw line break before a second workflow command",
      rule: "r",
      file: "a\n::error title=forged::boom\n.md",
      message: "m",
      ruleShown: "r",
      fileShown: "a\\x0a::error title=forged::boom\\x0a.md",
      messageShown: "m",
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
      name: "every replaced code point, with the neighbours that stay raw",
      rule: "r",
      file: `f${allRaw}.md`,
      message: allRaw,
      ruleShown: "r",
      fileShown: `f${allShown}.md`,
      messageShown: allShown,
    },
    {
      name: "plain findings, unchanged (single backticks, colons, no control characters)",
      rule: "links-resolve",
      file: "docs/okf/a b.md",
      message: "Link target does not resolve: `missing.md` (100 % sure)",
      ruleShown: "links-resolve",
      fileShown: "docs/okf/a b.md",
      messageShown: "Link target does not resolve: `missing.md` (100 % sure)",
      annFileShown: "docs/okf/a b.md",
    },
    {
      name: "backticks at both ends that form no run of three, unchanged",
      rule: "links-resolve",
      file: "``docs/a`",
      message: "``a`",
      ruleShown: "links-resolve",
      fileShown: "``docs/a`",
      messageShown: "``a`",
      annFileShown: "``docs/a`",
    },
  ];

  it.each(rows)(
    "shows $name as inert text in the summary and the annotations",
    (row) => {
      const finding = (severity: string) => ({
        severity,
        ruleId: row.rule,
        file: row.file,
        message: row.message,
      });
      const json = JSON.stringify({
        summary: { errors: 1, warnings: 1, notices: 0 },
        findings: [finding("warning"), finding("error")],
      });
      const res = runCheck(json, { exit: 1 });
      expect(res.timedOut).toBe(false);
      expect(res.status).toBe(0);

      // Summary: exactly one line per finding inside one fence.
      expect(fenced(res.summary)).toEqual([
        `WARNING ${row.ruleShown} ${row.fileShown}: ${row.messageShown}`,
        `ERROR ${row.ruleShown} ${row.fileShown}: ${row.messageShown}`,
      ]);
      // Nothing outside the fence but the template's own text.
      const outside = res.summary
        .split("\n")
        .filter((l) => !/^(WARNING|ERROR) /.test(l));
      expect(outside.filter((l) => /forged|injected|pwn/.test(l))).toEqual([]);

      // Annotations: one warning and one error command, nothing else.
      const annFile = row.annFileShown ?? row.fileShown;
      expect(res.stdout.split("\n").filter((l) => l !== "")).toEqual([
        `::warning title=OKF bundle drift::${annFile}: 1 warning(s) (stale sources, unresolved citations and/or missing anchors), ${TAIL}`,
        `::error title=OKF bundle broken::${annFile}: 1 structural error(s), ${TAIL}`,
      ]);
    },
  );

  it("handles a long hostile text in linear time, byte for byte as the short rows", () => {
    // 200000 backticks and a 60000-character file name of percent signs and
    // line feeds: the escaping must not slow the job down quadratically.
    const backticks = 200_000;
    const pairs = 30_000;
    const finding = (severity: string) => ({
      severity,
      ruleId: "r",
      file: "%\n".repeat(pairs),
      message: "`".repeat(backticks),
    });
    const res = runCheck(
      JSON.stringify({
        summary: { errors: 1, warnings: 1, notices: 0 },
        findings: [finding("warning"), finding("error")],
      }),
      { exit: 1, timeoutMs: 90_000 },
    );
    expect(res.timedOut).toBe(false);
    expect(res.status).toBe(0);
    const file = "%\\x0a".repeat(pairs);
    const annFile = "%25\\x0a".repeat(pairs);
    const message = "\\x60".repeat(backticks);
    expect(fenced(res.summary)).toEqual([
      `WARNING r ${file}: ${message}`,
      `ERROR r ${file}: ${message}`,
    ]);
    expect(res.stdout.split("\n").filter((l) => l !== "")).toEqual([
      `::warning title=OKF bundle drift::${annFile}: 1 warning(s) (stale sources, unresolved citations and/or missing anchors), ${TAIL}`,
      `::error title=OKF bundle broken::${annFile}: 1 structural error(s), ${TAIL}`,
    ]);
  }, 120_000);

  it("neutralises a real okf-kit report for a markdown file whose name holds a line feed and a fence", () => {
    // The assumption about the real program: the JSON `file` of a finding is
    // the raw bundle-relative path, line feed and fence included.
    const res = runCheck("", {
      real: (dir) => {
        mkdirSync(join(dir, "docs", "okf"), { recursive: true });
        writeFileSync(
          join(dir, "docs", "okf", "a\n```\n## pwn.md"),
          "---\ntype: concept\n---\n\n[Broken](missing.md)\n",
        );
      },
    });
    expect(res.timedOut).toBe(false);
    expect(res.status).toBe(0);
    const shown = "a\\x0a\\x60\\x60\\x60\\x0a## pwn.md";
    expect(fenced(res.summary)).toContain(
      `ERROR links-resolve ${shown}: Link target does not resolve: \`missing.md\``,
    );
    expect(res.summary).not.toMatch(/^## pwn\.md/m);
    expect(res.stdout.split("\n").filter((l) => l !== "")).toEqual([
      `::error title=OKF bundle broken::${shown}: 1 structural error(s), ${TAIL}`,
    ]);
  });
});

describe("templates/okf-staleness.yml install step, executed", () => {
  it("finds the install step and runs it under shell: bash", () => {
    expect(installStep?.run).toBeTruthy();
    expect(installStep?.shell).toBe("bash");
  });

  it("runs the pinned install command once and exports the pin to GITHUB_ENV", () => {
    // Stub npm on PATH: no install happens, but the argv the step passes to
    // npm and the GITHUB_ENV append are the real ones, replayed under the
    // Actions bash invocation.
    const dir = mkdtempSync(join(tmpdir(), "okf-staleness-install-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const npmArgs = join(dir, "npm-args");
      const githubEnv = join(dir, "github_env");
      writeFileSync(
        join(bin, "npm"),
        `#!/bin/sh\nprintf '%s\\n' "$*" > '${npmArgs}'\nexit 0\n`,
      );
      chmodSync(join(bin, "npm"), 0o755);
      const res = spawnSync(
        "bash",
        [
          "--noprofile",
          "--norc",
          "-eo",
          "pipefail",
          "-c",
          installStep?.run ?? "",
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            GITHUB_ENV: githubEnv,
          },
        },
      );
      expect(res.status).toBe(0);
      expect(readFileSync(npmArgs, "utf8").trim()).toBe(
        `install -g okf-kit@${pkg.version} --no-audit --no-fund --ignore-scripts`,
      );
      expect(readFileSync(githubEnv, "utf8")).toBe(
        `OKF_KIT_PIN=${pkg.version}\n`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("templates/okf-staleness.yml assert step, executed", () => {
  // Stub okf-kit on PATH printing `printed` on stdout; `pin` is exported as
  // OKF_KIT_PIN only when given, so omitting it replays the unset case.
  const runAssert = (printed: string, pin?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "okf-staleness-assert-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const stub = join(bin, "okf-kit");
      writeFileSync(stub, `#!/bin/sh\nprintf '%s' '${printed}'\nexit 0\n`);
      chmodSync(stub, 0o755);
      const env: Record<string, string> = {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      };
      if (pin !== undefined) env.OKF_KIT_PIN = pin;
      return spawnSync(
        "bash",
        [
          "--noprofile",
          "--norc",
          "-eo",
          "pipefail",
          "-c",
          assertStep?.run ?? "",
        ],
        { cwd: dir, encoding: "utf8", env },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("finds the assert step", () => {
    expect(assertStep?.run).toBeTruthy();
  });

  it("passes and prints the version when the CLI prints the pin", () => {
    const res = runAssert(pkg.version, pkg.version);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`okf-kit ${pkg.version}`);
  });

  it("fails with ::error and exit 1 when the CLI prints a different version", () => {
    const res = runAssert("9.9.9", pkg.version);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error");
    expect(res.stdout).toContain("9.9.9");
    expect(res.stdout).toContain(pkg.version);
  });

  it("fails with ::error and exit 1 when the CLI prints nothing", () => {
    const res = runAssert("", pkg.version);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error");
    // The empty-output branch's own message: the mismatch branch printing
    // the pin instead must not satisfy this test.
    expect(res.stdout).toContain("printed no output");
  });

  it("fails with ::error and exit 1 when the CLI prints nothing and OKF_KIT_PIN is unset", () => {
    // The empty-output branch on its own: with the pin unset the only
    // branch that can exit 1 here is the empty-output one, so this pins
    // that branch's condition and its exit, not the mismatch branch's.
    const res = runAssert("");
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error");
    expect(res.stdout).toContain("printed no output");
  });

  it("fails with ::error and exit 1 when OKF_KIT_PIN is unset", () => {
    const res = runAssert(pkg.version);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error");
    expect(res.stdout).toContain("OKF_KIT_PIN");
  });
});
