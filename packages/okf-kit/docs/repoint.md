# Re-pointing citations (`repoint`)

`okf-kit repoint <bundleDir> --base <ref>` rewrites the line numbers of citations whose cited text moved since `<ref>`, after a source edit inserted or removed lines. It is the mechanical half of the `citation-drift` check (`check --base <ref>`, see [Drift since a git ref](citations.md#drift-since-a-git-ref---base)): it uses the same verdicts, so what `check --base` reports as `citation-moved` is exactly what `repoint` rewrites.

```bash
# dry run (the default): print what would change, write nothing
okf-kit repoint path/to/bundle --base origin/main

# rewrite the docs
okf-kit repoint path/to/bundle --base origin/main --write

# also re-point the live citations of log.md (opt-in, see below)
okf-kit repoint path/to/bundle --base origin/main --write --include-log

# the plan as JSON
okf-kit repoint path/to/bundle --base origin/main --json
```

Example output of a dry run:

```text
would re-point doc.md: `src/a.ts:6-8` lines 6-8 -> lines 9-11
would re-point doc.md: `src/a.ts:10 (continuation)` line 10 -> line 13
MANUAL doc.md: `src/a.ts:12`: lines inside the cited range were edited, removed or interleaved with new lines since origin/main
2 to re-point (dry run, pass --write to rewrite), 1 need manual handling, 3 unchanged, 0 skipped (base origin/main)
```

## What it rewrites

Primary citations (`path:N`, `path:N-M`, anchored or not), continuations (`` `:N` ``, `` `:N-M` ``, `` (`N`) ``), extensions (`` `path:N`-`M` ``, only the `M`) and bound short forms (`:N-M`). Only the digits of the line numbers change: an `#anchor`, the surrounding prose, the frontmatter and its `timestamp` or `generated` stamp stay as they are. `repoint` never re-stamps a doc and never writes a `log.md` entry; once you have verified the result, `okf-kit restamp` does both (see [Re-stamping docs](restamp.md)).

A citation is rewritten only when no hunk of `git diff -U0 <ref>` touches the cited range, so the whole range shifted by the net line change above it, and the text at the new lines equals the text at the old lines at the ref. Anything else is listed as `MANUAL` and left alone: a line inside the range was edited or removed, lines were inserted between the first and last cited line, or the shifted text does not match. What is not judged at all (new file, citation written since the ref, reserved docs unless `--include-log` names `log.md`, ...) is counted in the summary line and, by reason, under `skipped` in the `--json` output.

## `log.md` (`--include-log`)

By default `repoint` leaves the reserved docs alone: the line numbers in `index.md` and `log.md` narrate past states, so most of them are not live citations. A bundle whose own tests check the citations of its `log.md` can opt that file in with `--include-log` (every `log.md` of the bundle, at any depth; `index.md` stays out). Its citations are then judged by exactly the same analysis as any other doc's, so only a citation that `citations-resolve` collects (the cited file resolves) and that the drift verdicts call moved is rewritten. A citation written as one side of an `old -> new` pair is narration and is never rewritten, because rewriting either side would turn the sentence into a different claim. Both sides of a pair are skipped together. Arrows are `->`, `-->`, `=>`, `==>` and the characters `→`, `⇒` and `⟶`, and only an arrow outside backticks counts. The `-->` that ends an HTML comment therefore counts as an arrow too, so citations next to it are left alone. The forms that are detected:

- an arrow directly before or after a citation on its line, with at most a one-word label such as `new` between the arrow and a citation after it (`` `src/a.ts:93` -> new `src/a.ts:150` ``);
- an arrow anywhere between a citation and the next citation, on one line or across a line break inside the same log entry (`` `src/a.ts:93` (was) -> `src/a.ts:150` ``, or the arrow ending one line and the second citation starting the next); a blank line, a new bullet or a heading between them ends the entry, so an arrow in the next entry never reaches back;
- `from <citation> to <citation>`, on one line or across a line break in the same entry.

Nothing else is detected: a pair written with other words (`was` ... `now`) and no arrow is judged like any live citation, as is a citation with an arrow only inside backticks. Such citations are counted under `skipped` with a reason naming the pair. Prose that merely says where something moved ("moved from line 93 to line 150") has no citation grammar and is never touched.

## Writing safely

`--write` never writes a doc through a link. Before the first write it checks every doc it is about to rewrite (and a `log.md` under `--include-log`): a symbolic link, a directory or other special file, a regular file with more than one hard link (a second name elsewhere would change too) and a file that is missing are refused with a usage error (exit 2) that names the file and the reason, and nothing is written, not even the other docs. Each write then opens the existing file without following a link and without creating it, checks the opened file (a regular file with a single name), checks again that the name still leads to that very file (same device and inode, still a single name), and only then empties and rewrites it. A link swapped in after the check is therefore refused before anything is truncated, including a hard link swapped in before the open whose bundle name is removed before the check of the opened file. A refusal at that point, or an operating-system error such as `EACCES` or `EISDIR` on a later doc, says which docs had already been written, because they stay written; run `repoint` again once the cause is gone. A doc that is a symbolic link is not read as a bundle doc in the first place, so it is never re-pointed. With `--include-log`, a bundle whose root `log.md` is a symbolic link is refused up front (exit 2, nothing written, with or without `--write`), because a symlinked file is never read as a bundle doc and its citations could not be judged.

Residual: only the files are checked. A bundle directory, or a directory below it, that is a symbolic link or becomes one while the command runs is not walked component by component; point the command at the real path of the bundle.

## Options

| Option | Meaning |
|--------|---------|
| `--base <ref>` | Required. The git ref (branch, tag or commit) the docs' line numbers were written against. A ref that names no commit is a usage error (exit 2). |
| `-w, --write` | Rewrite the docs. Without it nothing is written. |
| `--include-log` | Also re-point the live citations of `log.md` (see above). Off by default. |
| `-r, --repo-root <path>` | Repo root the citations resolve against (auto-detected from the bundle dir when omitted). |
| `-j, --json` | Output `{ bundleDir, base, written, rewrites, refused, skipped, unchanged, oversized, oversizedTargets }` (`oversized` is `[{ relPath, size, limit }]`; `oversizedTargets` is `[{ doc, target, size, limit }]`; a `specUnknown` text is added when the spec version is unknown, see [Oversized files](#oversized-files)). |

## Oversized files

A doc over the 16 MiB [file size limit](check-catalog.md#file-size-limit) is not read, so none of its citations is checked or rewritten, with or without `--write`. It is listed as `OVERSIZED` (and under `oversized` in `--json`, counted as `N oversized` in the summary line) and makes the exit code 1. A cited file over the limit is listed as `OVERSIZED <file> (cited in <doc>)` (and under `oversizedTargets` in `--json`), none of its citations is changed, and the exit code is 1; `check` reports the same file as a `target-too-large` error. It is listed once for each doc that cites it now, under the path as cited, whether or not the doc carried that citation at the ref; a file the doc cited only at the ref is not listed. (`repoint` reads the backtick citations of the docs it processes: a file named only by a footnote's line numbers, by a prose line reference, in an `index.md`, or in a `log.md` without `--include-log` is `check`'s to report.) An oversized `index.md` never counts, and an oversized `log.md` only under `--include-log`, at any depth, because those are the only cases in which `repoint` reads them. When the bundle-root `index.md` is the oversized one, the spec version is unknown (see [File size limit](check-catalog.md#file-size-limit)): `repoint` judges and writes nothing, with or without `--write`, says so, and exits 1.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Nothing needs manual handling (with `--write` the rewrites are written; without it the plan was printed). |
| 1 | At least one citation needs manual handling, or a doc or a cited file is over the file size limit. Under `--write` the re-pointable citations are still written. |
| 2 | Usage or tool error: unknown bundle directory, missing `--base`, a `--base` ref that names no commit, no git work tree; `--include-log` with a `log.md` that is a symbolic link; under `--write`, a doc that is missing, is a special file or has more than one hard link, or an error while writing (see [Writing safely](#writing-safely)). |

`repoint` counts only the citations that reach the drift analysis. A citation that no longer resolves to a file (the cited file was deleted, or the doc still spells the old path of a renamed file) is not counted in the summary and does not make the exit code 1; `okf-kit check` reports it as `missing-file`. A citation whose sentence changed since the ref and which is paired with the ref's citation only by file and numbers is listed as `MANUAL` and never rewritten, because it may already have been fixed by hand.

Run `okf-kit check <bundleDir> --base <ref>` afterwards: a clean re-point leaves only `citation-content-changed` findings, and a second `repoint` run changes nothing.
