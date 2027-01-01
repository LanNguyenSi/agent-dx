# Re-stamping docs (`restamp`)

`okf-kit restamp <bundleDir>` sets the stamp of every doc that `check` reports `STALE` to the current UTC time, and can add one entry to the bundle's `log.md`. It replaces the hand-written loop over `check --json` that a strict freshness guard otherwise calls for after every source change.

A stamp is the claim "this doc was verified against its `sources` as they are". Run `restamp` only after you have re-verified the stale docs, and after the source changes are committed (see [the order of steps](#the-order-of-steps)).

```bash
# dry run (the default): print which docs would be stamped, write nothing
okf-kit restamp path/to/bundle

# rewrite the stamps
okf-kit restamp path/to/bundle --write

# also add one entry to the bundle-root log.md
okf-kit restamp path/to/bundle --write --log-entry "re-verified after the retry change in src/client.ts"

# stamp only the docs you re-verified; the other stale docs are left and listed as left
okf-kit restamp path/to/bundle --write --only doc.md,sub/x.md

# the plan as JSON
okf-kit restamp path/to/bundle --json
```

Example output of a dry run:

```text
would re-stamp doc.md: timestamp <previous stamp> -> <new stamp>
would add to log.md under ## <today>: re-verified after the retry change in src/client.ts
1 to re-stamp (dry run, pass --write to rewrite), 0 refused, 0 need manual handling
```

A refused run ends with `0 re-stamped (refused, nothing written), <n> refused, 0 need manual handling` instead, with or without `--write`.

## The order of steps

[`sources-fresh`](staleness.md) accepts a doc as fresh when the doc's own last commit lands at or after the source's last commit and that commit moved the stamp strictly later. So the stamp has to be written after the source change is committed, and the re-stamped docs are committed next:

1. Change the sources and commit.
2. Re-verify every doc `check` reports `STALE` (if citations moved, `repoint --base <ref> --write` first, see [Re-pointing citations](repoint.md)).
3. `okf-kit restamp <bundleDir> --write [--log-entry <text>]`.
4. Commit the docs (and `log.md`).

A stamp is a claim about the sources as they are, so it must not be written while a source still has uncommitted changes: it would vouch for content that is not committed yet, and the commit that lands it can carry a date the stamp does not clear. `restamp` therefore refuses: if any `sources` entry of a doc it would stamp has uncommitted changes (modified, staged, deleted or untracked; a directory entry counts when anything below it is dirty), or git cannot report the work tree state, it prints a `REFUSED` line per doc and source, writes nothing (not even the other docs or the log), prints a summary that says nothing was written (never the dry-run summary) and exits `1`. Every source of the doc counts, not only the one found stale. A dirty source of a doc that is not stale does not block.

When a doc lists a directory that contains the bundle itself (`sources: [docs]` for a bundle in `docs/okf`), the bundle's own docs and its `log.md` do not count as dirty content of that directory: they are what `restamp` writes. Any other dirty file below the directory still refuses, a non-doc file inside the bundle directory included. A dirty file source is never excluded, even when it is a bundle doc. The exclusion applies the same way when the bundle path or the repository root is given through a symlinked alias of the real directory (for example `/tmp` against `/private/tmp`): both roots are resolved to their real locations before the bundle's own paths are spelled relative to the repository root, which is the spelling git reports dirty paths in.

This differs from [the same-commit advice](staleness.md): committing the source change and a hand-written stamp together lets the re-stamp rule treat the doc as fresh, but `restamp` has no committed source time to measure its stamp against until the source is committed, so it waits for that commit.

## Which docs

The stale set is the verdict of the `sources-fresh` rule itself, the same code `check` runs, not a reading of `check`'s output: a doc is stamped exactly when `check` reports a `STALE:` warning for it. A doc that is fresh, not assessable (shallow clone, untracked source, no valid stamp) or has no `sources` is left alone.

## Stamping only some docs (`--only`)

`--only <docs>` restricts the run to the docs you name, so a caller stamps only the docs it has actually re-verified. The names are bundle-relative doc paths (`doc.md`, `sub/x.md`), comma-separated and repeatable exactly as `--rule` is on `check` (`--only doc.md,sub/x.md --only log.md`). Each name is matched by its bundle-relative spelling, so `./doc.md` names `doc.md` and a name given twice counts once.

Only the named docs are stamped, checked for an uncommitted source and written to `log.md`; the dry run and `--write` behave the same way. A stale doc the option does not name is left byte for byte and listed as `LEFT` (and under `left` in `--json`); by itself it does not change the exit code, which is `1` only when a named doc is refused or left for manual handling or a doc is over the file size limit. A dirty source of such a left-out doc does not refuse the run: the refusal looks only at the named docs. The `stale` set (and the `stale` list in `--json`) is not filtered: it is the named docs (each of which ends up stamped, left for manual handling, or refused) together with `left`.

Every name must be a doc `check` reports `STALE`. A name that spells no doc, or a doc that is not stale, is a usage error (exit 2) that names the offending spellings and lists the stale docs, raised before the first write, so nothing is stamped even when other names are fine. `--only` with an empty value is the same usage error (to stamp nothing, omit the option instead of naming nothing). When the bundle's spec version is unknown the run ends before `--only` is read (see [Oversized files](#oversized-files)): nothing is stamped, there is no `left` list, and a name is not checked. Without `--only`, the text output, the `--json` output (no `left` field) and the exit codes are exactly as before.

## The new stamp

- The clock reading to the second, in the `YYYY-MM-DDTHH:MM:SSZ` spelling bundles stamp with.
- Never equal to or earlier than the stamp it replaces: when the previous stamp is not in the past, the new one is one second after it. A stamp that stayed the same or moved back would not count as a re-stamp for `sources-fresh`.
- Never earlier than the last commit of the doc's sources (committer time, as `sources-fresh` reads it): a source commit dated after the clock sets the stamp to that commit's time. A stamp equal to the commit time is fresh, `sources-fresh` calls a source stale only when its commit is strictly later.
- At most the future allowance ahead of the clock: 10 minutes by default, `--future-skew-minutes <n>` as for `check`. The comparison is strict like `sources-fresh-future`'s: a stamp exactly the allowance ahead is accepted, one second more would be flagged future-dated. A doc whose smallest valid stamp is further ahead (a previous stamp that is already that far in the future, or a source commit dated that far ahead) is listed as `MANUAL` with the reason and left alone; the other docs are still stamped, and the exit code is `1`. With the default allowance, a previous stamp 599 s ahead of the clock is stamped 600 s ahead; one 600 s ahead is `MANUAL`.
- It is written where the doc keeps its effective stamp: `generated.at` when the doc has one (OKF v0.2), else `timestamp`. A `timestamp` beside a `generated.at` that names the same instant is kept in step; one that names another instant is left alone (`generated-shape` reports the divergence). Quoting, a trailing comment, the rest of the frontmatter and the line endings stay byte for byte.

## The log entry

With `--log-entry <text>` and at least one re-stamped doc, one entry is added to the log at the bundle root, in the position and shape the log already uses (`reserved-files-structure` requires date headings, newest first):

- The log has `## YYYY-MM-DD` headings: the entry goes first under today's UTC heading. When the newest heading is older, a heading for today is created above it. When the newest heading is later than today no position keeps the order: that is a usage error, raised before anything is written. A refused newest heading stays a usage error even in a mixed log (one with flat entries above the first heading).
- A mixed log: when the first top-level bullet stands above the first date heading and begins with an ISO date or timestamp that is not older than that heading's date, the log's newest entries are that flat list, so the entry goes above that bullet (in the spacing of that flat list) and no date heading is created. A bullet above the first heading that does not begin with a date (a note or a legend), a flat bullet older than the newest heading, or one inside a fenced block or an HTML comment does not trigger this, and the entry stays under the date heading.
- The log is a flat bullet list (no date headings at all): the entry goes above the first bullet.
- The log has neither: a date heading and the entry are appended.

The entry reads `- <stamp>, <text>`. Entries are separated by a blank line when the existing ones are, and packed when they are not; headings and bullets inside a fenced block or an HTML comment are not read; further lines of a multi-line text are indented by two spaces. The report line names where the entry went: `under ## <date>` when it sits under a date heading, and `at the top of the list` when it is placed above the newest flat entry (which includes a purely flat log). A bundle without a root `log.md` makes `--log-entry` a usage error. Without `--write` the entry is only reported.

## Writing safely

`--write` never writes a doc through a link. Before the first write it checks every file it is about to write (the docs and the `log.md`): a symbolic link, a directory or other special file, a regular file with more than one hard link (a second name elsewhere would change too) and a file that is missing are refused with a usage error (exit 2) that names the file and the reason, and nothing is written, not even the other docs. Each write then opens the existing file without following a link and without creating it, checks the opened file (a regular file with a single name), checks again that the name still leads to that very file (same device and inode, still a single name), and only then empties and rewrites it. A link swapped in after the check is therefore refused before anything is truncated, including a hard link swapped in before the open whose bundle name is removed before the check of the opened file. A refusal at that point, or an operating-system error such as `EACCES` or `EISDIR` on a later doc, says which docs had already been written, because they stay written; run `restamp` again once the cause is gone. A doc that is a symbolic link is not read as a bundle doc in the first place, so it is never stamped. With `--log-entry`, a bundle whose root `log.md` is a symbolic link is refused up front (exit 2, nothing written, with or without `--write`), because a symlinked file is never read as a bundle doc and the entry could not be added.

Residual: only the files are checked. A bundle directory, or a directory below it, that is a symbolic link or becomes one while the command runs is not walked component by component; point the command at the real path of the bundle.

## Oversized files

A doc over the 16 MiB [file size limit](check-catalog.md#file-size-limit) is not read, so it is neither judged stale nor stamped, with or without `--write`. It is listed as `OVERSIZED` (and under `oversized` in `--json`) and makes the exit code 1. `--log-entry` with a `log.md` over the limit is a usage error. When the bundle-root `index.md` is the oversized one, the spec version is unknown (see [File size limit](check-catalog.md#file-size-limit)): `restamp` stamps nothing, with or without `--write`, says so, and exits 1.

## Options

| Option | Meaning |
|--------|---------|
| `-w, --write` | Rewrite the docs (and the log). Without it nothing is written. |
| `--log-entry <text>` | Add one entry to the bundle-root `log.md` when a doc is re-stamped. |
| `--only <docs>` | Stamp, refuse-check and log only these bundle-relative docs (comma-separated, repeatable, as `--rule` is on `check`); the stale docs it does not name are left as they are and listed as `left`. A name that is not a stale doc, or an empty value, is a usage error. |
| `-r, --repo-root <path>` | Repo root the `sources` resolve against (auto-detected from the bundle dir when omitted). |
| `--future-skew-minutes <n>` | How far ahead of the clock the new stamp may be, in minutes (default 10), as for `check`. A non-negative number; anything else is a usage error. |
| `-j, --json` | Output `{ bundleDir, written, stale, stamped, refused, manual, oversized, logEntry }` (`oversized` is `[{ relPath, size, limit }]`; `logEntry` is `{ file, entry, date, placement }` where `placement` is `"heading"` when the entry sits under a `## <date>` heading and `"top"` when it goes at the top of the list; a `left` list of bundle-relative paths is added after `stale` when `--only` is used; a `specUnknown` text is added when the spec version is unknown, see [Oversized files](#oversized-files)). |

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Nothing is refused or left for manual handling (including: no doc is stale). Stale docs `--only` left out do not change this. |
| 1 | A source has uncommitted changes (nothing written), a doc is over the file size limit, or a doc needs manual handling (the others are still stamped under `--write`). |
| 2 | Usage or tool error: unknown bundle directory, no git work tree, `--log-entry` with an empty text, without a root `log.md`, or with a log whose newest heading is later than today; `--log-entry` with a `log.md` that is a symbolic link; `--only` with a name that is not a stale doc of the bundle, or with an empty value; under `--write`, a doc or the log that is missing, is a special file or has more than one hard link, or an error while writing (see [Writing safely](#writing-safely)). |
