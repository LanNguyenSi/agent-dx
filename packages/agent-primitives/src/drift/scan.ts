/** Extensions whose every line counts as documentation: a doc file has
 * no "code" lines to exclude. */
export const DOC_EXTENSIONS = new Set(["md", "mdx", "txt"]);

/** The TS/JS family: the source extensions scanned for `//`, `/* ... *\/`
 * and `*`-continuation comment lines, and the ones the declaration
 * extractor reads (`parseDiff.ts` imports this set, so the list lives
 * exactly once). */
export const SOURCE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
]);

/** Source extensions scanned for `#` comment lines. */
const HASH_COMMENT_EXTENSIONS = new Set(["py", "sh", "yml", "yaml"]);

/** PHP scans BOTH comment grammars: `//`, `/* ... *\/`, and docblock
 * ` * ` continuation lines (like `SOURCE_EXTENSIONS`), plus `#`
 * line comments (like `HASH_COMMENT_EXTENSIONS`) -- PHP is the only
 * language this command recognizes that accepts both forms, so it gets
 * its own set and its own branch in `classifyLine` rather than being
 * folded into either existing set. Exported because `parseDiff.ts` runs
 * the same classifier over removed PHP diff lines to skip comment lines
 * before matching a declaration against them. */
export const PHP_EXTENSIONS = new Set(["php"]);

/** `git grep` pathspecs this command searches: docs, plus the source
 * extensions above. Anything outside this list is a known, documented
 * prototype limitation, never scanned at all. */
export const SCAN_PATHSPECS: readonly string[] = [
  "*.md",
  "*.mdx",
  "*.txt",
  "*.ts",
  "*.tsx",
  "*.js",
  "*.jsx",
  "*.mjs",
  "*.cjs",
  "*.py",
  "*.sh",
  "*.yml",
  "*.yaml",
  "*.php",
];

/** The source (non-doc) part of `SCAN_PATHSPECS`: where a declaration of a
 * name can live, which is what `drift()`'s local-binding rule greps at
 * head. Derived from `SCAN_PATHSPECS` so the two can never drift apart; a
 * doc file declares nothing, so its pathspec is dropped here. */
export const SOURCE_PATHSPECS: readonly string[] = SCAN_PATHSPECS.filter(
  (spec) => !DOC_EXTENSIONS.has(spec.replace(/^\*\./, "")),
);

/** The part of `SOURCE_PATHSPECS` the head-side binding grep (the
 * case-sensitive pass of `drift()`'s local-binding rule) searches: the
 * TS/JS family (`SOURCE_EXTENSIONS`) and PHP, the languages the
 * declaration extractor reads. A same-named Python `class rowCount:` or
 * bash `function rowCount {` at head is a different language's binding,
 * not the removed TS/JS/PHP local's, so it does not suppress a stale site
 * (0.20.0 suppressed it); and `key: type rowCount` in a config or a shell
 * comment would otherwise suppress one through the `:` opener. */
export const HEAD_SOURCE_PATHSPECS: readonly string[] = SOURCE_PATHSPECS.filter(
  (spec) => {
    const ext = spec.replace(/^\*\./, "");
    return SOURCE_EXTENSIONS.has(ext) || PHP_EXTENSIONS.has(ext);
  },
);

/** The `.php` part of `SOURCE_PATHSPECS`: PHP keywords are case-
 * insensitive, so `drift()`'s head-side binding grep runs a second,
 * case-insensitive pass over just these pathspecs (`PRIVATE FUNCTION
 * helperThing()` at head is as live as the lowercase spelling); no other
 * scanned language has case-insensitive keywords, so no other pathspec
 * joins the pass. */
export const PHP_SOURCE_PATHSPECS: readonly string[] = SOURCE_PATHSPECS.filter(
  (spec) => PHP_EXTENSIONS.has(spec.replace(/^\*\./, "")),
);

function extOf(filePath: string): string {
  const base = filePath.split("/").pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/**
 * Classifies one matched line as `"doc"` (a whole documentation file),
 * `"comment"` (a comment line in a source file this command recognizes),
 * or `undefined` (a code line, or a file extension out of scope) - a
 * code line is never reported, whatever it mentions.
 */
export function classifyLine(
  filePath: string,
  text: string,
): "doc" | "comment" | undefined {
  const ext = extOf(filePath);
  if (DOC_EXTENSIONS.has(ext)) return "doc";
  const trimmed = text.trimStart();
  if (SOURCE_EXTENSIONS.has(ext)) {
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*")
    ) {
      return "comment";
    }
    return undefined;
  }
  if (HASH_COMMENT_EXTENSIONS.has(ext)) {
    return trimmed.startsWith("#") ? "comment" : undefined;
  }
  if (PHP_EXTENSIONS.has(ext)) {
    if (
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*") ||
      // `#` alone is a line comment, but `#[` starts a PHP 8 attribute
      // (`#[Test]`, `#[Route(...)]`) -- real code, never a comment.
      // Without this exclusion an attribute line is misclassified as a
      // comment.
      (trimmed.startsWith("#") && !trimmed.startsWith("#["))
    ) {
      return "comment";
    }
    return undefined;
  }
  return undefined;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
  /** Set for a file git treats as binary: git grep names it without a
   * line, so `line` is 0 and `text` is empty. */
  binary?: true;
}

const LINE_NUMBER_RE = /^\d+$/;

/**
 * Parses the output of `git grep -n -z ... <rev> -- ...`: one record
 * `<rev>:<path>NUL<line>NUL<text>LF` per matched line, and one line
 * `Binary file <rev>:<path> matches`, with no NUL, per matching file git
 * treats as binary (none under `-I`). With `-z` git prints the path as it
 * is, never quoted, so it may hold a colon, a quote or a line feed: the
 * output is read in sequence, not line by line. `rev` is stripped here so
 * callers never have to know about it. Returns `undefined` when anything in
 * the output is neither form, so that no part of it is skipped.
 */
export function parseGrepOutput(
  output: string,
  rev: string,
): GrepMatch[] | undefined {
  const prefix = `${rev}:`;
  const binaryStart = `Binary file ${prefix}`;
  const binaryEnd = " matches\n";
  const matches: GrepMatch[] = [];
  let at = 0;
  while (at < output.length) {
    if (output.startsWith(binaryStart, at)) {
      const pathAt = at + binaryStart.length;
      const end = output.indexOf(binaryEnd, pathAt);
      if (end < 0) return undefined;
      const path = output.slice(pathAt, end);
      matches.push({ path, line: 0, text: "", binary: true });
      at = end + binaryEnd.length;
      continue;
    }
    // Without a first NUL there is no second one either.
    const pathEnd = output.indexOf("\0", at);
    const lineEnd = output.indexOf("\0", pathEnd + 1);
    const textEnd = output.indexOf("\n", lineEnd + 1);
    const line = output.slice(pathEnd + 1, lineEnd);
    if (
      !output.startsWith(prefix, at) ||
      lineEnd < 0 ||
      textEnd < 0 ||
      !LINE_NUMBER_RE.test(line)
    ) {
      return undefined;
    }
    matches.push({
      path: output.slice(at + prefix.length, pathEnd),
      line: Number(line),
      text: output.slice(lineEnd + 1, textEnd),
    });
    at = textEnd + 1;
  }
  return matches;
}
