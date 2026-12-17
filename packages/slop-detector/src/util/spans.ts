export interface Span {
  start: number;
  end: number;
}

interface SpanIndex {
  count: number;
  starts: number[];
  /** `maxEnd[i]` is the largest end among the spans sorted at or before `i`. */
  maxEnd: number[];
}

// The spans of one file are asked about once per match, so the index is built
// once per array: the packs build a spans array, never change it afterwards and
// hand the same array to every lookup of that file.
const indexes = new WeakMap<readonly Span[], SpanIndex>();

function indexOf(spans: readonly Span[]): SpanIndex {
  const known = indexes.get(spans);
  if (known && known.count === spans.length) return known;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const starts: number[] = [];
  const maxEnd: number[] = [];
  let widest = -Infinity;
  for (const span of sorted) {
    widest = Math.max(widest, span.end);
    starts.push(span.start);
    maxEnd.push(widest);
  }
  const built = { count: spans.length, starts, maxEnd };
  indexes.set(spans, built);
  return built;
}

/**
 * True when a single span holds the whole range `[offset, offset + length]`.
 * A binary search over the spans sorted by start finds the last span that
 * begins at or before `offset`; the range is held by some span exactly when
 * the widest end among the spans up to there reaches `offset + length`. A
 * lookup costs a logarithm of the span count instead of a pass over all
 * spans, so a file with many matches and many spans stays near linear.
 */
export function insideAnySpan(
  offset: number,
  length: number,
  spans: readonly Span[],
): boolean {
  if (spans.length === 0) return false;
  const { starts, maxEnd } = indexOf(spans);
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return false;
  return maxEnd[lo - 1] >= offset + length;
}
