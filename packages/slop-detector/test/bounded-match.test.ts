import { describe, it, expect, vi, afterEach } from "vitest";
import {
  MATCH_TIMEOUT_MS,
  boundMs,
  compiledPattern,
  describePattern,
  execAllBounded,
  regexPattern,
  runWithBoundReports,
  testEachBounded,
  testStandalone,
} from "../src/util/bounded-match.js";
import { globsMatchBounded, isCheapGlob } from "../src/util/file-kind.js";
import { findAllRegex } from "../src/util/text.js";
import { defaultConfig } from "../src/config.js";

// The processor clock the bound reads, replaced for the tests that need one (a
// busy machine cannot be arranged in a test). Unset, the real clock is read.
const clock = vi.hoisted(() => ({
  cpuMs: undefined as (() => number) | undefined,
}));
vi.mock("../src/util/bounded-parse.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/util/bounded-parse.js")>();
  const runParseBounded: typeof actual.runParseBounded = (ms, begin, hooks) =>
    actual.runParseBounded(ms, begin, { cpuMs: clock.cpuMs, ...hooks });
  return { ...actual, runParseBounded };
});

// On a busy machine a call may take up to 21 times its bound in wall time.
vi.setConfig({ testTimeout: 60_000 });

// A call that runs out of time costs the bound once for the batch and once
// more for the pattern that is run alone. The assertions count processor time,
// which waiting for a processor does not add to; this leaves room for the
// further attempts of a starved call and for a slow core.
const RUN_CPU_MS = MATCH_TIMEOUT_MS * 10;

const HEAVY_INPUT = `${"a".repeat(50_000)}b`;
const OVER_BOUND_SHAPES = ["(a|a)*x", "((a|)(a|))+x", "a+a+x", "((a+){2}){2}x"];

function timed<T>(run: () => T): { value: T; cpuMs: number } {
  const before = process.cpuUsage();
  const value = run();
  const used = process.cpuUsage(before);
  return { value, cpuMs: (used.user + used.system) / 1000 };
}

describe("testEachBounded", () => {
  it("answers per pattern whether it matches at least one input", () => {
    const config = defaultConfig();
    const patterns = [
      regexPattern("review.allow", "foo", ""),
      regexPattern("review.allow", "^bar$", ""),
      regexPattern("review.allow", "baz", ""),
    ];
    expect(testEachBounded(config, patterns, ["a foo b", "barn", "x"])).toEqual(
      [true, false, false],
    );
    expect(testEachBounded(config, patterns, [])).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("matches the same inputs a direct test matches, flags aside", () => {
    const sources = ["^a+$", "b|c", "(?:ab)+", "\\d{2,}", "[^x]y"];
    const inputs = ["aaa", "xyz", "abab", "7", "99", "zy", "xy", ""];
    const config = defaultConfig();
    for (const source of sources) {
      for (const input of inputs) {
        const direct = new RegExp(source).test(input);
        const bounded = testEachBounded(
          config,
          [regexPattern("review.allow", source, "")],
          [input],
        )[0];
        expect(bounded, `${source} on ${JSON.stringify(input)}`).toBe(direct);
      }
    }
  });

  it("treats a pattern that does not finish as not matching, and reports it once", () => {
    const config = defaultConfig();
    const heavy = regexPattern("review.allow", OVER_BOUND_SHAPES[0], "");
    const fine = regexPattern("review.allow", "a{3}", "");
    const first = timed(() =>
      runWithBoundReports(config, () =>
        testEachBounded(config, [heavy, fine], [HEAVY_INPUT]),
      ),
    );
    expect(first.value.value).toEqual([false, true]);
    expect(first.value.reports).toHaveLength(1);
    expect(first.value.reports[0]).toContain("review.allow pattern");
    expect(first.value.reports[0]).toContain(OVER_BOUND_SHAPES[0]);
    expect(first.cpuMs).toBeLessThan(RUN_CPU_MS);

    // The pattern is disabled for the rest of the config's life: no second
    // report, and no second wait.
    const second = timed(() =>
      runWithBoundReports(config, () =>
        testEachBounded(config, [heavy, fine], [HEAVY_INPUT]),
      ),
    );
    expect(second.value.value).toEqual([false, true]);
    expect(second.value.reports).toEqual([]);
    // A second wait would show as most of a bound of processor time.
    expect(second.cpuMs).toBeLessThan(MATCH_TIMEOUT_MS / 2);
  });

  it("reports each of two over-bound patterns, and a pattern listed twice once", () => {
    const config = defaultConfig();
    const a = regexPattern("review.allow", OVER_BOUND_SHAPES[0], "");
    const b = regexPattern("review.allow", OVER_BOUND_SHAPES[2], "");
    const { value, cpuMs } = timed(() =>
      runWithBoundReports(config, () =>
        testEachBounded(config, [a, b, a], [HEAVY_INPUT]),
      ),
    );
    expect(value.value).toEqual([false, false, false]);
    expect(value.reports).toHaveLength(2);
    expect(value.reports.filter((r) => r.includes("(a|a)*x"))).toHaveLength(1);
    expect(value.reports.filter((r) => r.includes("a+a+x"))).toHaveLength(1);
    expect(cpuMs).toBeLessThan(RUN_CPU_MS * 2);
  });

  it("reports the same pattern in two fields separately", () => {
    const config = defaultConfig();
    const { value, reports } = runWithBoundReports(config, () => [
      testEachBounded(
        config,
        [regexPattern("review.allow", OVER_BOUND_SHAPES[0], "")],
        [HEAVY_INPUT],
      ),
      testEachBounded(
        config,
        [regexPattern("placement.allow", OVER_BOUND_SHAPES[0], "")],
        [HEAVY_INPUT],
      ),
    ]);
    expect(value).toEqual([[false], [false]]);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toContain("review.allow pattern");
    expect(reports[1]).toContain("placement.allow pattern");
  });

  it.each(OVER_BOUND_SHAPES)("stops %s inside the bound", (shape) => {
    const config = defaultConfig();
    const { value, cpuMs } = timed(() =>
      runWithBoundReports(config, () =>
        testEachBounded(
          config,
          [regexPattern("review.allow", shape, "")],
          [HEAVY_INPUT],
        ),
      ),
    );
    expect(value.value).toEqual([false]);
    expect(value.reports).toHaveLength(1);
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
  });

  it("keeps the engine synchronous: the call returns a plain array", () => {
    const out = testEachBounded(
      undefined,
      [regexPattern("review.allow", "a", "")],
      ["a"],
    );
    expect(Array.isArray(out)).toBe(true);
  });

  it("passes the pattern and the input as values, never as script source", () => {
    // A pattern or an input that looks like script text is only ever data.
    const config = defaultConfig();
    const source = "\\); process.exit\\(1\\); \\(";
    const out = testEachBounded(
      config,
      [regexPattern("review.allow", source, "")],
      ["x); process.exit(1); (y", "'; throw new Error('input')"],
    );
    expect(out).toEqual([true]);
  });
});

describe("execAllBounded", () => {
  const lines = ["none here", "ab ab ab", "", "xaby", `${"z".repeat(10)}ab`];

  it("finds the matches findAllRegex finds, in the same order", () => {
    const config = defaultConfig();
    const sources = ["ab", "a|b", "\\b", "(?=a)", "z+"];
    for (const source of sources) {
      const expected: Array<{ input: number; index: number; match: string }> =
        [];
      const re = new RegExp(source, "g");
      lines.forEach((line, input) => {
        for (const m of findAllRegex(line, re)) {
          expected.push({ input, index: m.index, match: m.match });
        }
      });
      const got = execAllBounded(
        config,
        [regexPattern("placement.markers", source, "g")],
        lines,
      )[0];
      expect(got, source).toEqual(expected);
    }
  });

  it("keeps the first maxPerPattern matches of each pattern, across inputs and chunks", () => {
    const config = defaultConfig();
    const small = ["ab ab ab", "ab ab"];
    const capped = execAllBounded(
      config,
      [
        regexPattern("placement.markers", "ab", "g"),
        regexPattern("placement.markers", "y", "g"),
      ],
      small,
      4,
    );
    expect(capped[0]).toEqual([
      { input: 0, index: 0, match: "ab" },
      { input: 0, index: 3, match: "ab" },
      { input: 0, index: 6, match: "ab" },
      { input: 1, index: 0, match: "ab" },
    ]);
    expect(capped[1]).toEqual([]);
    // Two inputs too large for one chunk: the cap holds over the whole call.
    const big = `${"ab ".repeat(100_000)}`;
    const got = execAllBounded(
      config,
      [regexPattern("placement.markers", "ab", "g")],
      [big, big, big],
      7,
    )[0];
    expect(got).toHaveLength(7);
    expect(got.every((m) => m.input === 0)).toBe(true);
    // No cap given: every match is kept.
    expect(
      execAllBounded(
        config,
        [regexPattern("placement.markers", "ab", "g")],
        small,
      )[0],
    ).toHaveLength(5);
  });

  it("never returns more than maxPerPattern when the inputs span several chunks", () => {
    // Each input is a chunk of its own (200,000 characters, two do not fit in
    // one chunk of 262,144) with five matches: a cap of seven is reached in
    // the second chunk, which alone could contribute five more.
    const config = defaultConfig();
    const input = `${"ab ".repeat(5)}${"q".repeat(200_000)}`;
    const got = execAllBounded(
      config,
      [regexPattern("placement.markers", "ab", "g")],
      [input, input, input],
      7,
    )[0];
    expect(got).toHaveLength(7);
    expect(got.map((m) => m.input)).toEqual([0, 0, 0, 0, 0, 1, 1]);
  });

  it("stops scanning once the cap is reached, so the rest of the input costs nothing", () => {
    // The first match comes before a run that this pattern backtracks on for
    // far longer than the bound: with the cap the scan never gets there.
    const config = defaultConfig();
    const { value, reports } = runWithBoundReports(config, () =>
      execAllBounded(
        config,
        [regexPattern("placement.markers", "b|a+a+x", "g")],
        [`b${HEAVY_INPUT}`],
        1,
      ),
    );
    expect(value[0]).toEqual([{ input: 0, index: 0, match: "b" }]);
    expect(reports).toEqual([]);
  });

  it("returns the matches per pattern", () => {
    const got = execAllBounded(
      defaultConfig(),
      [
        regexPattern("placement.markers", "ab", "g"),
        regexPattern("placement.markers", "y", "g"),
      ],
      lines,
    );
    expect(got.map((m) => m.length)).toEqual([5, 1]);
    expect(got[1][0]).toEqual({ input: 3, index: 3, match: "y" });
  });

  it("numbers inputs across the chunks it splits a long list into", () => {
    const big = "q".repeat(200_000);
    const inputs = [big, "needle", big, big, "needle"];
    const got = execAllBounded(
      defaultConfig(),
      [regexPattern("placement.markers", "needle", "g")],
      inputs,
    )[0];
    expect(got.map((m) => m.input)).toEqual([1, 4]);
  });

  it("gives a pattern that does not finish no matches and keeps the others", () => {
    const config = defaultConfig();
    const { value, cpuMs } = timed(() =>
      runWithBoundReports(config, () =>
        execAllBounded(
          config,
          [
            regexPattern("placement.markers", OVER_BOUND_SHAPES[2], "g"),
            regexPattern("placement.markers", "b", "g"),
          ],
          [HEAVY_INPUT, "b"],
        ),
      ),
    );
    expect(value.value[0]).toEqual([]);
    expect(value.value[1].map((m) => m.input)).toEqual([0, 1]);
    expect(value.reports).toHaveLength(1);
    expect(value.reports[0]).toContain("placement.markers pattern");
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
  });

  it("scans many inputs with one pattern without reporting it", () => {
    const config = defaultConfig();
    const many = Array.from({ length: 5000 }, (_, i) => `line ${i} ab`);
    const { value, reports } = runWithBoundReports(config, () =>
      execAllBounded(
        config,
        [regexPattern("placement.markers", "ab", "g")],
        many,
      ),
    );
    expect(value[0]).toHaveLength(5000);
    expect(reports).toEqual([]);
  });
});

describe("testStandalone", () => {
  it("answers a plain test", () => {
    expect(testStandalone(/a/, "cat")).toBe(true);
    expect(testStandalone(/a/, "dog")).toBe(false);
  });

  it("reports a test that does not finish", () => {
    const { value, cpuMs } = timed(() =>
      testStandalone(new RegExp(OVER_BOUND_SHAPES[0]), HEAVY_INPUT),
    );
    expect(value).toBe("timeout");
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
  });
});

describe("the match bound counts processor time", () => {
  afterEach(() => {
    clock.cpuMs = undefined;
  });

  /**
   * `/ab/` whose calls of `exec` (which `test` goes through) stand in for a
   * match that waits for a processor: call number n spins for `waits[n][0]` ms
   * of wall time, for which the clock counts `waits[n][1]` ms.
   */
  function waitingPattern(flags: "" | "g", waits: Array<[number, number]>) {
    const re = new RegExp("ab", flags);
    let calls = 0;
    let used = 0;
    clock.cpuMs = () => used;
    re.exec = (input) => {
      const [wallMs, processorMs] = waits[calls++] ?? [0, 0];
      used += processorMs;
      const end = Date.now() + wallMs;
      while (Date.now() < end) {
        // waiting
      }
      return RegExp.prototype.exec.call(re, input);
    };
    const pattern = compiledPattern("review.allow", "ab", re);
    return { re, pattern, calls: () => calls };
  }
  type Waiting = ReturnType<typeof waitingPattern>;

  describe.each([
    {
      user: "testEachBounded",
      flags: "" as const,
      match: (config: object, w: Waiting): unknown =>
        testEachBounded(config, [w.pattern], ["ab"]),
      finished: [true] as unknown,
      overBound: [false] as unknown,
      reports: 1,
      execsPerMatch: 1,
    },
    {
      user: "execAllBounded",
      flags: "g" as const,
      match: (config: object, w: Waiting): unknown =>
        execAllBounded(config, [w.pattern], ["ab"]),
      finished: [[{ input: 0, index: 0, match: "ab" }]],
      overBound: [[]],
      reports: 1,
      // The match, then the call that finds no further one.
      execsPerMatch: 2,
    },
    {
      // The empty-string test at config load: no run, so no report.
      user: "testStandalone",
      flags: "" as const,
      match: (_config: object, w: Waiting): unknown =>
        testStandalone(w.re, "ab"),
      finished: true,
      overBound: "timeout",
      reports: 0,
      execsPerMatch: 1,
    },
  ])("$user", (row) => {
    it.each<[string, Array<[number, number]>, number, boolean]>([
      // [name, [wall ms, processor ms] per interrupted attempt, how many are
      // interrupted, whether a later attempt finishes]. The bound is 251 ms;
      // the second attempt of a starved call gets four times that.
      ["waited for a processor, then finishes", [[600, 10]], 1, true],
      ["had its processor time", [[2000, 250]], 1, false],
      [
        "does not finish while the processor clock barely moves",
        [
          [8000, 1],
          [8000, 1],
          [8000, 1],
        ],
        3,
        false,
      ],
    ])("a match that %s", (_name, waits, interrupted, finishes) => {
      const config = defaultConfig();
      const waiting = waitingPattern(row.flags, waits);
      const run = () =>
        runWithBoundReports(config, () => row.match(config, waiting));
      const first = run();
      expect(first.value).toEqual(finishes ? row.finished : row.overBound);
      expect(first.reports).toHaveLength(finishes ? 0 : row.reports);
      expect(waiting.calls()).toBe(
        interrupted + (finishes ? row.execsPerMatch : 0),
      );
      if (finishes || row.reports === 0) return;
      expect(first.reports[0]).toContain(
        `review.allow pattern "ab" did not finish within the ${MATCH_TIMEOUT_MS} ms match bound`,
      );
      // Disabled for the rest of the run: not matched again.
      const second = run();
      expect(second.value).toEqual(row.overBound);
      expect(second.reports).toEqual([]);
      expect(waiting.calls()).toBe(interrupted);
    });
  });

  it.each<
    [string, Array<[number, number]>, (w: Waiting, config: object) => unknown]
  >([
    [
      "the batch",
      [],
      (w, config) => testEachBounded(config, [w.pattern], ["ab"]),
    ],
    [
      "a pattern run alone",
      // The batch is over the bound first, so each pattern is then run alone.
      [[2000, 250]],
      (w, config) =>
        testEachBounded(
          config,
          [w.pattern, regexPattern("review.allow", "b", "")],
          ["ab"],
        ),
    ],
    ["testStandalone", [], (w) => testStandalone(w.re, "ab")],
  ])("passes on what a match throws in %s", (_name, waits, match) => {
    const config = defaultConfig();
    const waiting = waitingPattern("", waits);
    const exec = waiting.re.exec;
    let calls = 0;
    waiting.re.exec = (input) => {
      if (calls++ < waits.length) return exec.call(waiting.re, input);
      throw new RangeError("from the match");
    };
    expect(() =>
      runWithBoundReports(config, () => match(waiting, config)),
    ).toThrow("from the match");
  });

  it("returns the matches of an undisturbed call when it starts a match again, none twice", () => {
    const inputs = ["ab ab", "ab"];
    // The first attempt is interrupted on the second input, after it has
    // collected the matches of the other pattern and of the first input.
    const waiting = waitingPattern("g", [
      [0, 0],
      [0, 0],
      [0, 0],
      [600, 10],
    ]);
    const got = execAllBounded(
      defaultConfig(),
      [regexPattern("placement.markers", "a", "g"), waiting.pattern],
      inputs,
    );
    // Four calls before the interruption, then all five again.
    expect(waiting.calls()).toBe(9);
    expect(got).toEqual([
      [
        { input: 0, index: 0, match: "a" },
        { input: 0, index: 3, match: "a" },
        { input: 1, index: 0, match: "a" },
      ],
      [
        { input: 0, index: 0, match: "ab" },
        { input: 0, index: 3, match: "ab" },
        { input: 1, index: 0, match: "ab" },
      ],
    ]);
  });
});

describe("runWithBoundReports", () => {
  it("hands the reports to the outermost run only", () => {
    const config = defaultConfig();
    const outer = runWithBoundReports(config, () => {
      const inner = runWithBoundReports(config, () =>
        testEachBounded(
          config,
          [regexPattern("review.allow", OVER_BOUND_SHAPES[2], "")],
          [HEAVY_INPUT],
        ),
      );
      expect(inner.reports).toEqual([]);
      return inner.value;
    });
    expect(outer.value).toEqual([false]);
    expect(outer.reports).toHaveLength(1);
  });

  it("keeps a separate state per config object", () => {
    const pattern = regexPattern("review.allow", OVER_BOUND_SHAPES[2], "");
    const reportsOf = (config: object) =>
      runWithBoundReports(config, () =>
        testEachBounded(config, [pattern], [HEAVY_INPUT]),
      ).reports;
    expect(reportsOf(defaultConfig())).toHaveLength(1);
    expect(reportsOf(defaultConfig())).toHaveLength(1);
  });

  it("drops the pending reports of a run that throws", () => {
    const config = defaultConfig();
    expect(() =>
      runWithBoundReports(config, () => {
        testEachBounded(
          config,
          [regexPattern("review.allow", OVER_BOUND_SHAPES[2], "")],
          [HEAVY_INPUT],
        );
        throw new Error("boom");
      }),
    ).toThrow("boom");
    // The pattern stays disabled, and nothing from the failed run lingers.
    expect(runWithBoundReports(config, () => 0).reports).toEqual([]);
  });
});

describe("describePattern", () => {
  it("escapes control characters and cuts a long pattern", () => {
    expect(describePattern("a\nb\u001b[31m ")).toBe(
      "a\\u000ab\\u001b[31m\\u2028",
    );
    const cut = describePattern("x".repeat(500));
    expect(cut).toBe(`${"x".repeat(80)}...`);
  });
});

describe("globsMatchBounded", () => {
  const eightWildcards = "*a*a*a*a*a*a*a*b";
  const longName = "a".repeat(60);

  it("matches an ordinary glob without the time bound", () => {
    const config = defaultConfig();
    expect(
      globsMatchBounded(
        config,
        "ignorePaths",
        ["**/dist/**", "src/*.ts"],
        ["pkg/dist/x.js"],
      ),
    ).toEqual([true, false]);
    expect(
      globsMatchBounded(
        config,
        "ignorePaths",
        ["src/*.ts"],
        ["nope", "src/a.ts"],
      ),
    ).toEqual([true]);
    expect(globsMatchBounded(config, "ignorePaths", [], ["x"])).toEqual([]);
    expect(globsMatchBounded(config, "ignorePaths", ["x"], [])).toEqual([
      false,
    ]);
  });

  it("stops a glob at the wildcard cap on a long name inside the bound", () => {
    const config = defaultConfig();
    const { value, cpuMs } = timed(() =>
      runWithBoundReports(config, () =>
        globsMatchBounded(
          config,
          "ignorePaths",
          [eightWildcards, "**/*.md"],
          [`${longName}.md`],
        ),
      ),
    );
    expect(value.value).toEqual([false, true]);
    expect(value.reports).toHaveLength(1);
    expect(value.reports[0]).toContain(
      `ignorePaths pattern "${eightWildcards}"`,
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
  });

  it("answers a glob that runs long but finishes", () => {
    const config = defaultConfig();
    const miss = runWithBoundReports(config, () =>
      globsMatchBounded(
        config,
        "ignorePaths",
        [eightWildcards],
        ["a/a/a/a/a/a/a/b", "xb"],
      ),
    );
    expect(miss.value).toEqual([false]);
    expect(miss.reports).toEqual([]);
    const hit = runWithBoundReports(config, () =>
      globsMatchBounded(
        config,
        "ignorePaths",
        [eightWildcards],
        ["aaaaaaaaab"],
      ),
    );
    expect(hit.value).toEqual([true]);
    expect(hit.reports).toEqual([]);
  });

  it("notices a list edited in place", () => {
    const config = defaultConfig();
    const globs = ["one/*"];
    expect(globsMatchBounded(config, "ignorePaths", globs, ["two/x"])).toEqual([
      false,
    ]);
    globs[0] = "two/*";
    expect(globsMatchBounded(config, "ignorePaths", globs, ["two/x"])).toEqual([
      true,
    ]);
  });
});

describe("isCheapGlob", () => {
  it("lets the built-in and typical globs skip the bound on ordinary paths", () => {
    // `**/node_modules/**` and `packages/*/docs/*.md` carry two wildcards.
    expect(isCheapGlob(2, 120)).toBe(true);
    expect(isCheapGlob(2, 240)).toBe(true);
    expect(isCheapGlob(1, 10_000)).toBe(true);
    expect(isCheapGlob(0, 100_000)).toBe(true);
  });

  it("sends a glob with many wildcards, or a very long input, to the bound", () => {
    expect(isCheapGlob(8, 60)).toBe(false);
    expect(isCheapGlob(4, 60)).toBe(false);
    expect(isCheapGlob(2, 1000)).toBe(false);
  });

  it("holds for the worst input of a glob it lets through", () => {
    // For each wildcard count, the longest all-`a` input the estimate lets
    // through must still match (or fail) far inside the bound.
    for (const [glob, wildcards] of [
      ["*a*a*b", 2],
      ["*a*a*a*b", 3],
      ["*a*a*a*a*b", 4],
      ["**/*a*a*b", 3],
    ] as const) {
      let n = 0;
      while (isCheapGlob(wildcards, n + 1)) n++;
      const config = defaultConfig();
      const { cpuMs } = timed(() =>
        globsMatchBounded(config, "ignorePaths", [glob], ["a".repeat(n)]),
      );
      expect(cpuMs, `${glob} at ${n}`).toBeLessThan(MATCH_TIMEOUT_MS);
    }
  });
});

describe("boundMs", () => {
  it("is the base bound for no work and for work below one extra millisecond's worth", () => {
    expect(boundMs(0, 1)).toBe(MATCH_TIMEOUT_MS);
    expect(boundMs(0, 5)).toBe(MATCH_TIMEOUT_MS);
    expect(boundMs(1, 0)).toBe(MATCH_TIMEOUT_MS);
  });

  it("grows by one millisecond per 50,000 characters of inputs times patterns, rounded up", () => {
    expect(boundMs(1, 1)).toBe(MATCH_TIMEOUT_MS + 1);
    expect(boundMs(50_000, 1)).toBe(MATCH_TIMEOUT_MS + 1);
    expect(boundMs(50_001, 1)).toBe(MATCH_TIMEOUT_MS + 2);
    expect(boundMs(262_144, 3)).toBe(MATCH_TIMEOUT_MS + 16);
    expect(boundMs(100_000, 4)).toBe(MATCH_TIMEOUT_MS + 8);
  });

  it("counts both factors: more patterns or more characters raise it", () => {
    expect(boundMs(200_000, 2)).toBeGreaterThan(boundMs(200_000, 1));
    expect(boundMs(400_000, 2)).toBeGreaterThan(boundMs(200_000, 2));
  });
});
