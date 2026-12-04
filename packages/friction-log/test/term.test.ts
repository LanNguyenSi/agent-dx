import { describe, expect, it } from "vitest";
import { sanitizeForTerminal, sanitizeForTerminalLine } from "../src/term.js";

// Control code points are written as escapes only, never as raw bytes.
const NUL = "\u0000";
const BEL = "\u0007";
const TAB = "\u0009";
const LF = "\u000a";
const CR = "\u000d";
const ESC = "\u001b";
const DEL = "\u007f";
const NEL = "\u0085";
const C1_LAST = "\u009f";
const LS = "\u2028";
const PS = "\u2029";

// Bidi controls: each one reorders what follows it on a terminal that honours
// it, so it must never reach the line raw either.
const ALM = "\u061c";
const LRM = "\u200e";
const RLM = "\u200f";
const LRE = "\u202a";
const RLE = "\u202b";
const PDF = "\u202c";
const LRO = "\u202d";
const RLO = "\u202e";
const LRI = "\u2066";
const RLI = "\u2067";
const FSI = "\u2068";
const PDI = "\u2069";

/** One case per bidi code point: raw input, expected one escape out. */
const BIDI_CASES: ReadonlyArray<readonly [string, string]> = [
  [ALM, "a\\u061cb"],
  [LRM, "a\\u200eb"],
  [RLM, "a\\u200fb"],
  [LRE, "a\\u202ab"],
  [RLE, "a\\u202bb"],
  [PDF, "a\\u202cb"],
  [LRO, "a\\u202db"],
  [RLO, "a\\u202eb"],
  [LRI, "a\\u2066b"],
  [RLI, "a\\u2067b"],
  [FSI, "a\\u2068b"],
  [PDI, "a\\u2069b"],
];

/** All bidi controls, for the "nothing raw survives" checks. */
const ALL_BIDI = BIDI_CASES.map(([raw]) => raw).join("");

/** Any code point that must never reach a terminal raw in one-line context. */
const RAW_CONTROL_IN_LINE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** Raw code points allowed in multi-line text: TAB and LF only. */
const RAW_CONTROL_OUTSIDE_TAB_LF =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

describe("sanitizeForTerminal", () => {
  it("escapes C0 controls and DEL as \\xNN", () => {
    expect(sanitizeForTerminal(`${ESC}[2J${BEL}x${NUL}y${DEL}`)).toBe(
      "\\x1b[2J\\x07x\\x00y\\x7f",
    );
  });

  it("escapes C1 controls (including U+0085) as \\uNNNN", () => {
    expect(sanitizeForTerminal(`a${NEL}b${C1_LAST}c`)).toBe(
      "a\\u0085b\\u009fc",
    );
  });

  it("escapes the Unicode line and paragraph separators as \\uNNNN", () => {
    expect(sanitizeForTerminal(`a${LS}b${PS}c`)).toBe("a\\u2028b\\u2029c");
  });

  it("keeps TAB and LF, escapes CR (it would rewind the line)", () => {
    expect(sanitizeForTerminal(`a${TAB}b${LF}c${CR}d`)).toBe("a\tb\nc\\x0dd");
  });

  it("leaves ordinary text byte-for-byte unchanged", () => {
    const plain = "mcp:agent-tasks/tasks_list 149kB blob \u00e9 \u2192 \u4e2d";
    expect(sanitizeForTerminal(plain)).toBe(plain);
    expect(sanitizeForTerminal("")).toBe("");
  });

  it("escapes each control class on its own and together, one escape each", () => {
    const inputs = [
      [TAB, "a\tb"] as const,
      [LF, "a\nb"] as const,
      [CR, "a\\x0db"] as const,
      [BEL, "a\\x07b"] as const,
      [ESC, "a\\x1bb"] as const,
      [NEL, "a\\u0085b"] as const,
      [LS, "a\\u2028b"] as const,
    ];
    for (const [raw, expected] of inputs) {
      expect(sanitizeForTerminal(`a${raw}b`)).toBe(expected);
    }
    // Together: TAB and LF survive, everything else becomes an escape, and no
    // input character is dropped (the order of the classes does not matter).
    expect(sanitizeForTerminal(`t${TAB}l${LF}c${CR}e${ESC}n${NEL}`)).toBe(
      "t\tl\nc\\x0de\\x1bn\\u0085",
    );
  });

  it("escapes each bidi control code point alone and all of them together", () => {
    for (const [raw, expected] of BIDI_CASES) {
      expect(sanitizeForTerminal(`a${raw}b`)).toBe(expected);
    }
    expect(sanitizeForTerminal(`x${ALL_BIDI}y`)).toBe(
      `x${BIDI_CASES.map(([, expected]) => expected.slice(1, -1)).join("")}y`,
    );
  });

  it("produces no raw control code point outside TAB and LF", () => {
    const hostile = `${ESC}[2J${BEL}${NUL}${CR}${LF}${TAB}${DEL}${NEL}${LS}${PS}${ALL_BIDI}`;
    expect(RAW_CONTROL_OUTSIDE_TAB_LF.test(sanitizeForTerminal(hostile))).toBe(
      false,
    );
  });
});

describe("sanitizeForTerminalLine", () => {
  it("escapes TAB, LF and CR on top of the other controls", () => {
    expect(sanitizeForTerminalLine(`a${TAB}b${LF}c${CR}d`)).toBe(
      "a\\x09b\\x0ac\\x0dd",
    );
    expect(sanitizeForTerminalLine(`${ESC}[2J`)).toBe("\\x1b[2J");
    expect(sanitizeForTerminalLine(`${BEL}${DEL}${NEL}${LS}${PS}`)).toBe(
      "\\x07\\x7f\\u0085\\u2028\\u2029",
    );
  });

  it("keeps ordinary text byte-for-byte unchanged", () => {
    const plain = "output-overflow  2026-05-17 19:00  tasks_list";
    expect(sanitizeForTerminalLine(plain)).toBe(plain);
    expect(sanitizeForTerminalLine("")).toBe("");
  });

  it("escapes TAB, LF and CR each alone and all three together", () => {
    expect(sanitizeForTerminalLine(`a${TAB}b`)).toBe("a\\x09b");
    expect(sanitizeForTerminalLine(`a${LF}b`)).toBe("a\\x0ab");
    expect(sanitizeForTerminalLine(`a${CR}b`)).toBe("a\\x0db");
    expect(sanitizeForTerminalLine(`${TAB}${LF}${CR}`)).toBe("\\x09\\x0a\\x0d");
  });

  it("escapes each bidi control code point alone and all of them together", () => {
    for (const [raw, expected] of BIDI_CASES) {
      expect(sanitizeForTerminalLine(`a${raw}b`)).toBe(expected);
    }
    expect(sanitizeForTerminalLine(`x${ALL_BIDI}y`)).toBe(
      `x${BIDI_CASES.map(([, expected]) => expected.slice(1, -1)).join("")}y`,
    );
  });

  it("leaves a hostile value with no raw control code point at all", () => {
    const hostile = `${ESC}[2J${BEL}${NUL}${CR}${LF}${TAB}${DEL}${NEL}${LS}${PS}${ALL_BIDI}`;
    const out = sanitizeForTerminalLine(hostile);
    expect(RAW_CONTROL_IN_LINE.test(out)).toBe(false);
    expect(out.split("\n")).toHaveLength(1);
  });
});
