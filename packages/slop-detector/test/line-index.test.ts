import { describe, it, expect } from "vitest";
import { checkText } from "../src/engine.js";
import { defaultConfig } from "../src/config.js";
import { allPacks } from "../src/packs/registry.js";
import {
  lineIndexBuildCount,
  lineIndexWorkCount,
  offsetToLineCol,
} from "../src/util/text.js";

const TIMEOUT_MS = 60000;

// The scan the index replaced, kept as the oracle for the positions.
function scanOffsetToLineCol(text: string, offset: number) {
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      lastNewline = i;
    }
  }
  return { line, column: offset - lastNewline };
}

describe("offsetToLineCol", () => {
  const texts: Record<string, string> = {
    empty: "",
    "single line, no newline": "abc",
    "final line without newline": "one\ntwo\nthree",
    "trailing newline": "one\ntwo\n",
    "only newlines": "\n\n\n",
    CRLF: "one\r\ntwo\r\n\r\nfour",
    "lone CR": "one\rtwo\nthree",
    BOM: "\uFEFFon: push\njobs:\n  j: {}\n",
    "multi-byte and surrogate pairs":
      "café \u{1F600}x\n\u{1F468}\u200D\u{1F469} y\n中文",
    "lone surrogate": "a\uD83Db\nc",
  };

  for (const [name, text] of Object.entries(texts)) {
    it(`matches the per-offset scan at every offset, ${name}`, () => {
      // From before the start to past the end, so the line starts, the
      // line ends, EOF and the out-of-range offsets are all covered.
      for (let offset = -2; offset <= text.length + 3; offset++) {
        expect(offsetToLineCol(text, offset), `offset ${offset}`).toEqual(
          scanOffsetToLineCol(text, offset),
        );
      }
    });
  }

  it("answers correctly when two different texts alternate", () => {
    // The last pair has the same length but different newline positions,
    // so a cache keyed by anything short of the content would answer wrong.
    const pairs: Array<[string, string]> = [
      ["a\nbb\nccc", "xxxx\ny"],
      ["ab\ncd\nef", "abc\nd\nef"],
    ];
    for (const [a, b] of pairs) {
      for (let offset = 0; offset <= a.length + 1; offset++) {
        expect(offsetToLineCol(a, offset), `a@${offset}`).toEqual(
          scanOffsetToLineCol(a, offset),
        );
        expect(offsetToLineCol(b, offset), `b@${offset}`).toEqual(
          scanOffsetToLineCol(b, offset),
        );
      }
    }
  });

  it("does not compare the whole text on every lookup with an equal copy", () => {
    // A copy with the same content is a different string object. Comparing
    // it with the cached one reads the whole text, so lookups that keep
    // using the copy must be answered by identity after the first one.
    // Processor time is compared with a run on one object in the same
    // process, so runner speed cancels out and waiting for a processor does
    // not count. The fastest round on the one object is the measure, and every
    // round on the copy must stay near it, so a cache that is stale only at
    // first is seen too. The gap between the two is about two orders of
    // magnitude when the cache keeps the stale object.
    const lines = [];
    for (let i = 0; i < 20000; i++) lines.push("      - run: echo ${{ x }}");
    const text = lines.join("\n");
    const copy = (" " + text).slice(1);
    const calls = 40000;
    const timeCalls = (target: string): number => {
      const started = process.cpuUsage();
      for (let i = 0; i < calls; i++) offsetToLineCol(target, i * 10);
      const used = process.cpuUsage(started);
      return (used.user + used.system) / 1000;
    };
    offsetToLineCol(text, 0); // the cache holds `text`
    let fastestSame = Infinity;
    let slowestCopy = 0;
    for (let round = 0; round < 3; round++) {
      fastestSame = Math.min(fastestSame, timeCalls(text));
      slowestCopy = Math.max(slowestCopy, timeCalls(copy));
    }
    expect(offsetToLineCol(copy, 30)).toEqual(offsetToLineCol(text, 30));
    expect(slowestCopy).toBeLessThan(20 * Math.max(fastestSame, 5));
  });

  it("builds the index once for many lookups on one text", () => {
    // Distinct string objects with equal content share the index too.
    const text = ["one", "two", "three"].join("\n");
    const copy = ["one", "two", "three"].join("\n");
    // Prime the cache with another text so the first lookup below must build.
    offsetToLineCol("unrelated\ntext", 3);
    const before = lineIndexBuildCount();
    for (let i = 0; i < 500; i++) {
      offsetToLineCol(i % 2 === 0 ? text : copy, i % text.length);
    }
    expect(lineIndexBuildCount() - before).toBe(1);
  });
});

describe("finding positions scale with file size plus findings", () => {
  // Each step interpolating an input into run: is one finding, placed
  // further into the file than the last. A scan from offset 0 per finding,
  // or an index rebuilt per finding, grows with the square of the finding
  // count. The guards below count work and index builds instead of timing
  // them, so a slow runner cannot fail the test; the test timeout is only
  // a hang guard, far above the time of the linear path.
  it(
    "builds twenty thousand findings in one file with linear work",
    () => {
      const n = 20000;
      const lines = [
        "on: push",
        "jobs:",
        "  build:",
        "    runs-on: ubuntu-latest",
        "    steps:",
      ];
      for (let i = 0; i < n; i++) {
        lines.push("      - run: echo ${{ inputs.version }}");
      }
      const text = lines.join("\n");
      const buildsBefore = lineIndexBuildCount();
      const workBefore = lineIndexWorkCount();
      const findings = checkText(text, ".github/workflows/publish.yml", {
        packs: allPacks,
        config: defaultConfig(),
        packFilter: ["workflow-slop"],
      }).filter((v) => v.ruleId === "workflow-slop/run-expression");
      expect(findings).toHaveLength(n);
      expect(findings[n - 1].line).toBe(5 + n);
      expect(findings[n - 1].column).toBe(19);
      // 20000 findings reuse the index of the one file instead of
      // rebuilding it per finding. At least one build proves the lookups go
      // through the index at all.
      const builds = lineIndexBuildCount() - buildsBefore;
      expect(builds).toBeGreaterThanOrEqual(1);
      expect(builds).toBeLessThanOrEqual(5);
      // Work is the indexed text length per build plus the binary-search
      // steps: about 1.2 times the text length when linear, orders of magnitude
      // more when the cost grows with the square of the finding count.
      const work = lineIndexWorkCount() - workBefore;
      expect(work).toBeGreaterThanOrEqual(text.length);
      expect(work).toBeLessThanOrEqual(2 * text.length);
    },
    TIMEOUT_MS,
  );

  // Implementation-agnostic guard: it measures the real workload at n and 4n
  // findings and compares the two, so it also fails for a lookup that
  // bypasses the counters above. Linear work gives a ratio of about 4, a
  // scanning lookup about 12 to 14; the bound sits between the two.
  //
  // The measure is CPU time of the process (user plus system), not wall
  // time: a run that is descheduled while other test workers or other jobs
  // use the machine still reads the CPU it used. The ratio compares the
  // fastest run of each size, taken over interleaved rounds, because noise
  // only ever adds time, so the minimum is the least disturbed sample of
  // each size. More rounds run only while the ratio is above the bound: a
  // systematic super-linear cost stays above it in every round, a burst of
  // noise in one phase does not.
  it(
    "grows near-linearly when the finding count quadruples",
    () => {
      const small = 2000;
      const large = 4 * small;
      const bound = 8;
      const maxRounds = 4;
      const cpuMs = (usage: NodeJS.CpuUsage): number =>
        (usage.user + usage.system) / 1000;
      const runOnce = (count: number): number => {
        const lines = [
          "on: push",
          "jobs:",
          "  build:",
          "    runs-on: ubuntu-latest",
          "    steps:",
        ];
        for (let i = 0; i < count; i++) {
          lines.push("      - run: echo ${{ inputs.version }}");
        }
        const text = lines.join("\n");
        const started = process.cpuUsage();
        const findings = checkText(text, ".github/workflows/publish.yml", {
          packs: allPacks,
          config: defaultConfig(),
          packFilter: ["workflow-slop"],
        }).filter((v) => v.ruleId === "workflow-slop/run-expression");
        const elapsed = cpuMs(process.cpuUsage(started));
        expect(findings).toHaveLength(count);
        return elapsed;
      };
      runOnce(small); // warm-up
      let fastestSmall = Infinity;
      let fastestLarge = Infinity;
      let ratio = Infinity;
      for (let round = 0; round < maxRounds && ratio >= bound; round++) {
        fastestSmall = Math.min(fastestSmall, runOnce(small));
        fastestLarge = Math.min(fastestLarge, runOnce(large));
        // A denominator this small would make the ratio noise.
        expect(fastestSmall).toBeGreaterThan(5);
        ratio = fastestLarge / fastestSmall;
      }
      if (process.env.LINE_INDEX_SHOW_RATIO) {
        console.log(
          `ratio ${ratio.toFixed(2)} small ${fastestSmall.toFixed(1)} large ${fastestLarge.toFixed(1)}`,
        );
      }
      expect(ratio).toBeLessThan(bound);
    },
    TIMEOUT_MS,
  );
});
