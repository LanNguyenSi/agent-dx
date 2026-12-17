import { describe, it, expect } from "vitest";
import { commentSlopPack } from "../src/packs/comment-slop.js";
import type { FileTarget, ResolvedConfig, Rule } from "../src/types.js";

function code(text: string, fileName = "fixture.ts"): FileTarget {
  return { path: fileName, text, kind: "code" };
}

const config: ResolvedConfig = {
  packs: {
    "agent-tics": false,
    "prose-slop": false,
    "comment-slop": true,
    "code-slop": false,
    "ui-slop": false,
    "placement-slop": false,
    "workflow-slop": false,
    "review-slop": false,
  },
  ruleOverrides: {},
  ignorePaths: [],
  treatAsProse: [],
  treatAsCode: [],
  entrypointGlobs: [],
};

function findRule(id: string): Rule {
  const r = commentSlopPack.rules.find((rule) => rule.id === id);
  if (!r) throw new Error(`Rule ${id} not in comment-slop pack`);
  return r;
}

function run(ruleId: string, file: FileTarget) {
  const rule = findRule(ruleId);
  return rule.appliesTo(file) ? rule.check({ file, config }) : [];
}

describe("comment-slop/jsdoc-on-trivial-accessor", () => {
  it("flags a JSDoc comment immediately before a trivial getter", () => {
    const v = run(
      "comment-slop/jsdoc-on-trivial-accessor",
      code(`
class C {
  /** Get the foo. */
  get foo() { return this._foo; }
  _foo = 1;
}
`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toContain("Get the foo");
  });

  it("does not flag a JSDoc on a non-trivial method", () => {
    const v = run(
      "comment-slop/jsdoc-on-trivial-accessor",
      code(`
class C {
  /** Compute and cache the eigenvalue. */
  compute() {
    const x = this.matrix.solve();
    this.cache = x;
    return x;
  }
}
`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag a getter without leading JSDoc", () => {
    const v = run(
      "comment-slop/jsdoc-on-trivial-accessor",
      code(`
class C {
  get foo() { return this._foo; }
  _foo = 1;
}
`),
    );
    expect(v).toHaveLength(0);
  });
});

describe("comment-slop/comment-restates-next-line", () => {
  it("flags a `// loop over items` above a `for (const item of items)`", () => {
    const v = run(
      "comment-slop/comment-restates-next-line",
      code(`
function f(items: number[]) {
  // loop over items
  for (const item of items) console.log(item);
}
`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag a comment that explains why", () => {
    const v = run(
      "comment-slop/comment-restates-next-line",
      code(`
function f(items: number[]) {
  // Caller already validated the array is non-empty; bail on the empty case anyway for safety.
  for (const item of items) console.log(item);
}
`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag a comment whose words are all stopwords", () => {
    const v = run(
      "comment-slop/comment-restates-next-line",
      code(`
function f() {
  // and the
  return 42;
}
`),
    );
    expect(v).toHaveLength(0);
  });
});

describe("comment-slop/comment-restates-next-line: the line a comment is read against", () => {
  const id = "comment-slop/comment-restates-next-line";

  // The next non-blank line that does not open a comment is the one a comment
  // is compared with, however many blank and comment lines lie between.
  it.each([
    ["the next line", "// item\nlet item = 1;\n", 1],
    ["after blank lines", "// item\n\n  \nlet item = 1;\n", 1],
    [
      "after a run of comment lines",
      "// item\n// other\n/*\n * text\n */\nlet item = 1;\n",
      1,
    ],
    [
      "two comments above two different lines",
      "// item\nlet item = 1;\n// other\nlet other = 1;\n",
      2,
    ],
    ["a line that does not name the word", "// item\nlet other = 1;\n", 0],
    ["no code line follows", "// item\n// other\n", 0],
    ["the comment is on the last line", "let other = 1;\n// item", 0],
  ])("%s", (_name, source, expected) => {
    expect(run(id, code(source))).toHaveLength(expected);
  });

  // The text was split into lines again for every comment, and each comment of
  // a run looked through the comment lines behind it (several seconds for 25000
  // comments with the former search). The CPU bound is far above the linear
  // cost.
  it("checks 25000 comment lines above one code line in linear time", () => {
    // The code line is long, so reading its identifiers again for every
    // comment would show too.
    const file = code(
      `${"// item\n".repeat(25000)}item(${"ab,".repeat(20000)});\n`,
    );
    const started = process.cpuUsage();
    const v = run(id, file);
    const usage = process.cpuUsage(started);
    expect(v).toHaveLength(25000);
    expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
  }, 60000);
});

describe("comment-slop/orphan-markers", () => {
  it("flags `// removed`", () => {
    const v = run(
      "comment-slop/orphan-markers",
      code(`// removed\nfunction x() { return 1; }\n`),
    );
    expect(v).toHaveLength(1);
  });

  it("flags `// kept for backcompat`", () => {
    const v = run(
      "comment-slop/orphan-markers",
      code(`function legacy() { return 1; }\n// kept for backcompat\n`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag a real comment that mentions the word 'removed'", () => {
    const v = run(
      "comment-slop/orphan-markers",
      code(
        `// Items removed from the queue are returned to the caller.\nfunction pop() { return 1; }\n`,
      ),
    );
    expect(v).toHaveLength(0);
  });
});

describe("comment-slop/comment-heavier-than-body", () => {
  it("flags a 4-line JSDoc on a 1-line helper", () => {
    const v = run(
      "comment-slop/comment-heavier-than-body",
      code(`
/**
 * This helper increments the counter by one. It is used in
 * many places throughout the codebase. The increment is
 * always a positive integer.
 */
function inc(x: number) { return x + 1; }
`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag a short JSDoc", () => {
    const v = run(
      "comment-slop/comment-heavier-than-body",
      code(`
/** Increment by one. */
function inc(x: number) { return x + 1; }
`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag a long JSDoc on a long function", () => {
    const v = run(
      "comment-slop/comment-heavier-than-body",
      code(`
/**
 * Walk the AST and collect violations.
 * Handles all three pack types.
 * Skips disabled rules.
 * Returns a sorted list.
 */
function walk(): number[] {
  const out: number[] = [];
  out.push(1);
  out.push(2);
  out.push(3);
  out.push(4);
  out.push(5);
  out.push(6);
  out.push(7);
  out.push(8);
  return out;
}
`),
    );
    expect(v).toHaveLength(0);
  });
});

describe("comment-slop/orphan-markers: `todo old`", () => {
  // One row per shape the marker pattern tells apart: what follows `todo old`
  // (nothing, a colon or dot, text) and whether the comment has a second line.
  it.each([
    ["bare", "// todo old", 1],
    ["upper case", "// TODO OLD", 1],
    ["colon", "// todo old:", 1],
    ["dot and text", "// todo old. remove after the release", 1],
    ["text", "// todo old x", 1],
    ["no old", "// todo", 0],
    ["no todo", "// old", 0],
    ["block, text on the next line", "/* todo old\n second */", 1],
    ["block, only blank lines after", "/* todo old\n\n */", 1],
    ["block, text and a second line", "/* todo old x\n second */", 0],
    ["block, colon and a second line", "/* todo old:\n second */", 1],
  ])("%s", (_name, source, expected) => {
    const v = run(
      "comment-slop/orphan-markers",
      code(`${source}\nfunction f() { return 1; }\n`),
    );
    expect(v).toHaveLength(expected);
  });

  // `\s*`, an optional marker and `\s*` in a row retried the run of spaces at
  // the cube of its length when a second line made the comment fail, so with
  // the former pattern this line takes about 40 s for 6000 spaces. The CPU
  // bound is far above the linear cost.
  it("checks a run of 6000 spaces before a second line in linear time", () => {
    const file = code(
      `/* todo old${" ".repeat(6000)}x\n second */\nfunction f() { return 1; }\n`,
    );
    const started = process.cpuUsage();
    const v = run("comment-slop/orphan-markers", file);
    const usage = process.cpuUsage(started);
    expect(v).toHaveLength(0);
    expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
  }, 60000);
});

describe("comment-slop/ascii-banner", () => {
  it("flags a `// ====...` banner", () => {
    const v = run(
      "comment-slop/ascii-banner",
      code(`// ============================\nfunction f() { return 1; }\n`),
    );
    expect(v).toHaveLength(1);
  });

  it("flags a `/* --- ... --- */` block banner", () => {
    const v = run(
      "comment-slop/ascii-banner",
      code(`/* ---------------------------- */\nfunction f() { return 1; }\n`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag a short `// --` comment", () => {
    const v = run(
      "comment-slop/ascii-banner",
      code(`// --\nfunction f() { return 1; }\n`),
    );
    expect(v).toHaveLength(0);
  });

  // One row per shape of the line the rule accepts or turns away. Each source
  // is the text of one comment; a row names the verdict the rule gives it.
  const bannerShapes: Array<[string, string, number]> = [
    ["8 bar characters", "// ========", 1],
    ["7 bar characters", "// =======", 0],
    ["8 mixed bar characters", "// =-_~=-_~", 1],
    ["7 mixed bar characters", "// =-_~=-_", 0],
    ["gap inside the bar", "// ==== ====", 0],
    ["gap of a slash inside the bar", "// ====/====", 0],
    ["repeated short groups", "// == == == == ==", 0],
    ["prefix and suffix fill", "/* # / ======== / # */", 1],
    ["tab and spaces around the bar", "//\t  ========\t  ", 1],
    ["letter before the bar", "// x========", 0],
    ["letter after the bar", "// ========x", 0],
    ["star before and inside the bar", "// *====*====", 1],
    ["only stars", "/************/", 0],
    ["a long run of stars and no bar character", `// ${"*".repeat(40)}`, 0],
    // The first line that has the banner shape decides: with 5 bar characters
    // and 3 stars it is a bar by shape but too short to flag, so the 8 bar
    // characters on the next line are not looked at. With 5 and 2 the first
    // line is no bar, and the second one is flagged. A line of stars alone is a
    // bar from 8 stars on and ends the search in the same way.
    [
      "star run that completes a bar of 8, then a real bar",
      "/*\n***=====\n========\n*/",
      0,
    ],
    [
      "star run that leaves a bar of 7, then a real bar",
      "/*\n**=====\n========\n*/",
      1,
    ],
    [
      "stars after a bar of 5 complete a bar of 8, then a real bar",
      "/*\n=====***\n========\n*/",
      0,
    ],
    [
      "stars on both sides complete a bar of 8, then a real bar",
      "/*\n**=====*\n========\n*/",
      0,
    ],
    [
      "gap inside a star run, then a real bar",
      "/*\n**** ****\n========\n*/",
      1,
    ],
    ["line of 8 stars, then a real bar", "/*\n********\n========\n*/", 0],
    ["line of 7 stars, then a real bar", "/*\n*******\n========\n*/", 1],
  ];
  it.each(bannerShapes)("%s", (_name, source, expected) => {
    const v = run(
      "comment-slop/ascii-banner",
      code(`${source}\nfunction f() { return 1; }\n`),
    );
    expect(v).toHaveLength(expected);
  });

  // The cost of one comment line must not grow faster than its length. A run
  // of `*` ending in a character the bar cannot take made the former pattern
  // backtrack at the cube of the run (about 1.5 s for 2000 characters). The
  // shorter line comes first, so such a pattern fails its assertion there: a
  // line of 100000 would hang the run, because no test timeout interrupts a
  // regex. The CPU bound sits far above the linear cost (milliseconds).
  it.each([
    ["a run of stars and a letter", (n: number) => `// ${"*".repeat(n)}!`, 0],
    [
      "a block comment with a run of stars and a letter",
      (n: number) => `/* ${"*".repeat(n)}! */`,
      0,
    ],
  ])(
    "checks %s of 4000 and 100000 characters in linear time",
    (_name, build, expected) => {
      for (const length of [4000, 100000]) {
        const file = code(`${build(length)}\nfunction f() { return 1; }\n`);
        const started = process.cpuUsage();
        const v = run("comment-slop/ascii-banner", file);
        const usage = process.cpuUsage(started);
        expect(v).toHaveLength(expected);
        expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
      }
    },
    60000,
  );
});

describe("comment-slop applies-to gating", () => {
  it("does not run on .md files", () => {
    const proseFile: FileTarget = {
      path: "a.md",
      text: "// removed\n",
      kind: "prose",
    };
    for (const rule of commentSlopPack.rules) {
      expect(rule.appliesTo(proseFile)).toBe(false);
    }
  });
});
