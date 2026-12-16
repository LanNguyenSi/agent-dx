import type { OversizedTarget } from "./types.js";

/**
 * Where a rule that reads a cited file reports one it did not read because it
 * is over the file size limit. Every reader of a citation target (the
 * citation, the prose-reference and the drift readers) records here instead of
 * deciding on its own what an oversized target means, and emits no finding and
 * draws no conclusion from it. `check` turns the records into one `error` per
 * target and citing document after every rule ran (the `target-too-large`
 * rule), and `repoint` lists them. A filter, an option or the choice of rule
 * therefore cannot make a run that could not read a target look clean.
 *
 * The sink is a module variable only for the duration of one `collecting`
 * call (a rule's `run`), because the readers sit many calls below it and carry
 * no context. A record made outside such a call throws: dropping it would let a
 * caller that forgot to collect call an unread target clean.
 */
let sink: OversizedTarget[] | undefined;

/** Runs `fn` with `records` as the sink of every oversized target it meets. */
export function collectingOversizedTargets<T>(
  records: OversizedTarget[],
  fn: () => T,
): T {
  const previous = sink;
  sink = records;
  try {
    return fn();
  } finally {
    sink = previous;
  }
}

/** Records that `target` (repo-relative), cited by `doc`, was not read. */
export function recordOversizedTarget(record: OversizedTarget): void {
  if (sink === undefined) {
    throw new Error(
      `oversized target recorded outside collectingOversizedTargets: ${record.target}`,
    );
  }
  sink.push(record);
}
