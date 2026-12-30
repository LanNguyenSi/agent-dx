/**
 * `check` stays proportional to the size of a document, whatever it contains.
 * One file for every rule that scans a document: the guarantee is the run's,
 * and no single rule's test file owns it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCheck } from "../src/cli.js";

/**
 * Far above what a row takes (under a second), for a loaded CI machine, and
 * far below what it took when its scan was quadratic (several times this).
 */
const LIMIT_MS = 8_000;

type Bundle = {
  /** Files of the bundle directory. */
  files: Record<string, string>;
  /** Files of the repository around it, besides `src/a.ts` (one line). */
  repo?: Record<string, string>;
  prose?: boolean;
};

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "okf-kit-linear-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function check(bundle: Bundle): { messages: string[]; details: string[] } {
  const files = {
    "src/a.ts": "export const a = 1;\n",
    ...bundle.repo,
    ...Object.fromEntries(
      Object.entries(bundle.files).map(([name, text]) => [`okf/${name}`, text]),
    ),
  };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const { findings } = runCheck(path.join(root, "okf"), {
    repoRoot: root,
    proseLineReferences: bundle.prose,
  });
  return {
    messages: findings.map((f) => f.message),
    details: findings.map((f) => f.detail ?? ""),
  };
}

const FRONT = "---\ntype: component\nsources:\n  - src/a.ts\n---\n\n";
const doc = (body: string): Bundle => ({ files: { "d.md": FRONT + body } });
const prose = (body: string): Bundle => ({ ...doc(body), prose: true });
const index = (body: string): Bundle => ({ files: { "index.md": body } });
const versioned = (version: string, document: string): Bundle => ({
  files: {
    "index.md": `---\nokf_version: "${version}"\n---\n\n# T\n`,
    "d.md": document,
  },
});
const v02 = (body: string) => versioned("0.2", FRONT + body);
const generatedBy = (version: string, by: string) =>
  versioned(
    version,
    `---\ntype: component\ngenerated:\n  at: 2026-01-01T00:00:00Z\n  by: "${by}"\n---\n\nbody\n`,
  );

/** `unit` repeated to about `kb` kilobytes. */
const fill = (unit: string, kb: number) =>
  unit.repeat(Math.ceil((kb * 1000) / unit.length));

// Each row: the input, and a finding that shows the document was judged. A
// finding's trigger stands before the long run, where the run must not end on
// the closer the trigger uses.
const rows: Array<[string, () => Bundle, string]> = [
  [
    "a run of path characters",
    () => doc("b.ts:1\n\n" + fill("a", 200)),
    "missing-file",
  ],
  ["a run of `-`", () => doc("b.ts:1\n\n" + fill("-", 220)), "missing-file"],
  ["a run of `.`", () => doc("b.ts:1\n\n" + fill(".", 220)), "missing-file"],
  [
    "a backticked run of directories",
    () => doc("../z.ts:1\n\n`" + fill("a/", 290)),
    "path-traversal-rejected",
  ],
  [
    "a run of path characters, prose references on",
    () => prose("see line 9 of src/a.ts.\n\n" + fill("a", 200)),
    "out-of-bounds",
  ],
  [
    "a run of `[`",
    // The closing `)` keeps the run inside what the link scan reads.
    () => doc("[g](gone.md)\n\n" + fill("[", 200) + "\n\n)"),
    "gone.md",
  ],
  [
    "a run of unclosed `[](`",
    () => doc("[g](gone.md)\n\n" + fill("[](", 300)),
    "gone.md",
  ],
  ["a run of `[^`", () => v02("[^nope]\n\n" + fill("[^", 300)), "[^nope]"],
  [
    "a long backtick run inside a paragraph, footnotes on",
    () => v02("[^nope] " + fill("`", 92) + fill(" y", 92)),
    "[^nope]",
  ],
  [
    "a long backtick run inside a line",
    () => doc("../z.ts:1\n\nx " + fill("`", 1000) + fill(" y", 1000)),
    "path-traversal-rejected",
  ],
  [
    "unclosed comments in index.md",
    () => index("prose\n\n" + fill("<!--", 700)),
    "free prose",
  ],
  [
    "unclosed comments, prose references on",
    () => prose("see line 9 of src/a.ts.\n\n" + fill("<!--", 750)),
    "out-of-bounds",
  ],
  [
    "unclosed comments, footnotes on",
    () => v02("[^nope]\n\n" + fill("<!--", 220)),
    "[^nope]",
  ],
  [
    "a heading with a run of blanks",
    () => index("prose\n\n# x" + fill(" ", 240) + "y\n"),
    "free prose",
  ],
  [
    "a heading with blanks before a `#`",
    () => index("prose\n\n# x" + fill(" ", 230) + "#y\n"),
    "free prose",
  ],
  [
    "a heading of blanks and a line separator",
    () => index("prose\n\n# " + fill(" ", 5) + "x\u2028\n"),
    "free prose",
  ],
  [
    "a list item of blanks and a line separator",
    () => index("prose\n\n- " + fill(" ", 230) + "x\u2028\n"),
    "free prose",
  ],
  [
    "a fence run and a line separator in index.md",
    () => index("prose\n\n" + fill("`", 250) + "\u2028\n"),
    "free prose",
  ],
  [
    "a fence run and a line separator in a concept doc",
    () => doc("../z.ts:1\n\n" + fill("~", 250) + "\u2028x\n"),
    "path-traversal-rejected",
  ],
  [
    "a cited target's heading of blanks and a line separator",
    () => ({
      ...doc("`t.md:#Nope`\n"),
      repo: { "t.md": "# " + fill(" ", 260) + "x\u2028\n" },
    }),
    "heading-section-not-found",
  ],
  [
    "generated.by full of `/` with a space, v0.2",
    () => generatedBy("0.2", fill("a/", 320) + " x"),
    "generated.by",
  ],
  [
    "generated.by full of `:` with a space, v0.3",
    () => generatedBy("0.3", fill("a:", 320) + " x"),
    "generated.by",
  ],
  [
    "many citations on one line",
    () => doc(fill("../z.ts:1 ", 1400)),
    "path-traversal-rejected",
  ],
  [
    "many short forms among many code spans",
    () => doc("../z.ts:1\n\n" + fill("`y` ", 625) + "\n" + fill("x:1-2 ", 625)),
    "path-traversal-rejected",
  ],
  [
    "many short forms after many citations",
    () => doc(fill("../z.ts:1 ", 1000) + fill(", :1-1 ", 1000)),
    "path-traversal-rejected",
  ],
  [
    "many short forms after many paragraphs",
    () => doc("../z.ts:1\n\n" + fill("x\n\n", 1050) + fill(", :1-1 ", 1050)),
    "short-form-unbound",
  ],
  [
    "many citations after many heading-section citations",
    () => doc(fill("`../z.md:#h` ", 1400) + fill("../z.ts:1 ", 1400)),
    "path-traversal-rejected",
  ],
  [
    "many malformed heading-section citations",
    () => doc(fill("`../z.md:#h` ", 1400) + fill("`../y.md:#` ", 1400)),
    "heading-section-malformed",
  ],
  [
    "many malformed unrecognised-extension citations",
    () => doc(fill("`../z.zz:1-2` ", 1650) + fill("`../y.zz:1#` ", 1650)),
    "extension-unrecognised",
  ],
  [
    "many malformed anchors on one line",
    () => doc(fill("../z.ts:1# ", 4000)),
    "path-traversal-rejected",
  ],
  [
    "many citations that only an earlier mention could resolve",
    () => doc(fill("b.ts:1 " + "x ".repeat(150), 1800)),
    "missing-file",
  ],
  [
    "a long log.md without entries",
    () => ({
      files: { "log.md": fill("x\n", 360) + fill("src/a.ts:1 ", 20) },
    }),
    "log.md",
  ],
];

describe("check takes time proportional to a document's size", () => {
  it.each(rows)(
    "%s",
    (_name, bundle, finds) => {
      const input = bundle();
      const started = performance.now();
      const { messages } = check(input);
      const elapsed = performance.now() - started;
      expect(messages.some((message) => message.includes(finds))).toBe(true);
      expect(elapsed).toBeLessThan(LIMIT_MS);
    },
    120_000,
  );
});

describe("citations that touch each other or sit in a code span", () => {
  const past = (cited: string) =>
    `\`${cited}\`: citation exceeds file length (1 line(s)) [range-exceeds-file]`;
  const shortForm = past("src/a.ts:8-9 (short-form)");
  const cases: Array<[string, string, string[]]> = [
    [
      "a citation starting right after another's line number",
      "src/a.ts:9src/b.ts:8",
      [past("src/a.ts:9"), past("src/b.ts:8")],
    ],
    [
      "one starting right after a range, and a third",
      "src/a.ts:7-9src/b.ts:8src/a.ts:6",
      [past("src/a.ts:7-9"), past("src/b.ts:8"), past("src/a.ts:6")],
    ],
    [
      "one starting right after a quoted anchor",
      'src/a.ts:9#"one"src/b.ts:8',
      [past('src/a.ts:9#"one"'), past("src/b.ts:8")],
    ],
    [
      "a backtick run closed by a longer one opens again with what is left",
      "src/a.ts:1 ` a`` , :8-9 ` z",
      [],
    ],
    [
      "a run with no partner closes half on half and leaves one to open",
      "src/a.ts:1 y ``` x , :8-9 ` z",
      [],
    ],
    [
      "a shorter run does not close a longer one",
      "src/a.ts:1 `` x , :8-9 ` z",
      [shortForm],
    ],
    [
      "a line break ends the search for a closing run",
      "src/a.ts:1 x ` y\n, :8-9 ` z",
      [shortForm],
    ],
    [
      "a short form after a citation inside the same code span",
      "` src/a.ts:1 , :8-9 `",
      [],
    ],
    [
      "a citation that starts right after a short form's colon leaves it alone",
      "src/a.ts:1 , :8-9.ts:1",
      [shortForm],
    ],
    [
      "a dash earlier on the same line does not make a citation a wrapped tail",
      "see a-b src/a.ts:9",
      [past("src/a.ts:9")],
    ],
    [
      "a wrapped tail behind a numbered-list marker is not judged",
      "see long-\n1. src/a.ts:9",
      [],
    ],
  ];

  it.each(cases)("%s", (_name, body, expected) => {
    const bundle = { ...doc(body), repo: { "src/b.ts": "b\n" } };
    const { messages } = check(bundle);
    expect(
      messages.filter((message) => message.includes("line(s)")).sort(),
    ).toEqual([...expected].sort());
  });

  it("resolves a bare name through the nearest earlier mention of the same doc", () => {
    const { details } = check({
      files: {
        // A `---` line opens no new log.md entry, so the mention still counts.
        "log.md": "- pkg/one/x.ts:1\n---\nthen x.ts:9",
        // The third `x.ts` must not take the bare second one for a mention.
        "one.md": FRONT + "pkg/one/x.ts:1 then x.ts:9 then x.ts:8",
        // A mention that only comes later resolves nothing.
        "three.md": FRONT + "x.ts:9 then pkg/one/x.ts:1",
        // Of two earlier mentions, the nearer one.
        "two.md": FRONT + "pkg/one/x.ts:1 pkg/two/x.ts:1 then x.ts:9",
      },
      repo: { "pkg/one/x.ts": "1\n", "pkg/two/x.ts": "2\n" },
    });
    expect(details.filter((d) => d.startsWith("resolvedTo"))).toEqual([
      "resolvedTo: pkg/one/x.ts",
      "resolvedTo: pkg/one/x.ts",
      "resolvedTo: pkg/one/x.ts",
      "resolvedTo: pkg/two/x.ts",
    ]);
  });

  it("cuts the text reported for a malformed anchor at 60 characters", () => {
    const { messages } = check(doc('src/a.ts:1#"' + "y".repeat(80)));
    expect(messages.join("\n")).toContain(`(raw: "\"${"y".repeat(59)}")`);
  });

  it("judges a log.md that starts with a blank line", () => {
    const { messages } = check({ files: { "log.md": "\nsrc/a.ts:9\n" } });
    expect(messages).toContain(past("src/a.ts:9"));
  });
});
