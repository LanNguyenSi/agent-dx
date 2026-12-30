/**
 * Scans whose cost stays proportional to the text, for the places where a
 * plain global pattern or a lookup per match would rescan the rest of a line
 * or document from every start position.
 */

/**
 * The matches a global `exec` loop of `pattern` yields on `content`, for a
 * pattern that begins with a greedy run of path characters (`[\w./-]+`) and
 * carries no flag but `g`.
 *
 * A plain loop retries such a pattern from every character of a long run.
 * A match that starts inside a run also starts one character earlier, so the
 * only starts to try are the end of the previous match, which may sit inside
 * a run (`a.ts:12b.ts:3` is two matches), and the start of each later run.
 */
export function* pathMatches(
  pattern: RegExp,
  content: string,
): Generator<RegExpExecArray> {
  const here = new RegExp(pattern.source, "y");
  const later = new RegExp(`(?<![\\w./-])(?:${pattern.source})`, "g");
  let from = 0;
  for (;;) {
    here.lastIndex = from;
    let match = here.exec(content);
    if (!match) {
      later.lastIndex = from;
      match = later.exec(content);
    }
    if (!match) return;
    yield match;
    from = match.index + match[0].length;
  }
}

/**
 * `text` up to and including its last `closer`, empty when it has none. A
 * pattern whose matches end on `closer` finds the same matches in it, and
 * never searches to the end of the text for a `closer` that is not there.
 */
export function throughLast(text: string, closer: string): string {
  const at = text.lastIndexOf(closer);
  return at === -1 ? "" : text.slice(0, at + closer.length);
}

/** How many leading `items`, ascending by `key`, have a key below `limit`. */
export function countBelow<T>(
  items: readonly T[],
  key: (item: T) => number,
  limit: number,
): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (key(items[middle]) < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** A test for "does this offset lie in one of these `[start, end)` spans". */
export function spanTester(
  spans: ReadonlyArray<[number, number]>,
): (index: number) => boolean {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return (index) => {
    const at = countBelow(merged, (span) => span[0], index + 1) - 1;
    return at >= 0 && index < merged[at][1];
  };
}
