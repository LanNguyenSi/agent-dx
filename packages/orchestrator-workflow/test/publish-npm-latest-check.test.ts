// The Publish step fails unless the registry lists the version of the run and
// dist-tags.latest is on the highest published stable version; prereleases are
// published under `next`. These tests pin the wiring in publish-npm.yml (every success
// exit passes through the check, the helper scripts come from the workflow's
// own revision, publishes are serialised per package) and run the real `run:`
// body against a stub `npm` under the Actions bash invocation.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string | boolean>;
}

const workflow = parse(
  readFileSync(
    new URL("../../../.github/workflows/publish-npm.yml", import.meta.url),
    "utf8",
  ),
) as {
  jobs: {
    publish: {
      concurrency?: {
        group?: string;
        "cancel-in-progress"?: boolean;
        queue?: string;
      };
      "timeout-minutes"?: number;
      steps: Step[];
    };
  };
};

const job = workflow.jobs.publish;
const steps = job.steps;
const publishStep = steps.find((s) => s.name === "Publish");
const body = publishStep?.run ?? "";
const scriptsDir = new URL("../../../.github/scripts", import.meta.url)
  .pathname;

describe("publish-npm.yml latest check, wiring", () => {
  it("serialises publishes per package without cancelling", () => {
    expect(job.concurrency?.group).toBe(
      "publish-npm-${{ needs.parse.outputs.pkg }}",
    );
    expect(job.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(job.concurrency?.queue).toBe("max");
  });

  it("passes every success exit through assert_latest", () => {
    const lines = body.split("\n").map((l) => l.trim());
    const exits = lines
      .map((l, i) => ({ l, i }))
      .filter(({ l }) => l === "exit 0");
    expect(exits).toHaveLength(3);
    for (const { i } of exits) {
      expect(lines[i - 1]).toBe("assert_latest || exit 1");
    }
  });

  it("runs the helper scripts from the workflow's own revision", () => {
    const gate = steps.findIndex(
      (s) => s.name === "Verify tagged commit is on master",
    );
    const own = steps.findIndex((s) =>
      String(s.with?.path ?? "").startsWith("_publish-scripts"),
    );
    expect(own).toBeGreaterThan(gate);
    // Right before Publish, so the package's npm ci, build and test never
    // run next to the nested tree.
    expect(steps.findIndex((s) => s.name === "Publish")).toBe(own + 1);
    expect(steps[own]?.uses ?? "").toMatch(/^actions\/checkout@/);
    expect(steps[own]?.with?.ref).toBe("${{ github.sha }}");
    expect(steps[own]?.with?.path).toBe("_publish-scripts");
    expect(steps[own]?.with?.["sparse-checkout"]).toBe(".github/scripts");
    expect(steps[own]?.with?.["persist-credentials"]).toBe(false);
    expect(body).toContain(
      '"${GITHUB_WORKSPACE}/_publish-scripts/.github/scripts"',
    );
    expect(body).not.toContain('"${GITHUB_WORKSPACE}/.github/scripts"');
  });
});

describe("publish-npm.yml credentials", () => {
  it("persists no git credential from any checkout of the OIDC job", () => {
    const checkouts = steps.filter((s) =>
      (s.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(checkouts).toHaveLength(2);
    for (const c of checkouts) {
      expect(c.with?.["persist-credentials"]).toBe(false);
    }
  });
});

const operatorWorkflow = (file: string) =>
  readFileSync(
    new URL(`../../../.github/workflows/${file}`, import.meta.url),
    "utf8",
  );

describe("operator workflows are serialised with publish", () => {
  const publishGroup = job.concurrency?.group ?? "";
  const cases: Array<[string, string]> = [
    ["npm-dist-tag.yml", "dist-tag"],
    ["npm-deprecate.yml", "deprecate"],
  ];
  for (const [file, jobName] of cases) {
    it(`${file} shares the per-package publish group without cancelling`, () => {
      const wf = parse(operatorWorkflow(file)) as {
        jobs: Record<
          string,
          {
            concurrency?: {
              group?: string;
              "cancel-in-progress"?: boolean;
              queue?: string;
            };
          }
        >;
      };
      const c = wf.jobs[jobName]?.concurrency;
      expect(c?.group).toBe(
        publishGroup.replace("needs.parse.outputs.pkg", "inputs.package"),
      );
      expect(c?.group).toBe("publish-npm-${{ inputs.package }}");
      expect(c?.["cancel-in-progress"]).toBe(false);
      expect(c?.queue).toBe("max");
    });
  }
});

describe("npm-dist-tag.yml deprecated-latest guard", () => {
  const wf = parse(operatorWorkflow("npm-dist-tag.yml")) as {
    jobs: { "dist-tag": { steps: Step[] } };
  };
  const dsteps = wf.jobs["dist-tag"].steps;
  const guardIdx = dsteps.findIndex(
    (s) => s.name === "Refuse latest on a deprecated version",
  );
  const moveIdx = dsteps.findIndex((s) => s.name === "Move the dist-tag");

  it("runs before the tag is moved", () => {
    expect(guardIdx).toBeGreaterThan(-1);
    expect(moveIdx).toBeGreaterThan(guardIdx);
  });

  it("reads the deprecation of the target version for the latest tag only", () => {
    const run = dsteps[guardIdx]?.run ?? "";
    expect(run).toContain('[ "$TAG" = "latest" ]');
    expect(run).toContain('npm view "${PACKAGE}@${VERSION}" deprecated');
    expect(run).toMatch(/::error::[^\n]*deprecated/);
    expect(run).toContain("exit 1");
  });
});

describe("npm-dist-tag.yml deprecated-latest guard, executed", () => {
  const wf = parse(operatorWorkflow("npm-dist-tag.yml")) as {
    jobs: { "dist-tag": { steps: Step[] } };
  };
  const guardBody =
    wf.jobs["dist-tag"].steps.find(
      (s) => s.name === "Refuse latest on a deprecated version",
    )?.run ?? "";
  // Stub npm: STUB_NPM_FAIL=1 exits non-zero, otherwise prints STUB_DEP.
  const stub = `#!/usr/bin/env bash
[ "\${STUB_NPM_FAIL:-0}" = 1 ] && exit 1
[ -n "\${STUB_DEP:-}" ] && echo "$STUB_DEP"
exit 0
`;

  const runGuard = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "dist-tag-guard-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "npm"), stub);
      chmodSync(join(bin, "npm"), 0o755);
      return spawnSync(
        "bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", guardBody],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            PACKAGE: "demo",
            VERSION: "1.0.0",
            ...env,
          },
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("refuses latest on a deprecated version", () => {
    const r = runGuard({ TAG: "latest", STUB_DEP: "do not use" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/::error::.*deprecated/);
  });

  it("allows latest on a clean version", () => {
    expect(runGuard({ TAG: "latest" }).status).toBe(0);
  });

  it("does not look at the deprecation for another tag", () => {
    expect(runGuard({ TAG: "next", STUB_DEP: "do not use" }).status).toBe(0);
  });

  it("fails closed when the registry read fails", () => {
    const r = runGuard({ TAG: "latest", STUB_NPM_FAIL: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/::error::could not read the deprecation/);
  });
});

// A run that ends red reads the registry up to the full retry budget; the
// stubbed sleep returns at once, but every read still starts two processes.
describe("publish-npm.yml latest check, executed", { timeout: 30000 }, () => {
  // Stub npm. The version list is STUB_VERSIONS, except for the first
  // STUB_HIDE_READS reads of the registry (one dist-tags read per attempt of
  // the check), which return STUB_VERSIONS_EARLY: the registry before npm has
  // finished processing a publish. The first STUB_VIEW_FAIL_READS reads fail
  // outright. Every publish call is recorded with its arguments.
  const stubNpm = `#!/usr/bin/env bash
case "$*" in
  publish*)
    echo "$*" >> "$STUB_DIR/publish-calls"
    touch "$STUB_DIR/published"
    [ "\${STUB_PUBLISH_FAIL:-0}" = 1 ] && exit 1
    exit 0;;
  *dist.attestations*) echo sigstore;;
  *"dist-tags --json"*)
    n=$(( $(cat "$STUB_DIR/reads" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$STUB_DIR/reads"
    [ "$n" -le "\${STUB_VIEW_FAIL_READS:-0}" ] && exit 1
    if [ -n "$STUB_LATEST" ]; then echo "{\\"latest\\":\\"$STUB_LATEST\\"}"; else echo "{}"; fi;;
  *"versions --json"*)
    n=$(cat "$STUB_DIR/reads" 2>/dev/null || echo 0)
    if [ "$n" -le "\${STUB_HIDE_READS:-0}" ]; then echo "$STUB_VERSIONS_EARLY"; else echo "$STUB_VERSIONS"; fi;;
  *"@"*" version"*)
    if [ "\${STUB_PRESENT:-0}" = 1 ] || [ -f "$STUB_DIR/published" ]; then echo "$VERSION"; exit 0; fi
    exit 1;;
esac
`;

  interface Run {
    status: number | null;
    stdout: string;
    stderr: string;
    publishCalls: string[];
    sleeps: number[];
    reads: number;
  }

  const lines = (file: string) =>
    existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter(Boolean)
      : [];

  const runStep = (env: Record<string, string>, withScripts = true): Run => {
    const dir = mkdtempSync(join(tmpdir(), "publish-latest-"));
    try {
      const bin = join(dir, "bin");
      const ws = join(dir, "ws");
      const pkgDir = join(ws, "packages", "demo");
      mkdirSync(bin, { recursive: true });
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(bin, "npm"), stubNpm);
      // The planned waiting is read from the recorded sleep arguments; the
      // stub returns at once.
      writeFileSync(
        join(bin, "sleep"),
        '#!/usr/bin/env bash\necho "$1" >> "$STUB_DIR/sleeps"\nexit 0\n',
      );
      chmodSync(join(bin, "npm"), 0o755);
      chmodSync(join(bin, "sleep"), 0o755);
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "demo", version: "0.2.0" }),
      );
      // The tagged tree may predate the scripts; only the workflow's own
      // revision (the _publish-scripts checkout) is guaranteed to carry them.
      mkdirSync(join(ws, "_publish-scripts", ".github"), { recursive: true });
      cpSync(scriptsDir, join(ws, "_publish-scripts", ".github", "scripts"), {
        recursive: true,
      });
      if (withScripts) {
        mkdirSync(join(ws, ".github"), { recursive: true });
        cpSync(scriptsDir, join(ws, ".github", "scripts"), { recursive: true });
      }
      const r = spawnSync("bash", ["-e", "-c", body], {
        cwd: pkgDir,
        encoding: "utf8",
        timeout: 60000,
        killSignal: "SIGKILL",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          STUB_DIR: dir,
          GITHUB_WORKSPACE: ws,
          VERSION: "0.2.0",
          STUB_VERSIONS: '["0.1.0","0.2.0"]',
          STUB_VERSIONS_EARLY: '["0.1.0"]',
          ...env,
        },
      });
      // A timeout or spawn failure surfaces as r.error, never as a status.
      expect(r.error).toBeUndefined();
      return {
        status: r.status,
        stdout: r.stdout,
        stderr: r.stderr,
        publishCalls: lines(join(dir, "publish-calls")),
        sleeps: lines(join(dir, "sleeps")).map(Number),
        reads: Number(lines(join(dir, "reads")).at(-1) ?? 0),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  it("idempotent re-run with latest on the highest version passes", () => {
    const r = runStep({ STUB_PRESENT: "1", STUB_LATEST: "0.2.0" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("the highest stable version");
  });

  it("idempotent re-run with latest lagging fails and names the repair", () => {
    const r = runStep({ STUB_PRESENT: "1", STUB_LATEST: "0.1.0" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("expected 0.2.0");
    expect(r.stderr).toContain("npm-dist-tag.yml");
  });

  it("a fresh publish with latest lagging fails", () => {
    const r = runStep({ STUB_LATEST: "0.1.0" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("expected 0.2.0");
  });

  it("a fresh publish with latest on the highest version passes", () => {
    expect(runStep({ STUB_LATEST: "0.2.0" }).status).toBe(0);
  });

  it("the landed-despite-error path checks latest too", () => {
    expect(
      runStep({ STUB_PUBLISH_FAIL: "1", STUB_LATEST: "0.2.0" }).status,
    ).toBe(0);
    const bad = runStep({ STUB_PUBLISH_FAIL: "1", STUB_LATEST: "0.1.0" });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("expected 0.2.0");
  });

  it("a tagged tree that predates the scripts still passes on a correct registry", () => {
    const r = runStep({ STUB_PRESENT: "1", STUB_LATEST: "0.2.0" }, false);
    expect(r.status).toBe(0);
  });

  it("an unreadable registry fails as 'could not verify', without the repair hint", () => {
    const r = runStep({
      STUB_PRESENT: "1",
      STUB_VIEW_FAIL_READS: "99",
      STUB_LATEST: "0.2.0",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("could not verify");
    expect(r.stderr).not.toContain(
      "is not on its highest published stable version",
    );
    expect(r.stderr).not.toContain("not in the registry's version list");
    // An unreadable registry is read for the same several minutes.
    expect(total(r.sleeps)).toBeGreaterThanOrEqual(5 * 60);
    expect(total(r.sleeps)).toBeLessThanOrEqual(10 * 60);
  });

  it("a real mismatch fails with the repair hint, not 'could not verify'", () => {
    const r = runStep({ STUB_PRESENT: "1", STUB_LATEST: "0.1.0" });
    expect(r.stderr).toContain(
      "is not on its highest published stable version",
    );
    expect(r.stderr).not.toContain("could not verify");
    expect(r.stderr).not.toContain("not in the registry's version list");
  });

  describe("the version of the run must be listed", () => {
    // A registry that never lists 0.2.0 while `latest` still sits on the
    // previous version, which the old check accepted. One row per success
    // path of the step.
    const paths: Array<[string, Record<string, string>]> = [
      ["fresh publish", {}],
      ["already on the registry", { STUB_PRESENT: "1" }],
      ["landed despite a non-zero publish exit", { STUB_PUBLISH_FAIL: "1" }],
    ];
    for (const [name, pathEnv] of paths) {
      it(`${name}: fails with the missing-version error`, () => {
        const r = runStep({
          ...pathEnv,
          STUB_LATEST: "0.1.0",
          STUB_VERSIONS: '["0.1.0"]',
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(
          /::error::demo@0\.2\.0 is not in the registry/,
        );
        expect(r.stderr).toContain("npm may still be processing it");
        expect(r.stderr).toContain("npm view demo versions");
        expect(r.stderr).toContain("re-run this workflow later");
        expect(r.stderr).not.toContain("could not verify");
        expect(r.stderr).not.toContain("npm-dist-tag.yml");
        expect(r.stderr).not.toContain("Move an npm dist-tag");
      });
    }

    it("keeps reading for 5 to 10 minutes of planned waiting, and the job timeout leaves room for it", () => {
      const r = runStep({
        STUB_PRESENT: "1",
        STUB_LATEST: "0.2.0",
        STUB_VERSIONS: '["0.1.0"]',
      });
      expect(r.status).toBe(1);
      expect(total(r.sleeps)).toBeGreaterThanOrEqual(5 * 60);
      expect(total(r.sleeps)).toBeLessThanOrEqual(10 * 60);
      // One read per attempt, none after the last one.
      expect(r.reads).toBe(r.sleeps.length + 1);
      // The wait comes on top of npm ci, build and the package's own tests
      // (the longest suite runs 10 minutes on a CI runner) with a margin.
      expect((job["timeout-minutes"] ?? 0) * 60).toBeGreaterThanOrEqual(
        total(r.sleeps) + 20 * 60,
      );
    });

    it("passes as soon as the version is listed, without waiting further", () => {
      const r = runStep({
        STUB_PRESENT: "1",
        STUB_LATEST: "0.2.0",
        STUB_HIDE_READS: "3",
      });
      expect(r.status).toBe(0);
      expect(r.reads).toBe(4);
      expect(r.sleeps).toHaveLength(3);
      expect(r.stdout).toContain("the highest stable version");
    });

    it("keeps reading through an unreadable registry and then passes", () => {
      const r = runStep({
        STUB_PRESENT: "1",
        STUB_LATEST: "0.2.0",
        STUB_VIEW_FAIL_READS: "2",
      });
      expect(r.status).toBe(0);
      expect(r.sleeps).toHaveLength(2);
    });
  });

  describe("versions below latest and prereleases", () => {
    // [name, version of the run, versions listed, latest, expected status]
    const rows: Array<[string, string, string, string, number]> = [
      [
        "a listed backport below latest passes",
        "0.1.5",
        '["0.1.0","0.1.5","0.2.0"]',
        "0.2.0",
        0,
      ],
      [
        "a listed prerelease with latest on the highest stable version passes",
        "0.3.0-rc.1",
        '["0.1.0","0.2.0","0.3.0-rc.1"]',
        "0.2.0",
        0,
      ],
      [
        "a prerelease that is not listed fails",
        "0.3.0-rc.2",
        '["0.1.0","0.2.0","0.3.0-rc.1"]',
        "0.2.0",
        1,
      ],
      [
        "a package with only prereleases passes",
        "0.1.0-rc.1",
        '["0.1.0-rc.1"]',
        "",
        0,
      ],
      [
        "a version with +build metadata is found under its stripped name",
        "0.2.0+build.5",
        '["0.1.0","0.2.0"]',
        "0.2.0",
        0,
      ],
    ];
    for (const [name, version, listed, latest, status] of rows) {
      it(name, () => {
        const r = runStep({
          VERSION: version,
          STUB_PRESENT: "1",
          STUB_VERSIONS: listed,
          STUB_LATEST: latest,
        });
        expect(r.status).toBe(status);
      });
    }
  });

  describe("dist-tag of the publish call", () => {
    // [version, listed after publish, latest, publish arguments]
    const rows: Array<[string, string, string, string]> = [
      ["0.2.0", '["0.1.0","0.2.0"]', "0.2.0", "--access public --provenance"],
      [
        "0.3.0-rc.1",
        '["0.2.0","0.3.0-rc.1"]',
        "0.2.0",
        "--access public --provenance --tag next",
      ],
      [
        "0.3.0-rc.1+build.5",
        '["0.2.0","0.3.0-rc.1"]',
        "0.2.0",
        "--access public --provenance --tag next",
      ],
      [
        "0.2.0+build-5",
        '["0.1.0","0.2.0"]',
        "0.2.0",
        "--access public --provenance",
      ],
      [
        "0.2.0+build.5",
        '["0.1.0","0.2.0"]',
        "0.2.0",
        "--access public --provenance",
      ],
    ];
    for (const [version, listed, latest, args] of rows) {
      it(`${version} is published with: ${args}`, () => {
        const r = runStep({
          VERSION: version,
          STUB_VERSIONS: listed,
          STUB_LATEST: latest,
        });
        expect(r.status).toBe(0);
        expect(r.publishCalls).toEqual([`publish ${args}`]);
        expect(r.publishCalls.join("\n")).not.toContain("latest");
      });
    }

    it("a prerelease publish that lands despite an error keeps its tag on every attempt", () => {
      const r = runStep({
        VERSION: "0.3.0-rc.1",
        STUB_PUBLISH_FAIL: "1",
        STUB_VERSIONS: '["0.2.0","0.3.0-rc.1"]',
        STUB_LATEST: "0.2.0",
      });
      expect(r.status).toBe(0);
      expect(r.publishCalls).toEqual([
        "publish --access public --provenance --tag next",
      ]);
    });
  });
});
