import fs from "node:fs";
import path from "node:path";
import {
  type Bound,
  fileWithin,
  isInside,
  makeBound,
} from "../bounded-walk.js";
import {
  FILE_TOO_LARGE_CODE,
  FileTooLargeError,
  readFileBounded,
} from "../bounded-read.js";
import { scanFootnotes } from "../footnotes.js";
import { countBelow, pathMatches, spanTester } from "../linear-scan.js";
import {
  analyzeSources,
  getValidSources,
  isWithinRepoRoot,
  resolveRepoPath,
} from "../util.js";
import type { SourceEntry } from "../util.js";
import type {
  BundleDoc,
  Finding,
  OversizedTarget,
  RequireAnchorsOptions,
  Rule,
  SpecVersion,
} from "../types.js";
import { isV02OrLater } from "../spec-version.js";

const RULE_ID = "citations-resolve";

/**
 * Warn-only checker for `path:N[-M]` citations inside a bundle's docs (and
 * their continuation forms, see below).
 *
 * Ported from agent-grounding's `scripts/okf-citations-resolve.mjs`
 * (PR #185), which was a repo-local, no-dependency spike at closing a gap
 * `sources-fresh` cannot: `sources-fresh` only compares a doc's `sources`
 * list against file mtimes, so it is structurally blind to an edit that
 * shifts line numbers inside a still-fresh source file. This rule finds
 * every `path:N` / `path:N-M` citation in a doc, resolves `path` to a real
 * file, and warns when the citation clearly cannot be pointing at real
 * content any more.
 *
 * What it checks (mechanical only, no symbol/AST resolution):
 *   - the target file does not exist (after resolution, see below)
 *   - a range's end line is before its start line (an inverted range)
 *   - the cited line (or the end of a range) is past the end of the file
 *   - the start line is blank
 *   - for non-markdown targets only, the start line is only a closing
 *     brace/bracket/paren (`}`, `)`, `]`, optionally with a trailing `,`/`;`)
 *     or a JSX closing-only token (`/>`, `</>`, `</div>`-style closer,
 *     `)}`) -- a common signature of "the cited block moved and this now
 *     points at the line right after it used to end"
 *
 * What it does NOT check: whether the cited line is semantically the right
 * one (that needs the actual symbol; out of scope for a warn-only mechanical
 * rule), nor citations without a file extension this rule recognises -- but
 * an unrecognised extension is no longer silently skipped: a backtick-
 * delimited `` `path.ext:N` ``/`` `path.ext:N-M` `` span whose extension is
 * unrecognised reports an `extension-unrecognised` `notice` (see
 * `UNRECOGNISED_EXT_CITATION_RE` below for the shape it accepts and the
 * shapes it deliberately refuses, including the directory-less and
 * malformed-anchor forms added alongside `.tsx`).
 *
 * Hard-wrapped prose. Some docs hard-wrap prose at a fixed column, which can
 * split a hyphenated filename like `run-state-lifecycle-and-markers.md`
 * across a line break right after the trailing `-`. `CITATION_RE` cannot
 * (and should not) span the newline to reassemble the real citedPath, but
 * without a guard it instead matches the phantom tail on its own
 * (`markers.md:172`), which usually does not exist as a file and produces a
 * false `missing-file`. A `CITATION_RE` match is skipped entirely (neither
 * checked nor counted as a real citation) when it starts at column 0 of its
 * line -- optionally after only whitespace or a list/quote marker
 * (`-`, `*`, `>`, digits, `.`) -- and the previous line ends with `-` or
 * `–`: the signature of a wrapped continuation, not a new citation.
 *
 * Unreadable targets. A resolved target file that exists but cannot be read
 * (permission denied, and similar OS-level failures) is reported as a
 * bundle-level `notice` tagged `unreadable-target` with the OS error code in
 * `detail`, rather than throwing and aborting the whole check: a citation
 * pointing at a file the checker itself cannot read is not evidence the
 * citation is wrong. A target over the file size limit is the exception: it
 * is recorded for `target-too-large` (an `error`, see `OversizedTarget` in
 * `src/types.ts`) and this rule reports nothing for it.
 *
 * Porting decision (scope cut from the original): the original script also
 * scanned any `docs/testing/*.md` file that an okf doc's frontmatter
 * `sources` cited, an agent-grounding-specific convention (docs/testing is
 * not part of the OKF spec) that is not exercised by any of the ported
 * tests. This rule instead only scans the docs `loadBundle` already loaded
 * for `ctx.bundleDir` -- a citing doc outside the bundle is out of scope.
 *
 * Path resolution. A bundle's prose citations are frequently written
 * *relative to context* rather than as a full repo-root path, e.g. a doc's
 * frontmatter `sources` list carries `packages/foo/src/cli.ts`, but the
 * prose later just says `cli.ts:42` or `src/cli.ts:42` once the reader
 * "knows" which package the section is about -- and source basenames can be
 * reused across sibling packages, so a resolver that only tried
 * repo-root-relative and doc-relative paths would either flag real,
 * non-drifted citations as "missing file" or silently check the wrong
 * same-named file. Resolution here instead tries, in order:
 *   1. the citing doc's own frontmatter `sources` list, matched by exact
 *      suffix (`source === citedPath || source.endsWith('/' + citedPath)`),
 *      only when exactly one source matches -- the doc's author already
 *      disambiguated which physical file this citation means
 *   2. for a citedPath with no `/` only: doc-relative, then each ancestor
 *      directory of the doc up to (and including) repoRoot or, for a bundle
 *      outside it, the bundle directory, whichever comes first, nearest first
 *      -- a bare filename like `README.md` almost always means "the README
 *      *for the package this doc lives in*", and a repo-root-relative
 *      lookup done first would instead silently resolve to an unrelated,
 *      differently-sized file of the same name that happens to sit at the
 *      repo root ("shadowing"). A citedPath containing a `/` skips straight
 *      to step 3: the caller already qualified enough of the path that
 *      "closest ancestor" guessing isn't needed.
 *   3. repo-root-relative (`<repoRoot>/<citedPath>`)
 *   4. doc-relative (`<dirname(doc)>/<citedPath>`) -- redundant with step 2
 *      for a no-`/` citedPath (already tried there), the effective first
 *      resolution attempt for a `/`-containing one
 *   5. the nearest earlier citation *in the same doc* whose path contains a
 *      `/` and ends with the same suffix as citedPath (the "last full path
 *      mentioned" convention). In `log.md` only, "in the same doc" narrows
 *      to "in the same entry": log.md appends new entries at the TOP, so a
 *      full path in a newer entry sits earlier in the doc than every older
 *      entry and would re-resolve their bare-basename citations across
 *      entries; there the scan starts at the nearest preceding line that is
 *      a top-level list item (`- ` at column 0) or a heading line (`#` at
 *      column 0), whichever is nearer the citation
 *   6. a repo-wide search for a file whose path ends with citedPath (or,
 *      for a bare filename, whose basename equals it)
 * A citedPath starting with `/` is treated as out of scope (an absolute or
 * placeholder path, e.g. inside a fabricated example stack trace) and
 * skipped without a finding. When step 6 finds more than one candidate the
 * citation is reported as a `notice`-severity "ambiguous target" finding
 * rather than guessed at or false-flagged as missing (never counted toward
 * `--strict`). A citation resolved by none of the above, with zero
 * candidates at step 6, is reported as `missing-file`. A citedPath
 * containing a `..` segment is rejected outright (`path-traversal-rejected`)
 * without ever being resolved, so a malformed or hostile citation cannot
 * walk resolution outside the repo.
 *
 * Continuation citations. Once a sentence has stated a full `path:N`
 * citation, prose habitually repeats just the line (or range) for a later
 * reference in the same sentence rather than retyping the path, in three
 * forms:
 *   - `` `:N` ``/`` `:N-M` `` -- a bare colon-prefixed line/range
 *   - `` -`M` ``/`` –`M` `` -- a hyphen- or en-dash-led bare line, the
 *     tail half of a `` `path:N`-`M` `` split range
 *   - `` (`N`) `` -- a parenthesized bare line
 * Each of these resolves against `governing`: the nearest *preceding*
 * citation (full or itself a continuation) that resolved to a real file,
 * scanned in document order. `governing` resets to none whenever the
 * citation immediately before it failed to resolve, was ambiguous, was
 * out of scope (leading `/`), or was an `extension-unrecognised` citation
 * (see `collectUnrecognisedExtMatches` -- this rule knows the citation is
 * there and refuses to check it, so it must not let its continuation be
 * checked against the previous, unrelated file either) -- a continuation
 * never silently inherits a stale or unrelated path from further up the
 * doc. In `log.md` only,
 * `governing` is additionally scoped per entry (the same entry boundary as
 * step 5 above): a continuation in one entry never chains to a citation in
 * another, so a full path in a newer entry does not govern an older entry's
 * bare tails. A continuation with no governing citation at all (e.g. very
 * start of a doc, or none in its own entry in `log.md`) is skipped, not
 * flagged: there is nothing to validate it against.
 *
 * A continuation is further split into two roles (see
 * collectContinuationAtoms): "fresh" (a genuinely new start line, checked
 * the same five ways as a full citation's start) versus "extension" (only
 * ever the tail `M` of a split range whose start was already checked) --
 * an extension gets *only* the range-bound checks (inverted-range,
 * range-exceeds-file), never blank/closing-brace: that start line was
 * already checked when it was first cited, so re-running it here would
 * double-report the same drift, and a range legitimately ending on a
 * closing brace is normal, not drift.
 *
 * Requires `ctx.repoRoot` (explicit `--repo-root` or auto-detected): target
 * files usually live outside the bundle itself, so without a repo root
 * there is no filesystem tree to resolve a citation against. Without one,
 * this rule emits a single bundle-level notice, matching `sources-fresh`'s
 * "not inside a git work tree" posture.
 */

/**
 * Anchored citations. A full citation (never a continuation or short-form
 * atom -- see below) may carry an anchor directly after its range,
 * `path:N-M#anchor`, e.g. `` `CHANGELOG.md:50-144#0.24.0` ``. Motivation: a
 * CHANGELOG.md grows by insertion at the TOP (newest entry first), so every
 * later entry's absolute line numbers shift on every release; the checks
 * above (missing-file, inverted-range, range-exceeds-file, blank-start-line,
 * closing-brace-start-line) are structurally blind to a citation that
 * shifted a whole release section over and now lands, still non-blank and
 * in-bounds, inside the WRONG section -- a citation `CHANGELOG.md:738-748`
 * meant for the "0.7.4" entry that quietly now points at "0.7.3" prose is
 * exactly as green as before the shift. An anchor closes that gap by
 * pinning the citation to a piece of the target's own structure/content that
 * the line-shift does not preserve automatically.
 *
 * Two anchor kinds, told apart by the raw anchor text (group 4 of
 * `CITATION_RE`, see `parseAnchor`):
 *   - **Heading form** (bare, unquoted, e.g. `#0.24.0` or `#[0.24.0]`):
 *     the target's nearest *enclosing* Markdown heading -- see
 *     `findEnclosingHeading` -- must contain the anchor text, and no
 *     heading of the same or shallower level may start before the range's
 *     end line (i.e. the heading must actually enclose the whole range, not
 *     merely precede its start -- see `checkAnchor`). Deliberately capped at
 *     `ANCHOR_HEADING_MAX_LEVEL` (2): a Keep-a-Changelog CHANGELOG.md nests
 *     `## [x.y.z]` release headings around identically-named `### Added` /
 *     `### Changed` / `### Fixed` subsections repeated in every release;
 *     treating "nearest heading of any level" as the anchor target would
 *     make a heading anchor nearly useless here (matching the wrong
 *     release's own "Changed" subsection just as readily as the right
 *     one's), so subsection headings are transparent to this check and only
 *     level-1/level-2 headings are ever considered.
 *   - **String form** (double-quoted, e.g. `#"reproduction requirement"`):
 *     the anchor text must occur, verbatim, on at least one line of the
 *     cited range itself (`checkAnchor`'s string branch) -- "occurs inside
 *     it" rather than "encloses it". No heading structure required, so this
 *     form also works against a non-Markdown target (`.ts`/`.js`/...) where
 *     "nearest enclosing heading" has no meaning.
 * An anchor mismatch is its own drift finding (`anchor-heading-not-found`,
 * `anchor-heading-mismatch`, `anchor-heading-does-not-enclose`,
 * `anchor-not-found-in-range`), checked only once the base start/range
 * checks (blank-start-line, closing-brace-start-line, inverted-range,
 * range-exceeds-file) already came back clean -- same "one problem per
 * citation, base checks first" pattern `checkShortFormTarget` already uses
 * for the block-boundary check. Every one of these four messages names the
 * anchor text itself, and an anchored full citation's own finding label
 * (`path:N-M#anchor`, see `formatAnchorForLabel`) carries the anchor too --
 * without both, two citations to the identical range with different
 * anchors would be indistinguishable in the output.
 *
 * A `#` that immediately follows a citation's range but does not parse as
 * either anchor form at all (unbalanced quotes, a backtick inside a quoted
 * anchor, or nothing after the `#`) is its own separate, `notice`-severity
 * finding, `anchor-malformed` (see `scanDoc`'s main matching loop): the
 * citation is still checked exactly as an anchorless one would be
 * (backward compatible, see below), but silently checking it anchorless
 * when the `#` right there looks like a typo'd anchor attempt would defeat
 * the entire point of writing one -- a single misplaced character would
 * quietly turn the very check the anchor was written for back off.
 *
 * Backward compatible by construction: the `#anchor` suffix is optional in
 * `CITATION_RE`, so an existing anchorless citation matches exactly as
 * before and is checked exactly as before (this section adds a new check
 * gated on the anchor being present, it does not change any existing one).
 * Deliberately scoped to full citations only: a continuation (`` `:M` ``
 * etc.) or a short-form `:N-M` never carries its own path, so there is
 * nowhere natural to hang an anchor on one without inventing a second,
 * detached syntax; the migration this rule was built for (CHANGELOG.md
 * citations) is written as full citations throughout the corpus it targets.
 * Under `--require-anchors`, this remains true (no second anchor syntax is
 * added), but a continuation or short-form that chains off an in-repo full
 * citation is instead flagged, `anchor-required-continuation`, so it does
 * not drift silently -- see the "Anchor strictness (opt-in)" doc block
 * below for that check.
 *
 * Rejected alternatives (see the PR/CHANGELOG for the fuller writeup):
 *   - Embedding the literal heading markup itself, e.g.
 *     `` `CHANGELOG.md:50-144#"## [0.24.0]"` `` -- verbatim-correct but
 *     `#`, `[`, `]`, and the space all need quoting/escaping right next to
 *     the citation, which reads worse in prose than a bare version token
 *     and gains nothing the structural heading-enclosure check does not
 *     already provide from the shorter form.
 *   - A detached anchor, e.g. a trailing parenthetical `(see "0.24.0")`
 *     elsewhere in the sentence -- unparseable without a second, separate
 *     grammar next to the existing continuation/short-form machinery, and
 *     easy to leave behind (or attach to the wrong citation) when a
 *     sentence is edited later.
 *   - A named-capture-group slug matching `sources-fresh`'s YAML shape --
 *     rejected because it would require a second citation site (frontmatter
 *     plus prose) to stay in sync, the exact class of drift this rule
 *     exists to catch.
 */
/**
 * Anchor strictness (opt-in, `--require-anchors`, see `src/cli.ts`).
 * Backward compatible by construction: every check in this section is
 * gated on `ctx.requireAnchors` being present (`RequireAnchorsOptions`, see
 * `src/types.ts`), so a consumer that never passes `--require-anchors`
 * sees byte-identical findings to before this section existed. Three new
 * rule ids, all `warning`-severity, mirroring this rule's own "a wrong
 * start/target is strong drift evidence" posture rather than the `notice`
 * posture reserved for the mechanical prose checks with a real
 * false-positive risk (`markdown-range-boundary-bracket-or-fence` and
 * friends):
 *
 *   - `anchor-required`: an in-repo full citation (`path:N`/`path:N-M`,
 *     resolved to a real target -- an unresolved citation already gets its
 *     own `missing-file`/`unresolved-ambiguous` finding, not this one)
 *     carrying no `#anchor` at all. Exempted the same way this rule already
 *     exempts short-form matching for a reserved citing doc
 *     (`doc.isReserved`, e.g. `log.md`'s append-only line-number narration),
 *     and additionally by `requireAnchors.allow`: a citedPath matching one
 *     of its glob/exact patterns (matched against the citation's raw,
 *     as-written `citedPath` text -- see `matchesAllowPattern`) is exempt,
 *     for a doc category this check is not (yet) meant to cover, e.g. a
 *     README or install guide whose prose is not line-anchored the way a
 *     CHANGELOG or source citation is.
 *   - `anchor-not-on-last-line`: layered on `checkAnchor`'s existing string
 *     branch. An anchor sitting on the FIRST line of a wide range survives a
 *     k-line insertion above the range whenever k is smaller than the range
 *     itself, because the shifted window (the citation's own line numbers,
 *     re-read after the insertion) still contains the original first
 *     line's content, just at a different offset inside the window.
 *     Anchoring on the LAST line instead closes that: the original last
 *     line falls out of the shifted window on any insertion size >= 1, not
 *     only large ones.
 *   - `anchor-not-unique-in-range`: also layered on the string branch. An
 *     anchor text occurring more than once inside its own cited range is
 *     ambiguous evidence -- which occurrence is the one actually pinning
 *     the citation? A count of zero is unaffected (already
 *     `anchor-not-found-in-range`, unconditionally, not double-reported
 *     here).
 *
 * Both of the last two are checked only once a match exists at all (count
 * >= 1); uniqueness is checked before last-line placement, since a
 * non-unique anchor is the more fundamental problem (which of the several
 * matching lines "is" the anchor is undefined before asking whether the
 * one occurrence is on the right line).
 *
 * A fourth check, `test-range-straddles-block` (warning), applies to a FULL
 * citation's own range into a `.test.`/`.spec.` target (`.ts`, `.js`,
 * `.mjs`) under this same opt-in (see `checkTestRangeStraddle`, called
 * from `checkFullTarget`): a
 * full citation's range is expected to stay inside a single `describe`/
 * `it`/`test` block once it starts, so any block-head line
 * (`describe(`/`describe.only(`/`describe.skip(`/`describe.each(`/`it(`/
 * `it.only(`/`it.skip(`/`it.each(`/`test(`/`test.only(`/`test.skip(`/
 * `test.each(`, see `TEST_BLOCK_HEAD_RE`) found on any line of the range
 * OTHER than its own first line means the citation ran into a sibling or
 * outer block (or never really started on one). A range that leaves its
 * block without a later head line inside it (ending on an outer block's
 * closing line) is not detected by this line-based check. The range's start
 * line is never itself checked here: it is either a legitimate block head
 * (the range correctly starts a block) or legitimately inside a block's
 * body (a partial citation into the middle of a block), and both are fine
 * -- only a head line reappearing *after* the start is evidence of drift.
 * Deliberately its own rule id rather than reusing `checkRangeBoundary`'s
 * `test-range-start-not-head`/`test-range-end-not-closing` (which stay
 * short-form-only, see `checkShortFormTarget`): those two require the range
 * to start exactly on a head line and end exactly on the matching closing
 * `});`, which is far stricter than a full citation's legitimate use
 * (citing an arbitrary sub-range once a paragraph has already named the
 * file) needs -- the straddle check only cares whether the range crossed a
 * block boundary, not whether it captured a whole block precisely.
 * Deliberately scoped to test-file targets only, same reasoning
 * `checkShortFormTarget`'s own doc comment already gives for the Markdown
 * half of the block-boundary check: a full citation into a Markdown target
 * legitimately cites a couple of arbitrary lines all the time.
 *
 * A fifth check, `anchor-required-continuation` (warning), closes a gap the
 * four checks above leave open: every one of them is gated on reaching a
 * "full" atom, so a continuation (` :N`/`:N-M` `, `` -`M` ``/`` –`M` ``,
 * `` (`N`) ``) or a paragraph-bound short-form `:N-M` chained off an
 * ALREADY-ANCHORED full citation was previously invisible to
 * `--require-anchors` entirely -- it carries no path of its own
 * (see the "Continuation citations" / "Short-form citations" doc blocks),
 * so it was never itself an in-repo full citation `anchor-required` could
 * reach, and the anchor on the governing citation it chains off does not
 * (and structurally cannot) cover it: a line-shift that only affects the
 * continuation's own start/end line is exactly the drift this rule's base
 * checks (blank-start-line and friends) already catch when it lands on
 * unusable content, but a shift that lands the continuation on still
 * non-blank, in-bounds, unrelated content is invisible to any of them --
 * see `pushAnchorRequiredContinuation` for where this is pushed, from all
 * three places a continuation or short-form atom is processed in `scanDoc`.
 * Unlike `anchor-required`, there is no "already carries one" escape here:
 * a continuation is structurally anchor-less regardless of whether its
 * governing full citation has an anchor, so this fires unconditionally
 * once the same exemptions (reserved citing doc, `requireAnchors.allow`
 * matched against the GOVERNING citation's citedPath) clear. The remedy is
 * always the same: lift the continuation into its own full,
 * `path:N-M#anchor` citation.
 */

/**
 * True when `citedPath` (the citation's raw, as-written path text) matches
 * one of `patterns`: an exact string match, or a glob with `*` (any run of
 * characters) and `?` (any single character) as the only wildcards -- the
 * minimal shape needed for `requireAnchors.allow`'s own documented example
 * (`["README.md", "INSTALL-AGENT.md"]`), not a general-purpose glob engine.
 */
function matchesAllowPattern(citedPath: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes("*") && !pattern.includes("?")) {
      return pattern === citedPath;
    }
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const reSource =
      "^" + escaped.replace(/\*/g, ".*").replace(/\?/g, ".") + "$";
    return new RegExp(reSource).test(citedPath);
  });
}

const ANCHOR_HEADING_MAX_LEVEL = 2;
// The `(?!\s)` keeps `\s+` from giving characters back to `.*`, which would
// rescan the line once per blank when `$` fails on a line separator.
const MD_HEADING_RE = /^(#{1,6})\s+(?!\s)(.*)$/;

type Anchor = { kind: "heading" | "string"; text: string };

/**
 * Renders a parsed `Anchor` back to the short form used to disambiguate a
 * finding's citation label (see the `citation` variable in `scanDoc`'s main
 * loop): `#text` for a heading anchor (already bracket-stripped by
 * `parseAnchor`), `#"text"` for a string anchor. Two citations to the same
 * range with different anchors would otherwise be indistinguishable in the
 * output -- see the "Anchored citations" doc block above.
 */
function formatAnchorForLabel(anchor: Anchor): string {
  return anchor.kind === "string" ? `#"${anchor.text}"` : `#${anchor.text}`;
}

/**
 * Parses `CITATION_RE`'s optional 4th capture group (the raw anchor text,
 * including its surrounding quotes or brackets if any) into an `Anchor`, or
 * `null` when the citation carried no `#anchor` suffix at all. A
 * double-quoted raw value (`"..."`) is the string form, text taken verbatim
 * between the quotes; anything else is the heading form, with a single
 * wrapping `[...]` stripped (so `#[0.24.0]` and `#0.24.0` compare
 * identically) -- compared as a plain substring against the heading's own
 * raw text (`findEnclosingHeading`'s `text`, itself never stripped of any
 * brackets it happens to carry), not a stripped copy of it -- see the
 * "Anchored citations" doc block above.
 */
function parseAnchor(raw: string | undefined): Anchor | null {
  if (!raw) return null;
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return { kind: "string", text: raw.slice(1, -1) };
  }
  const text =
    raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  return { kind: "heading", text };
}

/** Per-line fence state, see `scanFenceLines`. */
type FenceLineState = {
  /** True when this line lies inside a fenced code block, delimiters included. */
  fenced: boolean;
  /** True when this line is the delimiter that opens a fenced code block. */
  opensFence: boolean;
  /**
   * True when this line is the closing delimiter that matches the fence it
   * closes (i.e. the *same* marker, `` ``` `` or `~~~`, that opened it).
   */
  closesFence: boolean;
};

/**
 * A fenced code block's opening or closing delimiter line (already trimmed):
 * a run of 3 or more backticks or 3 or more tildes (group 1, the fence run),
 * then the rest of the line (group 2: an opener's info string, or a closer's
 * trailing whitespace -- an opener may carry one, a closer may not). Used by
 * `fenceOpenerRun` and `isFenceCloserLine` below. `reserved-files-structure.ts`
 * has its own fence scanner (no code is shared): the two agree on the fence
 * character, run length and info-string rules, and their one rule difference
 * is indentation. That scanner caps the indent at 0-3 spaces, as CommonMark
 * does; this file ignores indentation, because it matches an already-trimmed
 * line, so a 4-space or tab-indented marker passes the run just like an
 * unindented one. The difference is deliberate -- this file has always
 * trimmed before matching fences, and tightening it now would change which
 * citations resolve.
 */
// Each lookahead takes the whole run, so a `$` that fails on a line separator
// does not rescan the line once per shorter run.
const FENCE_RUN_RE = /^(`{3,}(?!`)|~{3,}(?!~))(.*)$/;

/**
 * The fence run a trimmed line OPENS a fence with, or `null` when it opens
 * none: the run, unless it is a backtick fence whose info string itself
 * contains a backtick (CommonMark: that line is a paragraph, not a fence; the
 * info string of a tilde fence may hold backticks). Any info string -- spaces
 * included -- opens a fence, unlike the earlier `MD_FENCE_DELIM_RE`-based
 * scanner, which rejected any info string with a space and so mistook a
 * `` ``` bash `` opener for prose and let its real closing marker flip the
 * fence state of the whole rest of the file.
 */
function fenceOpenerRun(trimmed: string): string | null {
  const m = FENCE_RUN_RE.exec(trimmed);
  if (!m) return null;
  if (m[1][0] === "`" && m[2].includes("`")) return null;
  return m[1];
}

/**
 * Whether `trimmed` is the closing delimiter of a fence opened by `openRun`:
 * the SAME fence character as the opener, at least as many of them as the
 * opener used, then nothing but whitespace (only an opener may carry an info
 * string). A 4-backtick fence therefore ignores a bare ``` ``` ``` line, and a
 * ``` ``` ``` opener ignores a `~~~` line -- neither a shorter run nor the
 * wrong character nor a trailing info string closes a fence.
 */
function isFenceCloserLine(trimmed: string, openRun: string): boolean {
  const m = FENCE_RUN_RE.exec(trimmed);
  if (!m) return false;
  if (m[1][0] !== openRun[0]) return false;
  if (m[1].length < openRun.length) return false;
  if (m[2].trim() !== "") return false;
  return true;
}

/**
 * The single fence state machine every fence-aware consumer in this file
 * derives from: one forward pass over `lines`, replaying the CommonMark
 * open/close rules (`fenceOpenerRun` / `isFenceCloserLine` -- any info string
 * opens, only a same-character run at least as long as the opener's and with
 * nothing but trailing whitespace closes) that `computeFencedSpans`,
 * `computeFencedLineIndices`, and `isFenceOpeningLine` each used to implement
 * as their own, independently-maintained copy -- nothing enforced the three
 * staying in agreement with each other. An unterminated fence (no matching
 * close before the end of `lines`) is reflected by every remaining line coming
 * back `fenced: true` -- each line is marked while the scan is still inside
 * the open fence, so no separate post-loop fixup is needed the way the three
 * original copies each had. State at line `i` never depends on any line after
 * `i`, so a caller that only needs one line's state (see `isFenceOpeningLine`)
 * can safely ignore the rest of the array without re-deriving the logic itself.
 */
function scanFenceLines(lines: string[]): FenceLineState[] {
  const states: FenceLineState[] = [];
  let openRun: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (openRun === undefined) {
      const opener = fenceOpenerRun(trimmed);
      if (opener !== null) {
        openRun = opener;
        states.push({ fenced: true, opensFence: true, closesFence: false });
      } else {
        states.push({ fenced: false, opensFence: false, closesFence: false });
      }
    } else if (isFenceCloserLine(trimmed, openRun)) {
      states.push({ fenced: true, opensFence: false, closesFence: true });
      openRun = undefined;
    } else {
      states.push({ fenced: true, opensFence: false, closesFence: false });
    }
  }
  return states;
}

/**
 * 0-based line indices that fall inside a fenced code block (```` ``` ````
 * or `~~~`, optionally with a trailing language tag), delimiters included --
 * the target-side twin of `computeFencedSpans` above, which does the same
 * job for the *citing* doc's short-form matching. Derived from
 * `scanFenceLines` (see there). Anchor heading-search needs its own copy
 * because it works from an already-split `lines` array (see
 * `checkFullTarget`), not the raw `content` string `computeFencedSpans`
 * takes, and because it must ignore a target's `# not a heading` sitting
 * inside a fenced example exactly the same way a citing doc's own fences
 * are already ignored for short-form matching -- without this, a `#`-led
 * comment line inside e.g. a fenced shell example in the target is
 * indistinguishable from a real Markdown heading to `MD_HEADING_RE`, and
 * both `findEnclosingHeading` (picks the wrong "nearest" heading) and the
 * enclosure walk in `checkAnchor` (treats it as a section boundary) would
 * misfire on it.
 */
function computeFencedLineIndices(lines: string[]): Set<number> {
  const fenced = new Set<number>();
  scanFenceLines(lines).forEach((state, i) => {
    if (state.fenced) fenced.add(i);
  });
  return fenced;
}

/**
 * Nearest Markdown heading at or before `startLine` (1-based), considering
 * only heading levels up to `ANCHOR_HEADING_MAX_LEVEL` -- see the "Anchored
 * citations" doc block above for why subsection headings are transparent to
 * this search. `fencedLines` (see `computeFencedLineIndices`) excludes any
 * line inside a fenced code block from matching, so a `#`-led comment
 * inside a fenced example is never mistaken for a heading. Returns `null`
 * when no such heading precedes `startLine` at all (e.g. the citation
 * lands above the target's first release heading).
 */
function findEnclosingHeading(
  lines: string[],
  startLine: number,
  fencedLines: Set<number>,
): { level: number; text: string; lineNo: number } | null {
  for (let i = startLine - 1; i >= 0; i--) {
    if (fencedLines.has(i)) continue;
    const m = (lines[i] ?? "").match(MD_HEADING_RE);
    if (m && m[1].length <= ANCHOR_HEADING_MAX_LEVEL) {
      return { level: m[1].length, text: m[2].trim(), lineNo: i + 1 };
    }
  }
  return null;
}

// The JSX/TSX closing-only tokens -- a self-closing `/>`, a fragment
// closer `</>`, a named element/component closer such as `</div>` or
// `</Foo>`, and the `)}` that closes a JSX expression container opened on
// an earlier line -- treated as closing boilerplate exactly the way a lone
// `}` is: the same four token shapes are repeated, by the same
// change-together convention that keeps the extension regexes in step, in
// both `CLOSING_BOILERPLATE_RE` below and `CLOSING_BRACE_RE` further
// down. Each appears here as a whole trimmed line, optionally with a
// trailing `,`/`;`.
//
// A trimmed line composed of nothing but closing brackets/braces/parens
// (or one of the JSX closing-only tokens) plus an optional trailing
// `,`/`;` -- bare closing boilerplate like `}`, `});`, `]);`, `}),`, `/>`,
// `</div>`, `</>`, `)}`. Used only by `lastContentLineInRange` (opt-in
// `anchor-not-on-last-line`, see there): a range that ends on such a line
// (the common shape of a `});` that closes a whole cited `describe`/`it`
// block) should not force the anchor onto that boilerplate line itself --
// the last CONTENT line before it is the meaningful place for an anchor
// to live.
const CLOSING_BOILERPLATE_RE =
  /^(?:[\]\)\};,]*|(?:\/>|<\/>|\)\}|<\/[A-Za-z][\w.:-]*>)[;,]?)$/;

function isContentLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed !== "" && !CLOSING_BOILERPLATE_RE.test(trimmed);
}

/**
 * The last line number (1-based, within `[startLine, endLine]`) whose text
 * is a "content" line -- see `isContentLine`. Walks backward from `endLine`
 * so a range ending on one or more bare closing-boilerplate lines (`});`,
 * `]);`, `}),`, a lone `}`) resolves to the real content line before them
 * instead of the boilerplate itself. Falls back to `endLine` unchanged when
 * every line in the range is boilerplate or blank (nothing better to
 * anchor against).
 */
function lastContentLineInRange(
  lines: string[],
  startLine: number,
  endLine: number,
): number {
  for (let ln = endLine; ln >= startLine; ln--) {
    if (isContentLine(lines[ln - 1] ?? "")) return ln;
  }
  return endLine;
}

/**
 * Checks an anchored full citation's anchor against its already-resolved,
 * already-range-checked target -- see the "Anchored citations" doc block
 * above for the two forms' semantics. `endLine` is the citation's end line,
 * or its start line for a single-line citation (a size-1 range).
 */
function checkAnchor(
  anchor: Anchor,
  startLine: number,
  endLine: number,
  lines: string[],
  requireAnchors?: RequireAnchorsOptions,
): Problem | null {
  if (anchor.kind === "string") {
    let count = 0;
    let lastMatchLine = -1;
    for (let i = startLine - 1; i <= endLine - 1 && i < lines.length; i++) {
      if ((lines[i] ?? "").includes(anchor.text)) {
        count++;
        lastMatchLine = i + 1;
      }
    }
    if (count === 0) {
      return {
        rule: "anchor-not-found-in-range",
        message: `anchor "${anchor.text}" does not occur in the cited range (${startLine}-${endLine})`,
      };
    }
    if (requireAnchors) {
      if (count > 1) {
        return {
          rule: "anchor-not-unique-in-range",
          message: `anchor "${anchor.text}" occurs on ${count} lines of the cited range (${startLine}-${endLine}); expected exactly one`,
        };
      }
      const lastContentLine = lastContentLineInRange(lines, startLine, endLine);
      if (lastMatchLine !== lastContentLine) {
        return {
          rule: "anchor-not-on-last-line",
          message: `anchor "${anchor.text}" occurs on line ${lastMatchLine}, not the cited range's last content line (${lastContentLine})`,
        };
      }
    }
    return null;
  }

  const fencedLines = computeFencedLineIndices(lines);
  const heading = findEnclosingHeading(lines, startLine, fencedLines);
  if (!heading) {
    return {
      rule: "anchor-heading-not-found",
      message: `no heading (level <= ${ANCHOR_HEADING_MAX_LEVEL}) precedes line ${startLine} to anchor "${anchor.text}" against; use a string anchor (#"...") instead against a target with no heading structure`,
    };
  }
  if (!heading.text.includes(anchor.text)) {
    return {
      rule: "anchor-heading-mismatch",
      message: `nearest enclosing heading ("${heading.text}") does not contain anchor "${anchor.text}"`,
    };
  }
  for (let i = heading.lineNo; i <= endLine - 1; i++) {
    if (fencedLines.has(i)) continue;
    const m = (lines[i] ?? "").match(MD_HEADING_RE);
    if (m && m[1].length <= heading.level) {
      return {
        rule: "anchor-heading-does-not-enclose",
        message: `range extends past the section enclosing anchor "${anchor.text}" (next heading "${m[2].trim()}" at line ${i + 1})`,
      };
    }
  }
  return null;
}

// Exported so `prose-line-references` (see src/rules/prose-line-references.ts)
// can exclude a real citations-resolve citation span from its own
// extraction, rather than re-deriving this grammar itself.
// The extension alternation carries the PHP-family targets: `php` plus
// Drupal's own module-file extensions (`module`, `install`,
// `inc`, `theme`, `profile`). No pair of extensions in this list is a
// prefix of another (`inc` and `install` diverge at the third letter,
// `theme` is not a prefix of anything here -- a real Drupal `.themes` file
// is a different, unrecognised extension), so the alternation order is
// free; the required `:` after the group is what forces backtracking past
// a shorter match anyway, and a longer unknown extension (`foo.phpx`,
// `foo.twig`) matches nothing here and is picked up by the
// `extension-unrecognised` scan below.
export const CITATION_RE =
  /([\w./-]+\.(?:ts|js|mjs|md|yml|yaml|json|prisma|go|tsx|php|module|install|inc|theme|profile)):(\d+)(?:-(\d+))?(?:#(\[?\w(?:[\w.-]*\w)?\]?|"[^"\n`]*"))?/g;

/**
 * Heading-section citations. A CHANGELOG.md that grows by insertion at the
 * top forces every later `path:N-M#anchor` citation to be re-pointed on
 * every release, even with the heading anchor above closing the "wrong
 * section" gap -- the line RANGE itself still drifts on every insertion,
 * so the citation still needs editing, just not silently mis-validated.
 * `path:#heading` sidesteps line numbers entirely: it names a heading
 * (matched the same way the line-range anchor above already matches one,
 * `heading.text.includes(...)`, reused rather than re-invented -- see
 * `parseAnchor`/`findHeadingSection`) and resolves to that heading's own
 * section (from the line after the heading up to, but not including, the
 * next heading of the same or shallower level, or EOF) -- see
 * `findHeadingSection`. The section must exist (`heading-section-not-found`
 * when no such heading is found), must be unambiguous (more than one
 * matching heading is `heading-section-ambiguous`, never silently the
 * first hit -- the same posture `unresolved-ambiguous` already takes for
 * path resolution), and must not be empty (`heading-section-empty`).
 *
 * Deliberately reuses `ANCHOR_HEADING_MAX_LEVEL` (2), not a second cap: the
 * same Keep-a-Changelog nesting that motivates the line-range anchor's cap
 * (`## [x.y.z]` release headings around identically-named, per-release
 * `### Added`/`### Changed`/`### Fixed` subsections) means a level-3+
 * heading name is *never* unique across a real CHANGELOG anyway --
 * matching it would just turn every such citation into a guaranteed
 * `heading-section-ambiguous`. Capping the search at level 2 keeps this
 * form usable for exactly the case it exists for (a release section) and
 * behaves identically to the line-range anchor for the same reason.
 *
 * Optional content anchor: `path:#heading#"text"`, always the quoted form
 * (a section's body is prose/content, not a second heading to look up) --
 * the text must occur on EXACTLY one line inside the resolved section
 * (`heading-section-content-anchor-not-found` / `-ambiguous`), stricter
 * than the line-range string anchor's "at least one line" (`checkAnchor`'s
 * string branch): a whole section is a much larger haystack than a
 * caller-chosen line range, so "present somewhere" is far weaker evidence
 * the anchor still points at the intended spot, and "found on exactly one
 * line" is what the task this form was built for (pinning a citation to
 * one prose sentence inside a growing section) actually needs. The heading
 * position itself keeps only the bare/bracketed form (`#heading`/
 * `#[heading]`); the quoted alternative is reserved for the content anchor
 * position so the two can never be confused by shape alone.
 *
 * Backtick-delimited, unlike the line-range form above (which does not
 * require backticks -- see the "Anchor syntax note" in docs/citations.md). This
 * is a deliberate, narrower grammar for this form specifically: a bare
 * `path#heading` (the grammar this form used in an earlier round) is
 * indistinguishable from an ordinary Markdown link's target, which
 * commonly has exactly that shape (`[install](docs/README.md#install)`)
 * -- unlike the line-range form (gated by a `:N` no ordinary link ever
 * contains), there was no character available to tell a real citation
 * apart from a relative link's href written in prose, and measuring
 * against real bundles (see the CHANGELOG entry that introduced the
 * `:#` form) showed the collision is not hypothetical: existing docs write
 * `` `path#heading` `` as inline prose pointing at an unrelated anchor,
 * each producing a spurious `heading-section-not-found`. The colon
 * (`path:#heading`) reuses this rule's existing citation signature (a
 * literal `:` no Markdown link fragment ever contains) instead of relying
 * on backticks alone to do that job, and is additionally restricted to a
 * `.md` target: a link fragment's target is always the Markdown doc it
 * points into, never a source or config file, so a non-`.md` path with
 * this shape is never a live citation. Requiring the whole citation
 * inside one pair of backticks stays in place as well, matching this
 * rule's own general recommendation for the line-range form.
 */
const HEADING_SECTION_CITATION_RE =
  /`([\w./-]+\.md):#(\[?\w(?:[\w.-]*\w)?\]?)(?:#("[^"\n`]+"))?`/g;
/**
 * Companion to `HEADING_SECTION_CITATION_RE`: matches the same
 * backtick + path + `:#` opener but accepts anything up to the closing
 * backtick, so a heading-section citation that fails to parse (an
 * unterminated or empty content-anchor quote, an unquoted third segment,
 * or a non-`.md` target, which includes a non-lowercase `.MD` extension) is
 * still recognised as an *attempt* rather than
 * silently vanishing -- mirrors `anchor-malformed`'s
 * "still-visible-as-a-notice" posture for the line-range anchor form (see
 * `extractMalformedAnchorRaw`). Only used for a match whose span does not
 * already overlap a successful `HEADING_SECTION_CITATION_RE` match (see
 * `collectHeadingSectionMatches`); a well-formed citation never also
 * produces a malformed notice.
 */
const HEADING_SECTION_MALFORMED_RE = /`([\w./-]+):#([^`\n]*)`/g;
// Continuation citation forms (see the "Continuation citations" doc block
// above). Each requires the backtick delimiter as part of the match so it
// can never overlap a CITATION_RE match: a full citation's regex match
// never includes the surrounding backticks, and none of these three
// require a `path.ext` prefix before the digits.
const CONT_COLON_RE = /`:(\d+)(?:-(\d+))?`/g;
const CONT_DASH_RE = /[-–]`(\d+)`/g;
const CONT_PAREN_RE = /\(`(\d+)`\)/g;
// PHP-family targets are members too: a PHP block closes on `}`, so a lone
// `}`/`)`/`]` start line is the same drift signature there as in the
// brace-family languages already listed.
const CLOSING_ONLY_EXTS = new Set([
  "ts",
  "js",
  "mjs",
  "yml",
  "yaml",
  "json",
  "prisma",
  "go",
  "tsx",
  "php",
  "module",
  "install",
  "inc",
  "theme",
  "profile",
]);
// `}`-family closing tokens (an optional trailing `,`/`;`), plus the
// JSX/TSX closing-only tokens `/>`, `</>`, `</div>`-style named closers and
// `)}` -- a citation whose START line is only one of these is flagged
// `closing-brace-start-line` in a CLOSING_ONLY_EXTS target, JSX closers
// treated exactly like the lone `}` they close down to. `});` (a full
// block close) deliberately stays outside this grammar, as before: only
// the single-token shapes are the drift signature here. The JSX
// alternatives are deliberately NOT restricted to `.tsx` targets: the
// check judges the start LINE, not the target's language -- a lone
// `</div>` start line is closing-only content in a `.ts` template literal
// exactly as in a `.tsx` render tree, and a citation that begins there is
// the same drift signature either way.
const CLOSING_BRACE_RE = /^(?:[)\]}]|\/>|<\/>|\)\}|<\/[A-Za-z][\w.:-]*>)[;,]?$/;
// `extension-unrecognised` (notice): the extension set CITATION_RE
// recognises, spelled out as a set for the no-silent-skip scan below, kept
// in step with CITATION_RE's alternation (and with FILE_MENTION_RE in
// prose-line-references.ts) by the same convention that kept them in step
// until now: this list, the two regexes, and their tests change together.
// Matching is case-sensitive here exactly as in CITATION_RE: a `.GO` span
// is not a recognised citation there either, so it is reported here.
const RECOGNISED_EXTS = new Set([
  "ts",
  "js",
  "mjs",
  "md",
  "yml",
  "yaml",
  "json",
  "prisma",
  "go",
  "tsx",
  "php",
  "module",
  "install",
  "inc",
  "theme",
  "profile",
]);
/**
 * `extension-unrecognised` (notice): a backtick-delimited
 * `` `path.ext:N` ``/`` `path.ext:N-M` `` whose extension is not in
 * `RECOGNISED_EXTS`, reported as a `notice` so a bundle in a repo whose
 * language this rule does not cover yet (the `.go` bundle that motivated
 * this: 129 citations into `.go` files, nothing checked them) cannot read
 * as "clean" in silence. The shape accepted, chosen so the notice fires on
 * citations and never on the prose look-alikes:
 *   - the WHOLE span between one pair of backticks must match, so only a
 *     backticked citation fires: prose `version 1.2:3` is never collected,
 *     and neither is a backticked URL -- `:` and everything a scheme or a
 *     path separator needs after it are outside the path character class,
 *     so `` `https://host.example:8443` `` has no complete path.ext:N
 *     reading between its backticks;
 *   - a directory-qualified path (one containing a `/`, ending on a word
 *     char before the extension's dot) fires in every numeric form. A path
 *     may not start at `/` either: `CITATION_RE` treats an absolute
 *     citedPath as out of scope without a finding, and the notice stays
 *     silent where the main scan is silent.
 *   - a directory-LESS path (`install.sh:561-618`) fires in the RANGE form
 *     and in the ANCHORED form (`` `deploy.sh:5#"install"` ``), but NOT in
 *     the bare single-number form: a single-segment `stem.ext:N` token is
 *     indistinguishable from `host.tld:port` (`db.internal:5432`) and this
 *     rule's posture is never to guess. A range is a weaker collision --
 *     `host:port-range` prose is rare -- so it fires, with one carve-out:
 *     an extension that is one of the original seven generic TLDs (or the
 *     reserved `.internal` pseudo-TLD), spelled `HOSTNAME_TLD_RE` below,
 *     stays silent unanchored, because `` `example.com:80-90` `` is far
 *     more likely a host with a port range than a file named `example.com`
 *     with 90 lines. Country-code and new gTLDs are deliberately NOT in
 *     the list: `.sh` scripts are this feature's motivating example and
 *     `.sh` is also a ccTLD, so trusting two-letter extensions would
 *     silence the case the notice exists for.
 *   - the extension is letters/digits, 1-10 chars, at least one letter --
 *     so `.123` (a version tail, not an extension) never fires -- and not
 *     already in `RECOGNISED_EXTS`, which makes this scan exactly the
 *     complement of `CITATION_RE` on this shape: a span this rule already
 *     checks can never also produce the notice.
 *   - an optional trailing anchor, the exact group `CITATION_RE` accepts
 *     (a bracketed/bare word or a quoted string), before the closing
 *     backtick: the anchored form is the recommended citation form, so
 *     `` `src/lib.rs:1#"main"` `` must produce the notice just like the
 *     bare `` `src/lib.rs:1` ``; reusing `CITATION_RE`'s group verbatim
 *     keeps one grammar.
 *   - an anchor that is there but does NOT parse (`` `src/lib.rs:1#"unterm` ``
 *     with its unterminated quote, or a lone trailing `#`) also fires, via
 *     `UNRECOGNISED_EXT_MALFORMED_ANCHOR_RE`: the no-silent-skip posture
 *     applies to a malformed citation attempt just as much as to a
 *     well-formed one, and this mirrors `anchor-malformed`'s and
 *     `heading-section-malformed`'s "still-visible-as-a-notice" stance for
 *     recognised extensions. A span already collected by the well-formed
 *     regexes is gated out, so one citation yields at most one notice. An
 *     `#` with no closing backtick after it still produces no notice,
 *     exactly as an unparseable anchor produces no `CITATION_RE` match.
 * The notice also resets the continuation governor (see the atom loop in
 * `scanDoc`): a `` `:20` `` written after an unrecognised citation must
 * not be silently checked against whatever recognised file was cited
 * before it. The two directory-less refusals that stay silent (the bare
 * single number and the unanchored HOSTNAME_TLD range) reset the governor
 * too, without emitting a notice: the author still wrote a backticked
 * token where a citation could go, so the chain is just as broken there.
 * Chosen as a fixed notice, not a configurable extension list: okf-kit has
 * no bundle-level config today (see docs/citations.md's note on
 * `--require-anchors`), and a notice is advisory, never counted toward
 * `--strict`, so it can surface the gap without breaking any existing
 * bundle's exit status. The directory-less range/anchor and
 * malformed-anchor forms deliberately REUSE this same
 * `extension-unrecognised` code rather than minting new ones: every one
 * of these spans is the same fact -- a backticked citation whose
 * extension this rule does not check -- and one code keeps bundle
 * authors' triage (`rg extension-unrecognised`) down to a single grep.
 */
const UNRECOGNISED_EXT_CITATION_RE =
  /`(?!\/)([\w.-]*\/[\w./-]*\w)\.([A-Za-z0-9]{1,10}):(\d+)(?:-(\d+))?(?:#(\[?\w(?:[\w.-]*\w)?\]?|"[^"\n`]*"))?`/g;
/**
 * Companion to `UNRECOGNISED_EXT_CITATION_RE` for the DIRECTORY-LESS form
 * (same groups, path class without `/`). Only RANGE and ANCHORED matches
 * survive -- a bare single number is the `host:port` shape (see the doc
 * block above), and the HOSTNAME_TLD_RE carve-out below silences the
 * range-only `example.com:80-90` look-alike.
 */
const UNRECOGNISED_EXT_DIRLESS_RE =
  /`(?!\/)([\w.-]*\w)\.([A-Za-z0-9]{1,10}):(\d+)(?:-(\d+))?(?:#(\[?\w(?:[\w.-]*\w)?\]?|"[^"\n`]*"))?`/g;
// The original seven generic TLDs plus the reserved `.internal` pseudo-TLD
// (a hostname convention this package's own docs already use). See the
// doc block above for why nothing two-letter/new-gTLD is in here.
const HOSTNAME_TLD_RE = /^(?:com|edu|gov|int|mil|net|org|internal)$/i;
/**
 * Third companion of the scan: an unrecognised-extension citation whose
 * `#` anchor is present but unparseable (unterminated quote, trailing
 * bare `#`, stray text after a closed quote). Like
 * `HEADING_SECTION_MALFORMED_RE` for the heading-section form, it accepts
 * anything up to the closing backtick after the `#`, so the attempt is
 * reported instead of silently vanishing; matches whose span overlaps a
 * well-formed match (a well-formed anchored citation also matches this
 * regex) are gated out. Both path shapes are in scope; a directory-less
 * match here always carries a `#`, which is the anchored form the
 * directory-less scan accepts.
 */
const UNRECOGNISED_EXT_MALFORMED_ANCHOR_RE =
  /`(?!\/)([\w./-]*\w)\.([A-Za-z0-9]{1,10}):(\d+)(?:-(\d+))?#([^`\n]*)`/g;
const HAS_LETTER_RE = /[A-Za-z]/;
// Short-form (paragraph-bound) citation form, see the "Short-form
// citations" doc block below. Requires an explicit N-M range: a bare single
// number (`:5`) is not matched -- see that doc block for why. Only the
// colon form is collected; a bare `(N-M)` is never a short-form citation
// candidate at all -- see the same doc block for why the paren form was
// dropped rather than gated.
const SHORT_FORM_COLON_RE = /:(\d+)-(\d+)/g;
// Test-file block-boundary check (see checkRangeBoundary): a citation's
// range into a `.test.ts`/`.spec.ts` target (`.js`/`.mjs`/`.tsx`
// equivalents) must start on a describe(/it( head line and end on its
// matching closing `});` line; a Go `_test.go` target is held to Go's own
// head and closing grammar instead (GO_TEST_HEAD_LINE_RE /
// GO_TEST_CLOSING_LINE_RE below), and a PHPUnit/Drupal `*Test.php` target
// to PHP's (PHP_TEST_FILE_RE / PHP_TEST_HEAD_LINE_RE / isPhpTestHead /
// PHP_TEST_CLOSING_LINE_RE below). The file kind picks the grammar; every
// use of one grammar is selected by isGoTestFile / isPhpTestFile (see
// there), and isTestFile is TEST_FILE_RE's two kinds plus PHP's (the PHP
// naming convention is a case-sensitive suffix, so it lives in its own
// regex rather than in this case-insensitive one).
const TEST_FILE_RE = /(\.(test|spec)\.(ts|js|mjs|tsx)|_test\.go)$/i;
const TEST_HEAD_LINE_RE = /^\s*(?:describe|it)\s*\(/;
const TEST_CLOSING_LINE_RE = /^\s*\}\)\s*;\s*$/;
// The Go half of the same check: `_test.go` is Go's test-file naming
// convention. Its test blocks are, top-down: a top-level `func
// TestXxx(t *testing.T)`-style function (`func` at column 0 followed by one
// of Go's four test-function prefixes and an optional name suffix, `func
// Example()` with no suffix being valid, hence `\w*` not `\w+`); a testify
// suite method `func (r *T) TestXxx(...)`, the same four prefixes reached
// through an optional `(receiver)` between `func` and the name (the receiver
// is the simple `name Type`/`name *Type` shape: a generic receiver
// (`func (s *S[T]) TestX(`) or an unnamed one (`func (*S) TestX(`) is not
// recognised); and, one scope in, a subtest
// `t.Run("name", func(t *testing.T) {...})` opened by a method call on any
// receiver identifier and carrying its `func` literal on the head line. The
// first two are function-shaped and close on a line that is exactly `}`
// once trimmed (a func's closing brace, nested or not); a subtest is
// call-shaped and closes on a line that is exactly `})` once trimmed (the
// `)` closes the callback's argument list, the `}` its body). Like the JS
// grammar's `});`, which likewise matches a nested block's close, these are
// lexical approximations of "the range is a whole block", not AST checks;
// the closing line is paired to the head kind, so a subtest ended on a
// plain `}`, or a function ended on `})`, is still the drift signal it was.
const GO_TEST_FILE_RE = /_test\.go$/i;
const GO_TEST_HEAD_LINE_RE =
  /^func\s+(?:\(\w+\s+\*?\w+\)\s+)?(?:Test|Benchmark|Fuzz|Example)\w*\(/;
const GO_TEST_CLOSING_LINE_RE = /^\}$/;
// A Go subtest head (`^\s*\w+\.Run\(.*\bfunc\s*\(`: any receiver at any
// indent, the `(` required immediately after `Run`, and a `func` literal
// required on the same line, so an `x.Runner(` call, a callback-less
// `cmd.Run()` or `suite.Run(t, new(S))` call, and a look-alike the line
// does not start with -- a `t.Run` inside a comment or a string -- are all
// not heads) and its closing `})`.
const GO_SUBTEST_HEAD_LINE_RE = /^\s*\w+\.Run\(.*\bfunc\s*\(/;
const GO_SUBTEST_CLOSING_LINE_RE = /^\}\)$/;
// The PHP half of the same check: PHPUnit's (and therefore Drupal's) test
// naming convention is a class file named after the class, `<Name>Test.php`,
// so the suffix is matched CASE-SENSITIVELY -- `FooTest.php` is a test file,
// `foo.test.php`/`xtest.php` is the convention's own negative control (the
// convention is a capital `Test` on a class name, not the word anywhere in
// the filename). Its test blocks are the class's own test methods: a
// method head line, in any indent (a method is always indented inside its
// class), whose optional modifiers (in any order: `public`, `protected`,
// `private`, `static`, `final`, `abstract`; a `readonly` modifier does not
// exist on methods) precede `function`, and whose name starts at `test`
// exactly -- PHPUnit discovers every `test*` method, so `testFoo`,
// `test_foo` and even bare `test()` are heads while `setUp()`,
// `tearDown()` and a `providerTestFoo()` data provider are not. A method
// with any other name is a head too when PHPUnit treats it as a test
// because it is marked (see isPhpTestHead below): a `Test` attribute
// (`#[Test]`, optionally qualified, alone or in a list, on the `function`
// line or on a one-line attribute line above it) or an `@test` tag in the
// docblock above. The head line is always the `function` line, never the
// attribute or docblock line above it. Not followed, so a marker in one
// is not seen: a multi-line attribute group, an attribute line with a
// trailing `//` or `#` comment, a `]` inside a string of a same-line
// attribute, a one-line `/** @test */` before the `function` on the same
// line, and a docblock whose body lines do not start with `*`. Each
// alternative of the modifier group must consume its own `\s+`, and no two
// share a first letter, so the `*` repetition cannot backtrack
// combinatorially.
// A PHP method is brace-shaped and closes on a line that is exactly `}` once
// trimmed -- the same closing line Go's functions use, and the same lexical
// approximation of "the range is a whole block": an indented nested `}`
// (closing an `if`/`foreach` inside the method) counts as a close.
const PHP_TEST_FILE_RE = /Test\.php$/;
const PHP_TEST_HEAD_LINE_RE =
  /^\s*(?:(?:final|abstract|public|protected|private|static)\s+)*function\s+test\w*\s*\(/;
const PHP_TEST_CLOSING_LINE_RE = /^\}$/;
// Any PHP method head line (any name), optionally preceded by one-line
// attribute groups on the same line. Every `#[` group starts at a literal
// `#[` and is bounded by the next `]`, so the repetition cannot backtrack
// combinatorially. Only a marked one (isPhpTestHead) counts as a test head.
const PHP_METHOD_HEAD_LINE_RE =
  /^\s*(?:#\[[^\]]*\]\s*)*(?:(?:final|abstract|public|protected|private|static)\s+)*function\s+\w+\s*\(/;
// A one-line attribute line (`#[...]`, possibly several groups) between a
// marker and the `function` line. A multi-line attribute group is not
// followed: its first line does not end in `]`, so the upward walk stops.
const PHP_ATTRIBUTE_LINE_RE = /^#\[.*\]$/;
// The `@test` docblock tag: followed by whitespace, the comment end or the
// end of the line, so `@testdox`, `@tests` and `@testWith` are not markers.
const PHP_DOC_TEST_TAG_RE = /(?:^|[\s*])@test(?=\s|\*\/|$)/;
// One attribute element that is exactly `Test` (optionally namespace
// qualified, optionally with empty parentheses).
const PHP_TEST_ATTRIBUTE_ELEMENT_RE =
  /^\s*\\?(?:\w+\\)*Test\s*(?:\(\s*\))?\s*$/;

/**
 * True when `text` holds a `#[...]` attribute group with a top-level element
 * that is exactly the `Test` attribute: `#[Test]`, `#[\PHPUnit\Framework\
 * Attributes\Test]`, `#[Test()]`, a list such as `#[DataProvider('p'), Test]`.
 * String literals are blanked first and elements are split on depth-1 commas
 * only, so `#[TestDox('x')]`, `#[TestWith([...])]`, `#[Depends('testX')]` and
 * `#[Group('test')]` are not markers.
 */
function phpAttributeMarksTest(text: string): boolean {
  const s = text.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''");
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf("#[", i);
    if (open < 0) break;
    let depth = 1;
    let elemStart = open + 2;
    let j = elemStart;
    for (; j < s.length; j++) {
      const c = s[j];
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") {
        depth--;
        if (depth === 0) break;
      } else if (c === "," && depth === 1) {
        if (PHP_TEST_ATTRIBUTE_ELEMENT_RE.test(s.slice(elemStart, j)))
          return true;
        elemStart = j + 1;
      }
    }
    if (PHP_TEST_ATTRIBUTE_ELEMENT_RE.test(s.slice(elemStart, j))) return true;
    i = j + 1;
  }
  return false;
}

/**
 * True when the line at `lines[index]` is a PHPUnit test method head: the
 * `function` line of a `test*` method, or of a method of any name that is
 * marked as a test by a `Test` attribute on the same line, a `#[Test]`-style
 * attribute line above, or an `@test` tag in the docblock above. Walking up
 * from the head, only one-line attribute lines, docblock lines and blank
 * lines may sit between the marker and the head; any other line (code, a
 * `//` or `/* *\/` comment, a multi-line attribute) ends the walk without a
 * marker. The walk is bounded by the file start.
 */
function isPhpTestHead(lines: string[], index: number): boolean {
  const text = lines[index] ?? "";
  if (PHP_TEST_HEAD_LINE_RE.test(text)) return true;
  if (!PHP_METHOD_HEAD_LINE_RE.test(text)) return false;
  const fnAt = text.search(/\bfunction\b/);
  if (phpAttributeMarksTest(text.slice(0, fnAt))) return true;
  for (let j = index - 1; j >= 0; j--) {
    const t = (lines[j] ?? "").trim();
    if (t === "") continue;
    if (PHP_ATTRIBUTE_LINE_RE.test(t)) {
      if (phpAttributeMarksTest(t)) return true;
      continue;
    }
    if (t.endsWith("*/")) {
      // A docblock, walked up to its opening `/**`; a non-doc comment (or a
      // `*` line run that never opens) ends the walk.
      let tagged = false;
      let k = j;
      for (; k >= 0; k--) {
        const d = (lines[k] ?? "").trim();
        if (PHP_DOC_TEST_TAG_RE.test(d)) tagged = true;
        if (d.startsWith("/*")) break;
        if (!d.startsWith("*")) return false;
      }
      if (k < 0 || !(lines[k] ?? "").trim().startsWith("/**")) return false;
      if (tagged) return true;
      j = k;
      continue;
    }
    return false;
  }
  return false;
}
/**
 * Index of the topmost line of the marker prefix of the method head at
 * `lines[index]`: the one-line attribute lines and docblocks the upward walk
 * of isPhpTestHead accepts directly above the head, blank lines between them
 * included. A head with no such line returns `index` itself. A range that
 * starts on one of these lines starts inside its own method's head, so it is
 * not a straddle into that head (see checkFullTarget).
 */
function phpHeadPrefixTop(lines: string[], index: number): number {
  let top = index;
  for (let j = index - 1; j >= 0; j--) {
    const t = (lines[j] ?? "").trim();
    if (t === "") continue;
    if (PHP_ATTRIBUTE_LINE_RE.test(t)) {
      top = j;
      continue;
    }
    if (!t.endsWith("*/")) break;
    let k = j;
    for (; k >= 0; k--) {
      const d = (lines[k] ?? "").trim();
      if (d.startsWith("/*")) break;
      if (!d.startsWith("*")) return top;
    }
    if (k < 0 || !(lines[k] ?? "").trim().startsWith("/**")) return top;
    top = k;
    j = k;
  }
  return top;
}
// Block-head detection for test-range-straddles-block (see the doc block
// above and checkTestRangeStraddle below): a wider set of head shapes than
// TEST_HEAD_LINE_RE (which stays short-form-only, unchanged, via
// checkRangeBoundary/checkShortFormTarget) -- describe/it/test, each with
// an optional .only/.skip/.each modifier. A leading `export `/`async ` is
// deliberately not handled: not needed for any bundle this rule has been
// measured against. A `_test.go` target gets GO_TEST_BLOCK_HEAD_RE instead
// (a Go file has no describe/it/test heads; the Go straddle grammar is the
// Go head grammar -- both the func/suite-method heads and the
// `<ident>.Run(..., func(` subtest heads the boundary check knows), and a
// `*Test.php` target isPhpTestHead (see its own comment above for why that
// one needs no wider straddle variant).
const TEST_BLOCK_HEAD_RE =
  /^\s*(?:describe|it|test)(?:\.(?:only|skip|each))?\s*\(/;
// The Go straddle head set: the union of the two Go head shapes above, with
// the same column rule as the boundary check -- the `func` alternative only
// counts at column 0 exactly as GO_TEST_HEAD_LINE_RE requires, so an
// indented `func TestX(` look-alike is not a straddle head; only the
// `<ident>.Run(..., func(` alternative may be indented (a subtest lives one
// scope in), used by checkFullTarget's straddle call for a `_test.go`
// target. Sibling subtests at the same indent straddle; one nested deeper
// than the range's start is skipped by checkTestRangeStraddle's indent rule.
const GO_TEST_BLOCK_HEAD_RE =
  /^(?:func\s+(?:\(\w+\s+\*?\w+\)\s+)?(?:Test|Benchmark|Fuzz|Example)\w*\(|\s*\w+\.Run\(.*\bfunc\s*\()/;
// The PHP straddle head set is isPhpTestHead itself (no second predicate):
// a PHPUnit test class has one block shape, its test methods (named
// `test*` or marked `#[Test]`/`@test`), and the straddle question ("did the
// range run past this method into a sibling method's head?") is answered by
// the same predicate the boundary check calls a head, at any indent -- the
// sibling-versus-nested decision is checkTestRangeStraddle's indent rule,
// not a wider head set.
// Markdown block-boundary check (see checkRangeBoundary): a range boundary
// line that is nothing but a bracket (open or close), optionally with a
// trailing `,`/`;`, is always a drift signal. A code-fence delimiter is
// its own, separate signal (see MD_FENCE_DELIM_RE): unlike a bracket, a
// fence line is sometimes the deliberately-correct start of a citation (see
// checkRangeBoundary's markdown branch for the opening-fence exception). The
// delimiter is judged on an already-trimmed line, and a fence run may be
// followed by an info string (spaces included), matching FENCE_RUN_RE above.
const MD_BARE_BRACKET_RE = /^(?:[)\]}][;,]?|[[({])$/;
const MD_FENCE_DELIM_RE = /^(?:`{3,}|~{3,})/;
const EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  // Ported 1:1 from the original script's own disposable test-fixtures
  // exclusion, kept so the ported EXCLUDED_DIRS regression test carries
  // over verbatim; harmless for any consuming repo that has no directory
  // with this name.
  "okf-citations-resolve-fixtures",
]);

// `severity`, when set, overrides pushDrift's default "warning" (currently
// only "notice", used by the markdown block-boundary check -- see
// checkRangeBoundary -- to keep that check advisory given the false-positive
// risk mechanical prose verification carries).
type Problem = {
  rule: string;
  message: string;
  code?: string;
  /** With `code` `FILE_TOO_LARGE`: the size seen and the limit. */
  size?: number;
  limit?: number;
  severity?: "notice";
};

/**
 * Per-root basename index, see findByBasename. Exported so
 * `prose-line-references` can build its own cache instance for
 * `resolveCitation` calls, matching this rule's own scoping (fresh per
 * `run(ctx)` invocation, never held at module scope).
 */
export type BasenameCache = Map<string, Map<string, string[]>>;

/** A run of digits in the doc text: `[offset, offset + length)` of `doc.raw`. */
export interface LineSpan {
  offset: number;
  length: number;
}

/**
 * One citation that `citations-resolve` resolved to a real file, with the
 * line numbers it cites and where those numbers sit in the doc text. The
 * citation-drift check (`--base`, see `src/citation-drift.ts`) and
 * `repoint` read these instead of re-parsing the grammar: they see exactly
 * the citations (full, continuation, extension, short-form) this rule
 * evaluates, resolved by the same path resolution.
 */
export interface ResolvedCitation {
  docRelPath: string;
  kind: "full" | "continuation" | "extension" | "short-form";
  /** The citation as the findings label it, e.g. `src/a.ts:10-12`. */
  label: string;
  /** Absolute path of the cited file. */
  resolvedPath: string;
  /** First cited line (for an extension: the start line of the range it extends). */
  startLine: number;
  /** Last cited line; equals `startLine` for a single-line citation. */
  endLine: number;
  /** The start line's digits in the doc; null for an extension, which only writes the end line. */
  startSpan: LineSpan | null;
  /** The end line's digits in the doc; null for a single-line citation. */
  endSpan: LineSpan | null;
}

/** Every digit run in `raw` (a continuation as written), located in the doc. */
function digitSpans(index: number, raw: string): LineSpan[] {
  return [...raw.matchAll(/\d+/g)].map((d) => ({
    offset: index + (d.index ?? 0),
    length: d[0].length,
  }));
}

type Atom =
  | {
      kind: "full";
      index: number;
      citedPath: string;
      startLine: number;
      endLine: number | null;
      anchor: Anchor | null;
      // Where the start (and end) line digits sit in the doc, for the
      // resolved-citation sink (see `ResolvedCitation`).
      lineSpans: { start: LineSpan; end: LineSpan | null };
      // Non-null when a `#` immediately followed this citation's range but
      // did not parse as either anchor form -- see `anchor-malformed` in
      // the atom-processing loop below. Carried on the atom (computed at
      // match time, from the raw regex scan) rather than pushed as a
      // finding immediately, so the finding can be gated on the exact same
      // out-of-scope/resolution posture every other check on this atom
      // already gets (skip, path-traversal-rejected, missing-file, ambiguous).
      malformedAnchorRaw: string | null;
    }
  | {
      kind: "cont-fresh";
      index: number;
      startLine: number;
      endLine: number | null;
      // The continuation exactly as written, including its backtick(s) and
      // any leading dash/paren -- e.g. `` `:75-78` `` or `` (`92`) `` --
      // carried so `anchor-required-continuation` (see the "Anchor
      // strictness (opt-in)" doc block above) can name the continuation
      // text as written rather than re-deriving it from startLine/endLine,
      // which would lose the syntactic form (colon vs. paren).
      raw: string;
    }
  | {
      kind: "cont-ext";
      index: number;
      value: number;
      // See "cont-fresh"'s `raw` above -- e.g. `` -`85` `` or `` `:85` ``.
      raw: string;
    }
  | {
      kind: "unrecognised";
      index: number;
      // A backticked citation with an extension this rule does not check
      // (see collectUnrecognisedExtMatches). It carries no lines and
      // produces no findings of its own from the atom loop -- it exists in
      // `atoms` only so its document position can RESET the continuation
      // governor: a `:N` continuation written after it must not be
      // attributed to the last recognised citation instead. This includes
      // the two silent directory-less refusals (no notice is emitted for
      // those; see collectUnrecognisedExtMatches's `notice` flag).
      raw: string;
    };

// Exported alongside resolveCitation below for prose-line-references' reuse.
export type Resolution =
  | { skip: true }
  | { path: string }
  | { ambiguous: true; candidates: string[] }
  // No candidate resolved, and at least one led out of the repository through
  // a symlink: that candidate was not looked at, so the citation is reported
  // as not checked rather than as a missing file.
  | { outside: true };

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Looks candidates up on disk, without ever naming a path outside the bound:
 * a symlink inside the repository that leads out of it (see `bounded-walk`)
 * makes the candidate not a file, sets `outside`, and the target behind it is
 * not looked at.
 *
 * A candidate is built from the paths as the caller spelled them, and git
 * reports the repository root as a physical path while an operator-typed
 * bundle path keeps its spelling (`/tmp` for `/private/tmp` on macOS, a
 * symlinked checkout, a differently spelled `--repo-root`). So the probe
 * settles once per run where the root and the bundle directory really are
 * (their anchors, see `ProbeRoot` and `BundleAnchor`), and every candidate is
 * a lexical join on one of these two anchors. Neither a candidate nor its
 * directory is ever resolved on disk to decide where it lies. A candidate is
 * looked up only when that join lies
 *
 * - inside the root: by the bounded walk from the root; or
 * - inside the directory of a bundle that is not inside the root: by a plain
 *   lookup, which follows a symlink anywhere.
 *
 * Every other candidate is a missing file and is not looked at, so no
 * resolution step can read a file above the bound, whichever step built it.
 * The path returned names the very file that was judged, spelled through the
 * bundle path as the caller typed it where that spelling reaches it.
 */
interface FileProbe {
  /**
   * The candidate `at` builds from the repository root it is given (a
   * `sources` entry, a cited path, a prior mention), or `null` when it is not
   * a file.
   */
  fromRoot(at: (root: string) => string): string | null;
  /** `relPath` next to the doc, or `null` when it is not a file. */
  fromDoc(docAbsPath: string, relPath: string): string | null;
  /**
   * `name` next to the doc or in the nearest of its parent directories, up to
   * and including the repository root or the directory of a bundle outside it,
   * whichever comes first; `null` when none of them has it.
   */
  climb(docAbsPath: string, name: string): string | null;
  /** True once any candidate was refused because it leaves the repository. */
  outside: boolean;
}

/** What a probe keeps for one repository root: built once per run. */
interface ProbeRoot {
  root: string;
  bound: Bound;
  /**
   * The root's anchor: its real path. From `realpathSync.native`, which, unlike
   * `realpathSync`, also gives the case on disk on a case-insensitive file
   * system.
   */
  realRoot: string;
  /** The `realRoot` as its own bound, for a candidate not spelled under `root`. */
  realBound: Bound;
  /** The anchor of a bundle directory, keyed by its spelling. */
  bundles: Map<string, BundleAnchor>;
}

/** Where a bundle directory really is, see `anchorBundle`. */
interface BundleAnchor {
  dir: string;
  /** Whether the bundle is not inside the root, so `dir` is a bound of its own. */
  outside: boolean;
  /**
   * Directories known under two names, most specific first: `real` is the
   * anchored one, `spelled` the one a path is returned in.
   */
  names: { real: string; spelled: string }[];
}

const probeRoots = new WeakMap<BasenameCache, Map<string, ProbeRoot>>();

function probeRootFor(root: string, cache: BasenameCache): ProbeRoot {
  let byRoot = probeRoots.get(cache);
  if (!byRoot) {
    byRoot = new Map();
    probeRoots.set(cache, byRoot);
  }
  let entry = byRoot.get(root);
  if (!entry) {
    const realRoot = nativeReal(root) ?? path.resolve(root);
    entry = {
      root,
      bound: makeBound(root),
      realRoot,
      realBound: { spelled: realRoot, physical: realRoot },
      bundles: new Map(),
    };
    byRoot.set(root, entry);
  }
  return entry;
}

/** `realpathSync.native` of `dir`, or `null` when it cannot be resolved. */
function nativeReal(dir: string): string | null {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return null;
  }
}

/** `p`, which lies inside `from`, at the same place inside `to`. */
function rebase(from: string, to: string, p: string): string {
  return path.join(to, path.relative(from, p));
}

/**
 * Settles where `bundleDir` really is. Only the bundle directory and the
 * directories it is spelled through are resolved on disk, once per run.
 *
 * - Spelled under the root, or under another name of the root (the shallowest
 *   directory on the way that really is the root): the rest of the spelling
 *   joined on the real root. A link on that rest is left to the bounded walk,
 *   so the bundle keeps the parent directories it is spelled with.
 * - Otherwise its real path. When that lies inside the root (the bundle was
 *   reached through a link to a directory inside it), the bundle counts as
 *   inside. When it does not, or cannot be resolved, the bundle is outside.
 */
function anchorBundle(pr: ProbeRoot, bundleDir: string): BundleAnchor {
  const root = path.resolve(pr.root);
  const spelled = path.resolve(bundleDir);
  const rootName = { real: pr.realRoot, spelled: root };
  const underRoot = (name: { real: string; spelled: string }) => ({
    dir: rebase(name.spelled, name.real, spelled),
    outside: false,
    names: [name],
  });
  if (isInside(root, spelled)) return underRoot(rootName);

  const prefixes: string[] = [];
  for (let dir = spelled; ; dir = path.dirname(dir)) {
    prefixes.unshift(dir);
    if (dir === path.dirname(dir)) break;
  }
  const names: { real: string; spelled: string }[] = [];
  let real: string | null = null;
  for (const prefix of prefixes) {
    real = nativeReal(prefix);
    if (real === null) break;
    if (real === pr.realRoot) return underRoot({ real, spelled: prefix });
    if (isInside(pr.realRoot, real)) names.unshift({ real, spelled: prefix });
  }
  if (real !== null && isInside(pr.realRoot, real)) {
    return { dir: real, outside: false, names: [...names, rootName] };
  }
  const dir = real ?? spelled;
  return { dir, outside: true, names: [{ real: dir, spelled }] };
}

function makeFileProbe(
  root: string,
  cache: BasenameCache,
  bundleDir: string,
): FileProbe {
  const pr = probeRootFor(root, cache);
  let bundle = pr.bundles.get(bundleDir);
  if (!bundle) {
    bundle = anchorBundle(pr, bundleDir);
    pr.bundles.set(bundleDir, bundle);
  }
  const { dir: anchor, outside, names } = bundle;

  /** Whether `p` is a file; `anchored` and `p` are two names of one path. */
  const check = (anchored: string, p: string): boolean => {
    let kind: ReturnType<typeof fileWithin>;
    const underRoot = [p, anchored].find((name) => isInside(root, name));
    if (underRoot !== undefined) {
      kind = fileWithin(pr.bound, underRoot);
    } else if (isInside(pr.realRoot, anchored)) {
      kind = fileWithin(pr.realBound, anchored);
    } else if (outside && isInside(anchor, anchored)) {
      return isFile(anchored);
    } else {
      return false;
    }
    if (kind === "outside") probe.outside = true;
    return kind === "file";
  };
  const checkAnchored = (anchored: string): string | null => {
    const name = names.find(({ real }) => isInside(real, anchored));
    const p = name ? rebase(name.real, name.spelled, anchored) : anchored;
    return check(anchored, p) ? p : null;
  };
  const docDir = (docAbsPath: string) =>
    rebase(bundleDir, anchor, path.dirname(docAbsPath));

  const probe: FileProbe = {
    outside: false,
    fromRoot(at) {
      const p = path.resolve(at(root));
      if (isInside(root, p)) return check(p, p) ? p : null;
      // Leaves the root as spelled (`..`): into the bundle as spelled, or
      // to wherever it leads from the real root.
      if (isInside(bundleDir, p)) {
        return check(rebase(bundleDir, anchor, p), p) ? p : null;
      }
      const anchored = path.resolve(at(pr.realRoot));
      return check(anchored, anchored) ? anchored : null;
    },
    fromDoc(docAbsPath, relPath) {
      return checkAnchored(path.join(docDir(docAbsPath), relPath));
    },
    climb(docAbsPath, name) {
      let dir = docDir(docAbsPath);
      for (;;) {
        const found = checkAnchored(path.join(dir, name));
        if (found !== null) return found;
        if (dir === pr.realRoot || (outside && dir === anchor)) return null;
        const parent = path.dirname(dir);
        if (parent === dir) return null; // reached the filesystem root
        dir = parent;
      }
    },
  };
  return probe;
}

/**
 * True when citedPath has a literal `..` path segment. Exported so
 * `prose-line-references` rejects the same shape before ever calling
 * `resolveCitation` on a file-mention token, matching this rule's own
 * `path-traversal-rejected` posture.
 */
export function hasParentSegment(citedPath: string): boolean {
  return citedPath.split("/").includes("..");
}

/**
 * Repo-wide search for files with an exact basename, memoized per root
 * within `cache`. `cache` is built lazily and scoped to a single
 * `citationsResolveRule.run(ctx)` invocation (see the rule's `run`), not
 * held at module scope, so an in-process caller running the check
 * repeatedly (e.g. in a long-lived process, or a test suite that edits
 * fixtures between runs) never sees a stale index from an earlier run.
 */
function findByBasename(
  cache: BasenameCache,
  root: string,
  basename: string,
): string[] {
  let index = cache.get(root);
  if (!index) {
    index = new Map<string, string[]>();
    const found = index;
    const walk = (dir: string) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".github") continue;
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const list = found.get(entry.name) ?? [];
          list.push(full);
          found.set(entry.name, list);
        }
      }
    };
    walk(root);
    cache.set(root, index);
  }
  return index.get(basename) ?? [];
}

/** One citation of a doc; `end` marks how much of `path` is not yet keyed. */
type PriorCitation = { index: number; path: string; end: number };

/**
 * A doc's citations keyed by path suffix, one segment per level, from the
 * last segment inwards. A level is built when a lookup first reaches it, so
 * the work stays proportional to the doc.
 */
type SuffixNode = {
  citations: PriorCitation[];
  children?: Map<string, SuffixNode>;
};

/** The keyed citations of the doc a run is currently resolving. */
const priorCitations = new WeakMap<
  BasenameCache,
  { content: string; tree: SuffixNode }
>();

/** The children of `node`: the citations that have a `/` before the next segment. */
function childrenOf(node: SuffixNode): Map<string, SuffixNode> {
  if (node.children) return node.children;
  const children = new Map<string, SuffixNode>();
  for (const { index, path: cited, end } of node.citations) {
    const slash = end > 0 ? cited.lastIndexOf("/", end - 1) : -1;
    if (slash === -1) continue;
    const segment = cited.slice(slash + 1, end);
    let child = children.get(segment);
    if (!child) {
      child = { citations: [] };
      children.set(segment, child);
    }
    child.citations.push({ index, path: cited, end: slash });
  }
  node.children = children;
  return children;
}

/**
 * Finds the nearest citation earlier in the same doc whose cited path
 * contains a `/` and ends with the same suffix as `citedPath`, the "full
 * path was mentioned earlier in this section/doc" convention. `scopeStart`
 * restricts the scan to candidates at or after that offset (see
 * `findLogEntryScopeStart` for why log.md passes an entry start rather
 * than 0).
 */
function findPriorQualifiedCitation(
  cache: BasenameCache,
  content: string,
  beforeIndex: number,
  citedPath: string,
  scopeStart = 0,
): string | null {
  let keyed = priorCitations.get(cache);
  if (keyed?.content !== content) {
    const citations: PriorCitation[] = [];
    for (const m of pathMatches(CITATION_RE, content)) {
      citations.push({ index: m.index, path: m[1], end: m[1].length });
    }
    keyed = { content, tree: { citations } };
    priorCitations.set(cache, keyed);
  }
  let node = keyed.tree;
  for (const segment of citedPath.split("/").reverse()) {
    const child = childrenOf(node).get(segment);
    if (!child) return null;
    node = child;
  }
  const at = countBelow(node.citations, (c) => c.index, beforeIndex) - 1;
  const nearest = node.citations[at];
  return nearest && nearest.index >= scopeStart ? nearest.path : null;
}

/**
 * Start offset of the log.md entry containing `beforeIndex`. A log.md entry
 * is a top-level list item (a line starting `- ` at column 0, the append-
 * at-top convention); entries group under `#`/`##` heading lines. The entry
 * scope therefore begins at the nearest preceding (or containing) line that
 * starts with `- ` or `#` at column 0, or at 0 if there is none. `log.md`
 * uses this scope for two things: step 5 of path resolution scans only the
 * entry containing the citation, and a continuation chains off `governing`
 * only within the entry that set it -- a full path in a NEWER entry (top of
 * the file) must neither re-resolve a bare-basename citation in an OLDER
 * entry below nor govern that entry's bare tails, where the two whole-doc
 * scans would otherwise pair them. Fenced code blocks are not tracked here
 * on purpose: a `- `- or `#`-led line at column 0 inside one merely narrows
 * the scope a little further, never widens it.
 */
function findLogEntryScopeStart(
  entryStarts: number[],
  beforeIndex: number,
): number {
  const at = countBelow(entryStarts, (start) => start, beforeIndex + 1) - 1;
  return entryStarts[at] ?? 0;
}

/** The offsets of the lines that open a log.md entry scope, ascending. */
function logEntryStarts(content: string): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (const line of content.split("\n")) {
    if (line.startsWith("- ") || line.startsWith("#")) starts.push(offset);
    offset += line.length + 1;
  }
  return starts;
}

/**
 * Resolves a citation's path to a single real file. Returns `{ skip: true }`
 * for a citedPath out of scope (leading `/`), `{ path }` on a definitive
 * single resolution, `{ ambiguous: true, candidates }` when more than one
 * plausible target exists, `{ outside: true }` when nothing matches and a
 * candidate was refused because a symlink leads out of the repository, or
 * `null` when nothing matches. Callers must
 * reject a citedPath with a `..` segment (see hasParentSegment) before
 * calling this; it is not re-checked here.
 *
 * Exported so `prose-line-references` (see
 * src/rules/prose-line-references.ts) reuses this exact resolution order
 * for binding a bare prose line reference to the file mention nearest it,
 * rather than re-implementing (and risking drifting from) this rule's own
 * path-resolution rules.
 *
 * `bundleDir` is the directory `docAbsPath` was built from: the probe needs
 * it to know where the doc really is, and it is a bound of its own when the
 * bundle lies outside the root (see `FileProbe`).
 *
 * `priorScopeStart` bounds step 5's backward scan (see
 * `findLogEntryScopeStart`); it defaults to 0, the whole-doc scan.
 */
export function resolveCitation(
  cache: BasenameCache,
  root: string,
  docAbsPath: string,
  docContent: string,
  docSources: string[],
  citedPath: string,
  matchIndex: number,
  bundleDir: string,
  priorScopeStart = 0,
): Resolution | null {
  if (citedPath.startsWith("/")) {
    return { skip: true };
  }

  const probe = makeFileProbe(root, cache, bundleDir);
  const sourceMatches = docSources.filter(
    (s) => s === citedPath || s.endsWith("/" + citedPath),
  );
  if (sourceMatches.length === 1) {
    // `resolveRepoPath`, not `path.resolve`: a `sources` entry spelled with
    // a leading `/` is repo-relative here exactly as in sources-shape,
    // sources-fresh and docs-for (`path.resolve` would re-root it at the
    // filesystem root).
    const viaSource = probe.fromRoot((r) =>
      resolveRepoPath(r, sourceMatches[0]),
    );
    if (viaSource) return { path: viaSource };
  }

  // Step 2 (see the "Path resolution" doc block above) runs before the plain
  // repo-root-relative lookup: a same-named file closer to the citing doc
  // (e.g. a package's own `README.md`) should win over one that merely
  // happens to also exist at the repo root.
  if (!citedPath.includes("/")) {
    const viaAncestor = probe.climb(docAbsPath, citedPath);
    if (viaAncestor) return { path: viaAncestor };
  }

  const rootRelative = probe.fromRoot((r) => path.resolve(r, citedPath));
  if (rootRelative) return { path: rootRelative };

  const docRelative = probe.fromDoc(docAbsPath, citedPath);
  if (docRelative) return { path: docRelative };

  const prior = findPriorQualifiedCitation(
    cache,
    docContent,
    matchIndex,
    citedPath,
    priorScopeStart,
  );
  if (prior) {
    const viaPrior = probe.fromRoot((r) => path.resolve(r, prior));
    if (viaPrior) return { path: viaPrior };
  }

  const base = citedPath.includes("/")
    ? (citedPath.split("/").pop() as string)
    : citedPath;
  const bySuffix = findByBasename(cache, root, base).filter((m) => {
    const normalized = m.split(path.sep).join("/");
    return (
      normalized === citedPath ||
      normalized.endsWith("/" + citedPath) ||
      !citedPath.includes("/")
    );
  });
  if (bySuffix.length === 1) return { path: bySuffix[0] };
  if (bySuffix.length > 1) {
    return {
      ambiguous: true,
      candidates: bySuffix.map((m) => path.relative(root, m)),
    };
  }

  return probe.outside ? { outside: true } : null;
}

export function splitLines(content: string): string[] {
  const lines = content.split("\n");
  if (
    lines.length > 0 &&
    lines[lines.length - 1] === "" &&
    content.endsWith("\n")
  ) {
    lines.pop();
  }
  return lines;
}

// Range-bound checks shared by a full citation's own range (via
// checkTarget below) and a cont-ext atom's extension (via
// checkRangeBoundOnly): a citation's end before its start, or either bound
// past the end of the file. Both are pure "does this range make sense"
// checks, independent of what the start line's content actually is.
function checkRangeBound(
  startLine: number,
  endLine: number | null,
  lineCount: number,
): Problem | null {
  if (endLine !== null && endLine < startLine) {
    return {
      rule: "inverted-range",
      message: `range end (${endLine}) is before its start (${startLine})`,
    };
  }

  const last = endLine ?? startLine;
  if (startLine > lineCount || last > lineCount) {
    return {
      rule: "range-exceeds-file",
      message: `citation exceeds file length (${lineCount} line(s))`,
    };
  }

  return null;
}

/**
 * Reads a resolved target's content, or reports why it couldn't be read
 * (permission denied, and similar OS-level failures short of the file not
 * existing at all -- `resolveCitation` already confirmed the target exists
 * via the bounded `isFile` lookup, which does not require read permission,
 * and a symlink that leaves the repository never gets this far).
 * Returned as a `Problem` with `rule: "unreadable-target"` and `code` set to
 * the OS error code, so callers can route it to a `notice`-severity finding
 * (see pushUnreadable) instead of the usual `warning`-severity drift finding
 * -- an unreadable file is not evidence the citation itself is wrong. The one
 * exception is a target over the file size limit (`code` `FILE_TOO_LARGE`):
 * pushUnreadable records it for `target-too-large` and emits no finding.
 */
function readTarget(resolvedPath: string): { content: string } | Problem {
  try {
    return { content: readFileBounded(resolvedPath) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
    return {
      rule: "unreadable-target",
      message: "target file exists but could not be read",
      code,
      ...(err instanceof FileTooLargeError
        ? { size: err.size, limit: err.limit }
        : {}),
    };
  }
}

/**
 * The non-I/O half of checkTarget: every check that only needs the
 * target's already-read `lines`, not the filesystem. Split out so a caller
 * that needs a second, different check against the same target (see
 * checkShortFormTarget) can read the file once and reuse `lines` for both,
 * instead of checkTarget re-reading it internally.
 */
function checkTargetLines(
  citedPath: string,
  startLine: number,
  endLine: number | null,
  lines: string[],
): Problem | null {
  const bound = checkRangeBound(startLine, endLine, lines.length);
  if (bound) return bound;

  const startText = lines[startLine - 1] ?? "";
  const trimmed = startText.trim();
  if (trimmed === "") {
    return { rule: "blank-start-line", message: "start line is blank" };
  }

  const ext = (citedPath.split(".").pop() ?? "").toLowerCase();
  if (CLOSING_ONLY_EXTS.has(ext) && CLOSING_BRACE_RE.test(trimmed)) {
    return {
      rule: "closing-brace-start-line",
      message: `start line is only a closing brace/bracket ("${trimmed}")`,
    };
  }

  return null;
}

function checkTarget(
  citedPath: string,
  startLine: number,
  endLine: number | null,
  resolvedPath: string,
): Problem | null {
  const read = readTarget(resolvedPath);
  if ("rule" in read) return read;
  return checkTargetLines(
    citedPath,
    startLine,
    endLine,
    splitLines(read.content),
  );
}

/**
 * A full citation's complete check: `checkTargetLines`'s existing checks
 * (unreadable-target, inverted-range, range-exceeds-file, blank-start-line,
 * closing-brace-start-line), plus, only when those all pass and the
 * citation carried an anchor, the anchor check above (see the "Anchored
 * citations" doc block). Reads the resolved target once, mirroring
 * `checkShortFormTarget`'s reasoning for the block-boundary check. Anchors
 * are full-citation-only (see that doc block for why), so `checkTarget`
 * itself is untouched and still used as-is for a cont-fresh atom.
 */
function checkFullTarget(
  citedPath: string,
  startLine: number,
  endLine: number | null,
  resolvedPath: string,
  anchor: Anchor | null,
  requireAnchors?: RequireAnchorsOptions,
): Problem[] {
  const read = readTarget(resolvedPath);
  if ("rule" in read) return [read];
  const lines = splitLines(read.content);
  const base = checkTargetLines(citedPath, startLine, endLine, lines);
  if (base) return [base];
  const problems: Problem[] = [];
  // test-range-straddles-block, opt-in only (see "Anchor strictness
  // (opt-in)" above and checkTestRangeStraddle): a full citation's own
  // range into a .test./.spec. target (.ts, .js, .mjs), a Go _test.go
  // target or a PHP *Test.php target must not cross into another block's
  // head after its own first
  // line, against the grammar the file kind selects (GO_TEST_BLOCK_HEAD_RE
  // for Go, isPhpTestHead for PHP, TEST_BLOCK_HEAD_RE otherwise).
  // Deliberately
  // scoped to test-file targets only (isTestFile), not also a markdown
  // branch: a
  // full citation into a markdown target legitimately cites a couple of
  // arbitrary lines all the time (e.g. two lines of a code fence example),
  // the exact reasoning checkShortFormTarget's own doc comment already
  // gives for why the sibling block-boundary check was scoped to
  // short-form in the first place. Only meaningful for an actual range
  // (endLine !== null); a single-line citation trivially starts and ends
  // on the same line and has nothing to straddle.
  if (requireAnchors && endLine !== null && isTestFile(citedPath)) {
    const straddle = checkTestRangeStraddle(
      startLine,
      endLine,
      lines,
      isPhpTestFile(citedPath)
        ? // A range that starts on the attribute or docblock lines of a
          // head (its own marker prefix) starts inside that method, so the
          // head is not a straddle; a range from an earlier method into it
          // still is.
          (ls, i) =>
            isPhpTestHead(ls, i) && phpHeadPrefixTop(ls, i) > startLine - 1
        : (ls, i) =>
            (isGoTestFile(citedPath)
              ? GO_TEST_BLOCK_HEAD_RE
              : TEST_BLOCK_HEAD_RE
            ).test(ls[i] ?? ""),
    );
    if (straddle) problems.push(straddle);
  }
  // The anchor check is run independently of the straddle check above
  // (not gated on it having come back clean): a straddling range and a
  // missing/misplaced anchor are two independent problems with the same
  // citation, and reporting only the first one found would silently drop
  // the other from the output every time both happen to co-occur.
  if (anchor) {
    const anchorProblem = checkAnchor(
      anchor,
      startLine,
      endLine ?? startLine,
      lines,
      requireAnchors,
    );
    if (anchorProblem) problems.push(anchorProblem);
  }
  return problems;
}

/**
 * Every Markdown heading in `lines` up to `ANCHOR_HEADING_MAX_LEVEL`, in
 * document order -- the whole-document counterpart of `findEnclosingHeading`
 * (which stops at the nearest heading at or before a given line): a
 * heading-section citation has no start line to search backward from, it
 * needs every candidate to test for a unique match. `fencedLines` (see
 * `computeFencedLineIndices`) excludes a `#`-led line inside a fenced
 * example, same as `findEnclosingHeading`.
 */
function collectHeadingsUpToLevel(
  lines: string[],
  fencedLines: Set<number>,
): Array<{ level: number; text: string; lineNo: number }> {
  const headings: Array<{ level: number; text: string; lineNo: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (fencedLines.has(i)) continue;
    const m = (lines[i] ?? "").match(MD_HEADING_RE);
    if (m && m[1].length <= ANCHOR_HEADING_MAX_LEVEL) {
      headings.push({ level: m[1].length, text: m[2].trim(), lineNo: i + 1 });
    }
  }
  return headings;
}

/** Result of looking a heading-section citation's heading text up against a target. */
type SectionLookup =
  | { kind: "not-found" }
  | { kind: "ambiguous"; matches: Array<{ text: string; lineNo: number }> }
  | {
      kind: "found";
      heading: { level: number; text: string; lineNo: number };
      /** 0-based, inclusive: index of the first line of the section's body. */
      bodyStart: number;
      /** 0-based, exclusive: index one past the section's last body line. */
      bodyEnd: number;
    };

/**
 * Resolves a heading-section citation's heading text to a single section:
 * every level <= `ANCHOR_HEADING_MAX_LEVEL` heading whose text contains
 * `headingText` (same containment check `checkAnchor`'s heading branch
 * already uses -- reused, not reinvented) is a candidate; zero is
 * `not-found`, more than one is `ambiguous` (never silently the first
 * match), exactly one resolves to the section running from the line right
 * after the heading up to (not including) the next heading at or above the
 * same level, or EOF -- the same enclosure boundary `checkAnchor`'s heading
 * branch walks forward to check, just producing a body range here instead
 * of a pass/fail against an already-known end line.
 */
function findHeadingSection(
  lines: string[],
  fencedLines: Set<number>,
  headingText: string,
): SectionLookup {
  const headings = collectHeadingsUpToLevel(lines, fencedLines);
  const matches = headings.filter((h) => h.text.includes(headingText));
  if (matches.length === 0) return { kind: "not-found" };
  if (matches.length > 1) return { kind: "ambiguous", matches };

  const heading = matches[0];
  let bodyEnd = lines.length;
  for (let i = heading.lineNo; i < lines.length; i++) {
    if (fencedLines.has(i)) continue;
    const m = (lines[i] ?? "").match(MD_HEADING_RE);
    if (m && m[1].length <= heading.level) {
      bodyEnd = i;
      break;
    }
  }
  return { kind: "found", heading, bodyStart: heading.lineNo, bodyEnd };
}

/** True when every line in `[bodyStart, bodyEnd)` is empty or whitespace-only. */
function isSectionEmpty(
  lines: string[],
  bodyStart: number,
  bodyEnd: number,
): boolean {
  for (let i = bodyStart; i < bodyEnd; i++) {
    if ((lines[i] ?? "").trim() !== "") return false;
  }
  return true;
}

/**
 * Count of lines in `[bodyStart, bodyEnd)` containing `text` -- a heading
 * section's content anchor must occur on exactly one such line (see the
 * "Heading-section citations" doc block above for why this is stricter
 * than the line-range string anchor's "at least one line").
 */
function countAnchorOccurrences(
  lines: string[],
  bodyStart: number,
  bodyEnd: number,
  text: string,
): number {
  let count = 0;
  for (let i = bodyStart; i < bodyEnd; i++) {
    if ((lines[i] ?? "").includes(text)) count++;
  }
  return count;
}

/**
 * A heading-section citation's complete target check (see the
 * "Heading-section citations" doc block above): the named heading must
 * exist exactly once, its section must be non-empty, and, when a content
 * anchor was given, it must occur on exactly one line inside that section.
 * One problem per citation, checked in that order, matching every other
 * check in this file's "base checks first" pattern.
 */
function checkHeadingSectionTarget(
  headingAnchor: Anchor,
  contentAnchor: Anchor | null,
  resolvedPath: string,
): Problem | null {
  const read = readTarget(resolvedPath);
  if ("rule" in read) return read;
  const lines = splitLines(read.content);
  const fencedLines = computeFencedLineIndices(lines);
  const section = findHeadingSection(lines, fencedLines, headingAnchor.text);

  if (section.kind === "not-found") {
    return {
      rule: "heading-section-not-found",
      message: `no heading (level <= ${ANCHOR_HEADING_MAX_LEVEL}) contains "${headingAnchor.text}"`,
    };
  }
  if (section.kind === "ambiguous") {
    return {
      rule: "heading-section-ambiguous",
      message: `${section.matches.length} headings contain "${headingAnchor.text}" (lines ${section.matches
        .map((m) => m.lineNo)
        .join(", ")}); not evaluated`,
    };
  }

  if (isSectionEmpty(lines, section.bodyStart, section.bodyEnd)) {
    return {
      rule: "heading-section-empty",
      message: `section under heading "${section.heading.text}" (line ${section.heading.lineNo}) has no non-blank content before the next heading`,
    };
  }

  if (contentAnchor) {
    const count = countAnchorOccurrences(
      lines,
      section.bodyStart,
      section.bodyEnd,
      contentAnchor.text,
    );
    if (count === 0) {
      return {
        rule: "heading-section-content-anchor-not-found",
        message: `content anchor "${contentAnchor.text}" does not occur in the section under heading "${section.heading.text}"`,
      };
    }
    if (count > 1) {
      return {
        rule: "heading-section-content-anchor-ambiguous",
        message: `content anchor "${contentAnchor.text}" occurs on ${count} lines in the section under heading "${section.heading.text}"; expected exactly one`,
      };
    }
  }

  return null;
}

/** One successful `HEADING_SECTION_CITATION_RE` match, char span included. */
type HeadingSectionMatch = {
  index: number;
  end: number;
  citedPath: string;
  headingAnchor: Anchor;
  contentAnchor: Anchor | null;
};

/** One `HEADING_SECTION_MALFORMED_RE` match not covered by a real citation. */
type HeadingSectionMalformedMatch = {
  index: number;
  end: number;
  raw: string;
};

/**
 * Every well-formed heading-section citation in `content`, in document
 * order. Collected once, up front (before `CITATION_RE`'s own scan in
 * `scanDoc`), so its match spans can gate both `CITATION_RE` (a full
 * citation never fires inside a heading-section citation's own quoted
 * content anchor, see the "Heading-section citations" doc block above) and
 * the malformed companion scan (see `collectHeadingSectionMalformedMatches`)
 * without re-deriving the same spans twice.
 */
function collectHeadingSectionMatches(content: string): HeadingSectionMatch[] {
  const out: HeadingSectionMatch[] = [];
  const re = new RegExp(
    HEADING_SECTION_CITATION_RE.source,
    HEADING_SECTION_CITATION_RE.flags,
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    out.push({
      index: m.index,
      end: m.index + m[0].length,
      citedPath: m[1],
      headingAnchor: parseAnchor(m[2]) as Anchor, // group 2 is mandatory
      contentAnchor: parseAnchor(m[3]),
    });
  }
  return out;
}

/**
 * Every backtick + path + `:#` opener in `content` that did NOT parse as a
 * well-formed heading-section citation (see `HEADING_SECTION_MALFORMED_RE`'s
 * doc comment) -- an unterminated content-anchor quote, an unquoted third
 * segment, or a non-`.md` target. `wellFormedSpans` (from
 * `collectHeadingSectionMatches`) gates out any match that is really just
 * the successful citation seen from the outside; a well-formed citation
 * never also produces a malformed notice.
 */
function collectHeadingSectionMalformedMatches(
  content: string,
  wellFormedSpans: Array<[number, number]>,
): HeadingSectionMalformedMatch[] {
  const out: HeadingSectionMalformedMatch[] = [];
  const isWellFormed = spanTester(wellFormedSpans);
  const re = new RegExp(HEADING_SECTION_MALFORMED_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (isWellFormed(m.index)) continue;
    out.push({ index: m.index, end: m.index + m[0].length, raw: m[0] });
  }
  return out;
}

// A cont-ext atom only ever extends the *end* of a range whose start line
// was already fully checked (blank / closing-brace) when it was cited as
// its own full citation or cont-fresh atom -- re-running checkTarget here
// would re-derive that same start-line check against the identical line
// and, on a real drift, double-report it as a second finding. This checks
// only whether the (possibly inverted, possibly out-of-file) range itself
// is sound.
function checkRangeBoundOnly(
  startLine: number,
  endLine: number,
  resolvedPath: string,
): Problem | null {
  const read = readTarget(resolvedPath);
  if ("rule" in read) return read;
  const lineCount = splitLines(read.content).length;
  return checkRangeBound(startLine, endLine, lineCount);
}

function isTestFile(citedPath: string): boolean {
  return TEST_FILE_RE.test(citedPath) || PHP_TEST_FILE_RE.test(citedPath);
}

/**
 * True for a Go test target (`_test.go`, the subset of isTestFile with the
 * Go naming convention): selects the Go head/closing/straddle grammar over
 * the JS/TS describe/it one everywhere the test-file grammar is applied
 * (checkRangeBoundary, checkFullTarget's straddle call).
 */
function isGoTestFile(citedPath: string): boolean {
  return GO_TEST_FILE_RE.test(citedPath);
}

/**
 * True for a PHPUnit/Drupal test target (`*Test.php`, the part of isTestFile
 * TEST_FILE_RE does not carry because its convention is case-sensitive):
 * selects the PHP method-head/`}` grammar over the JS/TS describe/it one
 * everywhere the test-file grammar is applied (checkRangeBoundary,
 * checkFullTarget's straddle call). Mutually exclusive with isGoTestFile by
 * construction (a path cannot end in both `_test.go` and `Test.php`), which
 * is why the selection sites can test Go first and PHP second.
 */
function isPhpTestFile(citedPath: string): boolean {
  return !isGoTestFile(citedPath) && PHP_TEST_FILE_RE.test(citedPath);
}

/**
 * True when the line at `lines[lineIndex]` is a fence delimiter
 * (```` ``` ```` or `~~~`, optionally with a trailing language tag) that
 * *opens* a fenced code block, as opposed to closing one -- determined by
 * replaying the same open/close state machine `stripFencedCode`-style
 * scanners use from the top of the document, not by the line's own text
 * (a bare closing fence and an untagged opening fence are lexically
 * identical). Used by checkRangeBoundary's markdown branch: citing a
 * fenced block starting at its own opening fence line is the natural,
 * correct way to cite it, so that specific case is exempted from the
 * fence-as-drift-signal check (see there). Derived from `scanFenceLines`
 * (see there); state at `lineIndex` never depends on any line after it, so
 * scanning the whole array and reading one index back is equivalent to (and
 * replaces) the original's own up-to-`lineIndex`-only replay.
 */
function isFenceOpeningLine(lines: string[], lineIndex: number): boolean {
  return scanFenceLines(lines)[lineIndex]?.opensFence ?? false;
}

/**
 * True when `lines[endLineIndex]` is the closing delimiter that matches
 * the *opening* fence at `lines[startLineIndex]` (the caller must already
 * have confirmed the start line is a genuine opening fence, via
 * isFenceOpeningLine, before calling this) -- the first line after the opener
 * that is a valid closer of that fence under isFenceCloserLine (the same
 * fence character, at least as many of them as the opener used, nothing but
 * trailing whitespace). Used by checkRangeBoundary's markdown branch to also
 * exempt a range's END from the fence-as-drift-signal check when the range
 * legitimately cites a whole fenced code block from its own opening delimiter
 * to its own closing delimiter: the natural, correct way to cite such a block,
 * not drift, the same reasoning the start-side exception already applies.
 */
function isMatchingFenceClosingLine(
  lines: string[],
  startLineIndex: number,
  endLineIndex: number,
): boolean {
  const openRun = fenceOpenerRun((lines[startLineIndex] ?? "").trim());
  if (openRun === null) return false;
  for (let i = startLineIndex + 1; i < lines.length; i++) {
    if (isFenceCloserLine((lines[i] ?? "").trim(), openRun)) {
      return i === endLineIndex;
    }
  }
  return false;
}

/**
 * Additional block-boundary check for a short-form citation's range (see
 * the "Short-form citations" doc block below), layered on top of
 * checkTarget's existing per-start-line checks via checkShortFormTarget.
 * Deliberately scoped to short-form citations only, not wired into
 * checkTarget/checkRangeBoundOnly (the full/continuation citation paths):
 * applying it there too was tried first and rejected -- the real bundle
 * this rule was built against has legitimate full citations into test
 * files that cite a couple of arbitrary lines (e.g. two lines of a shared
 * regex definition), not a describe/it block, and flagging those as newly
 * broken would have regressed the existing 0-warning baseline. Short-form
 * citations are the demonstrated motivating case (a paragraph naming a
 * test file once, then citing several of its describe/it blocks by bare
 * range alone), so the check is scoped to exactly that mechanism.
 *
 * Test-file targets (`.test.ts`/`.spec.ts`, and their `.js`/`.mjs`
 * equivalents): the range must start on a `describe(`/`it(` head line and
 * end on a matching closing `});` line; a Go `_test.go` target gets Go's
 * own grammar instead: a `func TestXxx(`-style head (a plain test function
 * or a testify suite method `func (r *T) TestXxx(`), or an
 * `<ident>.Run(..., func(` subtest at any indent -- and a closing line
 * paired to that head kind: exactly
 * `}` once trimmed for a function head, exactly `})` once trimmed for a
 * subtest (see GO_TEST_HEAD_LINE_RE / GO_SUBTEST_HEAD_LINE_RE and
 * GO_TEST_CLOSING_LINE_RE / GO_SUBTEST_CLOSING_LINE_RE). A PHP `*Test.php`
 * target gets PHP's own grammar instead: a `function testXxx(`-style method
 * head (its optional modifiers in any order), or the `function` line of a
 * method marked `#[Test]` or `@test` whatever its name (the head is the
 * `function` line, not the attribute or docblock line above it; a
 * multi-line attribute is not followed), see isPhpTestHead, and exactly `}`
 * once trimmed as its closing line (see PHP_TEST_CLOSING_LINE_RE).
 * Severity split, by evidence
 * strength: a wrong START line is a
 * *warning* (`test-range-start-not-head`) -- the range beginning somewhere
 * other than a block head is strong drift evidence. A range whose start IS
 * correct but whose END is not the matching `});` (or `}`) is only a
 * *notice*
 * (`test-range-end-not-closing`): this also matches a deliberate partial
 * citation (citing from a block's head to partway through it), which is not
 * drift. The start is checked first and returned alone, matching
 * checkTarget's existing single-problem-per-citation pattern (never both at
 * once).
 *
 * Markdown targets: mechanical verification of "is this still the same
 * block" is far less reliable for prose than for TS/JS brace structure, so
 * this is a notice, not a warning (see this rule's own risk note on
 * markdown false positives). The range's start or end line landing on a
 * bare bracket (MD_BARE_BRACKET_RE) is always a heads-up that the boundary
 * likely drifted onto structural punctuation rather than real prose. A bare
 * code-fence delimiter (MD_FENCE_DELIM_RE) is also always a drift signal at
 * either boundary, with two exceptions carved out for the one legitimate
 * way to cite a whole fenced code block by its own delimiters: the START is
 * exempted when that line is itself a genuine *opening* fence (see
 * isFenceOpeningLine), and, only when the start already qualified for that
 * exemption, the END is exempted when it is that same fence's matching
 * *closing* delimiter (see isMatchingFenceClosingLine) -- citing a fenced
 * block from its own opening delimiter through its own closing delimiter is
 * the natural, correct way to cite it, not drift.
 */
function checkRangeBoundary(
  citedPath: string,
  startLine: number,
  endLine: number,
  lines: string[],
): Problem | null {
  if (isTestFile(citedPath)) {
    // The file kind picks the grammar: Go's `_test.go` targets are held to
    // the Go func/suite-method head and `t.Run(` subtest grammar, PHP's
    // `*Test.php` targets to the PHP method head and `}` grammar, everything
    // else (the describe/it-shaped targets TEST_FILE_RE also matches) to the
    // JS/TS one -- unchanged from before the Go and PHP grammars existed.
    const goTarget = isGoTestFile(citedPath);
    const phpTarget = isPhpTestFile(citedPath);
    const startText = lines[startLine - 1] ?? "";
    // Which Go head kind matched decides the closing line the range must end
    // on: a function (plain test function or suite method) closes on `}`, a
    // `t.Run(` subtest on `})`. Pairing the closer to the head kind is what
    // keeps a subtest ended on a plain `}` (or a function ended on `})`) a
    // drift signal rather than silently accepted. PHP has one head kind only
    // (a method), closing on `}` like a Go function.
    const startIsGoSubtest =
      goTarget && GO_SUBTEST_HEAD_LINE_RE.test(startText);
    const startIsHead = phpTarget
      ? isPhpTestHead(lines, startLine - 1)
      : goTarget
        ? startIsGoSubtest || GO_TEST_HEAD_LINE_RE.test(startText)
        : TEST_HEAD_LINE_RE.test(startText);
    if (!startIsHead) {
      return {
        rule: "test-range-start-not-head",
        message: phpTarget
          ? `range start is not a test-method head line (a "function testXxx(" method, or one marked #[Test] or @test; the head is the "function" line) ("${startText.trim()}")`
          : goTarget
            ? `range start is not a "func TestXxx(", suite-method or "<ident>.Run(..., func(" subtest head line ("${startText.trim()}")`
            : `range start is not a "describe(" or "it(" head line ("${startText.trim()}")`,
      };
    }
    const endText = lines[endLine - 1] ?? "";
    const endTrim = endText.trim();
    const endIsClosing = phpTarget
      ? PHP_TEST_CLOSING_LINE_RE.test(endTrim)
      : goTarget
        ? startIsGoSubtest
          ? GO_SUBTEST_CLOSING_LINE_RE.test(endTrim)
          : GO_TEST_CLOSING_LINE_RE.test(endTrim)
        : TEST_CLOSING_LINE_RE.test(endText);
    if (!endIsClosing) {
      return {
        rule: "test-range-end-not-closing",
        message: phpTarget
          ? `range end is not a closing "}" line ("${endTrim}")`
          : goTarget
            ? `range end is not a closing "${startIsGoSubtest ? "})" : "}"}" line ("${endTrim}")`
            : `range end is not a matching closing "});" line ("${endText.trim()}")`,
        severity: "notice",
      };
    }
    return null;
  }

  if (citedPath.toLowerCase().endsWith(".md")) {
    const startTrim = (lines[startLine - 1] ?? "").trim();
    const startIsFence = MD_FENCE_DELIM_RE.test(startTrim);
    if (
      MD_BARE_BRACKET_RE.test(startTrim) ||
      (startIsFence && !isFenceOpeningLine(lines, startLine - 1))
    ) {
      return {
        rule: "markdown-range-boundary-bracket-or-fence",
        message: `range start is a bare bracket/fence line ("${startTrim}")`,
        severity: "notice",
      };
    }
    const endTrim = (lines[endLine - 1] ?? "").trim();
    const endIsFence = MD_FENCE_DELIM_RE.test(endTrim);
    const endIsMatchingClose =
      startIsFence &&
      endIsFence &&
      isMatchingFenceClosingLine(lines, startLine - 1, endLine - 1);
    if (
      MD_BARE_BRACKET_RE.test(endTrim) ||
      (endIsFence && !endIsMatchingClose)
    ) {
      return {
        rule: "markdown-range-boundary-bracket-or-fence",
        message: `range end is a bare bracket/fence line ("${endTrim}")`,
        severity: "notice",
      };
    }
    return null;
  }

  return null;
}

/**
 * Width (in characters) of `text`'s leading run of spaces/tabs -- used by
 * `checkTestRangeStraddle` to tell a NESTED block head (indented deeper
 * than the range's own start line) apart from a SIBLING or OUTER one
 * (indented the same or shallower): citing a whole `describe` block
 * necessarily contains every `it(`/nested-`describe(` head inside its own
 * body, and those are not straddling anywhere, they are exactly what the
 * citation is about.
 */
function leadingWhitespaceWidth(text: string): number {
  return (text.match(/^[ \t]*/) ?? [""])[0].length;
}

/**
 * `test-range-straddles-block` (opt-in, warning): a FULL citation's own
 * range into a `.test.`/`.spec.` target (`.ts`, `.js`, `.mjs`) or a Go
 * `_test.go` target, see the "Anchor strictness (opt-in)" doc block above
 * for the full rule text. Checks every line of `[startLine, endLine]`
 * EXCEPT the range's own
 * first line (`startLine`
 * itself is never checked -- see that doc block for why) against
 * `isHead` (TEST_BLOCK_HEAD_RE for JS/TS test targets, GO_TEST_BLOCK_HEAD_RE
 * for `_test.go` ones, isPhpTestHead for `*Test.php` ones, selected
 * by the caller via isGoTestFile/isPhpTestFile); the first
 * hit (in document order) is reported,
 * matching this file's "one problem per citation" pattern. A block-head
 * line indented STRICTLY DEEPER than the range's own start line is a
 * NESTED block (e.g. the `it(`s inside a `describe(` the range cites in
 * full) and is skipped, not reported: a citation covering a whole block is
 * expected to contain every head line nested inside it. A block-head line
 * at the same or a shallower indent is a SIBLING or OUTER block and is
 * still reported -- this is an approximation of "which block scope is
 * this line lexically in" using indentation instead of a real AST, chosen
 * because it reproduces the AST-based reference verdict on every straddle
 * finding this rule has been measured against; a file that mixes tabs and
 * spaces, or that does not indent nested blocks at all, can defeat it.
 */
function checkTestRangeStraddle(
  startLine: number,
  endLine: number,
  lines: string[],
  isHead: (lines: string[], index: number) => boolean,
): Problem | null {
  const startIndent = leadingWhitespaceWidth(lines[startLine - 1] ?? "");
  for (let i = startLine; i <= endLine - 1 && i < lines.length; i++) {
    const text = lines[i] ?? "";
    if (!isHead(lines, i)) continue;
    if (leadingWhitespaceWidth(text) > startIndent) continue; // nested block
    return {
      rule: "test-range-straddles-block",
      message: `range straddles into another block's head at line ${i + 1} ("${text.trim()}")`,
    };
  }
  return null;
}

/**
 * A short-form citation's full check: checkTarget's existing checks
 * (unreadable-target, inverted-range, range-exceeds-file, blank-start-line,
 * closing-brace-start-line), plus, only when those all pass, the
 * test-file/markdown block-boundary check above (see checkRangeBoundary).
 * Reads the resolved target from disk exactly once (a dogfood bundle can
 * run this against the same target file a dozen-plus times for one
 * compound short-form list) and reuses the same `lines` array for both
 * checks, instead of checkTarget and checkRangeBoundary each reading and
 * re-splitting it independently.
 */
function checkShortFormTarget(
  citedPath: string,
  startLine: number,
  endLine: number,
  resolvedPath: string,
): Problem | null {
  const read = readTarget(resolvedPath);
  if ("rule" in read) return read;
  const lines = splitLines(read.content);
  const base = checkTargetLines(citedPath, startLine, endLine, lines);
  if (base) return base;
  return checkRangeBoundary(citedPath, startLine, endLine, lines);
}

/**
 * Collects every continuation-citation atom (see the "Continuation
 * citations" doc block above) in `content`, sorted by document position.
 *
 * Each atom is tagged with a role:
 *   - "cont-fresh": establishes a new start line (optionally with its own
 *     embedded end, e.g. `` `:75-78` ``), checked the same way as a full
 *     citation's start (blank / closing-brace / range-exceeds).
 *   - "cont-ext": purely extends the *end* of whatever start line came
 *     immediately before it (a `` -`M` `` / `` –`M` `` tail, or a
 *     `` `:M` `` directly preceded by a `-`/`–`). Ending a range on a
 *     closing brace is completely normal, so an extension is checked ONLY
 *     for the range-bound checks (inverted-range, range-exceeds-file),
 *     never blank/closing-brace.
 * A colon-form match (`` `:N` ``) is "cont-ext" exactly when the nearest
 * non-whitespace character before its opening backtick is `-` or `–`;
 * otherwise it is "cont-fresh". Dash-form (`` -`M` ``/`` –`M` ``) is
 * always "cont-ext" by construction. Paren-form (`` (`N`) ``) is always
 * "cont-fresh".
 */
function collectContinuationAtoms(content: string): Atom[] {
  const atoms: Atom[] = [];

  const colonRe = new RegExp(CONT_COLON_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = colonRe.exec(content)) !== null) {
    const before = content.slice(0, m.index).trimEnd();
    if (/[-–]$/.test(before)) {
      atoms.push({
        kind: "cont-ext",
        index: m.index,
        value: m[2] ? Number(m[2]) : Number(m[1]),
        raw: m[0],
      });
    } else {
      atoms.push({
        kind: "cont-fresh",
        index: m.index,
        startLine: Number(m[1]),
        endLine: m[2] ? Number(m[2]) : null,
        raw: m[0],
      });
    }
  }

  const dashRe = new RegExp(CONT_DASH_RE.source, "g");
  while ((m = dashRe.exec(content)) !== null) {
    atoms.push({
      kind: "cont-ext",
      index: m.index,
      value: Number(m[1]),
      raw: m[0],
    });
  }

  const parenRe = new RegExp(CONT_PAREN_RE.source, "g");
  while ((m = parenRe.exec(content)) !== null) {
    atoms.push({
      kind: "cont-fresh",
      index: m.index,
      startLine: Number(m[1]),
      endLine: null,
      raw: m[0],
    });
  }

  return atoms;
}

/**
 * Every `extension-unrecognised` notice candidate in `content`, in document
 * order: the directory-qualified forms, the directory-less RANGE/ANCHORED
 * forms (with the `host:port` and HOSTNAME_TLD refusals), and the
 * malformed-anchor companions, gated against double-reporting a span a
 * well-formed scan already claimed -- all three regexes' shared filters
 * (recognised extension, digits-only extension) applied here so the
 * `RECOGNISED_EXTS` complement holds for every one of them. Collected once
 * per doc so the same list both feeds the atom loop (as governor-reset
 * points, see the "unrecognised" Atom variant) and drives the notice
 * emission in scanDoc, rather than the regexes being re-scanned twice with
 * a chance to drift.
 * The two directory-less refusals are still COLLECTED, with `notice:
 * false`: the bare single number (`foo.sh:12`, the `host:port` shape) and
 * the unanchored HOSTNAME_TLD range (`example.com:80-90`) stay silent
 * exactly as before -- no notice is ever emitted for them -- but they are
 * still backticked tokens the author wrote where a citation could go, so
 * they reset the continuation governor like every recognised or
 * noticed citation does: a continuation written after one of them is not
 * attributed to whatever file was cited before it. Only `notice: true`
 * spans are emitted as findings.
 */
function collectUnrecognisedExtMatches(content: string): Array<{
  index: number;
  end: number;
  label: string;
  ext: string;
  notice: boolean;
}> {
  const out: Array<{
    index: number;
    end: number;
    label: string;
    ext: string;
    notice: boolean;
  }> = [];
  const wellFormedSpans: Array<[number, number]> = [];
  for (const spec of [
    { re: UNRECOGNISED_EXT_CITATION_RE, dirless: false },
    { re: UNRECOGNISED_EXT_DIRLESS_RE, dirless: true },
  ]) {
    const re = new RegExp(spec.re.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const ext = m[2];
      if (RECOGNISED_EXTS.has(ext)) continue;
      if (!HAS_LETTER_RE.test(ext)) continue;
      let notice = true;
      if (spec.dirless) {
        const hasAnchor = m[5] !== undefined;
        // The two refusals: silent (no notice) but still a governor
        // reset -- a continuation after `foo.sh:12` or `example.com:80-90`
        // must not be attributed to the file cited before them either.
        if (m[4] === undefined && !hasAnchor)
          notice = false; // bare `foo.sh:12`: the host:port shape
        else if (!hasAnchor && HOSTNAME_TLD_RE.test(ext)) notice = false; // `example.com:80-90`
      }
      if (notice) {
        wellFormedSpans.push([m.index, m.index + m[0].length]);
      }
      out.push({
        index: m.index,
        end: m.index + m[0].length,
        // The label, like heading-section-malformed's, drops the
        // delimiting backticks the match itself carries.
        label: m[0].slice(1, -1),
        ext,
        notice,
      });
    }
  }
  const malformedRe = new RegExp(
    UNRECOGNISED_EXT_MALFORMED_ANCHOR_RE.source,
    "g",
  );
  const isWellFormed = spanTester(wellFormedSpans);
  let mm: RegExpExecArray | null;
  while ((mm = malformedRe.exec(content)) !== null) {
    if (isWellFormed(mm.index)) continue;
    const ext = mm[2];
    if (RECOGNISED_EXTS.has(ext)) continue;
    if (!HAS_LETTER_RE.test(ext)) continue;
    out.push({
      index: mm.index,
      end: mm.index + mm[0].length,
      label: mm[0].slice(1, -1),
      ext,
      notice: true,
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * Short-form citations. A BARE (no surrounding backtick) colon-range
 * `:N-M`, distinct from the backtick continuations above. Unlike a
 * continuation, which chains off `governing` -- the nearest PRECEDING
 * citation anywhere earlier in the doc, reset only on failure/ambiguity/
 * skip -- a short-form citation only ever binds to the last FULL
 * `path:N[-M]` citation named earlier in THE SAME PARAGRAPH (a paragraph
 * boundary is a blank -- empty or whitespace-only -- line): once a
 * candidate clears the serial-connective gate below, it binds
 * unconditionally to that target, with no further check on the two
 * ranges' relationship. A gate-cleared candidate with no full citation
 * earlier in its own paragraph is reported unresolved
 * (`short-form-unbound`, a NOTICE, not a warning), never silently skipped:
 * unlike a continuation right after a rejected/ambiguous citation (which
 * has a real reason to skip -- that citation's resolution is known
 * unusable), a short-form's paragraph simply never named a usable target,
 * itself worth flagging. A candidate the gate rejects is not collected at
 * all -- it produces no finding of any kind, not even short-form-unbound.
 *
 * Range only, no bare single number (`:5`): every real short-form citation
 * found while building this rule was a range (`:580-588`), and a bare
 * single number is far too likely to be an unrelated enumeration marker
 * (this rule's own dogfood target, docs/okf-archive/log.md, uses exactly that
 * numbered-list convention throughout) to detect mechanically without a
 * large false-positive cost.
 *
 * Only the colon form (`:N-M`) is collected. A bare parenthesized range
 * `(N-M)` is NOT collected at all, deliberately: three earlier rounds each
 * tried to separate a real short-form citation from ordinary prose that
 * merely contains an N-M-shaped number pair ("the window (2026-2027)",
 * "follow steps (2-4)", "three engineers (1-3)") by deciding from the
 * range's VALUES -- an inverted-pair check, a span cap plus a year/port
 * plausibility gate, then a containment-or-adjacency check against the
 * paragraph's last full citation -- and all three were eventually defeated
 * by the same class of false positive, because every real paren-form
 * citation this rule was ever built against had the identical shape
 * `<English word> (N-M)` as ordinary prose. There is no lexical signal
 * that separates them; dropping paren-form collection measured zero cost
 * against this rule's own dogfood corpus (39 findings / 17 warnings / 22
 * notices, unchanged with and without it -- see the CHANGELOG). The colon
 * form does not have this problem: prose essentially never writes a bare
 * `:N-M` outside a citation-adjacent context, and the serial-connective
 * gate below narrows it further.
 *
 * Serial-connective gate. A colon-form candidate is collected ONLY when
 * the nearest preceding non-whitespace text, after trimming whitespace, is
 * one of the characters `,`, `;`, `(`, or ends in the word `and` or `or`
 * -- the shape a short-form citation takes in a serial list of sub-ranges
 * ("the `TODO` cells, :72-74 (the ...), and :92-97 (the ...)", "review
 * finding L1 (:1170-1227, ...)"). Measured over the 137 markdown files in
 * this repo: 37 whitespace-or-punctuation-preceded bare `:N-M` occurrences,
 * 29 of them serial-connective-preceded, and all 29 are genuine citations
 * (13 preceded by `(`, 12 by a comma, 4 by `and`) -- the comma is
 * load-bearing at 12 of 29, so the gate is not narrowed to `(` and `and`
 * only. The 8 non-serial occurrences this gate correctly excludes are this
 * package's own README quoting false-positive examples, this rule's own
 * test fixture, and docs/okf-archive/log.md's "old :93-94 -> new :150-151" delta
 * narration (a reserved file, already skipped regardless -- see below). A
 * candidate this gate rejects is dropped before any binding is attempted:
 * it is not a citation, and produces nothing at all, not even
 * short-form-unbound. See isSerialConnectivePreceded for the exact check.
 *
 * A candidate is excluded from even being considered against the gate when:
 *   - its `:` falls inside an already-matched full citation's own span
 *     (the tail of a real `path:N-M` citation, not a new short form), a
 *     fenced or indented code block, an inline code span, or a Markdown
 *     table row (see computeExcludedSpans) -- a bare numeric range inside
 *     any of these is virtually never a citation
 *   - the character immediately before or after the match is a backtick
 *     (the backtick continuation forms above already own that syntax)
 *
 * A resolved short-form citation is checked via checkShortFormTarget (see
 * above): checkTarget's existing checks, plus the test-file/Markdown
 * block-boundary check (see checkRangeBoundary).
 *
 * Documented residual (not fixed): a prose shape where the serial
 * connective happens to precede a bare range that is still not a real
 * citation -- e.g. "the exposed ports, :80-443, stayed open" -- still
 * binds to the paragraph's last full citation and can produce a false
 * warning. This was not observed anywhere in the 137-file corpus this
 * gate was measured against; see the CHANGELOG.
 */
type ShortFormMatch = {
  index: number;
  startLine: number;
  endLine: number;
  // Digit counts as written, so the resolved-citation sink can locate the
  // two numbers after the `:` even with leading zeros.
  startLength: number;
  endLength: number;
};

/**
 * True when the nearest non-whitespace text before `matchIndex` in
 * `content` is a serial connective: the single character `,`, `;`, or `(`,
 * or the word `and`/`or` (case-insensitive, word-boundary-matched so it
 * does not fire on the tail of a longer word like "brand"). See the
 * "Short-form citations" doc block above for why this is the gate.
 */
function isSerialConnectivePreceded(
  content: string,
  matchIndex: number,
): boolean {
  const before = content.slice(0, matchIndex).trimEnd();
  if (before === "") return false;
  const lastChar = before[before.length - 1];
  if (lastChar === "," || lastChar === ";" || lastChar === "(") return true;
  return /\b(?:and|or)$/i.test(before);
}

function collectShortFormMatches(
  content: string,
  excludedSpans: Array<[number, number]>,
): ShortFormMatch[] {
  const out: ShortFormMatch[] = [];
  const isExcluded = spanTester(excludedSpans);

  const colonRe = new RegExp(SHORT_FORM_COLON_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = colonRe.exec(content)) !== null) {
    if (isExcluded(m.index)) continue;
    if (content[m.index - 1] === "`") continue;
    if (content[m.index + m[0].length] === "`") continue;
    if (!isSerialConnectivePreceded(content, m.index)) continue;
    const startLine = Number(m[1]);
    const endLine = Number(m[2]);
    out.push({
      index: m.index,
      startLine,
      endLine,
      startLength: m[1].length,
      endLength: m[2].length,
    });
  }

  return out.sort((a, b) => a.index - b.index);
}

/**
 * Char spans of every fenced code block in `content` (```` ``` ```` or
 * `~~~`, optionally with a trailing language tag), each span running from
 * the start of the opening fence line to the end of the closing fence line
 * inclusive. An unterminated fence (no matching close before end of doc) is
 * treated as running to the end of the content -- conservative, since an
 * unterminated fence is itself a doc problem outside this rule's scope, not
 * a reason to scan its contents for short-form citations. Derived from
 * `scanFenceLines` (see there): per-line fenced/opens/closes state is
 * converted to char-offset spans by tracking each line's `[start, end)`
 * offset in `content` alongside it.
 *
 * Exported (with computeIndentedCodeSpans and computeTableRowSpans below)
 * so `prose-line-references` can build its OWN excluded-span set for file
 * mentions that leaves out computeInlineCodeSpans -- a bare backtick-
 * wrapped filename (`` `src/cli.ts` ``) is the normal, encouraged way to
 * write a file mention in prose, unlike a short-form bare number, so it
 * must NOT be excluded from mention detection the way it is excluded from
 * short-form citation matching here.
 */
export function computeFencedSpans(content: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const lines = content.split("\n");
  const states = scanFenceLines(lines);
  let offset = 0;
  let spanStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const lineEnd = offset + lines[i].length;
    if (states[i].opensFence) spanStart = offset;
    if (states[i].closesFence && spanStart >= 0) {
      spans.push([spanStart, lineEnd]);
      spanStart = -1;
    }
    offset = lineEnd + 1; // +1 for the newline joining this line to the next
  }
  if (spanStart >= 0) {
    spans.push([spanStart, content.length]);
  }
  return spans;
}

/**
 * Char spans of every CommonMark-style indented code block in `content`: a
 * maximal run of consecutive non-blank lines, each indented by at least
 * four spaces or a leading tab, whose first line is preceded by a blank
 * line or the start of the document (an indented code block cannot
 * interrupt a paragraph). A blank line inside the run does not itself end
 * it, matching CommonMark. Simplified relative to the full CommonMark
 * spec (no list-item-context awareness); adequate for this mechanical,
 * warn-only rule.
 */
export function computeIndentedCodeSpans(
  content: string,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const lines = content.split("\n");
  let offset = 0;
  let blockStart = -1;
  let blockEnd = -1;
  let prevBlank = true;
  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    const isBlank = line.trim() === "";
    const isIndented = /^( {4,}|\t)/.test(line);
    if (!isBlank && isIndented && (blockStart !== -1 || prevBlank)) {
      if (blockStart === -1) blockStart = lineStart;
      blockEnd = lineEnd;
    } else if (isBlank && blockStart !== -1) {
      // blank line inside an open block: keep it open, don't extend blockEnd
    } else if (!isBlank) {
      if (blockStart !== -1) spans.push([blockStart, blockEnd]);
      blockStart = -1;
      blockEnd = -1;
    }
    prevBlank = isBlank;
    offset = lineEnd + 1;
  }
  if (blockStart !== -1) spans.push([blockStart, blockEnd]);
  return spans;
}

/**
 * Char spans of every inline code span in `content` (`` `...` ``, or a
 * longer run of backticks as the delimiter). This is a superset of the
 * narrower "immediately adjacent to a backtick" guard already applied in
 * collectShortFormMatches: that guard only rejects a match directly
 * touching a backtick, so a short form embedded further inside a longer
 * inline code span (e.g. `` `ports (1-3)` ``) was previously matched and
 * bound; this closes that gap.
 *
 * Confined to a single line (the pairing regex excludes `\n`): CommonMark
 * inline code spans cannot themselves span multiple lines in the sense
 * this rule cares about, but more importantly, an unmatched backtick run
 * (a typo, or a literal backtick in prose) previously paired greedily with
 * the *next* backtick run anywhere later in the whole document, silently
 * treating everything in between -- potentially several unrelated
 * sentences and any short-form citation among them -- as one giant inline
 * code span. Confining the match to a single line means a backtick run
 * with no partner on the same line produces no span at all, instead of
 * reaching across a newline for one.
 */
function computeInlineCodeSpans(content: string): Array<[number, number]> {
  // The spans of a global /(`+)[^`\n]*?\1/ loop, in one pass over the
  // backtick runs: the pattern rescans a long run once per shorter opener.
  const spans: Array<[number, number]> = [];
  const runs = [...content.matchAll(/`+/g)];
  // Backticks of the current run already taken by the previous span.
  let taken = 0;
  for (let i = 0; i < runs.length;) {
    const start = runs[i].index + taken;
    const length = runs[i][0].length - taken;
    const next = runs[i + 1];
    if (
      length > 0 &&
      next !== undefined &&
      next[0].length >= length &&
      !content.slice(start + length, next.index).includes("\n")
    ) {
      // The whole rest of the run opens, the next run on the line closes it.
      spans.push([start, next.index + length]);
      taken = length;
      i++;
    } else if (length >= 2) {
      // Otherwise the run closes on itself, half opening and half closing.
      const used = length - (length % 2);
      spans.push([start, start + used]);
      taken += used;
    } else {
      taken = 0;
      i++;
    }
  }
  return spans;
}

/**
 * Char spans of every Markdown table row in `content`: a line whose
 * trimmed form starts and ends with `|`. Decision (documented in
 * docs/citations.md): a short-form citation inside a table cell is never
 * recognised, the same way one inside a code span is not -- excluded here rather than
 * left to the plausibility gate, since a table cell's content is prose-like
 * and can otherwise carry a range shape the gate would not reject (e.g.
 * `| col (5-9) |`).
 */
export function computeTableRowSpans(content: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const lines = content.split("\n");
  let offset = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.startsWith("|") &&
      trimmed.endsWith("|") &&
      trimmed.length > 1
    ) {
      spans.push([offset, offset + line.length]);
    }
    offset += line.length + 1;
  }
  return spans;
}

/**
 * All char spans short-form matching must never fire inside: fenced code,
 * indented code, inline code spans, and Markdown table rows. Computed once
 * per doc and combined with fullSpans (see scanDoc) into the one list
 * collectShortFormMatches tests each match against -- the same mechanism a
 * full citation's own span already uses, not a second one.
 *
 * Exported so `prose-line-references` excludes the identical set of spans
 * from its own extraction (a code-fenced or inline-code "line N" is a code
 * example, not a live prose reference), rather than maintaining a second,
 * possibly-drifting copy of "what counts as excluded prose".
 */
export function computeExcludedSpans(content: string): Array<[number, number]> {
  return [
    ...computeFencedSpans(content),
    ...computeIndentedCodeSpans(content),
    ...computeInlineCodeSpans(content),
    ...computeTableRowSpans(content),
  ];
}

/**
 * Paragraph-start offsets in `content`, ascending, always including 0. A
 * paragraph boundary is a blank (empty or whitespace-only) line.
 *
 * Exported (with paragraphStartFor below) so `prose-line-references` binds
 * against the same notion of "paragraph" this rule already uses for
 * short-form citation binding, instead of a second, possibly-inconsistent
 * definition.
 */
export function computeParagraphStarts(content: string): number[] {
  const starts = [0];
  const re = /\n[ \t]*\n+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    starts.push(m.index + m[0].length);
  }
  return starts;
}

/** The start offset of the paragraph containing `index` (see computeParagraphStarts). */
export function paragraphStartFor(starts: number[], index: number): number {
  const at = countBelow(starts, (start) => start, index + 1) - 1;
  return starts[at] ?? starts[0];
}

/** A full citation named in a paragraph, for short-form binding. */
type NamedFullCitation = {
  index: number;
  citedPath: string;
  // Carried so a bound short-form citation can also be checked by
  // `anchor-required-continuation` (see `pushAnchorRequiredContinuation`
  // above), which needs the naming full citation's own path AND range to
  // describe "the governing citation" in its message.
  startLine: number;
  endLine: number | null;
};

/**
 * The nearest full citation strictly before `beforeIndex` and at or after
 * `paragraphStart` -- "the last target document named earlier in the same
 * paragraph" -- or null when none exists.
 */
function findLastNamedTargetInParagraph(
  fullAtoms: NamedFullCitation[],
  paragraphStart: number,
  beforeIndex: number,
): NamedFullCitation | null {
  const at = countBelow(fullAtoms, (a) => a.index, beforeIndex) - 1;
  const nearest = fullAtoms[at];
  return nearest && nearest.index >= paragraphStart ? nearest : null;
}

function pushDrift(
  findings: Finding[],
  file: string,
  citation: string,
  rule: string,
  message: string,
  resolvedTo?: string,
  severity: "warning" | "notice" = "warning",
): void {
  findings.push({
    ruleId: RULE_ID,
    severity,
    file,
    message: `\`${citation}\`: ${message} [${rule}]`,
    ...(resolvedTo ? { detail: `resolvedTo: ${resolvedTo}` } : {}),
  });
}

function pushOutside(
  findings: Finding[],
  file: string,
  citation: string,
  citedPath: string,
): void {
  pushDrift(
    findings,
    file,
    citation,
    "target-outside-repository",
    `${citedPath} leaves the repository, not checked`,
  );
}
function pushAmbiguous(
  findings: Finding[],
  file: string,
  citation: string,
  candidates: string[],
): void {
  findings.push({
    ruleId: RULE_ID,
    severity: "notice",
    file,
    message: `\`${citation}\`: ambiguous target, not evaluated [unresolved-ambiguous]`,
    detail: `candidates: ${candidates.join(", ")}`,
  });
}

function pushUnreadable(
  findings: Finding[],
  oversized: OversizedTarget[],
  file: string,
  citation: string,
  resolvedTo: string,
  problem: Problem,
): void {
  const code = problem.code ?? "UNKNOWN";
  if (code === FILE_TOO_LARGE_CODE) {
    // A target over the file size limit is not this rule's to judge: it goes
    // to the one place that reports every unread target (see
    // `OversizedTarget`), as an error.
    oversized.push({
      doc: file,
      target: resolvedTo.split(path.sep).join("/"),
      size: problem.size ?? 0,
      limit: problem.limit ?? 0,
    });
    return;
  }
  findings.push({
    ruleId: RULE_ID,
    severity: "notice",
    file,
    message: `\`${citation}\`: target file exists but could not be read [unreadable-target]`,
    detail: `resolvedTo: ${resolvedTo}, errorCode: ${code}`,
  });
}

/**
 * `anchor-required-continuation` (opt-in, `--require-anchors`, warning):
 * see the "Anchor strictness (opt-in)" doc block above. A continuation
 * atom (cont-fresh or cont-ext, any of the three backtick forms, or a
 * paragraph-bound short-form `:N-M`) is structurally anchor-less by
 * construction -- see the "Continuation citations" doc block -- so
 * unlike `anchor-required` there is no "already carries one" escape: this
 * fires once its governing citation resolved in-repo, REGARDLESS of
 * whether that governing full citation itself carries an anchor (an
 * anchor on the full citation does not extend to a later continuation of
 * it). Exemptions mirror `anchor-required`'s exactly: the caller already
 * folds the reserved-citing-doc carve-out into `requireAnchorsForDoc`
 * (undefined for a reserved doc), and `requireAnchors.allow` is matched
 * here against `governing.citedPath` -- the path the continuation is
 * chained to, since a continuation carries no path of its own to match
 * against.
 */
function pushAnchorRequiredContinuation(
  findings: Finding[],
  file: string,
  citation: string,
  raw: string,
  governing: {
    citedPath: string;
    resolvedPath: string;
    startLine: number;
    endLine: number | null;
  },
  requireAnchorsForDoc: RequireAnchorsOptions | undefined,
  root: string,
): void {
  if (
    !requireAnchorsForDoc ||
    matchesAllowPattern(governing.citedPath, requireAnchorsForDoc.allow)
  ) {
    return;
  }
  const governingRange = `${governing.citedPath}:${governing.startLine}${governing.endLine ? "-" + governing.endLine : ""}`;
  // "chained to" rather than "extends": for a cont-ext that itself chains
  // off an earlier cont-fresh (not the original full citation), the range
  // it literally extends is the cont-fresh's own range, not `governing`'s
  // -- `governing` (see the loop above) always carries the ORIGINAL full
  // citation's own startLine/endLine, unchanged across intervening
  // cont-fresh atoms. Naming it "the governing citation" is honest for
  // every caller (cont-ext, cont-fresh, and the short-form call site
  // below) without having to thread the true immediate antecedent range
  // through here.
  pushDrift(
    findings,
    file,
    citation,
    "anchor-required-continuation",
    `continuation ${raw} is chained to the governing citation \`${governingRange}\`; a continuation cannot carry its own #anchor, lift it into a full \`path:N-M#anchor\` citation (--require-anchors is on)`,
    path.relative(root, governing.resolvedPath),
  );
}

/**
 * True when a `CITATION_RE` match at `matchIndex` is the phantom tail of a
 * filename hard-wrapped across a line break (see the "Hard-wrapped prose"
 * doc block above): the match starts at column 0 of its line, optionally
 * after only whitespace or a list/quote marker, and the previous line ends
 * with `-` or `–`.
 */
function isWrappedPathContinuation(
  content: string,
  matchIndex: number,
): boolean {
  // Walk back over the marker characters only, rather than searching for the
  // line start first: on a long line that search repeats for every match.
  let lineStart = matchIndex;
  while (
    lineStart > 0 &&
    content[lineStart - 1] !== "\n" &&
    /[\s>*.\d-]/.test(content[lineStart - 1])
  ) {
    lineStart--;
  }
  // Start of the doc (no previous line to have wrapped from), or text before
  // the match on its own line.
  if (lineStart === 0 || content[lineStart - 1] !== "\n") return false;
  const prevLineEnd = lineStart - 1; // index of the newline just before lineStart
  const prevLineStart = content.lastIndexOf("\n", prevLineEnd - 1) + 1;
  const prevLine = content.slice(prevLineStart, prevLineEnd);
  return /[-–]$/.test(prevLine);
}

/**
 * Raw text following a malformed anchor's `#` (see `anchor-malformed` in
 * the atom-processing loop below), used only to make that finding's message
 * concrete -- bounded so it reports roughly what was actually typed as the
 * failed anchor attempt, not an unrelated run of later prose:
 *   - a quoted-anchor attempt (the character right after `#` is `"`) stops
 *     at the next `"` on the same line (the closing quote the author
 *     presumably meant, embedded backticks and all -- that quote is exactly
 *     what makes this a *quoted* anchor attempt rather than a heading one),
 *     or at the end of the line when no such quote exists on it (matches
 *     `CITATION_RE`'s own string alternative, which cannot cross a
 *     newline either);
 *   - any other character after `#` is a heading-anchor attempt, which
 *     stops at the first whitespace (a heading anchor token, like
 *     `CITATION_RE`'s own heading alternative, never contains whitespace)
 *     or the end of the line, whichever comes first;
 *   - either way, capped at `MAX_RAW_LEN` characters so a heading-form
 *     attempt with no whitespace at all before the line ends (or a
 *     pathological single long line) cannot make the message unbounded.
 */
const MAX_MALFORMED_ANCHOR_RAW_LEN = 60;
function extractMalformedAnchorRaw(content: string, hashIndex: number): string {
  // Only what the cap lets through is looked at: the line may be far longer.
  const from = hashIndex + 1;
  const capped = content.slice(from, from + MAX_MALFORMED_ANCHOR_RAW_LEN);
  const nl = capped.indexOf("\n");
  const line = nl === -1 ? capped : capped.slice(0, nl);

  let end: number;
  if (line.startsWith('"')) {
    const q = line.indexOf('"', 1);
    end = q !== -1 ? q + 1 : line.length;
  } else {
    const ws = line.search(/\s/);
    end = ws === -1 ? line.length : ws;
  }
  return line.slice(0, end);
}

function scanDoc(
  cache: BasenameCache,
  root: string,
  bundleDir: string,
  doc: BundleDoc,
  oversized: OversizedTarget[],
  requireAnchors?: RequireAnchorsOptions,
  specVersion?: SpecVersion,
  sink?: ResolvedCitation[],
): Finding[] {
  const findings: Finding[] = [];
  const content = doc.raw;
  const sources = getValidSources(doc.frontmatter.parsed) ?? [];
  const docAbsPath = path.join(bundleDir, doc.relPath);
  // The four `--require-anchors` opt-in checks (anchor-required,
  // anchor-not-on-last-line, anchor-not-unique-in-range,
  // test-range-straddles-block) are all exempt for a reserved citing doc
  // (index.md/log.md, see doc.isReserved), the same carve-out this rule
  // already gives reserved docs for short-form matching: an append-only
  // narrative journal routinely narrates historical line-number deltas as
  // prose about the past, not live citations against current content.
  // Threaded as `undefined` here (rather than a second boolean everywhere
  // `requireAnchors` is read) so every opt-in check downstream stays gated
  // on the exact same "is this option object present" test it already
  // uses for the non-reserved case.
  const requireAnchorsForDoc = doc.isReserved ? undefined : requireAnchors;

  // Step 5 scope. log.md is append-at-top, so a full path in a newer entry
  // is "earlier in the doc" than every older entry and would re-resolve
  // their bare-basename citations across entries; for log.md only, step 5
  // therefore scans from the start of the entry containing the citation
  // (see findLogEntryScopeStart). The continuation `governing` state below
  // records the same scope start. Every other doc keeps the whole-doc scan.
  const entryStarts = doc.basename === "log.md" ? logEntryStarts(content) : [];
  const priorScopeStartFor = (index: number): number =>
    findLogEntryScopeStart(entryStarts, index);

  // Heading-section citations (well-formed and malformed) are collected up
  // front so their char spans can gate the `CITATION_RE` scan below: a
  // `CITATION_RE` match landing inside a heading-section citation's own
  // quoted content anchor (e.g. `` `x.md:#2.0.0#"see other.md:12 now"` ``)
  // is not a second, independent citation -- it is text the heading-section
  // citation already owns. Reused again lower down for the heading-section
  // findings themselves, rather than re-scanning by regex a second time.
  const headingSectionMatches = collectHeadingSectionMatches(content);
  const headingSectionSpans: Array<[number, number]> =
    headingSectionMatches.map((hs) => [hs.index, hs.end]);
  const headingSectionMalformedMatches = collectHeadingSectionMalformedMatches(
    content,
    headingSectionSpans,
  );
  for (const hm of headingSectionMalformedMatches) {
    headingSectionSpans.push([hm.index, hm.end]);
  }

  // Unrecognised-extension citations are collected up front so their
  // document positions can join the atom loop below: each one RESETS the
  // continuation governor, the same way a failed/skipped/ambiguous
  // citation already does -- a continuation written right after a citation
  // this rule refused to check must not be attributed to whatever
  // recognised file was cited before it. The same list drives the
  // `extension-unrecognised` notice emission further down; the two silent
  // directory-less refusals are in it with `notice: false`, resetting the
  // governor without producing a finding.
  const unrecognisedMatches = collectUnrecognisedExtMatches(content);

  const fullAtoms: Atom[] = [];
  // Char spans of every matched full citation, used to keep short-form
  // matching (see collectShortFormMatches) from re-matching the tail of a
  // real `path:N-M` citation as a bare short form.
  const fullSpans: Array<[number, number]> = [];
  const isInHeadingSection = spanTester(headingSectionSpans);
  for (const m of pathMatches(CITATION_RE, content)) {
    if (isWrappedPathContinuation(content, m.index)) continue;
    if (isInHeadingSection(m.index)) continue;
    const matchEnd = m.index + m[0].length;
    // anchor-malformed detection (see the atom-processing loop below for
    // where the finding is actually pushed): a `#` immediately follows the
    // range but group 4 (the anchor) did not match -- unbalanced quotes, a
    // backtick inside a quoted anchor, or nothing at all after the `#`
    // (e.g. `path:N-M#` at end of line). Computed here, at match time,
    // because it needs `content`/`matchEnd`; carried on the atom rather
    // than pushed immediately so the citation's out-of-scope/resolution
    // posture (path-traversal-rejected, skip, missing-file, ambiguous) can
    // gate it exactly the same way every other check on this atom already
    // is -- an out-of-scope or unresolved citation gets none of those
    // checks either.
    const malformedAnchorRaw =
      m[4] === undefined && content[matchEnd] === "#"
        ? extractMalformedAnchorRaw(content, matchEnd)
        : null;
    fullAtoms.push({
      kind: "full",
      index: m.index,
      citedPath: m[1],
      startLine: Number(m[2]),
      endLine: m[3] ? Number(m[3]) : null,
      anchor: parseAnchor(m[4]),
      lineSpans: {
        start: { offset: m.index + m[1].length + 1, length: m[2].length },
        end: m[3]
          ? {
              offset: m.index + m[1].length + 1 + m[2].length + 1,
              length: m[3].length,
            }
          : null,
      },
      malformedAnchorRaw,
    });
    fullSpans.push([m.index, matchEnd]);
  }

  const atoms = [
    ...fullAtoms,
    ...collectContinuationAtoms(content),
    ...unrecognisedMatches.map((u): Atom => ({
      kind: "unrecognised",
      index: u.index,
      raw: u.label,
    })),
  ].sort((a, b) => a.index - b.index);

  // `governing`: nearest preceding citation (full or continuation) that
  // resolved to a real file; see the "Continuation citations" doc block
  // above for the reset rules. Carries the ORIGINAL full citation's own
  // startLine/endLine (not the extended range a later cont-ext might grow
  // into) so `anchor-required-continuation` (see `pushAnchorRequiredContinuation`
  // above) can name "the governing citation" the same way it was actually
  // written. `lastStartLine`: the start line a "cont-ext" atom extends into
  // a range; tracks the most recent full or cont-fresh atom's own
  // startLine, scoped together with `governing`. `governingScopeStart`: the
  // entry start `governing` was set in (see findLogEntryScopeStart), used
  // for log.md only to drop a governing citation that lives in a different
  // entry than the continuation being looked at.
  let governing: {
    citedPath: string;
    resolvedPath: string;
    startLine: number;
    endLine: number | null;
  } | null = null;
  let lastStartLine: number | null = null;
  let governingScopeStart: number | null = null;

  for (const atom of atoms) {
    // Continuation scope (log.md only, the same entry boundary as step 5
    // above): a `governing` set in a different entry than this atom does not
    // govern it; reset, and let the "no governing citation" checks below
    // skip this atom exactly like a continuation at the very start of a doc.
    // Every other doc keeps the document-wide chain.
    if (
      doc.basename === "log.md" &&
      governing !== null &&
      priorScopeStartFor(atom.index) !== governingScopeStart
    ) {
      governing = null;
      lastStartLine = null;
      governingScopeStart = null;
    }

    // An `extension-unrecognised` citation is a governor reset, not an
    // atom to check (its notice, for `notice: true` entries, is pushed
    // from `unrecognisedMatches` after the loop; the two silent
    // directory-less refusals reset here and emit nothing): a continuation
    // written after it must not be attributed to
    // the last RECOGNISED citation, which may name an entirely different
    // file -- checking `:99` against it would report drift the doc never
    // claimed. Same posture as a failed/ambiguous/out-of-scope citation
    // above; the notice itself says the citation is not checked.
    if (atom.kind === "unrecognised") {
      governing = null;
      lastStartLine = null;
      governingScopeStart = null;
      continue;
    }

    if (atom.kind === "cont-ext") {
      if (!governing || lastStartLine === null) continue; // nothing to extend
      const citation = `${governing.citedPath}:${lastStartLine}-${atom.value} (continuation)`;
      const valueSpan = digitSpans(atom.index, atom.raw).at(-1) ?? null;
      sink?.push({
        docRelPath: doc.relPath,
        kind: "extension",
        label: citation,
        resolvedPath: governing.resolvedPath,
        startLine: lastStartLine,
        endLine: atom.value,
        startSpan: null,
        endSpan: valueSpan,
      });
      pushAnchorRequiredContinuation(
        findings,
        doc.relPath,
        citation,
        atom.raw,
        governing,
        requireAnchorsForDoc,
        root,
      );
      const problem = checkRangeBoundOnly(
        lastStartLine,
        atom.value,
        governing.resolvedPath,
      );
      if (problem?.rule === "unreadable-target") {
        pushUnreadable(
          findings,
          oversized,
          doc.relPath,
          citation,
          path.relative(root, governing.resolvedPath),
          problem,
        );
      } else if (problem) {
        pushDrift(
          findings,
          doc.relPath,
          citation,
          problem.rule,
          problem.message,
          path.relative(root, governing.resolvedPath),
        );
      }
      continue; // governing and lastStartLine both carry over unchanged
    }

    if (atom.kind === "cont-fresh") {
      if (!governing) continue; // nothing to validate a bare continuation against
      const { startLine, endLine } = atom;
      const citation = `${governing.citedPath}:${startLine}${endLine ? "-" + endLine : ""} (continuation)`;
      const spans = digitSpans(atom.index, atom.raw);
      sink?.push({
        docRelPath: doc.relPath,
        kind: "continuation",
        label: citation,
        resolvedPath: governing.resolvedPath,
        startLine,
        endLine: endLine ?? startLine,
        startSpan: spans[0] ?? null,
        endSpan: endLine ? (spans[1] ?? null) : null,
      });
      pushAnchorRequiredContinuation(
        findings,
        doc.relPath,
        citation,
        atom.raw,
        governing,
        requireAnchorsForDoc,
        root,
      );
      const problem = checkTarget(
        governing.citedPath,
        startLine,
        endLine,
        governing.resolvedPath,
      );
      if (problem?.rule === "unreadable-target") {
        pushUnreadable(
          findings,
          oversized,
          doc.relPath,
          citation,
          path.relative(root, governing.resolvedPath),
          problem,
        );
      } else if (problem) {
        pushDrift(
          findings,
          doc.relPath,
          citation,
          problem.rule,
          problem.message,
          path.relative(root, governing.resolvedPath),
        );
      }
      lastStartLine = startLine;
      continue; // governing (same file) carries over unchanged
    }

    const { citedPath, startLine, endLine, anchor } = atom;
    // The anchor, when present, is carried in the citation label itself
    // (not just the anchor-check finding's own message) so two citations to
    // the same range with different anchors are distinguishable in the
    // output -- see formatAnchorForLabel and the "Anchored citations" doc
    // block above. Continuations and short-form citations never carry an
    // anchor (see there), so their own citation labels are unaffected.
    const citation = `${citedPath}:${startLine}${endLine ? "-" + endLine : ""}${anchor ? formatAnchorForLabel(anchor) : ""}`;

    if (hasParentSegment(citedPath)) {
      pushDrift(
        findings,
        doc.relPath,
        citation,
        "path-traversal-rejected",
        `citedPath contains a ".." segment and was rejected without resolving: ${citedPath}`,
      );
      governing = null;
      lastStartLine = null;
      governingScopeStart = null;
      continue;
    }

    const resolution = resolveCitation(
      cache,
      root,
      docAbsPath,
      content,
      sources,
      citedPath,
      atom.index,
      bundleDir,
      priorScopeStartFor(atom.index),
    );

    if (!resolution) {
      pushDrift(
        findings,
        doc.relPath,
        citation,
        "missing-file",
        `could not resolve ${citedPath}: tried doc sources, ancestor climb (bare filenames only), repo-root, doc-relative, nearest prior qualified mention, repo-wide search; no candidate file exists`,
      );
      governing = null;
      lastStartLine = null;
      governingScopeStart = null;
      continue;
    }
    if ("skip" in resolution) {
      governing = null;
      lastStartLine = null;
      governingScopeStart = null;
      continue;
    }
    if ("ambiguous" in resolution) {
      pushAmbiguous(findings, doc.relPath, citation, resolution.candidates);
      governing = null;
      lastStartLine = null;
      governingScopeStart = null;
      continue;
    }
    if ("outside" in resolution) {
      pushOutside(findings, doc.relPath, citation, citedPath);
      governing = null;
      lastStartLine = null;
      governingScopeStart = null;
      continue;
    }

    // anchor-malformed (notice): only reached for a citation that resolved
    // to a real file -- see `malformedAnchorRaw`'s doc comment above for
    // why this is gated the same way missing-file/skip/path-traversal are
    // already gated for every other check on this atom. The citation is
    // still checked below via checkFullTarget exactly as an ordinary
    // anchorless citation would be (anchor is null here by construction --
    // see parseAnchor); this only ADDS a heads-up that the `#` sitting
    // right there was silently not read as the anchor it looks like it was
    // meant to be.
    sink?.push({
      docRelPath: doc.relPath,
      kind: "full",
      label: citation,
      resolvedPath: resolution.path,
      startLine,
      endLine: endLine ?? startLine,
      startSpan: atom.lineSpans.start,
      endSpan: endLine ? atom.lineSpans.end : null,
    });

    if (atom.malformedAnchorRaw !== null) {
      pushDrift(
        findings,
        doc.relPath,
        citation,
        "anchor-malformed",
        `a "#" follows the citation's range but does not parse as a heading or string anchor (raw: "${atom.malformedAnchorRaw}")`,
        undefined,
        "notice",
      );
    }

    // anchor-required (opt-in, warning): see the "Anchor strictness
    // (opt-in)" doc block above. Gated on the same posture every other
    // per-atom check already uses (only reached once the citation resolved
    // to a real, unambiguous, non-skipped target), plus a reserved citing
    // doc (e.g. log.md, folded into requireAnchorsForDoc above) and an
    // allowlisted citedPath being exempt.
    if (
      requireAnchorsForDoc &&
      !anchor &&
      !matchesAllowPattern(citedPath, requireAnchorsForDoc.allow)
    ) {
      pushDrift(
        findings,
        doc.relPath,
        citation,
        "anchor-required",
        `full citation into an in-repo file carries no #anchor (--require-anchors is on)`,
        path.relative(root, resolution.path),
      );
    }

    const problems = checkFullTarget(
      citedPath,
      startLine,
      endLine,
      resolution.path,
      anchor,
      requireAnchorsForDoc,
    );
    for (const problem of problems) {
      if (problem.rule === "unreadable-target") {
        pushUnreadable(
          findings,
          oversized,
          doc.relPath,
          citation,
          path.relative(root, resolution.path),
          problem,
        );
      } else {
        pushDrift(
          findings,
          doc.relPath,
          citation,
          problem.rule,
          problem.message,
          path.relative(root, resolution.path),
        );
      }
    }
    governing = {
      citedPath,
      resolvedPath: resolution.path,
      startLine,
      endLine,
    };
    lastStartLine = startLine;
    governingScopeStart = priorScopeStartFor(atom.index);
  }

  // Heading-section citations -- see the "Heading-section citations" doc
  // block above. Independent of `governing`/`lastStartLine`/`fullAtoms`:
  // this form carries its own path on every citation (never a continuation
  // or short form), so there is nothing to chain off. Iterates over
  // `headingSectionMatches`, collected up front (see above), rather than
  // re-scanning `content` with the regex a second time.
  for (const hs of headingSectionMatches) {
    const citedPath = hs.citedPath;
    const headingAnchor = hs.headingAnchor;
    const contentAnchor = hs.contentAnchor;
    const citation = `${citedPath}:${formatAnchorForLabel(headingAnchor)}${
      contentAnchor ? formatAnchorForLabel(contentAnchor) : ""
    }`;

    if (hasParentSegment(citedPath)) {
      pushDrift(
        findings,
        doc.relPath,
        citation,
        "path-traversal-rejected",
        `citedPath contains a ".." segment and was rejected without resolving: ${citedPath}`,
      );
      continue;
    }

    const resolution = resolveCitation(
      cache,
      root,
      docAbsPath,
      content,
      sources,
      citedPath,
      hs.index,
      bundleDir,
      priorScopeStartFor(hs.index),
    );

    if (!resolution) {
      pushDrift(
        findings,
        doc.relPath,
        citation,
        "missing-file",
        `could not resolve ${citedPath}: tried doc sources, ancestor climb (bare filenames only), repo-root, doc-relative, nearest prior qualified mention, repo-wide search; no candidate file exists`,
      );
      continue;
    }
    if ("skip" in resolution) continue;
    if ("ambiguous" in resolution) {
      pushAmbiguous(findings, doc.relPath, citation, resolution.candidates);
      continue;
    }
    if ("outside" in resolution) {
      pushOutside(findings, doc.relPath, citation, citedPath);
      continue;
    }

    const problem = checkHeadingSectionTarget(
      headingAnchor,
      contentAnchor,
      resolution.path,
    );
    if (problem?.rule === "unreadable-target") {
      pushUnreadable(
        findings,
        oversized,
        doc.relPath,
        citation,
        path.relative(root, resolution.path),
        problem,
      );
    } else if (problem) {
      pushDrift(
        findings,
        doc.relPath,
        citation,
        problem.rule,
        problem.message,
        path.relative(root, resolution.path),
      );
    }
  }

  // heading-section-malformed (notice): a backtick + path + `:#` opener
  // that did not parse as a well-formed heading-section citation above --
  // mirrors `anchor-malformed`'s posture for the line-range anchor form
  // (see `extractMalformedAnchorRaw`'s doc comment): a typo should not
  // silently vanish from the very check it was written to exercise.
  for (const hm of headingSectionMalformedMatches) {
    // `hm.raw` includes the delimiting backticks (the regex match itself);
    // the citation label, like every other citation label in this file,
    // does not repeat them -- pushDrift's message template already wraps
    // the label in its own pair.
    const inner = hm.raw.slice(1, -1);
    pushDrift(
      findings,
      doc.relPath,
      inner,
      "heading-section-malformed",
      `a backtick-delimited "path:#" heading-section citation opener does not parse as a well-formed citation (raw: "${inner}")`,
      undefined,
      "notice",
    );
  }

  // extension-unrecognised (notice): see UNRECOGNISED_EXT_CITATION_RE's doc
  // block above; `collectUnrecognisedExtMatches` (called up front, so the
  // atom loop could use the same spans as governor resets) has already
  // applied the RECOGNISED_EXTS/HAS_LETTER filters and the directory-less
  // host:port and malformed-anchor gating -- the two silent directory-less
  // refusals carry `notice: false` and reset the governor without ever
  // being emitted here. The label, like
  // heading-section-malformed's, drops the delimiting backticks the match
  // itself carries. Unlike the short-form scan below, reserved docs are NOT
  // carved out: a full citation in index.md/log.md is checked
  // unconditionally, so an unrecognised one is reported unconditionally too.
  for (const um of unrecognisedMatches) {
    if (!um.notice) continue;
    pushDrift(
      findings,
      doc.relPath,
      um.label,
      "extension-unrecognised",
      `extension ".${um.ext}" is not a recognised citation target extension; the citation is not checked`,
      undefined,
      "notice",
    );
  }

  // Short-form (paragraph-bound) citations -- see that doc block above.
  // Deliberately independent of `governing`/`lastStartLine`: short-form
  // binding is paragraph-scoped by design, not chained through the
  // document-wide continuation state machine above. Reserved files
  // (index.md, log.md, see doc.isReserved) are skipped entirely: they are
  // append-only narrative journals, not `sources:`-driven reference docs,
  // and routinely narrate historical "old N-M -> new X-Y" line-number
  // deltas as prose data about past changes -- not live citations against
  // current content -- which this rule's bare-range matching cannot tell
  // apart from a real short-form citation. Full/continuation citations in
  // reserved files are still scanned as before; this carve-out is scoped
  // to short-form matching only.
  const shortFormMatches = doc.isReserved
    ? []
    : collectShortFormMatches(content, [
        ...fullSpans,
        ...computeExcludedSpans(content),
      ]);
  if (shortFormMatches.length > 0) {
    const paragraphStarts = computeParagraphStarts(content);
    const namedFullAtoms: NamedFullCitation[] = [];
    for (const a of fullAtoms) {
      if (a.kind === "full") {
        namedFullAtoms.push({
          index: a.index,
          citedPath: a.citedPath,
          startLine: a.startLine,
          endLine: a.endLine,
        });
      }
    }

    for (const sf of shortFormMatches) {
      const paragraphStart = paragraphStartFor(paragraphStarts, sf.index);
      const target = findLastNamedTargetInParagraph(
        namedFullAtoms,
        paragraphStart,
        sf.index,
      );
      const rangeLabel = `${sf.startLine}-${sf.endLine}`;

      if (!target) {
        pushDrift(
          findings,
          doc.relPath,
          `${rangeLabel} (short-form)`,
          "short-form-unbound",
          "no full `path:N` citation earlier in this paragraph to bind to",
          undefined,
          "notice",
        );
        continue;
      }

      const targetPath = target.citedPath;
      const citation = `${targetPath}:${rangeLabel} (short-form)`;

      if (hasParentSegment(targetPath)) {
        // The full citation that named this target already reported
        // path-traversal-rejected for itself; not re-flagged a second time.
        continue;
      }

      const resolution = resolveCitation(
        cache,
        root,
        docAbsPath,
        content,
        sources,
        targetPath,
        sf.index,
        bundleDir,
        priorScopeStartFor(sf.index),
      );

      if (!resolution) {
        pushDrift(
          findings,
          doc.relPath,
          citation,
          "missing-file",
          `could not resolve ${targetPath}: tried doc sources, ancestor climb (bare filenames only), repo-root, doc-relative, nearest prior qualified mention, repo-wide search; no candidate file exists`,
        );
        continue;
      }
      if ("skip" in resolution) continue;
      if ("ambiguous" in resolution) {
        pushAmbiguous(findings, doc.relPath, citation, resolution.candidates);
        continue;
      }
      if ("outside" in resolution) {
        pushOutside(findings, doc.relPath, citation, targetPath);
        continue;
      }

      sink?.push({
        docRelPath: doc.relPath,
        kind: "short-form",
        label: citation,
        resolvedPath: resolution.path,
        startLine: sf.startLine,
        endLine: sf.endLine,
        startSpan: { offset: sf.index + 1, length: sf.startLength },
        endSpan: {
          offset: sf.index + 1 + sf.startLength + 1,
          length: sf.endLength,
        },
      });

      // anchor-required-continuation (opt-in, warning) also applies to a
      // bound short-form citation: it is just as anchor-less as a
      // backtick continuation (see the "Short-form citations" doc block
      // above), for the identical reason -- a bound short form cannot
      // carry an anchor either, so it is flagged as well, rather than
      // left as a silent gap in `--require-anchors`.
      //
      // `raw` here is synthesized from the parsed startLine/endLine
      // (`:${rangeLabel}`) rather than carried from the match itself --
      // `ShortFormMatch` (see there) does not retain the matched text.
      // This is exact for `SHORT_FORM_COLON_RE` (`/:(\d+)-(\d+)/`) as
      // written today, since re-stringifying the two captured numbers
      // reproduces the source bytes; it would stop being exact if that
      // regex ever tolerated something re-stringifying can't round-trip
      // (e.g. a leading zero).
      pushAnchorRequiredContinuation(
        findings,
        doc.relPath,
        citation,
        `:${rangeLabel}`,
        {
          citedPath: targetPath,
          resolvedPath: resolution.path,
          startLine: target.startLine,
          endLine: target.endLine,
        },
        requireAnchorsForDoc,
        root,
      );

      const problem = checkShortFormTarget(
        targetPath,
        sf.startLine,
        sf.endLine,
        resolution.path,
      );
      if (problem?.rule === "unreadable-target") {
        pushUnreadable(
          findings,
          oversized,
          doc.relPath,
          citation,
          path.relative(root, resolution.path),
          problem,
        );
      } else if (problem) {
        pushDrift(
          findings,
          doc.relPath,
          citation,
          problem.rule,
          problem.message,
          path.relative(root, resolution.path),
          problem.severity,
        );
      }
    }
  }

  if (specVersion !== undefined && isV02OrLater(specVersion)) {
    scanFootnoteLineCitations(cache, root, bundleDir, doc, findings, oversized);
  }

  return findings;
}

/**
 * Line-precise code citations in the OKF v0.2 footnote form. The footnote's
 * `sources` entry names the file (its `resource`), and the footnote's
 * DEFINITION text names the lines, as backticked line numbers or ranges:
 *
 *     Retries are capped.[^retry]
 *
 *     [^retry]: Retry loop, `L42-57`.
 *
 * with `- id: retry` / `resource: src/client.ts` under `sources`. Each
 * backticked `N`, `N-M` or the `L`-prefixed spelling (`L42`, `L42-57`,
 * `L42-L57`) in the definition text is checked exactly like an inline
 * `resource:N-M` citation of that file, by the same line checks and with the
 * same finding shape (the citation is labelled `resource:N-M (footnote
 * [^id])`). Only these checks run: the footnote form has no anchors,
 * continuations or short forms. Skipped silently, because `sources-shape`
 * already reports them: an entry whose resource escapes the repo root or
 * does not exist, and a resource that is not a file (a directory). A URL
 * resource has no lines to check and is skipped. Runs for spec v0.2 and later,
 * matching `footnotes-resolve`.
 */
const FOOTNOTE_LINE_RE = /`L?(\d+)(?:-L?(\d+))?`/g;
function scanFootnoteLineCitations(
  cache: BasenameCache,
  root: string,
  bundleDir: string,
  doc: BundleDoc,
  findings: Finding[],
  oversized: OversizedTarget[],
): void {
  if (doc.isReserved) return;
  const analysis = analyzeSources(doc.frontmatter.parsed);
  if (!analysis.usable) return;
  const byId = new Map<string, SourceEntry>();
  for (const entry of analysis.entries) {
    if (entry.id !== undefined && entry.kind === "path" && !byId.has(entry.id))
      byId.set(entry.id, entry);
  }
  if (byId.size === 0) return;
  // A resource that leaves the repository through a symlink is not a file
  // here (and not looked at); `sources-shape` reports it.
  const probe = makeFileProbe(root, cache, bundleDir);
  for (const def of scanFootnotes(doc.body).definitions) {
    const entry = byId.get(def.id);
    if (!entry || !isWithinRepoRoot(root, entry.resource)) continue;
    const resolved = probe.fromRoot((r) => resolveRepoPath(r, entry.resource));
    if (resolved === null) continue;
    const re = new RegExp(FOOTNOTE_LINE_RE.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(def.text)) !== null) {
      const startLine = Number(m[1]);
      const endLine = m[2] ? Number(m[2]) : null;
      const citation = `${entry.resource}:${startLine}${endLine ? "-" + endLine : ""} (footnote [^${def.id}])`;
      const problem = checkTarget(entry.resource, startLine, endLine, resolved);
      if (problem?.rule === "unreadable-target") {
        pushUnreadable(
          findings,
          oversized,
          doc.relPath,
          citation,
          path.relative(root, resolved),
          problem,
        );
      } else if (problem) {
        pushDrift(
          findings,
          doc.relPath,
          citation,
          problem.rule,
          problem.message,
          path.relative(root, resolved),
        );
      }
    }
  }
}

/**
 * Every citation `citations-resolve` evaluates in `doc` that resolved to a
 * real file, in the order the rule meets them (findings are discarded).
 * Footnote-form line numbers (spec v0.2) are not included: their digits sit
 * in a footnote definition, which has no stable offset in `doc.raw`.
 * A cited file over the file size limit goes to `oversized`, as in the rule:
 * pass the list of the run for a doc as it is in the working tree, and a list
 * to throw away for any other text (see `OversizedTarget`).
 */
export function collectResolvedCitations(
  root: string,
  bundleDir: string,
  doc: BundleDoc,
  oversized: OversizedTarget[],
  cache: BasenameCache = new Map(),
): ResolvedCitation[] {
  const sink: ResolvedCitation[] = [];
  scanDoc(cache, root, bundleDir, doc, oversized, undefined, undefined, sink);
  return sink;
}

export const citationsResolveRule: Rule = {
  id: RULE_ID,
  description:
    "`path:N`/`path:N-M` citations (recognised target extensions: .ts, .js, .mjs, .md, .yml, .yaml, .json, .prisma, .go, .tsx, .php and the Drupal module-file extensions .module, .install, .inc, .theme, .profile; and their `:N`, -`M`/–`M`, (`N`) continuations), and backtick-delimited `` `path:#heading` `` heading-section citations (`.md` targets only), must resolve to a real target file and land on real, non-blank content. A backtick-delimited `` `path.ext:N` ``/`` `path.ext:N-M` `` whose extension is not recognised (`` `.twig` `` included: it is deliberately out of scope) (directory-qualified path in any form; a directory-less one in the range or anchored form, except a `host.tld:port-range` look-alike) is reported as an `extension-unrecognised` `notice` saying the citation is not checked; a malformed `#anchor` on such a citation is reported the same way; bare prose, URLs, the bare directory-less single number and `host:port` shapes are never collected. Under spec v0.2 and later the backticked line numbers or ranges (`N`, `N-M`, `L42-57`) in a footnote definition are also checked against the file named by that footnote's `sources` entry. Mechanical only: does not verify the cited line is semantically correct.",
  run(ctx) {
    if (!ctx.repoRoot) {
      // Never silently skip: mirrors sources-fresh's posture so a "clean"
      // run is never a fake pass when there is no filesystem tree to
      // resolve citation targets against.
      return [
        {
          ruleId: RULE_ID,
          severity: "notice",
          file: "",
          message: "citation resolution skipped: not inside a git work tree",
        },
      ];
    }
    const root = ctx.repoRoot;
    // Fresh per invocation: see findByBasename's doc comment for why this
    // is not held at module scope.
    const cache: BasenameCache = new Map();
    return ctx.docs.flatMap((doc) =>
      scanDoc(
        cache,
        root,
        ctx.bundleDir,
        doc,
        ctx.oversizedTargets,
        ctx.requireAnchors,
        ctx.specVersion,
      ),
    );
  },
};
