import { describe, it, expect } from "vitest";
import { uiSlopPack } from "../src/packs/ui-slop.js";
import type { FileTarget, ResolvedConfig, Rule } from "../src/types.js";

function css(text: string, fileName = "fixture.css"): FileTarget {
  return { path: fileName, text, kind: "style" };
}

function markup(text: string, fileName = "fixture.html"): FileTarget {
  return { path: fileName, text, kind: "markup" };
}

function tsx(text: string, fileName = "fixture.tsx"): FileTarget {
  return { path: fileName, text, kind: "code" };
}

const config: ResolvedConfig = {
  packs: {
    "agent-tics": false,
    "prose-slop": false,
    "comment-slop": false,
    "code-slop": false,
    "ui-slop": true,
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
  const r = uiSlopPack.rules.find((rule) => rule.id === id);
  if (!r) throw new Error(`Rule ${id} not in ui-slop pack`);
  return r;
}

function run(ruleId: string, file: FileTarget) {
  const rule = findRule(ruleId);
  return rule.appliesTo(file) ? rule.check({ file, config }) : [];
}

describe("ui-slop/gradient-text", () => {
  it("flags a selector with background-clip:text and a linear-gradient background", () => {
    const v = run(
      "ui-slop/gradient-text",
      css(`
.headline {
  background: linear-gradient(90deg, #7c3aed, #06b6d4);
  -webkit-background-clip: text;
  color: transparent;
}
`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toMatch(/background-clip\s*:\s*text/);
  });

  it("does not flag background-clip:text without a gradient background", () => {
    const v = run(
      "ui-slop/gradient-text",
      css(`
.icon {
  background: url("/icon.svg");
  -webkit-background-clip: text;
}
`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag a gradient background without background-clip:text", () => {
    const v = run(
      "ui-slop/gradient-text",
      css(`
.hero {
  background: linear-gradient(90deg, #7c3aed, #06b6d4);
}
`),
    );
    expect(v).toHaveLength(0);
  });

  it("only applies to style files (skipped for prose)", () => {
    const rule = findRule("ui-slop/gradient-text");
    expect(rule.appliesTo({ path: "README.md", text: "", kind: "prose" })).toBe(
      false,
    );
  });
});

describe("ui-slop/ai-color-palette", () => {
  it("flags a linear-gradient with purple + cyan stops (hex)", () => {
    const v = run(
      "ui-slop/ai-color-palette",
      css(`
.bg {
  background: linear-gradient(135deg, #7c3aed 0%, #06b6d4 100%);
}
`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toMatch(/linear-gradient/);
  });

  it("flags a radial-gradient with purple + cyan stops via hsl()", () => {
    const v = run(
      "ui-slop/ai-color-palette",
      css(`
.bg {
  background: radial-gradient(circle, hsl(270, 70%, 50%), hsl(185, 80%, 50%));
}
`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag a gradient with two warm colors (negative)", () => {
    const v = run(
      "ui-slop/ai-color-palette",
      css(`
.bg {
  background: linear-gradient(90deg, #f97316, #ef4444);
}
`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag a gradient with only purple stops (no cyan)", () => {
    const v = run(
      "ui-slop/ai-color-palette",
      css(`
.bg { background: linear-gradient(90deg, #7c3aed, #a855f7); }
`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag near-black or near-white hex (saturation/lightness guard)", () => {
    const v = run(
      "ui-slop/ai-color-palette",
      css(`
.bg { background: linear-gradient(90deg, #111111, #ffffff); }
`),
    );
    expect(v).toHaveLength(0);
  });
});

describe("ui-slop/animate-layout-properties", () => {
  it("flags @keyframes that animates width", () => {
    const v = run(
      "ui-slop/animate-layout-properties",
      css(`
@keyframes grow {
  from { width: 100px; }
  to { width: 200px; }
}
`),
    );
    expect(v.length).toBeGreaterThanOrEqual(1);
    expect(v[0].matched).toMatch(/width\s*:\s*100px/);
  });

  it("flags transition: width", () => {
    const v = run(
      "ui-slop/animate-layout-properties",
      css(`
.panel { transition: width 0.3s ease; }
`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toMatch(/transition\s*:\s*width/);
  });

  it("flags transition-property: height", () => {
    const v = run(
      "ui-slop/animate-layout-properties",
      css(`
.panel { transition-property: height; }
`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag transition: transform / opacity (negative)", () => {
    const v = run(
      "ui-slop/animate-layout-properties",
      css(`
.panel { transition: transform 0.3s, opacity 0.2s; }
@keyframes fade {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}
`),
    );
    expect(v).toHaveLength(0);
  });

  it("flags transition: all (blanket transition is the biggest layout-trash offender)", () => {
    const v = run(
      "ui-slop/animate-layout-properties",
      css(`.panel { transition: all 0.3s ease; }`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/transition: all/);
  });

  it("flags a width animation inside minified single-line CSS", () => {
    const v = run(
      "ui-slop/animate-layout-properties",
      css(`@keyframes g{from{width:100px}to{width:200px}}`),
    );
    expect(v.length).toBeGreaterThanOrEqual(1);
    expect(v[0].line).toBe(1);
  });

  it("does not flag a static width declaration outside @keyframes", () => {
    const v = run(
      "ui-slop/animate-layout-properties",
      css(`
.box { width: 200px; height: 100px; padding: 12px; }
`),
    );
    expect(v).toHaveLength(0);
  });
});

describe("ui-slop/skipped-heading-levels", () => {
  it("flags h1 → h3 in HTML", () => {
    const v = run(
      "ui-slop/skipped-heading-levels",
      markup(`
<section>
  <h1>Title</h1>
  <h3>Subtitle</h3>
</section>
`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/h1 to h3/);
  });

  it("flags h1 → h4 in JSX", () => {
    const v = run(
      "ui-slop/skipped-heading-levels",
      tsx(`
export function Page() {
  return (
    <div>
      <h1>Title</h1>
      <h4>Deep section</h4>
    </div>
  );
}
`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag h1 → h2 → h3 (proper hierarchy)", () => {
    const v = run(
      "ui-slop/skipped-heading-levels",
      markup(`<h1>a</h1><h2>b</h2><h3>c</h3>`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag h3 → h1 (going up a level is fine)", () => {
    const v = run(
      "ui-slop/skipped-heading-levels",
      markup(`<h1>a</h1><h2>b</h2><h3>c</h3><h1>d</h1><h2>e</h2>`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not apply to a .ts file (no JSX)", () => {
    const rule = findRule("ui-slop/skipped-heading-levels");
    expect(
      rule.appliesTo({
        path: "lib.ts",
        text: "<h1></h1><h3></h3>",
        kind: "code",
      }),
    ).toBe(false);
  });

  it("does NOT flag PascalCase React component tags (<H1> <H3>)", () => {
    // PascalCase tags are React components, not HTML headings.
    const v = run(
      "ui-slop/skipped-heading-levels",
      tsx(`
import { H1, H3 } from "./typography";
export function Page() {
  return (<div><H1>Title</H1><H3>Sub</H3></div>);
}
`),
    );
    expect(v).toHaveLength(0);
  });

  it("flags a self-closing skip pattern (<h1 /><h3 />)", () => {
    const v = run(
      "ui-slop/skipped-heading-levels",
      markup(`<section><h1 /><h3 /></section>`),
    );
    expect(v).toHaveLength(1);
  });
});

describe("ui-slop/monospace-everywhere", () => {
  it("is default-off but flags monospace font-family on body when invoked", () => {
    const rule = findRule("ui-slop/monospace-everywhere");
    expect(rule.enabledByDefault).toBe(false);
    expect(rule.defaultSeverity).toBe("info");
    const v = run(
      "ui-slop/monospace-everywhere",
      css(`
body {
  font-family: "JetBrains Mono", Menlo, monospace;
}
`),
    );
    expect(v).toHaveLength(1);
  });

  it("flags :root with monospace-only font stack", () => {
    const v = run(
      "ui-slop/monospace-everywhere",
      css(`:root { font-family: "Fira Code", Consolas, monospace; }`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag a body font-family that includes a non-monospace fallback (negative)", () => {
    const v = run(
      "ui-slop/monospace-everywhere",
      css(`body { font-family: "Inter", system-ui, monospace; }`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag monospace font-family on a non-top-level selector", () => {
    const v = run(
      "ui-slop/monospace-everywhere",
      css(`code { font-family: "JetBrains Mono", monospace; }`),
    );
    expect(v).toHaveLength(0);
  });
});

describe("ui-slop/flat-type-hierarchy", () => {
  it("is default-off but flags 3+ font-sizes with ratio < 1.125 when invoked", () => {
    const rule = findRule("ui-slop/flat-type-hierarchy");
    expect(rule.enabledByDefault).toBe(false);
    expect(rule.defaultSeverity).toBe("info");
    const v = run(
      "ui-slop/flat-type-hierarchy",
      css(`
.h1 { font-size: 16px; }
.h2 { font-size: 17px; }
.h3 { font-size: 18px; }
`),
    );
    expect(v).toHaveLength(1);
  });

  it("does not flag a clear hierarchy with healthy ratios (negative)", () => {
    const v = run(
      "ui-slop/flat-type-hierarchy",
      css(`
.h1 { font-size: 14px; }
.h2 { font-size: 18px; }
.h3 { font-size: 24px; }
.h4 { font-size: 32px; }
`),
    );
    expect(v).toHaveLength(0);
  });

  it("does not flag a stylesheet with fewer than 3 distinct font-sizes", () => {
    const v = run(
      "ui-slop/flat-type-hierarchy",
      css(`
.a { font-size: 14px; }
.b { font-size: 14px; }
.c { font-size: 18px; }
`),
    );
    expect(v).toHaveLength(0);
  });

  // The three sizes are within a ratio of 1.125 only when every value is read
  // as a number, so the verdict shows how the value was parsed.
  it.each([
    ["decimal with a unit", ["16px", "17px", "18.0px"], 1],
    ["unitless integer", ["16px", "17px", "18"], 1],
    ["leading dot", [".5px", ".55px", ".6px"], 1],
    ["negative size is skipped", ["16px", "17px", "-18px"], 0],
    ["trailing dot is no number", ["16px", "17px", "18."], 0],
    ["dot without digits is no number", ["16px", "17px", "."], 0],
    ["letters after the digits", ["16px", "17px", "18x"], 0],
  ])("reads the font-size value: %s", (_name, sizes, expected) => {
    const body = sizes
      .map((size, i) => `.s${i} { font-size: ${size}; }`)
      .join("\n");
    const v = run("ui-slop/flat-type-hierarchy", css(body));
    expect(v).toHaveLength(expected);
  });

  // A long run of digits that ends in a letter is the input that made the
  // former number pattern retry the digits at every split (quadratic). With
  // 100000 digits it would take seconds; the bound only guards against a hang.
  it("parses a font-size of 100000 digits in linear time", () => {
    const file = css(
      `.a { font-size: ${"1".repeat(100000)}x; }\n.b { font-size: 16px; }\n`,
    );
    const started = process.cpuUsage();
    const v = run("ui-slop/flat-type-hierarchy", file);
    const usage = process.cpuUsage(started);
    expect(v).toHaveLength(0);
    expect((usage.user + usage.system) / 1000).toBeLessThan(5000);
  });

  it("does not flag when only ONE consecutive ratio is below 1.125 (mixed scale)", () => {
    // 8 → 16 is a 2× jump (healthy); 16 → 17 → 18 are close. The scale as
    // a whole is not flat, so the rule should stay quiet.
    const v = run(
      "ui-slop/flat-type-hierarchy",
      css(`
.a { font-size: 8px; }
.b { font-size: 16px; }
.c { font-size: 17px; }
.d { font-size: 18px; }
`),
    );
    expect(v).toHaveLength(0);
  });
});

describe("ui-slop pack metadata", () => {
  it("registers exactly six rules", () => {
    expect(uiSlopPack.rules.map((r) => r.id).sort()).toEqual(
      [
        "ui-slop/ai-color-palette",
        "ui-slop/animate-layout-properties",
        "ui-slop/flat-type-hierarchy",
        "ui-slop/gradient-text",
        "ui-slop/monospace-everywhere",
        "ui-slop/skipped-heading-levels",
        "ui-slop/focus-outline-removed",
        "ui-slop/viewport-zoom-disabled",
        "ui-slop/img-missing-alt",
        "ui-slop/lorem-ipsum-placeholder",
      ].sort(),
    );
  });

  it("default-on rules are the four spec rules plus the four accessibility and placeholder rules", () => {
    const onByDefault = uiSlopPack.rules
      .filter((r) => r.enabledByDefault)
      .map((r) => r.id);
    expect(onByDefault.sort()).toEqual(
      [
        "ui-slop/gradient-text",
        "ui-slop/ai-color-palette",
        "ui-slop/animate-layout-properties",
        "ui-slop/skipped-heading-levels",
        "ui-slop/focus-outline-removed",
        "ui-slop/viewport-zoom-disabled",
        "ui-slop/img-missing-alt",
        "ui-slop/lorem-ipsum-placeholder",
      ].sort(),
    );
  });

  it("default-off rules are exactly the two spec rules with severity info", () => {
    const offByDefault = uiSlopPack.rules.filter((r) => !r.enabledByDefault);
    expect(offByDefault.map((r) => r.id).sort()).toEqual(
      ["ui-slop/flat-type-hierarchy", "ui-slop/monospace-everywhere"].sort(),
    );
    for (const r of offByDefault) {
      expect(r.defaultSeverity).toBe("info");
    }
  });
});

describe("ui-slop/focus-outline-removed", () => {
  const id = "ui-slop/focus-outline-removed";

  it("flags outline:none on :focus with no replacement", () => {
    const v = run(id, css(`button:focus { outline: none; color: red; }`));
    expect(v).toHaveLength(1);
    expect(v[0].matched).toBe("outline: none");
  });

  it("flags outline:0 on :focus-visible", () => {
    expect(run(id, css(`a:focus-visible { outline: 0; }`))).toHaveLength(1);
  });

  it("allows a box-shadow replacement", () => {
    expect(
      run(
        id,
        css(`input:focus { outline: none; box-shadow: 0 0 0 2px blue; }`),
      ),
    ).toEqual([]);
  });

  it("allows the :focus:not(:focus-visible) pattern", () => {
    expect(
      run(id, css(`button:focus:not(:focus-visible) { outline: none; }`)),
    ).toEqual([]);
  });

  it("ignores outline:none on a non-focus selector", () => {
    expect(run(id, css(`.card { outline: none; }`))).toEqual([]);
  });

  it("ignores a visible outline on :focus", () => {
    expect(run(id, css(`a:focus { outline: 2px solid blue; }`))).toEqual([]);
  });

  it("accepts any border* or background* property as a replacement", () => {
    expect(
      run(id, css(`a:focus { outline: none; border-left: 3px solid red; }`)),
    ).toEqual([]);
    expect(
      run(
        id,
        css(
          `a:focus { outline: none; background-image: linear-gradient(red, blue); }`,
        ),
      ),
    ).toEqual([]);
  });

  it("does not accept border-radius alone as a replacement", () => {
    expect(
      run(id, css(`a:focus { outline: none; border-radius: 4px; }`)),
    ).toHaveLength(1);
    expect(
      run(id, css(`a:focus { outline: none; border-image: none; }`)),
    ).toHaveLength(1);
  });

  it("skips :focus when a sibling :focus-visible paints an indicator", () => {
    expect(
      run(
        id,
        css(
          `.btn:focus { outline: none; } .btn:focus-visible { box-shadow: 0 0 0 2px blue; }`,
        ),
      ),
    ).toEqual([]);
    expect(
      run(
        id,
        css(
          `.btn:focus { outline: none; } .btn:focus-visible { outline: 2px solid blue; }`,
        ),
      ),
    ).toEqual([]);
  });

  it("still flags :focus when the :focus-visible sibling sets nothing visible", () => {
    expect(
      run(
        id,
        css(`.btn:focus { outline: none; } .btn:focus-visible { color: red; }`),
      ),
    ).toHaveLength(1);
    expect(
      run(
        id,
        css(
          `.btn:focus { outline: none; } .other:focus-visible { box-shadow: 0 0 0 2px blue; }`,
        ),
      ),
    ).toHaveLength(1);
  });

  it("does not excuse :focus with an outline-only :focus-visible sibling that comes first", () => {
    expect(
      run(
        id,
        css(
          `.btn:focus-visible { outline: 2px solid blue; } .btn:focus { outline: none; }`,
        ),
      ),
    ).toHaveLength(1);
  });

  it("excuses :focus with a replacement on an earlier :focus-visible sibling", () => {
    expect(
      run(
        id,
        css(
          `.btn:focus-visible { box-shadow: 0 0 0 2px blue; } .btn:focus { outline: none; }`,
        ),
      ),
    ).toEqual([]);
    expect(
      run(
        id,
        css(
          `.btn:focus-visible { outline: 2px solid blue; border-color: blue; }\n.btn:focus { outline: none; }`,
        ),
      ),
    ).toEqual([]);
  });

  it("still flags :focus when it resets the earlier :focus-visible replacement", () => {
    expect(
      run(
        id,
        css(
          `.btn:focus-visible { box-shadow: 0 0 0 2px blue; } .btn:focus { outline: none; box-shadow: none; }`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      run(
        id,
        css(
          `.btn:focus-visible { border-color: blue; } .btn:focus { outline: none; border: 0; }`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      run(
        id,
        css(
          `.btn:focus { outline: none; box-shadow: none; } .btn:focus-visible { box-shadow: 0 0 0 2px blue; }`,
        ),
      ),
    ).toEqual([]);
  });

  it("does not excuse :focus with a later :focus-visible outline that draws nothing", () => {
    for (const outline of [
      "2px solid transparent",
      "initial",
      "0 none",
      "2px hidden",
      "inherit",
      "revert",
      "unset",
      "0 solid blue",
    ]) {
      expect(
        run(
          id,
          css(
            `.btn:focus { outline: none; } .btn:focus-visible { outline: ${outline}; outline-offset: 2px; }`,
          ),
        ),
        outline,
      ).toHaveLength(1);
    }
    expect(
      run(
        id,
        css(
          `.btn:focus { outline: none; } .btn:focus-visible { outline: 2px solid var(--ring); }`,
        ),
      ),
    ).toEqual([]);
    expect(
      run(
        id,
        css(
          `.btn:focus { outline: none; } .btn:focus-visible { outline: 2px solid rgb(0 0 0 / 50%); }`,
        ),
      ),
    ).toEqual([]);
  });

  it("still flags :focus when a longhand resets the earlier :focus-visible border", () => {
    for (const reset of [
      "border-width: 0",
      "border-style: none",
      "border-color: transparent",
    ]) {
      expect(
        run(
          id,
          css(
            `.btn:focus-visible { border: 2px solid blue; } .btn:focus { outline: none; ${reset}; }`,
          ),
        ),
        reset,
      ).toHaveLength(1);
    }
  });

  it("does not count removals or non-painting values as a replacement", () => {
    expect(
      run(id, css(`a:focus { outline: none; text-decoration: none; }`)),
    ).toHaveLength(1);
    expect(
      run(id, css(`a:focus { outline: none; box-shadow: none; }`)),
    ).toHaveLength(1);
    expect(run(id, css(`a:focus { outline: none; border: 0; }`))).toHaveLength(
      1,
    );
    expect(
      run(id, css(`a:focus { outline: none; background: transparent; }`)),
    ).toHaveLength(1);
    expect(
      run(id, css(`a:focus { outline: none; background-color: initial; }`)),
    ).toHaveLength(1);
    expect(
      run(id, css(`a:focus { outline: none; border-color: unset; }`)),
    ).toHaveLength(1);
  });

  it("does not count non-painting border / background longhands", () => {
    expect(
      run(id, css(`a:focus { outline: none; border-collapse: collapse; }`)),
    ).toHaveLength(1);
    expect(
      run(id, css(`a:focus { outline: none; background-size: cover; }`)),
    ).toHaveLength(1);
  });

  it("does not count a border width or a decoration tuning longhand as a replacement", () => {
    expect(
      run(id, css(`a:focus { outline: none; border-width: 2px; }`)),
    ).toHaveLength(1);
    expect(
      run(id, css(`a:focus { outline: none; border-block-width: 2px; }`)),
    ).toHaveLength(1);
    expect(
      run(
        id,
        css(`a:focus { outline: none; text-decoration-skip-ink: auto; }`),
      ),
    ).toHaveLength(1);
    expect(
      run(
        id,
        css(`a:focus { outline: none; text-decoration-thickness: 2px; }`),
      ),
    ).toHaveLength(1);
  });

  it("still accepts painting longhands with a real value", () => {
    expect(
      run(id, css(`a:focus { outline: none; border-bottom-color: red; }`)),
    ).toEqual([]);
    expect(
      run(id, css(`a:focus { outline: none; border-block-style: solid; }`)),
    ).toEqual([]);
    expect(
      run(id, css(`a:focus { outline: none; text-decoration: underline; }`)),
    ).toEqual([]);
    expect(
      run(
        id,
        css(`a:focus { outline: none; text-decoration-line: underline; }`),
      ),
    ).toEqual([]);
    expect(
      run(id, css(`a:focus { outline: none; text-decoration-color: red; }`)),
    ).toEqual([]);
    expect(
      run(id, css(`a:focus { outline: none; background-color: #fee; }`)),
    ).toEqual([]);
  });
});

describe("ui-slop/viewport-zoom-disabled", () => {
  const id = "ui-slop/viewport-zoom-disabled";

  it("flags user-scalable=no", () => {
    const v = run(
      id,
      markup(
        `<meta name="viewport" content="width=device-width, user-scalable=no">`,
      ),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toBe("user-scalable=no");
  });

  it("flags maximum-scale=1 with content before name", () => {
    expect(
      run(
        id,
        markup(
          `<meta content="width=device-width, maximum-scale=1.0" name="viewport" />`,
        ),
      ),
    ).toHaveLength(1);
  });

  it("allows a plain responsive viewport", () => {
    expect(
      run(
        id,
        markup(
          `<meta name="viewport" content="width=device-width, initial-scale=1">`,
        ),
      ),
    ).toEqual([]);
  });

  it("allows maximum-scale values that only start with 1", () => {
    for (const v of ["1.5", "10"]) {
      expect(
        run(
          id,
          markup(
            `<meta name="viewport" content="width=device-width, maximum-scale=${v}">`,
          ),
        ),
      ).toEqual([]);
    }
  });

  it("allows maximum-scale above 1 and non-viewport meta", () => {
    expect(
      run(
        id,
        markup(
          `<meta name="viewport" content="width=device-width, maximum-scale=5">
<meta name="description" content="user-scalable=no is discussed here">`,
        ),
      ),
    ).toEqual([]);
  });
});

describe("ui-slop/img-missing-alt", () => {
  const id = "ui-slop/img-missing-alt";

  it("flags an img without alt", () => {
    const v = run(id, markup(`<img src="a.png">`));
    expect(v).toHaveLength(1);
  });

  it("never masks HTML comment markers inside code files", () => {
    const v = run(
      id,
      tsx(`const open = "<!--";\n<img src="a.png" />\nconst close = "-->";`),
    );
    expect(v).toHaveLength(1);
  });

  it("flags a JSX img with an arrow function and no alt", () => {
    const v = run(id, tsx(`const x = <img src={s} onLoad={() => go()} />;`));
    expect(v).toHaveLength(1);
  });

  it("allows alt, empty alt, and a spread", () => {
    expect(
      run(id, markup(`<img src="a.png" alt="Logo"><img src="b.png" alt="">`)),
    ).toEqual([]);
    expect(run(id, tsx(`const x = <img {...props} />;`))).toEqual([]);
  });

  it("keeps tracking braces so an onLoad arrow does not end the tag", () => {
    expect(run(id, tsx(`const x = <img onLoad={() => x} alt="y" />;`))).toEqual(
      [],
    );
  });

  it("treats the Svelte {alt} shorthand as alt present", () => {
    expect(run(id, markup(`<img src="a.png" {alt}>`))).toEqual([]);
  });

  it("does not count alt inside another attribute's value", () => {
    expect(
      run(id, markup(`<img src="a.png" title="an alt text">`)),
    ).toHaveLength(1);
    expect(run(id, markup(`<img src="alt" data-x={alt}>`))).toHaveLength(1);
  });

  it("skips an img inside a terminated HTML comment in markup", () => {
    expect(run(id, markup(`<!-- <img src="a.png"> -->`))).toEqual([]);
    expect(run(id, markup(`<!--\n<img src="a.png">\n-->`))).toEqual([]);
    expect(run(id, markup(`<!-- <img src="a.png"> --!>`))).toEqual([]);
  });

  it("masks nothing for an unterminated HTML comment", () => {
    const v = run(id, markup(`<!-- note\n<img src="a.png">`));
    expect(v).toHaveLength(1);
    expect(v[0].line).toBe(2);
  });

  it("ends an HTML comment where the HTML parser does", () => {
    expect(run(id, markup(`<!--><img src="a.png"><!-- x -->`))).toHaveLength(1);
    expect(run(id, markup(`<!---><img src="a.png"><!-- x -->`))).toHaveLength(
      1,
    );
    expect(
      run(id, markup(`<!-- a --><img src="a.png"><!-- b -->`)),
    ).toHaveLength(1);
  });

  it("reports an img mentioned in a JS or JSX comment", () => {
    expect(run(id, tsx(`/* <img src="a.png"> */`))).toHaveLength(1);
    expect(run(id, tsx(`// <img src="a.png">\nconst a = 1;`))).toHaveLength(1);
    expect(run(id, tsx(`{/* <img src="a.png"> */}`))).toHaveLength(1);
    expect(
      run(id, markup(`<script>\n// <img src="a.png">\n</script>`)),
    ).toHaveLength(1);
  });

  it("is not blinded by a comment opener in a regex literal or JSX text", () => {
    expect(
      run(
        id,
        tsx(
          `const t = p.replace(/\\/*$/, "");\nconst b = <img src="a.png" />;\nconst c = <div>{/* note */}</div>;`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      run(
        id,
        tsx(
          `const a = <p>Accepted: image/*</p>;\nconst b = <img src="a.png" />;\nconst c = <div>{/* x */}</div>;`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      run(id, tsx(`const re = /[/*]/;\nconst b = <img src="a.png" />;`)),
    ).toHaveLength(1);
    expect(
      run(id, tsx(`const a = <p>(beta) // <img src="b.png" /></p>;`)),
    ).toHaveLength(1);
  });

  it("matches alt attribute names case-insensitively and in framework forms", () => {
    expect(run(id, markup(`<img src="a.png" ALT="x">`))).toEqual([]);
    expect(run(id, markup(`<img src="a.png" :alt="t">`))).toEqual([]);
    expect(run(id, markup(`<img src="a.png" v-bind:alt="t">`))).toEqual([]);
    expect(run(id, markup(`<img src="a.png" bind:alt={t}>`))).toEqual([]);
    expect(run(id, markup(`<img src="a.png" [alt]="t">`))).toEqual([]);
    expect(run(id, markup(`<img src="a.png" [attr.alt]="t">`))).toEqual([]);
    expect(run(id, markup(`<img src="a.png" [title]="alt">`))).toHaveLength(1);
  });

  it("is not blinded by /* or // inside attribute strings in TSX", () => {
    const v = run(
      id,
      tsx(`const a = <input accept="image/*" />;\nconst b = <img src={p} />;`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].line).toBe(2);
    expect(
      run(id, tsx(`const m = { accept: "*/*" };\nconst b = <img src={p} />;`)),
    ).toHaveLength(1);
    expect(
      run(
        id,
        tsx(
          `const g = import.meta.glob("./assets/*.png");\nconst b = <img src={p} />;`,
        ),
      ),
    ).toHaveLength(1);
  });

  it("is not blinded by a comment opener inside a string when a closer follows", () => {
    expect(
      run(
        id,
        tsx(
          `const a = <input accept="image/*" />;\nconst b = <img src={p} />;\n/* end */`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      run(id, tsx(`const a = f(";// x"); const b = <img src={p} />;`)),
    ).toHaveLength(1);
    expect(
      run(id, tsx(`const a = f('/*'); const b = <img src={p} />; /* end */`)),
    ).toHaveLength(1);
  });

  it("is not blinded by // in markup text or attribute values", () => {
    expect(
      run(
        id,
        markup(
          `<div style="background: url(//cdn.x.com/b.png)"></div><img src="a.png">`,
        ),
      ),
    ).toHaveLength(1);
    expect(run(id, markup(`<p>a // b</p><img src="a.png">`))).toHaveLength(1);
    expect(
      run(id, tsx(`const x = <p>a // b</p>;<img src="a.png" />`)),
    ).toHaveLength(1);
  });

  it("does not treat a // line in markup text as a comment", () => {
    expect(run(id, markup(`<p>\n// <img src="a.png">\n</p>`))).toHaveLength(1);
  });

  it("keeps scanning after a // inside an attribute string", () => {
    expect(
      run(id, markup(`<img title="see // here" src="a.png"><img src="b.png">`)),
    ).toHaveLength(2);
    expect(
      run(
        id,
        tsx(
          `const a = <img title="see // here" src="a.png" /><img src="b.png" />;`,
        ),
      ),
    ).toHaveLength(2);
  });

  it("keeps scanning after a tag whose end cannot be found", () => {
    const v = run(id, markup(`<img alt="oops><p>x</p>\n<img src=b.png>`));
    expect(v).toHaveLength(1);
    expect(v[0].line).toBe(2);
    const w = run(
      id,
      tsx(`const a = <img alt="oops />;\nconst b = <img src={p} />;`),
    );
    expect(w).toHaveLength(1);
    expect(w[0].line).toBe(2);
  });

  it("ignores components and similarly named tags", () => {
    expect(
      run(id, tsx(`const x = <Img src="a" />; const y = <imgx src="b" />;`)),
    ).toEqual([]);
  });
});

describe("ui-slop/lorem-ipsum-placeholder", () => {
  const id = "ui-slop/lorem-ipsum-placeholder";

  it("flags lorem ipsum once per file", () => {
    const v = run(
      id,
      markup(`<p>Lorem ipsum dolor sit amet</p><p>lorem ipsum again</p>`),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toBe("Lorem ipsum");
  });

  it("flags it in JSX", () => {
    expect(run(id, tsx(`const a = <p>Lorem  Ipsum</p>;`))).toHaveLength(1);
  });

  it("allows real copy", () => {
    expect(run(id, markup(`<p>Welcome to the dashboard</p>`))).toEqual([]);
  });
});

describe("CSS comment stripping skips quoted strings", () => {
  const focus = "ui-slop/focus-outline-removed";
  const gradient = "ui-slop/gradient-text";

  it('a "/*" inside a double-quoted string does not hide a later focus rule', () => {
    const v = run(
      focus,
      css(
        `.a::before { content: "/*"; }\nbutton:focus { outline: none; }\n.b { color: red; } /* real */\n`,
      ),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toBe("outline: none");
  });

  it("a '/*' inside a single-quoted string does not hide a later focus rule", () => {
    const v = run(
      focus,
      css(
        `.a::before { content: '/*'; }\nbutton:focus { outline: none; }\n/* real */\n`,
      ),
    );
    expect(v).toHaveLength(1);
  });

  it('a "/*" inside a string does not hide a later gradient-text rule', () => {
    const v = run(
      gradient,
      css(
        `.a::before { content: "/*"; }\n.headline {\n  background: linear-gradient(90deg, #7c3aed, #06b6d4);\n  -webkit-background-clip: text;\n  color: transparent;\n}\n/* end */\n`,
      ),
    );
    expect(v).toHaveLength(1);
  });

  it("an escaped quote does not end the string early", () => {
    const v = run(
      focus,
      css(
        `.a::before { content: "a\\"/*"; }\nbutton:focus { outline: none; }\n/* real */\n`,
      ),
    );
    expect(v).toHaveLength(1);
  });

  it("real comments are still stripped", () => {
    expect(
      run(
        focus,
        css(`/* button:focus { outline: none; } */\n.c { color: red; }\n`),
      ),
    ).toEqual([]);
  });

  it("an unterminated string ends at the newline, so a later comment is still stripped", () => {
    expect(
      run(
        focus,
        css(
          `.a::before { content: "oops; }\n/* button:focus { outline: none; } */\n.c { color: red; }\n`,
        ),
      ),
    ).toEqual([]);
  });

  it("finding offsets are unchanged after a stripped comment", () => {
    const text = `/* x */ button:focus { outline: none; }\n`;
    const v = run(focus, css(text));
    expect(v).toHaveLength(1);
    expect(v[0].matched).toBe("outline: none");
  });
});

describe("CSS comment stripping skips unquoted url( bodies", () => {
  const focus = "ui-slop/focus-outline-removed";

  it("url(/*x.png) does not open a comment that hides a later focus rule", () => {
    const v = run(
      focus,
      css(
        `.a { background: url(/*x.png); }\nb:focus { outline: none; }\n.c { color: red; } /* real */\n`,
      ),
    );
    expect(v).toHaveLength(1);
    expect(v[0].matched).toBe("outline: none");
  });

  it("matches url( case-insensitively and with inner whitespace", () => {
    const v = run(
      focus,
      css(
        `.a { background: URL( /*x.png ); }\nb:focus { outline: none; }\n/* real */\n`,
      ),
    );
    expect(v).toHaveLength(1);
  });

  it("a comment after the closing paren is still stripped", () => {
    expect(
      run(
        focus,
        css(
          `.a { background: url(x.png); } /* b:focus { outline: none; } */\n.c { color: red; }\n`,
        ),
      ),
    ).toEqual([]);
  });

  it("a comment containing url(/* is still stripped as a comment", () => {
    expect(
      run(focus, css(`/* see url(/* */ b:focus { outline: none; }\n`)),
    ).toHaveLength(1);
  });

  it("an identifier ending in url( is not a url token", () => {
    expect(
      run(
        focus,
        css(`.a { --myurl(/* x */ }\n/* b:focus { outline: none; } */\n`),
      ),
    ).toEqual([]);
  });
});

describe("ui-slop: hsl() colour and `!important` in value reads", () => {
  const cpuMs = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1000;

  // The purple stop only counts when its hsl() value is read, so the verdict
  // shows which spellings are: unit and separators.
  it.each([
    ["commas", "hsl(270, 70%, 50%)", 1],
    ["spaces", "hsl(270 70% 50%)", 1],
    ["deg unit", "hsl(270deg 70% 50%)", 1],
    ["deg unit after a space", "hsl(270 deg 70% 50%)", 1],
    ["hsla", "hsla(270, 70%, 50%, 0.5)", 1],
    ["no separator after deg", "hsl(270deg70% 50%)", 0],
    ["comma before deg", "hsl(270 ,deg 70% 50%)", 0],
    ["no percent sign", "hsl(270 70 50%)", 0],
  ])("ai-color-palette reads hsl(): %s", (_name, purple, expected) => {
    const v = run(
      "ui-slop/ai-color-palette",
      css(
        `.bg { background: linear-gradient(90deg, ${purple}, hsl(185, 80%, 50%)); }`,
      ),
    );
    expect(v).toHaveLength(expected);
  });

  // A run of spaces after the hue was retried at every split between two
  // quantifiers (about 10 s for 100000 with the former pattern). The CPU bound
  // is far above the linear cost.
  it("ai-color-palette: checks an hsl() of 100000 spaces in linear time", () => {
    const file = css(
      `.bg { background: linear-gradient(90deg, hsl(270 ${" ".repeat(100000)}x), hsl(185, 80%, 50%)); }`,
    );
    const started = process.cpuUsage();
    const v = run("ui-slop/ai-color-palette", file);
    const usage = process.cpuUsage(started);
    expect(v).toHaveLength(0);
    expect(cpuMs(usage)).toBeLessThan(2000);
  }, 60000);

  // The value of an outline is read without a trailing `!important` and the
  // whitespace around it.
  it.each([
    ["none", "outline: none !important", 1],
    ["none, no space", "outline: none!important", 1],
    ["none, upper case and trailing space", "outline: none  !IMPORTANT  ", 1],
    ["a visible outline", "outline: 2px solid red !important", 0],
    [
      "a painting box-shadow replacement",
      "outline: none; box-shadow: 0 0 2px blue !important",
      0,
    ],
    [
      "a non-painting box-shadow replacement",
      "outline: none; box-shadow: none !important",
      1,
    ],
  ])("focus-outline-removed with !important: %s", (_name, decls, expected) => {
    const v = run(
      "ui-slop/focus-outline-removed",
      css(`button:focus { ${decls}; }`),
    );
    expect(v).toHaveLength(expected);
  });

  // An earlier :focus-visible block keeps a border as the indicator unless the
  // :focus block resets it, and `border-width: 0 !important` is such a reset.
  it("focus-outline-removed: a border-width reset with !important resets an earlier border", () => {
    const v = run(
      "ui-slop/focus-outline-removed",
      css(
        `button:focus-visible { border: 2px solid red; }\nbutton:focus { outline: none; border-width: 0 !important; }`,
      ),
    );
    expect(v).toHaveLength(1);
  });

  // A later :focus-visible block excuses the removal only when its outline
  // paints; a bare `0` or `none` token counts outside a call, not inside one.
  it.each([
    ["a colour function with bare 0 arguments", "1px solid rgb(0 0 0)", 0],
    ["a 0 inside a closed call", "solid red (0)", 0],
    ["transparent with no space before !important", "transparent!important", 1],
    ["a bare 0 after a closed call", "rgb(1 1 1) 0", 1],
    ["a bare 0 before a closed call", "0 solid rgb(1 1 1)", 1],
    ["a bare 0 after an open call", "solid (x 0", 1],
    ["a 0 inside a call that follows an open call", "solid (x (0)", 0],
  ])(
    "focus-outline-removed, later :focus-visible: %s",
    (_name, outline, expected) => {
      const v = run(
        "ui-slop/focus-outline-removed",
        css(
          `button:focus { outline: none; }\nbutton:focus-visible { outline: ${outline}; }`,
        ),
      );
      expect(v).toHaveLength(expected);
    },
  );

  // Every `(` that was never closed took the rest of the value to look for its
  // `)` (about 0.7 s for 20000 with the former pattern, and the square of the
  // length beyond). The CPU bound is far above the linear cost.
  it("focus-outline-removed: checks 100000 unclosed parentheses in linear time", () => {
    // With a `)` early in the value only the text up to the last one is cut
    // up; with none there is nothing to cut. Both shapes must stay linear.
    for (const outline of [
      `${"(1".repeat(50000)}`,
      `(1) ${"(1".repeat(50000)}`,
    ]) {
      const file = css(
        `button:focus { outline: none; }\nbutton:focus-visible { outline: ${outline}; }`,
      );
      const started = process.cpuUsage();
      const v = run("ui-slop/focus-outline-removed", file);
      const usage = process.cpuUsage(started);
      expect(v).toHaveLength(0);
      expect(cpuMs(usage)).toBeLessThan(2000);
    }
  }, 60000);
});

describe("ui-slop: declarations, gradients, tags and keyframes are read in one pass", () => {
  const cpuMs = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1000;

  // The smallest of three flat font sizes is where flat-type-hierarchy
  // reports, so its position and text show how the first declaration was read:
  // its name, its value without the whitespace around it, and where it ends.
  // The last row is a declaration that is not read: a value that ends at a
  // line break is a declaration only when a `;` or the end of the block
  // follows.
  it.each([
    [
      "ended by a semicolon",
      " font-size: 16px; ",
      [1, 6, 22, "font-size: 16px"],
    ],
    [
      "not ended at the end of the block",
      " font-size: 16px ",
      [1, 6, 22, "font-size: 16px"],
    ],
    [
      "a space before the colon",
      " font-size : 16px; ",
      [1, 6, 23, "font-size: 16px"],
    ],
    [
      "a value on the next line",
      " font-size:\n    16px;",
      [1, 6, 10, "font-size: 16px"],
    ],
    [
      "a semicolon on its own line",
      " font-size: 16px\n  ;",
      [1, 6, 4, "font-size: 16px"],
    ],
    [
      "a line break before the end of the block",
      " font-size: 16px\n",
      [1, 6, 1, "font-size: 16px"],
    ],
    [
      "tabs around the value",
      " font-size:\t16px\t;",
      [1, 6, 23, "font-size: 16px"],
    ],
    ["an upper case name", " FONT-SIZE: 16px;", [1, 6, 22, "font-size: 16px"]],
    [
      "names before a brace do not start a declaration",
      " a:b:c { } font-size: 16px;",
      [1, 16, 32, "font-size: 16px"],
    ],
    [
      "a line break and then another declaration without a semicolon",
      " font-size: 16px\n  color: red;",
      null,
    ],
    [
      "a line break read at one place, another read at the next",
      " font-size: 17px\n  x\n font-size: 16px\n  ;",
      [3, 2, 4, "font-size: 16px"],
    ],
    [
      "a declaration inside the value of another is not read",
      " margin: 0 font-size: 16px;",
      null,
    ],
  ])("reads a declaration: %s", (_name, first, expected) => {
    const v = run(
      "ui-slop/flat-type-hierarchy",
      css(`.a {${first}}\n.b { font-size: 17px; }\n.c { font-size: 18px; }`),
    );
    expect(v.map((x) => [x.line, x.column, x.endColumn, x.matched])).toEqual(
      expected === null ? [] : [expected],
    );
  });

  // `background-clip: text` is there in every row: what differs is whether a
  // `background` declaration carries a linear-gradient call.
  it.each([
    [
      "in the background declaration",
      "-webkit-background-clip: text; background: linear-gradient(red, blue);",
      1,
    ],
    [
      "in background-image",
      "background-clip: text; background-image: linear-gradient(red, blue);",
      1,
    ],
    [
      "in a later background declaration",
      "-webkit-background-clip: text; background: red; background: linear-gradient(a);",
      1,
    ],
    [
      "after a space before the colon and a line break before the call",
      "-webkit-background-clip: text; background : \n linear-gradient (a);",
      1,
    ],
    [
      "in another property, then a later background",
      "-webkit-background-clip: text; background: red; x: linear-gradient(a); background: blue;",
      0,
    ],
    [
      "in another property, before the background",
      "-webkit-background-clip: text; x: linear-gradient(a); background: red;",
      0,
    ],
    [
      "in the background of another rule",
      "-webkit-background-clip: text; background: red; } .y { background: linear-gradient(a);",
      0,
    ],
    [
      "a url background",
      "-webkit-background-clip: text; background: url(a.png);",
      0,
    ],
    [
      "a conic gradient",
      "-webkit-background-clip: text; background: conic-gradient(a);",
      0,
    ],
  ])("gradient-text, a linear-gradient %s", (_name, body, expected) => {
    expect(run("ui-slop/gradient-text", css(`.x { ${body} }`))).toHaveLength(
      expected,
    );
  });

  // A comment ends where the HTML parser ends it, and what it covers is not
  // read as a tag: the `>` of `<!--->` and of `<!-->` is part of the comment.
  it.each([
    ["a comment that covers the end of a tag", `<img src="a.png"<!--->`, []],
    [
      "an empty comment that covers the end of a tag",
      `<img src="a.png"<!-->`,
      [],
    ],
    ["a comment closed by --!>", `<!-- a --!><img src="a.png">`, [[1, 12]]],
    [
      "an img named in a comment, and one after it",
      `<!-- a <img src="a.png"> -->\n<img src="b.png">`,
      [[2, 1]],
    ],
    [
      "a second opener inside a comment",
      `<!-- a\n<!-- b --> <img src="c.png">`,
      [[2, 12]],
    ],
    ["a stray brace before the tag", `}<img {a} src="b.png">`, [[1, 2]]],
    [
      "<!--!> does not end a comment, the --> after it does",
      `<!--!><img src="a.png"> --><img src="b.png">`,
      [[1, 28]],
    ],
  ])("img-missing-alt, %s", (_name, text, expected) => {
    expect(
      run("ui-slop/img-missing-alt", markup(text)).map((x) => [
        x.line,
        x.column,
      ]),
    ).toEqual(expected);
  });

  // A tag whose end is never found is not read again to the end of the text
  // for every `<img` behind it, and a later tag is still found: the quote or
  // brace that kept the first one open is closed by the second.
  it.each([
    ["a double quote", `<img "a <img src="b.png">`, 1],
    ["a single quote", `<img 'a <img src='b.png'>`, 1],
    ["a brace", `<img {a <img src="b.png">`, 1],
    ["a second unclosed tag", `<img "a <img "b <img src="c.png">`, 1],
    ["a closed tag after an open brace", `<img {a <img src={b} alt="c">`, 0],
    ["nothing that closes", `<img "a <img "b <img "c`, 0],
  ])(
    "img-missing-alt: finds the end of a tag after %s",
    (_name, text, expected) => {
      expect(run("ui-slop/img-missing-alt", markup(text))).toHaveLength(
        expected,
      );
    },
  );

  // An @keyframes rule that is never closed does not hide a later one, and the
  // layout properties inside a closed one are reported.
  it.each([
    [
      "an unclosed rule before a closed one",
      "@keyframes a{ @keyframes b{ from { width: 0 } to { width: 9px } }",
      ["width: 0", "width: 9px"],
    ],
    [
      "a closed rule",
      "@keyframes a { from { width: 0 } to { width: 9px } }",
      ["width: 0", "width: 9px"],
    ],
    [
      "two rules, one with a layout property",
      "@keyframes a { from { color: red } }\n@keyframes b { to { height: 9px } }",
      ["height: 9px"],
    ],
    [
      "a rule without a body and a head without a brace",
      "@keyframes a {\n} @keyframes b",
      [],
    ],
  ])("animate-layout-properties, keyframes: %s", (_name, text, expected) => {
    expect(
      run("ui-slop/animate-layout-properties", css(text)).map((x) => x.matched),
    ).toEqual(expected);
  });

  // The colour stops of a gradient are the pieces of its parentheses between
  // top-level commas, and a piece counts its first `#hex` and its first
  // `hsl()` colour. Calls nest, and a piece holds the calls inside it.
  it.each([
    [
      "an outer piece holds an inner call",
      "linear-gradient(#06b6d4, linear-gradient(#7c3aed, #06b6d4))",
      2,
    ],
    [
      "a call inside another function",
      "calc(linear-gradient(#7c3aed, #06b6d4))",
      1,
    ],
    [
      "three calls inside each other",
      "linear-gradient(linear-gradient(linear-gradient(#7c3aed, #06b6d4)))",
      1,
    ],
    [
      "an outer call that never closes hides a closed one",
      "linear-gradient(a linear-gradient(#7c3aed, #06b6d4)",
      0,
    ],
    [
      "a call that never closes does not hide an earlier one",
      "linear-gradient(#7c3aed, #06b6d4) linear-gradient(#7c3aed, #06b6d4",
      1,
    ],
    [
      "an hsl() and a hex colour in one piece",
      "linear-gradient(hsl(270, 70%, 50%) #06b6d4)",
      1,
    ],
    [
      "two hex colours in one piece, only the first counts",
      "linear-gradient(#7c3aed #06b6d4)",
      0,
    ],
    [
      "a later piece holds the cyan colour",
      "linear-gradient(#7c3aed, rgb(1, 2, 3) #06b6d4)",
      1,
    ],
    [
      "a nested call in a piece hides the colour behind it",
      "linear-gradient(to right, linear-gradient(#7c3aed, #7c3aed), #06b6d4)",
      1,
    ],
    [
      "an empty hsl() before the colours",
      "linear-gradient(hsl(), #7c3aed, #06b6d4)",
      1,
    ],
    [
      "a hex colour of nine digits",
      "linear-gradient(#7c3aed123456, #06b6d4)",
      0,
    ],
    [
      "a hex colour followed by a letter",
      "linear-gradient(#7c3aedx, #06b6d4)",
      0,
    ],
    ["a radial gradient", "radial-gradient(circle, #7c3aed, #06b6d4)", 1],
    [
      "upper case head and hsl()",
      "LINEAR-GRADIENT(HSL(270DEG 70% 50%), HSLA(185, 80%, 50%, .5))",
      1,
    ],
    ["a space before the parenthesis", "linear-gradient (#7c3aed, #06b6d4)", 1],
    [
      "a closing parenthesis before the call",
      "a) linear-gradient(#7c3aed, #06b6d4)",
      1,
    ],
    [
      "an hsl() that never closes",
      "linear-gradient(hsl(270 70% 50%, #06b6d4)",
      0,
    ],
    [
      "a hex colour after the call is not one of its stops",
      "linear-gradient(#06b6d4, a) #7c3aed",
      0,
    ],
    [
      "an hsl() colour after the call is not one of its stops",
      "linear-gradient(#06b6d4, a) hsl(270 70% 50%)",
      0,
    ],
    [
      "an hsl() colour after a call that holds an hsl() colour",
      "linear-gradient(hsl(1 1% 1%), #06b6d4) hsl(270 70% 50%)",
      0,
    ],
    ["a comma before the call", "a, linear-gradient(#7c3aed, #06b6d4)", 1],
    [
      "an empty hsl() in front of one that holds a colour",
      "linear-gradient(hsl() hsl(270 70% 50%), #06b6d4)",
      1,
    ],
    [
      "an hsl( colour after the call with no parenthesis behind it",
      "linear-gradient(#06b6d4, a) hsl(270 70% 50%",
      0,
    ],
    [
      "a comma list in a function between the stops",
      "linear-gradient(#7c3aed, calc(1, 2), #06b6d4)",
      1,
    ],
  ])("ai-color-palette, gradient calls: %s", (_name, value, expected) => {
    expect(
      run("ui-slop/ai-color-palette", css(`.a { background: ${value}; }`)),
    ).toHaveLength(expected);
  });

  // The finding spans the call from its name to its closing parenthesis, the
  // outer one when calls nest.
  it("ai-color-palette: reports the call from its name to its closing parenthesis", () => {
    const v = run(
      "ui-slop/ai-color-palette",
      css(
        ".a { background: linear-gradient(#06b6d4, linear-gradient(#7c3aed, #06b6d4)); }",
      ),
    );
    expect(v.map((x) => [x.column, x.endColumn, x.matched])).toEqual([
      [18, 77, "linear-gradient(#06b6d4, linear-gradient(#7c3aed, #06b6d4))"],
      [43, 76, "linear-gradient(#7c3aed, #06b6d4)"],
    ]);
  });

  // A removal on `:focus` is excused by a `:focus-visible` block of the same
  // base selector: a later one with a visible outline or a replacement, an
  // earlier one with a replacement the removal does not reset. Each row lists
  // the lines of the removals that are reported.
  it.each([
    [
      "two later visible blocks, the last one paints",
      [
        "a:focus{outline:none}",
        "a:focus-visible{color:red}",
        "a:focus-visible{outline:2px solid red}",
      ],
      [],
    ],
    [
      "two later visible blocks that remove or paint nothing",
      [
        "a:focus{outline:none}",
        "a:focus-visible{outline:none}",
        "a:focus-visible{color:red}",
      ],
      [1, 2],
    ],
    [
      "an earlier visible outline and a later block with nothing",
      [
        "a:focus-visible{outline:2px solid red}",
        "a:focus{outline:none}",
        "a:focus-visible{color:red}",
      ],
      [2],
    ],
    [
      "an earlier replacement is kept",
      ["a:focus-visible{box-shadow:0 0 2px red}", "a:focus{outline:none}"],
      [],
    ],
    [
      "an earlier replacement reset by a shorthand",
      ["a:focus-visible{border-color:red}", "a:focus{outline:none;border:0}"],
      [2],
    ],
    [
      "an earlier replacement reset by a longhand",
      [
        "a:focus-visible{border:1px solid red}",
        "a:focus{outline:none;border-width:0}",
      ],
      [2],
    ],
    [
      "two earlier replacements, one reset",
      [
        "a:focus-visible{border-color:red}",
        "a:focus-visible{box-shadow:0 0 2px red}",
        "a:focus{outline:none;border:0}",
      ],
      [],
    ],
    [
      "a replacement in the second of two earlier blocks, reset",
      [
        "a:focus-visible{color:red}",
        "a:focus-visible{background:red}",
        "a:focus{outline:none;background:none}",
      ],
      [3],
    ],
    [
      "a visible block of another base",
      ["b:focus-visible{box-shadow:0 0 2px red}", "a:focus{outline:none}"],
      [2],
    ],
    [
      "several removals of one base",
      [
        "a:focus{outline:none}",
        "a:focus{outline:0}",
        "a:focus-visible{outline:1px solid red}",
      ],
      [],
    ],
    [
      "a removal between two visible blocks, an earlier replacement only",
      [
        "a:focus-visible{background:red}",
        "a:focus{outline:none}",
        "a:focus-visible{outline:none}",
      ],
      [3],
    ],
    [
      "selector lists",
      [
        "a:focus,b:focus{outline:none}",
        "a:focus-visible,b:focus-visible{outline:1px solid red}",
      ],
      [],
    ],
    [
      "an upper case replacement with !important",
      [
        "a:focus{outline:none}",
        "a:focus-visible{BOX-SHADOW:0 0 1px red !important}",
      ],
      [],
    ],
    [
      "a removal between two :focus-visible blocks that both have an outline",
      [
        "a:focus-visible{outline:1px solid}",
        "a:focus{outline:0}",
        "a:focus-visible{outline:1px solid}",
      ],
      [],
    ],
    [
      "a later :focus block with a replacement is not a :focus-visible block",
      ["a:focus{outline:none}", "a:focus{box-shadow:0 0 1px red}"],
      [1],
    ],
    [
      "a visible block that removes its own outline",
      ["a:focus-visible{outline:none}", "a:focus{box-shadow:0 0 1px red}"],
      [1],
    ],
  ])(
    "focus-outline-removed, removals against the visible blocks of one base: %s",
    (_name, blocks, expected) => {
      expect(
        run("ui-slop/focus-outline-removed", css(blocks.join("\n"))).map(
          (x) => x.line,
        ),
      ).toEqual(expected);
    },
  );

  // Each shape is quadratic in its length with the former reading (several
  // seconds at these sizes) and takes milliseconds when read in one pass. The
  // CPU bound is far above the linear cost; none of them has a finding. The
  // row with names in front of a line break is the exception: the former
  // reading takes hours on a shape this size and does not finish in a test
  // run, so that row guards the remembered whitespace scan instead (reading
  // the spaces again for every name costs tens of seconds here and fails the
  // bound).
  it.each([
    [
      "a name of 100000 characters",
      "ui-slop/flat-type-hierarchy",
      () => css(`.x{${"a".repeat(100000)}}`),
    ],
    [
      "100000 characters of colons before a brace",
      "ui-slop/flat-type-hierarchy",
      () => css(`.x{${"a:".repeat(50000)}{}}`),
    ],
    [
      "a value of 100000 spaces",
      "ui-slop/monospace-everywhere",
      () => css(`body{font-family: x${" ".repeat(100000)}y;}`),
    ],
    [
      "4000 names in front of one line break and 60000 spaces",
      "ui-slop/flat-type-hierarchy",
      () => css(`.x{${"a:".repeat(4000)}\n${" ".repeat(60000)}{}}`),
    ],
    [
      "100000 characters of gradient calls inside each other",
      "ui-slop/ai-color-palette",
      () =>
        css(
          `.a{background:${"linear-gradient(".repeat(6000)}#7c3aed${")".repeat(6000)}}`,
        ),
    ],
    [
      "100000 characters of hsl( colours that share one closing parenthesis",
      "ui-slop/ai-color-palette",
      () =>
        css(
          `.a{background:${"linear-gradient(hsl(270 70% 50% ".repeat(3000)}${")".repeat(6000)}}`,
        ),
    ],
    [
      "one gradient call with 200000 colour stops",
      "ui-slop/ai-color-palette",
      () =>
        css(
          `.a{background:linear-gradient(${"#7c3aed,".repeat(200000)}#7c3aed)}`,
        ),
    ],
    [
      "500000 hsl( openers and one closing parenthesis",
      "ui-slop/ai-color-palette",
      () => css(`.a{background:linear-gradient(${"hsl(".repeat(500000)})}`),
    ],
    [
      "gradient calls nested around an hsl() with 100000 spaces in the colour",
      "ui-slop/ai-color-palette",
      () =>
        css(
          `.a{background:${"linear-gradient(".repeat(20000)}hsl(270 ${" ".repeat(100000)}x)${")".repeat(20000)}}`,
        ),
    ],
    [
      "400000 characters of background: without a gradient",
      "ui-slop/gradient-text",
      () =>
        css(`.x{-webkit-background-clip:text;${"background:".repeat(36000)}}`),
    ],
    [
      "200000 characters of unclosed heading openers",
      "ui-slop/skipped-heading-levels",
      () => markup("<h1".repeat(66000)),
    ],
    [
      "200000 characters of unclosed meta openers",
      "ui-slop/viewport-zoom-disabled",
      () => markup("<meta ".repeat(33000)),
    ],
    [
      "400000 characters of unclosed comment openers",
      "ui-slop/img-missing-alt",
      () => markup(`${"<!-- ".repeat(66000)}>`),
    ],
    [
      "200000 characters of img tags with an open quote",
      "ui-slop/img-missing-alt",
      () => markup(`<img "`.repeat(33000)),
    ],
    [
      "200000 characters of img tags with an open brace",
      "ui-slop/img-missing-alt",
      () => markup(`<img {`.repeat(33000)),
    ],
    [
      "300000 characters of unclosed @keyframes rules",
      "ui-slop/animate-layout-properties",
      () => css("@keyframes a{".repeat(23000)),
    ],
    [
      "2000000 characters of @keyframes heads with no brace",
      "ui-slop/animate-layout-properties",
      () => css("@keyframes a ".repeat(150000)),
    ],
    [
      "2000000 characters of @keyframes heads before one open brace",
      "ui-slop/animate-layout-properties",
      () => css(`${"@keyframes a ".repeat(150000)}{`),
    ],
  ] as Array<[string, string, () => FileTarget]>)(
    "checks %s in linear time",
    (_name, ruleId, build) => {
      const file = build();
      const started = process.cpuUsage();
      const v = run(ruleId, file);
      const usage = process.cpuUsage(started);
      expect(v).toHaveLength(0);
      expect(cpuMs(usage)).toBeLessThan(2000);
    },
    60000,
  );
  // A removal was compared with every focus block, and with the declarations
  // of each visible block it reset (several seconds at these sizes with the
  // former comparison). Each row has findings, so the count is part of the
  // check.
  it.each([
    [
      "60000 removals and no visible block",
      () => ".a:focus{outline:0}".repeat(60000),
      60000,
    ],
    [
      "10000 removals behind 10000 visible blocks without an indicator",
      () =>
        `${".a:focus-visible{color:red}\n".repeat(10000)}${".a:focus{outline:0}\n".repeat(10000)}`,
      10000,
    ],
    [
      "20000 replacements that a block with 20000 declarations resets",
      () =>
        `button:focus-visible{${"box-shadow:1px;".repeat(20000)}}\nbutton:focus{outline:none;${"color:red;".repeat(20000)}box-shadow:0}`,
      1,
    ],
  ])(
    "focus-outline-removed: checks %s in linear time",
    (_name, build, expected) => {
      const file = css(build());
      const started = process.cpuUsage();
      const v = run("ui-slop/focus-outline-removed", file);
      const usage = process.cpuUsage(started);
      expect(v).toHaveLength(expected);
      expect((usage.user + usage.system) / 1000).toBeLessThan(2000);
    },
    60000,
  );
});
