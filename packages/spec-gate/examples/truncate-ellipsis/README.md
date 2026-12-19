# truncate-ellipsis

The files of the worked example in [docs/example.md](../../docs/example.md).

- `base/` is the toy repository as it was when the request arrived: the
  commit every later step reads at (`base_commit` and `commands_ref`).
- `specs/truncate-ellipsis/` is the spec directory as the chain left it, after
  `propose`.

- `implementation/` is what Step 9 of the page adds: the test, the changed
  `src/truncate.js` and the two evidence files that `agent-primitives verify`
  wrote for the closing check.

`test/example.test.ts` rebuilds the repository from `base/`, with a fixed
author and fixed dates so that the commit ids are the ones the spec records,
puts `specs/` on top and runs the built CLI on it. Do not edit these files by
hand: a changed byte changes a digest or a commit id, and the test fails.
