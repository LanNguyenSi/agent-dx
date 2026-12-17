import type {
  FileKind,
  FileTarget,
  PackDefinition,
  Rule,
  RuleContext,
  Violation,
} from "../types.js";
import { findAllRegexClosedBy, offsetToLineCol } from "../util/text.js";

// ─────────────────────────── shared helpers ───────────────────────────

function appliesToStyle(file: FileTarget): boolean {
  return file.kind === "style";
}

function appliesToHeadingHosts(file: FileTarget): boolean {
  if (file.kind === "markup") return true;
  if (file.kind === "code") return /\.(tsx|jsx)$/i.test(file.path);
  return false;
}

// Blanks /* ... */ comments with spaces of the same length so offsets stay
// valid. Quoted strings are copied unchanged, so a "/*" inside a string
// (content: "/*") never opens a comment. As in CSS, a string ends at its
// matching unescaped quote or at a newline. An unquoted url( body runs to its
// closing ")" and is copied unchanged, so url(/*x.png) is a url token and not a
// comment opener. An unterminated /* is left as is.
function stripCssComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch && text[j] !== "\n") {
        j += text[j] === "\\" ? 2 : 1;
      }
      if (j < text.length && text[j] === ch) j += 1;
      j = Math.min(j, text.length);
      out += text.slice(i, j);
      i = j;
      continue;
    }
    if ((ch === "u" || ch === "U") && (i === 0 || !/[\w-]/.test(text[i - 1]))) {
      const m = /^url\([ \t\r\n\f]*/i.exec(text.slice(i, i + 64));
      if (m && text[i + m[0].length] !== '"' && text[i + m[0].length] !== "'") {
        let j = i + m[0].length;
        while (j < text.length && text[j] !== ")") {
          j += text[j] === "\\" ? 2 : 1;
        }
        j = Math.min(j + 1, text.length);
        out += text.slice(i, j);
        i = j;
        continue;
      }
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) {
        out += text.slice(i);
        break;
      }
      const end = close + 2;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function makeViolation(
  rule: Rule,
  file: FileTarget,
  startOffset: number,
  endOffset: number,
  matched: string,
  message: string,
): Violation {
  const start = offsetToLineCol(file.text, startOffset);
  const end = offsetToLineCol(file.text, endOffset);
  return {
    ruleId: rule.id,
    pack: rule.pack,
    severity: rule.defaultSeverity,
    path: file.path,
    line: start.line,
    column: start.column,
    endLine: end.line,
    endColumn: end.column,
    message,
    rationale: rule.rationale,
    matched,
  };
}

// Iterate balanced `{ ... }` blocks. Returns the inner body of each rule
// (everything between the matched braces) with its absolute start offset
// inside the original text. Skips strings to avoid matching `{` inside
// quoted content like `content: "{"`. Inside a string, backslash escapes are
// honored (as in CSS and in `stripCssComments`), so `content: "a\""` does not
// flip the string state and hide the rest of the file.
interface BlockSpan {
  /** offset of the opening `{` */
  openIndex: number;
  /** offset just past the closing `}` */
  closeIndex: number;
  /** the inner body (does not include the braces) */
  body: string;
  /** offset of the first char of `body` inside the original text */
  bodyStart: number;
}

function iterateBlocks(text: string): BlockSpan[] {
  const out: BlockSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open === -1) break;
    // walk forward, tracking nested braces and strings
    let depth = 1;
    let j = open + 1;
    let str: '"' | "'" | null = null;
    while (j < text.length && depth > 0) {
      const c = text[j];
      if (str) {
        if (c === "\\") j += 1;
        else if (c === str) str = null;
      } else if (c === '"' || c === "'") {
        str = c;
      } else if (c === "{") {
        depth++;
      } else if (c === "}") {
        depth--;
      }
      j++;
    }
    if (depth !== 0) break; // unbalanced — bail
    out.push({
      openIndex: open,
      closeIndex: j,
      bodyStart: open + 1,
      body: text.slice(open + 1, j - 1),
    });
    i = j;
  }
  return out;
}

// For each `{` of `text`, the offset of the `}` that closes it, or -1 when it
// is never closed (the other offsets hold -1 too). A `}` with nothing open is
// skipped. Every brace counts, quoted or not, as in a walk that counts depth
// from the opening brace, but each answer costs one step of a single pass
// instead of a walk to the end of the text for every unclosed brace.
function matchBraces(text: string): Int32Array {
  const close = new Int32Array(text.length).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 123) open.push(i);
    else if (c === 125 && open.length > 0) close[open.pop()!] = i;
  }
  return close;
}

// Walks every `prop: value;` declaration in a CSS body. Returns absolute
// offset (relative to the original file) of the property name start. Comments
// must already be stripped from `bodyText`.
interface Decl {
  prop: string;
  value: string;
  /** offset in original file at start of `prop` */
  propOffset: number;
  /** offset in original file at end of `value` (just past the last value char) */
  valueEnd: number;
}

const WHITESPACE = /\s/;
const DECLARATION_NAME = /[\w-]+/g;

function skipWhitespace(text: string, from: number): number {
  let i = from;
  while (i < text.length && WHITESPACE.test(text[i])) i++;
  return i;
}

// Reads the declarations the pattern
//   /([\w-]+)\s*:\s*([^;{}\n]*?)\s*(?:;|$)/g
// would find, in time linear in the text. The pattern retries a run of name
// characters at every split and a value at every start, so a long name, a
// long run of spaces in a value or many colons in front of a `{` cost the
// square of the text. A match is: a name (a whole run of `[\w-]`, since a
// shorter one cannot be followed by `:`), optional whitespace, a colon,
// whitespace, then the value up to the first `;`, `{`, `}` or line break.
// A `;` or the end of the text ends the declaration there; a `{` or `}` means
// the name does not start one; a line break ends it only when whitespace and
// then a `;` or the end of the text follow. The value is the text between the
// colon's whitespace and the end, without its trailing whitespace.
function iterateDeclarations(bodyText: string, bodyStart: number): Decl[] {
  const out: Decl[] = [];
  const size = bodyText.length;
  // The first `;`, `{`, `}` or line break at or after an offset, kept for the
  // range of offsets it holds for: names that fail share one stop.
  let stopFrom = 0;
  let stopAt = -1;
  const stopAfter = (from: number): number => {
    if (stopAt !== -1 && from >= stopFrom && from <= stopAt) return stopAt;
    let i = from;
    while (i < size) {
      const c = bodyText[i];
      if (c === ";" || c === "{" || c === "}" || c === "\n") break;
      i++;
    }
    stopFrom = from;
    stopAt = i;
    return i;
  };
  // The whitespace behind a line break, kept for the same reason.
  let breakAt = -1;
  let breakEnd = -1;
  const skipBehind = (at: number): number => {
    if (at !== breakAt) {
      breakAt = at;
      breakEnd = skipWhitespace(bodyText, at);
    }
    return breakEnd;
  };

  let pos = 0;
  while (pos < size) {
    DECLARATION_NAME.lastIndex = pos;
    const name = DECLARATION_NAME.exec(bodyText);
    if (!name) break;
    const nameEnd = name.index + name[0].length;
    pos = nameEnd;
    const colon = skipWhitespace(bodyText, nameEnd);
    if (bodyText[colon] !== ":") continue;
    const valueStart = skipWhitespace(bodyText, colon + 1);
    const stop = stopAfter(valueStart);
    let end: number;
    if (stop === size) {
      end = size;
    } else if (bodyText[stop] === ";") {
      end = stop + 1;
    } else if (bodyText[stop] === "\n") {
      const behind = skipBehind(stop);
      if (behind === size) end = size;
      else if (bodyText[behind] === ";") end = behind + 1;
      else continue;
    } else {
      continue;
    }
    pos = end;
    // Comments must already be stripped from `bodyText`. A `:hover` inside
    // the body has no value before the next `{`, so it never gets here.
    const value = bodyText.slice(valueStart, stop).trimEnd();
    if (value.length === 0) continue;
    out.push({
      prop: name[0].toLowerCase(),
      value,
      propOffset: bodyStart + name.index,
      valueEnd: bodyStart + end,
    });
  }
  return out;
}

// ─────────────────────────── Rule 1: gradient-text ───

const GRADIENT_TEXT_BG_CLIP = /(?:-webkit-)?background-clip\s*:\s*text\b/i;
const BACKGROUND_COLON = /background(?:-image)?\s*:/gi;
const LINEAR_GRADIENT_CALL = /\blinear-gradient\s*\(/gi;

// True when `body` matches
//   /background(?:-image)?\s*:[^;}]*\blinear-gradient\s*\(/i
// The pattern scans to the next `;` or `}` for every `background:` that has no
// gradient after it, which costs the square of the text on a body of
// `background:` repeated. Here the end of the `;` / `}` delimited run and the
// next gradient call are each looked up once for a stretch of
// `background:` openers, and a call counts when it starts before the run ends.
function hasBackgroundGradient(body: string): boolean {
  let call: RegExpExecArray | null | undefined;
  let runEnd = -1;
  BACKGROUND_COLON.lastIndex = 0;
  let background: RegExpExecArray | null;
  while ((background = BACKGROUND_COLON.exec(body)) !== null) {
    const afterColon = background.index + background[0].length;
    if (call === undefined || (call !== null && call.index < afterColon)) {
      LINEAR_GRADIENT_CALL.lastIndex = afterColon;
      call = LINEAR_GRADIENT_CALL.exec(body);
    }
    if (call === null) return false;
    if (runEnd === -1 || afterColon > runEnd) {
      let i = afterColon;
      while (i < body.length && body[i] !== ";" && body[i] !== "}") i++;
      runEnd = i;
    }
    if (call.index < runEnd) return true;
  }
  return false;
}

const gradientText: Rule = {
  id: "ui-slop/gradient-text",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "`background-clip: text` combined with a linear-gradient background paints text in gradient colors — the signature LLM-generated landing-page headline. Common, low-effort, almost always agent-templated.",
  appliesTo: appliesToStyle,
  check({ file }: RuleContext): Violation[] {
    const text = stripCssComments(file.text);
    const violations: Violation[] = [];
    for (const block of iterateBlocks(text)) {
      const clipMatch = GRADIENT_TEXT_BG_CLIP.exec(block.body);
      if (!clipMatch) continue;
      if (!hasBackgroundGradient(block.body)) continue;
      const startOffset = block.bodyStart + clipMatch.index;
      const endOffset = startOffset + clipMatch[0].length;
      violations.push(
        makeViolation(
          gradientText,
          file,
          startOffset,
          endOffset,
          clipMatch[0],
          "Gradient text (`background-clip: text` + linear-gradient) — a hallmark of agent-generated landing-page headlines.",
        ),
      );
    }
    return violations;
  },
};

// ─────────────────────────── Rule 2: ai-color-palette ───
// Detect gradients whose stops contain BOTH a purple/violet color AND a
// cyan/teal color. Works on hex (#rgb / #rrggbb) and hsl()/hsla() values.

const PURPLE_HUE: [number, number] = [260, 290];
const CYAN_HUE: [number, number] = [170, 200];

function hueInRange(h: number, range: [number, number]): boolean {
  return h >= range[0] && h <= range[1];
}

function expandShortHex(hex: string): string {
  // `#abc` → `aabbcc`; `#aabbcc` → `aabbcc`
  const stripped = hex.replace(/^#/, "");
  if (stripped.length === 3) {
    return stripped
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (stripped.length === 6) return stripped;
  // 4- or 8-char hex with alpha — strip alpha
  if (stripped.length === 4) {
    return stripped
      .slice(0, 3)
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (stripped.length === 8) return stripped.slice(0, 6);
  return "";
}

function hexToHsl(hex: string): { h: number; s: number; l: number } | null {
  const expanded = expandShortHex(hex);
  if (expanded.length !== 6) return null;
  const r = parseInt(expanded.slice(0, 2), 16) / 255;
  const g = parseInt(expanded.slice(2, 4), 16) / 255;
  const b = parseInt(expanded.slice(4, 6), 16) / 255;
  if ([r, g, b].some((v) => Number.isNaN(v))) return null;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
        break;
      case g:
        h = ((b - r) / d + 2) * 60;
        break;
      default:
        h = ((r - g) / d + 4) * 60;
        break;
    }
  }
  return { h, s, l };
}

interface ColorClass {
  purple: boolean;
  cyan: boolean;
}

function classifyColor(token: string): ColorClass {
  const t = token.trim().toLowerCase();
  const out: ColorClass = { purple: false, cyan: false };
  // hex
  const hexMatch = /^#([0-9a-f]{3,8})$/.exec(t);
  if (hexMatch) {
    const hsl = hexToHsl(t);
    if (!hsl) return out;
    // require enough saturation + mid lightness to call it a "color"
    if (hsl.s < 0.25) return out;
    if (hsl.l < 0.1 || hsl.l > 0.9) return out;
    if (hueInRange(hsl.h, PURPLE_HUE)) out.purple = true;
    else if (hueInRange(hsl.h, CYAN_HUE)) out.cyan = true;
    return out;
  }
  // hsl()/hsla()
  const hslMatch = HSL_COLOR.exec(t);
  if (hslMatch) return classifyHsl(hslMatch);
  return out;
}

// The leading `hsl(` / `hsla(` colour of a lower case string. Case is spelled
// out in the pattern for the one that reads the text as it is.
const HSL_COLOR =
  /^hsla?\(\s*(-?\d+(?:\.\d+)?)(?:\s*deg)?[\s,]+(\d+(?:\.\d+)?)%[\s,]+(\d+(?:\.\d+)?)%/;
const HSL_COLOR_AT =
  /[hH][sS][lL][aA]?\(\s*(-?\d+(?:\.\d+)?)(?:\s*[dD][eE][gG])?[\s,]+(\d+(?:\.\d+)?)%[\s,]+(\d+(?:\.\d+)?)%/y;

function classifyHsl(m: RegExpExecArray): ColorClass {
  const out: ColorClass = { purple: false, cyan: false };
  let h = Number(m[1]);
  const s = Number(m[2]) / 100;
  const l = Number(m[3]) / 100;
  if (s < 0.25) return out;
  if (l < 0.1 || l > 0.9) return out;
  h = ((h % 360) + 360) % 360;
  if (hueInRange(h, PURPLE_HUE)) out.purple = true;
  else if (hueInRange(h, CYAN_HUE)) out.cyan = true;
  return out;
}

// A gradient call (linear or radial) and whether its colour stops hold a
// purple and a cyan colour.
interface GradientCall {
  /** offset of the `linear-gradient(` / `radial-gradient(` start */
  startOffset: number;
  /** offset just past the closing `)` */
  endOffset: number;
  purple: boolean;
  cyan: boolean;
}

const GRADIENT_HEAD = /\b(?:linear|radial)-gradient\s*\(/gi;
const HEX_COLOR = /#[0-9a-fA-F]{3,8}\b/g;
const HSL_OPEN = /hsla?\(/gi;

// First index of `starts` that is at least `from`, or `starts.length`.
function firstAtOrAfter(starts: number[], from: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] < from) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Every gradient call of `text` that is closed, in order of its start, up to
// the first one that is not (a call counts its parentheses to the end of the
// text, and the scan stops at a call that never closes).
//
// A call's colour stops are the pieces of its parentheses between top-level
// commas; a piece holds the first `#hex` colour and the first `hsl()` colour
// it contains. Calls nest, so reading each call's text again, splitting it
// and searching it costs time quadratic in the text. Here every comma and
// parenthesis is read once, and the first colour of a piece is found among
// the colours of the whole text, which are listed once and looked up by
// offset. An `hsl()` colour is classified once, however many pieces choose it.
function iterateGradients(text: string): GradientCall[] {
  const heads: Array<{ index: number; open: number }> = [];
  GRADIENT_HEAD.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GRADIENT_HEAD.exec(text)) !== null) {
    heads.push({ index: m.index, open: m.index + m[0].length - 1 });
  }
  if (heads.length === 0) return [];

  const hexStart: number[] = [];
  HEX_COLOR.lastIndex = 0;
  while ((m = HEX_COLOR.exec(text)) !== null) hexStart.push(m.index);
  // An `hsl(` colour runs to the first `)` after its `(`, and holds at least
  // one character before it.
  const hslStart: number[] = [];
  const hslEnd: number[] = [];
  let closeAt = -2;
  HSL_OPEN.lastIndex = 0;
  while ((m = HSL_OPEN.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    if (text[open + 1] === ")") continue;
    if (closeAt < open + 1) closeAt = text.indexOf(")", open + 1);
    // No `)` follows, so no later `hsl(` holds a colour either.
    if (closeAt === -1) break;
    hslStart.push(m.index);
    hslEnd.push(closeAt + 1);
  }

  // A hex colour is at most nine characters, so it is classified where it is
  // found. An `hsl()` colour is read up to its numbers, but the whitespace in
  // front of them has no limit and many pieces can choose the same colour, so
  // it is classified once.
  const classOfHex = (at: number): ColorClass => {
    HEX_COLOR.lastIndex = at;
    return classifyColor(HEX_COLOR.exec(text)![0]);
  };
  const hslClass = new Map<number, ColorClass>();
  const classOfHsl = (at: number): ColorClass => {
    let cls = hslClass.get(at);
    if (!cls) {
      HSL_COLOR_AT.lastIndex = at;
      const hsl = HSL_COLOR_AT.exec(text);
      cls = hsl ? classifyHsl(hsl) : { purple: false, cyan: false };
      hslClass.set(at, cls);
    }
    return cls;
  };

  // One pass over the parentheses. Each open one holds the start of the
  // piece being read and the colours seen so far; a piece ends at a
  // top-level comma and at the closing parenthesis.
  interface Open {
    pieceStart: number;
    head: number;
    purple: boolean;
    cyan: boolean;
  }
  const headAt = new Map<number, number>();
  heads.forEach((head, k) => headAt.set(head.open, k));
  const closeOf = new Array<number>(heads.length).fill(-1);
  const purpleOf = new Array<boolean>(heads.length).fill(false);
  const cyanOf = new Array<boolean>(heads.length).fill(false);
  const stack: Open[] = [];
  const endPiece = (open: Open, end: number): void => {
    if (open.head === -1) return;
    const hex = firstAtOrAfter(hexStart, open.pieceStart);
    if (hex < hexStart.length && hexStart[hex] < end) {
      const cls = classOfHex(hexStart[hex]);
      if (cls.purple) open.purple = true;
      if (cls.cyan) open.cyan = true;
    }
    const hsl = firstAtOrAfter(hslStart, open.pieceStart);
    if (hsl < hslStart.length && hslEnd[hsl] <= end) {
      const cls = classOfHsl(hslStart[hsl]);
      if (cls.purple) open.purple = true;
      if (cls.cyan) open.cyan = true;
    }
  };
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 40) {
      stack.push({
        pieceStart: i + 1,
        head: headAt.get(i) ?? -1,
        purple: false,
        cyan: false,
      });
    } else if (c === 44 && stack.length > 0) {
      const open = stack[stack.length - 1];
      endPiece(open, i);
      open.pieceStart = i + 1;
    } else if (c === 41 && stack.length > 0) {
      const open = stack.pop()!;
      endPiece(open, i);
      if (open.head !== -1) {
        closeOf[open.head] = i + 1;
        purpleOf[open.head] = open.purple;
        cyanOf[open.head] = open.cyan;
      }
    }
  }

  const out: GradientCall[] = [];
  for (let k = 0; k < heads.length; k++) {
    if (closeOf[k] === -1) break;
    out.push({
      startOffset: heads[k].index,
      endOffset: closeOf[k],
      purple: purpleOf[k],
      cyan: cyanOf[k],
    });
  }
  return out;
}

const aiColorPalette: Rule = {
  id: "ui-slop/ai-color-palette",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "A gradient that mixes a violet/purple stop (hue 260–290) with a cyan/teal stop (hue 170–200) is the signature LLM color combo — overwhelmingly the default palette an agent reaches for when asked to make something `vibrant` or `modern`.",
  appliesTo: appliesToStyle,
  check({ file }: RuleContext): Violation[] {
    const text = stripCssComments(file.text);
    const violations: Violation[] = [];
    for (const grad of iterateGradients(text)) {
      if (grad.purple && grad.cyan) {
        violations.push(
          makeViolation(
            aiColorPalette,
            file,
            grad.startOffset,
            grad.endOffset,
            text.slice(
              grad.startOffset,
              Math.min(grad.endOffset, grad.startOffset + 80),
            ),
            "Purple/violet + cyan/teal gradient — the signature LLM color combo. Pick a palette that wasn't auto-generated.",
          ),
        );
      }
    }
    return violations;
  },
};

// ─────────────────────────── Rule 3: animate-layout-properties ───

const LAYOUT_PROPS = new Set([
  "width",
  "height",
  "min-width",
  "max-width",
  "min-height",
  "max-height",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "top",
  "left",
  "right",
  "bottom",
]);

// `transition: all <duration>` is the single biggest layout-trash offender
// in agent-generated CSS — it animates every property change, including
// width/height/padding/margin. Flag separately from LAYOUT_PROPS because
// `all` is not a real CSS property and must not match inside @keyframes.
const TRANSITION_BLANKET_PROPS = new Set(["all"]);

const animateLayoutProperties: Rule = {
  id: "ui-slop/animate-layout-properties",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "Animating layout properties (width, height, padding, margin, top/left/right/bottom) triggers layout on every frame. Agent-generated CSS reaches for these by default; transform + opacity are almost always the correct alternative.",
  appliesTo: appliesToStyle,
  check({ file }: RuleContext): Violation[] {
    const text = stripCssComments(file.text);
    const violations: Violation[] = [];

    // (a) `@keyframes` blocks containing animated layout props.
    const keyframesHead = /@(?:-webkit-)?keyframes\s+[\w-]+\s*/g;
    let m: RegExpExecArray | null;
    // The `{` after a head and the `}` closing it are looked up once for a
    // run of heads, not by a walk to the end of the text for each of them.
    let braceClose: Int32Array | undefined;
    let braceAt = -1;
    while ((m = keyframesHead.exec(text)) !== null) {
      // find the brace immediately after
      const from = m.index + m[0].length;
      const braceIdx = braceAt >= from ? braceAt : text.indexOf("{", from);
      // No `{` follows this head, so none follows a later one.
      if (braceIdx === -1) break;
      braceAt = braceIdx;
      // find the matching brace
      braceClose ??= matchBraces(text);
      if (braceClose[braceIdx] === -1) continue;
      const j = braceClose[braceIdx] + 1;
      const outerBody = text.slice(braceIdx + 1, j - 1);
      const outerBodyStart = braceIdx + 1;

      // Inside @keyframes the inner bodies are `0% { ... }` / `from { ... }`.
      for (const inner of iterateBlocks(outerBody)) {
        const absoluteBodyStart = outerBodyStart + inner.bodyStart;
        for (const decl of iterateDeclarations(inner.body, absoluteBodyStart)) {
          if (LAYOUT_PROPS.has(decl.prop)) {
            violations.push(
              makeViolation(
                animateLayoutProperties,
                file,
                decl.propOffset,
                decl.valueEnd,
                `${decl.prop}: ${decl.value}`,
                `\`${decl.prop}\` animated inside @keyframes — forces layout every frame. Use \`transform\` / \`opacity\` instead.`,
              ),
            );
          }
        }
      }
      keyframesHead.lastIndex = j;
    }

    // (b) `transition: <props>` and `transition-property: <props>`. Match
    // declarations across the whole file (declarations outside any rule
    // still apply for the lint).
    const transitionRe = /\btransition(?:-property)?\s*:\s*([^;}]+)/gi;
    let tm: RegExpExecArray | null;
    while ((tm = transitionRe.exec(text)) !== null) {
      const value = tm[1];
      // split on commas (top-level) — each shorthand has the property name
      // as its first token.
      const parts = value.split(",");
      for (const part of parts) {
        const tokens = part.trim().split(/\s+/);
        const propName = tokens[0]?.toLowerCase();
        if (!propName) continue;
        const isLayout = LAYOUT_PROPS.has(propName);
        const isBlanket = TRANSITION_BLANKET_PROPS.has(propName);
        if (isLayout || isBlanket) {
          const start = tm.index;
          const end = tm.index + tm[0].length;
          const reason = isBlanket
            ? `\`transition: all\` animates every changed property, including width/height/padding/margin. Name the properties you actually want to transition.`
            : `\`transition\` on layout property \`${propName}\` — animates layout on every frame. Use \`transform\` / \`opacity\`.`;
          violations.push(
            makeViolation(
              animateLayoutProperties,
              file,
              start,
              end,
              tm[0],
              reason,
            ),
          );
          break; // one violation per declaration is enough
        }
      }
    }

    return violations;
  },
};

// ─────────────────────────── Rule 4: skipped-heading-levels ───

const skippedHeadingLevels: Rule = {
  id: "ui-slop/skipped-heading-levels",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "Skipping heading levels (e.g. h1 → h3 with no h2) breaks document structure for screen readers and is a tell that the agent generated visual hierarchy without thinking about semantics.",
  appliesTo: appliesToHeadingHosts,
  check({ file }: RuleContext): Violation[] {
    // Case-sensitive on purpose: HTML5 headings are lowercase, and JSX
    // intrinsic-element headings are lowercase by convention. PascalCase
    // `<H1>` / `<H3>` are React components, not headings — flagging them
    // would be a false positive.
    const headingRe = /<h([1-6])\b[^>]*>/g;
    const violations: Violation[] = [];
    let prevLevel = 0;
    // An opener without a `>` after it matches nothing, and retried it would
    // read the rest of the text: only the text up to the last `>` is read.
    for (const m of findAllRegexClosedBy(file.text, headingRe, ">")) {
      const level = Number(m.groups[1]);
      if (prevLevel > 0 && level > prevLevel + 1) {
        violations.push(
          makeViolation(
            skippedHeadingLevels,
            file,
            m.index,
            m.index + m.match.length,
            m.match,
            `Heading jumps from h${prevLevel} to h${level} — skipped level h${prevLevel + 1}.`,
          ),
        );
      }
      prevLevel = level;
    }
    return violations;
  },
};

// ─────────────────────────── Rule 5: monospace-everywhere ───

const MONOSPACE_FONTS = new Set([
  "monospace",
  "jetbrains mono",
  "fira code",
  "fira mono",
  "ibm plex mono",
  "menlo",
  "consolas",
  "courier new",
  "courier",
  "source code pro",
  "sf mono",
  "ubuntu mono",
  "roboto mono",
  "inconsolata",
  "cascadia code",
  "cascadia mono",
]);

const TOP_LEVEL_SELECTORS = new Set([
  ":root",
  "html",
  "body",
  "html, body",
  "body, html",
]);

function normalizeSelector(sel: string): string {
  return sel.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseFontFamilyValue(value: string): string[] {
  // split on commas, strip quotes + whitespace
  return value
    .split(",")
    .map((part) =>
      part
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .toLowerCase(),
    )
    .filter((part) => part.length > 0);
}

const monospaceEverywhere: Rule = {
  id: "ui-slop/monospace-everywhere",
  pack: "ui-slop",
  defaultSeverity: "info",
  enabledByDefault: false,
  rationale:
    "Setting a monospace-only font-family on `html`/`body`/`:root` makes the whole page look like a terminal demo. Intentional for some technical-product landing pages — off by default for that reason.",
  appliesTo: appliesToStyle,
  check({ file }: RuleContext): Violation[] {
    const text = stripCssComments(file.text);
    const violations: Violation[] = [];
    // Walk top-level rules: capture the selector preceding each block.
    let cursor = 0;
    for (const block of iterateBlocks(text)) {
      const selectorText = text.slice(cursor, block.openIndex);
      cursor = block.closeIndex;
      // Trim leading `}` / `;` etc. Take the substring after the last `}` or `;` (works for sequential rules).
      const lastTerm = Math.max(
        selectorText.lastIndexOf("}"),
        selectorText.lastIndexOf(";"),
      );
      const selector = normalizeSelector(selectorText.slice(lastTerm + 1));
      if (!TOP_LEVEL_SELECTORS.has(selector)) continue;

      for (const decl of iterateDeclarations(block.body, block.bodyStart)) {
        if (decl.prop !== "font-family") continue;
        const families = parseFontFamilyValue(decl.value);
        if (families.length === 0) continue;
        if (families.every((f) => MONOSPACE_FONTS.has(f))) {
          violations.push(
            makeViolation(
              monospaceEverywhere,
              file,
              decl.propOffset,
              decl.valueEnd,
              `${decl.prop}: ${decl.value}`,
              `Top-level \`font-family\` is monospace-only on \`${selector}\` — whole page renders as a terminal.`,
            ),
          );
        }
      }
    }
    return violations;
  },
};

// ─────────────────────────── Rule 6: flat-type-hierarchy ───

function fontSizeToPx(value: string): number | null {
  const m = /^(-?(?:\d+|\d*\.\d+))\s*(px|rem|em|pt|%)?$/i.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] ?? "px").toLowerCase();
  switch (unit) {
    case "px":
      return n;
    case "rem":
    case "em":
      return n * 16;
    case "pt":
      return n * (96 / 72);
    case "%":
      return (n / 100) * 16;
    default:
      return null;
  }
}

const flatTypeHierarchy: Rule = {
  id: "ui-slop/flat-type-hierarchy",
  pack: "ui-slop",
  defaultSeverity: "info",
  enabledByDefault: false,
  rationale:
    "If a stylesheet declares 3+ distinct `font-size` values but the ratio between consecutive sizes is below 1.125, the type hierarchy is too flat to read as a hierarchy. Off by default because mature design systems sometimes use intentionally subtle steps.",
  appliesTo: appliesToStyle,
  check({ file }: RuleContext): Violation[] {
    const text = stripCssComments(file.text);
    const decls: Decl[] = [];
    for (const block of iterateBlocks(text)) {
      for (const d of iterateDeclarations(block.body, block.bodyStart)) {
        if (d.prop === "font-size") decls.push(d);
      }
    }
    const seen = new Map<number, Decl>();
    for (const d of decls) {
      const px = fontSizeToPx(d.value);
      if (px === null) continue;
      // Round to 2 decimals to dedupe near-identical values.
      const key = Math.round(px * 100) / 100;
      if (!seen.has(key)) seen.set(key, d);
    }
    if (seen.size < 3) return [];
    const sorted = [...seen.keys()].sort((a, b) => a - b);
    // Require EVERY consecutive ratio to be below 1.125 — a single healthy
    // jump in the scale (e.g. 8 → 16 → 17 → 18) means the hierarchy is
    // fine; only flag when the whole scale is uniformly flat.
    let allFlat = true;
    for (let i = 1; i < sorted.length; i++) {
      const ratio = sorted[i] / sorted[i - 1];
      if (ratio >= 1.125) {
        allFlat = false;
        break;
      }
    }
    if (!allFlat) return [];
    // Report on the smallest font-size declaration as the anchor.
    const anchor = seen.get(sorted[0])!;
    return [
      makeViolation(
        flatTypeHierarchy,
        file,
        anchor.propOffset,
        anchor.valueEnd,
        `${anchor.prop}: ${anchor.value}`,
        `Type scale is too flat: ${sorted.length} distinct font-sizes with consecutive ratio < 1.125. Hierarchy will not read as hierarchy.`,
      ),
    ];
  },
};

// ─────────────────────────── Rule 7: focus-outline-removed ───

// A declaration counts as a visible replacement focus indicator when it is a
// painting property (`box-shadow`, `background`, `background-color`,
// `background-image`, `border` and its colour / style longhands,
// `text-decoration`, `text-decoration-line`, `text-decoration-color`) with a
// value that actually paints. A width on its own (`border-width`), the
// decoration tuning longhands (`text-decoration-thickness`,
// `text-decoration-skip-ink`, ...), `border-radius*`, `border-collapse`,
// `border-image*` and friends do not paint a focus change by themselves, and
// a value of `none` / `0` / `transparent` / `initial` / `unset` removes or
// resets rather than adds one. `outline-color` / `outline-offset` never
// count: they only matter next to a visible outline, and a block that removes
// the outline has none.
const BORDER_PAINT_PROP =
  /^border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-(?:color|style))?$/;
const TEXT_DECORATION_PAINT_PROP = /^text-decoration(?:-(?:line|color))?$/;
const NON_PAINTING_VALUE = /^(?:none|0|0px|transparent|initial|unset)$/;

function isFocusReplacement(d: { prop: string; value: string }): boolean {
  const { prop } = d;
  const paints =
    prop === "box-shadow" ||
    prop === "background" ||
    prop === "background-color" ||
    prop === "background-image" ||
    TEXT_DECORATION_PAINT_PROP.test(prop) ||
    BORDER_PAINT_PROP.test(prop);
  if (!paints) return false;
  const value = d.value
    .replace(/!important\s*$/i, "")
    .trim()
    .toLowerCase();
  return value.length > 0 && !NON_PAINTING_VALUE.test(value);
}

const OUTLINE_REMOVED_VALUE = /^(?:none|0|0px)(?:\s*!important)?$/i;

function isOutlineProp(prop: string): boolean {
  return prop === "outline" || prop === "outline-style";
}

// An outline value that draws nothing visible: a removal, or any token that
// hides it (`2px solid transparent`, the shape of a common `outline-none`
// utility; `0 none`; `hidden`) or resets it (`initial`, `unset`, `inherit`,
// `revert`). A `var(...)` value counts as visible.
const OUTLINE_INVISIBLE_TOKEN =
  /(?:^|\s)(?:none|hidden|transparent|0|0px|initial|unset|inherit|revert|revert-layer)(?=\s|$)/i;

function outlinePaints(value: string): boolean {
  const v = value.replace(/!important\s*$/i, "").trim();
  if (v.length === 0 || OUTLINE_REMOVED_VALUE.test(v)) return false;
  // Colour functions such as `rgb(0 0 0)` carry bare `0` arguments; test the
  // tokens outside parentheses only.
  // A call is cut up to its `)`, so only the text up to the last `)` is
  // scanned: every `(` that is never closed would otherwise look for a `)`
  // through the rest of the value, which costs time quadratic in its length.
  const lastClose = v.lastIndexOf(")");
  const outside =
    lastClose === -1
      ? v
      : v.slice(0, lastClose + 1).replace(/\([^)]*\)/g, "()") +
        v.slice(lastClose + 1);
  return !OUTLINE_INVISIBLE_TOKEN.test(outside);
}

// True when the declarations set a visible outline (the last outline
// declaration paints) or a replacement indicator.
function providesFocusIndicator(decls: Decl[]): boolean {
  const outlines = decls.filter((d) => isOutlineProp(d.prop));
  const last = outlines[outlines.length - 1];
  if (last && outlinePaints(last.value)) return true;
  return decls.some(isFocusReplacement);
}

// True when one of `decls` resets `prop`: the same property, a shorthand of it
// (`border: 0` resets `border-color`, `background: none` resets
// `background-image`), or a longhand of it with a non-painting value
// (`border-width: 0` or `border-style: none` resets `border`).
function resetsProperty(decls: Decl[], prop: string): boolean {
  return decls.some(
    (d) =>
      d.prop === prop ||
      prop.startsWith(`${d.prop}-`) ||
      (d.prop.startsWith(`${prop}-`) &&
        NON_PAINTING_VALUE.test(
          d.value
            .replace(/!important\s*$/i, "")
            .trim()
            .toLowerCase(),
        )),
  );
}

const focusOutlineRemoved: Rule = {
  id: "ui-slop/focus-outline-removed",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "`outline: none` (or `0`) on a `:focus` / `:focus-visible` rule with no replacement indicator (box-shadow, border, background, text-decoration) leaves keyboard users with no visible focus. Agents strip the browser default to make a control look clean and rarely add a replacement.",
  appliesTo: appliesToStyle,
  check({ file }: RuleContext): Violation[] {
    const text = stripCssComments(file.text);
    interface FocusBlock {
      order: number;
      selector: string;
      base: string;
      visible: boolean;
      decls: Decl[];
    }
    const blocks: FocusBlock[] = [];
    let cursor = 0;
    for (const block of iterateBlocks(text)) {
      const selectorText = text.slice(cursor, block.openIndex);
      cursor = block.closeIndex;
      const lastTerm = Math.max(
        selectorText.lastIndexOf("}"),
        selectorText.lastIndexOf(";"),
      );
      // `:focus:not(:focus-visible)` is the documented way to drop the mouse
      // focus ring while keeping the keyboard one, so it is not a target.
      const selector = normalizeSelector(
        selectorText.slice(lastTerm + 1),
      ).replace(/:focus:not\(\s*:focus-visible\s*\)/g, "");
      if (!/:focus(?:-visible)?(?![\w-])/.test(selector)) continue;
      blocks.push({
        order: block.openIndex,
        selector,
        base: selector.replace(/:focus(?:-visible)?(?![\w-])/g, ""),
        visible: /:focus-visible(?![\w-])/.test(selector),
        decls: iterateDeclarations(block.body, block.bodyStart),
      });
    }
    // What the `:focus-visible` blocks of one base selector offer, read once
    // so that a removal does not compare itself with every block:
    //  - `lastProviderOrder`: the offset of the last block that provides a
    //    focus indicator (it excuses a removal that comes before it);
    //  - `replacementFrom`: for each property a block sets as a replacement
    //    indicator, the offset of the first block that does (it excuses a
    //    removal that comes after it, unless the removal resets the property).
    // The replacement properties are a short fixed list (`box-shadow`, the
    // `background*`, `border*` and `text-decoration*` ones), so a removal
    // reads its own declarations a bounded number of times.
    interface VisibleBase {
      lastProviderOrder: number;
      replacementFrom: Map<string, number>;
    }
    const visibleByBase = new Map<string, VisibleBase>();
    for (const o of blocks) {
      if (!o.visible) continue;
      let entry = visibleByBase.get(o.base);
      if (!entry) {
        entry = { lastProviderOrder: -1, replacementFrom: new Map() };
        visibleByBase.set(o.base, entry);
      }
      if (providesFocusIndicator(o.decls)) entry.lastProviderOrder = o.order;
      for (const r of o.decls) {
        if (isFocusReplacement(r) && !entry.replacementFrom.has(r.prop)) {
          entry.replacementFrom.set(r.prop, o.order);
        }
      }
    }
    const violations: Violation[] = [];
    for (const b of blocks) {
      const decls = b.decls;
      const outlines = decls.filter((d) => isOutlineProp(d.prop));
      const removed = outlines[outlines.length - 1];
      if (!removed || !OUTLINE_REMOVED_VALUE.test(removed.value.trim())) {
        continue;
      }
      if (decls.some(isFocusReplacement)) continue;
      // A `:focus-visible` block for the same base selector can still keep a
      // keyboard indicator. Both selectors have the same specificity, so for
      // a property both blocks set, the later block wins the cascade. A later
      // `:focus-visible` block excuses the removal with a visible outline or
      // a replacement. An earlier one excuses it only with a replacement the
      // `:focus` block does not reset: the removal overrides its outline but
      // leaves its box-shadow or border in place.
      const visible = b.visible ? undefined : visibleByBase.get(b.base);
      if (
        visible &&
        (visible.lastProviderOrder > b.order ||
          [...visible.replacementFrom].some(
            ([prop, order]) => order < b.order && !resetsProperty(decls, prop),
          ))
      ) {
        continue;
      }
      violations.push(
        makeViolation(
          focusOutlineRemoved,
          file,
          removed.propOffset,
          removed.valueEnd,
          `${removed.prop}: ${removed.value}`,
          `Focus outline removed on \`${b.selector}\` with no replacement indicator; keyboard focus becomes invisible. Add a box-shadow, border or background change.`,
        ),
      );
    }
    return violations;
  },
};

// ─────────────────────────── Rule 8: viewport-zoom-disabled ───

const VIEWPORT_META = /<meta\b[^>]*>/gi;
const VIEWPORT_NAME = /\bname\s*=\s*["']viewport["']/i;
const ZOOM_DISABLED =
  /user-scalable\s*=\s*(?:no|0)(?=[\s,;"'>/]|$)|maximum-scale\s*=\s*1(?:\.0+)?(?=[\s,;"'>/]|$)/i;

const viewportZoomDisabled: Rule = {
  id: "ui-slop/viewport-zoom-disabled",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "`user-scalable=no` or `maximum-scale=1` in the viewport meta tag blocks pinch-zoom, which low-vision users rely on (WCAG 1.4.4). Agents copy the snippet to stop iOS input zoom or to make a page feel app-like.",
  appliesTo: appliesToHeadingHosts,
  check({ file }: RuleContext): Violation[] {
    const violations: Violation[] = [];
    for (const m of findAllRegexClosedBy(file.text, VIEWPORT_META, ">")) {
      if (!VIEWPORT_NAME.test(m.match)) continue;
      const zoom = ZOOM_DISABLED.exec(m.match);
      if (!zoom) continue;
      const start = m.index + zoom.index;
      violations.push(
        makeViolation(
          viewportZoomDisabled,
          file,
          start,
          start + zoom[0].length,
          zoom[0],
          `Viewport meta disables zoom (\`${zoom[0]}\`); users cannot pinch-zoom the page.`,
        ),
      );
    }
    return violations;
  },
};

// ─────────────────────────── Rule 9: img-missing-alt ───

// Returns, for the tag that starts at `from`, the offset just past the `>`
// that closes it, skipping quoted attribute values and `{...}` JSX
// expressions so an arrow function or `>` inside an attribute does not end
// the tag early, or -1 when nothing closes it. The finder is made for one
// text: a tag that is never closed would otherwise be read to the end of the
// text again for every `<img` behind it. The reading is a walk outside quotes
// and braces: a quote runs to the next one of its kind, a `{` to the `}` that
// closes it. An offset the walk reached outside both is marked, and a walk
// that comes to a marked offset again is known to end the same way. Tags that
// are closed are consumed by the caller, so a mark never meets a later walk
// whose answer differs.
function createTagEndFinder(text: string): (from: number) => number {
  let reached: Uint8Array | undefined;
  let braceClose: Int32Array | undefined;
  return (from) => {
    reached ??= new Uint8Array(text.length);
    let i = from;
    while (i < text.length) {
      if (reached[i]) return -1;
      reached[i] = 1;
      const c = text[i];
      if (c === ">") return i + 1;
      if (c === '"' || c === "'") {
        const close = text.indexOf(c, i + 1);
        if (close === -1) return -1;
        i = close + 1;
      } else if (c === "{") {
        braceClose ??= matchBraces(text);
        if (braceClose[i] === -1) return -1;
        i = braceClose[i] + 1;
      } else {
        i++;
      }
    }
    return -1;
  };
}

const IMG_OPEN = /<img(?=[\s/>])/g;
// `alt`, Vue `:alt` / `v-bind:alt`, Svelte `bind:alt`, Angular `[alt]` /
// `[attr.alt]`; HTML attribute names are case-insensitive.
const ALT_NAME = /^(?:(?:v-bind:|bind:|:)?alt|\[(?:attr\.)?alt\])$/i;

const blankOut = (m: string): string => m.replace(/[^\n]/g, " ");
const HTML_COMMENT_END = /--!?>/g;

// Blanks each terminated `<!-- ... -->` comment in markup (same length,
// newlines kept) so an `<img` inside one is not scanned. As in the HTML
// parser, a comment ends at the first `-->` or `--!>`, and `<!-->` and
// `<!--->` are complete empty comments. An unterminated `<!--` masks nothing.
// JS and JSX comments (in `.tsx` / `.jsx` code and in `<script>` bodies) are
// never masked: one that mentions `<img>` is reported, which errs toward an
// extra finding. The masking hides a real tag only when the tag sits between
// a `<!--` that does not open a comment (inside a quoted attribute value, a
// `<script>` or `<style>` body, or a `<textarea>`) and a later comment end.
function maskHtmlComments(text: string, kind: FileKind): string {
  if (kind !== "markup") return text;
  // Each opener is read once: `<!-->` and `<!--->` end at once, any other ends
  // at the first `-->` or `--!>`, and when there is none no later opener has
  // one either. A pattern that looks for the end of every opener reads the
  // rest of the text for each `<!--` that never closes.
  let masked = "";
  let copied = 0;
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open === -1) break;
    let end: number;
    if (text[open + 4] === ">") {
      end = open + 5;
    } else if (text[open + 4] === "-" && text[open + 5] === ">") {
      end = open + 6;
    } else {
      HTML_COMMENT_END.lastIndex = open + 4;
      const close = HTML_COMMENT_END.exec(text);
      if (!close) break;
      end = close.index + close[0].length;
    }
    masked += text.slice(copied, open) + blankOut(text.slice(open, end));
    copied = end;
    from = end;
  }
  return copied === 0 ? text : masked + text.slice(copied);
}

// Attribute-name based check over the text after `<img`: skips quoted and
// unquoted values, so `title="an alt text"` does not count. A `{...spread}`
// may carry `alt` and a Svelte `{alt}` shorthand is `alt`; both count.
function hasAltAttribute(attrs: string): boolean {
  let i = 0;
  const n = attrs.length;
  while (i < n) {
    const c = attrs[i];
    if (c === "{") {
      let depth = 0;
      const start = i;
      for (; i < n; i++) {
        if (attrs[i] === "{") depth++;
        else if (attrs[i] === "}" && --depth === 0) {
          i++;
          break;
        }
      }
      const inner = attrs.slice(start + 1, i - 1).trim();
      if (inner.startsWith("...") || inner === "alt") return true;
      continue;
    }
    if (/[\s/>]/.test(c)) {
      i++;
      continue;
    }
    const nameStart = i;
    while (i < n && !/[\s=/>"'{}]/.test(attrs[i])) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    if (ALT_NAME.test(attrs.slice(nameStart, i))) return true;
    while (i < n && /\s/.test(attrs[i])) i++;
    if (attrs[i] !== "=") continue;
    i++;
    while (i < n && /\s/.test(attrs[i])) i++;
    const q = attrs[i];
    if (q === '"' || q === "'") {
      i++;
      while (i < n && attrs[i] !== q) i++;
      i++;
    } else if (q === "{") {
      let depth = 0;
      for (; i < n; i++) {
        if (attrs[i] === "{") depth++;
        else if (attrs[i] === "}" && --depth === 0) {
          i++;
          break;
        }
      }
    } else {
      while (i < n && !/[\s>]/.test(attrs[i])) i++;
    }
  }
  return false;
}

const imgMissingAlt: Rule = {
  id: "ui-slop/img-missing-alt",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    'An `<img>` with no `alt` attribute is announced by screen readers as its file name. Generated markup drops `alt` constantly; decorative images need an explicit `alt=""`, content images a description.',
  appliesTo: appliesToHeadingHosts,
  check({ file }: RuleContext): Violation[] {
    const violations: Violation[] = [];
    const masked = maskHtmlComments(file.text, file.kind);
    const findTagEnd = createTagEndFinder(masked);
    IMG_OPEN.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IMG_OPEN.exec(masked)) !== null) {
      const end = findTagEnd(m.index + m[0].length);
      if (end === -1) continue;
      const tag = file.text.slice(m.index, end);
      IMG_OPEN.lastIndex = end;
      if (hasAltAttribute(masked.slice(m.index + 4, end))) continue;
      violations.push(
        makeViolation(
          imgMissingAlt,
          file,
          m.index,
          end,
          tag.length > 80 ? `${tag.slice(0, 80)}...` : tag,
          '`<img>` has no `alt` attribute: add a description, or `alt=""` for a decorative image.',
        ),
      );
    }
    return violations;
  },
};

// ─────────────────────────── Rule 10: lorem-ipsum-placeholder ───

const LOREM_IPSUM = /\blorem\s+ipsum\b/i;

const loremIpsumPlaceholder: Rule = {
  id: "ui-slop/lorem-ipsum-placeholder",
  pack: "ui-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "Lorem ipsum filler left in markup or JSX means generated scaffolding shipped without real copy. One finding per file is enough to flag it.",
  appliesTo: appliesToHeadingHosts,
  check({ file }: RuleContext): Violation[] {
    const m = LOREM_IPSUM.exec(file.text);
    if (!m) return [];
    return [
      makeViolation(
        loremIpsumPlaceholder,
        file,
        m.index,
        m.index + m[0].length,
        m[0],
        "Placeholder `lorem ipsum` text; replace it with real copy before shipping.",
      ),
    ];
  },
};

// ─────────────────────────── pack export ───

export const uiSlopPack: PackDefinition = {
  id: "ui-slop",
  description:
    "Visual tells of AI-generated UIs in CSS / SCSS / LESS / markup: gradient text, purple+cyan palettes, animated layout properties, skipped heading levels, monospace-everywhere, flat type hierarchy, removed focus outlines, zoom-disabling viewport meta, images without alt, lorem ipsum filler. v1 is regex-driven and scope-limited (no Tailwind class strings, no JSX inline styles, no headless-browser rules); see the M3 followup tasks.",
  rules: [
    gradientText,
    aiColorPalette,
    animateLayoutProperties,
    skippedHeadingLevels,
    monospaceEverywhere,
    flatTypeHierarchy,
    focusOutlineRemoved,
    viewportZoomDisabled,
    imgMissingAlt,
    loremIpsumPlaceholder,
  ],
};
