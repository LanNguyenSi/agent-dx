import type { FileTarget, PackDefinition, Rule, Violation } from "../types.js";
import {
  findAllRegex,
  offsetToLineCol,
  stripFencedCode,
  stripInlineCode,
} from "../util/text.js";

const EM_DASH = /—/g;
const HEDGING_OPENER =
  /(^|[.!?]\s+|\n[^\S\n]+)(It is important to note(?: that)?|It('|')s worth noting(?: that)?|Furthermore|Moreover|In conclusion|In summary|Notably|Additionally|That being said|It should be noted)\b/gim;
const MARKETING_ADJECTIVES =
  /\b(seamless(?:ly)?|robust|powerful|cutting-?edge|state-of-the-art|world-?class|enterprise-?grade|blazing\s?fast|next-?gen(?:eration)?|game-?changing|revolutionary|industry-?leading|best-in-class)\b/gi;
const DELVE_TAPESTRY =
  /\b(delve(?:s|d|ing)?\s+(?:into|deeper)|tapestry\s+of|in\s+the\s+realm\s+of|navigate\s+the\s+complexities|underscore(?:s|d)?\s+the\s+importance|leverag(?:e|es|ing)\s+the\s+power\s+of)\b/gi;
const TRIPLE_ADJECTIVE = /\b(\w+),\s+(\w+),\s+and\s+(\w+)\b/gi;

// A redundant-note match is the whole of
//   /(^|\n)\s*(Note:|Please note(?:\s+that)?|Important:)\s*[^\n]+/gim
// and the TL;DR block at the end of a text is
//   /(^|\n)#{0,4}\s*(TL;DR|TLDR|Summary)\s*:?\s*\n[\s\S]+$/i
// Both are found the way those patterns would find them, but through the
// keyword: the patterns retry the run of whitespace behind every line break
// (and `\s*:?\s*` retries the one behind the keyword), which costs time
// quadratic in the length of a text of blank lines or spaces. The keyword
// occurrences are listed in one pass; for each, the whitespace run before it
// is read once to find the start the pattern would take (the leftmost line
// start or `\n` inside that run), and the extent of a redundant note is read
// by the same pattern anchored at that start.
const NOTE_KEYWORD = /Note:|Please note|Important:/gi;
const NOTE_LINE =
  /(^|\n)\s*(Note:|Please note(?:\s+that)?|Important:)\s*[^\n]+/imy;
const TLDR_KEYWORD = /TL;DR|TLDR|Summary/gi;
const WHITESPACE = /\s/;

function makeViolation(
  rule: Rule,
  file: FileTarget,
  match: { index: number; match: string },
  message: string,
): Violation {
  const start = offsetToLineCol(file.text, match.index);
  const end = offsetToLineCol(file.text, match.index + match.match.length);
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
    matched: match.match,
  };
}

/** True where `^` of a multiline pattern holds: the text start or after a line terminator. */
function startsLine(text: string, at: number): boolean {
  if (at === 0) return true;
  const before = text[at - 1];
  return (
    before === "\n" ||
    before === "\r" ||
    before === "\u2028" ||
    before === "\u2029"
  );
}

/** Every `Note:` / `Please note` / `Important:` line, with the same matches and offsets as the pattern in the comment above. */
function findRedundantNotes(
  text: string,
): Array<{ index: number; match: string; groups: RegExpExecArray }> {
  const found: Array<{
    index: number;
    match: string;
    groups: RegExpExecArray;
  }> = [];
  // No match may begin before the end of the previous one.
  let floor = 0;
  NOTE_KEYWORD.lastIndex = 0;
  let keyword: RegExpExecArray | null;
  while ((keyword = NOTE_KEYWORD.exec(text)) !== null) {
    const at = keyword.index;
    let runStart = at;
    while (runStart > floor && WHITESPACE.test(text[runStart - 1])) runStart--;
    // The start of a match is a line start or a `\n`, with only whitespace
    // between it and the keyword: the leftmost such position in the run.
    let start = runStart;
    while (start <= at && !(startsLine(text, start) || text[start] === "\n")) {
      start++;
    }
    NOTE_KEYWORD.lastIndex = at + 1;
    if (start > at) continue;
    NOTE_LINE.lastIndex = start;
    const m = NOTE_LINE.exec(text);
    if (!m) continue;
    found.push({ index: m.index, match: m[0], groups: m });
    floor = m.index + m[0].length;
    NOTE_KEYWORD.lastIndex = floor;
  }
  return found;
}

/**
 * Whether the text after a TL;DR keyword at `from` is `\s*:?\s*\n` and at
 * least one more character: a line break among the whitespace behind the
 * keyword, or behind a colon that follows that whitespace, with something
 * after it.
 */
function endsKeywordLine(text: string, from: number): boolean {
  const firstBreak = (start: number): { end: number; lineBreak: number } => {
    let end = start;
    let lineBreak = -1;
    while (end < text.length && WHITESPACE.test(text[end])) {
      if (lineBreak === -1 && text[end] === "\n") lineBreak = end;
      end++;
    }
    return { end, lineBreak };
  };
  const before = firstBreak(from);
  if (before.lineBreak !== -1 && before.lineBreak < text.length - 1)
    return true;
  if (text[before.end] !== ":") return false;
  const after = firstBreak(before.end + 1);
  return after.lineBreak !== -1 && after.lineBreak < text.length - 1;
}

/**
 * The first TL;DR / TLDR / Summary block that runs to the end of the text, as
 * the pattern in the comment above would find it: the offset its match begins
 * at and the keyword it matched.
 */
function findTldrAtEnd(
  text: string,
): { index: number; keyword: string } | null {
  TLDR_KEYWORD.lastIndex = 0;
  let keyword: RegExpExecArray | null;
  while ((keyword = TLDR_KEYWORD.exec(text)) !== null) {
    const at = keyword.index;
    let runStart = at;
    while (runStart > 0 && WHITESPACE.test(text[runStart - 1])) runStart--;
    // The keyword follows `^` or a `\n`, up to four `#` and whitespace. With
    // hashes the match begins just before them; without, at the first `\n`
    // of the whitespace run (or at the text start when the run reaches it).
    let hashes = 0;
    while (hashes < 5 && text[runStart - 1 - hashes] === "#") hashes++;
    let start = -1;
    if (hashes >= 1 && hashes <= 4) {
      const before = runStart - hashes - 1;
      if (before === -1) start = 0;
      else if (text[before] === "\n") start = before;
    }
    if (start === -1) {
      if (runStart === 0) start = 0;
      else {
        for (let i = runStart; i < at; i++) {
          if (text[i] === "\n") {
            start = i;
            break;
          }
        }
      }
    }
    if (start === -1) continue;
    if (!endsKeywordLine(text, at + keyword[0].length)) continue;
    return { index: start, keyword: keyword[0] };
  }
  return null;
}

function appliesToProse(file: FileTarget): boolean {
  return file.kind === "prose";
}

function proseText(file: FileTarget): string {
  return stripInlineCode(stripFencedCode(file.text));
}

const emDashInProse: Rule = {
  id: "prose-slop/em-dash",
  pack: "prose-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "Em-dashes (`—`) in user-facing prose are a recognisable AI-generation tell. The user prefers commas / colons / parentheses across LanNguyenSi repos.",
  appliesTo: appliesToProse,
  check({ file }) {
    return findAllRegex(proseText(file), EM_DASH).map((m) =>
      makeViolation(
        emDashInProse,
        file,
        m,
        "Em-dash in prose — replace with comma, colon, or parentheses",
      ),
    );
  },
};

const hedgingOpener: Rule = {
  id: "prose-slop/hedging-opener",
  pack: "prose-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "Sentence openers like `It is important to note`, `Furthermore`, `In conclusion` are filler that an agent leans on. Cut them or restructure the sentence.",
  appliesTo: appliesToProse,
  check({ file }) {
    return findAllRegex(proseText(file), HEDGING_OPENER).map((m) =>
      makeViolation(
        hedgingOpener,
        file,
        { index: m.index + (m.groups[1]?.length ?? 0), match: m.groups[2] },
        `Hedging opener \`${m.groups[2]}\` — drop it or rewrite the sentence`,
      ),
    );
  },
};

const marketingAdjectives: Rule = {
  id: "prose-slop/marketing-adjectives",
  pack: "prose-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "Adjectives like `seamless`, `robust`, `powerful`, `cutting-edge` carry no information. They mark prose as AI-generated marketing fluff rather than honest description.",
  appliesTo: appliesToProse,
  check({ file }) {
    return findAllRegex(proseText(file), MARKETING_ADJECTIVES).map((m) =>
      makeViolation(
        marketingAdjectives,
        file,
        m,
        `Empty marketing adjective \`${m.match}\` — describe what it actually does instead`,
      ),
    );
  },
};

const delveTapestry: Rule = {
  id: "prose-slop/delve-tapestry",
  pack: "prose-slop",
  defaultSeverity: "warn",
  enabledByDefault: true,
  rationale:
    "Phrases like `delve into`, `tapestry of`, `in the realm of`, `navigate the complexities`, `underscore the importance`, `leverage the power of` are signature LLM idioms.",
  appliesTo: appliesToProse,
  check({ file }) {
    return findAllRegex(proseText(file), DELVE_TAPESTRY).map((m) =>
      makeViolation(
        delveTapestry,
        file,
        m,
        `LLM idiom \`${m.match}\` — rewrite plainly`,
      ),
    );
  },
};

const redundantTrailingNote: Rule = {
  id: "prose-slop/redundant-note",
  pack: "prose-slop",
  defaultSeverity: "info",
  enabledByDefault: false,
  rationale:
    "`Note:` / `Please note that` / `Important:` lines are often redundant; if it matters, fold the content into the surrounding paragraph. Off by default — too noisy on legitimate callouts.",
  appliesTo: appliesToProse,
  check({ file }) {
    return findRedundantNotes(proseText(file)).map((m) =>
      makeViolation(
        redundantTrailingNote,
        file,
        m,
        "Redundant `Note:` / `Important:` aside — consider folding into surrounding text",
      ),
    );
  },
};

const tldrAtEnd: Rule = {
  id: "prose-slop/tldr-at-end",
  pack: "prose-slop",
  defaultSeverity: "info",
  enabledByDefault: false,
  rationale:
    "A `TL;DR` or `Summary` block at the *end* of a doc is the second summary (intro plus end) — pick one. Off by default; bias toward false-positive on legitimate retrospective summaries.",
  appliesTo: appliesToProse,
  check({ file }) {
    const text = proseText(file);
    const m = findTldrAtEnd(text);
    if (!m) return [];
    // The block runs to the end of the text, so the keyword is the last one
    // of its spelling.
    const idx = text.lastIndexOf(m.keyword);
    return [
      makeViolation(
        tldrAtEnd,
        file,
        { index: idx >= 0 ? idx : m.index, match: m.keyword },
        "TL;DR / Summary at end of doc — usually a duplicate of the intro",
      ),
    ];
  },
};

const tripleAdjective: Rule = {
  id: "prose-slop/triple-adjective",
  pack: "prose-slop",
  defaultSeverity: "info",
  enabledByDefault: false,
  rationale:
    "The `X, Y, and Z` rule-of-three is a recognisable LLM rhythm when overused. Off by default — too many false positives on legitimate lists.",
  appliesTo: appliesToProse,
  check({ file }) {
    const text = proseText(file);
    const matches = findAllRegex(text, TRIPLE_ADJECTIVE);
    return matches
      .filter(
        (m) =>
          /^[a-z]+$/i.test(m.groups[1]) &&
          /^[a-z]+$/i.test(m.groups[2]) &&
          /^[a-z]+$/i.test(m.groups[3]),
      )
      .map((m) =>
        makeViolation(
          tripleAdjective,
          file,
          m,
          "Rule-of-three triple — vary cadence",
        ),
      );
  },
};

export const proseSlopPack: PackDefinition = {
  id: "prose-slop",
  description:
    "Catches AI-tic prose patterns: em-dashes, hedging openers, marketing adjectives, signature LLM idioms.",
  rules: [
    emDashInProse,
    hedgingOpener,
    marketingAdjectives,
    delveTapestry,
    redundantTrailingNote,
    tldrAtEnd,
    tripleAdjective,
  ],
};
