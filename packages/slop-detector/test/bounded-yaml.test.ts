// A new file: no test calls the bounded YAML parse directly.
// The CLI cannot drive a retry, a time-out or a warning of other code inside
// the synchronous window of one parse, so these rows call the function itself.

import { describe, it, expect, afterEach, vi } from "vitest";
import YAML from "yaml";
import { parseYamlBounded } from "../src/util/bounded-yaml.js";

/** `count` unresolved tags `!<name>0`, `!<name>1`, ...: one warning each. */
function badTags(name: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `- !${name}${i} x\n`).join("");
}

/**
 * Waits without using the processor until the parse bound interrupts it. The
 * deadline is far over the bound: without a bound the row fails, not hangs.
 */
function stall(): never {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) Atomics.wait(cell, 0, 0, 50);
  throw new Error("the parse bound did not interrupt the parse");
}

/**
 * Replaces the processor-time clock of the bound, so that what it decides does
 * not depend on the load of the machine: every reading is `stepMs` after the
 * one before it.
 */
function processorTime(stepMs: number): void {
  let micros = 0;
  const step = () => ({ user: (micros += stepMs * 1000), system: 0 });
  const perThread = "threadCpuUsage" in process;
  vi.spyOn(
    process,
    (perThread ? "threadCpuUsage" : "cpuUsage") as "cpuUsage",
  ).mockImplementation(step);
}

const FOREIGN = new Error("not from the parser");
const shownTags = (name: string) =>
  [0, 1, 2, 3, 4].map((i) =>
    expect.stringContaining(`Unresolved tag: !${name}${i} `),
  );
const further = (count: number) =>
  expect.stringContaining(`${count} further warning(s) not shown`);

describe("parseYamlBounded and process.emitWarning", () => {
  const real = process.emitWarning;
  afterEach(() => {
    process.emitWarning = real;
    vi.restoreAllMocks();
  });

  it.each([
    {
      name: "a parse without a warning",
      cpuStepMs: 0,
      parse: () => YAML.parse("a: 1\n") as unknown,
      thrown: undefined,
      lines: [],
      passed: [],
    },
    {
      name: "a parse with a warning",
      cpuStepMs: 0,
      parse: () => YAML.parse(badTags("t", 1)) as unknown,
      thrown: undefined,
      lines: [expect.stringContaining("Unresolved tag: !t0 ")],
      passed: [],
    },
    {
      name: "a parse that throws",
      cpuStepMs: 0,
      parse: () => YAML.parse("a: [\n") as unknown,
      thrown: "YAMLParseError",
      lines: [],
      passed: [],
    },
    {
      name: "a parse the time bound refuses",
      // Far over the bound, so the first attempt is the only one.
      cpuStepMs: 60_000,
      parse: stall,
      thrown: "ParseRefusedError",
      lines: [],
      passed: [],
    },
    {
      name: "a warning of other code during the parse",
      cpuStepMs: 0,
      parse: () => process.emitWarning(FOREIGN, "SomeCode"),
      thrown: undefined,
      lines: [],
      passed: [[FOREIGN, "SomeCode"]],
    },
    {
      name: "a second attempt after an interrupted one",
      // No processor time used: the bound starts the parse again.
      cpuStepMs: 0,
      parse: (() => {
        let attempts = 0;
        return () => {
          attempts += 1;
          if (attempts > 1) return YAML.parse(badTags("second", 6)) as unknown;
          YAML.parse(badTags("first", 7));
          return stall();
        };
      })(),
      thrown: undefined,
      lines: [...shownTags("second"), further(1)],
      passed: [],
    },
  ])(
    "leaves it as it was and says the warnings that count after $name",
    ({ cpuStepMs, parse, thrown, lines, passed }) => {
      const passedOn: unknown[][] = [];
      const original = ((...args: unknown[]) => {
        passedOn.push(args);
      }) as typeof process.emitWarning;
      process.emitWarning = original;
      const writes: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });
      processorTime(cpuStepMs);
      let caught: string | undefined;
      try {
        parseYamlBounded("f.yml", "", parse);
      } catch (err) {
        caught = (err as Error).name;
      }
      expect(process.emitWarning).toBe(original);
      expect(caught).toBe(thrown);
      expect(writes).toEqual(lines);
      expect(passedOn).toEqual(passed);
    },
    20_000,
  );
});
