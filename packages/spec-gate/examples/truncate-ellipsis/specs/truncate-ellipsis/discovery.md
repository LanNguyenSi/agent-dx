# Discovery

Read at base_commit 314c29eb47640fada5ea245c5a94b40f905103c9. Facts carry the
path they were read from; the rest is inference.

## What exists

- `src/truncate.js` exports `truncate(text, max)`, which returns
  `text.slice(0, max)`. It never adds a marker.
- `test/truncate.test.js` has one test, "returns short text unchanged". It
  runs with `node --test test/truncate.test.js`.
- `package.json` has `"type": "module"` and the script `test`.
- `.spec-gate/config.yaml` lists `alice` as approver and `spec-bot` as agent
  identity.

Test command at commands_ref: unit

`.spec-gate/commands.yaml` has the command `unit` with the argv
`node --test {selector}` and a discovery command `git ls-files test`, so the
command runs the repository's tests.

## What the request changes

- Inference: only the result of `truncate` for text longer than `max`.
  Text that fits already comes back unchanged (`test/truncate.test.js`).
- Inference: the request does not mention a `max` below 1. The current code
  (`src/truncate.js`) returns an empty string for 0 and drops characters from
  the end for a negative `max`; nothing in the repository documents either.
  This is not a blocking unknown: the spec can say that this behaviour is not
  part of the change.

## Open questions

- L4-667bd1b2034c ("never longer than `max` characters") and
  L6-bfc77b3c1821 ("keep the first `max` characters before the ellipsis")
  give different results for the same input: with `max` 5, "hello world" is
  "hell…" under the first and "hello…" under the second. Which one is meant?
