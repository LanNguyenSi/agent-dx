import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, afterEach, vi } from "vitest";
import { doctor } from "../src/doctor/index.js";
import { InitFsUsageError, init } from "../src/init/index.js";
import { lockKey } from "../src/lock.js";
import {
  escapingRootMentions,
  isCaseInsensitiveFilesystem,
  isPathContained,
  isRelContained,
  resolveDeepestExisting,
  resolveDeepestExistingLenient,
  testCommandCwdEscape,
  UnresolvablePathError,
} from "../src/probe/containment.js";

/**
 * Direct unit tests for `escapingRootMentions`: the rule matches a
 * LITERAL spelling of the real repository root in the scanned text
 * rather than tokenising or shell-parsing the command, so an absolute
 * path under the root is caught whatever quoting, escaping, `=`-form,
 * wrapper or separator noise surrounds it, and everything that reaches
 * the root without spelling it that way is a residual (the scope
 * statement and the residual list live on the function itself, in
 * docs/probe.md and in the CHANGELOG entry). These tests pin that contract
 * directly -- which spellings count, where a match ends, what the
 * scratch-root exemption covers -- beneath the full `probe()` harness
 * `probe-refusal-contract.test.ts` and `plan.test.ts` exercise.
 */

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-containment-test-"),
  );
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("escapingRootMentions()", () => {
  it("a plain absolute path under the root is reported as escaping, as the region actually matched", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const inside = path.join(root, "backend");
    fs.mkdirSync(inside);
    // The reported string is the whole path the command names, not the
    // bare root: a message saying only `<root>` reads as if the command
    // had named the root itself.
    expect(
      escapingRootMentions(`cd ${inside} && npx vitest run`, root),
    ).toEqual([inside]);
  });

  it("the reported region stops at the end of the path, not at the end of the command", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(escapingRootMentions(`cd ${root}/a/b.js;node t.js`, root)).toEqual([
      `${root}/a/b.js`,
    ]);
    expect(
      escapingRootMentions(`node --prefix="${root}/a" t.js`, root),
    ).toEqual([`${root}/a`]);
    // A backslash-escaped space belongs to the path, so the region does
    // not stop at it.
    expect(escapingRootMentions(`cd ${root}/a\\ b && node t.js`, root)).toEqual(
      [`${root}/a\\ b`],
    );
  });

  it("a single- or double-quoted absolute path containing whitespace is reported", () => {
    const parent = makeTmpDir();
    const root = resolveDeepestExisting(
      path.resolve(fs.mkdtempSync(path.join(parent, "my repo-"))),
    );
    expect(
      escapingRootMentions(`cd '${root}' && node fixture.test.js`, root),
    ).toEqual([root]);
    expect(
      escapingRootMentions(`cd "${root}" && node fixture.test.js`, root),
    ).toEqual([root]);
  });

  it("a backslash-escaped space in the path is reported", () => {
    const parent = makeTmpDir();
    const root = resolveDeepestExisting(
      path.resolve(fs.mkdtempSync(path.join(parent, "my repo-"))),
    );
    const escaped = root.replace(/ /g, "\\ ");
    expect(
      escapingRootMentions(`cd ${escaped} && node fixture.test.js`, root),
    ).toEqual([escaped]);
  });

  it("the --key=/abs token form is reported", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(escapingRootMentions(`npm test --prefix=${root}`, root)).toEqual([
      root,
    ]);
  });

  it('a quoted --key="/abs/x y" token form is reported', () => {
    const parent = makeTmpDir();
    const root = resolveDeepestExisting(
      path.resolve(fs.mkdtempSync(path.join(parent, "my repo-"))),
    );
    expect(escapingRootMentions(`npm test --prefix="${root}"`, root)).toEqual([
      root,
    ]);
  });

  it("a sh -c wrapper is reported, even though the whole command is one quoted token", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(
      escapingRootMentions(`sh -c "cd ${root} && node t.js"`, root),
    ).toEqual([root]);
    expect(
      escapingRootMentions(`bash -lc 'cd ${root} && node t.js'`, root),
    ).toEqual([root]);
  });

  it("treats a symlinked root and its realpath as the same spelling set", () => {
    const target = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const parent = makeTmpDir();
    const link = path.join(parent, "linked-root");
    fs.symlinkSync(target, link, "dir");
    // root given AS the symlink: a command using the symlink spelling
    // itself is reported.
    expect(escapingRootMentions(`cd ${link} && npx vitest run`, link)).toEqual([
      link,
    ]);
    // the same root (given as the symlink) is ALSO reported when the
    // command instead spells it via its realpath.
    expect(
      escapingRootMentions(`cd ${target} && npx vitest run`, link),
    ).toEqual([target]);
  });

  it("an absolute path OUTSIDE the root is not reported", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const outside = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(
      escapingRootMentions(`cd ${outside} && node fixture.test.js`, root),
    ).toEqual([]);
    expect(
      escapingRootMentions("/usr/bin/env node fixture.test.js", root),
    ).toEqual([]);
  });

  it("excludes a mention that resolves under the given scratchRoot even though it is also under root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "aplogs");
    fs.mkdirSync(scratchRoot, { recursive: true });
    const copy = path.join(scratchRoot, "wt-1", "wt");
    fs.mkdirSync(copy, { recursive: true });

    // Without a scratchRoot, this reads as an escape (it contains root).
    expect(escapingRootMentions(`cd ${copy} && node t.js`, root)).toEqual([
      copy,
    ]);
    // The scratchRoot exemption (the --log-dir-inside-the-repo case)
    // excludes it: this IS the isolation copy, not an escape.
    expect(
      escapingRootMentions(`cd ${copy} && node t.js`, root, scratchRoot),
    ).toEqual([]);
    // A path under root but NOT under scratchRoot is still reported.
    const other = path.join(root, "backend");
    fs.mkdirSync(other);
    expect(
      escapingRootMentions(`cd ${other} && node t.js`, root, scratchRoot),
    ).toEqual([other]);
  });

  // --- The exemption's own boundary, the case rule, and the path
  // boundary after a match. ---

  it("does NOT strip when the scratchRoot IS the root itself: the exemption would otherwise erase every mention", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const inside = path.join(root, "pkg");
    fs.mkdirSync(inside);
    // `--log-dir <root>`: `isPathContained(root, root)` is true, so a
    // containment test alone would exempt the root's own spelling and
    // pass this escape.
    expect(
      escapingRootMentions(`cd '${inside}' && node t.js`, root, root),
    ).toEqual([inside]);
  });

  it("does NOT strip when the scratchRoot is an ANCESTOR of the root", () => {
    const parent = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const root = path.join(parent, "repo");
    fs.mkdirSync(root);
    const inside = path.join(root, "pkg");
    fs.mkdirSync(inside);
    expect(
      escapingRootMentions(`cd '${inside}' && node t.js`, root, parent),
    ).toEqual([inside]);
  });

  it("strips the scratchRoot only at a path boundary: a real path that merely starts with its spelling survives the strip", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "logs");
    fs.mkdirSync(scratchRoot);
    const sibling = path.join(root, "logsrc", "x.js");
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    // `<root>/logsrc/x.js` starts with `<root>/logs` as a string but is
    // NOT under it; a plain string removal would erase the prefix and
    // hide the escape.
    expect(escapingRootMentions(`node ${sibling}`, root, scratchRoot)).toEqual([
      sibling,
    ]);
    // The genuine copy path under the scratch root is still exempt.
    const copy = path.join(scratchRoot, "wt-1", "wt");
    expect(
      escapingRootMentions(`cd ${copy} && node t.js`, root, scratchRoot),
    ).toEqual([]);
  });

  it("the exemption window is half-open: a root mention starting exactly where the scratch mention ENDS is still reported", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "aplogs");
    fs.mkdirSync(scratchRoot, { recursive: true });
    // `<scratchRoot><root>/pkg` puts a second, independent mention of
    // the root at exactly the index the scratch mention ends at. It
    // names a real directory under the repository root that is NOT the
    // isolation copy, so it must still be reported; an exemption whose
    // upper bound included its own end index would swallow it. The
    // first mention (the root's own leading spelling, inside the
    // scratch mention) stays exempt either way, which is what makes
    // this pin the END of the window rather than its start.
    expect(
      escapingRootMentions(
        `cd ${scratchRoot}${root}/pkg && node t.js`,
        root,
        scratchRoot,
      ),
    ).toEqual([`${root}/pkg`]);
  });

  it("a sibling directory whose name merely starts with the root is not a mention of the root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(escapingRootMentions(`ls '${root}2'; node t.js`, root)).toEqual([]);
    expect(escapingRootMentions(`ls ${root}-backup; node t.js`, root)).toEqual(
      [],
    );
    // The same command naming the root itself (a real boundary after
    // the spelling) still is one.
    expect(escapingRootMentions(`ls '${root}'; node t.js`, root)).toEqual([
      root,
    ]);
  });

  it("refuses the original miscased-root region only under an injected caseInsensitive flag", () => {
    const parent = makeTmpDir();
    const root = path.join(parent, "FOO");
    fs.mkdirSync(root);
    const miscased = path.join(parent, "foo");
    const text = `cd '${miscased}/pkg' && node t.js`;
    // Injected flag rather than the ambient filesystem, so both branches
    // are exercised on every runner. The returned region must retain the
    // command's `foo` spelling, not substitute the `FOO` root spelling.
    expect(escapingRootMentions(text, root, undefined, true)).toEqual([
      `${miscased}/pkg`,
    ]);
    expect(escapingRootMentions(text, root, undefined, false)).toEqual([]);
    // An exactly-spelled mention is reported either way.
    expect(
      escapingRootMentions(`cd '${root}' && node t.js`, root, undefined, false),
    ).toEqual([root]);
  });

  it("measures the FOO/foo fixture on the volume where the root sits", () => {
    const parent = makeTmpDir();
    const root = path.join(parent, "FOO");
    const folded = path.join(parent, "foo");
    fs.mkdirSync(root);
    const insensitive = isCaseInsensitiveFilesystem(root);
    // Whatever this volume answers, it must agree with whether its FOO
    // directory can actually be reached as foo and resolves to the same
    // directory identity.
    let flippedResolves = false;
    try {
      const own = fs.statSync(root);
      const other = fs.statSync(folded);
      flippedResolves = own.dev === other.dev && own.ino === other.ino;
    } catch {
      flippedResolves = false;
    }
    expect(insensitive).toBe(flippedResolves);

    // The actual FOO/foo assertion above describes this volume. Injecting
    // the stat operation separately gives the measurement's true branch a
    // portable pin: a case-sensitive runner cannot otherwise distinguish a
    // correct measured `false` from a disabled measurement returning false.
    const injectedRoot = path.join(parent, "BAR");
    fs.mkdirSync(injectedRoot);
    const identity = fs.statSync(injectedRoot);
    const statSync = vi.fn(() => identity);
    expect(isCaseInsensitiveFilesystem(injectedRoot, statSync)).toBe(true);
    expect(statSync).toHaveBeenCalledTimes(2);
  });

  it("an --env value carrying the root is reported the same as a bare command mention", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(escapingRootMentions(root, root)).toEqual([root]);
    expect(escapingRootMentions(`REPO=${root}`, root)).toEqual([root]);
  });

  it("an --env value naming a path OUTSIDE the root is not reported", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const outside = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(escapingRootMentions(outside, root)).toEqual([]);
  });

  // --- Separator noise INSIDE the root prefix. `<root>//pkg` and
  // `<root>/./pkg` reach exactly the directory `<root>/pkg` does, so a
  // needle matched character for character let the shell walk back
  // into the real tree while the run still produced a verdict. ---

  /** `<root>` with the separator before its last component doubled, so
   * the noise sits INSIDE the root prefix rather than after it. */
  function doubledSeparator(root: string): string {
    return `${path.dirname(root)}//${path.basename(root)}`;
  }

  /** `<root>` with a `.` ("this directory") segment before its last
   * component, again inside the root prefix. */
  function dotSegment(root: string): string {
    return `${path.dirname(root)}/./${path.basename(root)}`;
  }

  it("a duplicated separator inside the root prefix is still a mention of the root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const noisy = `${doubledSeparator(root)}/pkg`;
    expect(escapingRootMentions(`cd '${noisy}' && node t.js`, root)).toEqual([
      noisy,
    ]);
  });

  it("a `/./` segment inside the root prefix is still a mention of the root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const noisy = `${dotSegment(root)}/pkg`;
    expect(escapingRootMentions(`cd '${noisy}' && node t.js`, root)).toEqual([
      noisy,
    ]);
  });

  it("separator noise is tolerated in a --pre-shaped and an --env-shaped value too, and in a root spelled with a space", () => {
    const parent = makeTmpDir();
    const root = resolveDeepestExisting(
      path.resolve(fs.mkdtempSync(path.join(parent, "my repo-"))),
    );
    // The scan is channel-agnostic: `--pre` is another command string,
    // an `--env` value is the bare path, and both go through this same
    // function (`setup.ts`), so the noise tolerance holds for all
    // three.
    const pre = `cd ${dotSegment(root).replace(/ /g, "\\ ")} && npm ci`;
    expect(escapingRootMentions(pre, root)).toEqual([
      dotSegment(root).replace(/ /g, "\\ "),
    ]);
    const envValue = `${doubledSeparator(root)}/.cache`;
    expect(escapingRootMentions(envValue, root)).toEqual([envValue]);
  });

  it("the scratch-root exemption tolerates the same separator noise, so a noisy isolation-copy path stays exempt", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "aplogs");
    fs.mkdirSync(scratchRoot, { recursive: true });
    const noisyCopy = `${doubledSeparator(scratchRoot)}/wt-1/wt`;
    // The noisy spelling names the isolation copy just as the exact
    // spelling does, so the exemption has to see it the same way the
    // detection sees the root.
    expect(
      escapingRootMentions(`cd ${noisyCopy} && node t.js`, root, scratchRoot),
    ).toEqual([]);
    // ... and still only for the scratch root: noise does not exempt a
    // sibling of it.
    const sibling = `${doubledSeparator(root)}/aplogsrc/x.js`;
    expect(escapingRootMentions(`node ${sibling}`, root, scratchRoot)).toEqual([
      sibling,
    ]);
  });

  /** `<root>` with the separator before its last component escaped
   * (`\/`), so the escape sits INSIDE the root prefix. A shell reads
   * `\/` as `/`, so this reaches exactly the directory `<root>` does. */
  function escapedSeparator(root: string): string {
    return `${path.dirname(root)}\\/${path.basename(root)}`;
  }

  it("an escaped separator right AFTER the root is a boundary, so `<root>\\/pkg` is a mention of the root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    // `\/` is `/` to the shell, so this command reaches `<root>/pkg`.
    // The match ends at the `\`, which only counts as the end of the
    // path because a `/` follows it.
    expect(escapingRootMentions(`cd ${root}\\/pkg && node t.js`, root)).toEqual(
      [`${root}\\/pkg`],
    );
    // Quoted and in a bare (env-shaped) value, the same way.
    expect(
      escapingRootMentions(`cd '${root}\\/pkg' && node t.js`, root),
    ).toEqual([`${root}\\/pkg`]);
    expect(escapingRootMentions(`${root}\\/.cache`, root)).toEqual([
      `${root}\\/.cache`,
    ]);
  });

  it("an escaped separator INSIDE the root prefix is still a mention of the root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const noisy = `${escapedSeparator(root)}/pkg`;
    expect(escapingRootMentions(`cd '${noisy}' && node t.js`, root)).toEqual([
      noisy,
    ]);
  });

  it("a BARE backslash after the root is not a boundary: a sibling spelled with an escaped space is not a mention of the root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    // `<root>\ backup` is one token naming a SIBLING whose name ends in
    // a space and `backup`, not the root followed by a separator. The
    // `\/` boundary above must not widen to every backslash.
    expect(
      escapingRootMentions(`ls ${root}\\ backup; node t.js`, root),
    ).toEqual([]);
    // The escaped-space spelling of the ROOT itself is still reported
    // (it is the root, not a sibling), which is what distinguishes the
    // two: the escaped space sits INSIDE the root's own name there.
    const spacedParent = makeTmpDir();
    const spacedRoot = resolveDeepestExisting(
      path.resolve(fs.mkdtempSync(path.join(spacedParent, "my repo-"))),
    );
    const escaped = spacedRoot.replace(/ /g, "\\ ");
    expect(
      escapingRootMentions(`cd ${escaped} && node t.js`, spacedRoot),
    ).toEqual([escaped]);
  });

  // --- The boundary rule as a TOTAL classification. The rule
  // enumerates what CONTINUES a path word (a component NAME character,
  // a `/`, or a backslash pair) instead of enumerating what terminates
  // one, so every character has an answer and there is no third state.
  // The two tables below walk that whole alphabet, so a neighbouring
  // spelling cannot sit unclassified between two enumerated ones. ---

  /** The characters that continue a component NAME, stated here
   * independently of the implementation: the POSIX portable filename
   * character set. `/` is deliberately NOT in here -- it continues the
   * WORD, but as a further component, so it leaves the match a mention
   * of the root (`<root>/pkg` names the root). */
  const NAME_CHARACTERS =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-";

  /** Every printable ASCII character (0x20..0x7e) plus TAB, LF, CR, VT,
   * FF and DEL: the alphabet a scanned `-t`/`--pre`/`--env` string
   * realistically carries right after a path. None of the three
   * control characters added on top of the original TAB/LF/CR set is a
   * name character, so both tables below already classify them
   * correctly; they are included so the exhaustive walk actually
   * exercises them instead of silently skipping them. */
  function scannedCharacters(): string[] {
    const chars: string[] = ["\t", "\n", "\r", "\v", "\f", "\x7f"];
    for (let code = 0x20; code <= 0x7e; code++) {
      chars.push(String.fromCharCode(code));
    }
    return chars;
  }

  it("every printable ASCII character, TAB, LF and CR after the root spelling is either a name continuation (NOT a mention) or a boundary (a mention), with no third state", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const wrong: string[] = [];
    for (const ch of scannedCharacters()) {
      const continuesName = NAME_CHARACTERS.includes(ch);
      // Case folding is injected rather than measured, so the table
      // reads the same on a case-sensitive and a case-insensitive
      // runner; the case rule has its own test above.
      const mentions = escapingRootMentions(
        `${root}${ch}`,
        root,
        undefined,
        false,
      );
      if (mentions.length > 0 === continuesName) {
        wrong.push(
          `${JSON.stringify(ch)}: expected ${
            continuesName ? "no mention" : "a mention"
          }, got ${JSON.stringify(mentions)}`,
        );
      }
    }
    expect(wrong).toEqual([]);
  });

  it("a non-ASCII character continues the name too, so a sibling spelled with one is not a mention", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(
      escapingRootMentions(`ls ${root}ä; node t.js`, root, undefined, false),
    ).toEqual([]);
    expect(
      escapingRootMentions(`ls ${root}中; node t.js`, root, undefined, false),
    ).toEqual([]);
  });

  it("a `\\` plus each of those characters after the root spelling is a mention only for `\\/`, `\\`+newline, and an ANSI-C numeric-escape starter (`x`, `u`, `U`, `0`-`7`)", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const wrong: string[] = [];
    const isAnsiCNumericEscapeStarter = (ch: string): boolean =>
      ch === "x" || ch === "u" || ch === "U" || (ch >= "0" && ch <= "7");
    for (const ch of scannedCharacters()) {
      // `\/` is a separator (every POSIX shell reads it as `/`), a
      // `\`+newline pair is DELETED before the word is lexed, so what
      // follows the pair decides -- here nothing follows, which ends
      // the word -- and `\x`/`\u`/`\U`/`\0`-`\7` start an ANSI-C
      // (`$'...'`) numeric escape that CAN decode to a separator, so
      // the scan ends the word there too (over-refusing in the safe
      // direction, since most of those escapes decode to something
      // else). Every other `\X` escapes a character inside the SAME
      // word, so the spelling is a different path's prefix.
      const expectMention =
        ch === "/" || ch === "\n" || isAnsiCNumericEscapeStarter(ch);
      const mentions = escapingRootMentions(
        `${root}\\${ch}`,
        root,
        undefined,
        false,
      );
      if (mentions.length > 0 !== expectMention) {
        wrong.push(
          `${JSON.stringify(`\\${ch}`)}: expected ${
            expectMention ? "a mention" : "no mention"
          }, got ${JSON.stringify(mentions)}`,
        );
      }
    }
    expect(wrong).toEqual([]);
  });

  it("what follows a `\\`+newline pair decides, since the shell deletes the pair", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    // A separator after the pair: still the root, one component deeper.
    expect(
      escapingRootMentions(`node ${root}\\\n/pkg/t.js`, root, undefined, false),
    ).toEqual([`${root}\\\n/pkg/t.js`]);
    // A name character after the pair: a SIBLING, not the root.
    expect(
      escapingRootMentions(
        `ls ${root}\\\n-backup; node t.js`,
        root,
        undefined,
        false,
      ),
    ).toEqual([]);
    // Two pairs in a row are deleted just the same.
    expect(
      escapingRootMentions(
        `node ${root}\\\n\\\n/pkg/t.js`,
        root,
        undefined,
        false,
      ),
    ).toEqual([`${root}\\\n\\\n/pkg/t.js`]);
  });

  // --- ANSI-C (`$'...'`) numeric escapes. bash/dash decode `\xHH`,
  // `\uHHHH`/`\UHHHHHHHH` and `\NNN` (octal) by numeric value inside a
  // `$'...'` word, and `/` (0x2f) is reachable through any of them:
  // `$'<root>\x2fpkg'`, `$'<root>\057pkg'` and `$'<root>/pkg'` all
  // reach `<root>/pkg` exactly as `$'<root>/pkg'` does. Classifying `\`
  // followed by `x` (or `u`/`U`/an octal digit) as an in-word escape
  // left these ANSI-C forms reading as a different path's prefix, so
  // they were NOT refused while the shell still reached the real
  // tree. ---

  it("the ANSI-C forms that decode to a separator are mentions, same as the un-escaped control", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    for (const text of [
      `cd $'${root}\\x2fpkg' && node t.js`,
      `cd $'${root}\\057pkg' && node t.js`,
      `cd $'${root}\\u002fpkg' && node t.js`,
    ]) {
      // The region ends right before the ANSI-C escape: the scan does
      // not decode it, so it cannot report `<root>/pkg` as the region,
      // only the bare root that is actually matched literally.
      expect({ text, mentions: escapingRootMentions(text, root) }).toEqual({
        text,
        mentions: [root],
      });
    }
    // The control: an un-escaped `/` inside the same `$'...'` quoting
    // is a mention as usual, region extended through `/pkg`.
    const control = `cd $'${root}/pkg' && node t.js`;
    expect(escapingRootMentions(control, root)).toEqual([`${root}/pkg`]);
    // The sibling control is unaffected: a bare backslash-escaped space
    // still does not end the root's spelling.
    expect(
      escapingRootMentions(`ls ${root}\\ backup; node t.js`, root),
    ).toEqual([]);
  });

  it("the scratch-root exemption match uses the NARROW boundary rule: an ANSI-C starter right after the scratch spelling does not manufacture an exempt region that lets a --log-dir escape at the junction slip through unrefused", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // `$'<root>/l\x69b/fixture.test.js'`: the scratch spelling
    // `<root>/l` ends right at the `\`+`x`. Under the (wrong) wide
    // rule that reads as a boundary, the resulting exempt region sits
    // at the same start index as the ROOT's own mention, so the root
    // mention gets skipped too. Under the narrow rule the scratch
    // match is rejected outright, so the root mention -- reported with
    // the ANSI-C truncation the un-exempted case already pins above,
    // extended through the `/l` component that precedes the escape --
    // still comes through.
    const text = `node $'${root}/l\\x69b/fixture.test.js'`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      `${root}/l`,
    ]);
  });

  it("the ANSI-C analogue of the scratchRoot boundary property: a real path that merely starts with the scratch spelling, spelled with an ANSI-C escape, still reports the root", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "logs");
    fs.mkdirSync(scratchRoot);
    // `\x72` decodes to `r`, so the shell reads this as
    // `<root>/logsrc/x.js` -- the same sibling shape the plain-text
    // pin above covers, spelled with an ANSI-C escape instead of a
    // literal `r`. The scan does not decode the escape, so it cannot
    // report the sibling path; what it reports is the ROOT match,
    // truncated (by `pathRegionEnd`) right before the escape.
    const text = `node $'${root}/logs\\x72c/x.js'`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      `${root}/logs`,
    ]);
    // The genuine exemption (a real path under the scratch root, no
    // escape involved) still works.
    const copy = path.join(scratchRoot, "wt-1", "wt");
    expect(
      escapingRootMentions(`cd ${copy} && node t.js`, root, scratchRoot),
    ).toEqual([]);
  });

  it("a longer path that merely CONTAINS the root's spelling is refused too: no boundary is required at the match's START (by-design over-refusal)", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    // `/mnt/backup<root>/pkg` and `x<root>/pkg` are not the root, and
    // not paths under it either, but the scan matches the root's
    // SPELLING wherever it occurs, with no requirement that a boundary
    // (whitespace, a separator, the start of the string) precede it.
    // The reported region starts at the root's own spelling, not at
    // the start of the longer path -- a bind mount or backup mirror
    // such as `/mnt/host<root>/...` reaches the real tree exactly the
    // same way.
    expect(
      escapingRootMentions(`cd /mnt/backup${root}/pkg && node t.js`, root),
    ).toEqual([`${root}/pkg`]);
    expect(escapingRootMentions(`cd x${root}/pkg && node t.js`, root)).toEqual([
      `${root}/pkg`,
    ]);
  });

  it("the sibling controls stay siblings and the deeper-path and word-ending controls stay mentions", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    for (const text of [
      `ls ${root}2; node t.js`,
      `ls ${root}-backup; node t.js`,
      `ls ${root}\\ backup; node t.js`,
      `ls ${root}\\\n-backup; node t.js`,
    ]) {
      expect({ text, mentions: escapingRootMentions(text, root) }).toEqual({
        text,
        mentions: [],
      });
    }
    for (const [text, region] of [
      [`cd ${root} && node t.js`, root],
      [`cd ${root}/pkg && node t.js`, `${root}/pkg`],
      [`cd ${root}\\/pkg && node t.js`, `${root}\\/pkg`],
      [`cd ${root}\\\n/pkg && node t.js`, `${root}\\\n/pkg`],
      // A POSIX operator ends the word with no whitespace at all, so
      // the path IS the root in each of these three.
      [`cd ${root}>/dev/null; node pkg/t.js`, root],
      [`cd ${root}<&-; node pkg/t.js`, root],
      ["node `echo " + root + "`/pkg/t.js", root],
    ] as [string, string][]) {
      expect({ text, mentions: escapingRootMentions(text, root) }).toEqual({
        text,
        mentions: [region],
      });
    }
  });

  it("a line continuation INSIDE the root prefix is tolerated on either side of the separator", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const parent = path.dirname(root);
    const base = path.basename(root);
    // Before the separator ...
    const before = `${parent}\\\n/${base}/pkg`;
    expect(escapingRootMentions(`cd ${before} && node t.js`, root)).toEqual([
      before,
    ]);
    // ... and after it.
    const after = `${parent}/\\\n${base}/pkg`;
    expect(escapingRootMentions(`cd ${after} && node t.js`, root)).toEqual([
      after,
    ]);
    // Combined with the `/./` noise the rule already tolerated.
    const both = `${parent}\\\n/.\\\n/${base}/pkg`;
    expect(escapingRootMentions(`cd ${both} && node t.js`, root)).toEqual([
      both,
    ]);
  });

  it("an ANSI-C escape decoding the separator INSIDE the root's own prefix is NOT tolerated (documented residual): the widened rule only ends a match at the boundary AFTER a spelling, never inside one", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const parent = path.dirname(root);
    const base = path.basename(root);
    // `\x2f` decodes to `/`, so a shell reads this as
    // `${parent}/${base}/pkg`, i.e. `${root}/pkg` -- but the literal
    // text never contains that spelling contiguously (the separator
    // between `parent` and `base` is spelled `\x2f`, not `/`), and the
    // boundary rule that treats `\`+ANSI-C-starter specially only ever
    // fires at the END of an already-matched spelling, not while
    // still trying to match one. So this is a residual, the same as
    // the plain-text `/x/re\po` split-from-the-inside case, and stays
    // unmatched rather than silently starting to match (or silently
    // stopping to match) without a test noticing.
    const interior = `${parent}\\x2f${base}/pkg`;
    expect(
      escapingRootMentions(`cd $'${interior}' && node t.js`, root),
    ).toEqual([]);
  });

  it("a `..` segment is NOT tolerated: it names a different directory, and normalising is outside this rule (documented residual)", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const walked = `${path.dirname(root)}/x/../${path.basename(root)}/pkg`;
    expect(escapingRootMentions(`cd '${walked}' && node t.js`, root)).toEqual(
      [],
    );
    // The discriminating case: this spelling differs from the matching
    // `<parent>/./<base>/pkg` in the `..` and NOTHING else, so a
    // separator pattern that tolerated `..` alongside `.` would report
    // it (and would report `<parent>/../<base>` as an escape into a
    // root the command never reaches).
    const onlyDots = `${path.dirname(root)}/../${path.basename(root)}/pkg`;
    expect(escapingRootMentions(`cd '${onlyDots}' && node t.js`, root)).toEqual(
      [],
    );
  });

  it("a root containing regex metacharacters matches only itself: a sibling differing at one of them is not a mention, and the root's own spelling still is", () => {
    const parent = resolveDeepestExisting(path.resolve(makeTmpDir()));
    // A false POSITIVE if `.` reaches the matcher unescaped: it would
    // match ANY character there, so a sibling differing exactly at the
    // dot would read as a mention of the root.
    const dotted = path.join(parent, "re.po");
    fs.mkdirSync(dotted);
    expect(
      escapingRootMentions(`cd ${dotted}/pkg && node t.js`, dotted),
    ).toEqual([`${dotted}/pkg`]);
    expect(
      escapingRootMentions(
        `cd ${path.join(parent, "reXpo")}/pkg && node t.js`,
        dotted,
      ),
    ).toEqual([]);
    // A false NEGATIVE (or an outright crash) if the others do: `+`
    // would quantify the character before it, `(` would open a group,
    // and an unterminated `[` does not compile at all, so the root
    // would stop matching its own literal spelling.
    const meta = path.join(parent, "a+b(c)[d");
    fs.mkdirSync(meta);
    expect(escapingRootMentions(`cd '${meta}' && node t.js`, meta)).toEqual([
      meta,
    ]);
  });
});

describe("isPathContained() (sanity, unchanged by this task)", () => {
  it("is true for the root itself and a path underneath it, false otherwise", () => {
    expect(isPathContained("/a/b", "/a/b")).toBe(true);
    expect(isPathContained("/a/b", "/a/b/c")).toBe(true);
    expect(isPathContained("/a/b", "/a/bc")).toBe(false);
    expect(isPathContained("/a/b", "/a")).toBe(false);
  });

  it("an entry whose name starts with two dots is inside; a `..` component is not", () => {
    expect(isPathContained("/a/b", "/a/b/..foo")).toBe(true);
    expect(isPathContained("/a/b", "/a/b/..")).toBe(false);
    expect(isPathContained("/a/b", "/a/b/../c")).toBe(false);
    expect(isPathContained("/a/b", "/a/..foo")).toBe(false);
  });
});

describe("escapingRootMentions(): the SCRATCH spelling's own boundary rule", () => {
  it("a `@` sibling of the --log-dir is reported, not exempted: the exclusion's match must not read `@` as ending the log dir's spelling", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // `<root>/l@2/y.js` names a SIBLING of the log dir (`<root>/l@2`),
    // not the log dir itself, so it must not be excluded along with
    // it; the root mention it also contains (the `<root>/l` prefix it
    // shares with the log dir's own spelling) must survive.
    const text = `node ${scratchRoot}@2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("a `~` sibling of the --log-dir is reported, not exempted", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot}~2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("a `$`-expansion suffix right after the --log-dir spelling is reported: `$` starts an expansion this scan does not model, so it must not end the exclusion's match either", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot}$SUFFIX/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("the other filename-legal word terminators from the same sibling shape (`,`, `=`, `{`, `?`) are reported too", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    for (const suffix of [",2/y.js", "=2/y.js", "{2}/y.js", "?2/y.js"]) {
      const text = `node ${scratchRoot}${suffix}`;
      expect({
        suffix,
        mentions: escapingRootMentions(text, root, scratchRoot),
      }).toEqual({ suffix, mentions: [scratchRoot] });
    }
  });

  it("the real exemption still holds: a genuine isolation-copy path under the --log-dir is excluded, not reported", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const copy = path.join(scratchRoot, "wt-1", "wt");
    expect(
      escapingRootMentions(`cd ${copy} && node t.js`, root, scratchRoot),
    ).toEqual([]);
  });

  it("the exact-name sibling `<root>/l2` stays refused (unaffected control): a portable-set character right after the log dir's spelling never validated the exclusion's match, before or after this change", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // `<root>/l2/y.js` is itself a path under the repository root (not
    // merely a prefix collision with the log dir), so it is a genuine
    // root mention and must stay refused; "2" never validated the
    // scratch match as ending at the log dir's spelling either, under
    // the old narrow rule or the new one, so this control is
    // unaffected by the boundary change.
    const text = `node ${scratchRoot}2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      text.slice(5),
    ]);
  });
});

describe("escapingRootMentions(): non-ASCII-whitespace and quoted-ender siblings are reported, not exempted", () => {
  it("siblings named with a non-ASCII whitespace code point (U+00A0, U+3000, U+FEFF) right after the --log-dir spelling are reported, not exempted", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // None of these is a shell IFS separator and all are legal
    // filename characters, so `/\s/` (the regex class the ender check
    // shipped with) wrongly treated each as ending the scratch match;
    // a `$` right after the whitespace char stops the reported
    // region's own extension so the expectation stays a single
    // appended character.
    for (const ws of [" ", "　", "﻿"]) {
      const text = `node ${scratchRoot}${ws}$X`;
      expect({
        ws,
        mentions: escapingRootMentions(text, root, scratchRoot),
      }).toEqual({ ws, mentions: [`${scratchRoot}${ws}`] });
    }
  });

  it("a sibling named with a CR right after the --log-dir spelling is reported, not exempted", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // CR is not a shell IFS separator either and is a legal filename
    // character; unlike the non-ASCII cases above, `continuesComponentName`
    // already rejects it (it is ASCII and outside the portable set), so
    // the reported region stops right at it rather than absorbing it.
    const text = `node ${scratchRoot}\r2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("siblings continued by a quote or a backtick right after the --log-dir spelling are reported, not exempted: the shell re-joins the word across the quoted or substituted segment", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // `/x/l"2"/y.js` lexes as the single shell word `/x/l2/y.js`, and a
    // backtick command substitution re-joins the same way, so treating
    // the quote or backtick as ending the scratch match wrongly
    // exempted the real sibling `<root>/l2` along with the log dir.
    for (const suffix of ['"2"/y.js', "'2'/y.js", "`2`/y.js"]) {
      const text = `node ${scratchRoot}${suffix}`;
      expect({
        suffix,
        mentions: escapingRootMentions(text, root, scratchRoot),
      }).toEqual({ suffix, mentions: [scratchRoot] });
    }
  });

  it("a BARE quoted --log-dir mention that ends exactly at its own closing quote is now reported: the documented over-refusal fix 2 trades for closing the quote/backtick sibling gap above", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `cd '${scratchRoot}' && node t.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("the genuine exemption still holds, unquoted and inside quotes, when a further path segment follows", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const copy = path.join(scratchRoot, "wt-1", "wt");
    expect(
      escapingRootMentions(`cd ${copy} && node t.js`, root, scratchRoot),
    ).toEqual([]);
    // Wrapping the same genuine mention in quotes does not disturb the
    // exemption: it is decided by the character right after the
    // literal --log-dir spelling (here `/`, which
    // `isScratchPathBoundaryAt` accepts as a terminator), not by
    // whether a quote encloses the whole thing.
    expect(
      escapingRootMentions(`cd '${copy}' && node t.js`, root, scratchRoot),
    ).toEqual([]);
  });

  it("a miscased sibling named with a non-ASCII whitespace code point is reported under an injected caseInsensitive flag", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const miscased = scratchRoot.toUpperCase();
    expect(miscased).not.toBe(scratchRoot);
    const text = `node ${miscased} $X`;
    expect(escapingRootMentions(text, root, scratchRoot, true)).toEqual([
      `${miscased} `,
    ]);
  });
});

describe("escapingRootMentions(): the scratch match's own boundary is closed to `/`, `\\/`, a backslash-newline pair, or end of text only", () => {
  it("quoted-ender siblings are reported, not exempted: a shell separator character that is ALSO a legal filename character no longer validates the scratch match once it sits inside a quoted or bare sibling name", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // Every one of these reaches a REAL sibling directory
    // (`<root>/l 2`, `<root>/l&2`, `<root>/l(2`, `<root>/l;2`) once the
    // shell lexes the quoting: `"<root>/l 2/y.js"` and
    // `'<root>/l 2/y.js'` are each a single shell word, and the same
    // holds for the `&`/`(`/`;` forms. An earlier, ender-based rule
    // treated the character right after the log dir's spelling
    // (space, `&`, `(`, `;`) as ending the scratch match there,
    // exempting the sibling -- and the root mention underneath it --
    // along with the log dir itself; that is the halt this round
    // closes.
    for (const text of [
      `node "${scratchRoot} 2/y.js"`,
      `node '${scratchRoot} 2/y.js'`,
      `node "${scratchRoot}&2/y.js"`,
      `node "${scratchRoot}(2/y.js"`,
      `node '${scratchRoot};2/y.js'`,
    ]) {
      expect({
        text,
        mentions: escapingRootMentions(text, root, scratchRoot),
      }).toEqual({ text, mentions: [scratchRoot] });
    }
  });

  it("an unquoted sibling separated from the log dir's spelling by a bare space is reported too: a bare mention followed by a space and a further name is a SIBLING spelling, not a terminator", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot} 2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("the accepting half stays pinned: a genuine isolation-copy path under the log dir is exempt unquoted and inside either quote style", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const copy = path.join(scratchRoot, "wt-1", "wt", "x.js");
    for (const text of [`node ${copy}`, `node "${copy}"`, `node '${copy}'`]) {
      expect({
        text,
        mentions: escapingRootMentions(text, root, scratchRoot),
      }).toEqual({ text, mentions: [] });
    }
  });

  it("the accepting half stays pinned: a backslash-escaped separator (`\\/`) right after the log dir's spelling is exempt", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot}\\/wt-1/wt`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([]);
  });

  it("the accepting half stays pinned: a backslash-newline pair right after the log dir's spelling, followed by a `/`, is exempt", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot}\\\n/wt-1/wt`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([]);
  });

  it("the accepting half stays pinned: a bare log-dir mention at the end of the text is exempt", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot}`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([]);
  });

  it("a bare log-dir mention immediately followed by a shell operator over-refuses: `cd <log-dir> && ...` is reported even though a real shell still reaches the isolation copy through it", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // Documented over-refusal (this file's `escapingRootMentions`
    // docblock, docs/probe.md, CHANGELOG): a space is not one of the four
    // accepted terminators, so the scratch match is not validated
    // here, and the mention is reported instead of exempted.
    const text = `cd ${scratchRoot} && node t.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("a CRLF line ending right after the log-dir mention over-refuses: CR is not one of the four accepted terminators", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot}\r\n2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });

  it("the exact-name sibling `<root>/l2` stays refused, unaffected control: it never validated the scratch match under the wide rule, the ender rule, or this rule", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const text = `node ${scratchRoot}2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      text.slice(5),
    ]);
  });

  it("a miscased quoted-ender sibling is reported under an injected caseInsensitive flag", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    const miscased = scratchRoot.toUpperCase();
    expect(miscased).not.toBe(scratchRoot);
    const text = `node "${miscased} 2/y.js"`;
    expect(escapingRootMentions(text, root, scratchRoot, true)).toEqual([
      miscased,
    ]);
  });

  it("a backslash-newline pair followed by a sibling character is reported, not exempted: the pair is only a terminator when a `/` or `\\/` follows it", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // Bash deletes a `\`+newline pair outright before running the
    // word, so `<log-dir>\`+newline+`@2/y.js` lexes as
    // `<log-dir>@2/y.js` and would reach the real sibling. The pair
    // itself is not one of the four terminators; only a `/` or `\/`
    // right after it is, so this stays reported.
    const text = `node ${scratchRoot}\\\n@2/y.js`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      `${scratchRoot}\\\n`,
    ]);
  });

  it("a bare LF directly after the log-dir mention over-refuses: newline is not one of the four accepted terminators", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const scratchRoot = path.join(root, "l");
    fs.mkdirSync(scratchRoot);
    // The general over-refusal's most likely real hit: a `--log-dir`
    // value used on one shell line followed by an unrelated command on
    // the next.
    const text = `mkdir -p ${scratchRoot}\nnpm run build`;
    expect(escapingRootMentions(text, root, scratchRoot)).toEqual([
      scratchRoot,
    ]);
  });
});

describe("isRelContained: a name starting with two dots is inside", () => {
  it("treats '', '..foo', '..foo/x' and 'a/..b' as inside", () => {
    expect(isRelContained("")).toBe(true);
    expect(isRelContained("..foo")).toBe(true);
    expect(isRelContained(path.join("..foo", "x"))).toBe(true);
    expect(isRelContained(path.join("a", "..b"))).toBe(true);
  });
  it("treats '..', '../x' and an absolute path as outside", () => {
    expect(isRelContained("..")).toBe(false);
    expect(isRelContained(path.join("..", "x"))).toBe(false);
    expect(isRelContained(path.resolve("/abs"))).toBe(false);
  });
  it("isPathContained agrees for a real ..foo entry under a root", () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, "..foo", "x"), { recursive: true });
    expect(isPathContained(root, path.join(root, "..foo"))).toBe(true);
    expect(isPathContained(root, path.join(root, "..foo", "x"))).toBe(true);
    expect(isPathContained(root, path.join(root, "..", "x"))).toBe(false);
  });
});

describe("resolveDeepestExisting(): which realpath failures fall back to the deepest existing ancestor", () => {
  const notRoot = process.getuid?.() !== 0;
  const canLchmod = process.platform === "darwin" && notRoot;

  it("a path that does not exist (ENOENT) resolves to the deepest existing ancestor plus the missing tail", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    expect(resolveDeepestExisting(path.join(root, "a", "b", "c.js"))).toBe(
      path.join(root, "a", "b", "c.js"),
    );
    fs.mkdirSync(path.join(root, "a"));
    expect(resolveDeepestExisting(path.join(root, "a", "b", "c.js"))).toBe(
      path.join(root, "a", "b", "c.js"),
    );
  });

  it("a path under a regular file (ENOTDIR) resolves to the file plus the tail", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    fs.writeFileSync(path.join(root, "f.js"), "x\n");
    expect(resolveDeepestExisting(path.join(root, "f.js", "child"))).toBe(
      path.join(root, "f.js", "child"),
    );
  });

  it("a symlink loop (ELOOP) throws: the walk only knows that it ran out of its own link budget, and does not fall back from that", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    fs.symlinkSync("loop-b", path.join(root, "loop-a"));
    fs.symlinkSync("loop-a", path.join(root, "loop-b"));
    for (const target of [
      path.join(root, "loop-a"),
      path.join(root, "loop-a", "below.js"),
    ]) {
      let thrown: unknown;
      try {
        resolveDeepestExisting(target);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(UnresolvablePathError);
      expect((thrown as UnresolvablePathError).code).toBe("ELOOP");
      expect((thrown as UnresolvablePathError).path).toBe(target);
      // Lenient keeps the old fallback: the loop where it sits.
      expect(resolveDeepestExistingLenient(target)).toBe(target);
    }
  });

  it.skipIf(!notRoot)(
    "any other failure (EACCES) throws UnresolvablePathError naming the path and the code",
    () => {
      const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
      const closed = path.join(root, "closed");
      fs.mkdirSync(closed);
      fs.writeFileSync(path.join(closed, "f.js"), "x\n");
      fs.chmodSync(closed, 0o000);
      try {
        const target = path.join(closed, "f.js");
        let thrown: unknown;
        try {
          resolveDeepestExisting(target);
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(UnresolvablePathError);
        expect((thrown as UnresolvablePathError).code).toBe("EACCES");
        expect((thrown as UnresolvablePathError).path).toBe(target);
        expect((thrown as Error).message).toContain(target);
      } finally {
        fs.chmodSync(closed, 0o755);
      }
    },
  );

  it.skipIf(!notRoot)(
    "resolveDeepestExistingLenient keeps the old fallback for the same EACCES: the deepest placeable ancestor plus the tail",
    () => {
      const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
      const closed = path.join(root, "closed");
      fs.mkdirSync(closed);
      fs.writeFileSync(path.join(closed, "f.js"), "x\n");
      fs.chmodSync(closed, 0o000);
      try {
        expect(resolveDeepestExistingLenient(path.join(closed, "f.js"))).toBe(
          path.join(closed, "f.js"),
        );
        // An ordinary resolution is the same.
        expect(resolveDeepestExistingLenient(root)).toBe(root);
        expect(
          resolveDeepestExistingLenient(path.join(root, "nope", "x")),
        ).toBe(path.join(root, "nope", "x"));
      } finally {
        fs.chmodSync(closed, 0o755);
      }
    },
  );

  it.skipIf(!canLchmod)(
    "a symlink whose own mode is 000 (macOS) throws instead of reading as its own in-root spelling",
    () => {
      const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
      const outside = resolveDeepestExisting(path.resolve(makeTmpDir()));
      fs.writeFileSync(path.join(outside, "secret.js"), "x\n");
      const link = path.join(root, "link.js");
      fs.symlinkSync(path.join(outside, "secret.js"), link);
      fs.lchmodSync(link, 0o000);
      expect(() => resolveDeepestExisting(link)).toThrow(UnresolvablePathError);
      // A path BELOW such a link cannot be placed either.
      const dirLink = path.join(root, "dir-link");
      fs.symlinkSync(outside, dirLink);
      fs.lchmodSync(dirLink, 0o000);
      expect(() =>
        resolveDeepestExisting(path.join(dirLink, "secret.js")),
      ).toThrow(UnresolvablePathError);
      // Lenient reproduces what the old function answered: inside.
      expect(isPathContained(root, resolveDeepestExistingLenient(link))).toBe(
        true,
      );
    },
  );
});

describe.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)(
  "resolveDeepestExisting(): callers outside probe, with a mode-000 symlink (macOS)",
  () => {
    it("init refuses a target below it as escaping --target-dir, never writing through it", () => {
      const targetDir = makeTmpDir();
      const outside = makeTmpDir();
      const link = path.join(targetDir, ".claude");
      fs.symlinkSync(outside, link);
      fs.lchmodSync(link, 0o000);
      let thrown: unknown;
      try {
        init({ targetDir, content: "x\n" });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(InitFsUsageError);
      expect((thrown as InitFsUsageError).reason).toBe(
        "target_escapes_directory",
      );
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("doctor does not crash on a stale marker whose target sits below it", async () => {
      const lockDir = makeTmpDir();
      const cwd = makeTmpDir();
      const root = resolveDeepestExisting(cwd);
      const outside = makeTmpDir();
      const link = path.join(cwd, "link-000");
      fs.symlinkSync(outside, link);
      fs.lchmodSync(link, 0o000);
      fs.writeFileSync(
        path.join(lockDir, `${lockKey(root)}.marker.json`),
        JSON.stringify({
          targetPath: path.join(link, "f.js"),
          backupPath: path.join(root, "f.js.bak"),
          preHash: "",
          mutatedHash: "",
          pid: 2 ** 30,
          timestamp: new Date().toISOString(),
        }),
      );
      const result = await doctor({ required: [], optional: [], cwd, lockDir });
      expect(result.checks.length).toBeGreaterThan(0);
    });
  },
);

describe("resolveDeepestExisting(): the kernel's answer agrees with the placement for the ordinary shapes, which keep their answers", () => {
  it("a missing file below a symlinked root is placed below where the root points", () => {
    const real = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const holder = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const linkedRoot = path.join(holder, "root-link");
    fs.symlinkSync(real, linkedRoot);
    for (const tail of ["missing.js", path.join("no-dir", "missing.js")]) {
      const spelling = path.join(linkedRoot, tail);
      expect(resolveDeepestExisting(spelling)).toBe(path.join(real, tail));
      expect(resolveDeepestExistingLenient(spelling)).toBe(
        path.join(real, tail),
      );
    }
  });

  it("an existing file reached through a symlinked directory and through a link of its own is placed at the file", () => {
    const real = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const holder = resolveDeepestExisting(path.resolve(makeTmpDir()));
    fs.writeFileSync(path.join(real, "f.js"), "x\n");
    fs.symlinkSync(real, path.join(holder, "dir-link"));
    fs.symlinkSync(path.join(real, "f.js"), path.join(holder, "file-link.js"));
    for (const spelling of [
      path.join(holder, "dir-link", "f.js"),
      path.join(holder, "file-link.js"),
    ]) {
      expect(resolveDeepestExisting(spelling)).toBe(path.join(real, "f.js"));
    }
  });

  it("a dangling link is missing to the kernel as well and stays placed where it sits, wherever it points", () => {
    const root = resolveDeepestExisting(path.resolve(makeTmpDir()));
    const outside = resolveDeepestExisting(path.resolve(makeTmpDir()));
    fs.symlinkSync(path.join(outside, "gone.js"), path.join(root, "out.js"));
    fs.symlinkSync("gone.js", path.join(root, "in.js"));
    for (const name of ["out.js", "in.js"]) {
      const spelling = path.join(root, name);
      expect(() => fs.statSync(spelling)).toThrow(/ENOENT/);
      expect(resolveDeepestExisting(spelling)).toBe(spelling);
      expect(resolveDeepestExistingLenient(spelling)).toBe(spelling);
    }
  });
});

describe("testCommandCwdEscape()", () => {
  /** One tree per row: `root` is the containment root, `cwd` the
   * directory the command starts in (the invocation cwd), and anything
   * under `base` but not under `root` is outside the repository.
   * `root/pkg` exists so a relative `..` has somewhere to climb from,
   * and `root/link` is a symlink to `<base>/deep/sub`, so a `..` can be
   * applied through a symlinked component. */
  function makeTree(): {
    base: string;
    root: string;
    cwd: string;
    outsideCwd: string;
    outside: string;
    link: string;
    file: string;
  } {
    const base = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-testcwd-unit-")),
    );
    tmpDirs.push(base);
    const root = path.join(base, "repo");
    const cwd = path.join(root, "pkg");
    const outside = path.join(base, "copy");
    const deep = path.join(base, "deep/sub");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(deep, "inner"), { recursive: true });
    const link = path.join(root, "link");
    fs.symlinkSync(deep, link);
    const file = path.join(base, "not-a-directory");
    fs.writeFileSync(file, "x\n");
    // Two further targets a few rows name, created here so every row can
    // use them: the sibling whose name merely starts with `copy`, and the
    // directory whose name carries a space.
    fs.mkdirSync(path.join(base, "copyrc"), { recursive: true });
    fs.mkdirSync(path.join(base, "my copy"), { recursive: true });
    // Directories whose NAMES are what this rule refuses to read as
    // paths. They sit below `outsideCwd`, which is outside the root, so a
    // rule that read them as ordinary relative targets would report an
    // escape and the rows that name them would fail.
    fs.mkdirSync(path.join(deep, "~"), { recursive: true });
    fs.mkdirSync(path.join(deep, "$HOME"), { recursive: true });
    fs.mkdirSync(path.join(deep, "x"), { recursive: true });
    // Literal names a reader must NOT turn into something else, each in
    // the directory a row starts from (`deep`, outside the root) or beside
    // the root: `-` (what `cd -` names is the shell's previous directory),
    // `~/sub` (what `cd ~/sub` names is under the shell's home), a name
    // made of backticks, a name with quotes inside it, and names with a
    // literal backslash (where a backslash inside double quotes is NOT an
    // escape, unlike outside quotes).
    fs.mkdirSync(path.join(deep, "-"), { recursive: true });
    fs.mkdirSync(path.join(deep, "~", "sub"), { recursive: true });
    fs.mkdirSync(path.join(deep, "`sub`"), { recursive: true });
    fs.mkdirSync(path.join(base, 're"p"o'), { recursive: true });
    fs.mkdirSync(path.join(base, "my\\ copy"), { recursive: true });
    return { base, root, cwd, outsideCwd: deep, outside, link, file };
  }

  interface Row {
    name: string;
    /** The command, spelled against the tree. */
    command: (t: ReturnType<typeof makeTree>) => string;
    /** Which directory the command starts in; the root unless given.
     * `outside` starts it outside the root, for the rows whose target is
     * only interesting when it could be found at all. */
    from?: "pkg" | "outside";
    /** Expected target for a row this rule reports; absent for a row it
     * leaves alone. */
    target?: (t: ReturnType<typeof makeTree>) => string;
    /** Expected `asSpelled`, where it differs from the target's spelling. */
    asSpelled?: (t: ReturnType<typeof makeTree>) => string;
  }

  const rows: Row[] = [
    {
      name: "an absolute cd into a directory outside the root",
      command: (t) => `cd ${t.outside} && npm test`,
      target: (t) => t.outside,
    },
    {
      name: "the same target with a trailing separator",
      command: (t) => `cd ${t.outside}/ && npm test`,
      target: (t) => t.outside,
    },
    {
      name: "the same target with a doubled separator",
      command: (t) => `cd ${t.base}//copy && npm test`,
      target: (t) => t.outside,
    },
    {
      name: "the same target with nothing but a newline after it",
      command: (t) => `cd ${t.outside}\nnpm test`,
      target: (t) => t.outside,
    },
    {
      name: "the same target terminated by `;`",
      command: (t) => `cd ${t.outside};npm test`,
      target: (t) => t.outside,
    },
    {
      name: "the same target with the command preceded by whitespace",
      command: (t) => ` \n cd  ${t.outside}   && npm test`,
      target: (t) => t.outside,
    },
    {
      name: "the same target single-quoted with a space in its name",
      command: (t) => `cd '${t.base}/my copy' && npm test`,
      target: (t) => path.join(t.base, "my copy"),
    },
    {
      name: "the same target double-quoted",
      command: (t) => `cd "${t.base}/my copy" && npm test`,
      target: (t) => path.join(t.base, "my copy"),
    },
    {
      name: "the same target with the space backslash-escaped",
      command: (t) => `cd ${path.join(t.base, "my\\ copy")} && npm test`,
      target: (t) => path.join(t.base, "my copy"),
      asSpelled: (t) => path.join(t.base, "my copy"),
    },
    {
      // POSIX removes a backslash inside double quotes only before `$`,
      // backtick, `"`, `\` and a newline. Before a space it stays, so the
      // target is the directory literally named `my\ copy`, not `my copy`
      // (which also exists, so a reader that removed it would land there).
      name: "a backslash inside double quotes before an ordinary character stays literal",
      command: (t) => `cd "${t.base}/my\\ copy" && npm test`,
      target: (t) => path.join(t.base, "my\\ copy"),
      asSpelled: (t) => path.join(t.base, "my\\ copy"),
    },
    {
      // Unquoted, the shell drops the backslash before ANY character, so
      // `\c` is `c` and the target is `copy`, an escape. A reader that
      // kept the backslash before an ordinary character would look for a
      // directory named `\copy`, find none and let the escape through.
      name: "an unquoted backslash before an ordinary character is removed",
      command: (t) => `cd ${t.base}/\\copy && npm test`,
      target: (t) => t.outside,
      asSpelled: (t) => path.join(t.base, "copy"),
    },
    {
      name: "a relative cd that climbs out of the root",
      command: () => "cd ../../copy && npm test",
      from: "pkg",
      target: (t) => t.outside,
    },
    {
      name: "a cd into a symlink inside the root that points outside it",
      command: (t) => `cd ${t.link} && npm test`,
      target: (t) => path.join(t.base, "deep/sub"),
    },
    {
      name: "a `..` applied through a symlinked component: `link/..` climbs from where the link points, not from where it sits",
      command: () => "cd link/.. && npm test",
      target: (t) => path.join(t.base, "deep"),
    },
    {
      name: "a cd into the sibling `<copy>rc`, so no name-prefix reading of the target can let it through",
      command: (t) => `cd ${t.outside}rc && npm test`,
      target: (t) => path.join(t.base, "copyrc"),
    },
    {
      name: "a `..` that leaves the root when the command starts at the root",
      command: () => "cd .. && npm test",
      target: (t) => t.base,
    },
    {
      name: "a cd whose path walks out and back in through a `.` component",
      command: (t) => `cd ${t.base}/./copy && npm test`,
      target: (t) => t.outside,
    },
    {
      name: "a cd into a directory inside the root (the positive control)",
      command: (t) => `cd ${t.cwd} && npm test`,
    },
    {
      name: "a cd to the root itself",
      command: (t) => `cd ${t.root} && npm test`,
    },
    {
      name: "a relative cd that stays inside the root",
      command: () => "cd .. && npm test",
      from: "pkg",
    },
    {
      name: "a cd to the current directory",
      command: () => "cd . && npm test",
    },
    {
      name: "a cd whose target does not exist",
      command: (t) => `cd ${t.base}/nope && npm test`,
    },
    {
      name: "a cd whose target is a file",
      command: (t) => `cd ${t.file} && npm test`,
    },
    {
      name: "a cd that is not the first command",
      command: (t) => `npm test && cd ${t.outside}`,
    },
    {
      name: "a command that is not `cd`",
      command: (t) => `cdx ${t.outside} && npm test`,
    },
    {
      // `<outsideCwd>/x` is a real directory outside the root, so a
      // reader that took the target from just after the two letters `cd`
      // would find the word `x` and report an escape. `cdx` is not `cd`:
      // the two letters have to be the whole command word.
      name: "a first word that starts with `cd`, when the text after those letters names a real directory outside the root",
      command: () => "cdx copy && npm test",
      from: "outside",
    },
    {
      name: "a capital `Cd`, which is not the shell's builtin",
      command: (t) => `Cd ${t.outside} && npm test`,
    },
    {
      name: "a bare cd, whose target is the shell's own home directory",
      command: () => "cd && npm test",
    },
    {
      name: "a `cd -`, whose target is the shell's previous directory",
      command: () => "cd - && npm test",
    },
    {
      name: "a `cd` followed by a `;` and no target",
      command: () => "cd;npm test",
    },
    {
      name: "a `cd -` when a directory named `-` really does sit in the command's own directory",
      command: () => "cd - && npm test",
      from: "outside",
    },
    {
      name: "a cd to ~/sub when a directory `~/sub` really does sit under the command's own directory",
      command: () => "cd ~/sub && npm test",
      from: "outside",
    },
    {
      name: "a quoted cd target spelling a command substitution in backticks when a directory of exactly that name exists",
      command: () => "cd '`sub`' && npm test",
      from: "outside",
    },
    {
      name: "a cd to ~, which this rule does not expand",
      command: () => "cd ~ && npm test",
    },
    {
      name: "a cd to ~/sub, which this rule does not expand",
      command: () => "cd ~/sub && npm test",
    },
    {
      name: "a cd whose target spells a parameter expansion",
      command: () => 'cd "$REPO/copy" && npm test',
    },
    {
      // Both of these start OUTSIDE the root, and a directory of exactly
      // that literal name exists in the command's own directory: a rule
      // that read `~` or `$HOME` as an ordinary relative target would
      // find it and report an escape. It does not, so `cd ~` stays the
      // shell's business.
      name: "a cd to ~ when a directory named `~` really does sit in the command's own directory",
      command: () => "cd ~ && npm test",
      from: "outside",
    },
    {
      name: "a cd to $HOME when a directory named `$HOME` really does sit in the command's own directory",
      command: () => "cd $HOME && npm test",
      from: "outside",
    },
    {
      // The command's own directory is outside the root here, so a rule
      // that read an absent target as "the invocation cwd" would report
      // this as an escape. There is no target to judge, which is the
      // answer whatever the invocation cwd happens to be.
      name: "a bare cd starting in a directory that is itself outside the root",
      command: () => "cd && npm test",
      from: "outside",
    },
    {
      name: "a cd whose target spells a command substitution",
      command: () => "cd $(pwd)/copy && npm test",
    },
    {
      // A directory literally named `re"p"o` exists, so a reader that
      // took the spliced word as that literal name would report an escape.
      name: "a cd whose target splices a quote into a bare word, when a directory with those literal quotes in its name exists",
      command: (t) => `cd ${t.base}/re"p"o && npm test`,
    },
    {
      name: "a cd whose target glues text onto a closing quote",
      command: (t) => `cd '${t.base}/copy'rc && npm test`,
    },
    {
      name: "a cd whose target never closes its quote",
      command: (t) => `cd '${t.outside} && npm test`,
    },
    {
      name: "a cd to the empty string, which is no directory at all",
      command: () => 'cd "" && npm test',
    },
  ];

  it.each(rows)("$name", (row) => {
    const t = makeTree();
    const cwd =
      row.from === "pkg"
        ? t.cwd
        : row.from === "outside"
          ? t.outsideCwd
          : t.root;
    const escape = testCommandCwdEscape(
      row.command(t),
      cwd,
      resolveDeepestExisting(t.root),
    );
    if (row.target === undefined) {
      expect(escape).toBeUndefined();
      return;
    }
    expect(escape?.target).toBe(resolveDeepestExisting(row.target(t)));
    if (row.asSpelled !== undefined) {
      expect(escape?.asSpelled).toBe(row.asSpelled(t));
    }
  });

  // Measured, not assumed: whether this temp volume treats a differently
  // cased spelling of a directory as the same directory.
  const caseInsensitive = (() => {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-case-probe-"));
    tmpDirs.push(probeDir);
    const lower = path.join(probeDir, "case-probe-dir");
    fs.mkdirSync(lower);
    return fs.existsSync(path.join(probeDir, "CASE-PROBE-DIR"));
  })();
  // Skipped on a case-sensitive volume (Linux CI): there `REPO` names
  // nothing, so the case-insensitive placement has nothing to place.
  (caseInsensitive ? it : it.skip)(
    "the same repository spelled in another case is inside, and an escape is reported in the stored case (case-insensitive volume only)",
    () => {
      const t = makeTree();
      const realRoot = resolveDeepestExisting(t.root);
      const sameRepo = path.join(t.base, "REPO", "pkg");
      expect(
        testCommandCwdEscape(`cd ${sameRepo} && npm test`, t.root, realRoot),
      ).toBeUndefined();
      const other = testCommandCwdEscape(
        `cd ${path.join(t.base, "COPY")} && npm test`,
        t.root,
        realRoot,
      );
      expect(other?.target).toBe(resolveDeepestExisting(t.outside));
      // The containment root itself arrives in another case (a caller
      // that typed `--cwd <parent>/REPO`): a cd into the stored spelling
      // of the same repository is still inside.
      const miscasedRoot = resolveDeepestExisting(path.join(t.base, "REPO"));
      expect(
        testCommandCwdEscape(`cd ${t.cwd} && npm test`, t.root, miscasedRoot),
      ).toBeUndefined();
    },
  );
});
