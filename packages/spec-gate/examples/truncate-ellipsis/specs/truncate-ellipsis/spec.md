---
id: truncate-ellipsis
source: source/meta.json
base_commit: 314c29eb47640fada5ea245c5a94b40f905103c9
commands_ref: 314c29eb47640fada5ea245c5a94b40f905103c9
status: proposed
retired_ids: []
---

# truncate shows that text was cut

## Goal

- GOAL: A caller of `truncate` can tell from the result that the text was cut.

## Context

`truncate(text, max)` in `src/truncate.js` returns `text.slice(0, max)`, so a
cut text and a text that was exactly `max` characters long look alike. The
request asks for an ellipsis on a cut text. Two lines of the request gave
different results for the same input; QN-1 asked which one is meant, and
DC-1 records the answer.

## Acceptance

- AC-1: When `text` is longer than `max`, the result is the first `max - 1` characters of `text` followed by the ellipsis character "…" (U+2026).
  - source: SL-3
  - owner: alice
- AC-2: The result is never longer than `max` characters.
  - source: SL-4
  - owner: alice
- AC-3: When `text` is no longer than `max`, the result is `text`, unchanged.
  - source: SL-5
  - owner: alice

## Non-goals

- NG-1: The signature of `truncate(text, max)` does not change.
- NG-2: Which result `truncate` gives for a `max` below 1 is not decided by this change: no acceptance criterion or test covers it.
- NG-3: `max` counts UTF-16 code units, as `String.prototype.slice` does today; characters outside the basic plane are not treated specially.
- NG-4: The existing test file `test/truncate.test.js` is not edited.
  - paths: test/truncate.test.js

## Decisions

- DC-1: The ellipsis counts toward `max`: a cut text keeps `max - 1` characters and the result is exactly `max` long.
  - question: QN-1
  - provenance:
    - channel: comment
    - author: alice
    - time: 2026-12-01T06:29:47Z
    - comment_url: https://example.com/toy-text-utils/issues/1#comment-2

## Residuals

- RS-1: Whether the ellipsis counts toward `max` was undecided.
  - class: divergence
  - status: resolved
  - question: QN-1

## Source ledger

- SL-1: L1-c32767589c76 -> out
  - reason: Title of the request, no requirement.
- SL-2: L2-ce3868210802 -> out
  - reason: Background, states the problem and no requirement.
- SL-3: L3-1b27c34ce4a1 -> AC-1
- SL-4: L4-667bd1b2034c -> AC-2
- SL-5: L5-ffed0c469ed0 -> AC-3
- SL-6: L6-bfc77b3c1821 -> RS-1, DC-1
- SL-7: L7-ab319fe8cafe -> NG-1
